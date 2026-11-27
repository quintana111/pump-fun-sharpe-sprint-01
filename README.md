# pump-fun-sharpe-sprint-01 — Live Momentum Sniper

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=pump-fun-sharpe-sprint-01)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/quintana111/pump-fun-sharpe-sprint-01/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=pump-fun-sharpe-sprint-01)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/quintana111/pump-fun-sharpe-sprint-01/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=pump-fun-sharpe-sprint-01)

**Bounty:** [u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) — "Pump.fun Sharpe Sprint". $2 pot, top 3 paid (1st $1.00 / 2nd $0.60 / 3rd $0.40). Entry fee $0.

**Competition:** u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532 · **Account:** @quintana33

## What the bot does

A paper-trading bot for the pump.fun bonding-curve replay (`pumpfun-replay/v2`).
It trades 10 SOL of paper money on a 6-hour forward replay, ranked by hourly
Sharpe ratio — steady, controlled gains beat one lucky moonshot.

The strategy, found by backtesting the 24h dev dataset (1,222 curves):

- **Fixed-age entries lose.** Buying a coin at +6min and holding loses at every
  stop width: 81% of entries dip −12% before any peak.
- **Live momentum works.** A coin up ≥ 5% over the trailing 300 slots (~2 min)
  with positive net buy inflow keeps running for the next ~5 minutes, then
  mean-reverts. So the bot enters live, on that trailing-momentum signal at any
  age, holds at most 300 slots, and cuts at −15%.
- **One entry per coin**, 0.10 SOL per position, max 5 open. A tiny probe
  mechanism keeps the run above the 20-distinct-mint guardrail.

Dev backtest (kit `grade-local`, 24h dataset): Sharpe +0.105, net PnL +0.279 SOL
(+2.8%), 162 round trips over 162 distinct mints, max drawdown 3.4%.

## Build

`main.ts` is the entrypoint (wires the harness to the strategy); `strategy.ts`
holds all strategy logic; `vendor/makefun-bot.ts` is the competition kit's SDK
shim, copied verbatim. Fully deterministic — no clock, no randomness; two runs
produce byte-identical action logs.

```
node main.ts   # run by the harness as: node /bot/main.ts
```

## Sources

Competition kit (`pumpfun-replay/v2`): rules, dataset and SDK from
[make.fun](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532).
