// Tests for tools/pull-archive.mjs — the copy that lets the volume prune depth.
//   node tools/test-pull.mjs
//
// Serves a real archive through the real reader and points the puller at it.
// What matters here is what must NOT happen: a cut-off download kept as if it
// were whole, the open day copied half-written, or a run reporting success
// while a closed day is still only on the worker.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import net from 'node:net';
import { execFile } from 'node:child_process';

let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`);
  if (!ok) fail++;
};
const freePort = () => new Promise((res) => {
  const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); });
});
const w = (p, body) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); };
const dayOff = (n) => new Date(Date.now() - n * 86400_000).toISOString().slice(0, 10);

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pull-vol-'));
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'pull-pc-'));
const REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'pull-ship-'));
process.env.REPO_DIR = REPO;

const D1 = dayOff(3), D2 = dayOff(2), CUT = dayOff(1), OPEN = dayOff(0);
const depthRow = (d) => JSON.stringify({ t: `${d}T10:00:00.000Z`, i: 15614, b: [[141900, 121, 1]], a: [[159900, 6, 1]] }) + '\n';
const fillRow = (d) => JSON.stringify({ t: `${d}T10:00:00.000Z`, i: 15614, p: 159900, q: 658, s: 'a', c: 'exact' }) + '\n';
const tobBody = (d) => `timestamp,type_id,best_buy,best_sell\n${d}T10:00:00.000Z,15614,141900,159900\n`;

for (const d of [D1, D2, CUT]) {
  w(path.join(ROOT, 'depth', `${d}.ndjson.gz`), zlib.gzipSync(depthRow(d).repeat(500)));
  w(path.join(ROOT, 'fills', `${d}.ndjson.gz`), zlib.gzipSync(fillRow(d)));
  w(path.join(ROOT, 'data', d.slice(0, 7), `${d}.csv.gz`), zlib.gzipSync(tobBody(d)));
}
// Seeded history that ships in the repo and was never on the volume: /days lists
// it, /raw answers 404. Must not count as missing, or every run would fail.
const SEEDED = dayOff(30);
w(path.join(REPO, 'data', SEEDED.slice(0, 7), `${SEEDED}.csv`), tobBody(SEEDED));
// The open day: still being appended, never zipped.
w(path.join(ROOT, 'depth', `${OPEN}.ndjson`), depthRow(OPEN));
w(path.join(ROOT, 'fills', `${OPEN}.ndjson`), fillRow(OPEN));

const { makeReader } = await import('../read.mjs');
const reader = makeReader({ root: ROOT });
const port = await freePort();
let truncate = true;   // serve CUT's depth file cut in half, like a dropped connection
const srv = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (truncate && u.pathname === '/raw' && u.searchParams.get('set') === 'depth' && u.searchParams.get('day') === CUT) {
    const buf = fs.readFileSync(path.join(ROOT, 'depth', `${CUT}.ndjson.gz`));
    res.writeHead(200, { 'Content-Disposition': `attachment; filename="depth-${CUT}.ndjson.gz"` });
    res.end(buf.subarray(0, buf.length >> 1));
    return;
  }
  if (await reader(req, res)) return;
  res.writeHead(404); res.end('{}');
});
await new Promise((r) => srv.listen(port, r));

const run = () => new Promise((res) => {
  execFile(process.execPath, [path.join(import.meta.dirname, 'pull-archive.mjs')],
    { env: { ...process.env, COLLECTOR_URL: `http://127.0.0.1:${port}`, OUT_DIR: OUT } },
    (err, stdout, stderr) => res({ code: err ? err.code ?? 1 : 0, out: String(stderr) }));
});
const has = (...p) => fs.existsSync(path.join(OUT, ...p));
const status = () => JSON.parse(fs.readFileSync(path.join(OUT, 'last-pull.json'), 'utf8'));

// --- run 1: one depth day arrives truncated
let r = await run();
check('truncated download -> exit 1', r.code, 1);
check('truncated day is not kept', has('depth', `${CUT}.ndjson.gz`), false);
check('no .part left behind', has('depth', `${CUT}.ndjson.gz.part`), false);
check('status names the missing day', status().missing, { depth: [CUT] });
check('whole closed depth days landed', [has('depth', `${D1}.ndjson.gz`), has('depth', `${D2}.ndjson.gz`)], [true, true]);
check('fills landed', [D1, D2, CUT].map((d) => has('fills', `${d}.ndjson.gz`)), [true, true, true]);
check('tob landed under its month', has('data', D1.slice(0, 7), `${D1}.csv.gz`), true);
check('open day is never pulled', [has('depth', `${OPEN}.ndjson.gz`), has('fills', `${OPEN}.ndjson.gz`)], [false, false]);
check('pulled bytes are identical to the worker',
  fs.readFileSync(path.join(OUT, 'depth', `${D1}.ndjson.gz`)).equals(fs.readFileSync(path.join(ROOT, 'depth', `${D1}.ndjson.gz`))), true);

// --- run 2: the connection is fine now
truncate = false;
r = await run();
check('retry run -> exit 0', r.code, 0);
check('previously truncated day now here', has('depth', `${CUT}.ndjson.gz`), true);
check('only the missing day was fetched', status().pulled, 1);
check('status ok', status().ok, true);
check('repo-only tob day is not missing', [status().missing, status().notOnVolume.tob], [{}, 1]);

// --- run 3: nothing to do
r = await run();
check('idle run -> exit 0, nothing pulled', [r.code, status().pulled], [0, 0]);

// --- the PC archive reads back through the real reader
const pc = makeReader({ root: OUT });
const got = await new Promise((resolve) => {
  const s = http.createServer(async (req, res) => { if (!(await pc(req, res))) { res.writeHead(404); res.end(); } });
  s.listen(0, async () => {
    const p = s.address().port;
    const j = await (await fetch(`http://127.0.0.1:${p}/depth?type=15614&day=${D1}`)).json();
    s.close(); resolve(j);
  });
});
check('read.mjs serves depth from the PC archive', got.n, 500);

srv.close();
for (const d of [ROOT, OUT, REPO]) fs.rmSync(d, { recursive: true, force: true });
console.log(fail ? `\n${fail} check(s) FAILED` : '\nall checks passed');
process.exit(fail ? 1 : 0);
