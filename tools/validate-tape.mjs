// Is the reconstructed tape any good? Compare inferred fills against the daily
// volume ESI actually reports, over one day or a whole range.
//
//   node tools/validate-tape.mjs 2026-09-16 [minVolume]
//   node tools/validate-tape.mjs 2026-09-15 2026-12-03 [minVolume]
//
//   FILLS_DIR       where the day files are (default fills; the PC archive is
//                   G:/My Drive/EVE/forge-archive/fills)
//   TYPE_META       optional ../eve-esi-mcp/type-meta.json, for names and
//                   categories
//   HISTORY_CACHE   default <tmp>/forge-history-<today>-from-<FROM>.json — ESI
//                   history changes once a day, so one fetch per type serves it
//   JSON_OUT        optional path for the full result as JSON
//
// READ THE RATIO CAREFULLY. ESI's /markets/history/ is REGION-wide: every
// station and public structure in The Forge, Perimeter included. The tape sees
// Jita 4-4 only. So the honest expectations are:
//
//   ratio > 1   is WRONG. Jita cannot out-trade its own region, so the tape
//               has read cancels (or something else) as fills.
//   ratio < 1   is ambiguous: fills missed, OR trades elsewhere in the region.
//
// The tape has two kinds of fill (tape.mjs):
//   certain   exact + amb: the order SURVIVED and its volume_remain fell. A
//             trade happened; only amb's price is in doubt.
//   inferred  front + empty: the order VANISHED at the touch. Usually a fill,
//             but a cancel there looks identical.
// So certain/ESI is a floor and (certain + inferred)/ESI a ceiling on what the
// tape saw, and certain/ESI > 1 can only mean the comparison itself is broken.
// That last one is the control: check it before believing anything else here.
//
// One history call per type returns every day at once, so a range costs the
// same ESI requests as a single day. Only types the tape saw at least once in
// the range are fetched, so items Jita never traded are not counted as missed.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const FORGE = 10000002;
const ESI = process.env.ESI_BASE || 'https://esi.evetech.net/latest';
const UA = process.env.ESI_UA || 'eve-forge-collector validate-tape';
const FILLS_DIR = process.env.FILLS_DIR || 'fills';
const CONCURRENCY = Number(process.env.CONCURRENCY || 12);

const args = process.argv.slice(2);
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
const FROM = args[0];
const TO = isDay(args[1]) ? args[1] : FROM;
const MINVOL = Number((isDay(args[1]) ? args[2] : args[1]) || 100);
if (!isDay(FROM)) {
  console.error('usage: node tools/validate-tape.mjs <YYYY-MM-DD> [YYYY-MM-DD] [minVolume]');
  process.exit(1);
}

const log = (...a) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const KINDS = ['exact', 'amb', 'front', 'empty'];

// ---------------------------------------------------------------- the tape

function dayText(d) {
  const f = path.join(FILLS_DIR, `${d}.ndjson`);
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8');
  if (fs.existsSync(f + '.gz')) return zlib.gunzipSync(fs.readFileSync(f + '.gz')).toString('utf8');
  return null;
}

const days = [];
for (let t = Date.parse(FROM); t <= Date.parse(TO); t += 86400_000) days.push(new Date(t).toISOString().slice(0, 10));

// A tick after a long silence (collector down, ESI late) diffs two snapshots
// far apart, so far more orders vanish between them. If cancels leak in as
// front/empty fills, it should show most there. Every live tick has fills
// (hundreds across Jita), so a gap between fill timestamps is a gap in ticks.
const GAP_MIN = 12;
const tickClass = (gapMin, ts) => {
  if (gapMin > GAP_MIN) return 'first tick after a gap';
  const d = new Date(ts), m = d.getUTCHours() * 60 + d.getUTCMinutes();
  return m >= 655 && m <= 700 ? 'around downtime 10:55-11:40' : 'normal';
};
const byTick = {};   // class -> { ticks, exact, amb, front, empty } in ISK

const blank = () => ({ q: 0, k: 0, exact: 0, amb: 0, front: 0, empty: 0, inferredBuy: 0, inferredSell: 0 });
const tape = new Map();   // day -> { ticks: string[], perType: Map<id, blank()> }
const allTypes = new Set();
let prevTs = null, curTick = null, cls = null;
for (const d of days) {
  const text = dayText(d);
  if (!text) { log(`no fills for ${d}, skipped`); prevTs = null; continue; }
  const ticks = []; const perType = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.t !== curTick) {
      const ts = Date.parse(o.t);
      cls = prevTs == null ? 'normal' : tickClass((ts - prevTs) / 60000, ts);
      (byTick[cls] ??= { ticks: 0, exact: 0, amb: 0, front: 0, empty: 0 }).ticks++;
      curTick = o.t; prevTs = ts; ticks.push(o.t);
    }
    const kind = o.c === 'exact' ? 'exact' : KINDS.includes(o.r) ? o.r : 'front';
    let e = perType.get(o.i);
    if (!e) perType.set(o.i, (e = blank()));
    e.q += o.q; e.k += o.q * o.p; e[kind] += o.q;
    if (kind === 'front' || kind === 'empty') e[o.s === 'b' ? 'inferredBuy' : 'inferredSell'] += o.q;
    byTick[cls][kind] += o.q * o.p;
    allTypes.add(o.i);
  }
  tape.set(d, { ticks, perType });
}
if (!tape.size) { console.error('no fills in that range'); process.exit(1); }
log(`tape: ${tape.size} days, ${allTypes.size} types`);

// ------------------------------------------------------- ESI ground truth

const CACHE = process.env.HISTORY_CACHE
  || path.join(os.tmpdir(), `forge-history-${new Date().toISOString().slice(0, 10)}-from-${FROM}.json`);
const history = new Map(fs.existsSync(CACHE) ? Object.entries(JSON.parse(fs.readFileSync(CACHE, 'utf8'))).map(([k, v]) => [Number(k), v]) : []);
const want = [...allTypes].filter((id) => !history.has(id));
log(`ESI history: ${history.size} cached, ${want.length} to fetch`);

// ESI bans an IP that racks up 100 errors in its window, and this PC shares
// that IP with the MCP server. Pause well before the floor rather than at it.
let errRemain = 100, errResetAt = 0, failed = 0, done = 0;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchHistory(id) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    if (errRemain < 30 && Date.now() < errResetAt) await pause(errResetAt - Date.now() + 1000);
    let r;
    try {
      r = await fetch(`${ESI}/markets/${FORGE}/history/?type_id=${id}`, { headers: { Accept: 'application/json', 'User-Agent': UA } });
    } catch { await pause(2000 * attempt); continue; }
    const rem = r.headers.get('x-esi-error-limit-remain'), rst = r.headers.get('x-esi-error-limit-reset');
    if (rem != null) { errRemain = Number(rem); errResetAt = Date.now() + Number(rst || 60) * 1000; }
    if (r.ok) {
      try {
        // Keep FROM onward (the full history is ~400 rows a type). The cache
        // is named by FROM, so any later TO can reuse it.
        const rows = (await r.json()).filter((x) => x.date >= FROM);
        return Object.fromEntries(rows.map((x) => [x.date, [x.volume, x.average]]));
      } catch { await pause(2000 * attempt); continue; }
    }
    await r.body?.cancel();
    if (r.status === 404) return {};
    const wait = Number(r.headers.get('retry-after') || 0) * 1000 || 5000 * attempt;
    await pause(wait);
  }
  failed++;
  return null;
}
let next = 0;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (next < want.length) {
    const id = want[next++];
    const h = await fetchHistory(id);
    if (h) history.set(id, h);
    if (++done % 1000 === 0) {
      log(`  ${done}/${want.length} fetched${failed ? `, ${failed} failed` : ''}`);
      fs.writeFileSync(CACHE, JSON.stringify(Object.fromEntries(history)));
    }
  }
}));
fs.writeFileSync(CACHE, JSON.stringify(Object.fromEntries(history)));
log(`ESI history: ${history.size} types held, ${failed} failed`);

// ------------------------------------------------------------- comparison

let meta = { types: {}, groups: {}, categories: {} };
if (process.env.TYPE_META && fs.existsSync(process.env.TYPE_META)) meta = JSON.parse(fs.readFileSync(process.env.TYPE_META, 'utf8'));
const nm = (id) => meta.types?.[id]?.name || String(id);
const category = (id) => meta.categories?.[meta.groups?.[meta.types?.[id]?.group_id]?.category_id]?.name || 'unknown';

const maxGap = (ticks) => {
  const ts = ticks.map(Date.parse).sort((a, b) => a - b);
  const d0 = Date.parse(new Date(ts[0]).toISOString().slice(0, 10));
  let gap = (ts[0] - d0) / 60000;
  for (let i = 1; i < ts.length; i++) gap = Math.max(gap, (ts[i] - ts[i - 1]) / 60000);
  return Math.round(Math.max(gap, (d0 + 86400_000 - ts[ts.length - 1]) / 60000));
};

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };
const sum = (xs, f) => xs.reduce((s, r) => s + (typeof f === 'function' ? f(r) : r[f]), 0);
const pct = (n, d) => (d ? `${(n / d * 100).toFixed(0)}%` : '-');
const f2 = (x) => (x == null || !isFinite(x) ? '  - ' : x.toFixed(2));
const isk = (x) => (x >= 1e12 ? `${(x / 1e12).toFixed(1)}T` : x >= 1e9 ? `${(x / 1e9).toFixed(1)}B` : `${(x / 1e6).toFixed(0)}M`);

// Every type-day ESI says traded >= MINVOL units, INCLUDING the ones the tape
// saw nothing of (ratio 0). Leaving those out would flatter every figure.
const ZERO = blank();
const cmp = [];
const perDay = [];
for (const [d, { ticks, perType }] of tape) {
  const rows = [];
  for (const [id, h] of history) {
    const x = h[d];
    if (!x || x[0] < MINVOL) continue;
    const e = perType.get(id) || ZERO;
    const sure = e.exact + e.amb;
    rows.push({ d, id, ...e, sure, avg: x[1], rq: x[0], rk: x[0] * x[1], ratio: e.q / x[0], sureRatio: sure / x[0] });
  }
  cmp.push(...rows);
  const zero = rows.filter((r) => r.q === 0);
  perDay.push({ day: d, ticks: ticks.length, maxGapMin: maxGap(ticks), types: rows.length,
    floor: sum(rows, 'sure') / sum(rows, 'rq'), ceiling: sum(rows, 'q') / sum(rows, 'rq'),
    iskRatio: sum(rows, 'k') / sum(rows, 'rk'), median: median(rows.map((r) => r.ratio)),
    over: rows.filter((r) => r.ratio > 1.1).length / (rows.length || 1),
    zeroTypes: zero.length, zeroIskShare: sum(zero, 'rk') / (sum(rows, 'rk') || 1) });
}

const out = [];
const p = (s = '') => out.push(s);
const block = (label, xs) => {
  if (!xs.length) return;
  p(`  ${label.padEnd(30)} n=${String(xs.length).padStart(7)}  floor ${f2(sum(xs, 'sure') / sum(xs, 'rq'))}  ceiling ${f2(sum(xs, 'q') / sum(xs, 'rq'))}  ISK ${f2(sum(xs, 'k') / sum(xs, 'rk'))}  median ${f2(median(xs.map((r) => r.ratio)))}  >1.1 ${pct(xs.filter((r) => r.ratio > 1.1).length, xs.length).padStart(4)}  zero ${pct(xs.filter((r) => r.q === 0).length, xs.length).padStart(4)}  ESI ${isk(sum(xs, 'rk'))}`);
};

p(`TAPE VALIDATION ${FROM}..${TO}: every type-day ESI reports >= ${MINVOL} units for The Forge`);
p('ratio = tape units at Jita 4-4 / ESI units for the whole region');
p('floor = certain units only (exact+amb) / ESI;  ceiling = all tape units / ESI;  ISK = tape ISK / ESI ISK');
p();

// --- the control first: if this fails, nothing below means anything
const ctlN = cmp.filter((r) => r.sureRatio > 1.05);
p('CONTROL: certain units (an order that survived with less volume) cannot exceed the region total');
p(`  type-days with certain > 1.05 x ESI: ${ctlN.length} of ${cmp.length} (${(ctlN.length / cmp.length * 100).toFixed(2)}%);  > 1.5 x: ${cmp.filter((r) => r.sureRatio > 1.5).length}`);
const byTypeAll = new Map();
for (const r of cmp) { let a = byTypeAll.get(r.id); if (!a) byTypeAll.set(r.id, (a = [])); a.push(r); }
const pooledSureOver = [...byTypeAll].filter(([, xs]) => sum(xs, 'sure') > 1.02 * sum(xs, 'rq'));
p(`  types whose certain units, pooled over the range, exceed ESI by > 2%: ${pooledSureOver.length} of ${byTypeAll.size}`);
p('  worst single type-days by excess ISK (day-boundary smear can explain small ones):');
for (const r of [...ctlN].sort((a, b) => (b.sure - b.rq) * b.avg - (a.sure - a.rq) * a.avg).slice(0, 8)) {
  p(`    ${r.d}  ${nm(r.id).slice(0, 32).padEnd(32)} certain ${r.sure.toLocaleString().padStart(12)}  ESI ${r.rq.toLocaleString().padStart(12)}  x${f2(r.sureRatio)}`);
}
p();

p('PER DAY (gap = longest stretch with no tick; zero = types ESI saw trade that the tape saw nothing of)');
p('day          ticks  gap   types  floor  ceil   ISK    median  >1.1  zero  zero-ISK');
for (const r of perDay) {
  p(`${r.day}  ${String(r.ticks).padStart(5)}  ${String(r.maxGapMin).padStart(3)}m  ${String(r.types).padStart(5)}  ${f2(r.floor)}   ${f2(r.ceiling)}   ${f2(r.iskRatio)}   ${f2(r.median)}   ${pct(r.over, 1).padStart(4)}  ${String(r.zeroTypes).padStart(4)}  ${pct(r.zeroIskShare, 1).padStart(4)}`);
}

p();
p('POOLED');
block('all type-days', cmp);
const clean = new Set(perDay.filter((r) => r.maxGapMin <= 15).map((r) => r.day));
block('days with no gap > 15 min', cmp.filter((r) => clean.has(r.d)));
block('days WITH a gap > 15 min', cmp.filter((r) => !clean.has(r.d)));
block('type-days the tape saw at all', cmp.filter((r) => r.q > 0));
p();
p('distribution of per-type-day ratio (ceiling)');
for (const [lo, hi] of [[0, 1e-9], [1e-9, 0.5], [0.5, 0.75], [0.75, 0.9], [0.9, 1.1], [1.1, 1.5], [1.5, Infinity]]) {
  const n = cmp.filter((r) => r.ratio >= lo && r.ratio < hi).length;
  const label = lo === 0 ? '0 (unseen)' : hi === Infinity ? `> ${lo}` : `${lo === 1e-9 ? 0 : lo}-${hi}`;
  p(`  ${label.padEnd(11)} ${String(n).padStart(7)}  ${pct(n, cmp.length).padStart(4)}`);
}
p();
p('by ESI-reported units that day');
for (const [lo, hi] of [[MINVOL, 1e3], [1e3, 1e4], [1e4, 1e5], [1e5, 1e6], [1e6, Infinity]]) {
  block(`${lo.toLocaleString()}-${hi === Infinity ? '' : hi.toLocaleString()}`, cmp.filter((r) => r.rq >= lo && r.rq < hi));
}
p();
p('by ESI-reported ISK that day');
for (const [lo, hi] of [[0, 1e7], [1e7, 1e8], [1e8, 1e9], [1e9, 1e10], [1e10, Infinity]]) {
  block(`${isk(lo)}-${hi === Infinity ? '' : isk(hi)}`, cmp.filter((r) => r.rk >= lo && r.rk < hi));
}
p();
p('by category (largest ESI ISK first)');
const cats = new Map();
for (const r of cmp) { const c = category(r.id); let a = cats.get(c); if (!a) cats.set(c, (a = [])); a.push(r); }
for (const [c, xs] of [...cats].sort((a, b) => sum(b[1], 'rk') - sum(a[1], 'rk')).slice(0, 14)) block(c, xs);

p();
p('what the tape units are made of');
const mix = (label, xs) => {
  const t = sum(xs, 'q') || 1, inf = sum(xs, (r) => r.front + r.empty) || 1;
  p(`  ${label.padEnd(30)} exact ${pct(sum(xs, 'exact'), t).padStart(4)}  amb ${pct(sum(xs, 'amb'), t).padStart(4)}  front ${pct(sum(xs, 'front'), t).padStart(4)}  empty ${pct(sum(xs, 'empty'), t).padStart(4)}  | inferred on buy side ${pct(sum(xs, 'inferredBuy'), inf).padStart(4)}`);
};
mix('all', cmp);
mix('type-days ratio > 1.1', cmp.filter((r) => r.ratio > 1.1));
mix('type-days 0.9-1.1', cmp.filter((r) => r.ratio >= 0.9 && r.ratio <= 1.1));
mix('type-days 0 < ratio < 0.75', cmp.filter((r) => r.ratio > 0 && r.ratio < 0.75));
p();
p('by tick position (ISK, all types)');
for (const [c, v] of Object.entries(byTick)) {
  const t = KINDS.reduce((s, k) => s + v[k], 0) || 1;
  p(`  ${c.padEnd(30)} ticks ${String(v.ticks).padStart(6)}  ISK/tick ${isk(t / v.ticks).padStart(7)}  exact ${pct(v.exact, t).padStart(4)}  amb ${pct(v.amb, t).padStart(4)}  front ${pct(v.front, t).padStart(4)}  empty ${pct(v.empty, t).padStart(4)}`);
}

// Per type, pooled over the range: smear across midnight cancels out, and a
// type over 1 here is a systematic defect, not noise.
const minDays = Math.min(20, Math.ceil(tape.size / 2));
const typeRows = [...byTypeAll].filter(([, xs]) => xs.length >= minDays).map(([id, xs]) => ({
  id, days: xs.length, median: median(xs.map((r) => r.ratio)), pooled: sum(xs, 'q') / sum(xs, 'rq'),
  sure: sum(xs, 'sure') / sum(xs, 'rq'), overDays: xs.filter((r) => r.ratio > 1.1).length, zeroDays: xs.filter((r) => r.q === 0).length,
  inferred: sum(xs, (r) => r.front + r.empty) / (sum(xs, 'q') || 1), rk: sum(xs, 'rk'), category: category(id) }));
const show = (label, xs) => {
  p(label);
  for (const t of xs) {
    p(`  ${nm(t.id).slice(0, 32).padEnd(32)} ${String(t.id).padStart(6)}  ${t.category.slice(0, 10).padEnd(10)} days ${String(t.days).padStart(2)}  pooled ${f2(t.pooled)}  certain ${f2(t.sure)}  median ${f2(t.median)}  over-days ${String(t.overDays).padStart(2)}  zero-days ${String(t.zeroDays).padStart(2)}  inferred ${pct(t.inferred, 1).padStart(4)}  ESI ${isk(t.rk)}`);
  }
};
const totalRk = sum(typeRows, 'rk');
const overT = typeRows.filter((t) => t.pooled > 1.1), underT = typeRows.filter((t) => t.pooled < 0.5);
p();
p(`TYPES compared on >= ${minDays} days: ${typeRows.length} (${isk(totalRk)} of ESI trade)`);
p(`  pooled ratio > 1.1 (proven over-count): ${overT.length} types, ${pct(sum(overT, 'rk'), totalRk)} of ESI ISK`);
p(`  pooled ratio 0.75-1.1:                  ${typeRows.filter((t) => t.pooled >= 0.75 && t.pooled <= 1.1).length} types, ${pct(sum(typeRows.filter((t) => t.pooled >= 0.75 && t.pooled <= 1.1), 'rk'), totalRk)} of ESI ISK`);
p(`  pooled ratio < 0.5:                     ${underT.length} types, ${pct(sum(underT, 'rk'), totalRk)} of ESI ISK`);
show('systematic OVER-count (pooled > 1.1, most valuable first):', [...overT].sort((a, b) => b.rk - a.rk).slice(0, 15));
show('systematic UNDER-count (pooled < 0.5, most valuable first):', [...underT].sort((a, b) => b.rk - a.rk).slice(0, 15));
show('the 20 most valuable types:', [...typeRows].sort((a, b) => b.rk - a.rk).slice(0, 20));

console.log(out.join('\n'));
if (process.env.JSON_OUT) {
  fs.writeFileSync(process.env.JSON_OUT, JSON.stringify({ from: FROM, to: TO, minVolume: MINVOL, perDay, byTick, types: typeRows.map((t) => ({ ...t, name: nm(t.id) })) }, null, 1));
}
