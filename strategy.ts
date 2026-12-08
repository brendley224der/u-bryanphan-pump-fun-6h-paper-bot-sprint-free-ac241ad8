// Launch sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev window's own data says (measured on the kit dataset, 1222 coins):
//   - Run-ups happen FAST: coins that ever rise 20% reach their peak a median of 17 slots
//     after creation. Entries must be early and exits faster.
//   - Dip-buying is a losing game: of 479 dips of 30%+ off the running high, only 77 ever
//     recover to within 10% of that high. So this bot never buys a dip - and backtests
//     confirmed it: a "survivor" mode buying coins that already ran up lost ~1.3 SOL
//     while the launch snipe alone was near breakeven, so the survivor mode was cut.
//   - Completions pay: the 35 coins that complete run up a median of 13.7x from creation.
//     A position whose curve approaches the ~85 SOL completion zone is ridden, not sold.
//     (A "migration ride" mode buying the first crossing of 40 SOL of real reserves was
//     tried and cut: it lost ~2 SOL in every variant - by the time a coin crosses 40
//     SOL the move is mostly done and the fill lands at the top.)
//   - 59% of coins run up 10%+ at some point, so a tight take-profit on a well-filtered
//     early entry can win often - if the entry filter keeps out bundled launches and
//     dead-on-arrival coins.
//
// Two entry tiers, both small and fast:
//   A. Launch snipe: age 1-8 slots, organic opening tape only (several distinct buyers,
//      positive net flow, creator not selling, creator buy small, run-up from create
//      price capped so we do not chase a spike that already happened).
// Size scales in as the curve grows (buys are capped at 1% of real SOL per reply).
// Exits are tight: take profit, stop loss, trailing stop once ahead, a short max hold,
// immediate exit when the creator sells or a whale dumps, and a completion ride that
// disables the take-profit once real SOL nears the migration zone.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps and sorted mint lists fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  // --- launch snipe (mode A) ---
  /** Youngest / oldest age (slots since create) for a first launch buy. */
  launchMinAge: number;
  launchMaxAge: number;
  /** Real SOL window at decision time for a launch buy. */
  launchMinRqSol: number;
  launchMaxRqSol: number;
  /** Distinct non-creator buyers that must have traded before entry. */
  launchMinBuyers: number;
  /** Creator's own buy in the create slot must be at most this (SOL). */
  launchMaxDevBuySol: number;
  /** Price now over create price must be at most this (fraction). */
  launchMaxRunup: number;
  /** SOL to put into one launch position in total. */
  launchStakeSol: number;
  /** Each scale-in buy on a launch position (SOL). */
  launchAddSol: number;
  /** Scale in only while the price is at least this far above the last buy's price. */
  launchAddStep: number;
  /** Scale in only while the age is at most this (slots since create). */
  launchAddMaxAge: number;
  /** Launch positions exit after this many slots held. */
  launchMaxHold: number;
  // --- shared ---
  /** Smallest buy worth sending (tx fee is ~0.000105 SOL per order). */
  minBuySol: number;
  /** Slippage allowed on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Take profit / stop loss on liquidation value vs cost (fractions). */
  takeProfit: number;
  stopLoss: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm); exits on a fall of trail. */
  trailArm: number;
  trail: number;
  /** Real SOL at/above which a held position rides to completion (no TP, no max hold). */
  rideRqSol: number;
  /** Trailing stop while riding (fraction from best value). */
  rideTrail: number;
  /** Exit when the creator sells while a position is held. */
  exitOnDevSell: boolean;
  /** Exit when a single recorded sell is at least this share of real SOL. */
  bigSellShare: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most SOL at cost across all open positions at once. */
  maxExposureSol: number;
  /** Most positions open at once. */
  maxOpen: number;
}

export const DEFAULT_PARAMS: Params = {
  launchMinAge: 1,
  launchMaxAge: 8,
  launchMinRqSol: 0.3,
  launchMaxRqSol: 30,
  launchMinBuyers: 4,
  launchMaxDevBuySol: 2.5,
  launchMaxRunup: 0.25,
  launchStakeSol: 0.3,
  launchAddSol: 0.05,
  launchAddStep: 0,
  launchAddMaxAge: 60,
  launchMaxHold: 25,
  minBuySol: 0.01,
  buySlipBps: 300,
  takeProfit: 0.12,
  stopLoss: 0.08,
  trailArm: 0.06,
  trail: 0.06,
  rideRqSol: 60,
  rideTrail: 0.15,
  exitOnDevSell: true,
  bigSellShare: 0.25,
  staleSlots: 300,
  cooldown: 100,
  maxEntries: 2,
  maxExposureSol: 3,
  maxOpen: 5,
};

const LAMPORTS = 1e9;
/** Curve fee on sells: protocol 95 bps + creator 30 bps. */
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string;
  createPrice: number;
  devBuy: number;
  devSold: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  txPaid: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  /** Real SOL at which this position switches to ride mode (set once crossed). */
  riding: boolean;
  /** Per-position exit settings, copied from the mode that opened it. */
  tp: number;
  sl: number;
  maxHold: number;
  trailArm: number;
  trail: number;
  rideRq: number;
  rideTrail: number;
  /** Scale-in settings for this position. */
  maxStake: number;
  addSol: number;
  addStep: number;
  addMaxAge: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: '', createPrice: 0, devBuy: 0, devSold: false, trades: [], entries: 0, lastExit: -1e12, lastTradeSlot: -1e12 };
      coins.set(mint, c);
    }
    return c;
  };

  /** Liquidation value of `tokens` against reserves (vq, vt), curve fee deducted, in SOL. */
  const liqValue = (tokens: bigint, vq: bigint, vt: bigint): number => {
    if (tokens <= 0n || vt <= 0n) return 0;
    const q = (Number(tokens) * Number(vq)) / (Number(vt) + Number(tokens));
    return (q / LAMPORTS) * (1 - CURVE_FEE);
  };

  /** Net SOL flow and buyer stats over the last `w` slots of a coin's tape. */
  const flowStats = (c: Coin, now: number, w: number) => {
    let net = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const buyers = new Set<string>();
    for (const tr of c.trades) {
      if (tr.slot <= now - w) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        net += tr.sol;
        buys++;
        buyers.add(tr.user);
      } else net -= tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    return { net, buys, buyers: buyers.size, startPrice, high, last };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const touched = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
          const h = held.get(f.mint);
          if (h !== undefined) h.txPaid += Number(f.tx_fee_lamports) / LAMPORTS;
        }
      }
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          c.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          c.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          c.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          c.lastTradeSlot = e.slot;
          if (e.user === c.creator) {
            if (e.is_buy && e.slot === c.created) c.devBuy += sol;
            if (!e.is_buy) c.devSold = true;
          }
          const rq = Number(e.real_quote_reserves) / LAMPORTS;
          if (!e.is_buy && rq > 0 && sol / rq >= p.bigSellShare) bigSell.add(e.mint);
          touched.add(e.mint);
        }
      }
      // Trim tapes to what the windows need.
      const keep = 305;
      for (const mint of touched) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.trades.length && c.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) c.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first, in sorted mint order (deterministic).
      for (const mint of [...held.keys()].sort()) {
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = coinOf(mint);
            if (h.filled) c.lastExit = now;
            else c.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const value = liqValue(pos.token_amount, BigInt(vq), BigInt(vt)) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS + h.txPaid;
        if (value > h.peakValue) h.peakValue = value;
        if (rqSol >= h.rideRq) h.riding = true;
        const c = coinOf(mint);
        const gain = cost > 0 ? value / cost - 1 : 0;
        let exit = h.exiting;
        if (!exit && gain <= -h.sl) exit = true;
        if (!exit && !h.riding && gain >= h.tp) exit = true;
        if (!exit && h.peakValue >= cost * (1 + h.trailArm) && value < h.peakValue * (1 - (h.riding ? h.rideTrail : h.trail))) exit = true;
        if (!exit && p.exitOnDevSell && c.devSold) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && !h.riding && now - h.opened > h.maxHold) exit = true;
        if (!exit && now - c.lastTradeSlot > p.staleSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = Math.min(p.maxOpen, state.hello.caps.max_open_positions) - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      // Scale-ins on held positions: add while the coin keeps rising on positive
      // flow, up to the position's max stake. (Buys are capped at 1% of real SOL
      // per reply, so size builds as the curve grows.)
      for (const mint of touched) {
        if (orders.length >= cap) break;
        const h = held.get(mint);
        if (h === undefined || h.exiting || !h.filled) continue;
        if (h.invested >= h.maxStake - p.minBuySol) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const c = coins.get(mint)!;
        if (c.created === null || now - c.created > h.addMaxAge) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (price < h.lastAddPrice * (1 + h.addStep)) continue;
        const f = flowStats(c, now, 10);
        if (f.net <= 0) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint)) * 0.97) / LAMPORTS;
        let amount = Math.min(capSol, h.addSol, h.maxStake - h.invested, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        h.invested += amount;
        h.lastAddPrice = price;
      }

      // Entries: launch snipes and the late organic tier, on coins that traded this batch.
      for (const mint of touched) {
        if (orders.length >= cap || slotsLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || held.has(mint)) continue;
        const c = coins.get(mint)!;
        if (c.created === null) continue;
        if (c.entries >= p.maxEntries || now - c.lastExit < p.cooldown) continue;
        const age = now - c.created;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        let stake = 0;
        let held0: Held | null = null;
        if (age >= p.launchMinAge && age <= p.launchMaxAge) {
          // Launch snipe: organic opening tape only.
          if (rqSol < p.launchMinRqSol || rqSol > p.launchMaxRqSol) continue;
          if (c.devSold || c.devBuy > p.launchMaxDevBuySol) continue;
          if (c.createPrice <= 0 || price / c.createPrice - 1 > p.launchMaxRunup) continue;
          const f = flowStats(c, now, age + 1);
          if (f.buyers < p.launchMinBuyers || f.net <= 0) continue;
          stake = p.launchStakeSol;
          held0 = { opened: now, peakValue: 0, invested: 0, txPaid: 0, exiting: false, filled: false, lastAddPrice: price, riding: false, tp: p.takeProfit, sl: p.stopLoss, maxHold: p.launchMaxHold, trailArm: p.trailArm, trail: p.trail, rideRq: p.rideRqSol, rideTrail: p.rideTrail, maxStake: p.launchStakeSol, addSol: p.launchAddSol, addStep: p.launchAddStep, addMaxAge: p.launchAddMaxAge };
        } else {
          continue;
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint)) * 0.97) / LAMPORTS;
        let amount = Math.min(capSol, stake, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held0.invested = amount;
        held.set(mint, held0);
        c.entries++;
        slotsLeft--;
      }
      return orders;
    },
  };
}
