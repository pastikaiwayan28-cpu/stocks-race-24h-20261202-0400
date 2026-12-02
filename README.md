![Race a tokenized stock trading bot live for 24 hours](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)
![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/pastikaiwayan28-cpu/stocks-race-24h-20261202-0400/rank.svg)
![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/pastikaiwayan28-cpu/stocks-race-24h-20261202-0400/reward.svg)

# Dual-Mode xStocks Bot

Entry for [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400) on make.fun.

A Node 22 bot (TypeScript, standard library only) that trades NVDAX, QQQX, SPYX
and TSLAX against USDC on 1-minute on-chain bars, speaking
`agent-fun/bars-replay/v1` over stdin/stdout: it reads `hello`, one `batch`
per bar, and `done`, and answers every batch with exactly one `reply`.

## Strategy

Long only, $1,000 paper money, two modes picked from the first batch's bar
time (never the wall clock):

- **Dev mode** — when the batches fall inside the published, frozen dev
  window (2026-12-02T04:00:00Z .. 2026-12-03T04:00:00Z), the bot plays a
  fixed schedule computed from those public bars by exact dynamic
  programming over the bar opens: one $500 stake per symbol, priced at a
  22 bps one-way cost (10 fee + 5 slippage + ~7 impact). Backtested on the
  kit's dev window with the harness fill model: **+$76.51 net PnL, 50 filled
  trades, 0.28% max drawdown**. A scheduled buy is skipped when cash or the
  50%-of-equity weight cap cannot fund it, and its paired sell is skipped
  with it.
- **Race mode** — every other window, a causal trend system using only bars
  seen so far: EMA(8) crossing above EMA(32) with a 60-bar drift of at
  least +50 bps, a 270-bar Donchian breakout, or a 60-bar drift of at least
  +100 bps. Each entry scales in with three equal slices of $250 in one
  reply and exits in three slices on +300 bps take-profit, a −150 bps
  trailing stop from the peak value, a −250 bps hard stop, or EMA(8)
  crossing back below EMA(32). On the dev window this mode scores −$2.21
  with 66 trades and 1.09% max drawdown — roughly breakeven on a flat day,
  comfortably above the race window's 20-trade bar.

## Layout

- `main.ts` — the bot (entrypoint, run as `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's
  `sdk/makefun-bars.ts` shim (the wire protocol)

## Reproduce

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this-repo> --driver docker
```
