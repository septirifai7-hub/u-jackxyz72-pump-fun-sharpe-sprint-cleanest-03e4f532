// Pump.fun Sharpe Sprint — "Fresh-mint early-bird" paper bot.
//
// Version 2. Version 1 chased momentum (buy after +2.5% over 8 trades, 0.04
// SOL a pop) and lost 4.45 SOL on the dev window: on pump.fun, a price that
// already ran is usually a top, and 0.04 SOL buys mostly bounced off the 1%
// of-real-reserve size cap (97k rejected orders). The kit's own pilots show
// the same shape: momentum -9.44 SOL, reversion -3.99 SOL, while the early,
// tiny sniper lost only -0.50 SOL with a 5.4% max drawdown. So this version
// flips to the early-bird shape, implemented from scratch with its own
// entry filter:
//
// - Watch CreateEvent: remember each mint's creation price and slot.
// - Enter only in a mint's first few trades (trades 2..8), only on a buy,
//   only when early flow is buy-dominated (at least 3 buys so far and buys
//   are >= 2/3 of the trades), and only while the price is still within
//   +15% of its creation price — real early demand, not a coin that already
//   mooned. Size is exactly 0.01 SOL, the minimum round-trip size: small
//   enough to fit the 1% of-real-reserve cap on young curves, small enough
//   that one bad coin cannot hurt, and big enough to clear the >= 0.01 SOL
//   round-trip guardrail. At most 5 open positions.
// - Exit fast: take-profit +20%, stop-loss -8%, or age (450 slots,
//   ~4 minutes). Sell everything.
// - Rotate across many mints: the guardrail needs >= 20 distinct mints,
//   and the ranking is hourly Sharpe, so many small, quick, low-drawdown
//   round trips are the shape that fits.
//
// Paper trading only: no real funds, no network, no clock, no randomness —
// every decision is a pure function of the replayed events, so two runs
// produce byte-identical action logs.

import { runBot, LAMPORTS_PER_SOL, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

// --- tunables ---------------------------------------------------------------
const BUY_LAMPORTS = 10_000_000n; // 0.01 SOL per entry (the minimum round trip)
const ENTRY_FIRST_TRADE = 2; // earliest trade index to enter on
const ENTRY_LAST_TRADE = 8; // latest trade index to enter on
const MIN_EARLY_BUYS = 3; // need at least this many buys in the early flow
const MAX_RUNUP_BPS = 1_500; // price must still be within +15% of creation
const TAKE_PROFIT_BPS = 2_000; // +20%
const STOP_LOSS_BPS = 800; // -8%
const MAX_HOLD_SLOTS = 450; // ~3 minutes at ~0.4 s/slot
const SLIPPAGE_BPS = 500;

// --- per-mint memory --------------------------------------------------------
interface MintTrack {
  /** Creation price (scaled), null until the CreateEvent is seen. */
  createPrice: bigint | null;
  /** Trades seen on this mint. */
  trades: number;
  /** Buy trades seen. */
  buys: number;
  /** Entry price (scaled) of the open position, if we hold this mint. */
  entryPrice: bigint | null;
  /** Slot the open position was decided at, for the age exit. */
  entrySlot: number;
  /** A buy order is in flight for this mint (not yet filled/rejected). */
  buyPending: boolean;
}

const tracks = new Map<string, MintTrack>();

function trackOf(mint: string): MintTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = { createPrice: null, trades: 0, buys: 0, entryPrice: null, entrySlot: 0, buyPending: false };
    tracks.set(mint, t);
  }
  return t;
}

/** Bonding-curve price, scaled by 1e6 so it stays an integer: lamports per micro-token. */
function curvePrice(virtualQuote: bigint, virtualToken: bigint): bigint {
  if (virtualToken <= 0n) return 0n;
  return (virtualQuote * 1_000_000n) / virtualToken;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];

    // 1. Learn from fills first: a filled buy opens a position (record its
    //    entry price from what we actually paid); a filled sell closes it.
    //    Any buy fill (filled, rejected or failed) clears the in-flight flag.
    for (const fill of batch.fills) {
      const t = trackOf(fill.mint);
      if (fill.side === 'buy') {
        if (fill.status === 'filled') {
          const paid = BigInt(fill.quote_lamports);
          const got = BigInt(fill.token_amount);
          t.entryPrice = got > 0n ? (paid * 1_000_000n) / got : null;
          t.entrySlot = fill.decided_slot;
        }
        t.buyPending = false;
      } else if (fill.status === 'filled') {
        t.entryPrice = null;
      }
    }

    // 2. Fold this batch's events in. CreateEvents set the creation price;
    //    early buy trades with buy-dominated flow are entry candidates.
    const txFee = state.txFeeLamports();
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const t = trackOf(ev.mint);
        t.createPrice = curvePrice(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
        continue;
      }
      if (ev.event !== 'TradeEvent') continue;
      const t = trackOf(ev.mint);
      t.trades += 1;
      if (ev.is_buy) t.buys += 1;

      // Entry: early life only, on a buy, with buy-dominated early flow,
      // price still near creation, a free slot, and room under the size cap.
      if (!ev.is_buy) continue;
      if (t.trades < ENTRY_FIRST_TRADE || t.trades > ENTRY_LAST_TRADE) continue;
      if (t.buys < MIN_EARLY_BUYS) continue;
      // Buys must be at least 2/3 of the trades so far.
      if (t.buys * 3 < t.trades * 2) continue;
      if (t.entryPrice !== null || t.buyPending) continue;
      if (state.positions.has(ev.mint)) continue;
      if (state.committedPositionCount() >= state.hello.caps.max_open_positions) continue;
      const price = curvePrice(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      if (price <= 0n) continue;
      if (t.createPrice !== null && t.createPrice > 0n) {
        if (price * 10_000n > t.createPrice * BigInt(10_000 + MAX_RUNUP_BPS)) continue;
      }
      const cap = state.maxBuyLamports(ev.mint);
      if (cap < BUY_LAMPORTS) continue; // size cap: young curve too thin yet
      const free = state.freeCashLamports() - txFee;
      if (free < BUY_LAMPORTS) continue;
      orders.push({ side: 'buy', mint: ev.mint, quote_lamports: BUY_LAMPORTS, max_slippage_bps: SLIPPAGE_BPS });
      t.buyPending = true;
    }

    // 3. Exits: for every open position, sell everything on take-profit,
    //    stop-loss, or age. (A completed curve is closed by the harness.)
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const t = tracks.get(mint);
      if (t === undefined || t.entryPrice === null || t.entryPrice <= 0n) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0n) continue;
      const up = price * 10_000n >= t.entryPrice * BigInt(10_000 + TAKE_PROFIT_BPS);
      const down = price * 10_000n <= t.entryPrice * BigInt(10_000 - STOP_LOSS_BPS);
      const aged = batch.slot - t.entrySlot > MAX_HOLD_SLOTS;
      if (up || down || aged) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
      }
    }

    return orders;
  },

  onDone(state: BotState): void {
    const cash = state.cash;
    const start = BigInt(state.hello.capital.lamports);
    console.error(
      `done: cash=${cash} lamports start=${start} net=${cash - start} lamports ` +
        `(${Number(cash - start) / Number(LAMPORTS_PER_SOL)} SOL), positions=${state.positions.size}, ` +
        `mints seen=${state.curves.size}`,
    );
  },
});
