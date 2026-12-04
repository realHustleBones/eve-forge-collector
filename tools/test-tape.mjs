// Unit tests for the fill-inference differ. Pure function, no network.
//   node tools/test-tape.mjs

import { diff, touches, settle, historyRef } from '../tape.mjs';

let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`);
  if (!ok) fail++;
};
const NOW = Date.parse('2026-09-15T18:00:00Z');
const FUTURE = NOW + 30 * 86400_000;
const PAST = NOW - 86400_000;
const mk = (rows) => new Map(rows.map(([id, t, p, v, b, e = FUTURE]) => [id, { t, p, v, b, e }]));
const only = (ev, k) => ev.filter((e) => e.k === k);

// 1 — partial fill on a resting ask
{
  const prev = mk([[1, 15614, 159900, 664, false]]);
  const now  = mk([[1, 15614, 159900,   6, false]]);
  const ev = diff(prev, now, NOW);
  check('partial fill is exact, with price and size',
    only(ev, 'fill'), [{ k: 'fill', i: 15614, p: 159900, q: 658, s: 'a', c: 'exact' }]);
}

// 2 — reprice alone is not a fill
{
  const prev = mk([[1, 15614, 165700, 95, false]]);
  const now  = mk([[1, 15614, 159900, 95, false]]);
  const ev = diff(prev, now, NOW);
  check('a reprice emits no fill', only(ev, 'fill').length, 0);
  check('a reprice is recorded with both prices',
    only(ev, 'reprice'), [{ k: 'reprice', i: 15614, from: 165700, to: 159900, q: 95, s: 'a' }]);
}

// 3 — reprice AND volume drop: price is ambiguous, so never exact
{
  const prev = mk([[1, 15614, 165700, 95, false]]);
  const now  = mk([[1, 15614, 159900, 80, false]]);
  const ev = diff(prev, now, NOW);
  check('fill alongside a reprice is downgraded to probable',
    only(ev, 'fill'), [{ k: 'fill', i: 15614, p: 165700, q: 15, s: 'a', c: 'probable', r: 'amb' }]);
}

// 4 — a vanished order AT the front is a fill; one BEHIND the touch is a cancel
{
  const prev = mk([
    [1, 15614, 159800, 150, false],   // front — swept
    [2, 15614, 159900, 664, false],   // front — swept
    [3, 15614, 170000, 500, false],   // deep — walked away
    [4, 15614, 163500,  29, false],   // survives, becomes the touch
  ]);
  const now = mk([[4, 15614, 163500, 29, false]]);
  const ev = diff(prev, now, NOW);
  check('orders in front of the surviving touch are probable fills',
    only(ev, 'fill').map((f) => [f.p, f.q, f.c]),
    [[159800, 150, 'probable'], [159900, 664, 'probable']]);
  check('an order behind the touch is a cancel',
    only(ev, 'cancel').map((c) => [c.p, c.q]), [[170000, 500]]);
}

// 5 — same logic inverted on the bid side
{
  const prev = mk([
    [1, 15614, 141900, 121, true],    // best bid — hit
    [2, 15614, 128500, 2750, true],   // deep — cancelled
    [3, 15614, 141800, 1784, true],   // survives
  ]);
  const now = mk([[3, 15614, 141800, 1784, true]]);
  const ev = diff(prev, now, NOW);
  check('a vanished best bid is a probable fill',
    only(ev, 'fill').map((f) => [f.p, f.q, f.s]), [[141900, 121, 'b']]);
  check('a deep vanished bid is a cancel',
    only(ev, 'cancel').map((c) => c.p), [128500]);
}

// 6 — expiry beats the fill/cancel guess
{
  const prev = mk([[1, 15614, 159900, 664, false, PAST]]);
  const ev = diff(prev, new Map(), NOW);
  check('an order past issued+duration is an expire, not a fill', only(ev, 'fill').length, 0);
  check('...and is labelled expire', only(ev, 'expire').length, 1);
}

// 7 — whole side clears: no surviving touch to compare against
{
  const prev = mk([[1, 15614, 159900, 664, false], [2, 15614, 160000, 1000, false]]);
  const ev = diff(prev, new Map(), NOW);
  check('when a side empties entirely every order counts as filled',
    only(ev, 'fill').reduce((s, f) => s + f.q, 0), 1664);
}

// 8 — a brand-new order is not an event
{
  const ev = diff(new Map(), mk([[9, 15614, 159900, 6, false]]), NOW);
  check('a new order_id emits nothing', ev.length, 0);
}

// 9 — volume going UP on the same id (shouldn't happen) must not emit a negative fill
{
  const prev = mk([[1, 15614, 159900, 10, false]]);
  const now  = mk([[1, 15614, 159900, 99, false]]);
  check('volume increasing emits no fill', only(diff(prev, now, NOW), 'fill').length, 0);
}

// 10 — touches picks best ask low and best bid high, per type
{
  const t = touches(mk([
    [1, 15614, 160000, 1, false], [2, 15614, 159900, 1, false],
    [3, 15614, 141800, 1, true],  [4, 15614, 141900, 1, true],
    [5, 28699,  95340, 1, false],
  ]));
  check('best ask is the lowest, best bid the highest', [t.get(15614).a, t.get(15614).b], [159900, 141900]);
  check('touches are per type', t.get(28699).a, 95340);
}

// 11 — the sweep we actually watched today, end to end
{
  const prev = mk([
    [1, 15614, 159800,  150, false],   // the opponent
    [2, 15614, 159900,  664, false],   // yours, nine orders collapsed to one for the test
    [3, 15614, 160000, 1000, false],   // the new block
    [4, 15614, 163500,   29, false],
  ]);
  const now = mk([
    [2, 15614, 159900,    6, false],   // 658 taken
    [3, 15614, 160000,  940, false],   // 60 taken
    [4, 15614, 163500,   29, false],
  ]);
  const f = only(diff(prev, now, NOW), 'fill');
  check('the 09-15 sweep reconstructs to 868 units', f.reduce((s, x) => s + x.q, 0), 868);
  check('...at the right prices and sizes',
    f.map((x) => [x.p, x.q, x.c]).sort(),
    [[159800, 150, 'probable'], [159900, 658, 'exact'], [160000, 60, 'exact']].sort());
}

// 12 — the reason tag on probable fills: which of the three kinds is it?
// This is the split that decides whether the tape is observation or guesswork,
// so each branch gets pinned down separately.
{
  // exact fills carry no reason at all
  const ev = diff(mk([[1, 15614, 159900, 664, false]]), mk([[1, 15614, 159900, 6, false]]), NOW);
  check('an exact fill carries no reason tag', 'r' in only(ev, 'fill')[0], false);
}
{
  // a live touch survives on the same side -> genuine inference
  const prev = mk([[1, 15614, 159800, 150, false], [2, 15614, 163500, 29, false]]);
  const now  = mk([[2, 15614, 163500, 29, false]]);
  check('a vanish ahead of a LIVE touch is tagged front',
    only(diff(prev, now, NOW), 'fill').map((f) => [f.p, f.r]), [[159800, 'front']]);
}
{
  // the whole side cleared -> nothing to compare against, so it is a default
  const prev = mk([[1, 15614, 159800, 150, false], [2, 15614, 163500, 29, false]]);
  check('a vanish with the side emptied is tagged empty',
    only(diff(prev, new Map(), NOW), 'fill').map((f) => [f.p, f.r]).sort(),
    [[159800, 'empty'], [163500, 'empty']].sort());
}
{
  // The subtle one: the TYPE is still on the book, but every ask is gone.
  // touches() leaves a = Infinity there, and `o.p <= Infinity` is always true,
  // so this silently looked like a front-of-queue fill before the tag existed.
  const prev = mk([[1, 15614, 159800, 150, false], [2, 15614, 141900, 121, true]]);
  const now  = mk([[2, 15614, 141900, 121, true]]);
  check('an emptied ASK side is tagged empty even though bids survive',
    only(diff(prev, now, NOW), 'fill').map((f) => [f.p, f.s, f.r]), [[159800, 'a', 'empty']]);
}
{
  // and the mirror image: bids all gone, asks still there
  const prev = mk([[1, 15614, 141900, 121, true], [2, 15614, 159800, 150, false]]);
  const now  = mk([[2, 15614, 159800, 150, false]]);
  check('an emptied BID side is tagged empty even though asks survive',
    only(diff(prev, now, NOW), 'fill').map((f) => [f.p, f.s, f.r]), [[141900, 'b', 'empty']]);
}
{
  // a cancel must still be a cancel, and carry no fill reason
  const prev = mk([[1, 15614, 170000, 500, false], [2, 15614, 163500, 29, false]]);
  const now  = mk([[2, 15614, 163500, 29, false]]);
  const ev = diff(prev, now, NOW);
  check('an order behind a live touch is still a cancel, untagged',
    [only(ev, 'cancel').map((c) => c.p), only(ev, 'fill').length], [[170000], 0]);
}

// 13 — cancel-and-replace must not read as a sweep
// Repricing keeps the order_id, so the differ already handles it. Pulling an
// order and re-posting it does NOT: the old id vanishes from the front of the
// book, which is identical to being swept. The tell is an identical order
// appearing the same tick under a new id.
{
  const prev = mk([[1, 15614, 159900, 664, false], [9, 15614, 163500, 29, false]]);
  const now  = mk([[2, 15614, 159900, 664, false], [9, 15614, 163500, 29, false]]);  // same order, new id
  const ev = diff(prev, now, NOW);
  check('an identical order reappearing is a replace, not a fill',
    [only(ev, 'fill').length, only(ev, 'replace').length], [0, 1]);
  check('...and the replace records what moved', only(ev, 'replace')[0],
    { k: 'replace', i: 15614, p: 159900, q: 664, s: 'a' });
}
{
  // the real one: 15,178,856 units of Noble Gas at 1.68, re-posted 2026-09-16
  const prev = mk([[1, 2310, 1.68, 15178856, true], [9, 2310, 1.60, 500, true]]);
  const now  = mk([[7, 2310, 1.68, 15178856, true], [9, 2310, 1.60, 500, true]]);
  const ev = diff(prev, now, NOW);
  check('the observed 15,178,856-unit Noble Gas phantom is caught',
    [only(ev, 'fill').length, only(ev, 'replace')[0].q], [0, 15178856]);
}
{
  // a DIFFERENT volume is a real change, not a re-post
  const prev = mk([[1, 15614, 159900, 664, false], [9, 15614, 163500, 29, false]]);
  const now  = mk([[2, 15614, 159900, 600, false], [9, 15614, 163500, 29, false]]);
  check('a re-post at a different size is still treated as a fill',
    only(diff(prev, now, NOW), 'fill').length, 1);
}
{
  // A re-post at a DIFFERENT price is deliberately not matched — pairing on
  // volume alone would be far too loose. The vanished order just falls through
  // to the normal test, and here that lands on cancel rather than fill: an ask
  // at 159,900 cannot have been swept when a 159,800 ask is still sitting
  // there. Being conservative in both directions is the point.
  const prev = mk([[1, 15614, 159900, 664, false], [9, 15614, 163500, 29, false]]);
  const now  = mk([[2, 15614, 159800, 664, false], [9, 15614, 163500, 29, false]]);
  const ev = diff(prev, now, NOW);
  check('a re-post at a different price is not matched as a replace',
    only(ev, 'replace').length, 0);
  check('...and being behind the new touch makes it a cancel, not a fill',
    [only(ev, 'fill').length, only(ev, 'cancel')[0].p], [0, 159900]);
}
{
  // two identical orders vanish, only one replacement appears
  const prev = mk([[1, 15614, 159900, 664, false], [2, 15614, 159900, 664, false], [9, 15614, 163500, 29, false]]);
  const now  = mk([[3, 15614, 159900, 664, false], [9, 15614, 163500, 29, false]]);
  const ev = diff(prev, now, NOW);
  check('one replacement can only absorb one vanished order',
    [only(ev, 'replace').length, only(ev, 'fill').length], [1, 1]);
}
{
  // expiry is certain, so it still wins over the replace guess
  const prev = mk([[1, 15614, 159900, 664, false, PAST]]);
  const now  = mk([[2, 15614, 159900, 664, false]]);
  const ev = diff(prev, now, NOW);
  check('an expired order is an expire even if an identical one appears',
    [only(ev, 'expire').length, only(ev, 'replace').length], [1, 0]);
}

// ---- price sanity: a vanished order far from the item's normal price
// Seen: 5,400,000 Standup Gram I bid at 0.01 ISK, pulled, booked as 5.4M units.
const REF = new Map([[47036, 8_700_000], [15614, 160_000], [3532, 1_000_000_000]]);
{
  const prev = mk([[1, 47036, 0.01, 5_400_000, true]]);
  const now  = mk([]);
  check('a pulled penny bid is rejected, not filled',
    diff(prev, now, NOW, { ref: REF }),
    [{ k: 'reject', why: 'price', i: 47036, p: 0.01, q: 5_400_000, s: 'b', r: 'empty', ref: 8_700_000 }]);
  check('...but with no reference prices it is still a fill, as before',
    only(diff(prev, now, NOW), 'fill').map((f) => [f.q, f.c, f.r]), [[5_400_000, 'probable', 'empty']]);
}
{
  const prev = mk([[1, 3532, 70_000_000_000, 1, false]]);
  check('a troll ask at 70x the normal price is rejected',
    only(diff(prev, mk([]), NOW, { ref: REF }), 'reject').map((e) => [e.p, e.s]), [[70_000_000_000, 'a']]);
}
{
  const prev = mk([[1, 15614, 159_800, 150, false], [9, 15614, 163_500, 29, false]]);
  const now  = mk([[9, 15614, 163_500, 29, false]]);
  const ev = diff(prev, now, NOW, { ref: REF });
  check('an order near its normal price is still a fill',
    [only(ev, 'reject').length, only(ev, 'fill').map((f) => [f.p, f.r])], [0, [[159_800, 'front']]]);
  check('...carrying its order id, so the worker can settle it next tick',
    only(ev, 'fill')[0].id, 1);
  check('...and the band edges come from the caller when given',
    only(diff(prev, now, NOW, { ref: REF, lo: 0.999, hi: 2 }), 'reject').length, 1);
}
{
  const prev = mk([[1, 28699, 0.01, 90, true]]);
  check('a type with no reference price is never rejected',
    [only(diff(prev, mk([]), NOW, { ref: REF }), 'reject').length, only(diff(prev, mk([]), NOW, { ref: REF }), 'fill').length], [0, 1]);
}

// ---- crossing edits: the trade is counted once, on the resting side
// Seen: 39,718,435 Compressed Scordite at 10.10, once as the bid's exact fill
// and again as the edited ask's amb fill.
{
  const prev = mk([[2, 15614, 163_500, 29, false], [5, 15614, 150_000, 100, true]]);
  const now  = mk([[2, 15614, 150_000, 19, false], [5, 15614, 150_000,  90, true]]);
  const ev = diff(prev, now, NOW);
  check('an ask edited down onto the bid is a cross, not a second fill',
    [only(ev, 'cross'), only(ev, 'fill').map((f) => [f.p, f.q, f.s, f.c])],
    [[{ k: 'cross', i: 15614, p: 150_000, q: 10, s: 'a' }], [[150_000, 10, 'b', 'exact']]]);
}
{
  const prev = mk([[2, 15614, 163_500, 29, false], [5, 15614, 150_000, 100, true]]);
  const now  = mk([[2, 15614, 163_500, 29, false], [5, 15614, 163_500,  90, true]]);
  check('a bid edited up onto the ask is a cross too',
    only(diff(prev, now, NOW), 'cross').map((e) => [e.p, e.q, e.s]), [[163_500, 10, 'b']]);
}
{
  const prev = mk([[2, 15614, 163_500, 29, false], [5, 15614, 150_000, 100, true]]);
  const now  = mk([[2, 15614, 155_000, 19, false], [5, 15614, 150_000, 100, true]]);
  const ev = diff(prev, now, NOW);
  check('a reprice that stops short of the other side stays an amb fill',
    [only(ev, 'cross').length, only(ev, 'fill').map((f) => [f.q, f.r])], [0, [[10, 'amb']]]);
}

// ---- historyRef: the fallback price for a type CCP does not price
{
  const row = (date, average, volume) => ({ date, average, volume, highest: average, lowest: average, order_count: 1 });
  check('history price is the median trading day',
    historyRef([row('2026-11-01', 100, 1), row('2026-11-02', 200, 3), row('2026-11-03', 300, 1)]), 200);
  check('...so one day of dumping millions into a penny bid does not drag it to nothing',
    historyRef([row('2026-11-01', 1e6, 1), row('2026-11-02', 1e6, 2), row('2026-11-03', 0.01, 5_000_000),
                row('2026-11-04', 1.1e6, 1), row('2026-11-05', 0.9e6, 1)]), 1e6);
  check('...over the most recent trading days, whatever order ESI sends them in',
    historyRef([row('2026-11-03', 300, 1), row('2026-10-01', 9_999, 50), row('2026-11-02', 100, 1)], 2), 200);
  check('...skipping rows with no volume',
    historyRef([row('2026-11-01', 100, 2), row('2026-11-02', 5_000, 0)]), 100);
  check('...and a type that never traded has no price, not zero',
    [historyRef([]), historyRef(null), historyRef([row('2026-11-01', 100, 0)])], [null, null, null]);
}
{
  // diff takes anything with get(), which is how the worker layers the fallback
  const ref = { get: (t) => (t === 99001 ? 1_000_000 : undefined) };
  const prev = mk([[1, 99001, 0.01, 1_000_000, true], [2, 99002, 0.01, 50, true]]);
  check('a layered reference rejects the priced type and leaves the unpriced one alone',
    diff(prev, mk([]), NOW, { ref }).map((e) => [e.k, e.i]), [['reject', 99001], ['fill', 99002]]);
}

// ---- settle: a held fill whose order is back on the next book never happened
{
  const pending = [{ id: 1, q: 6 }, { id: 2, q: 29 }];
  const book = mk([[2, 15614, 163_500, 29, false]]);
  const { confirmed, phantom } = settle(pending, book);
  check('settle keeps the order that stayed gone and drops the one that came back',
    [confirmed.map((f) => f.id), phantom.map((f) => f.id)], [[1], [2]]);
}

console.log(fail ? `\n${fail} check(s) failed` : '\nall checks passed');
process.exit(fail ? 1 : 0);
