# Design notes — why the system works the way it does

Read this before changing the strategy, backtester, lab, agent or panel. Every
number below matches `Config.js` at the time of writing; if you change one, update it here.

Install steps and day-to-day running are in `docs/OPERATIONS.md`; this file is the
distilled version for working on the code.

---

## 1. The core idea: two brains, strictly separated

| Layer | Decides | Implemented by |
|---|---|---|
| Rules engine | Whether a signal fires | Plain JS, `decideAtBar_()` in `Strategy.js` |
| Analyst / agent | Nothing. Describes, investigates, grades | Claude via the API |

| AI gate (shadow) | Nothing. Records what it *would* have done | Claude via `AiGate.js` |

The model never generates, approves or vetoes a signal. Its job is to write a
**falsifiable** note (setup, invalidation, what to watch) and later grade that note
against what happened. Keep it that way: an LLM deciding trades can't be backtested.
The AI gate (§13) is the one place a model gives a trade opinion, and it is shadow-only
for exactly this reason.

## 2. Strategy (v1, long-only Donchian breakout)

```
Regime   close > EMA(100)                         -> longs allowed
Entry    close > highest high of the PRIOR 20 bars
Stop     entry - 2.0 x ATR(14) at entry, checked on the CLOSE
Exit     close < lowest low of the PRIOR 10 bars
Time     exit after 60 bars
Size     risk 1% of current equity / (entry - stop), capped at 100% exposure
```

Exit priority is stop, then channel, then time. Candles are 4h BTC-USD from Coinbase.

Optional entry filters in `entryBlockedBy_()`, **all off by default**:
`skipWeekendEntries`, `minVolumeRatio` (vs average volume of the prior `breakoutLookback`
bars), `minAtrPct`, `maxAtrPct`. They exist for the lab to test.

Observed behaviour worth knowing: the 10-bar channel exit is usually tighter than the
2×ATR stop, so the stop mostly binds only on single-bar gaps. Those gaps also produce
trades with R below −1, because the stop is checked on the close, not intrabar.

## 3. Correctness rules (look-ahead)

- **Closed candles only.** `trimToClosed_()` drops any bar whose open + interval is in the future.
- **Channels exclude the current bar** (`donchian_()` looks at `[i-period, i-1]`). If the
  current bar were included, "close above the 20-bar high" would be near-trivially true.
- **Signals decide on bar close; fills happen at the next bar's open** in the backtest
  (`fillAt: 'next_open'`). `'close'` exists only as a comparison experiment.
- **Coinbase has no 4h candle.** `Data.js` fetches 1h candles and merges them on UTC
  boundaries (00/04/08…), matching TradingView's `COINBASE:BTCUSD` 4h chart. Fetch start
  is aligned to a bucket boundary so the oldest bar isn't partial.
- **Same exchange everywhere.** Live feed, backtest history and TradingView chart all use
  Coinbase BTC-USD. Different exchanges print different highs and a breakout rule fires on
  different bars.

## 4. One strategy function

Live monitor, detailed backtest, sweep, walk-forward, Monte Carlo, lab and the paper-vs-
backtest comparison all call the same `decideAtBar_(candles, series, i, state, params)`.
`computeSeries_(candles, params)` and `decideAtBar_` take optional `params`, defaulting to
`CONFIG.STRATEGY`. Verified property: driving `runMonitor` bar by bar produced exactly the
same signals as `simulate_` over the same bars. Never fork the rules for one caller.

State flips on the **signal** bar (`applySignal_`), in live, backtest and Pine alike.

## 5. Backtesting (`Backtest.js`)

`simulate_()` engine: next-open fills, fee 0.10% and slippage 0.05% per side, sizing from
equity at the signal close, exposure cap, optional `closeAtEnd` for walk-forward windows.

| Stage | Function | Rule / setting |
|---|---|---|
| History | `buildHistory`, `updateHistory` | 1095 days from Coinbase into the History sheet; weekly run appends new bars only |
| Detailed | `runDetailedBacktest` | Full metrics: CAGR, max DD + duration, MAR, Sharpe, Sortino, PF, payoff, avg R, exposure, fees |
| Sweep | `runSweep` | breakout {10,15,20,30,40,55} × stop {1,1.5,2,2.5,3}; plateau check vs the 8 neighbouring cells |
| Walk-forward | `runWalkForward` | tune on 1,500 bars, test on next 500, slide by 500; objective = return ÷ max DD; ≥5 trades; WFE = mean OOS log-rate ÷ mean IS log-rate |
| Monte Carlo | `runMonteCarlo` | 2,000 runs, seed 42; shuffle (order luck in drawdown) + bootstrap (outcome range); needs ≥10 trades |
| TV compare | `compareTvTrades` | matches entries to a TradingView trade-list export; skips first 500 bars (indicator seed differences) |
| Live decay | `compareLiveVsBacktest` | backtests exactly the paper account's period with its own costs |

`AutoBacktest.js` runs every stage weekly (Sunday 09:00 KL) inside a 4.5-minute budget,
appends one row to **BT_Log** (never overwritten), and applies the verdict rules:

| Result | Verdict |
|---|---|
| Profit factor < 1, OR walk-forward fixed-param return < 0, OR WFE < 30% | FAILS |
| < 2 years of history OR < 30 trades | CAN'T JUDGE YET |
| Trails buy & hold with MAR < 0.5, OR sweep spike, OR MC 95th-pct DD > 25% | PASSES WITH WARNINGS |
| None of the above | PASSES SO FAR |

Thresholds live in `CONFIG.BACKTEST` and are meant to be set **before** looking at results.

## 6. Research lab (`Lab.js`)

Purpose: let the strategy improve without curve-fitting. Test enough variations on one
dataset and some will look great by luck; the lab exists to stop that.

- **Split never moves:** ~300 warm-up bars (unscored) → research period → **locked holdout
  = most recent 365 days**. Experiments never see the holdout.
- **Three tests, all required** on the research period, candidate vs current live strategy:
  1. Score (return ÷ max DD, floor 1) improves ≥10%.
  2. Wins ≥ 67% of 6 time blocks (per-block returns from one equity path).
  3. Neighbours: each changed number ±~20% (int step `max(1, round(0.2v))`) must
     **strictly beat** the baseline in ≥ 2/3 of cases. Ties don't count — a bug here once
     let spikes through.
- **Verdicts:** IMPROVES, FRAGILE (better but inconsistent or a spike), NO BETTER, WORSE,
  TOO FEW TRADES (< 30).
- **Whitelist `LAB_ALLOWED`:** breakoutLookback 5–100, exitLookback 3–60, atrPeriod 5–50,
  stopAtrMult 0.5–5, trendEmaPeriod 20–300, maxBarsInTrade 10–200, skipWeekendEntries bool,
  minVolumeRatio 0–3, minAtrPct 0–10, maxAtrPct 0–20. **Risk per trade is deliberately
  excluded** — raising risk inflates backtest returns without improving the strategy.
- **Claude proposals** land as `PROPOSED` and do not run until the owner sets `QUEUED`.
  Invalid keys and duplicates are rejected.
- **Promotion** is menu-only: one holdout test (counter `LAB_HOLDOUT_USES`), then a yes/no
  dialog. Accepted overrides go to Script Property `LIVE_STRATEGY`, layered over
  `CONFIG.STRATEGY` at load time; `Config.js` is never edited. Revert removes the layer.
- Every experiment increments `LAB_TRIED` so the number of tries behind any "winner" is visible.

On synthetic test data none of the 16 starter experiments reached IMPROVES (three were
FRAGILE). That is the expected behaviour, not a bug.

## 7. Live operation

`runMonitor` (every 15 min, script lock held):
1. Skip without fetching unless `now >= lastBarProcessed + 2 × interval` (~6 fetches/day).
2. Act once per closed candle (`lastBarProcessed` guard).
3. On a signal, **commit state first**, then crosscheck + paper fill (fast, price-sensitive),
   then the slow agent note, then journal + alert. A crash after step 3 cannot re-fire it.
4. Paper equity snapshot once per bar.

Paper account (`PaperBroker.js`): fills at the live ticker ± slippage with fees; sizing
uses the actual fill vs stop; capped by exposure and cash. Parity check: over 1,000 test
bars paper and same-period backtest made the same 10 trades, 0.07 pts apart.

Grader: 12 bars after each signal, the note is graded accurate / partly_accurate / wrong /
**unfalsifiable** (a note vague enough to be right either way — a prompt problem).

## 8. Agent (`Agent.js`)

Tool loop, max 6 turns, every call written to the Trace sheet. Tools are **read-only**:
market snapshot at any timeframe, price history, past signals, recent lessons, position
state. The tool list is the security boundary — no tool may place orders, edit config or
write signals. Tool errors return `{error}` to the model instead of crashing. On any
failure the note falls back to the one-shot `writePreTradeNote_`.

## 9. External inputs and the web panel

- `doPost` (`Webhook.js`) routes TradingView and Telegram. Apps Script can't read headers,
  so authentication is a secret inside the JSON body, compared with `safeEqual_`.
- **TradingView is a witness, not a decision-maker.** Its alerts only write Crosscheck rows;
  only Apps Script trades. Rows become MATCH when both engines report the same bar;
  `reconcileCrosscheck_` flags one-sided rows after 2 bars. (Free TradingView has no
  strategy alerts; this is off by default.)
- Telegram: dedupe on `update_id` (Apps Script answers POSTs with a 302 and senders may
  retry), questions queued and answered from a one-off trigger.
- **Panel** (`Dashboard.js`, `DashboardPage.html`): five tabs, read-only. The Live tab has a market
  switcher: the live strategy, or any enabled challenger market (e.g. gold) drawn the same way from
  its paper book (`getDashboardData(k, marketId)`). Challenger candles are cached until the next bar
  can close and the price for 5 minutes, so a panel left open all day stays near 300 Twelve Data
  requests (free plan: 800/day). The choice is remembered per browser. Every endpoint calls
  `requireKey_()`; `google.script.run` can't return Dates, so all cells go through `cell_()`.
  State-changing actions stay in the sheet menu behind Google login.

## 10. Platform constraints that shaped the design

- 6 min per execution, 90 min trigger runtime per day (consumer account), 20 triggers.
  4h candles + early exit keep the monitor at a few minutes a day.
- Web app `/exec` serves a frozen version; `/dev` serves latest saved code but only for the
  owner's logged-in account. Triggers always run latest saved code. Max 200 versions per
  project — which is why redeploy-on-every-save was rejected.
- A deployment must be type **Web app**, not Library.
- The HTML file is `DashboardPage`, not `Dashboard`, to avoid clashing with `Dashboard.js`.
- Menu items can't call functions ending in `_`; use a public wrapper (e.g. `resetBotState`).
- Binance often returns HTTP 451 to Google's IPs; Kraken's API serves only 720 bars.

## 11. Pine parity (`donchian_analyst.pine`)

Mirrors the rules exactly, including state flipping on the signal bar via its own `inTrade`
variable, close-based stop, and exit priority. It does **not** have the four optional
filters. Pine seeds EMA/ATR slightly differently, so the first ~500 bars may disagree;
after that, disagreement means a bug or a data mismatch.

## 12. How changes were verified during development

A Node harness with Apps Script mocks (SpreadsheetApp, PropertiesService, UrlFetchApp,
etc.) and seeded synthetic regime-switching price data. Checks that should be re-run after
related changes: indicator arrays align with candles; Donchian excludes the current bar;
EMA seed = SMA; state machine never double-enters; live monitor signals == backtest
signals; ledger reconciles with equity; no hidden leverage; filters-off parity; lab
verdict paths; every panel endpoint rejects a wrong key; no Date objects in panel payloads.
These now live in `tests/` (`node tests/run.js`, offline, ~45 s): a fake Apps Script world whose
UrlFetchApp serves Coinbase and OANDA responses from seeded synthetic prices, so the real data
adapters run. It checks live/challenger isolation, book reconciliation, no look-ahead, gold's
weekend handling, the AI gate, history, web-app links and the per-market backtest.
`--against <git ref>` also proves the live strategy's signals, fills and equity match that
commit. Each check was confirmed to fail when the code it guards is deliberately broken.

## 13. AI gate (`AiGate.js`) — shadow only

Source idea: a rules strategy with one "thinking if" — enter only when the rules fire AND a
fast model answers `{"action":"buy","conviction":≥X,"risk_flag":<Y}`; stops and exits stay
with the rules; a high risk score may argue for an early exit. "Rules manage the money, the
AI handles the reflexes."

What is built: on every rule entry bar and every bar while LONG, `runMonitor` asks Claude
(`CONFIG.GATE.model`, effort `low`, structured output with a JSON schema) for those three
fields, and logs them to the **Gate** sheet with what the gate *would* do:

```
FLAT + rule entry  -> ALLOW_ENTRY if action=buy, conviction >= 1.0, risk_flag < 0.5, else BLOCK_ENTRY
LONG, no signal    -> EXIT_EARLY  if action=sell and risk_flag >= 0.7, else STAY
```

When the trade closes, its real R is written to every Gate row of that trade (`FinalR`).
`showGateReport()` compares avg R of would-allow vs would-block entries, and R at the
first early-exit flag vs the rule exit. It refuses a verdict below 20 closed trades.

Why shadow, not live:
- **No honest backtest.** The model has seen BTC's history, so replaying past bars through
  it leaks the future. Forward logging is the only clean evidence. The snapshot carries no
  dates, but the price level alone can identify the period.
- **One strategy, Pine parity.** A live veto would make live differ from `decideAtBar_`, the
  backtest, the lab and the Pine script, and TradingView would flag every vetoed entry.
- Turning it into a real vote would be a new decision for the owner, with the §1 rule
  rewritten deliberately — not a config flip. `mode` only takes `'shadow'` or `'off'`.

Safety properties (verified with mocks): the gate never writes `BOT_STATE` or the paper
account; any API error or refusal becomes a `NO_VERDICT` row and the monitor carries on;
bar-by-bar monitor output with the gate on equals the output with it off (same signals,
state and paper account). Refusal fallback (`fallbacks: "default"`) is enabled.

Cost: one call per entry plus one per 4h bar in a trade — a few calls a day at most.

## 14. Challenger (`Challenger.js`) — multi-market

The live strategy trades BTC 4h only: 2–3 signals a month. The challenger runs the same
`decideAtBar_()` (with `CONFIG.STRATEGY + CHALLENGER.overrides`) on every enabled market in
`CHALLENGER.markets`. The owner's focus is **gold and major FX pairs** (XAU/USD, EUR/USD,
GBP/USD, USD/JPY, AUD/USD via Twelve Data). Six crypto markets stay listed but off: their
Oct 2023 – Sep 2026 backtest (untuned rules) was profitable on all six, +36% equal split, but
trailed buy & hold (+166%). **Every market starts `enabled: false`** and is switched on only after
its row in MM_Backtest has been reviewed — the rules were built and tested on crypto, not FX.

- One $1,000 paper book per market (`CH_PAPER_<ID>`), own position state (`CH_STATE_<ID>`), own
  start (`CH_START_<ID>`). The total is the equal-weighted average of the markets' returns, the
  same way the backtest combined them. Fills use the market's own price.
- Per-market costs (`feePct`, `slippagePct`) replace PAPER/BACKTEST costs. Gold and FX are
  spread-only on most brokers (0.01–0.02% per side assumed); crypto keeps 0.10% fee + 0.05% slip.
- Overnight swap (CFDs): per market `swapLongPctYear` (+ `swapDays`, `rolloverHourUtc`). MT5
  "percentage, current price" swap: units × price × rate ÷ 360, charged on the bar containing the
  rollover (21:00 UTC ≈ broker server midnight) on each listed weekday. Gold: −5.92%/yr, Mon–Fri
  once each, from the OANDA MT5 `XAUUSD.sml` specification. `swapForBar_()` is the one rule; the
  backtest (`simulate_`, off by default, so BTC is unchanged), walk-forward and the paper book
  (`paperChargeSwap_`) all use it, and it is part of each trade's P&L and R.
- Exposure stays capped at 100% of the book (no leverage). On FX a 2×ATR stop is often < 1% of
  price, so the 1% risk budget would need > 100% exposure and is capped: FX trades risk less
  than 1% and returns look small. Judge FX on profit factor, win rate and avg R, not % return.
  Allowing leverage is an owner decision, not a tuning knob.
- `PaperBroker.js` takes an optional book (with a `tag` → leading Market column, so every market
  shares MM_Trades / MM_Equity; and optional `feePct` / `slippagePct`), risk % and live price.
  The live account passes none of them.
- Renaming the challenger, or changing its interval or overrides, clears all `CH_` keys and starts
  a new comparison. Switching a market on later does not.
- Twelve Data: `/time_series` (4h, `timezone=UTC`, `order=ASC`, up to 5000 bars ≈ 3.2 years of 24/5
  data in one call) and `/price`. The key travels in the `Authorization: apikey …` header, never the
  URL. Errors arrive as HTTP 200 with `status: "error"`; `twelveGet_` treats both as errors. Free
  plan: 800 requests/day, 8/minute — the challenger needs ~6 a day per market. Whether the free
  plan serves 4h bars for XAU/USD was unconfirmed when built: Check installation fetches them.
- OANDA v20 is kept as an option (`provider: 'oanda'`), but OANDA Global Markets accounts are
  MT5-only and get no v20 token.
- Gold and FX are 24/5: no weekend bars; when no new bar has closed a market backs off 30 minutes.
- No agent note, AI gate, alert or cross-check: paper and log only.
- `challengerBacktest()` (menu) backtests every listed market, enabled or not, over 3 years into
  MM_Backtest, each with its own costs. It is how a market is vetted before it is switched on.
- `challengerWalkForward()` (menu) runs the live strategy's walk-forward engine (`walkForward_`,
  shared with `runWalkForward`) on each enabled market, with its own costs and as much history as
  one provider call gives (Twelve Data: 5000 4h bars, ~6 folds of 1500 train / 500 test bars).
  Pass rule = the weekly backtest's: current settings make money on unseen data and WFE ≥
  `BACKTEST.minWfePct`. A market needs HOLDS UP here before it is considered for live.

Switching live to multi-market is the owner's call, after the comparison and a review of
MM_Backtest — and it would need multi-symbol state in the live monitor, journal and Pine charts.

## 15. Morning map (`Morning.js`) — zones as a map, not signals

The owner asked (30 Oct 2026) for a daily phone message with supply and demand zones from a higher timeframe
and "high-probability" entries on a lower one. What was built, and why it looks the way it does:

- **The evidence first.** `research/supply_demand.js` (classic base zones on M15/H1, settled on M1 data) and
  `research/sd_lab.js` (69 versions collected from public sources: classic base zones on H1/H4, smart-money
  order blocks on H1/H4, fair value gaps on M15/H1; limit, rejection-candle and change-of-character entries;
  with and without the H4 trend; session, displacement, structure-trend and liquidity-sweep variants) found
  no supply-and-demand entry that passes the project's test. The only design-half candidate (H4 order blocks,
  limit at the block, with the H4 trend: 2023-24 PF 1.58, +27R) made -1R on 2025-26 (PF 0.99). Fair value
  gap limit entries lose heavily: tiny stops are eaten by the spread. So the message never calls a zone a
  signal or "high probability"; it says so in the text.
- **What it sends** (07:30 script time, Monday-Friday, only while gold trades): the 4-hour trend (EMA 100 of
  the broker's 4-hour bars), the nearest standing 4-hour order blocks (up to 3 above and 3 below, fresh or
  tested), the levels the EAs actually trade today (Dual Thrust from the intraday EA's DAY line in MT5 Log;
  the H4 EA's 20-bar breakout levels, computed from the same bars), the day's strategy times in the owner's
  clock, and a warning when an EA has not been heard from for an hour.
- **Order blocks** were chosen for the map because they are the standard definition in public tools
  (LuxAlgo / smart-money concepts), so the owner sees the same kind of zone on TradingView, and their record
  was the least bad. The rule is `orderBlocks()` in `research/sd_lab.js`; `morningOrderBlocks_()` must find
  the same zones (tests/run.js checks). A zone dies when a 4-hour bar closes beyond its far edge.
- **Bars match the broker:** Twelve Data's hourly XAU/USD is grouped into 4-hour bars on the broker's clock
  (New York + 7 h; UTC+3 in US summer time, UTC+2 otherwise), the same boundaries as MT5 and TradingView.
  Prices differ from the broker's by cents to about a dollar. Twelve Data also sends flat hourly bars while
  gold is shut (seen in the first live picture: flat weekend stretches, and an EMA 100 of 4078.8 against the
  broker's ~4102); `morningTrading_()` keeps only Monday 01:00 to Friday 24:00 broker time outside the
  00:00-01:00 break, and only bars with a range. Without that the map would also go out on weekends.
- **Picture:** Google's Charts service (a line chart of 4-hour closes with each zone's two edges). No
  third-party chart service: nothing leaves Google and Telegram. If the picture fails the text still goes.
- **Telegram:** the chat ID lives in Script Property `TELEGRAM_CHAT_ID` (set by Connect Telegram from the
  bot's latest private message), not in `Config.js`, so the public repo never holds it. The agent's
  Telegram handler and the old alerts read it through `telegramChatId_()`. Errors from the Bot API carry
  Telegram's description, never the URL (it contains the token).

## 16. Fixed trade size (owner decision, 30 Oct 2026)

Both EAs trade a fixed size, `InpFixedLots` = 0.01 lots (1 ounce), never below 0.01: they refuse to start
with a smaller non-zero value. `InpFixedLots` = 0 brings back the earlier percent sizing, with its inputs and
its ceilings. A fixed size over the leverage cap is not traded rather than cut. Entries, stops and exits are
unchanged, so results in R stay comparable; dollars do not.

What it changes. Stops are from the tester trades of April-October 2026; "size before" is what percent sizing gives on a $10,000 account at the median stop:

| Strategy | Size before | Median stop = cost at 0.01 lots | 90th percentile | Largest |
|---|---:|---:|---:|---:|
| New York opening range | 0.006 | $20 | $29 | $44 |
| Asian range breakout | 0.007 | $33 | $39 | $62 |
| Dual Thrust | 0.001-0.002 | $126 | $207 | $256 |
| R-Breaker | 0.004 | $52 | $61 | $80 |
| Momentum at 16:00 | 0.002 | $53 | $74 | $92 |
| Momentum at 20:00 | 0.004 | $52 | $71 | $92 |
| H4 swing (2 x ATR; broker stop at twice that) | 0.013 | $74 | $90 | $152 |

- Risk now follows the stop's width, not the account. Dual Thrust grows about 5x and carries the largest risk:
  one stop can pass the 2% daily limit, which only blocks new trades. H4 shrinks by about a quarter.
- Three things no longer apply at a fixed size: the half-risk weights on New York opening range and Momentum
  at 16:00 (chosen on 14 Oct to cut the 2015-22 drawdown), the 1% and 2% per-trade ceilings, and Dual Thrust
  sitting out days when its stop is too wide for the smallest size.
- The size does not change as the account grows or falls, and the same 1 ounce is a far bigger bet at $4,000
  gold than it was at $1,000.
- Replaying the tester's intraday trades at 0.01 lots from $10,000 (closed trades, with the 2% daily limit;
  percent sizing in brackets): 2008-14 +29.7% and 3.7% drawdown (+66.9%, 10.7%); 2015-22 +4.2%, 6.9% (+2.8%,
  17.7%); 2023-26 +37.7%, 5.8% (+31.2%, 6.7%); April-October 2026 +6.7%, 5.7%, worst day -$233 (+2.3%, 2.4%,
  -$63). The older periods flatter it because their stops were small in dollars; the last is closest to today.
  The H4 EA's tester journals were not kept, so its dollars are not in this replay.

## 17. Take-profit on every strategy (owner decision, 30 Oct 2026)

Every order now carries a take-profit at the broker, so a trade can bank a gain even with the EA off. The level is
a multiple of the trade's stop distance, set by inputs (0 = none) and chosen on 2023-2024 only, per strategy, as the
best total R / drawdown R (`research/tp_lab.js`):

| Strategy | Take-profit | Reached, 2025-26 | PF 2025-26, no target -> target |
|---|---:|---:|---:|
| New York opening range | 4R | 2% | 1.07 -> 1.08 |
| Asian range breakout | 1.5R | 26% | 0.87 -> 1.07 |
| Dual Thrust | 1.5R | 1% | 1.63 -> 1.68 |
| R-Breaker | 3R | 0% | 2.03 -> 2.03 |
| Momentum at 16:00 | 1.5R | 6% | 1.25 -> 1.20 |
| Momentum at 20:00 | 1.5R | 1% | 1.26 -> 1.25 |
| H4 swing | 1.5R (3 x ATR), then waits | 53% | 1.93 -> 2.08 |

H4 needs the wait. Without it 84 of its 107 targets were followed by a new trade the same way within two bars, the
same breakout bought again at a worse price, and the portfolio's drawdown rose from $959 to $1,214. After a target
that side now waits for a close back inside the 20-bar channel. This rule was added after seeing that on all the
data; only its level was chosen on 2023-2024 alone. Dual Thrust stops for the day after a target, as it does when
it runs out of trades, so its reversal order is cancelled at once.

At 0.01 lots, 2025-2026, the whole portfolio without and with the targets: PF 1.23 -> 1.28, +$3,136 -> +$4,698,
drawdown $959 -> $986, worst day -$428 -> -$268, worst trade -$212 both ways. 2023-2024: PF 1.21 -> 1.23, +$1,478 ->
+$1,512, drawdown $415 -> $368, worst day -$67 -> -$83.

- A target does not limit a loss: the stop does, which is why the worst trade does not move. The lever for that is
  the stop's size. Skipping trades whose stop costs over $150 (40 of 2,690) takes the worst trade to -$127 and the
  drawdown to $739; built on 4 Nov (section 19).
- The levels were tested on 2023-2026 only, the bars the research has. The 18-year figures in `Mt5.js` come from
  tester runs without targets, until the older eras are run again.
- The H4 tester run now needs "1 minute OHLC", so the target fires inside the bar as it does live.

## 18. Market closed: nothing is resent until gold has a new quote

Gold shuts for the daily break and the weekend. Both EAs used to resend a refused order on every tick and every timer
event until its bar ended, and no bar can end while no quotes come. Attached on Saturday 31 Oct 2026 at 13:05 local
with a short signal pending, DonchianGold sent a market sell every 30 seconds, about 5,000 until Monday. And its stop
and target came from the current bid and ask, so a timer event after the reopening but before the first tick priced
them from Friday, and that order would have been accepted.

The rule, in both EAs: at start-up and after a "market closed" reply nothing goes out until gold has a quote newer
than the last one seen (`WaitingForQuote()`, `NoteRefusal()`). The order stays pending meanwhile. On the first Monday
tick the old signal is dropped with a SKIP row and the newest closed bar is decided afresh, as before. Exits stay
pending until they are done, and GoldIntraday holds its stop orders and cancels back the same way.

- It reads gold's own quote time on purpose. `TimeCurrent()` stands still at Friday's last tick over a weekend, so
  a session check on it reads "open", and during gold's daily break other symbols' quotes can move it. The session
  table does not know holidays either: 30-odd days in 2023-2026 ended early (last bar 19:58 to 21:43 server).
- Only "market closed" waits. Any other failure, and any send with no such reply before it, works as before.
- Quotes can come before orders do: in the tester, history up to Feb 2024 starts at 01:03 while orders open at 01:05.
  Those entries are resent once per new quote and fill at 01:05:00, in the same bar. A fixed back-off would have moved
  those fills.
- **Strategy Tester: use "1 minute OHLC".** "Open prices" has no tick between bar opens, so what is refused at the
  00:00 bar can no longer fill at 01:05 on a stale quote, as it used to. Those entries now end in a SKIP row and those
  exits wait for the 04:00 bar.
- `tests/mql.js` runs the EAs' own MQL5 functions in Node against a fake broker, for the timelines the tester can't
  stage. Fed the real M1 history 2023-2026 that way, the old and new builds made the same trades at the same times and
  prices; that replay matched the real tester run's entries at 100% (H4) and 99.8% (intraday) of them. Only the wording
  moves: fewer failed attempts in an exit row, and in GoldIntraday one ERROR row per closed market, not one per strategy.
- DonchianGold writes the decided bar and a pending entry to disk at once, so a crash cannot decide that bar again. It also waits up to a minute for a position's closing deal to reach the terminal, because the wait after a take-profit depends on seeing it.
- **DonchianGold skips an entry it missed.** More than 15 minutes after its bar's first price, an entry ends in a SKIP
  row instead of an order, whether it is a new decision or a retry. Exits always go, and the next bar decides as usual.
  7 of the first 23 live decisions came over an hour late, after the PC or MT5 had been off, one by 239 minutes; the
  research only measures entries at the bar's first price, and GoldIntraday never chased. It is measured from the first
  M1 bar inside the bar, because the open time misleads: the 00:00 bar's first price comes about an hour later. The
  longest genuine wait in 2023-2026 is 2 minutes, so a run with no restarts should not change: in the replay every bar
  is decided within a minute of its first price. A closed market is asked about first, so a pending entry over a weekend
  still waits for Monday's SKIP row. Price moves little from the fill in that time (typically 0.07 of the stop after 15
  minutes, 0.25 after 4 hours, on the 199 entries of 2023-2026) and its average drift is close to zero, so this keeps
  live trading on the tested rules; it is not a measured gain.
- **Both EAs give MT5 a minute to catch up.** After a start, a sleep (no `Run()` for over 90 seconds) or a lost
  connection, nothing that reads bars runs for 60 seconds, or longer if `SERIES_SYNCHRONIZED` says MT5 isn't done, up to
  5 minutes. Of DonchianGold's 18 live decisions that could be checked against the full history, 3 used holes: 2 in the
  very second it started (29 Oct 2026, after 13 days off: channel low 4015.9, really 3988.9; EMA 4172, really 4102) and 1
  straight after a sleep (EMA 0.7 off). No order came from them, but any could have. GoldIntraday works out a day's levels
  once and keeps them all day, so a hole at that moment would last until the next day: at that same start its Dual Thrust
  levels were 4017.108-4114.212, really 4019.820-4111.500, put right only by a reload 18 seconds later. That also shows
  how quickly those 13 days were filled. The time comes first because the flag alone can't be trusted: forum tests show
  it reading true with data missing. What reads no bars never waits: an exit already decided, the kill switch, reports of
  fills and outside closes, and in GoldIntraday flat at 23:00. An exit that still needs a bar's numbers waits with the
  broker's stop in place, and GoldIntraday's resting orders are left alone until then. The tester skips all of this. Fed
  the M1 history with the timer running, each EA's live path made the same journal as its tester path. A real restart
  has not tested it yet.

## 19. A $150 stop cap, and every take-profit from the fill (owner decision, 4 Nov 2026)

**The cap.** Neither EA takes a trade whose stop would cost more than $150 at its size (`InpMaxStopUsd`, 0 = none).
It is measured before anything is sent, where the research measures it: a resting stop order from its level to its
stop, a market entry from its stop distance, and DonchianGold from its 2 x ATR strategy stop, not the 4 x ATR broker
stop. Over the cap the entry ends in a SKIP row ("its stop would cost $163.40, over the $150 cap"), in GoldIntraday once
a day per strategy. Nothing else changes: a DonchianGold signal dropped this way can come again on the next bar, as
it can in the research.

It is built into both research engines, not filtered afterwards: `S.maxStop` in `research/intraday.js` (`MAX_STOP`,
set by `portfolio()`), `cfg.maxStop` in `research/daytrade.js` and `research/parity_mt5.js`. At 0.01 lots it skips 40
of 2,690 trades in 2023-2026, 38 Dual Thrust and 2 H4, all in 2025-26:

| 2025-26, 0.01 lots | Without the cap | With it |
|---|---:|---:|
| Profit | +$4,698 | +$4,552 |
| Worst drawdown | $986 | $739 |
| Worst day | -$268 | -$236 |
| Worst trade | -$212 | -$127 |
| Largest stop | $735 | $150 |

- 2023-24 does not change (PF 1.23, +$1,512, drawdown $368): its largest stop was $106.
- Inside the engines it gives exactly what filtering the trades afterwards gave in section 17: no skipped trade moved a
  later one.
- $150 was picked after $100, $150 and $200 had been measured on both periods, so 2025-26 is no unseen test of it. It is
  a limit on what one trade can lose, not an edge.
- `research/tp_lab.js` runs without the cap (`portfolio(m15, { maxStop: 0 })`), so its 30 Oct results still reproduce.

**The take-profit from the fill.** The research has always measured a target from the fill: the fill plus the
multiple x (fill - stop). The EAs measured it from the price the order was sent at, a stop order's from its level, so
slippage changed the ratio. The New York ORB sell stop at 3942.150 on 3 Nov filled $1.085 lower, at 3941.065, and its
1:4 became 1:3.3 (target 3914.070). Now each EA puts the take-profit right once the position is there (`FixTargets()`
in GoldIntraday, `FixTarget()` in DonchianGold): exactly the strategy's multiple of the risk from the real fill. On
that trade, 3908.645. The stop is never touched.

- It runs on every tick, before the history wait, and sends only when the level differs. A "market closed" reply waits
  for a new quote, like every other send. A refusal for good (say the price is already past the new level) leaves the
  order's own take-profit in place, with one ERROR row. Each move is a TARGET row in the journal.
- DonchianGold measures from its strategy stop, 2 x ATR from the fill, so its target is 1.5 x that: 3 x ATR.
- Live, most take-profits move by a few cents to a dollar. In the tester an order fills at its price, so a move happens only
  when a bar gaps past a stop order's level, where the research also measures from the gapped fill. Parity should not
  change, but the Strategy Tester has not run these builds yet (DonchianGold 1.06, GoldIntraday 1.15).
- `tests/run.js` drives both on the fake broker with the 3 Nov and 2 Nov trades, the cap at exactly $150.00 and
  $150.01, a refusal, and a closed market. Ten deliberate breaks of the new code were each caught.

## 20. A trailing stop on H4, not on the intraday six (owner request, 5 Nov 2026)

The owner asked for a trailing stop. `research/trail_lab.js` tested seven choices, fixed before running, on the EAs as
they trade now (0.01 lots, take-profits from the fill, the $150 cap): none; move the stop to the fill once the trade is
0.5R or 1R up; or trail it 0.5R or 1R behind the best price since the fill once the trade is 0.5R or 1R up. R is the
strategy's own stop distance. Every take-profit stays. Rules: one choice for all six intraday strategies together
(moved at each M15 close), and one for H4, where either the strategy stop (checked on 4-hour closes) or the broker stop
(fires inside a bar) moves, moved at each 4-hour close. The pick is the best profit / worst drop on 2023-2024 only, and
it must beat "none" there; 2025-2026, seen once, must then show a better profit / worst drop and at least 90% of the
profit.

- **Intraday: none.** Every trailing choice made less money than "none" in both periods, so nothing was picked. Their
  targets are close (1.5R on four of them) and their trades are short: a trail mostly cuts trades that would have gone
  on to the target.
- **H4: the broker stop, 0.5R behind the best price from +1R.** On 2023-2024 it tied with 1R behind (2.413 against
  2.411 profit per dollar of drawdown, both well above 1.60 for none); the rule took the higher. 2025-2026:

| H4, 0.01 lots | None | Trailing | 
|---|---:|---:|
| 2023-24 profit / worst drop | +$261 / $163 | +$362 / $150 |
| 2025-26 profit / worst drop | +$2,153 / $367 | +$2,263 / $263 |
| 2025-26 trades, win rate | 95, 55% | 108, 67% |
| 2025-26 stopped by the trail | — | 37% |

  All seven strategies together, 2025-26: +$4,552 / $739 becomes +$4,662 / $607; 2023-24: +$1,512 / $368 becomes
  +$1,614 / $332. The worst trade is unchanged ($127): a trail never limits a loss, only a giveback.
- Caveats. About 90 H4 trades a half is a small sample. On 2023-2024 only the +1R start helped (starting at +0.75R or
  +1.25R did less well or worse than none); on 2025-2026 every nearby setting beat none. The older eras (2008-2014,
  2015-2022) are the honest next test and need the Strategy Tester: `InpTrailAtR = 0` runs the EA without it.
- How the EA does it (`TrailStop()`, DonchianGold 1.07, inputs `InpTrailAtR = 1.0`, `InpTrailDistR = 0.5`): after each
  4-hour bar has been decided it reads the closed bars since the fill bar, takes the highest high (lowest low for a
  short) and, once that is 1R in profit, moves the broker stop to 0.5R behind it. Only ever tighter; a gap past the
  new level closes at market (EXIT_TRAIL), which is what the research's fill at the open is. Worked out afresh from the
  bars each time, so a restart loses nothing. A broker-stop close after a move is journaled EXIT_TRAIL, before one
  EXIT_HARDSTOP. With the trail on, a lost strategy stop is rebuilt from the signal bar's ATR, not from the broker stop.
- The research reads shorts' best price from the Bid low, as the EA reads it from its bars (`research/daytrade.js`
  `cfg.trail`; the intraday engine has `S.trail` too, for the study only). Tests: 249 PASS; eleven deliberate breaks of
  the new code were each caught. The Strategy Tester has not run 1.07 yet.

## 21. Adding to a winning H4 trade: tested, not built (owner request, 5 Nov 2026)

The owner asked for more entries when the trend is going well, within the loss the account can bear. `research/pyramid_lab.js` tested it on H4 as it trades now (trail included), fixed before running: add 0.01 lots on (A) a new breakout close, the entry rule again, or (B) a close 1R beyond the newest entry; at most 2 or 3 positions; each add a trade of its own (own stop, take-profit, trail), the 10-bar channel exit closing them all; an add only if the loss with every open stop hit, the add included, stays within $150 (a trailed stop counts its locked-in gain). Its engine with adding off gives `research/daytrade.js`'s 222 trades exactly. Same pick and pass rules as section 20.

| H4, 0.01 lots a position | None | A: new breakout, up to 3 (picked) |
|---|---:|---:|
| 2023-24 profit / worst drop | +$362 / $150 | +$834 / $250 |
| 2025-26 profit / worst drop | +$2,263 / $263 | +$3,168 / $604 |
| 2025-26 worst day | -$125 | -$190 |

- **FAIL:** on 2025-26 the drawdown grows faster than the profit (profit per dollar of drawdown 5.25 against 8.61). 95 of 244 adds were stopped out: a breakout that comes again is often the top. Up to 2: +$3,030 / $423, also worse. B made less than none on 2023-24 (+$117 / $297).
- Not built: both EAs keep one position per strategy. The $150 budget is the owner's per-trade cap; other budgets were not tried.

## 22. Stress test: worst drawdowns, worse fills, volatile days (owner request, 6 Nov 2026)

The owner asked for each strategy's worst drawdown, whether the backtests include slippage and optimization, and whether the strategies survive imperfect entries and high pressure. `research/stress_lab.js` runs all seven as the EAs trade now (0.01 lots, take-profits from the fill, $150 cap, H4 on 1.06 without the trail) from 2023-04-03 to the end of `data/`, under five fill levels fixed before running. `research/stress_chart.js` draws the balance, the drawdown and gold's monthly candles into `data/reports/stress_chart.html` (git-ignored).

- **Slippage:** the research already charges the bar's real spread plus $0.05 a side (intraday) or 0.01% a side (H4, about $0.20-0.40). The Strategy Tester charges the spread only. Live demo stop-order entries, 12 Oct - 5 Nov 2026, slipped $0.29 on average (10 fills, median $0.13, worst $1.09), about six times the intraday assumption.
- **Optimization:** the Strategy Tester's optimizer is never used. Settings were chosen by hand on 2023-24 from short lists fixed in advance, then judged on 2025-26. That is still selection: every lab that looks at 2025-26 uses it up a little, so it is no longer truly unseen.

| 2023-04 to 2026-10, $ at 0.01 lots | Net | Worst drawdown | MC 99% | Net with +$0.50 a side |
|---|---:|---:|---:|---:|
| All seven | +$5,822 | $739 (7.4%) | $1,568 | +$3,273 |
| H4 Donchian | +$2,413 | $367 | $835 | +$2,216 |
| Dual Thrust | +$1,001 | $291 | $553 | +$709 |
| NY ORB | +$444 | $349 | $838 | -$153 |
| MOM_20 | +$435 | $225 | $591 | -$93 |

- **Fragile to fills:** NY ORB and MOM_20 lose money at +$0.50 a side, MOM_16 and Asian Narrow at +$1.00. H4, Dual Thrust and R-Breaker barely notice.
- **Profit comes from volatile days only:** on the 182 volatile days of 973 (range over 1.5x the median of the previous 60) the book made +$6,004; on the other days -$182.
- **Era:** the book lost $29 in 2023 (from April); H4 lost $117-178 over 2015-2022 in the Strategy Tester. The profit so far comes from the 2024-26 gold trend.
- **Retired (owner decision, 6 Nov 2026):** NY ORB and momentum at 20:00, the two that lost money at +$0.50 a side. GoldIntraday 1.16 has both off by default; `research/intraday.js` RETIRED drops them from `portfolio()` (`{ retired: true }` brings them back for the older studies, which keep their numbers). The book of five: +$4,943, worst drawdown $678, MC 99% $1,164; at +$1.00 a side +$2,343 (seven: +$964). `node research/stress_lab.js --all` reproduces the table above.
- **1% risk a trade (owner asked, 6 Nov 2026), five strategies:** worst drawdown 19% at research costs, 32% with live-like fills, 43% at +$0.50 a side; 0.25% gives 5% / 8% / 11%. Up to 4 trades are open at once. Not built.
- **Ranging:** on an efficiency ratio of the last 10 daily closes (under 0.25 range, over 0.45 trend), 45% of days were ranging; the book still made 0.12 R a day then (0.32 on trend days). The two mean-reversion strategies tested on 30 Oct (RSI(2) pullback, Asian Bollinger fade) lost money even at research costs.

## 23. 0.5% risk a trade and a 15% account stop (owner decision, 6 Nov 2026)

The owner chose 0.5% risk a trade (section 22: 1% gave a 19-43% worst drop) and a 15% account stop. DonchianGold 1.08 and GoldIntraday 1.16 default to `InpFixedLots = 0`, `InpRiskPct = 0.5` (the broker's volume step is 0.001 lots, so a $77 stop gets 0.006 lots) and `InpMaxDrawdownPct = 15`.

- **Account stop:** `mt5/AccountGuard.mqh`, included by both EAs. `DrawdownStop()` keeps the highest equity seen in the terminal global variable `DG_PEAK`; when equity falls more than 15% below it, it sets `DG_KILL = 1` (saved to disk at once) and returns one KILL_SWITCH row. Both EAs call it on every run just before their kill switch, which closes their trades and sends nothing new. The owner restarts by setting `DG_KILL` to 0 in F3 (and deleting `DG_PEAK` to count from the current equity).
- **The $150 cap is now a width:** the stop's cost at 0.01 lots (1 oz), whatever the size, so it skips the same trades as `maxStop` in the research. At 0.5% the dollar risk is capped by the size itself.
- The research still simulates 1 oz a trade: decisions do not depend on the size, so parity is unchanged. The daily loss limits (3% DonchianGold, 2% GoldIntraday) are not modelled; at 0.5% the five strategies' worst research day was 1.6%.
- With live-like fills (+$0.25 a side) the five strategies' worst drop at 0.5% was 16.1% (section 22), so the 15% stop would have fired once in 2023-26.

## 24. Random fills instead of one fixed cost (owner request, 6 Nov 2026)

The owner asked that the backtest not be perfect, with the same fixed costs every time. `research/realism_lab.js` runs the book as it trades now (five strategies, H4 with the trail, 0.5% risk = $50 a 1 R) 200 times; each fill that is not a take-profit draws its own extra slippage from the live demo's 10 stop-order fills ($0.02 to $1.09, mean $0.29), tripled within 30 minutes of a high-importance US release, and 2% of fills are late ($3 more). This comes on top of the research's own costs. `cost.slipFn` (intraday.js) and `cfg.slipFn` (daytrade.js) carry the draw; both default to none.

| 2023-04 to 2026-10, 0.5% risk | Research costs | Random fills: worst 5% | median | best 5% |
|---|---:|---:|---:|---:|
| Net profit on $10,000 | +$7,654 | +$3,713 | +$4,184 | +$4,688 |
| Worst drawdown | 8.9% | 21.3% | 18.2% | 15.2% |

- **The 15% account stop fired in 192 of 200 runs.** Sizing by risk puts more ounces on tight stops, so each dollar of slippage costs more R. No run lost money; Asian Narrow was below 0 in 10 of 200 runs, the others never.
- Not acted on: the owner chose 0.5% before this was known. At 0.25% every drawdown halves (median about 9%).

## 25. Watchdog (owner request, 6 Nov 2026)

`Watchdog.js` checks the EAs every 15 minutes from Google's side and writes the MT5 Watchdog tab. The owner first asked for no notifications, then (same day) for the account stop to reach them: every ALERT goes to their Telegram once (`watchdogAlert_`, keyed so a persisting condition is not resent), with the words "nothing restarts until we decide together". The 07:30 timer sends a daily MT5 report instead of the gold morning map (`mt5DailyReportText_`), after each broker trading day. It only reads, and never copies a START row (it holds the account number). ALERT: a KILL_SWITCH row, a position without a stop, equity 15% below its peak. WARN: an EA silent over 25 minutes while gold trades, ERROR or WARN rows, equity 10% below its peak, stop orders slipping over $0.60 on average (last 20 fills), a retired strategy entering, an EA started without 0.5% risk or the account stop. Apps Script cannot and does not touch MT5: the EAs protect themselves.

## 26. Trading the news, and the news as a bias: tested, not built (owner request, 6 Nov 2026)

The owner argued that news gives faster momentum and could set the day's bias. `research/news_lab.js` tested both on M1 bars since 2023 with rules fixed before running.

- **A. Momentum after the big four US releases** (jobs report, CPI, Fed decision, press conference): wait 5 or 15 minutes, trade the way gold moved since the last price before the release, stop at the far side of that move, take-profit 1.5R, out after 60 or 120 minutes; fills drawn as in section 24 with the news multiplier. Picked on 2023-24: 15 minutes, 120 minutes (median -9.6 R, PF 0.76). 2025-26 (to 8 Oct 2026): median -1.1 R, PF 0.97, above 0 in 25% of runs: **FAIL**. With $0.05 fills (`--ideal`, for information) the same rule makes +2.4 R / +7.4 R (PF 1.07 / 1.27): the momentum is there, but the fills at news time cost more than it pays.
- **B. The surprise (actual - forecast) as a bias**, expecting gold to move against a strong jobs or CPI number: right 54% / 76% of the time 60 minutes after the jobs report (2023-24 / 2025-26), 60% / 36% after CPI; by the day's end 46% / 57% and 65% / 57%. 14 to 24 surprises a half: not stable enough to set a bias. The Fed decision has no forecast in the calendar.
- Not tested yet: the spread guard. The news multiplier (x3) is a guess until the demo has fills near releases; the watchdog's slippage figure will show it.

## 27. Fresh bars to 6 Nov 2026, held out (7 Nov 2026)

`mt5/ExportBars.mq5` 1.10 now writes M1, M15 and H1 in one run. The 7 Nov export matched the old files bar for bar except each old file's last bar (exported while it was still forming); the old files are in `data/backup_20261008/`. Bars from 9 Oct 2026 are the fresh, unseen period: `load()` in `research/daytrade.js` drops them unless a study passes `{ fresh: true }` (`FRESH_FROM`), so every earlier result reproduces (`stress_lab.js`: the book of five +$4,943 / $678, unchanged). Before the cut was added, `news_lab.js` and `stress_lab.js` ran once on the new files (news momentum still FAIL); nothing was chosen from that run. Section 26 now quotes the cut data (the old M1 file had run to 29 Oct).

**Tester confirmation of DonchianGold 1.08 and GoldIntraday 1.16 (7 Nov 2026).** Both ran with the old saved inputs (fixed 0.01 lots, all six intraday strategies), so they test the code, not the new sizing. DonchianGold H4 2023.01.01-2026.10.08, 1 minute OHLC: 12667.34, every journal row the same as 1.07's run except the SKIP wording ("at 0.01 lots"), parity 94.3% (the slippage gap of section 20 above). GoldIntraday M15 2023.01.01-2026.10.30: 14032.00, every row the same as 1.15's, parity on the five strategies still trading 95.1% PASS. A run at 0.5% risk with the two strategies off was skipped by the owner; the demo's first trades and the daily review check the sizes instead.

## 28. AMD (accumulation, manipulation, distribution): tested, not built (owner request, 7 Nov 2026)

`research/amd_lab.js`, rules fixed before running: the Asian range (bars opening 01:00-08:45 server) is the accumulation; a bar opening 09:00-15:45 that runs past one side by 0.1 x the daily ATR is the manipulation, counted when a bar closes back inside within 2 hours; enter the other way at the next open, stop 0.05 ATR beyond the sweep's extreme, out at the target, the stop or 23:00. Four choices: target the far side of the range (skipped under 1R) or 2R, with or without the H4 trend filter. Realistic fills as in section 24, 100 runs.

| Picked on 2023-24: far side of the range, with the H4 trend | 2023-24 | 2025-26 |
|---|---:|---:|
| Trades | 36 | 42 |
| Median total R / profit factor | -14.9 / 0.43 | -11.3 / 0.62 |
| Runs above 0 | 0% | 0% |

- **FAIL**, and every one of the four choices lost in both halves, also with $0.05 fills (PF 0.45-0.76). About two thirds of the trades were stopped out: the "sweep" stayed the day's high or low on only 35% of setups. On this broker's gold, a run past the Asian range more often keeps going, which is what ASIAN_NARROW trades. Turning this rule around now would be choosing after seeing the result; it would need its own study with fresh rules and the fresh period.

## 29. AMD with a liquidity sweep and an FVG entry: tested, not built (owner request, 7 Nov 2026)

`research/amd_fvg_lab.js`, on 5-minute bars from M1, rules fixed before running: liquidity = the Asian range (L1), or it plus the previous day's high and low (L2); a sweep past a pool by 0.1 x ATR between 09:00 and 16:00; then, within 2 hours, a fair value gap the other way with the bar closing back inside the swept level; a limit order at the gap's middle until 16:00; stop beyond the sweep's extreme; target the far side of the Asian range (T1) or 2R (T2); out at 23:00. Four choices, realistic fills, 100 runs; the fresh month reported once.

- **FAIL.** Picked on 2023-24: L2 T2 (-12.8 R, PF 0.83). 2025-26: -21.8 R, PF 0.60, no run above 0. Every choice lost in both halves, also with $0.05 fills (PF 0.46-0.94); 70-78% of trades hit their stop. The fresh month had 3 trades.
- With section 28 and `research/sd_lab.js` (69 supply/demand, order-block and FVG versions), five families of "smart money" rules have now failed on this broker's gold, all with rules written before the run. The rules that pass here are breakouts and trend-following, where a move past a level keeps going rather than reversing.

## 30. A more precise Asian breakout: entry, stop, target and filter (owner request, 7 Nov 2026)

`research/breakout_lab.js` changed ASIAN_NARROW one thing at a time, fixed before running, each change kept only if it beat the rule before it on 2023-24 with realistic fills (section 24, 100 runs). Its engine check reproduces ASIAN_NARROW exactly (331 trades).

| 2023-24, median over 100 runs | Trades | R | Worst drawdown R | Profit / drawdown |
|---|---:|---:|---:|---:|
| **Today**: stop order at the edge, stop the other side, 1.5R, below-median nights | 245 | +8.6 | 21.0 | 0.41 |
| Entry 0.1 ATR beyond the edge | 181 | -16.0 | 30.8 | -0.52 |
| Entry after a 15-minute close beyond the edge | 233 | -17.6 | 37.0 | -0.47 |
| Limit entry on the retest of the edge | 195 | -0.9 | 18.2 | -0.05 |
| Stop at the middle of the range | 245 | -33.0 | 48.1 | -0.67 |
| Take-profit 2.5R | 245 | +3.1 | 34.2 | 0.09 |
| Quietest third of nights only | 163 | +3.4 | 21.5 | 0.15 |

- **Nothing beat today's rule**, so it stays as it is. Waiting for confirmation or a buffer gives back the move; a tighter stop is hit far more often; a further target is reached less often.
- **The bigger finding: ASIAN_NARROW itself is marginal at realistic fills.** On 2025-26 it made a median -2.0 R (86 trades, above 0 in 13% of runs); the fresh month had 3 trades, -0.5 R. Its stops are the smallest of the five (a narrow range), so each dollar of slippage costs it the most R. **Owner decision, 7 Nov 2026: halve its risk** (GoldIntraday 1.17, `InpWAsian = 0.5`: 0.25% a trade) and judge it after about three months of real fills.

## 31. A more precise H4 entry, stop, target and trend filter (owner request, 7 Nov 2026)

`research/h4_lab.js`, the same method as section 30 on DonchianGold 1.08 (trail included), realistic fills, 100 runs. Two entry options were added to `research/daytrade.js`, both off by default (`cfg.entryBuf`, `cfg.strongClose`).

| 2023-04 to 2024-12, median over 100 runs | Trades | R | Worst drawdown R | Profit / drawdown |
|---|---:|---:|---:|---:|
| **Today** | 100 | +16.5 | 7.6 | 2.17 |
| Close 0.25 ATR beyond the channel | 88 | +10.2 | 6.3 | 1.59 |
| Strong close (outer quarter of the bar): kept | 87 | +18.9 | 5.2 | 3.71 |
| ...then stop 1.5 / 2.5 ATR | 102 / 77 | +5.1 / +15.1 | 7.5 / 4.2 | 0.69 / 3.51 |
| ...then take-profit 2.5R / none | 86 / 88 | +15.8 / +13.6 | 5.8 / 5.9 | 2.72 / 2.34 |
| ...then EMA 200 | 79 | +11.5 | 7.2 | 1.59 |

- **FAIL, today's rule stays.** On 2025-26 the strong-close entry had a better profit / drawdown (5.88 against 5.37) but only 79% of the profit (+24.8 R against +31.5 R, 95 trades against 109): it skips good trades as well as bad ones. Under the 90% rule fixed in advance it is not kept.
- H4 is the book's most robust strategy at realistic fills: today's rule made +31.5 R on 2025-26, above 0 in every run. The fresh month: 4 trades, +1.6 R.

## 32. "Buy when low, sell when high": fading the range edges, tested, not built (owner request, 7 Nov 2026)

`research/fade_lab.js`, rules fixed before running, 1-hour bars 2023-04 to 2026-10: a buy limit at the lowest low of the last N bars and a sell limit at the highest high (N = 20 or 50), stop 1 ATR beyond, target the middle of the range, out after 24 bars; on all days or only on ranging days (efficiency ratio < 0.25). Realistic fills, 100 runs.

- **FAIL, the clearest of all.** Every choice lost in both halves, also with ideal fills. Picked on 2023-24: N50, ranging days only (-143.0 R); 2025-26: -99.9 R, PF 0.69, 19% of trades won, no run above 0. Even on ranging days, a touch of the range's edge was more often followed by more of the same move than by a return to the middle.
- With sections 26, 28, 29 and `sd_lab.js`, every rule that bets on a reversal at a level has failed on this broker's gold; every rule that bets on continuation (H4, Dual Thrust, R-Breaker's breakout side, the Asian breakout) has made money. Untested: buying a low only inside an established uptrend (a pullback, a trend rule rather than a fade), on daily bars from 2008.

## 33. The "3-candle daily bias", tested, not built (owner's videos, 8 Nov 2026)

`research/three_bar_lab.js`, rules fixed before running: a long bias when yesterday closed above the high of the day before, a short bias when it closed below its low, none after an outside bar, carried over after an inside bar. Tested as a claim (does today reach yesterday's extreme?) and as a filter on the four intraday strategies still trading, with realistic fills, 100 runs.

- **The claim is half true and of no use.** After a long bias, today beat yesterday's high on 74% of days (52% on all days), but closed up on only 51%. The target is close by, because yesterday closed near its own high, so it is touched more often; the direction of the day is a coin toss. H4 is the same (65% touched, 50% closed with the bias).
- **As a filter: FAIL.** Trading only the bias side (F1) was best on 2023-24 (ratio 1.62 against 0.31 unfiltered) and lost on 2025-26 (-9.8 R against +22.4 R). Blocking only the side against the bias (F2) was the worst choice on 2023-24 and the best on 2025-26: a filter whose ranking flips between halves is noise. Nothing changes in the EAs.

## 34. The failed breakdown (Patrick Nill), tested, not built (owner, 8 Nov 2026)

`research/failed_break_lab.js`, rules fixed before running, 15-minute bars 2023-04 to 2026-10, long only: a range of the last 6 or 12 hours, no taller than 0.6 daily ATR, its bottom touched 3 times, optionally after a push up; a close below it, then within an hour a close back inside; a buy limit at the bottom, stop at the false low, target 3R, out after 12 hours. Realistic fills, 100 runs.

- **FAIL.** Every choice lost in both halves, also with ideal fills. The best on 2023-24 (12-hour range after a push) had only 10 trades there and 3 in 2025-26, all losers; the version without the push filter traded 70-140 times a half and lost 27-70 R. About 3 in 4 trades went straight back through the false low.
- What the video could not give: he draws his ranges by eye and says he keeps those rules to himself, and he reads volume profile, which gold CFD data cannot supply. So this tests the published idea, not his whole method. The published idea is one more reversal at a level, and it failed like the others (sections 26, 28, 29, 32).

## 35. Spread guard: tested, not built (research queue item 1, 10 Nov 2026)

`research/spread_guard_lab.js`, choices and pass rule fixed before the single run: no new entry when the entry bar's spread is over K x the median spread of the previous 20 bars (M15 bars for the intraday five; the H1 bar at the open for H4, because the H4 bar keeps its lowest spread). K = 2 or 3, one K for every strategy, picked on 2023-24; judged once on 2025-26 on the whole book (five strategies + H4 with the trail, $50 a 1 R, the section 24 fills, 100 runs with the same seeds for every choice). Pass: better worst-5% profit/drawdown than no guard and at least 90% of its median profit. The engines got an option for this (`cost.entryGuard` in `intraday.js`, `cfg.entryGuard` in `daytrade.js`), off by default; old results are unchanged.

- **PASS on the written rule, with a very small effect.** K = 3 was picked (2023-24 median profit/drawdown 0.84 against 0.77; K = 2 0.82). On 2025-26 the book's worst-5% profit/drawdown went 2.38 -> 2.45 and the median profit $2,742 -> $2,772 (101%); the median drawdown 1,001 -> 994 dollars. K = 3 fires on 0.75% of M15 bars and 0.29% of H1 bars and removes about 4 of 1,400 book trades.
- Per strategy (information): Dual Thrust, MOM_16 and H4 pass the same test; Asian Narrow and R_Breaker do not (differences of 0.01 to 0.04). Gains are tiny everywhere because the spread is rarely abnormal outside the minutes around news, which the section 24 draw already prices at x3.
- Honest reading: this is a guard against a real-world risk (an entry sent into a very wide spread), not a measurable profit gain; the improvement is inside the run-to-run noise. If built it would be a small, safe EA input (skip the entry when `SYMBOL_SPREAD` is over 3 x the median of the last 20 bars), and a research-only claim that "it helps" would be overstated. Not built; the owner decides.

## 36. A second trend entry: buying the pullback, tested, not built (owner, 11 Nov 2026)

Owner: "chasing the trend is good, can we add more rule for entering?" `research/pullback_lab.js`, rules fixed before running, 4-hour bars 2023-04 to 2026-10, long and short: in a trend (EMA 9 > 21 > 50, all rising), a bar dips to the EMA 9 or 21 and closes above the EMA 50; a stop order above its high for 2 bars; stop at its low (at most 2 ATR, $150 cap); exit at 2R, or on a close back below the EMA 21. Swap and realistic fills, 100 runs. To pass it had to make money on its own AND improve today's H4 breakout when added to it.

- **The entry itself works.** All four choices made money in 2025-26 in every run, also with ideal fills. The pick (dip to EMA 21, ride until a close below it): 78 trades, PF 1.26, +11.4 R. It is the first idea from the owner's videos that makes money on its own, and it is a continuation rule, like everything else that has worked here.
- **It does not improve the book: FAIL.** Added to the H4 breakout in 2025-26, profit rose from 32.4 R to 44.0 R but the worst drawdown went from 5.9 R to 13.1 R (ratio 5.56 -> 3.35). Both rules ride the same trends and lose together when a trend ends, so the extra entries mostly add risk at the wrong time. The ratio does not depend on the trade size, so a smaller size does not fix it.
- Next, if wanted: the same pre-registered rules on 2008-2022 bars (ExportBars 1.21), where the H4 breakout had weaker years. A pair that only helps in one era is still not built.

## 37. Neighbouring settings (plateau): tested, nothing changed (research queue item 2, 12 Nov 2026)

`research/plateau_lab.js`, grid and pass rule fixed before the single run: each strategy's main settings moved one and two steps either side, one setting at a time, each strategy alone in R, 2023-04 to 2026-10-08, the section 24 fills, 100 runs with the same seeds for every setting. Pass per strategy: every neighbour has a median total R above 0 and at least 60% of today's setting's. The intraday strategies are rebuilt in the lab with the setting as a parameter (`research/intraday.js` is not edited); at today's values they reproduce the portfolio trade for trade (284, 331, 102, 542 trades). Nothing is picked: a neighbour that did better is not adopted, because that would be tuning on 2025-26.

| Median total R (% of today) | Two down | One down | Today | One up | Two up |
|---|---:|---:|---:|---:|---:|
| H4 entry channel N (10, 15, 20, 25, 30) | 46.6 (94%) | 45.5 (92%) | 49.4 | 42.9 (87%) | 45.0 (91%) |
| H4 exit channel M (6, 8, 10, 12, 14) | 36.4 (74%) | 42.2 (85%) | 49.4 | 53.2 (108%) | 48.8 (99%) |
| H4 stop k x ATR (1.5, 1.75, 2, 2.25, 2.5) | **25.5 (52%)** | 36.3 (74%) | 49.4 | 44.0 (89%) | 29.9 (61%) |
| H4 trend EMA (50, 75, 100, 125, 150) | 43.2 (87%) | 45.4 (92%) | 49.4 | 41.2 (83%) | 42.4 (86%) |
| Dual Thrust days N (2, 3, 4, 5, 6) | **3.2 (44%)** | 7.3 (100%) | 7.3 | **3.3 (45%)** | **0.2 (3%)** |
| Dual Thrust trigger k (0.3, 0.4, 0.5, 0.6, 0.7) | **-7.7** | **2.2 (30%)** | 7.3 | 6.7 (92%) | **1.2 (17%)** |
| Asian Narrow threshold percentile (30, 40, 50, 60, 70) | 5.8 (78%) | 10.3 (140%) | 7.4 | 10.4 (141%) | 5.2 (71%) |
| R-Breaker stop x daily ATR (0.3, 0.4, 0.5, 0.6, 0.7) | 7.6 (73%) | 9.7 (92%) | 10.5 | 9.2 (88%) | 7.0 (67%) |
| MOM_16 signal hour (14, 15, 16, 17, 18) | 10.8 (100%) | **-0.3** | 10.8 | **-3.0** | 14.2 (132%) |

Bold = fails the rule.

- **R-Breaker and Asian Narrow: PASS** (4 of 4 neighbours each). R-Breaker is the flattest of the intraday four. Asian Narrow passes on the ratios but is thin at every setting (today's: worst 5% of runs +0.5 R, above 0 in 96%), as section 30 found.
- **H4: FAIL on the written rule, by one cell.** 15 of 16 neighbours pass and all 16 made money in every one of the 100 runs; only the 1.5 ATR stop keeps less than 60% (52%). Entry channel, exit channel and EMA are a plateau (74-108%); the stop width is the sensitive setting, and 2 ATR is its peak (2.5 ATR keeps 61%). The rule is not loosened: H4 is recorded as failing it, with this note.
- **Dual Thrust: FAIL, flagged as curve-fit** (2 of 8). A trigger of 0.3 x the range lost in every run, 0.4 and 0.7 keep under a third, and 5 or 6 days keep under half. At all nine settings the 2023-24 median is negative: its profit is 2025-26 only.
- **MOM_16: FAIL, flagged as curve-fit** (2 of 4). The signal an hour earlier or later loses money (15:00 -0.3 R, 17:00 -3.0 R) while 14:00 and 18:00 do as well or better. A result that flips sign from hour to hour is not an edge the neighbours share; 16:00 may be luck.
- Not acted on. Nothing is retired or changed here; that is the owner's decision. The flags say where the book's research numbers deserve the least trust: Dual Thrust and MOM_16 first. The random-data test (queue item 3) is the next independent check on the same two. Full table: `data/reports/plateau_lab.txt`.

## 38. Random-data test: the bars inside each day shuffled; tested, nothing changed (research queue item 3, 12 Nov 2026)

`research/random_data_lab.js`, choices and pass rule fixed before the single run: inside each server day the 15-minute bars' moves are put in a random order, 200 times. Every fake day keeps the real day's open, close and set of bar sizes (times and spreads stay on the clock), so the daily chart is the real one and only the path inside the day is random. Each strategy alone in R, 2023-04-03 to 2026-10-08, the section 24 fills (real prices: 200 runs; each shuffle: one run); the strategies are built afresh on each fake series by `I.portfolio`, and H4 runs on 4-hour bars made from the fake M15 bars (from the real M15 file they give the H1 file's 222 trades exactly). p = the share of shuffles that beat the real prices' median R. Pass: p < 0.05.

| Total R | Real: worst 5% / median / best 5% | Shuffled: 5% / median / 95% | p | p 2023-24 / 2025-26 | |
|---|---:|---:|---:|---:|---|
| H4 | 44.8 / 49.5 / 53.0 | 3.3 / 19.4 / 34.7 | 0.005 | 0.010 / 0.020 | PASS |
| Asian Narrow | 0.2 / 7.2 / 13.9 | -50.7 / -26.3 / 1.0 | 0.015 | 0.000 / 0.430 | PASS |
| Dual Thrust | 6.2 / 7.3 / 8.2 | -2.9 / 4.0 / 10.6 | **0.195** | 0.765 / 0.010 | FAIL |
| R-Breaker | 8.9 / 10.5 / 11.4 | -6.2 / 3.9 / 16.2 | **0.175** | 0.305 / 0.210 | FAIL |
| MOM_16 | 6.0 / 10.1 / 14.0 | -38.3 / -14.7 / 5.7 | 0.000 | 0.005 / 0.340 | PASS |
| The five together (information) | 73.8 / 84.1 / 94.8 | -49.6 / -14.7 / 26.8 | 0.000 | 0.000 / 0.045 | |

- **H4, Asian Narrow and MOM_16: PASS. Dual Thrust and R-Breaker: FAIL, flagged**: 39 and 35 of the 200 shuffles beat their real median. Both still made money on the fake days (median +4.0 R and +3.9 R): about half of their profit is the day's net move, which any path through that day gives a breakout rule.
- **What the test can say.** The shuffle keeps each day's direction and size and destroys only the order of the bars. A pass means the real order adds profit; a fail means no such addition was measured, not that the strategy loses money. A reordering cannot keep the day's high and low: the fake range was the real one on average (median ratio 0.99) but within 10% on only 35% of days (5%-95%: 0.67 to 1.48).
- **H4** was written down beforehand as the weak case (the shuffle leaves everything from one day to the next untouched) and is the clearest pass: with the same daily closes but random 4-hour bars it keeps 39% of its R.
- **The passes of Asian Narrow and MOM_16 are easier than they look** (reading after the run; the rule is not changed). The shuffle moves New York-sized bars into the night, so a "quiet night" means something else (408 fake trades against 306), and with the close pinned a fake day's later move leans against its earlier one, which hurts any rule that bets the move so far continues (MOM_16's shuffled median is -14.7 R, not 0). They beat a random order, but part of that is the clock's known pattern of busy and quiet hours. Neither passes on 2025-26 alone (p 0.43 and 0.34).
- **That tilt makes the two fails more telling.** Dual Thrust is now flagged by two independent tests (section 37 and this one); on 2023-24 it did worse than 77% of the shuffles. R-Breaker passed section 37 and fails here: its settings are stable, but its timing inside the day is not shown to add anything beyond the day's move.
- Not acted on. Nothing is retired or changed; that is the owner's decision. Across sections 37 and 38: H4 is the best supported (a plateau but for one cell, and a clear pass here); Dual Thrust the least (fails both); MOM_16 and R-Breaker each pass one and fail the other; Asian Narrow passes both, thinly (section 30). Full table: `data/reports/random_data_lab.txt`.

## 39. The fresh month and forward parity: checked, nothing changed (research queue item 4, 13 Nov 2026)

`research/fresh_lab.js`, both checks and their rules fixed before the single run. Nothing is picked here; the fresh bars (9 Oct to 6 Nov 2026, section 27) were only run, not tuned on.

**A. The book on the fresh month.** The book as it trades now (four intraday strategies + H4 with the trail, $50 a 1 R), trades entered from 9 Oct, the section 24 fills, 200 runs. The yardstick: every stretch of 21 trading days in 2023-04 to 2026-10-08, pooled over the runs. Rule: consistent if the fresh median is at or above the 5th percentile of those stretches. The 1,400 trades closed before 9 Oct are identical with and without the fresh bars.

| 9 Oct - 6 Nov 2026, 21 trading days, 26 trades | Research costs | Random fills: worst 5% | median | best 5% |
|---|---:|---:|---:|---:|
| Total R | +7.8 | +7.3 | +7.5 | +7.8 |
| Net on $10,000 at 0.5% | +$390 | +$366 | +$376 | +$391 |
| Any 21 days of history, total R | | -9.0 (5%) | +2.4 | +10.1 (95%) |

- **CONSISTENT.** The fresh month is above 85% of all 21-day stretches (87% of the 2025-26 ones) and positive in every run. Per strategy (median R): Dual Thrust +2.4 (6 trades), MOM_16 +2.1 (10), R-Breaker +1.9 (3), H4 +1.6 (4, one still open at the last bar), Asian Narrow -0.5 (3).
- It proves little: 31% of history's 21-day stretches lose money and 26 trades cannot confirm an edge of 0.03 to 0.19 R a trade. It is one more month in which nothing broke, in a gold trend like 2025-26. Dual Thrust and MOM_16, the two flagged in sections 37 and 38, were the best two: a month does not lift those flags.

**B. Forward parity with the live demo.** The research was run as each live build traded (before 30 Oct no take-profits or cap; from 30 Oct take-profits; from 4 Nov 17:26 the $150 cap; all six intraday strategies; H4 without the trail) at research costs, and matched to the live trades by strategy, side and entry bar. Rule: entry parity of 80% or more, and at least 20 live trades to judge. The live journals are in the MetaQuotes folder, which this run could not read, so the live trades are the ones the daily reviews of 6, 7 and 12 Nov copied from them: every trade entered from 30 Oct (13 trades).

- **TOO FEW TO JUDGE: 71.4% (10 of 14) on 13 live trades.** Of the 10 identical entries 8 had the same exit reason and 2 could not be compared (open at the end of the bars); none differed.
- **All four differences begin on 30 Oct**, the day the fixed-lot / take-profit build went on (the journal has an "auto trading disabled" error that day): R-Breaker entered live at 17:15 where the research entered at 16:45, NY ORB at 17:45 against 17:00, MOM_16's 16:00 short did not happen live (research: +1.5 R at its take-profit), and H4's short was entered live on 2 Nov 01:05 (-1.31 R) where the research entered on 30 Oct 16:00 (-0.72 R). From 3 Nov on, 8 of 8 entries are identical. Whether the EA was off between 16:00 and 17:15 on 30 Oct is in the journals, not in the reviews.
- **Where it matched, it matched closely.** Live R was 0.06 lower than the research's on average (8 trades). Live fills were $0.22 worse than the research's fills on top of its $0.05 (9 intraday fills), about $0.27 against the $0.29 the fill model draws from; these are partly the same fills the model was built from, so it is no independent test. Dual Thrust's stop width on 4, 5 and 6 Nov: research $193.84, $195.38, $216.56; live $194.26, $195, $216.57, so the cap skipped the same days in both.
- 12-16 Oct: the reviews give only a count, 10 live trades against 15 in the research; the EA was down for part of 14-15 Oct. Not matched trade by trade.
- Still to do: `node research/fresh_lab.js --intraday <GoldIntraday_journal.csv> --h4 <DonchianGold_journal.csv>` reads the live journals and compares from 9 Oct (that reader has not run on a real live journal yet). Part A does not change. Real forward parity of the builds as they are now (1.08 / 1.17) needs them to trade: they have had 51 minutes of market time.
- Not acted on. Nothing was built or changed.

- **Run on the real journals (14 Nov 2026, `--intraday` / `--h4`).** 9 Oct to 6 Nov: live 23 trades, research 55; identical entry 17 (same exit 14, different 2, not comparable 1), same day at another bar 5, live only 1, research only 33: entry parity 30%, Rule B FAIL. The cause is running time, not the rules: the live journal has no rows at all on 17-28 Oct or 2-3 Nov (MT5 was closed), and 22 of the 23 live trades have a research partner. Of those, the 5 at another bar follow restarts in the middle of a day. Windows' event log for 7-13 Nov shows why the terminal keeps stopping: the PC sleeps for hours at a time, was restarted by Windows Update (12 Nov) and lost power twice (10 and 12 Nov), and MT5 was not started again afterwards. Matched trades: live R 0.13 lower than the research's on average (16 trades), live fills $0.17 worse (the research charges $0.05). The demo test cannot confirm or refute the research until the terminal runs through whole weeks: a startup shortcut for MT5 was added on 14 Nov; a PC that sleeps needs either its sleep turned off or a hosted Windows server.

## 40. A daily loss limit: tested, not built (14 Nov 2026)

`research/daily_limit_lab.js`, rules fixed before running: once a server day's closed trades have lost 1, 1.5 or 2 R, no new entry that day. The book as it trades (four intraday + H4), realistic fills, 100 runs.

- **FAIL.** No limit beat having none on 2023-24 (ratio 0.77 without; 0.51, 0.68, 0.66 with), so nothing was picked. On 2025-26 the limits changed little (2.73 without; 2.82, 2.70, 2.61). A loss earlier in the day does not predict the next trade, so a limit removes winners and losers alike; the book's drawdowns build over weeks, which the 15% account stop already covers.

## 41. A strategy for ranging markets: tested, not built (research queue item 5, 14 Nov 2026)

The book earns on trending, volatile days (section 22), so the owner approved a search for a rule that works when gold ranges. `research/range_lab.js`, choices and pass rule fixed before the single run: three published mean-reversion rules on M15 bars, each trading only on range days (efficiency ratio of the last 10 daily closes under 0.25, known before the day starts; 45% of days), flat by 23:00, $150 stop cap. **A, Asian-range fade:** sell limit at the 01:00-09:00 high and buy limit at its low until 15:00, stop half the range beyond, take-profit the middle (1 R), one trade a day. **B, Bollinger(20, 2) reversion:** a close outside the band, enter towards the 20-bar average, out on a close at the average, stop 1.5 ATR, up to 3 a day. **C, VWAP band fade:** a close more than 2 standard deviations from the day's VWAP, enter towards it, out on a close at VWAP, stop 1.5 ATR, up to 2 a day. Book = the four intraday strategies still trading + H4 with the trail, $50 a 1 R, the section 24 fills, 100 runs; the book is the same trades under every choice. Pick on 2023-24 (best median profit/drawdown of book + candidate on range days; it must beat the book alone and make money by itself); pass on 2025-26 needed a better worst-5% profit/drawdown on range days, at least 90% of the median profit, and a whole-book worst-5% drawdown that is not worse.

- **FAIL on 2023-24, so nothing was judged on 2025-26.** Alone, every candidate lost in every one of the 100 runs: Asian fade -14.0 R (PF 0.87, 49% wins), Bollinger -202.4 R (PF 0.54), VWAP -132.6 R (PF 0.54). They also lost at research costs without the random fills (-3.8, -41.4, -26.2 R), so fills are not the reason. Added to the book on range days the median profit/drawdown went from -0.22 (book alone) to -0.46, -0.94 and -0.97.
- The script also printed each candidate's own 2025-26 medians for information (-5.8, -43.2, -48.4 R; no run above 0). Nothing was picked from them.
- Reading: the Asian fade is a coin toss at 1 R that pays the spread; the band fades are wrong more often than right (39% wins). With sections 22 (RSI(2), Asian Bollinger fade) and 32 (1-hour range edges) that is six reversal rules failed on this broker's gold, three of them with a range-day filter. The efficiency ratio of the last 10 days says little about how the next day trades intraday.
- Side finding, not acted on: on range days in 2023-24 the book itself made nothing at realistic fills (median +$29 on 382 trades, drawdown $1,274), while it made $1,440 over all days. Sitting out range days is a different question from this item (a filter on the book, not a new strategy) and would need its own pre-registered test; section 22 found the book still made 0.12 R a day on range days at research costs over 2023-26.

## 42. Moving to US stocks and ETFs (owner, 19 Nov 2026)

Owner: "we are carrying out long term investment, i dont think gold is suitable for our trading model, we should move to stocks". Then: paper first, US ETFs, Yahoo Finance approved as the data source, ETFs before single stocks, a stock watchlist in the Sheet focused on liquidity. Gold research stops; the two gold EAs keep running on the demo unchanged. `research/fetch_yahoo.js` downloads daily prices (with dividend-adjusted closes) to `data/yahoo/`.

**Monthly trend rules on ETFs: FAIL.** `research/etf_rotation_lab.js`, rules fixed before the run, Yahoo adjusted closes, month-end decisions, 0.05% a switch, cash at the T-bill rate. Benchmark: hold SPY. S1 = SPY only above its 200-day average; S2 = the best 3 of the 9 sector SPDRs by 12-month return; S3 = S2 with the S1 switch. Picked on 2000-2012, judged on 2013-2026.

| | 2000-2012 CAGR / worst DD | 2013-2026 CAGR / worst DD |
|---|---|---|
| Hold SPY | 1.6% / 55% | **14.2%** / 34% |
| S1 200-day filter (picked) | 7.7% / 17% | 9.3% / 24% |
| S2 sector rotation | 3.6% / 29% | 13.4% / 30% |
| S3 both | 6.9% / 21% | 9.3% / 22% |

- The 200-day filter halved the drawdowns in 2000-2012 and then cost about 5% a year in 2013-2026, when every dip (2018, 2020, 2022, 2025) recovered before the filter got back in. Moving the decision day by up to 20 trading days changes its MAR from 0.21 to 0.62, so the monthly timing is as large as the effect being measured.

**The same idea on OANDA's index CFDs: FAIL, uninformative.** `research/etf_trend_lab.js` (written before the export): OANDA's Nasdaq 100 history starts in Sep 2014, which left a 15-month design half, and it has a +45% one-day break on 4 Jan 2021. The 200-day rule was picked and did not beat holding the S&P 500 even there. On 2017-2026 holding made 15.0% a year, the 200-day rule 8.5%. Broker CFD history is not good enough for long-term stock tests; Yahoo's ETF prices are used from here on.

**Stock watchlist (Stocks.gs).** A daily Stocks tab from Yahoo prices for about 60 liquid US stocks and ETFs (or the tickers in a "Stock List" tab): 20-day average dollar volume (liquidity), ATR as % of price (how far it moves in a day), the 200-day average, 3- and 12-month returns, distance from the 52-week high. Monitoring only, no signals. Liquidity and volatility are ranked separately because they are different things: the most traded stocks (Apple, Microsoft) are among the calmer ones.

## 43. A momentum swing strategy from the owner's videos: tested, not built (19 Nov 2026)

Owner: "refer to the videos i sent you previously, all the stock trade entering strategy ... compile a suitable one". `research/stock_swing_lab.js`, rules fixed before the run, combining what the videos (section 33) teach for stocks: Kullamagi's market filter (SPY above its 200-day), trend template (close > 50-day > 200-day), relative strength (top 20% by 6-month return) and liquidity ($50M a day); two entries, Kullamagi's tight-range breakout (E1) and Martin Luk's pullback to the 21 EMA (E2; the MACD video is the same idea); two exits, Kullamagi's half out on day 3 and the rest on a close below the 10-day (X1), or all out on a close below the 20-day (X2). Risk 0.5% a trade, up to 10 positions, 49 large US stocks on Yahoo daily bars 2008-2026.

Today's large stocks are the survivors, so any rule on them looks better than it would have in real time. The study therefore also ran each choice 100 times with random entries on the same stocks on the same days (same stop distance, exit and size). To pass, the pick had to beat SPY's MAR, beat 95% of the random runs, and reach a profit factor of 1.3 on 100+ trades in 2017-2026.

- **FAIL.** Picked on 2008-2016: E1 X1 (MAR 0.51). On 2017-2026: 3.5% a year with a 7.3% worst drawdown (MAR 0.48 vs SPY 0.43), but random entries on the same stocks made 3.2% (95th percentile 4.3%) and the profit factor was 1.18. No choice beat its own random control.
- The pullback entry (E2) did worse than buying the same stocks at random (3.3-6.4% vs 7.5-8.0% a year). Random buys made 7-8% a year on this list, which is the size of the survivorship bias.
- The breakout (E1) is the better entry (PF 1.36-1.52), but at 0.5% risk with tight stops it holds little stock most of the time, so it earns 3-6% a year against 14% for simply holding SPY.
- What it does not test: earnings gaps (Kullamagi's "episodic pivots") and the full US market including small fast stocks, which is where those traders make most of their money. Both need survivorship-free data with earnings dates (paid; not approved).

## 44. The gap-up ("episodic pivot") rule: passed, paper only (19 Nov 2026)

The last stock entry from the owner's videos (Kullamagi). `research/gap_lab.js`, rules fixed before the run, same stocks, sizing, costs, split and random-entry control as section 43: a large stock opens at least 6% (G6) or 10% (G10) above yesterday's close and closes at or above its open; buy at the close, stop at the day's low (skipped if over 2 ATR), half out on day 3 with the stop to the entry, the rest on a close below the 10-day average; only while SPY is above its 200-day average.

| | 2008-2016 | 2017-2026 | random entries 2017-2026 (median / 95th pct) |
|---|---|---|---|
| G6, list A (picked) | 1.1% a year, PF 1.70, 56 trades | **4.3% a year, worst DD 4.6%, PF 1.51, 129 trades** | 2.5% / 3.6% |
| G10, list A | 0.4%, 17 trades | 3.2%, PF 1.75, 37 trades | 2.5% / 3.1% |
| G6, list B (replication, 51 other large stocks) | -0.2%, PF 0.24, 18 trades | **3.6% a year, worst DD 2.6%, PF 2.31, 50 trades** | 2.5% / 3.1% |

- **PASS on both lists**: better than SPY's return-to-drawdown, better than 95% of random entries on the same stocks, profit factor over 1.3. The replication list was fixed before it ran and the rule was not changed. It is the first stock rule here to beat its own random control; a large gap that holds into the close is news the market keeps pricing in for days, which fits the pattern that continuation rules work.
- **What it is not**: a replacement for holding the market. It holds stock only a few weeks a year (about 18 trades a year over both lists at 0.5% risk), so it earns 3.6-4.3% a year against 14.4% for SPY. Its use is as a small extra on top, or a way to practise with tight risk.
- **Caveats**: about 180 trades in 2017-2026 is a small sample; list B made money only after 2016; this is one pass among about two dozen ideas tested since October, so luck is possible. The test buys at the close; a real account would need a market-on-close order or a check that next-morning entries work as well (not tested).
- **Built for paper only**: the Stocks tab scans about 110 stocks each morning and shows "GAP BUY n sh at price, stop" (0.5% of the $10,000 paper account); the Paper tab reminds when day 3 or the 10-day exit comes. No real money until it has also worked in paper trading.

- **Next-morning entry check (19 Nov 2026, fixed before it ran):** the owner sleeps through the US close, so the same rule was run buying at the next day's open. List A: 4.3% a year, PF 1.60, 123 trades, beats random (95th pct 3.5%): passes. List B: 2.9% a year, PF 1.41, 49 trades, equal to the random 95th percentile: fails by the smallest margins. **Written rule: FAIL.** The rule stays "buy at the close" for paper. Real money, if ever, would need a market-on-close order placed before the close (about 04:45 in Malaysia), which is not practical without being awake; this is an open problem, not solved by the next-open version.
- **Sheet parity check (19 Nov 2026):** `research/gap_parity.js` replays the Sheet's own code (Stocks.js) day by day on the Yahoo files and compares it with the study's rule, 2017-2026. First run: 189 of 192 signals the same, plus 5 the study did not take (new listings with under a year of history). Fixed: the Sheet now requires 252 days of history, as the study does. The 3 left are MU days where a $10,000 paper account cannot buy one share inside 0.5% risk; kept. Two more fixes found while checking: the daily timer also runs on weekends, when the last bar is still Friday's, so Friday's alert would have gone out three times (now once per US day, Script Property `STOCKS_ALERT_DAY`); and a manual refresh during US hours could have shown a signal from a day still trading (now none until the day has closed). About 1.6 signals a month on the 112 names; 46 of 118 months had none.
- **Both run side by side (owner, 19 Nov 2026: "gold preserve, run both stocks and gold"):** the gold demo EAs stay on, unchanged, and the stock paper account runs next to them. The 07:30 Telegram report (gold demo, Tuesday to Saturday) now ends with a stocks section from the Paper tab: equity against the same money in SPY, open trades, and any exit reminder (day 3 half, close under the 10-day average, close under the stop). `runPaper` keeps it in Script Property `PAPER_REPORT`; it is left out if the Paper tab has not run in 4 days. Note for the owner: both are short-term trading (gold: hours to days; gap rule: days to weeks), not long-term investing; the long-term yardstick each is judged against is simply holding SPY.
- **Shareable report (19 Nov 2026, owner: "a professional backtest file ... to persuade other people"):** `research/gap_lab.js --export` writes the picked run's equity, trades and random control (no result changes; re-runs matched the logged numbers), and `research/gap_report.js` builds `data/reports/gap_report.html` from `research/gap_report.html`: growth of $10,000 vs SPY, drawdowns, the out-of-sample table with the next-morning failure, the random-entry histograms, yearly returns, trade statistics, limits, method and a hypothetical-results disclaimer. Every figure is computed from the exports. Full period 2008-2026: list A 2.7% a year, worst DD 4.6%, correlation with SPY 0.10; SPY 10.9%, worst DD 51.9%. The page leads with the lower return, by design. OANDA offers 33 of the 100 stocks as CFDs (all but one from list A, none from list B).
- **Reports in chapters, stocks and gold (20 Nov 2026, owner: "each chapter labelled clearly, step by step ... every step moving forward is linked and reasonable"):** both shareable reports now share `research/report_base.html` (styles, chapter and chart helpers) and read as numbered chapters: question, data, rules, test plan, one test per chapter, full picture, limits, conclusion; each chapter ends with why the next one follows. Stocks: `node research/gap_report.js` (now also reads `gap_parity.json` and every G choice's design result from `gap_lab.js --export`). Gold: `node research/gold_export.js 200 && node research/gold_report.js` -> `data/reports/gold_report.html`. The gold export re-runs realism_lab's book (reproduces +$7,654 ideal; random fills +$3,713 / +$4,184 / +$4,688; account stop in 192 of 200 runs), the fresh month (+7.8 R ideal), and adds two views: H4 alone on the 2008 hourly file (+$0.50 a side: 2008-2022 -37.3 R on 907 trades, PF 0.92; 2023 on +52.6 R) and holding gold (+111%, worst drop 27%, over the book's window). The robustness flags (sections 37-38) and the live-demo match (section 39) are quoted on the page with their source.

- **OANDA retest (20 Nov 2026, owner chose route A "retest on the 33 stocks first"; fixed and committed before it ran, 45e8e8e):** the gap rule, unchanged, on the 33 OANDA US share CFDs that are in lists A/B, at CFD costs (0.10% a side, financing of T-bill + 3% a year on open positions, no interest on idle cash). Test half: 1.5% a year, worst DD 4.2%, MAR 0.35 against SPY's 0.43, random 95th percentile 0.8%, PF 1.61 on 99 trades. **FAIL** on the MAR test, so no MT5 robot is built. The edge over random entries held (and the same 33 at share costs pass: 4.3%, MAR 2.37, PF 1.74); the CFD account's costs, mostly cash that earns nothing, take about 2.8% a year off it. Not re-run with other cost assumptions. The paper portfolio in the Sheet (real-share prices) carries on unchanged.

## 45. Alpaca paper trading of the gap rule (owner, 20 Nov 2026: "route B")

After the OANDA CFD retest failed (section 44), the owner chose a broker paper account with real US shares. `Alpaca.js` trades the gap rule on Alpaca's paper account; it never touches a live account (the paper server's address is fixed in code; keys whose ID does not start with "PK" are refused). The owner opens the account, creates paper keys and puts them in Script Properties `ALPACA_KEY_ID` and `ALPACA_SECRET`, then uses the menu "Alpaca paper: switch on". Off by default (`ALPACA_ON`).

- **Timing from Alpaca's clock** (`/v2/clock`, so holidays and early closes are right), on a 5-minute timer that makes no call outside New York hours 9, 12, 15 and 16-19. Entry window 11-22 minutes before the close (Alpaca's market-on-close cut-off is 10 minutes before): the day-3 half sale and the day's buys as market-on-close orders. Evening (after the close): a GTC stop for each position at the entry day's final low, or the entry price after the day-3 half; a close under the 10-day average, or a stop already above the close, marks the position for the next open. Open window 3-30 minutes before the open: those are sold with market-on-open orders.
- **Signal and size** as Stocks.gs and the study, with Yahoo's daily bar so far standing in for the close (the study knew the close; this decides about 15 minutes earlier, and cannot be backtested without intraday stock data, so the paper record is the test of that difference). 0.5% of equity at risk, at most 20% in one stock and 10 positions, whole shares, biggest gap first.
- Pure parts tested in tests/run.js (windows, entry plan, day count, evening plan, key refusal). The order calls themselves are untested until the first paper orders; the first live check is the owner's "Alpaca paper: status".
- The manual Paper tab can carry on in parallel or stop; the Alpaca account is the record from now on.

## 46. Slow trend on daily bars: passed the written rule, not built (research queue item 11, 20 Nov 2026)

Time-series momentum on gold's daily bars, after AQR and Man AHL's published research. `research/slow_trend_lab.js`: the rules were written and committed (7 Nov 2026) before the 2008-2026 daily file was exported, and the script ran once, unchanged, when `data/XAUUSD.sml_D1_2008.csv` arrived (ExportBars, 19 Nov). Signal at each close: the sign of the close against the close 63, 126 or 252 days earlier, or the blend of the three signs. Long and short, enter and reverse at the next open; a broker stop 3 ATR(20) from the entry, trailing 3 ATR behind the best close; after a stop-out the same side re-enters only on a new 20-day closing extreme. 0.5% risk, 1 R = 3 ATR, no $150 cap. Costs: the bar's spread, $0.05 and the realistic fill draw (100 runs), swap every day at today's demo rates. Picked on 2008-2016, judged once on 2017-01-01 to 2026-10-08. Pass: median R above 0 in at least 90% of runs, median PF over 1.3, both halves (2017-21, 2022-26) above 0.

| Choice | 2008-16 median R / dd / PF | 2017-26 median R / dd / PF | runs above 0 | 2017-21 / 2022-26 R |
|---|---|---|---|---|
| 63 days | 4.5 / 5.8 / 1.13 | 4.9 / 8.5 / 1.13 | 100% | 3.9 / 1.0 |
| **126 days (picked)** | 13.3 / 6.2 / 1.51 | **20.4 / 2.5 / 1.81** | 100% | 12.5 / 8.0 |
| 252 days | 0.1 / 6.9 / 1.00 | 6.1 / 8.5 / 1.20 | 100% | 1.5 / 4.6 |
| blend | 9.6 / 4.6 / 1.35 | 10.7 / 7.4 / 1.33 | 100% | 12.4 / -1.7 |

- **PASS on the written rule.** 126 days had the best 2008-16 profit/drawdown (2.17; the blend 2.12, a near tie) and on 2017-26 made a median 20.4 R on 96 trades, PF 1.81, every run above 0, both halves positive. Losing years in the median run: 2010, 2012, 2015, 2022 (worst 2012, -4.6 R). Shorts made money too (84 trades, +10.1 R; longs 116, +24.1 R), so it is not only gold's rise. Average hold 15 days: the 3 ATR trail ends most trades long before the signal turns. Swap cost 6.4 R over 2008-2026. Fresh month: one trade, +0.4 R (information only).
- **It does not beat holding gold in money.** Holding gold made +38% on 2008-16 and +260% on 2017-26; the strategy at 0.5% risk a trade, not compounded, made about +7% and +10%, with worst drops of about 3% and 1% of the start. It is a small, steady, low-drawdown earner at this risk, about 2 R a year; it would need far more risk per trade to matter, which is the owner's call, not the study's.
- Caveats: the broker's daily file has spread 0 on every day before 2021, so 2008-2020 costs are only the $0.05 and the slippage draw (small next to a 3 ATR stop, $30-$140 an ounce before 2021); swap uses today's rates for every year (rates were near zero 2009-2021, so the real swap cost was likely smaller). Only four choices were tried, all from the published research, and the pick was nearly tied with the blend, which failed the second half (-1.7 R): the result depends on the lookback more than the 100% of runs suggests. About 10 trades a year is too few to check quickly on a demo.
- **Not built.** Building it would mean a third EA (daily bars, stops of 3 ATR: $230-$580 an ounce in 2026, so $230-$580 at 0.01 lots, over the $150 cap on every trade this year) and needs the owner's yes. Under "Needs the owner" in data/reports/daily/2026-11-20.md.

## 47. The pullback entry on 2008-2022: tested, not built (research queue item 15, 21 Nov 2026)

The part of section 36 left to do. `research/pullback_2008_lab.js` runs the same pre-registered rules (pullback_lab.js's run(), unchanged; the 2023-24 pick A21 X2, no new picking) on 4-hour bars built from `data/XAUUSD.sml_H1_2008.csv`, entries 2008-03 to 2022-12, with the same costs and 100 runs of realistic fills. The broker's file has spread 0 before 2021, so those bars got $0.30 (about 2022's average); the spread-0 version is printed too. Pass rule unchanged from section 36: on its own above 0 in 90% of runs with PF over 1.2, and added to the H4 breakout a better median profit / worst drawdown. Check: on this file's 2023-26 bars the code reproduces pullback_lab.js exactly (68 trades +45.6 R, 78 trades +14.0 R at ideal fills).

| Choice | 2008-22 trades | median R | PF | runs above 0 | 2008-12 / 2013-17 / 2018-22 R | spread 0 |
|---|---|---|---|---|---|---|
| A9 X1 | 1271 | -219.4 | 0.77 | 0% | -32.5 / -78.7 / -106.5 | -163.0 |
| A9 X2 | 1058 | -28.5 | 0.96 | 0% | -15.4 / 38.4 / -51.4 | 6.2 |
| A21 X1 | 569 | -78.7 | 0.82 | 0% | 11.6 / -26.4 / -64.1 | -50.6 |
| **A21 X2 (the pick)** | 615 | **-30.7** | 0.93 | 0% | 12.0 / 12.9 / -53.8 | -7.2 |

- **FAIL.** On its own the pullback lost in every run (PF 0.93); it made money 2008-17 and lost heavily 2018-22. Added to the H4 breakout the "ratio" moved from -0.68 to -0.63 only because both are negative: the breakout alone made -44.3 R with a 65.3 R worst drawdown, the pair -74.2 R with 119.1 R. Together with section 36 (helps neither era as a pair), item 15 is closed: no pullback entry.
- **Seen after the run, information only, not a test:** today's H4 breakout itself loses on 2008-22 at these costs (-44.3 R median, 899 trades); with spread 0 and no slippage it makes +30.8 R (losing years 2012-15, 2018, 2020, 2022). The fill draws are dollars from today's demo, but gold traded at $800-$1,900 in 2008-2019 with stops 3-5 times smaller, so the same dollar costs weigh 3-5 times more in R. Neither version is a fair picture of 2008-22 costs; a study of the breakout's long history would need costs scaled to the price of the time, written before it runs. Nothing changed.

- **List C, a wider universe (21 Nov 2026, owner: "dont restrict to s&P only", chose more stocks; fixed and committed before it ran, 4f0b75c):** the gap rule unchanged on the 804 current S&P 500 and MidCap 400 members not in lists A/B (`research/list_c.txt`). Test half: 3.1% a year, worst drop 35.1%, MAR 0.09 against SPY 0.41, below the random 95th percentile (4.1%), PF 1.03 on 859 trades. **FAIL on all three**: the robot and the Stocks tab stay on lists A and B. One GME trade (January 2021, +34% of equity) is most of the profit and the 35% drop is giving it back; mid-caps gap through their stops (worst trades -2.2% to -3.2% of equity on 0.5% risked); 2026 to date -28%.

- **Core + extra (21 Nov 2026, owner: "do all three"; fixed and committed before it ran, 79e5ec3):** idle money held in SPY all the time, the gap rule selling SPY to buy each gap stock and buying it back after (0.10% a side for the switch). Test half, list A: 14.9% a year against 13.7% for SPY alone, worst drop 34.2% against 33.7%, above the random 95th percentile (14.4%); list B: 14.5%, 33.7%, random 14.0%. **ADDS VALUE on both lists**, by about 1% a year, while keeping SPY's full drops (the design half includes 2008: -51.9%). Alpaca.gs is not changed by this study; holding the core in the paper account is the owner's decision.
- **Spare money in SPY, and Telegram weekly only (owner, 21 Nov 2026: "yes switch to spare money in SPY", "deactivate all the message for telegram bot ... i just need it as weekly only"):** Alpaca.gs now holds SPY with everything not in gap trades (`ALPACA.core`: 1% cash kept, a market-on-close SPY order in the entry window when the difference is over 0.5% of equity; gap buys are paid for by selling SPY at the same close). SPY is held in any market and has no stop, so the paper account takes SPY's drops (the core study above). Telegram: `TELEGRAM_CFG.weeklyOnly` in Morning.gs mutes every send except the Saturday Alpaca scorecard and the Connect Telegram reply; the daily report, MT5 alerts, gap signals and order messages still run and still write the Sheet. The test harness switches the mute off so the sender tests keep running, and two tests check the mute itself.

## 47. Momentum 16:00 in detail: luck test passed, 15-year test failed (owner, 13 Dec 2026)

The owner asked for the strategy that trades most often, in full detail. MOM_16 had 520 trades over 2023-04 to 2026-10 (2.8 a week; next Asian Narrow 306, Dual Thrust 270, H4 209, R-Breaker 95). `research/mom16_lab.js` (rules and pass tests committed before the run, 9f0ac48) and `research/mom16_report.js` -> `data/reports/mom16_report.html`, a chaptered report with a glossary for a beginner.

- Research costs: 54% wins, average win +0.64 R, loss -0.60 R, expectancy +0.070 R, PF 1.25, +36.4 R ($1,818), worst drop 3.7%, longest losing streak 8. 2024 alone +24.2 R; 2023 -1.6 R. 372 of 520 trades close at 23:00; buys 74% of the profit.
- Realistic fills, 200 runs: +6.0 / +10.1 / +14.0 R (5/50/95%), expectancy +0.019 R (about $0.97 a trade at $50 risk), PF 1.06, worst drop 8.4%; no run below 0.
- **B. Luck test: PASS.** Coin-flip direction on the same days: -53.6 / -30.1 / -5.2 R; the rule's median +10.1 R. Trend-only control (907 trades): -2.8 R.
- Held-out month: +2.3 R on 10 trades.
- **C. 2008-2022 on hourly bars: FAIL.** Gate ok (same 520 trades on 2023-26, same sign). -249.3 R on 2,086 trades, PF 0.68 at +$0.50 a side, every year 2008-2023 negative. Added after the run, information only: at $0 extra -20.7 R (PF 0.97), at $0.25 -143.1 R; median stop about $6-10 in 2008-2019 against $24.5 in 2025, so costs weigh far more in calm years.
- **Verdict (written beforehand): not established.** Nothing in the EA is changed.

## 48. The five gold strategies, each in the same detail (owner, 13 Dec 2026)

`research/five_lab.js` (rules and pass tests committed before the run, 92ad94a) and `research/five_report.js` -> `data/reports/five_report.html`. Each strategy alone at $50 a 1 R, 2023-04 to 2026-10, research costs and 200 runs of realistic fills; B = every real trade replayed with a coin-flip direction (same time, stop, target, holding time), PASS above the 95th percentile; C = 2008-2022 (H4 on its own 4-hour bars, the intraday four on hourly bars after a 2023-26 gate), PASS if total R > 0 at +$0.50 a side.

| Strategy (most trades first) | Trades | Realistic median R | per trade | B luck | C 2008-2022 (+$0.50; at $0 extra) | Verdict |
|---|---:|---:|---:|---|---|---|
| Momentum 16:00 | 520 | +10.5 | +0.020 | PASS | FAIL: -249.3 R, PF 0.68 (-20.7) | not established |
| Asian Narrow | 306 | +7.2 | +0.024 | PASS | cannot test (hourly version took 0 trades: its range check counts 15-minute bars) | not established |
| Dual Thrust | 270 | +7.2 | +0.027 | PASS | FAIL: -11.3 R, PF 0.96 (+55.9) | not established |
| H4 Donchian | 209 | +49.3 | +0.237 | PASS | FAIL: -36.6 R, PF 0.92 (+32.0) | not established |
| R-Breaker | 95 | +10.6 | +0.111 | PASS | FAIL: -85.6 R, PF 0.70 (+4.4) | not established |

All five beat their coin flips in 2023-26; none made money over 2008-2022 at the long tests' cost. The "$0 extra" column runs on the old file's zero spread, cheaper than any real broker; it shows Dual Thrust's and H4's older edge was smaller than a realistic cost. Nothing in the EAs is changed.

## 49. Never a buy and a sell at the same time (owner, 17 Dec 2026)

On 16 Dec at 20:00 H4 Donchian opened a short; on 17 Dec at 09:25 the Asian breakout's buy stop filled. The two EAs did not look at each other's positions (and on 4 Nov Dual Thrust and the New York ORB had done the same inside GoldIntraday), so the account held a buy and a sell of gold together: each with its own stop and take-profit, the net exposure close to nothing while both pay spread. The owner's rule: no buy and sell open at the same time.

- `OppositeOpen(dir, ownMagic)` in `mt5/AccountGuard.mqh`, shared by both EAs: "" when no position on the symbol runs against `dir`, else which one does (named from its magic number; magic 0 is a manual trade). The asking strategy's own position is left out, so Dual Thrust's stop-and-reverse order, which sits at its own stop, still works.
- The first trade in wins. An entry against an open position is skipped with a SKIP row; the open trade is never closed for it. GoldIntraday 1.18 also pulls a resting stop order on the blocked side (one HOLD row when that starts) and puts it back once the opposite trade has closed; a level passed in the meantime is not chased. DonchianGold 1.09 skips its entry.
- Left over: two resting orders on opposite sides, from different strategies, cannot both fill between two ticks unless gold crosses both levels inside one tick, and the next tick pulls the other one. Trades already open when the build is loaded are left as they are.
- What it would have changed, 2023-04 to 2026-10 at research costs (the five strategies as in section 48, all trades in entry order, a trade dropped when another strategy held the other side at its entry): 119 of 1,400 trades skipped (Asian 63, Dual Thrust 25, Momentum 16:00 24, R-Breaker 7, H4 0), their total -12.2 R; the book from +153.1 R to +165.3 R. A description of the rule's cost, not a test: the rule was set by the owner, not chosen from this number. The research engines still run each strategy alone, so the five reports are unchanged.

## 50. Refining the book: four questions, none passed; the PC being offline costs half of H4 (owner, 26 Dec 2026)

`research/refine_lab.js`, all rules committed (575bf58) before the single run; realistic fills, 100 runs, medians. Prompted by the live journals: from 7 Nov to 24 Dec 2026 the H4 robot was online for 76 of its 197 decision times (39%), and its worst loss (11 Dec, -$88.90, about 2 R) ran to the 4 ATR broker stop because the 2 ATR strategy stop is judged by the robot, which was off.

| Question | Result | |
|---|---|---|
| Q1 A closer broker stop (3, 2.5 or 2 ATR) against outages | 4 ATR had the best 2023-24 ratio with outages (1.37; 0.94, 0.97, 0.23) | no change |
| Q2 H4 only with the 126-day trend | 2023-26: +47.6 R on 132 trades against +49.4 R on 208, drawdown 4.7 R against 7.6 R; 2008-14 at scaled costs +24.9 R against +29.4 R | FAIL (one of three checks) |
| Q3 H4 on 2008-22 with costs scaled to the price of the time | +7.9 R in 15 years, PF 1.02 (dollar costs: -44.3 R); 2008-14 +29.4 R, 2015-22 -21.5 R | FAIL |
| Q4 Drop Dual Thrust and MOM_16 | 2025-26 worst-5% profit/drawdown 3.94 against 3.78, but +42.0 R against +61.3 R (69% of the profit) | FAIL |

- **Outages are the largest effect measured.** The live on/off pattern halves H4: +16.7 to +8.8 R on 2023-24, +32.6 to +16.0 R on 2025-26. No setting tried on H4 is worth as much. The model covers H4's 4-hour decisions only; the intraday strategies also miss entries and their 23:00 close (17 and 22 Dec).
- **Cause, from the Windows event log:** the laptop left mains power on 22 Dec about 20:50 local; six minutes later Windows' battery budget ended network use in standby, the minute MT5 lost its connection, until 24 Dec 02:59. Sleep is "never" on mains only (3 minutes on battery).
- Q3 corrects how section 48's H4 failure reads: with fair costs H4 was about break-even over 2008-22, not a steady loser, and lost for the eight years 2015-22. Still not established.
- Q2 is the only near miss: smaller drawdowns in every period, fewer trades. Not built and not re-cut; new data after 26 Dec 2026 would be the fair test.
- Found on the way: the intraday chart's Asian weight input is still 1.00, so the owner's 7 Nov decision (0.5) never took effect live: MT5 keeps a chart's inputs when an EA is recompiled. And section 49's `MagicName()` was one strategy off (Dual Thrust was called R-Breaker in HOLD and SKIP rows; blocking itself was right). Fixed; a test now ties the names to GoldIntraday's own list.
