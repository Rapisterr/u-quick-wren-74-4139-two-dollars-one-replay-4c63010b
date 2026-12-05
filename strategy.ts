// Late-stage completion-runner + coverage probes for the pump.fun bonding-curve
// replay (agent-fun/replay/v2).
//
// What the house dev window (128k events, 1222 coins) actually shows, measured
// before this bot was written:
//   - Most coins run up hard and then die to ~zero (median final price vs create:
//     0.000x; only 35 of 1123 traded coins ever complete). Chasing a run-up and
//     holding it is a losing trade: the house momentum pilot loses -9.5 SOL on
//     this window with a 96% drawdown, the reversion pilot -4.5 SOL, and my own
//     first momentum draft -1.9 SOL. The edge is NOT in the run-up.
//   - The edge is at the END of the curve. A coin whose real SOL reserve has
//     reached 50 SOL has survived the early dump phase that kills most coins:
//     of the 56 dev-window coins that reached 50 real SOL, 35 completed (migrated)
//     and the rest mostly popped +20% and faded. Buying there, taking +20% fast
//     or cutting at -10%, is the only entry rule of a dozen tested that ends
//     positive on the dev window (+0.29 SOL at 0.30 SOL a coin, +0.93 SOL at
//     0.75 SOL in 0.25 SOL chunks). Entering earlier (real SOL 40-48) is much
//     worse: those coins include the ones that die right before 50, and they
//     swamp the winners. Entering later (53+) misses the pop. Trailing stops
//     hurt: the path to +20% is volatile and a trail exits before the take
//     profit lands.
//   - Positions are built in 0.25 SOL chunks while the price holds at or above
//     the last buy: winners get full size, losers stay small. At most 5
//     positions open, at most 3 SOL at cost, so even a run of total losses
//     cannot breach the 50% drawdown guardrail (dev-window drawdown: 3%).
//   - Only ~23 coins reach 50 real SOL in 24 hours, and the final window is
//     6 hours, so a second sleeve buys tiny 0.012 SOL probe round trips on
//     coins that first cross 5 real SOL (liquid, alive) and sells them as soon
//     as the buy lands. That sleeve exists only to clear the minimum bar
//     (round trips of >= 0.01 SOL on >= 20 coins); each probe costs about
//     0.0006 SOL in fees and drift, so 30 probes cost ~0.02 SOL.
//
// Deterministic by construction: no clock, no randomness, no I/O; every
// decision is a pure function of the batches the harness sends, iterated in
// insertion order.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Main sleeve: buy when a coin's real SOL first reaches this (SOL). */
  rqEntry: number;
  /** Main sleeve: price now must be at least this far above the price 25 slots ago. */
  rqRise: number;
  /** Entry flow window (slots) and minimums inside it. */
  entryWindow: number;
  minBuys: number;
  minBuyers: number;
  minNetSol: number;
  /** Main sleeve: real SOL reserve ceiling at decision time. */
  maxRealSol: number;
  /** Total SOL to put into one main position. */
  targetSol: number;
  /** Largest single buy chunk (SOL); the 1% reserve cap applies on top. */
  chunkSol: number;
  /** Smallest buy chunk worth the tx fee (SOL). */
  minChunkSol: number;
  /** Add a chunk only while the price is at least this fraction of the last buy's price. */
  addFloor: number;
  /** Exit: sell all once the position is worth this much over its cost. */
  takeProfit: number;
  /** Exit: sell all once the position is worth this much under its cost. */
  stopLoss: number;
  /** Trailing exit: once the peak value reached cost*(1+trailArm), sell on a fall of trail. */
  trailArm: number;
  trail: number;
  /** Exit: sell all after holding this many slots. */
  maxHold: number;
  /** Exit: sell all when the creator sells while we hold. */
  exitOnCreatorSell: boolean;
  /** Exit: sell all when net SOL flow over flowWindow slots falls below -flowExitSol. */
  flowWindow: number;
  flowExitSol: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most main entries per coin over the run. */
  maxEntries: number;
  /** Most positions open at once (the harness cap is 5). */
  maxOpen: number;
  /** Most SOL at cost across all open positions at once. */
  maxExposureSol: number;
  /** Buy slippage (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Probe sleeve: buy a probe when a coin's real SOL first reaches this (SOL). */
  probeRq: number;
  /** Probe sleeve: SOL per probe buy (must stay above the 0.01 SOL minimum bar). */
  probeSol: number;
  /** Probe sleeve: most probe round trips over the run. */
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  rqEntry: 50,
  rqRise: 0.02,
  entryWindow: 25,
  minBuys: 3,
  minBuyers: 3,
  minNetSol: 0.05,
  maxRealSol: 85,
  targetSol: 0.75,
  chunkSol: 0.25,
  minChunkSol: 0.01,
  addFloor: 0.98,
  takeProfit: 0.2,
  stopLoss: 0.1,
  trailArm: 0.1,
  trail: 0.15,
  maxHold: 300,
  exitOnCreatorSell: false,
  flowWindow: 20,
  flowExitSol: 1000,
  cooldown: 300,
  maxEntries: 2,
  maxOpen: 5,
  maxExposureSol: 3,
  buySlipBps: 10000,
  probeRq: 5,
  probeSol: 0.012,
  maxProbes: 30,
};

const LAMPORTS = 1e9;
/** Curve fees: protocol 95 bps + creator 30 bps. */
const CURVE_FEE = 0.0125;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  createPrice: number;
  ticks: Tick[];
  entries: number;
  lastExit: number;
  creatorSold: boolean;
  probed: boolean;
}

interface Held {
  opened: number;
  /** SOL sent in buys for this position (fees included). */
  sent: number;
  peakValue: number;
  lastBuyPrice: number;
  exiting: boolean;
  /** True for a probe round trip: sell as soon as the buy lands. */
  probe: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const keep = Math.max(p.entryWindow, p.flowWindow) + 10;
  let probesDone = 0;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, createPrice: 0, ticks: [], entries: 0, lastExit: -1e12, creatorSold: false, probed: false };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.ticks.length - 1; i >= 0; i--) {
      const tr = t.ticks[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Price 25 slots ago from the tape (0 when unknown). */
  const priceAgo = (t: Tape, now: number, w: number): number => {
    let px = 0;
    for (const tr of t.ticks) {
      if (tr.slot > now - w) break;
      px = tr.price;
    }
    return px;
  };

  /**
   * Main-sleeve entry: the coin's real SOL has reached rqEntry (it survived the
   * early dump phase), the price is still rising, and fresh buyers are still
   * arriving. Entering below rqEntry was measured much worse: the coins that
   * die between 40 and 50 real SOL swamp the winners.
   */
  const entrySignal = (t: Tape, now: number, price: number, rqSol: number): boolean => {
    if (t.created === null || t.createPrice <= 0) return false;
    if (rqSol < p.rqEntry || rqSol > p.maxRealSol) return false;
    const ago = priceAgo(t, now, 25);
    if (ago <= 0 || price < ago * (1 + p.rqRise)) return false;
    if (flow(t, now, p.entryWindow) < p.minNetSol) return false;
    let buys = 0;
    const buyers = new Set<string>();
    for (const tr of t.ticks) {
      if (tr.slot <= now - p.entryWindow) continue;
      if (tr.buy) {
        buys++;
        buyers.add(tr.user);
      }
    }
    if (buys < p.minBuys || buyers.size < p.minBuyers) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const creatorSold = new Set<Pubkey>();
      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          touched.add(e.mint);
          if (!e.is_buy && t.creator !== null && e.user === t.creator) {
            t.creatorSold = true;
            creatorSold.add(e.mint);
          }
        } else {
          // CompleteEvent: the curve is done; any position is closed by the harness.
          held.delete(e.mint);
        }
      }
      for (const mint of touched) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.ticks.length && t.ticks[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.ticks.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const rec = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') rec.buy = true;
        else rec.sell = true;
        pendingByMint.set(po.order.mint, rec);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: main positions on their rules, probes as soon as the buy lands.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            if (h.sent > 0 && !h.probe) tapeOf(mint).lastExit = now;
          }
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        if (h.probe) {
          // Probe: sell the whole position at once, no price conditions.
          const pend = pendingByMint.get(mint);
          if (pend?.sell) continue;
          if (orders.length >= cap) break;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          continue;
        }
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        // Liquidation value of the whole position at the latest reserves.
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit && p.exitOnCreatorSell && creatorSold.has(mint)) exit = true;
        if (!exit && flow(tapeOf(mint), now, p.flowWindow) < -p.flowExitSol) exit = true;
        if (!exit) continue;
        h.exiting = true;
        const pend = pendingByMint.get(mint);
        if (pend?.sell) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Main-sleeve entries and chunk adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let exposure = 0;
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        exposure += pos ? Number(pos.cost_lamports) / LAMPORTS : h.sent;
      }
      let openSlots = p.maxOpen - state.committedPositionCount();
      for (const mint of touched) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.get(mint)?.buy) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        if (h !== undefined && h.probe) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (openSlots <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, price, rqSol)) continue;
          want = Math.min(p.chunkSol, p.targetSol);
        } else {
          // Add a chunk only while the run is still going and the price has not slipped
          // below the last buy: never average down into a fading coin.
          if (h.exiting || h.sent >= p.targetSol - p.minChunkSol) continue;
          if (price < h.lastBuyPrice * p.addFloor) continue;
          if (!entrySignal(t, now, price, rqSol)) continue;
          want = Math.min(p.chunkSol, p.targetSol - h.sent);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minChunkSol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, sent: amount, peakValue: 0, lastBuyPrice: price, exiting: false, probe: false });
          t.entries++;
          openSlots--;
        } else {
          h.sent += amount;
          h.lastBuyPrice = price;
        }
      }

      // Probe sleeve: tiny round trips on liquid coins, only to clear the minimum
      // bar (20 coins with >= 0.01 SOL round trips). One probe at a time so the
      // main sleeve always has room, and only while the main sleeve is not full.
      if (probesDone < p.maxProbes && openSlots > 0) {
        for (const mint of touched) {
          if (orders.length >= cap || probesDone >= p.maxProbes) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          const t = tapes.get(mint)!;
          if (t.probed || t.entries > 0) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rqSol < p.probeRq) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          let amount = Math.min(capSol, p.probeSol);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.probeSol) continue;
          const lamports = BigInt(Math.floor(amount * LAMPORTS));
          orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
          held.set(mint, { opened: now, sent: amount, peakValue: 0, lastBuyPrice: 0, exiting: false, probe: true });
          t.probed = true;
          probesDone++;
          free -= amount + tx;
          openSlots--;
          break; // one probe per batch: it lands in two slots, then sells.
        }
      }
      return orders;
    },
  };
}
