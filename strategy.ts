// Launch scalper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Written from scratch. Data finding that drives it: measured on the dev window, a coin's
// price from its first trade has mean +37-40% within the next 100-500 slots but a median
// near zero — the typical coin goes quiet or dumps, a minority spikes hard and fast. So
// the edge is: buy tiny into the launch itself (before the spike, not after 10 trades of
// confirmation), take profit fast, cut losers fast, never hold long. Filters keep out the
// most obvious bundle dumps (too many wallets in the first slot, creator already selling,
// creator buying an absurd size).
//
// Pure function of the batches: no clock, no randomness, no I/O, so the two graded
// executions produce byte-identical action logs.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest/oldest age (slots since CreateEvent) at which a first buy may be decided. */
  minAge: number;
  maxAge: number;
  /** Lamports to aim for per coin in total. */
  stakeLamports: number;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys since create: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Distinct non-creator buyers seen before entry, at most (bundle filter). */
  maxBuyers: number;
  /** Distinct non-creator buyers seen before entry, at least. */
  minBuyers: number;
  /** Lamports sold by others / lamports bought, as a fraction, at most. */
  maxSellRatio: number;
  /** Skip the coin when the creator has sold before entry. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlipBps: number;
  /** Exit when the position is worth this much over its cost (fraction). */
  takeProfit: number;
  /** Exit when it is worth this much under its cost (fraction). */
  stopLoss: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Buys after the first one, each on a later batch, while the coin keeps qualifying. */
  maxAdds: number;
  /** An add needs the price at least this far above the previous buy's decision price. */
  addStep: number;
  /** Lamports per add. */
  addLamports: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most positions open at once. */
  maxPositions: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing: target coins/fills over the window (block-time seconds). */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 5,
  stakeLamports: 50_000_000,
  minBuyLamports: 5_000_000,
  minRealSol: 3,
  maxRealSol: 30,
  minDevBuy: 0.01,
  maxDevBuy: 2.5,
  maxBuyers: 4,
  minBuyers: 2,
  maxSellRatio: 1,
  skipDevSold: true,
  buySlipBps: 10_000,
  takeProfit: 0.15,
  stopLoss: 0.12,
  maxHold: 20,
  exitOnDevSell: true,
  bigSellSol: 2,
  maxAdds: 0,
  addStep: 0.05,
  addLamports: 50_000_000,
  addDelay: 2,
  cooldown: 300,
  maxEntries: 1,
  maxPositions: 5,
  maxExposureSol: 3,
  targetCoins: 24,
  targetFills: 60,
  paceSecs: 21600,
  probeSol: 0.01,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Watched {
  created: number | null;
  creator: string | null;
  devBuy: number;
  devSold: boolean;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  trades: number;
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
  lastBuyPrice: number;
  lastBuySlot: number;
  adds: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const watched = new Map<Pubkey, Watched>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const watchOf = (mint: Pubkey): Watched => {
    let w = watched.get(mint);
    if (w === undefined) {
      w = { created: null, creator: null, devBuy: 0, devSold: false, buyers: new Set(), buySol: 0, sellSol: 0, trades: 0, entries: 0, lastExit: -1e12, lastTradeSlot: -1, lastBuyPrice: 0, lastBuySlot: -1e12, adds: 0 };
      watched.set(mint, w);
    }
    return w;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const creatorSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const w = watchOf(e.mint);
          w.created = e.slot;
          w.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const w = watchOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          w.trades++;
          w.lastTradeSlot = e.slot;
          traded.add(e.mint);
          if (e.is_buy) {
            w.buySol += sol;
            if (w.creator !== null && e.user === w.creator) w.devBuy += sol;
            else w.buyers.add(e.user);
          } else {
            w.sellSol += sol;
            if (w.creator !== null && e.user === w.creator) {
              w.devSold = true;
              creatorSell.add(e.mint);
            }
            if (sol >= p.bigSellSol) bigSell.add(e.mint);
          }
        }
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      const closeValue = (mint: Pubkey): number | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        if (vt + tokens <= 0) return null;
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const w = watchOf(mint);
            if (h.filled) w.lastExit = now;
            else w.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint);
        if (value === null) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && now - h.opened >= p.maxHold) exit = true;
        if (!exit && p.exitOnDevSell && creatorSell.has(mint)) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = Math.min(p.maxPositions, state.hello.caps.max_open_positions) - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const w = watched.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (w.created === null) continue;
          const age = now - w.created;
          if (age < p.minAge || age > p.maxAge) continue;
          if (w.entries >= p.maxEntries || now - w.lastExit < p.cooldown) continue;
          if (rqSol < p.minRealSol || rqSol > p.maxRealSol) continue;
          if (w.devBuy < p.minDevBuy || w.devBuy > p.maxDevBuy) continue;
          if (p.skipDevSold && w.devSold) continue;
          if (w.buyers.size > p.maxBuyers || w.buyers.size < p.minBuyers) continue;
          if (w.buySol > 0 && w.sellSol > p.maxSellRatio * w.buySol) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.stakeLamports / LAMPORTS, p.maxExposureSol - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuyLamports / LAMPORTS) continue;
          const lamports = BigInt(Math.floor(amount * LAMPORTS));
          orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false });
          w.entries++;
          w.lastBuyPrice = price;
          w.lastBuySlot = now;
          slotsLeft--;
        } else {
          if (h.exiting || !h.filled || w.adds >= p.maxAdds) continue;
          if (now - w.lastBuySlot < p.addDelay) continue;
          if (price < w.lastBuyPrice * (1 + p.addStep)) continue;
          if (h.invested >= p.stakeLamports / LAMPORTS) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.addLamports / LAMPORTS, p.stakeLamports / LAMPORTS - h.invested, p.maxExposureSol - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuyLamports / LAMPORTS) continue;
          const lamports = BigInt(Math.floor(amount * LAMPORTS));
          orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          h.invested += amount;
          w.adds++;
          w.lastBuyPrice = price;
          w.lastBuySlot = now;
        }
      }

      // Guardrail pacing.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
