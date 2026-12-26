/**
 * Day-trading research on the broker's own gold data (MT5 export in data/).
 *
 *   node research/daytrade.js
 *
 * Same Donchian rules as Strategy.js (channels exclude the current bar, EMA trend
 * filter, ATR stop checked on the close, decisions on closed bars, fills at the
 * next bar's open), plus what day trading needs:
 *   - shorts: the mirror image (close below the N-bar low while below the EMA,
 *     stop above, exit on a close above the M-bar high)
 *   - session: no entries in the first hour or after 22:00 server time; every
 *     position closed at the 23:00 bar's open, an hour before the rollover, so
 *     no swap is ever paid
 *   - costs as charged: MT5 bars are Bid prices. Buys fill at Ask = Bid + that
 *     bar's spread, sells at Bid; plus extra slippage per side.
 *   - cfg.hardK (H4 runs: 4): the EA's broker-side stop, hardK ATRs from the
 *     entry, which fires inside a bar (exit reason HARDSTOP).
 *   - cfg.targetR (H4 runs: 1.5): the EA's take-profit at the broker, that many
 *     strategy stops from the fill (exit reason TARGET). cfg.targetWait: after a
 *     target, that side waits for a close back inside the entry channel.
 *   - cfg.maxStop (the EA's InpMaxStopUsd, 150): no entry whose strategy stop
 *     would cost more than this at 0.01 lots (1 oz, so dollars = its distance).
 *     The signal is dropped, as the EA drops it; the next bar can signal again.
 *   - cfg.trail { at, dist, lock, broker } in R (default off): once the best price
 *     since the fill (bar high, or bar low for a short) is `at` strategy stops
 *     in profit, the stop follows `dist`
 *     stops behind it (lock: moves to the fill once). Moved at each bar's close.
 *     broker: the broker-side stop moves (fires inside a bar, exit TRAIL);
 *     otherwise the strategy stop moves (checked on closes, as before).
 *
 * Results are in R (P&L ÷ the risk taken), which doesn't depend on leverage.
 * This is research only: nothing here trades.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const ctx = { Math, Number, Array, Object, JSON, console };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'Indicator.js'), 'utf8'), ctx);   // ema_, atr_, donchian_

const POINT = 0.001;            // XAUUSD.sml: 3 digits
const SLIP = 0.0001;            // extra slippage per side, fraction of price (0.01%)

/**
 * The fresh period: bars from 9 Oct 2026 (server time) were first exported on 7 Nov 2026, after every study so far.
 * They are kept out unless a study asks for them (opts.fresh), so the research can't tune on them by accident and they
 * stay an honest unseen test (data/reports/research_queue.md item 4). Results made before 7 Nov reproduce unchanged.
 */
const FRESH_FROM = Date.UTC(2026, 9, 9);

/** MT5 "Export Bars" file → candles. Times stay on the server clock (as if UTC). opts.fresh: keep bars from FRESH_FROM. */
function load(file, opts) {
  const fresh = !!(opts && opts.fresh);
  return fs.readFileSync(path.join(ROOT, 'data', file), 'utf8').trim().split(/\r?\n/).slice(1).map(line => {
    const [d, t, o, h, l, c, tv, , sp] = line.split('\t');
    return { t: Date.parse(d.replace(/\./g, '-') + 'T' + t + 'Z'), o: +o, h: +h, l: +l, c: +c, v: +tv, sp: +sp * POINT };
  }).filter(b => fresh || b.t < FRESH_FROM);
}

const minuteOfDay = t => { const d = new Date(t); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const dayOf = t => Math.floor(t / 86400000);

/**
 * One run. cfg: { dir: 'long'|'short'|'both', N, M, k, ema, maxBars, barMin,
 * firstEntryMin, lastEntryMin, flatMin, from, to }.
 */
function simulate(bars, cfg, ser) {
  const s = ser || series(bars, cfg);
  const trades = [];
  let pos = null, pending = null, waitSide = 0;   // waitSide (cfg.targetWait): after a target, that side waits for a close back inside the channel
  for (let i = 1; i < bars.length; i++) {
    const k = bars[i];
    if (k.t >= cfg.to) { if (pos) close(pos, k, 'WINDOW_END'); pos = null; break; }   // count it, don't drop it
    if (k.t < cfg.from) continue;
    // Forced session exit: anything still open at the flat time (or carried into a new day) closes at this open.
    if (pos && cfg.flat !== false && (minuteOfDay(k.t) >= cfg.flatMin || dayOf(k.t) !== dayOf(pos.t))) {
      close(pos, k, 'SESSION'); pos = null; pending = null;
    }
    // Holding overnight: one swap per server-midnight rollover (MT5 "Swap rates": Mon-Fri x1, no triple day).
    if (pos && cfg.flat === false && dayOf(k.t) !== dayOf(bars[i - 1].t)) {
      const rate = pos.side === 1 ? cfg.swapLong : cfg.swapShort;          // % per year, of price
      pos.swap += bars[i - 1].c * rate / 100 / 360;                         // per unit
    }
    if (pending) {                              // fill yesterday's-close decisions at this open
      if (pending.type === 'EXIT' && pos) { close(pos, k, pending.why); pos = null; }
      else if (pending.type !== 'EXIT' && !pos) pos = open(pending, k);
      pending = null;
    }
    if (pos) pos.bars++;
    // The broker-side stop (the EA's catastrophe stop, cfg.hardK ATRs out) fires inside the bar: long on the Bid low,
    // short on the Ask high. Filled at the stop, or at the open if the bar gapped through it.
    if (pos && (cfg.hardK || pos.trailed) && (pos.side === 1 ? k.l <= pos.hard : k.h + k.sp >= pos.hard)) {
      close(pos, k, pos.trailed ? 'TRAIL' : 'HARDSTOP', pos.side === 1 ? Math.min(k.o, pos.hard) : Math.max(k.o + k.sp, pos.hard));
      pos = null;
    }
    // cfg.targetR: a broker-side take-profit, cfg.targetR x the strategy stop from the fill. A limit order: its level
    // (or the better open), no slippage. A bar touching both is counted as the stop above, the worst case.
    if (pos && pos.target !== null && (pos.side === 1 ? k.h >= pos.target : k.l + k.sp <= pos.target)) {
      close(pos, k, 'TARGET', pos.side === 1 ? Math.max(k.o, pos.target) : Math.min(k.o + k.sp, pos.target), true);
      if (cfg.targetWait) waitSide = pos.side;
      pos = null;
    }
    const up = s.entry.upper[i], lo = s.entry.lower[i], xu = s.exit.upper[i], xl = s.exit.lower[i];
    const e = s.ema[i], a = s.atr[i];
    if (up === null || lo === null || xu === null || xl === null || e === null || a === null) continue;
    const closeMin = minuteOfDay(k.t) + cfg.barMin;
    if ((waitSide === 1 && k.c <= up) || (waitSide === -1 && k.c >= lo)) waitSide = 0;
    if (!pos) {
      const inSession = closeMin >= cfg.firstEntryMin && closeMin <= cfg.lastEntryMin;
      if (!inSession) continue;
      // research/h4_lab.js options, both off by default: cfg.entryBuf = the close must clear the channel by that many ATRs;
      // cfg.strongClose = the close must sit in the bar's outer part (0.75: top quarter for a buy, bottom quarter for a sell).
      const buf = (cfg.entryBuf || 0) * a, rng = k.h - k.l, place = rng > 0 ? (k.c - k.l) / rng : 0.5;
      const strongUp = !cfg.strongClose || place >= cfg.strongClose, strongDn = !cfg.strongClose || place <= 1 - cfg.strongClose;
      if (cfg.dir !== 'short' && k.c > up + buf && k.c > e && waitSide !== 1 && strongUp) pending = { type: 'LONG', stopDist: cfg.k * a };
      else if (cfg.dir !== 'long' && k.c < lo - buf && k.c < e && waitSide !== -1 && strongDn) pending = { type: 'SHORT', stopDist: cfg.k * a };
    } else if (pos.side === 1) {
      if (k.c <= pos.stop) pending = { type: 'EXIT', why: 'STOP' };
      else if (k.c < xl) pending = { type: 'EXIT', why: 'CHANNEL' };
      else if (pos.bars >= cfg.maxBars) pending = { type: 'EXIT', why: 'TIME' };
    } else {
      if (k.c >= pos.stop) pending = { type: 'EXIT', why: 'STOP' };
      else if (k.c > xu) pending = { type: 'EXIT', why: 'CHANNEL' };
      else if (pos.bars >= cfg.maxBars) pending = { type: 'EXIT', why: 'TIME' };
    }
    // cfg.online(t) (research/refine_lab.js, default none): false = the robot was offline at this close. It decides nothing;
    // only the orders already at the broker (hard stop, moved stop, target) keep working.
    const online = !cfg.online || cfg.online(k.t);
    if (!online) pending = null;
    if (pos && cfg.trail) {                     // after this close's checks: the moved stop counts from the next bar
      const best = pos.side === 1 ? k.h : k.l;  // bar highs and lows (Bid), as the EA reads them from its H4 bars
      pos.best = pos.best === undefined ? best : pos.side === 1 ? Math.max(pos.best, best) : Math.min(pos.best, best);
      if (online && (pos.best - pos.entry) * pos.side >= cfg.trail.at * pos.risk) {
        const s = cfg.trail.lock ? pos.entry : pos.best - pos.side * cfg.trail.dist * pos.risk;
        if (cfg.trail.broker) { if ((s - pos.hard) * pos.side > 0) { pos.hard = s; pos.trailed = true; } }
        else if ((s - pos.stop) * pos.side > 0) pos.stop = s;
      }
    }
  }
  return trades;

  function open(sig, k) {
    if (cfg.maxStop && sig.stopDist > cfg.maxStop) return null;     // over the cap: the EA journals a SKIP
    if (cfg.entryGuard && cfg.entryGuard(k.t)) return null;         // research/spread_guard_lab.js (default off): spread too wide, no new entry
    const side = sig.type === 'LONG' ? 1 : -1;
    if (cfg.sideOk && !cfg.sideOk(side, k.t)) return null;          // research/refine_lab.js (default off): a side filter at the entry
    // Buy at Ask (Bid + spread), sell at Bid; slippage against us either way.
    // cfg.slipUsd (stress tests only, default 0): that many extra dollars of slippage on top, every non-limit fill;
    // cfg.slipFn(t) (research/realism_lab.js): extra dollars drawn for this one fill.
    const fill = (side === 1 ? (k.o + k.sp) * (1 + SLIP) : k.o * (1 - SLIP)) + side * ((cfg.slipUsd || 0) + (cfg.slipFn ? cfg.slipFn(k.t) : 0));
    // The EA sets its broker stop from the quote it sends the order at (Ask for a buy, Bid for a sell).
    const hard = (side === 1 ? k.o + k.sp : k.o) - side * (cfg.hardK || 0) * sig.stopDist / cfg.k;
    return { side, t: k.t, entry: fill, stop: fill - side * sig.stopDist, hard, risk: sig.stopDist, bars: 0, spreadIn: k.sp, swap: 0,
             target: cfg.targetR ? fill + side * cfg.targetR * sig.stopDist : null };
  }
  // px: the quote the exit trades at (Bid to sell a long, Ask to buy back a short); default this bar's open.
  function close(p, k, why, px, isLimit) {
    if (px === undefined) px = p.side === 1 ? k.o : k.o + k.sp;
    const fill = isLimit ? px : px * (1 - p.side * SLIP) - p.side * ((cfg.slipUsd || 0) + (cfg.slipFn ? cfg.slipFn(k.t) : 0));
    const pnl = (fill - p.entry) * p.side + p.swap;     // per unit, swap included
    trades.push({ t: p.t, exitT: k.t, side: p.side, r: pnl / p.risk, risk: p.risk, why, bars: p.bars,
                  costR: ((p.side === 1 ? p.spreadIn : k.sp) + p.entry * SLIP * 2 + 2 * (cfg.slipUsd || 0)) / p.risk });
  }
}

function series(bars, cfg) {
  return {
    ema: ctx.ema_(bars.map(b => b.c), cfg.ema),
    atr: ctx.atr_(bars, 14),
    entry: ctx.donchian_(bars, cfg.N),
    exit: ctx.donchian_(bars, cfg.M)
  };
}

function stats(trades, weeks) {
  const n = trades.length;
  if (!n) return { n: 0 };
  const wins = trades.filter(t => t.r > 0), losses = trades.filter(t => t.r <= 0);
  const gw = wins.reduce((a, t) => a + t.r, 0), gl = -losses.reduce((a, t) => a + t.r, 0);
  let cum = 0, peak = 0, dd = 0;
  trades.forEach(t => { cum += t.r; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); });
  return { n, perWeek: n / weeks, win: wins.length / n * 100, pf: gl ? gw / gl : Infinity, avgR: cum / n,
           totalR: cum, ddR: dd, costR: trades.reduce((a, t) => a + t.costR, 0) / n,
           longs: trades.filter(t => t.side === 1).length };
}

/** Walk-forward on R: tune N and k on 12 months, trade the next 4, step 4. */
function walkForward(bars, base, grid) {
  const M = 30.44 * 86400000;
  const first = bars[0].t + 2 * M, last = bars[bars.length - 1].t;      // 2 months of warm-up
  const folds = [];
  const cache = {};
  const ser = c => cache[c.N + '|' + c.M] || (cache[c.N + '|' + c.M] = series(bars, c));
  for (let trainStart = first; trainStart + 16 * M <= last; trainStart += 4 * M) {
    const trainEnd = trainStart + 12 * M, testEnd = trainEnd + 4 * M;
    let best = null;
    grid.forEach(g => {
      const c = Object.assign({}, base, g, { from: trainStart, to: trainEnd });
      const st = stats(simulate(bars, c, ser(c)), 52);
      if (st.n < 30) return;
      const score = st.totalR / Math.max(st.ddR, 1);
      if (!best || score > best.score) best = { g, st, score };
    });
    const test = (g) => stats(simulate(bars, Object.assign({}, base, g, { from: trainEnd, to: testEnd }),
                                       ser(Object.assign({}, base, g))), 17.4);
    const fixed = test({});
    const chosen = best ? test(best.g) : fixed;
    folds.push({ test: new Date(trainEnd).toISOString().slice(0, 10) + ' → ' + new Date(testEnd).toISOString().slice(0, 10),
                 chosen: best ? 'N' + best.g.N + ' k' + best.g.k : 'default',
                 trainR: best ? best.st.totalR / 52 : null, fixedR: fixed.totalR || 0, chosenR: chosen.totalR || 0,
                 fixedN: fixed.n || 0, chosenN: chosen.n || 0 });
  }
  const sum = (a, f) => a.reduce((x, y) => x + f(y), 0);
  const isRate = sum(folds.filter(f => f.trainR !== null), f => f.trainR) / Math.max(1, folds.filter(f => f.trainR !== null).length);
  const oosRate = sum(folds, f => f.chosenR / 17.4) / Math.max(1, folds.length);
  return { folds, fixedR: sum(folds, f => f.fixedR), chosenR: sum(folds, f => f.chosenR),
           fixedTrades: sum(folds, f => f.fixedN), wfe: isRate ? oosRate / isRate * 100 : null,
           positiveFolds: folds.filter(f => f.fixedR > 0).length };
}

/* ------------------------------------------------------------------ */
if (require.main === module) {
  const f2 = (v, d) => (v === undefined || v === null || !isFinite(v)) ? '—' : v.toFixed(d === undefined ? 2 : d);
  const sets = [
    { name: 'M15', file: 'XAUUSD.sml_M15.csv', barMin: 15 },
    { name: 'H1',  file: 'XAUUSD.sml_H1.csv',  barMin: 60 }
  ];
  const years = [[2023, 'Y2023'], [2024, 'Y2024'], [2025, 'Y2025'], [2026, '2026 (to Oct)']];
  sets.push({ name: 'H4 (hold overnight, pays swap: your proven 4h rules)', file: 'XAUUSD.sml_H1.csv', barMin: 240, h4: true });
  sets.forEach(S => {
    const bars = S.h4 ? toH4(load(S.file)) : load(S.file);
    const weeks = (bars[bars.length - 1].t - bars[0].t) / (7 * 86400000);
    console.log('\n=== ' + S.name + ': ' + bars.length + ' bars, ' + new Date(bars[0].t).toISOString().slice(0, 10) + ' → ' +
                new Date(bars[bars.length - 1].t).toISOString().slice(0, 10) + ', median spread $' +
                f2(bars.map(b => b.sp).sort((a, b) => a - b)[bars.length >> 1], 3));
    const base = S.h4
      ? { N: 20, M: 10, k: 2, ema: 100, maxBars: 60, barMin: 240, flat: false, swapLong: -5.92, swapShort: 3.67, hardK: 4,
          firstEntryMin: 0, lastEntryMin: 24 * 60, flatMin: Infinity, from: -Infinity, to: Infinity }
      : { N: 20, M: 10, k: 2, ema: 100, maxBars: 60, barMin: S.barMin,
          firstEntryMin: 2 * 60, lastEntryMin: 22 * 60, flatMin: 23 * 60, from: -Infinity, to: Infinity };
    console.log(S.h4 ? 'Rules: your default 20/10 breakout, EMA100, 2×ATR stop, held overnight, swap long -5.92%/yr, short +3.67%/yr'
                     : 'Rules: your default 20/10 breakout, EMA100, 2×ATR stop, flat by 23:00 server time');
    console.log('dir    trades  /week  win%   PF    avgR   totalR  maxDD(R)  cost/trade(R) | ' + years.map(y => y[1].padStart(8)).join(' '));
    ['long', 'short', 'both'].forEach(dir => {
      const cfg = Object.assign({}, base, { dir });
      const all = simulate(bars, cfg);
      const st = stats(all, weeks);
      const yr = years.map(([y]) => { const r = all.filter(t => new Date(t.t).getUTCFullYear() === y).reduce((a, t) => a + t.r, 0); return f2(r, 1).padStart(8); });
      console.log(dir.padEnd(6) + String(st.n).padStart(7) + f2(st.perWeek, 1).padStart(7) + f2(st.win, 0).padStart(6) +
                  f2(st.pf).padStart(6) + f2(st.avgR, 3).padStart(8) + f2(st.totalR, 1).padStart(9) + f2(st.ddR, 1).padStart(10) +
                  f2(st.costR, 3).padStart(15) + ' | ' + yr.join(' '));
    });
    console.log('Walk-forward (tune breakout N ∈ {10,20,40,55} and stop k ∈ {1.5,2,3} on 12 months, trade the next 4):');
    const grid = [];
    [10, 20, 40, 55].forEach(N => [1.5, 2, 3].forEach(k => grid.push({ N, M: Math.max(5, Math.round(N / 2)), k })));
    ['long', 'short', 'both'].forEach(dir => {
      const wf = walkForward(bars, Object.assign({}, base, { dir }), grid);
      console.log('  ' + dir.padEnd(6) + 'unseen R, default settings ' + f2(wf.fixedR, 1).padStart(6) + ' (' + wf.fixedTrades + ' trades, ' +
                  wf.positiveFolds + '/' + wf.folds.length + ' folds positive) | re-tuned each fold ' + f2(wf.chosenR, 1).padStart(6) +
                  ' | WFE ' + f2(wf.wfe, 0) + '%');
    });
  });
}

module.exports = { load, simulate, series, stats, walkForward, toH4, FRESH_FROM };

/** H1 → H4 on the server clock (00, 04, 08 … server time), keeping the bar's lowest spread. */
function toH4(h1) {
  const out = [];
  h1.forEach(b => {
    const bucket = Math.floor(b.t / (4 * 3600000)) * 4 * 3600000;
    const last = out[out.length - 1];
    if (last && last.t === bucket) { last.h = Math.max(last.h, b.h); last.l = Math.min(last.l, b.l); last.c = b.c; last.v += b.v; }
    else out.push({ t: bucket, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, sp: b.sp });
  });
  return out;
}
