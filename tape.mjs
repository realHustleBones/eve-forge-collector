// TIER 3 — the reconstructed trade tape.
//
// EVE publishes no time-and-sales. /markets/history/ is daily only. So fills are
// inferred by differencing the whole Forge order book on order_id between
// consecutive snapshots. order_id survives a reprice, which is what makes this
// tractable: a moved order and a hit order are distinguishable.
//
// Classification per order_id, prev -> now:
//   volume_remain fell, id still there   -> FILL, exact price and size
//   price changed, id still there        -> REPRICE (and a fill too, if volume fell)
//   id gone, identical order appeared    -> REPLACE (cancel-and-re-post, not a trade)
//   id gone, at or better than the new
//     best price on its side             -> FILL, probable (it was at the front)
//   id gone, behind the surviving touch  -> CANCEL, probable
//   id gone, past issued+duration        -> EXPIRE, certain
//   id gone at the front, but priced far
//     from what the item trades at        -> REJECT (a penny bid or troll ask
//                                            being pulled, not a trade)
//   price moved THROUGH the other side,
//     volume fell                         -> CROSS (it was the aggressor; the
//                                            resting order's fill already
//                                            counts this trade)
//
// Every emitted fill carries `c` = exact | probable, so downstream work can
// weight them. Validate against the daily volume ESI reports: sum a day's fills
// per type and compare (tools/validate-tape.mjs). The worker also holds every
// vanished-order fill back one tick and drops it if the order_id comes back
// (settle() below): order_ids are never reused, so a returning id means the
// book it vanished from was incomplete, not that anything traded.
//
// Output: fills/YYYY-MM-DD.ndjson  (gzipped when the day closes)
//   {"t":"...","i":15614,"p":159900,"q":658,"s":"a","c":"exact"}
//   s = side the resting order was on: 'a' = someone lifted an ask,
//                                      'b' = someone hit a bid.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const FORGE = 10000002;
const JITA = 60003760;
const ESI = process.env.ESI_BASE || 'https://esi.evetech.net/latest';
const UA = process.env.ESI_UA || 'eve-forge-collector tape (set ESI_UA to your contact)';
const CONCURRENCY = Number(process.env.CONCURRENCY || 12);
const FILLS_DIR = process.env.FILLS_DIR || 'fills';
const STATE = process.env.STATE_FILE || 'state/book.json.gz';
const JITA_ONLY = process.env.JITA_ONLY !== '0';
const RETRIES = 4;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error(`[${new Date().toISOString()}]`, ...a);

// Node's fetch reports every transport failure as the same opaque
// "fetch failed"; the real reason is buried in e.cause. Losing it is how a
// whole GitHub run came back as "FATAL page 1 failed: HTTP 0" with nothing to
// diagnose. cause.code is the useful part: ECONNRESET, ETIMEDOUT, ENOTFOUND.
const why = (e) => [e?.cause?.code, e?.cause?.message, e?.message]
  .filter(Boolean).join(' \u00b7 ') || String(e);

// fetch has no default timeout, so a half-open socket can hold a run open for
// minutes and still end with no explanation. Fail fast and say why.
const TIMEOUT = Number(process.env.ESI_TIMEOUT_SEC || 30) * 1000;

let errorBudgetPause = 0;

async function getPage(page) {
  const url = `${ESI}/markets/${FORGE}/orders/?order_type=all&page=${page}`;
  let lastError = null;
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    if (errorBudgetPause > Date.now()) await sleep(errorBudgetPause - Date.now());
    try {
      const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': UA }, signal: AbortSignal.timeout(TIMEOUT) });
      // Number(null) === 0 — an absent header must be checked explicitly.
      const raw = r.headers.get('x-esi-error-limit-remain');
      const remain = raw === null ? NaN : Number(raw);
      if (Number.isFinite(remain) && remain < 20) {
        const reset = Number(r.headers.get('x-esi-error-limit-reset') || 60);
        errorBudgetPause = Date.now() + (reset + 1) * 1000;
        log(`error budget low (${remain}); pausing ${reset}s`);
      }
      if (r.status === 420 || r.status === 429 || r.status >= 500) { await sleep(1000 * 2 ** attempt); continue; }
      if (!r.ok) return { ok: false, status: r.status, page };
      return {
        ok: true, page, body: await r.json(), pages: Number(r.headers.get('x-pages') || 1),
        // Cache headers. `expires` and `date` come from the SAME response, so
        // their difference is the true time to the next generation regardless
        // of how far this container's clock has drifted from CCP's.
        lastModified: r.headers.get('last-modified'),
        expires: r.headers.get('expires'),
        date: r.headers.get('date'),
      };
    } catch (e) {
      lastError = why(e);
      log(`page ${page} attempt ${attempt + 1}/${RETRIES} threw: ${lastError}`);
      await sleep(1000 * 2 ** attempt);
    }
  }
  return { ok: false, status: 0, page, error: lastError };
}

// Read the generation stamp + time-to-live off a page response.
export function genOf(r) {
  const ttlMs = r.expires && r.date ? Date.parse(r.expires) - Date.parse(r.date) : NaN;
  return { lastModified: r.lastModified || null, ttlMs: Number.isFinite(ttlMs) ? ttlMs : null };
}

// ESI says exactly when the next generation lands, so sleep to that instant
// instead of guessing with a fixed timer. A fixed timer drifts against the cache
// and eventually does one of two bad things: lands twice inside one generation
// (a full scan that can only report "nothing happened"), or skips a generation
// entirely (a diff spanning two intervals while every row it writes claims one).
// Neither is visible in the output, which is what makes it worth fixing.
export function planNext(gen, { interval, pad = 5000, min = 15_000 } = {}) {
  const d = gen && Number.isFinite(gen.ttlMs) ? gen.ttlMs + pad : interval;
  // Clamp both ends: a malformed or already-stale header must not spin us, and
  // a far-future one must not park the worker indefinitely.
  return Math.min(Math.max(d, min), interval * 2);
}

// prevGen: the generation returned by the previous call. Pass it and an
// unchanged book costs ONE page instead of all 411.
export async function snapshot(prevGen = null) {
  const first = await getPage(1);
  if (!first.ok) throw new Error(`page 1 failed: HTTP ${first.status}${first.error ? ` \u2014 ${first.error}` : ''}`);
  const gen = genOf(first);

  // ESI stamps Last-Modified with when the GENERATION was cached, and keeps it
  // consistent across every page of a paginated resource. So page 1 alone
  // identifies the generation: if the stamp hasn't moved, pages 2..411 cannot
  // have changed either, and fetching them is ~94 MB spent to rediscover the
  // book already in memory. (A per-page ETag would NOT do this job — it only
  // describes its own page, so page 1 could 304 while page 200 differs.)
  if (prevGen && prevGen.lastModified && gen.lastModified && gen.lastModified === prevGen.lastModified) {
    return { unchanged: true, book: null, pages: first.pages, failed: 0, gen };
  }

  const book = new Map();
  const take = (orders) => {
    for (const o of orders) {
      if (JITA_ONLY && o.location_id !== JITA) continue;
      book.set(o.order_id, {
        t: o.type_id, p: o.price, v: o.volume_remain,
        b: !!o.is_buy_order, e: Date.parse(o.issued) + o.duration * 86400_000,
      });
    }
  };
  take(first.body);
  const pages = first.pages;
  const missed = [];
  let next = 2;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(pages - 1, 0)) }, async () => {
    while (next <= pages) {
      const p = next++;
      const r = await getPage(p);
      if (r.ok) take(r.body); else { missed.push(p); log(`page ${p} failed: HTTP ${r.status}${r.error ? ` \u2014 ${r.error}` : ''}`); }
    }
  }));
  // One more go at whatever failed, now that the burst is over. A page that
  // still fails leaves a hole in the book.
  let failed = 0;
  for (const p of missed) {
    const r = await getPage(p);
    if (r.ok) take(r.body); else failed++;
  }
  if (failed > Math.max(3, pages * 0.05)) {
    throw new Error(`${failed}/${pages} pages failed \u2014 a partial book would invent fills`);
  }
  // A few holes used to be tolerated and diffed anyway, so every order on a
  // missing page "vanished" and the ones at the front were booked as fills.
  // Now the book comes back marked partial and the caller decides: the worker
  // skips the tick and diffs the next complete book against the last one.
  return { book, pages, failed, partial: failed > 0, gen, unchanged: false };
}

// The price an item normally trades at, for telling a pulled penny bid or a
// troll ask apart from a trade. ESI's /markets/prices/ is CCP's own rolling
// average across New Eden: one request covers every type.
export async function fetchRefPrices() {
  const r = await fetch(`${ESI}/markets/prices/`, {
    headers: { Accept: 'application/json', 'User-Agent': UA }, signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!r.ok) throw new Error(`markets/prices HTTP ${r.status}`);
  const m = new Map();
  for (const x of await r.json()) {
    if (Number.isFinite(x?.type_id) && Number.isFinite(x?.average_price) && x.average_price > 0) m.set(x.type_id, x.average_price);
  }
  return m;
}

// The fallback for a type CCP publishes no average for (about 3,300 of the
// types that ever reached the tape): the median of its daily region average
// over its last `days` TRADING days. A rare item trades a few times a month,
// so counting rows rather than calendar days keeps it priced. A median, not a
// volume-weighted mean: one day of someone dumping millions of units into a
// penny bid would drag a weighted mean to nothing for a month and switch this
// guard off for exactly the item it exists for. On the archive the two scored
// the same: without a fallback, 0.6 points of the tape's proven-false 2.1% sat
// in types the band could not judge; with it, 1.8% is left.
export function historyRef(rows, days = 30) {
  const a = (Array.isArray(rows) ? rows : [])
    .filter((x) => x && x.volume > 0 && x.average > 0 && typeof x.date === 'string')
    .sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0))
    .slice(0, days)
    .map((x) => x.average)
    .sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

// null = no trades on record (not an error: the type is simply unpriced).
export async function fetchHistoryRef(typeId, { timeout = 10_000 } = {}) {
  const r = await fetch(`${ESI}/markets/${FORGE}/history/?type_id=${typeId}`, {
    headers: { Accept: 'application/json', 'User-Agent': UA }, signal: AbortSignal.timeout(timeout),
  });
  if (r.status === 404) { await r.body?.cancel(); return null; }
  if (!r.ok) { await r.body?.cancel(); throw new Error(`history ${typeId} HTTP ${r.status}`); }
  return historyRef(await r.json());
}

// The surviving touch per (type, side): best ask and best bid still on the book.
export function touches(book) {
  const m = new Map();
  for (const o of book.values()) {
    let e = m.get(o.t);
    if (!e) m.set(o.t, (e = { a: Infinity, b: -Infinity }));
    if (o.b) { if (o.p > e.b) e.b = o.p; }
    else { if (o.p < e.a) e.a = o.p; }
  }
  return m;
}

// How far from its normal price a vanished order can sit and still be scored a
// fill. Replayed on 79 days of archive (2026-09-16..12-03), 0.2-5x cut tape
// units above ESI's region volume from 8.1% to 2.1% of value, and every band
// from 0.1-10x to 0.5-2x landed within 2.0-2.1%, so the edges matter far less
// than having a reference at all. (ESI's daily lowest/highest cannot judge a
// single fill: they are trimmed, and real Jita trades print outside them.)
// REF_LO/REF_HI override.
const REF_LO = Number(process.env.REF_LO || 0.2);
const REF_HI = Number(process.env.REF_HI || 5);

// prev/now are Map(order_id -> {t,p,v,b,e}); nowTs is ms.
//   ref  anything with get(type_id) -> normal price, e.g. the Map from
//        fetchRefPrices() (the worker passes one that falls back to
//        historyRef for types CCP does not price). A vanished order
//        priced outside [ref*lo, ref*hi] is a REJECT, not a fill: a 0.01 ISK
//        bid for 5,400,000 Standup Gram I that gets pulled is not 5.4M units
//        traded. A type with no reference price keeps the old behaviour.
export function diff(prev, now, nowTs, { ref = null, lo = REF_LO, hi = REF_HI } = {}) {
  const out = [];
  const tch = touches(now);
  const ptch = touches(prev);   // the book the vanished and edited orders lived in

  // CANCEL-AND-REPLACE looks exactly like a sweep, and it is not rare: anyone
  // who pulls an order and re-posts it (rather than repricing, which keeps the
  // order_id) makes their old id vanish from the front of the book. Observed in
  // the wild as a phantom 15,178,856-unit "fill" that was one trader
  // re-posting a single order.
  //
  // The tell is that the same order reappears the same tick under a NEW id with
  // identical type, side, price and volume. Matching on all four makes an
  // accidental collision very unlikely, and each new order is consumed once so
  // two vanished orders cannot both claim the same replacement.
  const key = (o) => `${o.t}|${o.b ? 1 : 0}|${o.p}|${o.v}`;
  const fresh = new Map();
  for (const [id, o] of now) {
    if (prev.has(id)) continue;
    const k = key(o);
    fresh.set(k, (fresh.get(k) || 0) + 1);
  }

  for (const [id, o] of prev) {
    const n = now.get(id);

    if (!n) {
      if (o.e && nowTs > o.e) { out.push({ k: 'expire', i: o.t, p: o.p, q: o.v, s: o.b ? 'b' : 'a' }); continue; }
      // An identical order appeared this tick: the owner re-posted it. Not a trade.
      const rk = key(o), avail = fresh.get(rk);
      if (avail) {
        fresh.set(rk, avail - 1);
        out.push({ k: 'replace', i: o.t, p: o.p, q: o.v, s: o.b ? 'b' : 'a' });
        continue;
      }
      const t = tch.get(o.t);
      // Two very different reasons an order that vanished gets scored a fill,
      // and they do NOT deserve the same trust:
      //   'front' — a real surviving order exists on that side and this one was
      //             at or ahead of it. That is an inference from evidence.
      //   'empty' — nothing survives on that side at all (or the type left the
      //             book entirely), so there is no touch to compare against.
      //             Scoring it a fill is a DEFAULT, not a deduction. On a market
      //             where most items are one trader's lone order, a plain cancel
      //             lands here every time and is indistinguishable from a sweep.
      // Tag which one it was so the split can be measured instead of argued about.
      const touch = o.b ? (t ? t.b : -Infinity) : (t ? t.a : Infinity);
      const empty = !Number.isFinite(touch);
      const front = empty || (o.b ? o.p >= touch : o.p <= touch);
      if (!front) { out.push({ k: 'cancel', i: o.t, p: o.p, q: o.v, s: o.b ? 'b' : 'a' }); continue; }
      const r = empty ? 'empty' : 'front';
      // Penny bids and troll asks are often the only order on their side, so
      // they sit "at the front" and pulling one used to book the whole order.
      const rp = ref ? ref.get(o.t) : undefined;
      if (rp && (o.p < rp * lo || o.p > rp * hi)) {
        out.push({ k: 'reject', why: 'price', i: o.t, p: o.p, q: o.v, s: o.b ? 'b' : 'a', r, ref: rp });
        continue;
      }
      // `id` is not written to the tape; the worker uses it to hold this fill
      // back a tick and drop it if the order turns out never to have left.
      out.push({ k: 'fill', i: o.t, p: o.p, q: o.v, s: o.b ? 'b' : 'a', c: 'probable', r, id });
      continue;
    }

    if (n.p !== o.p) {
      out.push({ k: 'reprice', i: o.t, from: o.p, to: n.p, q: n.v, s: o.b ? 'b' : 'a' });
      // A reprice and a fill inside one interval: the fill's price is ambiguous
      // (before or after the move), so it is never 'exact'.
      // r:'amb' — the order SURVIVED and its volume fell, so the trade is as
      // certain as an exact fill. Only the price is in doubt (before or after
      // the move). Lumping this in with 'empty' would badly understate the tape.
      if (n.v < o.v) {
        // Edited THROUGH the other side: in EVE that trades on the spot, with
        // this order as the aggressor. The resting order it hit loses the same
        // volume and is already counted, so booking this one as well counts the
        // trade twice. Seen: 39,718,435 Compressed Scordite at 10.10, once as
        // the bid's exact fill and again as the edited ask's amb fill.
        const pt = ptch.get(o.t);
        const crossed = !!pt && (o.b ? n.p >= pt.a : n.p <= pt.b);
        out.push(crossed
          ? { k: 'cross', i: o.t, p: n.p, q: o.v - n.v, s: o.b ? 'b' : 'a' }
          : { k: 'fill', i: o.t, p: o.p, q: o.v - n.v, s: o.b ? 'b' : 'a', c: 'probable', r: 'amb' });
      }
      continue;
    }

    // Same price, less volume: the only way that happens is a fill.
    if (n.v < o.v) out.push({ k: 'fill', i: o.t, p: o.p, q: o.v - n.v, s: o.b ? 'b' : 'a', c: 'exact' });
  }
  return out;
}

// The worker holds each tick's vanished-order fills (front/empty) back one tick
// and settles them against the NEXT complete book. An order whose id is still
// there never left: the book it "vanished" from was missing it (a dropped page,
// a stale CDN copy). order_ids are never reused, so this cannot drop a real
// fill. Seen 2026-11-05 22:19, the first tick after a two-hour outage: 3.8T ISK
// of "fills" whose orders were all back on the book at 22:21.
export function settle(pending, book) {
  const confirmed = [], phantom = [];
  for (const f of pending) (book.has(f.id) ? phantom : confirmed).push(f);
  return { confirmed, phantom };
}

// ------------------------------------------------------------------ storage

const dayFile = (d) => path.join(FILLS_DIR, `${d}.ndjson`);

function loadState() {
  if (!fs.existsSync(STATE)) return null;
  const j = JSON.parse(zlib.gunzipSync(fs.readFileSync(STATE)).toString('utf8'));
  return { ts: j.ts, book: new Map(j.o.map((r) => [r[0], { t: r[1], p: r[2], v: r[3], b: !!r[4], e: r[5] }])) };
}
function saveState(ts, book) {
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  const o = [...book].map(([id, x]) => [id, x.t, x.p, x.v, x.b ? 1 : 0, x.e]);
  fs.writeFileSync(STATE, zlib.gzipSync(JSON.stringify({ ts, o }), { level: 6 }));
}
function gzipClosedDays(today) {
  if (!fs.existsSync(FILLS_DIR)) return 0;
  let n = 0;
  for (const f of fs.readdirSync(FILLS_DIR)) {
    if (!f.endsWith('.ndjson')) continue;
    const day = f.slice(0, 10);
    if (day >= today) continue;
    const p = path.join(FILLS_DIR, f);
    fs.writeFileSync(p + '.gz', zlib.gzipSync(fs.readFileSync(p), { level: 9 }));
    fs.unlinkSync(p);
    n++;
  }
  return n;
}

// --------------------------------------------------------------------- main

async function main() {
  const t0 = Date.now();
  const iso = new Date().toISOString();
  const today = iso.slice(0, 10);

  const { book, pages, partial, failed } = await snapshot();   // no prevGen: always a full scan
  // Diffing a book with holes books every missing front order as a fill.
  // Keep the stored state and let the next run diff against it.
  if (partial) throw new Error(`${failed}/${pages} pages failed — partial book, state kept for the next run`);
  const prev = loadState();
  saveState(iso, book);

  if (!prev) {
    log(`cold start: ${book.size} orders stored, no tape this run (nothing to diff against)`);
    return;
  }

  const ev = diff(prev.book, book, Date.parse(iso));
  const fills = ev.filter((e) => e.k === 'fill');
  const lines = fills.map((f) => JSON.stringify({ t: iso, i: f.i, p: f.p, q: f.q, s: f.s, c: f.c, ...(f.r ? { r: f.r } : {}) }));

  fs.mkdirSync(FILLS_DIR, { recursive: true });
  if (lines.length) fs.appendFileSync(dayFile(today), lines.join('\n') + '\n');
  const zipped = gzipClosedDays(today);

  const n = (k) => ev.filter((e) => e.k === k).length;
  const exact = fills.filter((f) => f.c === 'exact');
  const isk = fills.reduce((s, f) => s + f.p * f.q, 0);
  log(
    `${pages}p · ${book.size} orders · gap ${((Date.parse(iso) - Date.parse(prev.ts)) / 60000).toFixed(1)}m · ` +
      `fills ${fills.length} (${exact.length} exact, ${fills.length - exact.length} probable) ` +
      `= ${fills.reduce((s, f) => s + f.q, 0).toLocaleString()} units / ${(isk / 1e9).toFixed(2)}B ISK · ` +
      `reprice ${n('reprice')} · replace ${n('replace')} · cancel ${n('cancel')} · expire ${n('expire')}` +
      (zipped ? ` · gzipped ${zipped}` : '') + ` · ${((Date.now() - t0) / 1000).toFixed(1)}s`
  );
}

if (process.argv[1] && process.argv[1].endsWith('tape.mjs')) {
  main().catch((e) => { log('FATAL', e.message); process.exit(1); });
}
