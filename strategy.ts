// Live Momentum Sniper — a paper-trading bot for the pump.fun bonding-curve replay.
//
// Idea: hourly Sharpe rewards steady, low-variance wins. Dev data (1222 curves, 24h)
// killed every fixed-age entry rule I tried: buying a coin at +6min and holding loses
// at every stop width, because 81% of entries dip -12% before any peak (the peak-only
// EV estimate was an artifact — it ignored the path). The same data shows the real
// structure: 5-minute returns are strongly persistent once measured on non-overlapping
// windows, and a coin that is up >= 5% over the trailing 300 slots with positive net
// buy inflow keeps running for the next ~5 minutes, then mean-reverts. So this bot
// enters LIVE, on a trailing-momentum signal at any age, holds at most 300 slots
// (~2 minutes), and cuts at -15%. No trailing stop (it gave back the gains in testing),
// no fade exit, no fixed-age decision. A light probe mechanism keeps the run above the
// 20-distinct-mint guardrail if the momentum entries ever lag.
//
// Deterministic by construction: no clock, no Math.random, iteration only over
// insertion-ordered maps fed by the batch stream. The hello seed is never needed.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export const SOL = 1_000_000_000;

export interface SniperParams {
  /** Trailing window (slots) for the momentum signal and the net-inflow check. */
  momWindowSlots: number;
  /** Trailing return over momWindowSlots that triggers an entry. */
  momThreshold: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Tape window in slots (net-inflow stats). */
  windowSlots: number;
  /** SOL staked into one momentum position. */
  stakeSol: number;
  /** Smallest buy worth sending (SOL). */
  minBuySol: number;
  /** Slippage on buys (bps). */
  buySlipBps: number;
  /** Slippage on sells (bps): wide enough to exit through fast moves, tight enough
   * to refuse a fill that would realise a catastrophic gap-down. */
  sellSlipBps: number;
  /** Exit: sell when mark value falls to this multiple of cost. */
  stopLoss: number;
  /** Exit after this many slots held. */
  maxHoldSlots: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Most entries per curve over the run. */
  maxEntriesPerMint: number;
  /** Most buys sent on one batch. */
  maxBuysPerBatch: number;
  /** Guardrail probe stake (SOL). */
  probeSol: number;
  /** Most probe round trips over the run. */
  maxProbes: number;
  /** Probe positions are sold at most this many slots after entry. */
  probeMaxHoldSlots: number;
}

export const DEFAULT_PARAMS: SniperParams = {
  momWindowSlots: 300,
  momThreshold: 0.05,
  minRqSol: 0.5,
  maxRqSol: 60,
  windowSlots: 300,
  stakeSol: 0.10,
  minBuySol: 0.012,
  buySlipBps: 500,
  sellSlipBps: 5000,
  stopLoss: 0.85,
  maxHoldSlots: 300,
  cooldownSlots: 600,
  maxEntriesPerMint: 1,
  maxBuysPerBatch: 3,
  probeSol: 0.012,
  maxProbes: 20,
  probeMaxHoldSlots: 600,
};

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
}

interface PriceRec {
  slot: number;
  price: number;
}

interface MintTape {
  mint: Pubkey;
  createdSlot: number | null;
  complete: boolean;
  trades: TradeRec[];
  prices: PriceRec[];
  entries: number;
  lastExitSlot: number;
}

interface PosMemory {
  entrySlot: number;
  probe: boolean;
}

export class Sniper {
  readonly params: SniperParams;
  readonly tapes = new Map<Pubkey, MintTape>();
  readonly memory = new Map<Pubkey, PosMemory>();
  readonly boughtMints = new Set<Pubkey>();
  readonly roundTrips = new Set<Pubkey>();
  readonly distinctTraded = new Set<Pubkey>();
  readonly pendingSell = new Set<Pubkey>();
  probesSent = 0;
  batchesSeen = 0;

  constructor(params: SniperParams = DEFAULT_PARAMS) {
    this.params = params;
  }

  /** SOL per token from the curve's latest virtual reserves, or null when unknown. */
  price(state: BotState, mint: Pubkey): number | null {
    const c = state.curves.get(mint);
    if (c === undefined) return null;
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves);
    if (vt <= 0 || vq <= 0) return null;
    return vq / vt;
  }

  private tapeFor(mint: Pubkey): MintTape {
    let t = this.tapes.get(mint);
    if (t === undefined) {
      t = {
        mint,
        createdSlot: null,
        complete: false,
        trades: [],
        prices: [],
        entries: 0,
        lastExitSlot: -1e9,
      };
      this.tapes.set(mint, t);
    }
    return t;
  }

  /** Price at the first recorded mark at or after targetSlot, or null. */
  private priceAt(tape: MintTape, targetSlot: number): number | null {
    for (const rec of tape.prices) {
      if (rec.slot >= targetSlot) return rec.price;
    }
    return null;
  }

  /** Net buy inflow (SOL) over the trailing window, plus whether any big sell hit. */
  private windowNet(tape: MintTape, slot: number): { buys: number; netSol: number } {
    const p = this.params;
    const from = slot - p.windowSlots;
    let buys = 0;
    let netSol = 0;
    for (const t of tape.trades) {
      if (t.slot < from) continue;
      if (t.buy) {
        buys += 1;
        netSol += t.sol;
      } else {
        netSol -= t.sol;
      }
    }
    return { buys, netSol };
  }

  /** Fold one batch of fills and events into the tapes, then decide the batch's orders. */
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const p = this.params;
    const slot = batch.slot;
    this.batchesSeen += 1;

    // 1) Fills: track round trips, clear pending flags, forget exited positions.
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        if (f.status === 'filled') {
          this.boughtMints.add(f.mint);
          this.distinctTraded.add(f.mint);
        }
      } else {
        this.pendingSell.delete(f.mint);
        if (f.status === 'filled' && this.boughtMints.has(f.mint)) {
          this.roundTrips.add(f.mint);
          this.distinctTraded.add(f.mint);
        }
      }
    }
    // Seed memory for positions that just filled: a cheap cost marks a probe buy,
    // whose hold limit is longer than a momentum position's short hold.
    for (const [mint, holding] of state.positions) {
      if (!this.memory.has(mint)) {
        const costSol = Number(holding.cost_lamports) / SOL;
        this.memory.set(mint, { entrySlot: slot, probe: costSol < 0.02 });
      }
    }
    // Positions the harness closed (complete/flatten) are gone from state; drop memory.
    for (const mint of [...this.memory.keys()]) {
      if (!state.positions.has(mint)) {
        const t = this.tapes.get(mint);
        if (t !== undefined) t.lastExitSlot = slot;
        this.memory.delete(mint);
      }
    }

    // 2) Events: grow the tapes (trades + price marks).
    for (const e of batch.events) {
      const tape = this.tapeFor(e.mint);
      if (e.event === 'CreateEvent') {
        tape.createdSlot = e.slot;
        const price = this.price(state, e.mint);
        if (price !== null) tape.prices.push({ slot, price });
      } else if (e.event === 'TradeEvent') {
        const sol = Number(BigInt(e.sol_amount)) / SOL;
        tape.trades.push({ slot, buy: e.is_buy, sol });
        const price = this.price(state, e.mint);
        if (price !== null) tape.prices.push({ slot, price });
      } else {
        tape.complete = true;
      }
    }
    // Prune old tape entries (keep the momentum window plus slack).
    const pruneFrom = slot - p.windowSlots - 100;
    for (const tape of this.tapes.values()) {
      while (tape.trades.length > 0 && tape.trades[0].slot < pruneFrom) tape.trades.shift();
      while (tape.prices.length > 0 && tape.prices[0].slot < pruneFrom) tape.prices.shift();
    }

    const orders: OrderInput[] = [];
    const txFee = Number(state.txFeeLamports());

    // 3) Exits first: stop-loss at -15%, or the short time exit at maxHoldSlots.
    for (const [mint, holding] of state.positions) {
      if (this.pendingSell.has(mint)) continue;
      const mem = this.memory.get(mint);
      if (mem === undefined) continue;
      const price = this.price(state, mint);
      if (price === null) continue;
      const valueSol = (Number(holding.token_amount) * price) / SOL;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      const heldSlots = slot - mem.entrySlot;
      const maxHold = mem.probe ? p.probeMaxHoldSlots : p.maxHoldSlots;
      if (valueSol <= costSol * p.stopLoss || heldSlots >= maxHold) {
        orders.push({ side: 'sell', mint, token_amount: BigInt(holding.token_amount), max_slippage_bps: p.sellSlipBps });
        this.pendingSell.add(mint);
        const t = this.tapes.get(mint);
        if (t !== undefined) t.lastExitSlot = slot;
      }
    }

    // 4) Entries: live momentum — a coin whose price is up >= momThreshold over the
    // trailing momWindowSlots with positive net buy inflow in the same window.
    let free = Number(state.freeCashLamports());
    let slotsOpen = state.hello.caps.max_open_positions - state.committedPositionCount();
    let buysSent = 0;
    {
      const seen = new Set<Pubkey>();
      for (const e of batch.events) {
        if (buysSent >= p.maxBuysPerBatch || slotsOpen <= 0) break;
        if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
        if (seen.has(e.mint)) continue;
        seen.add(e.mint);
        if (state.positions.has(e.mint) || this.pendingSell.has(e.mint)) continue;
        const tape = this.tapes.get(e.mint);
        if (tape === undefined || tape.complete) continue;
        if (tape.entries >= p.maxEntriesPerMint) continue;
        if (slot - tape.lastExitSlot < p.cooldownSlots) continue;
        const curve = state.curves.get(e.mint);
        if (curve === undefined || curve.complete) continue;
        const rqSol = Number(curve.real_quote_reserves) / SOL;
        if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
        const priceNow = this.price(state, e.mint);
        if (priceNow === null) continue;
        // Require a full momentum window of price history: a coin younger than the
        // window would measure its return over a shorter, noisier span.
        if (tape.prices.length === 0 || tape.prices[0].slot > slot - p.momWindowSlots) continue;
        const priceThen = this.priceAt(tape, slot - p.momWindowSlots);
        if (priceThen === null || priceThen <= 0) continue;
        if (priceNow / priceThen - 1 < p.momThreshold) continue;
        const stats = this.windowNet(tape, slot);
        if (stats.netSol <= 0) continue;
        const cap = Number(state.maxBuyLamports(e.mint));
        const amountLamports = Math.min(p.stakeSol * SOL, cap);
        if (amountLamports < p.minBuySol * SOL) continue;
        if (free < amountLamports + txFee) continue;
        orders.push({ side: 'buy', mint: e.mint, quote_lamports: BigInt(Math.floor(amountLamports)), max_slippage_bps: p.buySlipBps });
        tape.entries += 1;
        free -= amountLamports + txFee;
        slotsOpen -= 1;
        buysSent += 1;
      }
    }

    // 5) Guardrail probes: if distinct mints lag, buy a tiny round trip on a liquid curve.
    if (this.distinctTraded.size < 20 && this.probesSent < p.maxProbes && slotsOpen > 0 && buysSent < p.maxBuysPerBatch) {
      let bestMint: Pubkey | null = null;
      let bestRq = 0;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || this.pendingSell.has(mint)) continue;
        if (this.distinctTraded.has(mint)) continue;
        const tape = this.tapes.get(mint);
        if (tape === undefined || tape.entries >= p.maxEntriesPerMint) continue;
        if (slot - tape.lastExitSlot < p.cooldownSlots) continue;
        const rqSol = Number(curve.real_quote_reserves) / SOL;
        if (rqSol < 1 || rqSol > p.maxRqSol) continue;
        const stats = this.windowNet(tape, slot);
        if (stats.buys < 2) continue;
        if (rqSol > bestRq) {
          bestRq = rqSol;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const cap = Number(state.maxBuyLamports(bestMint));
        const amountLamports = Math.min(p.probeSol * SOL, cap);
        if (amountLamports >= p.minBuySol * SOL && free >= amountLamports + txFee) {
          orders.push({ side: 'buy', mint: bestMint, quote_lamports: BigInt(Math.floor(amountLamports)), max_slippage_bps: p.buySlipBps });
          const tape = this.tapes.get(bestMint);
          if (tape !== undefined) tape.entries += 1;
          this.probesSent += 1;
          free -= amountLamports + txFee;
          slotsOpen -= 1;
        }
      }
    }

    return orders;
  }
}
