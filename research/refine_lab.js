/**
 * Refining the gold book (owner, 26 Dec 2026: "refine our strategy"). Four questions, all rules fixed and committed
 * before the first run.
 *
 *   node research/refine_lab.js [runs]
 *
 * Why these: the live journal showed the PC offline for 121 of H4's 197 decision times between 7 Nov and 24 Dec 2026
 * (39% on time), and H4's worst live loss (11 Dec, about 2 R) came from the strategy stop, which is judged by the robot
 * on closes, not being watched, so only the 4 ATR broker stop was left. DESIGN 47 also asked for a 2008-22 test with
 * costs scaled to the price of the time.
 *
 * Fills: research/realism_lab.js's draw (live demo slippage, x3 near US news, 2% late +$3), 100 runs, median figures.
 * H4 = DonchianGold 1.09's rule (research/five_lab.js H4_CFG). R as everywhere; ratio = median total R / median worst drawdown.
 * OFFLINE model: the live on/off record of those 197 decisions, repeated from a random starting point in each run. Offline
 * the robot decides nothing and moves no stop; the stop and target already at the broker keep working.
 *
 * Q1  Broker stop closer (hardK, ATRs from entry): 4 now | 3 | 2.5 | 2 (= the strategy stop, resting at the broker).
 *     Pick on 2023-04..2024-12: best ratio with the OFFLINE model. PASS on 2025-01..2026-10-08 if all hold: ratio with
 *     OFFLINE better than today's 4; always-online median R at least 90% of today's; and on 2008-22 (scaled costs, always
 *     online) median R no more than 5 R below today's.
 * Q2  H4 only in the direction of the 126-day trend (DESIGN 46's picked signal: yesterday's daily close against the close
 *     126 days before it). PASS if all hold: on 2008-22 median R above the unfiltered rule in both 2008-14 and 2015-22
 *     under both cost models; above 0 there at scaled costs; and on 2023-04..2026-10-08 at least 90% of today's median R.
 *     Known beforehand: the 126-day signal itself was picked on 2008-16 and passed on 2017-26, so this is not fresh data.
 * Q3  Is H4's 2008-22 failure only a cost artefact? Today's rule, always online. Costs scaled: every dollar cost (spread,
 *     slippage draw) x price / the 2025-26 median price; bars without a spread get the 2025-26 median spread, scaled.
 *     Dollar costs: the draw unscaled, $0.30 spread where the file has 0 (as DESIGN 47).
 *     PASS (the edge holds there) if at scaled costs median PF is at least 1.10 and 90% of runs are above 0.
 * Q4  The book, always online, with the no-opposite rule (DESIGN 49), $50 a 1 R: B0 the four intraday + H4 with Asian at
 *     full risk (what is live: the chart's input still says 1.00) | B1 the same with Asian at half (the owner's 7 Nov
 *     decision) | B2 B1 without Dual Thrust and MOM_16 (flagged in DESIGN 37) | B3 H4 + R-Breaker | B4 H4 alone.
 *     Pick on 2023-24 by the worst-5% run's profit / drawdown. PASS on 2025-26 if that figure beats B1's and median profit is
 *     at least 90% of B1's. The four were flagged on these same years, so a pass is weak evidence.
 * RESULTS (26 Dec 2026, one run, 100 runs of random fills): Q1 today's 4 ATR picked, nothing to judge (no change). Q2 FAIL:
 * better in 2015-22 and in dollars, but not in 2008-14 at scaled costs (+24.9 R against +29.4 R). Q3 FAIL: PF 1.02, +7.9 R in
 * 15 years, about break-even. Q4 FAIL: B2 picked, better ratio on 2025-26 (3.94 against 3.78) but 69% of the profit.
 * Being offline as the live PC was cut H4 from +16.7 to +8.8 R (2023-24) and from +32.6 to +16.0 R (2025-26). DESIGN 50.
 * Nothing in the EAs changes unless its question passes. Research only: nothing here trades.
 */
const I = require('./intraday.js'), R = require('./daytrade.js');
const { findCalendar, loadReleases, firstFrom } = require('./calendar');
const RUNS = Number(process.argv[2]) || 100, MIN = 60000, DAY = 86400000;
const FROM = Date.UTC(2023, 3, 3), SPLIT = Date.UTC(2025, 0, 1), END = Date.UTC(2026, 9, 9);
const ONLINE = '00000000000000000000000000011000000000000000000001111011110000000000111011100100000000000000000000000111111111111111111111111110010111110000001110001111000000000111111000000011111101100000000111111';
const LIVE = [0.03, 0.03, 0.58, 0.16, 0.02, 0.378, 0.085, 1.085, 0.422, 0.11];
const H4_CFG = { dir: 'both', N: 20, M: 10, k: 2, ema: 100, maxBars: 60, barMin: 240, flat: false, swapLong: -5.92, swapShort: 3.67,
                 hardK: 4, targetR: 1.5, targetWait: true, maxStop: I.MAX_STOP, trail: { at: 1, dist: 0.5, broker: true },
                 firstEntryMin: 0, lastEntryMin: 24 * 60, flatMin: Infinity, from: -Infinity, to: Infinity };
const news = loadReleases(findCalendar(), null).times;
const nearNews = t => { const i = firstFrom(news, t - 30 * MIN); return i < news.length && news[i] <= t + 30 * MIN; };
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const slipper = (seed, scale) => { const r = rng(seed); return t => { let x = LIVE[Math.floor(r() * LIVE.length)]; if (nearNews(t)) x *= 3; if (r() < 0.02) x += 3; return x * (scale ? scale(t) : 1); }; };
const pct = (a, p) => { const s = a.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };
const med = a => pct(a, 50), f = (x, d = 1) => (x >= 0 ? '+' : '') + x.toFixed(d);

function st(tr, from, to) {
  const s = tr.filter(t => t.t >= from && t.t < to).sort((a, b) => a.exitT - b.exitT);
  let c = 0, pk = 0, dd = 0, W = 0, L = 0;
  s.forEach(t => { const r = t.r * (t.w === undefined ? 1 : t.w); c += r; pk = Math.max(pk, c); dd = Math.max(dd, pk - c); if (r > 0) W += r; else L -= r; });
  return { n: s.length, r: c, dd, pf: L ? W / L : Infinity, worst: s.length ? Math.min(...s.map(t => t.r)) : 0 };
}
const sum = ss => ({ n: med(ss.map(s => s.n)), r: med(ss.map(s => s.r)), dd: med(ss.map(s => s.dd)), pf: med(ss.map(s => s.pf)), pos: ss.filter(s => s.r > 0).length / ss.length,
                     ratio: med(ss.map(s => s.r)) / med(ss.map(s => s.dd)), r5: pct(ss.map(s => s.r / Math.max(s.dd, 1e-9)), 5), worst: med(ss.map(s => s.worst)) });
const line = (name, s) => console.log('  ' + name.padEnd(30) + String(s.n).padStart(5) + f(s.r).padStart(8) + ' R  dd ' + s.dd.toFixed(1).padStart(5) + '  ratio ' + s.ratio.toFixed(2).padStart(5) +
  '  PF ' + s.pf.toFixed(2) + '  runs>0 ' + (100 * s.pos).toFixed(0) + '%  worst trade ' + f(s.worst, 2) + ' R');

const h4 = R.toH4(R.load('XAUUSD.sml_H1.csv')), m15 = R.load('XAUUSD.sml_M15.csv');
const idx = new Map(h4.map((b, i) => [b.t, i])), serH = R.series(h4, H4_CFG);
const onlineFrom = start => t => ONLINE[(start + idx.get(t)) % ONLINE.length] === '1';
const h4runs = (extra, offline) => { const out = []; for (let k = 0; k < RUNS; k++) {
  const start = Math.floor(rng(400 + 7919 * k)() * ONLINE.length);
  out.push(R.simulate(h4, Object.assign({}, H4_CFG, { slipFn: slipper(1000 + k) }, extra, offline ? { online: onlineFrom(start) } : {}), serH)); } return out; };
const over = (runs, a, b) => sum(runs.map(tr => st(tr, a, b)));

// ---- 2008-22, two cost models
const rawL = R.toH4(R.load('XAUUSD.sml_H1_2008.csv', { fresh: true })), LF = Date.UTC(2008, 2, 1), LM = Date.UTC(2015, 0, 1), LT = Date.UTC(2023, 0, 1);
const recent = h4.filter(b => b.t >= SPLIT), P0 = med(recent.map(b => b.c)), SP0 = med(recent.map(b => b.sp));
const pxAt = new Map(rawL.map(b => [b.t, b.o]));
const scaled = rawL.map(b => Object.assign({}, b, { sp: b.t < Date.UTC(2021, 0, 1) || !b.sp ? SP0 * b.o / P0 : b.sp }));
const dollars = rawL.map(b => Object.assign({}, b, { sp: b.sp || 0.30 }));
const serL = R.series(rawL, H4_CFG);
const longRuns = (model, extra) => { const out = [], bars = model === 'scaled' ? scaled : dollars; for (let k = 0; k < RUNS; k++)
  out.push(R.simulate(bars, Object.assign({}, H4_CFG, { slipFn: slipper(3000 + k, model === 'scaled' ? t => pxAt.get(t) / P0 : null), to: LT }, extra), serL)); return out; };
console.log('2025-26 median price ' + P0.toFixed(0) + ', H4-bar spread ' + SP0.toFixed(3) + '; online share of the live record ' + (100 * [...ONLINE].filter(c => c === '1').length / ONLINE.length).toFixed(0) + '%');

// ---- Q1
console.log('\nQ1 broker stop distance');
const KS = [4, 3, 2.5, 2], q1 = {};
KS.forEach(K => { const on = h4runs({ hardK: K }), off = h4runs({ hardK: K }, true), lg = longRuns('scaled', { hardK: K });
  q1[K] = { offA: over(off, FROM, SPLIT), offB: over(off, SPLIT, END), onA: over(on, FROM, SPLIT), onB: over(on, SPLIT, END), lg: over(lg, LF, LT) };
  line(K + ' ATR 2023-24 offline', q1[K].offA); line(K + ' ATR 2023-24 online', q1[K].onA); line(K + ' ATR 2025-26 offline', q1[K].offB); line(K + ' ATR 2025-26 online', q1[K].onB); line(K + ' ATR 2008-22 online', q1[K].lg); });
const pk = KS.slice().sort((a, b) => q1[b].offA.ratio - q1[a].offA.ratio)[0];
const p1 = [q1[pk].offB.ratio > q1[4].offB.ratio, q1[pk].onB.r >= 0.9 * q1[4].onB.r, q1[pk].lg.r >= q1[4].lg.r - 5];
console.log('  picked on 2023-24: ' + pk + ' ATR; ' + (pk === 4 ? 'today stays, nothing to judge' : 'checks ' + p1.join(' / ') + ' -> ' + (p1.every(Boolean) ? 'PASS' : 'FAIL')));

// ---- Q2, Q3
console.log('\nQ2 slow-trend filter, Q3 scaled costs');
const d1 = R.load('XAUUSD.sml_D1_2008.csv', { fresh: true }), dT = d1.map(b => b.t);
const slow = t => { const d0 = Math.floor(t / DAY) * DAY; let i = firstFrom(dT, d0) - 1; return i >= 126 ? Math.sign(d1[i].c - d1[i - 126].c) : 0; };
const HALVES = [['2008-14', LF, LM], ['2015-22', LM, LT], ['2008-22', LF, LT]];
const q2 = {};
['scaled', 'dollars'].forEach(m => { const a = longRuns(m, {}), b = longRuns(m, { sideOk: (side, t) => side === slow(t) }); q2[m] = {};
  HALVES.forEach(([n, x, y]) => { q2[m][n] = [over(a, x, y), over(b, x, y)]; line(n + ' ' + m + ' today', q2[m][n][0]); line(n + ' ' + m + ' filtered', q2[m][n][1]); }); });
const nowA = over(h4runs({}), FROM, END), nowB = over(h4runs({ sideOk: (side, t) => side === slow(t) }), FROM, END);
line('2023-26 today', nowA); line('2023-26 filtered', nowB);
const better = ['scaled', 'dollars'].every(m => ['2008-14', '2015-22'].every(h => q2[m][h][1].r > q2[m][h][0].r));
const p2 = [better, q2.scaled['2008-22'][1].r > 0, nowB.r >= 0.9 * nowA.r];
console.log('  Q2 checks ' + p2.join(' / ') + ' -> ' + (p2.every(Boolean) ? 'PASS' : 'FAIL'));
const s3 = q2.scaled['2008-22'][0];
console.log('  Q3 PF ' + s3.pf.toFixed(2) + ', runs above 0 ' + (100 * s3.pos).toFixed(0) + '% -> ' + (s3.pf >= 1.1 && s3.pos >= 0.9 ? 'PASS' : 'FAIL'));

// ---- Q4
console.log('\nQ4 the book');
const P = I.portfolio(m15), books = { B0: { ASIAN_NARROW: 1, DUAL_THRUST: 1, R_BREAKER: 1, MOM_16: 1, H4: 1 }, B1: { ASIAN_NARROW: 0.5, DUAL_THRUST: 1, R_BREAKER: 1, MOM_16: 1, H4: 1 },
  B2: { ASIAN_NARROW: 0.5, R_BREAKER: 1, H4: 1 }, B3: { R_BREAKER: 1, H4: 1 }, B4: { H4: 1 } };
function noOpposite(list) { const kept = []; list.sort((a, b) => a.t - b.t).forEach(t => { let clash = false; for (let i = kept.length - 1; i >= 0 && t.t - kept[i].t < 20 * DAY; i--) if (kept[i].id !== t.id && kept[i].side !== t.side && kept[i].exitT > t.t) { clash = true; break; } if (!clash) kept.push(t); }); return kept; }
const raw = []; for (let k = 0; k < RUNS; k++) { const slipFn = slipper(5000 + k), o = {};
  Object.keys(P).forEach(id => { o[id] = I.backtest(m15, P[id], { slip: I.COSTS.real.slip, slipFn }); }); o.H4 = R.simulate(h4, Object.assign({}, H4_CFG, { slipFn }), serH); raw.push(o); }
const q4 = {};
Object.entries(books).forEach(([b, w]) => { const rs = raw.map(o => noOpposite([].concat(...Object.keys(w).map(id => o[id].map(t => Object.assign({ id, w: w[id] }, t))))));
  q4[b] = { a: over(rs, FROM, SPLIT), b: over(rs, SPLIT, END) }; line(b + ' 2023-24', q4[b].a); line(b + ' 2025-26', q4[b].b); console.log('     worst-5% ratio ' + q4[b].a.r5.toFixed(2) + ' / ' + q4[b].b.r5.toFixed(2)); });
const p4k = ['B1', 'B2', 'B3', 'B4'].sort((x, y) => q4[y].a.r5 - q4[x].a.r5)[0];
const p4 = [q4[p4k].b.r5 > q4.B1.b.r5, q4[p4k].b.r >= 0.9 * q4.B1.b.r];
console.log('  picked on 2023-24: ' + p4k + '; ' + (p4k === 'B1' ? 'the decided book stays' : 'checks ' + p4.join(' / ') + ' -> ' + (p4.every(Boolean) ? 'PASS' : 'FAIL')));
