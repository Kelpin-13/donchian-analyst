/**
 * Momentum 16:00 (MOM_16), the strategy that trades most often (owner, 13 Dec 2026: "which strategies is triggered the most,
 * lets focus on that only, and do a complete and detail backtest for that"). Rules and pass tests fixed and committed
 * before the first run.
 *
 *   node research/mom16_lab.js [runs]      -> data/reports/mom16.json (for research/mom16_report.js)
 *
 * The strategy, exactly as GoldIntraday 1.17 trades it (research/intraday.js portfolio()): at 16:00 server time (the
 * close of the 15:45 15-minute bar), if gold is above the day's open, buy; if below, sell short; only in the direction
 * of the 4-hour trend (last closed 4-hour bar above / below its 100-bar EMA). Stop 0.5 x the previous day's ATR(14),
 * take-profit 1.5 x the stop, out at the 23:00 session end at the latest; one trade a day; skipped when the stop would
 * cost over $150 at 1 oz. 0.5% risk a trade = $50 a 1 R on $10,000, not compounded.
 *
 * A. Description (no pass or fail): 2023-04-03 to 2026-10-08 (15-minute bars), research costs and 200 runs of
 *    realistic fills (research/realism_lab.js's model: live demo slippage, x3 near US news, 2% of fills $3 late).
 *    Trades, wins, average win and loss, expectancy, profit factor, worst drawdown, longest losing streak, by year,
 *    by month, long vs short, exit reasons, design years 2023-24 against 2025-26, the held-out month (9 Oct - 6 Nov
 *    2026), and holding gold over the same window.
 * B. Luck test (PASS / FAIL): on the same days, same entry time, same stop, take-profit and exit, the direction is a
 *    coin flip; 200 runs, each with its own realistic fills. PASS if the real rule's median total R (realistic fills)
 *    is above the 95th percentile of the coin-flip runs' total R. For information, a second control: on the same
 *    signal days, always trade the 4-hour trend's direction (is the day's move adding anything over the trend?).
 * C. Long history (PASS / FAIL): the same rule on the 2008-2022 hourly file (bars timed to close at 16:00 exactly as
 *    the 15:45 bar does; stop and take-profit checked on hourly bars, which is coarser). Those 15 years were never used
 *    for any choice. Fills: the file's spread (zero in early years) plus $0.50 a side, as the H4 long test.
 *    PASS if 2008-2022 total R is above 0. GATE first: the hourly version on 2023-04 to 2026-10 must give a total R
 *    of the same sign as the 15-minute one and a trade count within 15% of it; if not, C is reported as unreliable.
 * Robustness already measured and quoted, not rerun: neighbouring signal hours (research/plateau_lab.js, DESIGN 37:
 *    15:00 and 17:00 lose money, flagged as curve-fit) and shuffled bars (research/random_data_lab.js, DESIGN 38:
 *    p < 0.005, but not on 2025-26 alone, p = 0.34).
 * Verdict written beforehand: B and C both PASS -> "evidence holds"; either FAIL -> the report says which, and that the
 *    edge is not established. Nothing in the EA is changed by this study.
 * Added after the run, information only (the verdict is not changed): C repeated at $0 and $0.25 extra a side, and the
 *   median stop in dollars by year, because this strategy's stops are small and costs weigh more on them.
 * Research only: nothing here trades.
 */
const fs = require('fs'), path = require('path');
const I = require('./intraday.js');
const R = require('./daytrade.js');
const { findCalendar, loadReleases, firstFrom } = require('./calendar');

const RUNS = Number(process.argv[2]) || 200;
const DAY = 86400000, MIN = 60000, FROM = Date.UTC(2023, 3, 3), SPLIT = Date.UTC(2025, 0, 1), RISK_USD = 50, ACCOUNT = 10000;
const FRESH = R.FRESH_FROM, FRESH_TO = Date.UTC(2026, 10, 7), LONG_FROM = Date.UTC(2008, 1, 1), LONG_TO = Date.UTC(2023, 0, 1);
const LIVE = [0.03, 0.03, 0.58, 0.16, 0.02, 0.378, 0.085, 1.085, 0.422, 0.11];
const cal = loadReleases(findCalendar(), null), news = cal.times;
const nearNews = t => { const i = firstFrom(news, t - 30 * MIN); return i < news.length && news[i] <= t + 30 * MIN; };
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const slipper = seed => { const r = rng(seed); return t => { let x = LIVE[Math.floor(r() * LIVE.length)]; if (nearNews(t)) x *= 3; if (r() < 0.02) x += 3; return x; }; };
const pct = (a, p) => { const s = a.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };
const day = t => new Date(t).toISOString().slice(0, 10);

/** The live strategy, and two controls built on the same signal days. */
function mom16(bars) { return I.portfolio(bars).MOM_16; }
function coinFlip(S, seed) {                         // same days, same everything, random direction
  const r = rng(seed);
  return Object.assign({}, S, { onClose: (i, pos, D, n) => { const d = S.onClose(i, pos, D, n); if (d && d.enter) d.enter = Object.assign({}, d.enter, { side: r() < 0.5 ? 1 : -1 }); return d; } });
}
function trendOnly(bars) {                           // every 16:00 signal day, the 4-hour trend's direction, ignoring the day's move
  const base = I.strategies(bars).find(s => s.name === 'Intraday momentum: day open -> 16:00 direction, held to session end');
  const trend = I.h4Trend(bars);
  const S = Object.assign({}, base, { onClose: (i, pos, D, n) => { const d = base.onClose(i, pos, D, n); if (d && d.enter) { if (!trend[i]) return null; d.enter = Object.assign({}, d.enter, { side: trend[i] }); } return d; } });
  return Object.assign(I.withTarget(S, I.TARGETS.MOM_16), { maxStop: I.MAX_STOP });
}
const run = (bars, S, slipFn, extraSlip) => I.backtest(bars, S, { slip: I.COSTS.real.slip + (extraSlip || 0), slipFn });

function stats(tr, from, to) {
  const s = tr.filter(t => t.t >= from && t.t < to).sort((a, b) => a.exitT - b.exitT);
  const wins = s.filter(t => t.r > 0), losses = s.filter(t => t.r <= 0);
  const W = wins.reduce((a, t) => a + t.r, 0), L = -losses.reduce((a, t) => a + t.r, 0);
  let eq = ACCOUNT, pk = eq, dd = 0, streak = 0, worstStreak = 0;
  s.forEach(t => { eq += t.r * RISK_USD; pk = Math.max(pk, eq); dd = Math.max(dd, (pk - eq) / pk); streak = t.r <= 0 ? streak + 1 : 0; worstStreak = Math.max(worstStreak, streak); });
  const weeks = Math.max(1, (to === Infinity ? (s.length ? s[s.length - 1].exitT : from) : to) - from) / (7 * DAY);
  return { n: s.length, r: W - L, net: (W - L) * RISK_USD, win: s.length ? wins.length / s.length : 0,
           avgWin: wins.length ? W / wins.length : 0, avgLoss: losses.length ? -L / losses.length : 0, exp: s.length ? (W - L) / s.length : 0,
           pf: L ? W / L : null, dd, streak: worstStreak, perWeek: s.length / weeks };
}
const by = (tr, key) => { const o = {}; tr.forEach(t => { const k = key(t); (o[k] = o[k] || []).push(t); }); return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, stats(v, -Infinity, Infinity)])); };

// ---- A. the 15-minute record
const m15 = R.load('XAUUSD.sml_M15.csv'), END = m15[m15.length - 1].t + DAY;
const S = mom16(m15);
const base = run(m15, S, null).filter(t => t.t >= FROM);
const real = [];
for (let k = 0; k < RUNS; k++) real.push(run(m15, S, slipper(1000 + k)).filter(t => t.t >= FROM));
const realStats = real.map(tr => stats(tr, FROM, END));
const med = real[realStats.map((s, i) => [s.r, i]).sort((a, b) => a[0] - b[0])[Math.floor(RUNS / 2)][1]];
const curve = tr => { let eq = ACCOUNT; const o = new Map(); tr.slice().sort((a, b) => a.exitT - b.exitT).forEach(t => { eq += t.r * RISK_USD; o.set(day(t.exitT), +eq.toFixed(2)); }); return [...o.entries()]; };
const band = (() => {
  const curves = real.map(curve), days = [...new Set(curves.flatMap(c => c.map(p => p[0])))].sort();
  const at = curves.map(c => { const m = new Map(c); let last = ACCOUNT; return days.map(d => (last = m.has(d) ? m.get(d) : last)); });
  return days.map((d, i) => [d, pct(at.map(a => a[i]), 5), pct(at.map(a => a[i]), 95)]).filter((x, i, a) => i % 3 === 0 || i === a.length - 1);
})();
const d1 = R.load('XAUUSD.sml_D1_2008.csv', { fresh: true });
const goldEq = d1.filter(b => b.t >= FROM && b.t < END), goldRet = goldEq[goldEq.length - 1].c / goldEq[0].c - 1;
let gpk = 0, gdd = 0; goldEq.forEach(b => { gpk = Math.max(gpk, b.c); gdd = Math.max(gdd, 1 - b.c / gpk); });

// ---- B. luck test
const flips = [];
for (let k = 0; k < RUNS; k++) flips.push(stats(run(m15, coinFlip(S, 7000 + k), slipper(3000 + k)).filter(t => t.t >= FROM), FROM, END).r);
const T = trendOnly(m15), trendRuns = [];
for (let k = 0; k < RUNS; k++) trendRuns.push(stats(run(m15, T, slipper(5000 + k)).filter(t => t.t >= FROM), FROM, END));
const realMedR = pct(realStats.map(s => s.r), 50), flipP95 = pct(flips, 95), passB = realMedR > flipP95;

// ---- held-out month
const m15f = R.load('XAUUSD.sml_M15.csv', { fresh: true }), Sf = mom16(m15f);
const freshBase = stats(run(m15f, Sf, null), FRESH, FRESH_TO), freshRuns = [];
for (let k = 0; k < RUNS; k++) freshRuns.push(stats(run(m15f, Sf, slipper(9000 + k)), FRESH, FRESH_TO).r);

// ---- C. long history on hourly bars, timed so the 15:00-16:00 bar is read as the bar closing at 16:00
const shift = bars => bars.map(b => Object.assign({}, b, { t: b.t + 45 * MIN }));
const h1L = shift(R.load('XAUUSD.sml_H1_2008.csv', { fresh: true })), SL = mom16(h1L);
const longTr = run(h1L, SL, null, 0.5);
const gateH1 = stats(longTr, FROM, END), gateM15 = stats(base, FROM, END);
const gate = Math.sign(gateH1.r) === Math.sign(gateM15.r) && Math.abs(gateH1.n - gateM15.n) <= 0.15 * gateM15.n;
const long = stats(longTr, LONG_FROM, LONG_TO), passC = gate && long.r > 0;
const costSweep = [0, 0.25, 0.5].map(x => ({ extra: x, s: stats(run(h1L, SL, null, x), LONG_FROM, LONG_TO) }));
const stopByYear = (() => { const o = {}; run(h1L, SL, null, 0).forEach(t => { const y = day(t.t).slice(0, 4); (o[y] = o[y] || []).push(t.risk); }); return Object.fromEntries(Object.entries(o).map(([y, a]) => [y, a.sort((x, z) => x - z)[a.length >> 1]])); })();
const longYears = by(longTr.filter(t => t.t >= LONG_FROM), t => day(t.t).slice(0, 4));

const out = {
  built: day(Date.now()), from: day(FROM), to: day(END - DAY), runs: RUNS,
  rules: { stopAtr: 0.5, targetR: I.TARGETS.MOM_16, sessionEnd: '23:00', maxStop: I.MAX_STOP },
  base: { all: stats(base, FROM, END), a: stats(base, FROM, SPLIT), b: stats(base, SPLIT, END),
          years: by(base, t => day(t.t).slice(0, 4)), months: by(base, t => day(t.t).slice(5, 7)), sides: by(base, t => t.side > 0 ? 'long' : 'short'),
          exits: by(base, t => t.why), eq: curve(base), weekdays: by(base, t => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(t.t).getUTCDay()]) },
  real: { all: Object.fromEntries(['r', 'net', 'dd', 'win', 'pf', 'exp', 'streak', 'n'].map(k => [k, [5, 50, 95].map(p => pct(realStats.map(s => s[k] || 0), p))])),
          a: [5, 50, 95].map(p => pct(real.map(tr => stats(tr, FROM, SPLIT).r), p)), b: [5, 50, 95].map(p => pct(real.map(tr => stats(tr, SPLIT, END).r), p)),
          below0: realStats.filter(s => s.r < 0).length, med: stats(med, FROM, END), medYears: by(med, t => day(t.t).slice(0, 4)), medEq: curve(med), band },
  luck: { realMedR, flipP5: pct(flips, 5), flipP50: pct(flips, 50), flipP95, flips, pass: passB,
          trendOnly: { r: [5, 50, 95].map(p => pct(trendRuns.map(s => s.r), p)), n: trendRuns[0].n } },
  fresh: { from: day(FRESH), to: '2026-11-06', base: freshBase, rand: [5, 50, 95].map(p => pct(freshRuns, p)), below0: freshRuns.filter(x => x < 0).length },
  costSweep, stopByYear,
  long: { from: day(LONG_FROM), to: '2022-12-31', gate, gateH1, gateM15, stats: long, years: longYears, pass: passC,
          eq: curve(longTr.filter(t => t.t >= LONG_FROM && t.t < LONG_TO)).filter((x, i, a) => i % 4 === 0 || i === a.length - 1) },
  gold: { ret: goldRet, dd: gdd },
  verdict: passB && passC ? 'evidence holds' : 'not established'
};
fs.writeFileSync(path.join(__dirname, '..', 'data', 'reports', 'mom16.json'), JSON.stringify(out, (k, v) => typeof v === 'number' ? +v.toFixed(5) : v));
const f = (v, d) => v === null ? '-' : v.toFixed(d === undefined ? 1 : d);
const a = out.base.all;
console.log('MOM_16, ' + out.from + ' to ' + out.to + ', research costs: ' + a.n + ' trades (' + f(a.perWeek) + '/week), win ' + f(a.win * 100, 0) + '%, avg win ' + f(a.avgWin, 2) + ' R, avg loss ' + f(a.avgLoss, 2) + ' R, expectancy ' + f(a.exp, 3) + ' R, PF ' + f(a.pf, 2) + ', total ' + f(a.r) + ' R ($' + Math.round(a.net) + '), worst DD ' + f(a.dd * 100) + '%, longest losing streak ' + a.streak);
console.log('Realistic fills (' + RUNS + ' runs) total R 5/50/95%: ' + out.real.all.r.map(v => f(v)).join(' / ') + '; expectancy ' + out.real.all.exp.map(v => f(v, 3)).join(' / ') + '; PF ' + out.real.all.pf.map(v => f(v, 2)).join(' / ') + '; worst DD ' + out.real.all.dd.map(v => f(v * 100)).join(' / ') + '%; runs below 0: ' + out.real.below0);
console.log('Halves (realistic median R): 2023-24 ' + f(out.real.a[1]) + ', 2025-26 ' + f(out.real.b[1]) + ' | research: ' + f(out.base.a.r) + ' / ' + f(out.base.b.r));
console.log('Years (research R): ' + Object.entries(out.base.years).map(([y, s]) => y + ' ' + f(s.r) + ' (' + s.n + ')').join(', '));
console.log('Sides: ' + Object.entries(out.base.sides).map(([k, s]) => k + ' ' + s.n + ' trades ' + f(s.r) + ' R').join(', ') + ' | exits: ' + Object.entries(out.base.exits).map(([k, s]) => k + ' ' + s.n + ' (' + f(s.r) + ' R)').join(', '));
console.log('B. Luck test: real median ' + f(realMedR) + ' R vs coin-flip 5/50/95%: ' + f(out.luck.flipP5) + ' / ' + f(out.luck.flipP50) + ' / ' + f(flipP95) + ' -> ' + (passB ? 'PASS' : 'FAIL') +
            ' | trend-only control (' + out.luck.trendOnly.n + ' trades) median ' + f(out.luck.trendOnly.r[1]) + ' R');
console.log('Held-out month: research ' + f(freshBase.r) + ' R on ' + freshBase.n + ' trades; realistic ' + out.fresh.rand.map(v => f(v)).join(' / ') + ' R');
console.log('C. Gate (hourly vs 15-min, 2023-26): ' + f(gateH1.r) + ' R on ' + gateH1.n + ' vs ' + f(gateM15.r) + ' R on ' + gateM15.n + ' -> ' + (gate ? 'ok' : 'UNRELIABLE') +
            ' | 2008-2022: ' + f(long.r) + ' R on ' + long.n + ' trades, PF ' + f(long.pf, 2) + ', win ' + f(long.win * 100, 0) + '% -> ' + (passC ? 'PASS' : 'FAIL'));
console.log('Long years (R): ' + Object.entries(longYears).map(([y, s]) => y.slice(2) + ':' + f(s.r)).join(' '));
console.log('Holding gold over the same window: ' + f(goldRet * 100, 0) + '%, worst drop ' + f(gdd * 100, 0) + '%.  VERDICT: ' + out.verdict);
