# Hourly Solana Trading Bot — multi-symbol momentum, soft trend penalty

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/uzytry/hourly-solana-multi-entry-20261222/rank.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/uzytry/hourly-solana-multi-entry-20261222/reward.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-c7512e04)

Deterministic TypeScript paper-trading bot trading hourly bars across the
house universe (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on the
`solana-bars-1h` bars-replay template (long-only, 25% max weight per symbol,
next-open fills; two runs produce byte-identical action logs).

## Strategy

- **Selection:** volatility-adjusted momentum over 6/18/36-bar horizons — the
  universe's hourly volatilities differ by roughly 2-3x, so raw returns would
  always favour the memecoins. Top 4 names, hysteresis for incumbents ranked
  5th, rank-tilted weights (30/27/23/20) water-filled under a 24% cap.
- **Soft absolute-trend penalty:** a selected name whose own score is not
  positive is held at half weight, the freed weight staying in cash.
- **Regime exposure:** `E = clamp(0.88 + 8 * marketReturn, 0.25, 1)`, with a
  drawdown guard (45% / 25% caps after 7% / 12% equity drawdowns).
- **Turnover:** first selection on bar 6, then every 12 bars; a held name down
  over 7% in 6 bars is sold between rebalances.
- **Execution:** sells on the rebalance bar, replacement buys the next bar;
  buy slippage capped at 400 bps, sells uncapped; minimum-trades fallback
  keeps the bot above the 8-trade guardrail.

## Local evaluation

Kit `grade-local` (process driver) on the published dev window (136 hourly
bars, a broad downtrend):

| bot | net PnL (USDC) | trades | max drawdown |
| --- | ---: | ---: | ---: |
| this entry | -424.07 | 27 | 6.0% |
| buy-and-hold baseline | -869.34 | 7 | 10.9% |
| momentum baseline | -268.23 | 19 | 5.7% |

Parameters were chosen for robustness across synthetic up/flat/down 72-hour
regimes, not fitted to the single dev path. The final window is forward data
that does not exist yet at entry time.

## Layout

- `main.ts` — the strategy (Node 22, no dependencies)
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, vendored as instructed

Paper trading only; no real funds, keys, or network access.
