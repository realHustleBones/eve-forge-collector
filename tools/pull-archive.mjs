// pull-archive.mjs — copy the worker's closed day files down to this PC, so the
// Railway volume can roll depth off (RETAIN_DAYS) without losing it.
//
//   node tools/pull-archive.mjs
//
//   COLLECTOR_URL   https://<app>.up.railway.app   (required)
//   READ_TOKEN      if the worker sets one, passed through as ?k=
//   OUT_DIR         default G:/My Drive/EVE/forge-archive (Google Drive for desktop)
//   SETS            default depth,fills,tob
//
// The layout on disk is the volume's own, so read.mjs's makeReader({ root:
// OUT_DIR }) can serve this archive exactly as the worker serves its volume:
//
//   depth/YYYY-MM-DD.ndjson.gz
//   fills/YYYY-MM-DD.ndjson.gz
//   data/YYYY-MM/YYYY-MM-DD.csv.gz
//
// Only CLOSED days are copied, and only in the form the worker serves once a
// day closes (.gz). A closed day never changes again, so a file already here is
// never fetched twice. The open UTC day, and a just-closed day the worker has
// not zipped yet, are left for the next run.
//
// Nothing is trusted until it has been read back: each download lands as
// .part, is gunzipped end to end (gzip's CRC and length trailer catch a cut-off
// or corrupted transfer), and only then is renamed into place. The worker
// streams /raw with no Content-Length, so this is the only truncation check.
//
// Exit code is 1 if any closed day on the worker is still missing here after
// the run. That is the signal that matters: with RETAIN_DAYS set, a day the
// worker prunes before this PC copies it is gone for good.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const BASE = (process.env.COLLECTOR_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.READ_TOKEN || '';
const OUT = process.env.OUT_DIR || 'G:/My Drive/EVE/forge-archive';
const SETS = (process.env.SETS || 'depth,fills,tob').split(',').map((s) => s.trim()).filter(Boolean);
const TRIES = 3;

if (!BASE) {
  console.error('COLLECTOR_URL is not set — nothing to pull from.');
  process.exit(2);
}

// OUT_DIR may sit on a mounted drive (Google Drive for desktop is G:). If that
// drive is not mounted — the app not started yet after a reboot — say so and
// stop, rather than failing on the first mkdir with an ENOENT nobody can read.
// The next run catches up: closed days stay on the worker for RETAIN_DAYS.
if (!fs.existsSync(path.parse(path.resolve(OUT)).root)) {
  console.error(`[${new Date().toISOString()}] ${path.parse(path.resolve(OUT)).root} is not mounted — skipping this run`);
  process.exit(1);
}
fs.mkdirSync(OUT, { recursive: true });
const LOG = path.join(OUT, 'pull.log');
const log = (...a) => {
  const line = `[${new Date().toISOString()}] ${a.join(' ')}`;
  console.error(line);
  fs.appendFileSync(LOG, line + '\n');
};
const q = (extra) => (TOKEN ? `${extra}&k=${encodeURIComponent(TOKEN)}` : extra);
const todayUTC = () => new Date().toISOString().slice(0, 10);

const target = (set, day) => (set === 'tob'
  ? path.join(OUT, 'data', day.slice(0, 7), `${day}.csv.gz`)
  : path.join(OUT, set, `${day}.ndjson.gz`));

async function getJSON(route) {
  const r = await fetch(`${BASE}${route}`, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error(`${route} -> HTTP ${r.status}`);
  return r.json();
}

// Read the whole file back through gunzip. Throws on a bad CRC, a short file or
// a broken stream. For ndjson the last line must also parse: a day file is
// written a line at a time, so a closed day ends on a complete record.
async function verify(file, set) {
  const input = fs.createReadStream(file).pipe(zlib.createGunzip());
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let lines = 0, last = '';
  for await (const l of rl) { if (l) { lines++; last = l; } }
  if (!lines) throw new Error('empty after gunzip');
  if (set !== 'tob') JSON.parse(last);
  return lines;
}

// 'pulled' | 'open' (not closed/zipped yet) | 'absent' (worker has no file)
async function pullDay(set, day) {
  const dest = target(set, day);
  const part = dest + '.part';
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  const r = await fetch(`${BASE}/raw?${q(`set=${set}&day=${day}`)}`);
  if (r.status === 404) { await r.body?.cancel(); return { state: 'absent' }; }
  if (!r.ok) { await r.body?.cancel(); throw new Error(`/raw ${set} ${day} -> HTTP ${r.status}`); }
  const cd = r.headers.get('content-disposition') || '';
  if (!/\.gz"?\s*$/.test(cd)) { await r.body?.cancel(); return { state: 'open' }; }

  try {
    await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(part));
    const lines = await verify(part, set);
    const bytes = fs.statSync(part).size;
    fs.renameSync(part, dest);
    return { state: 'pulled', bytes, lines };
  } catch (e) {
    fs.rmSync(part, { force: true });
    throw e;
  }
}

async function main() {
  const t0 = Date.now();
  const today = todayUTC();
  const days = await getJSON(`/days?${q('')}`);
  const remote = { depth: days.depth || [], fills: days.fills || [], tob: days.tob || [] };

  // /days lists top-of-book days from BOTH roots, but /raw serves only the
  // volume's. Days that exist only in the repo's seeded history (2026-08-06 to
  // 2026-09-14) answer 404: they are not on the volume, so nothing can prune
  // them, and git already holds them. They are not missing.
  const absent = Object.fromEntries(SETS.map((s) => [s, new Set()]));
  let pulled = 0, bytes = 0, failed = 0;
  for (const set of SETS) {
    const closed = remote[set].filter((d) => d < today);
    const todo = closed.filter((d) => !fs.existsSync(target(set, d)));
    log(`${set}: worker has ${remote[set].length} days, ${closed.length} closed, ${todo.length} to pull`);
    for (const day of todo) {
      for (let attempt = 1; attempt <= TRIES; attempt++) {
        try {
          const got = await pullDay(set, day);
          if (got.state === 'pulled') {
            pulled++; bytes += got.bytes;
            log(`  ${set} ${day}: ${(got.bytes / 1e6).toFixed(1)} MB, ${got.lines} rows, verified`);
          } else if (got.state === 'open') {
            log(`  ${set} ${day}: not zipped yet, next run`);
          } else {
            absent[set].add(day);
          }
          break;
        } catch (e) {
          log(`  ${set} ${day}: attempt ${attempt} failed — ${e.message}`);
          if (attempt === TRIES) failed++;
          else await new Promise((res) => setTimeout(res, 5000 * attempt));
        }
      }
    }
    if (absent[set].size) log(`  ${set}: ${absent[set].size} listed days are not on the volume (repo-only history), skipped`);
  }

  // Coverage, measured after the run rather than assumed from it.
  const missing = {};
  for (const set of SETS) {
    const m = remote[set].filter((d) => d < today && !absent[set].has(d) && !fs.existsSync(target(set, d)));
    if (m.length) missing[set] = m;
  }
  const status = {
    at: new Date().toISOString(),
    ok: Object.keys(missing).length === 0 && failed === 0,
    pulled, mb: +(bytes / 1e6).toFixed(1), failed,
    notOnVolume: Object.fromEntries(SETS.map((s) => [s, absent[s].size])),
    oldestOnWorker: Object.fromEntries(SETS.map((s) => [s, remote[s][0] ?? null])),
    missing,
    seconds: Math.round((Date.now() - t0) / 1000),
  };
  fs.writeFileSync(path.join(OUT, 'last-pull.json'), JSON.stringify(status, null, 2));
  log(`done — ${pulled} pulled (${status.mb} MB), ${failed} failed, ` +
      (status.ok ? 'every closed day is here' : `MISSING ${JSON.stringify(missing)}`));
  // exitCode, not exit(): on Windows, process.exit() while fetch's keep-alive
  // sockets are still closing can abort the process (0xC0000409), which would
  // turn a clean run into a failure in Task Scheduler.
  process.exitCode = status.ok ? 0 : 1;
}

main().catch((e) => { log('FATAL', e.message); process.exitCode = 1; });
