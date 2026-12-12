/**
 * The five gold strategies the robots run, each backtested on its own in the same detail, ranked by how often they trade
 * (owner, 13 Dec 2026: "give me the backtest for five strategies that fires the most"). Rules and pass tests fixed and
 * committed before the first run.
 *
 *   node research/five_lab.js [runs]      -> data/reports/five.json (for research/five_report.js)
 *
 * The strategies exactly as the EAs trade them: GoldIntraday 1.17 (research/intraday.js portfolio(): Momentum 16:00,
 * Asian Narrow, Dual Thrust, R-Breaker) and DonchianGold 1.08 (research/daytrade.js simulate(), H4 with its trail).
 * Each alone, 0.5% risk = $50 a 1 R on $10,000, not compounded.
 *
 * A. Description (no pass or fail), 2023-04-03 to 2026-10-08: research costs and 200 runs of realistic fills (the
 *    research/realism_lab.js model). Trades, wins, average win and loss, expectancy, profit factor, worst drawdown,
 *    longest losing streak, by year, long vs short, exit reasons, 2023-24 against 2025-26, the held-out month.
 * B. Luck test (PASS / FAIL), one control for all five: every real trade is replayed on the 15-minute bars from its
 *    entry time with the same stop distance and take-profit, held to the same exit time at the latest, but the
 *    direction is a coin flip; costs as the realistic fills (the bar's spread, $0.05 + a live-slippage draw a side,
 *    x3 near US news; take-profits fill at their level). 200 runs. PASS if the strategy's median total R with
 *    realistic fills is above the 95th percentile of its coin-flip runs. (H4's trailing stop and channel exit are not
 *    replayed; its control keeps the real holding time instead.)
 * C. Long history (PASS / FAIL), 2008-2022, never used for any choice. H4: its own 4-hour bars from the 2008 hourly file.
 *    The four intraday strategies: the same rules on the hourly file, bars timed to close where the 15-minute bar they
 *    stand for closes. GATE for each of the four first: on 2023-04 to 2026-10 the hourly version must give a total R of
 *    the same sign as the 15-minute version and a trade count within 25% of it; a strategy failing the gate is reported
 *    as "cannot be tested on hourly bars". Fills: the file's spread (zero before 2021) + $0.50 a side, as the earlier
 *    long tests. PASS if 2008-2022 total R is above 0. Note written beforehand: Asian Narrow's "narrow night" threshold
 *    is the median of its design years, which on the hourly file are 2008-2024; a median, not a fitted value.
 * Verdict per strategy, written beforehand: B and C both PASS -> "evidence holds"; otherwise "not established", saying
 *    which failed. Nothing in the EAs is changed by this study.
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
const H4_CFG = { dir: 'both', N: 20, M: 10, k: 2, ema: 100, maxBars: 60, barMin: 240, flat: false, swapLong: -5.92, swapShort: 3.67,
                 hardK: 4, targetR: 1.5, targetWait: true, maxStop: I.MAX_STOP, trail: { at: 1, dist: 0.5, broker: true },
                 firstEntryMin: 0, lastEntryMin: 24 * 60, flatMin: Infinity, from: -Infinity, to: Infinity };
const NAMES = { MOM_16: 'Momentum 16:00', ASIAN_NARROW: 'Asian range breakout', DUAL_THRUST: 'Dual Thrust', H4: 'H4 Donchian', R_BREAKER: 'R-Breaker' };
const TARGET = Object.assign({}, I.TARGETS, { H4: H4_CFG.targetR });
const cal = loadReleases(findCalendar(), null), news = cal.times;
const nearNews = t => { const i = firstFrom(news, t - 30 * MIN); return i < news.length && news[i] <= t + 30 * MIN; };
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
const slipper = seed => { const r = rng(seed); return t => { let x = LIVE[Math.floor(r() * LIVE.length)]; if (nearNews(t)) x *= 3; if (r() < 0.02) x += 3; return x; }; };
const pct = (a, p) => { const s = a.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };
const day = t => new Date(t).toISOString().slice(0, 10);

/** All five on one set of bars: { id: trades }. extra = $ added a side on top of the research cost. */
function book(m15, h4, slipFn, extra) {
  const P = I.portfolio(m15), out = {};
  Object.keys(P).forEach(id => { out[id] = I.backtest(m15, P[id], { slip: I.COSTS.real.slip + (extra || 0), slipFn }); });
  if (h4) out.H4 = R.simulate(h4, Object.assign({}, H4_CFG, { slipFn }, extra ? { slipUsd: extra } : {}));
  return out;
}
function stats(tr, from, to) {
  const s = tr.filter(t => t.t >= from && t.t < to).sort((a, b) => a.exitT - b.exitT);
  const wins = s.filter(t => t.r > 0), losses = s.filter(t => t.r <= 0);
  const W = wins.reduce((a, t) => a + t.r, 0), L = -losses.reduce((a, t) => a + t.r, 0);
  let eq = ACCOUNT, pk = eq, dd = 0, streak = 0, worst = 0;
  s.forEach(t => { eq += t.r * RISK_USD; pk = Math.max(pk, eq); dd = Math.max(dd, (pk - eq) / pk); streak = t.r <= 0 ? streak + 1 : 0; worst = Math.max(worst, streak); });
  const span = (isFinite(to) ? to : (s.length ? s[s.length - 1].exitT : from)) - from;
  return { n: s.length, r: W - L, win: s.length ? wins.length / s.length : 0, avgWin: wins.length ? W / wins.length : 0,
           avgLoss: losses.length ? -L / losses.length : 0, exp: s.length ? (W - L) / s.length : 0, pf: L ? W / L : null, dd, streak: worst,
           perWeek: isFinite(from) && span > 0 ? s.length / (span / (7 * DAY)) : null };
}
const by = (tr, key) => { const o = {}; tr.forEach(t => { const k = key(t); (o[k] = o[k] || []).push(t); }); return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, stats(v, -Infinity, Infinity)])); };
const curve = tr => { let eq = ACCOUNT; const o = new Map(); tr.slice().sort((a, b) => a.exitT - b.exitT).forEach(t => { eq += t.r * RISK_USD; o.set(day(t.exitT), +eq.toFixed(2)); }); return [...o.entries()]; };

/** B's control: a real trade replayed from its entry time with a coin-flip direction. */
function coinFlip(m15, trades, targetR, seed) {
  const r = rng(seed), slip = slipper(seed + 50000), times = m15.map(b => b.t);
  const find = t => { let lo = 0, hi = times.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (times[m] < t) lo = m + 1; else hi = m; } return lo; };
  return trades.map(t => {
    const side = r() < 0.5 ? 1 : -1, i0 = find(t.t), b0 = m15[i0];
    if (!b0) return null;
    const entry = side === 1 ? b0.o + (b0.sp || 0) + 0.05 + slip(b0.t) : b0.o - 0.05 - slip(b0.t);
    const stop = entry - side * t.risk, target = targetR ? entry + side * targetR * t.risk : null;
    let exit = null;
    for (let i = i0; i < m15.length && m15[i].t <= t.exitT; i++) {
      const k = m15[i], bid = { h: k.h, l: k.l }, ask = { h: k.h + (k.sp || 0), l: k.l + (k.sp || 0) }, px = side === 1 ? bid : ask;
      if (side === 1 ? px.l <= stop : px.h >= stop) { const o = side === 1 ? k.o : k.o + (k.sp || 0); exit = (side === 1 ? Math.min(o, stop) : Math.max(o, stop)) - side * (0.05 + slip(k.t)); break; }
      if (target !== null && (side === 1 ? px.h >= target : px.l <= target)) { exit = target; break; }
      if (m15[i + 1] && m15[i + 1].t > t.exitT) { const k2 = m15[i + 1]; exit = (side === 1 ? k2.o : k2.o + (k2.sp || 0)) - side * (0.05 + slip(k2.t)); break; }
    }
    if (exit === null) return null;
    return { t: t.t, exitT: t.exitT, r: (exit - entry) * side / t.risk };
  }).filter(Boolean);
}

// ---- A
const m15 = R.load('XAUUSD.sml_M15.csv'), h4 = R.toH4(R.load('XAUUSD.sml_H1.csv')), END = m15[m15.length - 1].t + DAY;
const base = book(m15, h4, null), IDS = Object.keys(base);
const runs = []; for (let k = 0; k < RUNS; k++) runs.push(book(m15, h4, slipper(1000 + k)));
const m15f = R.load('XAUUSD.sml_M15.csv', { fresh: true }), h4f = R.toH4(R.load('XAUUSD.sml_H1.csv', { fresh: true }));
const fBase = book(m15f, h4f, null), fRuns = []; for (let k = 0; k < Math.min(RUNS, 100); k++) fRuns.push(book(m15f, h4f, slipper(9000 + k)));
// ---- C
const shift = bars => bars.map(b => Object.assign({}, b, { t: b.t + 45 * MIN }));
const h1raw = R.load('XAUUSD.sml_H1_2008.csv', { fresh: true }), h1s = shift(h1raw), h4L = R.toH4(h1raw);
const longB = book(h1s, h4L, null, 0.5), long0 = book(h1s, h4L, null, 0);

const out = { built: day(Date.now()), from: day(FROM), to: day(END - DAY), runs: RUNS, names: NAMES, strategies: {} };
IDS.forEach((id, j) => {
  const S = base[id].filter(t => t.t >= FROM), real = runs.map(b => b[id].filter(t => t.t >= FROM)), rs = real.map(tr => stats(tr, FROM, END));
  const medI = rs.map((s, i) => [s.r, i]).sort((a, b) => a[0] - b[0])[RUNS >> 1][1];
  const flips = []; for (let k = 0; k < RUNS; k++) flips.push(stats(coinFlip(m15, S, TARGET[id], 70000 + 1000 * j + k), FROM, END).r);
  const realMed = pct(rs.map(s => s.r), 50), passB = realMed > pct(flips, 95);
  const g15 = stats(S, FROM, END), gH = stats(longB[id], FROM, END);
  const gate = id === 'H4' ? true : Math.sign(gH.r) === Math.sign(g15.r) && Math.abs(gH.n - g15.n) <= 0.25 * g15.n;
  const L = stats(longB[id], LONG_FROM, LONG_TO), L0 = stats(long0[id], LONG_FROM, LONG_TO), passC = gate && L.r > 0;
  out.strategies[id] = {
    name: NAMES[id],
    base: { all: stats(S, FROM, END), a: stats(S, FROM, SPLIT), b: stats(S, SPLIT, END), years: by(S, t => day(t.t).slice(0, 4)),
            sides: by(S, t => t.side > 0 ? 'long' : 'short'), exits: by(S, t => t.why || 'OTHER'), eq: curve(S) },
    real: { r: [5, 50, 95].map(p => pct(rs.map(s => s.r), p)), exp: [5, 50, 95].map(p => pct(rs.map(s => s.exp), p)), pf: [5, 50, 95].map(p => pct(rs.map(s => s.pf || 0), p)),
            dd: [5, 50, 95].map(p => pct(rs.map(s => s.dd), p)), below0: rs.filter(s => s.r < 0).length, medEq: curve(real[medI]),
            a: pct(real.map(tr => stats(tr, FROM, SPLIT).r), 50), b: pct(real.map(tr => stats(tr, SPLIT, END).r), 50) },
    luck: { realMed, p5: pct(flips, 5), p50: pct(flips, 50), p95: pct(flips, 95), flips, pass: passB },
    fresh: { base: stats(fBase[id], FRESH, FRESH_TO), med: pct(fRuns.map(b => stats(b[id], FRESH, FRESH_TO).r), 50) },
    long: { gate, gateHourly: gH, gate15: g15, stats: L, free: L0, years: by(longB[id].filter(t => t.t >= LONG_FROM), t => day(t.t).slice(0, 4)), pass: passC },
    verdict: passB && passC ? 'evidence holds' : 'not established'
  };
});
out.order = IDS.slice().sort((a, b) => out.strategies[b].base.all.n - out.strategies[a].base.all.n);
fs.writeFileSync(path.join(__dirname, '..', 'data', 'reports', 'five.json'), JSON.stringify(out, (k, v) => typeof v === 'number' ? +v.toFixed(5) : v));
const f = (v, d) => v === null || v === undefined ? '-' : v.toFixed(d === undefined ? 1 : d);
out.order.forEach(id => {
  const s = out.strategies[id], a = s.base.all;
  console.log('\n' + s.name + ': ' + a.n + ' trades (' + f(a.perWeek) + '/wk), win ' + f(a.win * 100, 0) + '%, avg win ' + f(a.avgWin, 2) + ' / loss ' + f(a.avgLoss, 2) + ' R, exp ' + f(a.exp, 3) + ' R, PF ' + f(a.pf, 2) + ', ' + f(a.r) + ' R, DD ' + f(a.dd * 100) + '%, streak ' + a.streak);
  console.log('  realistic R ' + s.real.r.map(v => f(v)).join(' / ') + ', exp ' + s.real.exp.map(v => f(v, 3)).join(' / ') + ', PF ' + s.real.pf.map(v => f(v, 2)).join(' / ') + ', below0 ' + s.real.below0 + ' | halves ' + f(s.real.a) + ' / ' + f(s.real.b));
  console.log('  B luck: real ' + f(s.luck.realMed) + ' vs flips ' + f(s.luck.p5) + ' / ' + f(s.luck.p50) + ' / ' + f(s.luck.p95) + ' -> ' + (s.luck.pass ? 'PASS' : 'FAIL'));
  console.log('  C long: gate ' + (s.long.gate ? 'ok' : 'FAILED') + ' (hourly ' + f(s.long.gateHourly.r) + ' R / ' + s.long.gateHourly.n + ' vs 15-min ' + f(s.long.gate15.r) + ' R / ' + s.long.gate15.n + '); 2008-22 ' + f(s.long.stats.r) + ' R on ' + s.long.stats.n + ', PF ' + f(s.long.stats.pf, 2) + ' (no extra cost ' + f(s.long.free.r) + ' R) -> ' + (s.long.pass ? 'PASS' : s.long.gate ? 'FAIL' : 'CANNOT TEST'));
  console.log('  held-out month ' + f(s.fresh.base.r) + ' R on ' + s.fresh.base.n + ' (realistic ' + f(s.fresh.med) + ') | VERDICT: ' + s.verdict);
});
