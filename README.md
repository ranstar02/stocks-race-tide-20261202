# stocks-race-tide-20261202

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/ranstar02/stocks-race-tide-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/ranstar02/stocks-race-tide-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Tide Runner: a two-sleeve bot trading tokenized stocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars — core rides 60-minute breakouts, scalp buys deep dips. Written from scratch in TypeScript (Node 22, standard library only plus the kit's vendored bars shim). It trades the four xStocks against USDC with $1,000 of paper money, long only, one reply per 1-minute bar.

## Idea

The dev window showed why the kit's trend baselines lose money here: 1-minute stock prices are mostly flat noise with a few strong bursts around the US pre-market and open, and every round trip costs ~42 bps. So this bot does two things, and nothing else:

- **Core (25% of equity per asset): rides the day's burst.** It buys when a symbol's close makes a new 60-minute high, but only between 08:00 and 16:00 UTC, when the burst actually happens. It holds with a 125 bps trailing stop from the peak close and is forced flat at 21:00 UTC, the regular-session close, because the pools drift with no market behind them overnight. After a stop-out it waits 120 bars before re-entering the same symbol.
- **Scalp ($150): buys deep dips.** It buys when a symbol's close sits at least 70 bps under its 60-bar simple moving average, between 04:00 and 22:00 UTC, and sells when the close recovers to the average, or at +40 bps / −150 bps against its cost, or after 120 bars.

Everything is a pure function of the bars: all arithmetic is bigint, the hour is derived from the bar time, there is no clock, no network, no randomness and no environment read, so two runs produce identical action logs.

## Run it

```sh
node main.ts
```

Grade it on the frozen dev window from the competition kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/stocks-race-tide-20261202 --driver process
```

## Local dev grade

Result on the frozen dev window (2026-12-01 04:00 UTC → 2026-12-02 04:00 UTC, 1,440 bars per asset):

| Metric | Value |
| --- | --- |
| Net PnL | **+$20.76** |
| Trades | **22** |
| Max drawdown | 0.63% |
| Fees | $4.12 |
| Guardrails | met (≥20 trades, drawdown ≤25%) |

For comparison, the kit baselines on the same window: buy-and-hold +$1.96 (4 trades), momentum −$36.40 (75 trades), ema-cross −$64.77 (175 trades), rsi-bollinger −$31.87 (77 trades), adx-momentum −$54.51 (126 trades). The bot also wins on each half of the dev window separately (+$12.78 first half, +$1.19 second half, fresh $1,000 each).

## Layout

- `main.ts` — the bot (entrypoint, `node main.ts`)
- `vendor/makefun-bars.ts` — the kit's bars-replay shim, vendored unchanged
- `.makefun/owner.json` — claim file naming the owner's wallet
- `README.md`, `LICENSE` (MIT)

## License

MIT — see `LICENSE`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
