[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/septirifai7-hub/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/septirifai7-hub/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# Pump.fun Sharpe Sprint — Fresh-Mint Early-Bird

Paper-trading bot for the [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) bounty on make.fun. It trades paper SOL on a 6-hour pump.fun replay; the ranking is hourly Sharpe ratio, so steady small wins beat one lucky moonshot.

## Strategy

Pump.fun coins mostly bleed after launch, so chasing a price that already ran is buying the top (v1 of this bot did that and lost 4.45 SOL on the dev window). This version buys early, tiny, and only on real early demand:

- **Watch creation** — remember each mint's creation price from its CreateEvent.
- **Enter only in a mint's first few trades** (trades 2–8), only on a buy, only when early flow is buy-dominated (≥ 3 buys, buys ≥ 2/3 of trades so far), and only while the price is still within +15% of creation. Size is exactly 0.01 SOL — the minimum round-trip size, small enough to fit the 1%-of-real-reserve cap on young curves and to keep one bad coin harmless. At most 5 open positions.
- **Exit fast** — sell everything on take-profit (+20%), stop-loss (−8%), or age (450 slots, ~3 minutes).
- **Rotate across many mints** — the guardrail needs ≥ 20 distinct mints with ≥ 0.01 SOL round trips, and Sharpe rewards many small, quick, low-drawdown round trips.

On the dev window this scores −0.059 SOL (max drawdown 0.64%, 132 round trips over 123 coins), versus −4.45 SOL for the momentum-chasing v1; the kit's own pilots show the same shape (momentum −9.44 SOL, reversion −3.99 SOL, early sniper −0.50 SOL).

Everything is deterministic: no clock, no randomness, no network — every decision is a pure function of the replayed events, so two runs produce byte-identical action logs.

## Run

```sh
node main.ts
```

`main.ts` runs on Node 22+ (TypeScript stripped natively) and speaks the `agent-fun/replay/v2` line protocol on stdin/stdout via the vendored SDK in `vendor/makefun-bot.ts` (a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`).

## Grade locally

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## Files

- `main.ts` — the bot (strategy + wire-up, nothing else)
- `vendor/makefun-bot.ts` — the kit's bot shim, vendored unchanged
- `LICENSE` — MIT

## Author

Achmad Rifai — entry for make.fun account `@rifai-septi`, payout wallet `6pcbmeNXTZvkugZCvd1kj4DKJ67y51C5h9pXfqV6zhJa`.
