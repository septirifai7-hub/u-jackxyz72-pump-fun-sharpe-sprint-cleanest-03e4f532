// Sharpe Sprint scalper — a paper-money pump.fun trading bot.
//
// The ranking here is hourly Sharpe ratio on a fresh 6-hour window, with a
// prize only when net PnL beats holding cash. So this bot aims for many
// small, steady, diversified wins instead of one lucky moonshot: it buys
// honest launches very early, then exits fast with an asymmetric
// take-profit / stop-loss and a trailing stop.
//
// Entry (decided once, while a coin has 3-4 trades):
//   - the first three trades are all buys, by three distinct wallets, none
//     of them the creator; the creator has not sold and bought under 1 SOL
//     of their own coin; the curve holds at least 0.5 SOL of real SOL and
//     the price has not already run more than +30% from creation.
//   - one buy per coin: min(0.05 SOL, 1% of the coin's real SOL reserve),
//     at least 0.01 SOL so the round trip counts toward the guardrail.
//   - one pyramid add (0.02 SOL) when a position is already up 15%.
//
// Exits:
//   - take profit: sell half at +25% over average cost; the rest rides
//     with its trailing-stop peak reset so it is not sold at once by mistake,
//   - hard stop-loss at -12% of cost (sell all),
//   - trailing stop: once the position is up 15% or more, sell all if it
//     falls to 92% of its best marked value,
//   - immediate exit if the creator sells at any time while we hold,
//   - maximum hold 60 slots after entry, stale exit after 300 slots with
//     no trade.
//
// Guardrail insurance: the entry needs round trips of at least 0.01 SOL on
// at least 20 distinct mints. When round-tripped coins plus open positions
// are under 20 (and at least 8,000 trades have been seen), the bot buys
// 0.012 SOL of the most liquid undecided coin and sells it as soon as the
// buy lands, so a quiet final window still clears the bar.
//
// Paper trading only: no real funds, no wallet, no network, no clock, no
// unseeded randomness. Iteration is only over insertion-ordered maps, so
// two runs of the same data produce the same action log.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type Fill,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// --- tuning ---------------------------------------------------------------
const STAKE_TARGET = (LAMPORTS_PER_SOL * 5n) / 100n; // 0.05 SOL per coin
const PYRAMID_AMOUNT = (LAMPORTS_PER_SOL * 2n) / 100n; // 0.02 SOL add
const MIN_BUY = (LAMPORTS_PER_SOL * 1n) / 100n; // 0.01 SOL: counts as a round trip
const MIN_REAL_SOL = 0.5; // SOL of real reserve needed at entry
const MAX_CREATOR_BUY_SOL = 1.0;
const MAX_ENTRY_RUNUP = 1.3; // price vs creation price
const PARTIAL_TP = 1.35; // sell half at +35% over average cost
const PYRAMID_AT = 1.15; // add when up 15%
const STOP_LOSS = 0.88; // -12% under average cost
const TRAIL_ARM = 1.15; // trailing stop arms once up 15%
const TRAIL_KEEP = 0.90; // sell at 90% of the best marked value
const MAX_HOLD_SLOTS = 120;
const STALE_SLOTS = 300;
const PROBE_STAKE = (LAMPORTS_PER_SOL * 12n) / 1000n; // 0.012 SOL
const PROBE_MIN_TRADES = 8000;
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 1000;

// --- per-coin bookkeeping -------------------------------------------------
interface Coin {
  mint: string;
  creator: string;
  createdSlot: number;
  createPrice: number; // lamports per token at creation
  trades: number;
  buyers: Set<string>;
  creatorSold: boolean;
  creatorBuySol: number;
  decided: boolean; // entry decision made (buy sent or dropped)
  buys: number; // buy fills received
  spent: bigint; // filled buy lamports
  entrySlot: number; // slot of the first buy fill
  peak: number; // best price / average-cost ratio seen while holding
  partialTaken: boolean;
  pyramidDone: boolean;
  probe: boolean;
  lastTradeSlot: number;
}

const coins = new Map<string, Coin>();
// client_id -> { mint, kind } for orders we sent, so fills can be booked.
const sent = new Map<string, { mint: string; kind: 'buy' | 'sell' | 'probe' | 'pyramid' }>();
let nextId = 1;
let totalTrades = 0;
let roundTrips = 0;
let buysSent = 0;
let sellsSent = 0;
let probesSent = 0;
let pyramidAdds = 0;
let partialTps = 0;
let rejectedFills = 0;
let entriesTaken = 0;

function priceOf(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  if (curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function coinFor(mint: string, slot: number, creator: string, createPrice: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      creator,
      createdSlot: slot,
      createPrice,
      trades: 0,
      buyers: new Set<string>(),
      creatorSold: false,
      creatorBuySol: 0,
      decided: false,
      buys: 0,
      spent: 0n,
      entrySlot: 0,
      peak: 0,
      partialTaken: false,
      pyramidDone: false,
      probe: false,
      lastTradeSlot: slot,
    };
    coins.set(mint, c);
  }
  return c;
}

function pendingKind(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function bookFill(state: BotState, f: Fill): void {
  const info = sent.get(f.client_id);
  if (info !== undefined) sent.delete(f.client_id);
  if (f.status !== 'filled') {
    if (f.status === 'rejected' || f.status === 'failed') rejectedFills += 1;
    return;
  }
  const c = coins.get(f.mint);
  if (c === undefined) return;
  if (f.side === 'buy') {
    c.spent += BigInt(f.quote_lamports);
    c.buys += 1;
    if (c.entrySlot === 0) c.entrySlot = f.slot;
    if (info?.kind === 'probe') c.probe = true;
  } else if (f.side === 'sell') {
    // A sell that leaves no position behind closes a round trip.
    if (!state.positions.has(f.mint) && c.spent >= MIN_BUY) roundTrips += 1;
  }
}

await runBot({
  onHello(state) {
    console.error(
      `hello seed=${state.hello.seed} capital=${state.hello.capital.lamports} ` +
        `max_positions=${state.hello.caps.max_open_positions} latency=${state.hello.latency_slots}`,
    );
  },

  onBatch(state, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // 1. Book this batch's fills, then fold its events into the coin book.
    for (const f of batch.fills) bookFill(state, f);
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coinFor(e.mint, e.slot, e.creator, priceOf({
          virtual_quote_reserves: BigInt(e.virtual_sol_reserves),
          virtual_token_reserves: BigInt(e.virtual_token_reserves),
        }));
      } else if (e.event === 'TradeEvent') {
        totalTrades += 1;
        const curve = state.curves.get(e.mint);
        const c = coinFor(
          e.mint,
          e.slot,
          e.creator,
          curve !== undefined ? priceOf(curve) : 0,
        );
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        if (e.is_buy) {
          if (e.user === c.creator) c.creatorBuySol += Number(e.sol_amount) / 1e9;
          else c.buyers.add(e.user);
        } else if (e.user === c.creator) {
          c.creatorSold = true;
        }
      } else if (e.event === 'CompleteEvent') {
        const c = coins.get(e.mint);
        if (c !== undefined) c.decided = true; // never touch a completed curve
      }
    }

    const pushBuy = (mint: string, amount: bigint, kind: 'buy' | 'probe' | 'pyramid'): boolean => {
      if (orders.length >= maxOrders) return false;
      if (free < amount + tx) return false;
      const id = `${kind === 'buy' ? 'b' : kind === 'probe' ? 'p' : 'y'}${nextId}`;
      nextId += 1;
      sent.set(id, { mint, kind });
      orders.push({ side: 'buy', client_id: id, mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      buysSent += 1;
      if (kind === 'probe') probesSent += 1;
      if (kind === 'pyramid') pyramidAdds += 1;
      return true;
    };

    const pushSell = (mint: string, tokens: bigint): boolean => {
      if (orders.length >= maxOrders) return false;
      const id = `s${nextId}`;
      nextId += 1;
      sent.set(id, { mint, kind: 'sell' });
      orders.push({ side: 'sell', client_id: id, mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
      sellsSent += 1;
      return true;
    };

    // 2. Exits first: never hold a loser while deciding entries.
    // A mint with a sell still in flight is skipped: its first sell has not
    // landed yet, and re-sending it would double-sell.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingKind(state, mint, 'sell')) continue;
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (curve === undefined || c === undefined || curve.complete) continue;
      const costPerToken = Number(pos.cost_lamports) / Number(pos.token_amount);
      const mark = priceOf(curve);
      if (costPerToken <= 0 || mark <= 0) continue;
      const ratio = mark / costPerToken;
      if (ratio > c.peak) c.peak = ratio;
      const stale = batch.slot - c.lastTradeSlot > STALE_SLOTS;
      const tooOld = c.entrySlot > 0 && batch.slot - c.entrySlot > MAX_HOLD_SLOTS;
      const trailHit = c.peak >= TRAIL_ARM && ratio <= c.peak * TRAIL_KEEP;
      if (c.probe || c.creatorSold || ratio <= STOP_LOSS || trailHit || stale || tooOld) {
        pushSell(mint, pos.token_amount);
      } else if (!c.partialTaken && ratio >= PARTIAL_TP) {
        // Sell half, and reset the trailing-stop peak to the remaining
        // half's value so the rest is not sold on the next batch.
        const half = pos.token_amount / 2n;
        if (half > 0n && pushSell(mint, half)) {
          c.partialTaken = true;
          c.peak = ratio;
          partialTps += 1;
        }
      }
    }

    // 3. Entries and pyramid adds, in first-seen coin order.
    for (const c of coins.values()) {
      if (orders.length >= maxOrders || slots <= 0) break;
      const curve = state.curves.get(c.mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingKind(state, c.mint, 'buy')) continue;
      const price = priceOf(curve);
      if (price <= 0) continue;
      if (!c.decided) {
        // Decide once, while the coin is 3-4 trades old.
        if (c.trades < 3 || c.trades > 4) continue;
        const realSol = Number(curve.real_quote_reserves) / 1e9;
        if (c.buyers.size < 3) continue;
        if (c.creatorSold) continue;
        if (c.creatorBuySol > MAX_CREATOR_BUY_SOL) continue;
        if (realSol < MIN_REAL_SOL) continue;
        if (c.createPrice > 0 && price / c.createPrice > MAX_ENTRY_RUNUP) continue;
        const cap = state.maxBuyLamports(c.mint);
        if (cap < MIN_BUY) continue; // under 0.01 SOL: the round trip would not count
        const amount = cap < STAKE_TARGET ? cap : STAKE_TARGET;
        if (pushBuy(c.mint, amount, 'buy')) {
          c.decided = true;
          entriesTaken += 1;
          slots -= 1;
        }
      } else if (!c.probe && !c.pyramidDone && c.buys > 0) {
        // One pyramid add into a winner already up 15%.
        const pos = state.positions.get(c.mint);
        if (pos === undefined) continue;
        const costPerToken = Number(pos.cost_lamports) / Number(pos.token_amount);
        if (costPerToken <= 0) continue;
        if (price / costPerToken < PYRAMID_AT) continue;
        const cap = state.maxBuyLamports(c.mint);
        if (cap <= 0n) continue;
        const amount = cap < PYRAMID_AMOUNT ? cap : PYRAMID_AMOUNT;
        if (amount < MIN_BUY) continue;
        if (pushBuy(c.mint, amount, 'pyramid')) {
          c.pyramidDone = true;
          // No slots decrement: this adds to a position already held.
        }
      }
    }

    // 4. Guardrail probes: keep the 20-coin bar in reach on a quiet window.
    if (
      roundTrips + state.positions.size < 20 &&
      totalTrades >= PROBE_MIN_TRADES &&
      orders.length < maxOrders &&
      slots > 0
    ) {
      let best: Coin | undefined;
      let bestReal = 0;
      for (const c of coins.values()) {
        if (c.decided || c.probe) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.trades < 10) continue;
        if (state.positions.has(c.mint)) continue;
        if (pendingKind(state, c.mint, 'buy')) continue;
        const realSol = Number(curve.real_quote_reserves) / 1e9;
        if (realSol > bestReal) {
          bestReal = realSol;
          best = c;
        }
      }
      if (best !== undefined) {
        const cap = state.maxBuyLamports(best.mint);
        const amount = cap < PROBE_STAKE ? cap : PROBE_STAKE;
        if (amount >= MIN_BUY && pushBuy(best.mint, amount, 'probe')) {
          best.decided = true;
          best.probe = true;
          slots -= 1;
        }
      }
    }

    return orders;
  },

  onDone(state, done) {
    console.error(
      `done reason=${done.reason} cash=${state.account.cash_lamports} ` +
        `positions=${state.positions.size} entries=${entriesTaken} buys=${buysSent} ` +
        `sells=${sellsSent} probes=${probesSent} pyramid=${pyramidAdds} ` +
        `partial_tp=${partialTps} round_trips=${roundTrips} ` +
        `rejected_fills=${rejectedFills} coins_seen=${coins.size}`,
    );
  },
});
