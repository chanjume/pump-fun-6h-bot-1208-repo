// Pump.fun 6H paper bot: momentum breakout + dip mean-reversion, with a pacing guardrail.
//
// The replay hands us one batch per slot: Create/Trade/Complete events on SOL-quoted
// bonding curves, plus our own fills and the account. Everything below is a pure
// function of that stream: no clock, no randomness, no I/O, so the two graded
// executions produce byte-identical action logs.
//
// Two entry arms, both small-first and both with hard exits:
//
//   MOMENTUM (120-slot breakout): a curve that is past its first minute of life,
//   holds 1-80 SOL of real reserve, rose 45-80% over the last 120 slots on real
//   buy flow (net >= 4 SOL, >= 4 buys from >= 6 distinct wallets), sits within
//   2% of its window high, and whose inflow is accelerating (newer half at least
//   1.5x the older half). The tape must end on a buy with no net selling in the
//   last 10 slots. One buy of 0.05 SOL per coin, no pyramiding: in this market
//   adds into strength only compound the losses. The creator must not have sold.
//   Exits are fast: stop -7%, take-profit +15%, trailing -15% from the peak
//   once +10% up, max hold 200 slots (~80 seconds).
//
//   DIP (mean reversion, strict): a curve 30-45% below its 250-slot high, holding
//   ≥ 3 SOL, whose last 6 trades are at least half buys with the most recent
//   trade a buy. Tranches of 0.05 SOL up to 0.15 SOL. DISABLED (DIP_ENABLED =
//   false): backtests showed the dip arm losing money on this window, so only
//   the momentum arm and the probes trade.
//
// Exits (whole position, first trigger wins): stop-loss -7% vs cost (momentum)
// / -10% (dip), trailing stop -15% from the peak once +10% up, take-profit +15%
// (momentum) / +20% (dip), max hold 200 / 300 slots, fade-out when net flow
// over 15 slots drops below -1 SOL, any single sell >= 2 SOL, or a creator sell.
//
// Guardrails: at most 5 open positions (the harness cap), at most 5 SOL of cost
// across all positions, never more than 0.60 SOL in one coin, 3 entries max per
// coin, 150-slot cooldown after an exit. A round trip needs a buy of at least
// 0.01 SOL to count, so no order is ever smaller than that.
//
// PACING: the competition needs a round trip of >= 0.01 SOL on at least 20 coins
// and max drawdown <= 50%. Momentum + dip entries alone may not get there on a
// quiet window, so when our own fills/coins lag a straight-line pace toward
// 30 coins / 90 fills over 6 hours of block time, we open one tiny probe round
// trip at a time (buy 0.02 SOL of a liquid traded curve, sell it whole as soon
// as the buy lands). Probes cost roughly their fees; they are insurance, not
// the profit engine.
//
// Fees shape every size here: each order pays 105,000 lamports of tx fees plus
// ~1.25% of curve fees, so a 0.02 SOL probe round trip costs ~5% of its size and
// a momentum trade needs a real move to clear its costs. That is why entries
// demand accelerating flow and exits cut losers fast instead of averaging down.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAM = 1_000_000_000;
const CURVE_FEE = 0.0125; // ~1.25% taken by the curve on each side
const TX_SOL = 105_000 / LAM; // base + priority fee per order, in SOL

// --- momentum arm -----------------------------------------------------------
const MOM_WINDOW = 120;
const MOM_MIN_AGE = 100;
const MOM_MIN_RQ = 1;
const MOM_MAX_RQ = 80;
const MOM_MIN_UP = 0.45;
const MOM_MAX_UP = 0.8;
const MOM_MIN_NET = 4.0;
const MOM_MIN_BUYS = 4;
const MOM_MIN_BUYERS = 6;
const MOM_NEAR_HIGH = 0.98;
const MOM_INITIAL = 0.05;
const MOM_ADD = 0.15;
const MOM_MAX_PER_COIN = 0.6;
const MOM_TAKE_PROFIT = 0.15;
const MOM_STOP_LOSS = 0.07;
const MOM_MAX_HOLD = 200;
const MOM_PYRAMID = false;

// --- dip arm ----------------------------------------------------------------
const DIP_ENABLED = false;
const DIP_HIGH_WINDOW = 250;
const DIP_MIN_DD = 0.3;
const DIP_MAX_DD = 0.45;
const DIP_MIN_RQ = 3;
const DIP_TRANCHE = 0.05;
const DIP_MAX_PER_COIN = 0.15;
const DIP_TAKE_PROFIT = 0.2;
const DIP_STOP_LOSS = 0.1;
const DIP_MAX_HOLD = 300;

// --- shared -----------------------------------------------------------------
const TRAIL_ARM = 0.1;
const TRAIL_DROP = 0.15;
const FADE_WINDOW = 15;
const FADE_NET = -1;
const BIG_SELL_SOL = 2;
const COOLDOWN = 150;
const MAX_ENTRIES_PER_COIN = 3;
const MAX_EXPOSURE_SOL = 5;
const MAX_MAIN_OPEN = 4; // one slot kept free so a probe can always open
const BUY_SLIP_BPS = 1500;
const SELL_SLIP_BPS = 10_000;
const MIN_BUY_SOL = 0.01;

// --- pacing guardrail -------------------------------------------------------
const PACE_SECS = 21_600; // 6 hours of block time
const TARGET_COINS = 30;
const TARGET_FILLS = 90;
const PROBE_SOL = 0.02;
const MAX_PROBES_OPEN = 1;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string;
  creatorSold: boolean;
  ticks: Tick[];
  entries: number;
  lastExit: number;
}

interface Held {
  arm: 'mom' | 'dip';
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastBuyPrice: number;
  lastValue: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight: false while the buy is pending, true once selling. */
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

const tapeOf = (mint: Pubkey): Tape => {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, creator: '', creatorSold: false, ticks: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
};

/** Liquidation value of `tokens` on a curve with these reserves, in SOL, fees deducted. */
const valueOf = (tokens: number, vq: number, vt: number): number => {
  if (tokens <= 0 || vt <= 0) return 0;
  return ((tokens * vq) / (vt + tokens) / LAM) * (1 - CURVE_FEE) - TX_SOL;
};

/** Net SOL flow (buys minus sells) over the last `w` slots of a tape. */
const flow = (t: Tape, now: number, w: number): number => {
  let net = 0;
  for (let i = t.ticks.length - 1; i >= 0; i--) {
    const tr = t.ticks[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
};

/** Momentum breakout signal over the last MOM_WINDOW slots. */
const momentumSignal = (t: Tape, now: number, rqSol: number): boolean => {
  if (rqSol < MOM_MIN_RQ || rqSol > MOM_MAX_RQ) return false;
  if (t.created === null || now - t.created < MOM_MIN_AGE) return false;
  if (t.creatorSold) return false;
  const from = now - MOM_WINDOW;
  const mid = now - MOM_WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  let lastBuy = false;
  const byUser = new Map<string, number>();
  for (const tr of t.ticks) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
      if (tr.sol >= BIG_SELL_SOL) return false; // a whale just dumped: not a breakout
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
    lastBuy = tr.buy;
  }
  if (buys < MOM_MIN_BUYS || byUser.size < MOM_MIN_BUYERS) return false;
  if (buySol - sellSol < MOM_MIN_NET) return false;
  if (startPrice <= 0 || last <= 0) return false;
  const up = last / startPrice - 1;
  if (up < MOM_MIN_UP || up > MOM_MAX_UP) return false;
  if (last < high * MOM_NEAR_HIGH) return false;
  if (netNew <= 0 || netNew < 1.5 * netOld) return false; // inflow must be accelerating
  if (!lastBuy) return false; // the tape must end on a buy, not a sell
  if (flow(t, now, 10) <= 0) return false; // no net selling in the last 10 slots
  return true;
};

/** Dip mean-reversion signal: deep pullback from the 250-slot high, being bought. */
const dipSignal = (t: Tape, now: number, rqSol: number): boolean => {
  if (rqSol < DIP_MIN_RQ) return false;
  if (t.created === null || now - t.created < MOM_MIN_AGE) return false;
  if (t.creatorSold) return false;
  let high = 0;
  let last = 0;
  for (const tr of t.ticks) {
    if (tr.slot <= now - DIP_HIGH_WINDOW) continue;
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (high <= 0 || last <= 0) return false;
  const dd = 1 - last / high;
  if (dd < DIP_MIN_DD || dd > DIP_MAX_DD) return false;
  const recent = t.ticks.slice(-6);
  if (recent.length < 6) return false;
  let buys = 0;
  let net = 0;
  for (const tr of recent) {
    if (tr.buy) buys++;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  if (buys < 3 || !recent[recent.length - 1]!.buy) return false;
  if (net < 0) return false;
  return true;
};

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const bigSell = new Set<Pubkey>();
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
        const t = tapeOf(e.mint);
        t.created = e.slot;
        t.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAM;
        t.ticks.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
        if (!e.is_buy && sol >= BIG_SELL_SOL) bigSell.add(e.mint);
        if (!e.is_buy && t.creator !== '' && e.user === t.creator) t.creatorSold = true;
      }
    }
    // Prune tapes to the longest lookback we use (250 slots) plus a margin.
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.ticks.length && t.ticks[cut]!.slot <= now - 300) cut++;
      if (cut > 0) t.ticks.splice(0, cut);
    }

    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }
    const hasPendingSell = (mint: Pubkey): boolean => {
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') return true;
      }
      return false;
    };

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAM;
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

    // --- exits first ---------------------------------------------------------
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const tokens = Number(pos.token_amount);
      const value = valueOf(tokens, vq, vt);
      const cost = Number(pos.cost_lamports) / LAM;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      const t = tapeOf(mint);
      const stopLoss = h.arm === 'mom' ? MOM_STOP_LOSS : DIP_STOP_LOSS;
      const takeProfit = h.arm === 'mom' ? MOM_TAKE_PROFIT : DIP_TAKE_PROFIT;
      const maxHold = h.arm === 'mom' ? MOM_MAX_HOLD : DIP_MAX_HOLD;
      let exit = h.exiting;
      if (!exit && value < cost * (1 - stopLoss)) exit = true;
      if (!exit && value >= cost * (1 + takeProfit)) exit = true;
      if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL_DROP)) exit = true;
      if (!exit && flow(t, now, FADE_WINDOW) < FADE_NET) exit = true;
      if (!exit && (bigSell.has(mint) || t.creatorSold)) exit = true;
      if (!exit && now - h.opened > maxHold) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (hasPendingSell(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
    }

    // --- probe round trips: sell the probe whole as soon as its buy lands ----
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      if (!selling) probes.set(mint, true);
    }

    // --- entries and pyramid adds -------------------------------------------
    let free = Number(state.freeCashLamports()) / LAM;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = MAX_MAIN_OPEN - held.size;
    let exposure = 0;
    for (const h of held.values()) exposure += h.invested;

    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const rqSol = Number(curve.real_quote_reserves) / LAM;
      let want: number;
      let arm: 'mom' | 'dip';
      if (h === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= MAX_ENTRIES_PER_COIN || now - t.lastExit < COOLDOWN) continue;
        if (momentumSignal(t, now, rqSol)) {
          arm = 'mom';
          want = MOM_INITIAL;
        } else if (DIP_ENABLED && dipSignal(t, now, rqSol)) {
          arm = 'dip';
          want = DIP_TRANCHE;
        } else {
          continue;
        }
      } else {
        // Pyramid into strength only, momentum arm only: price at/above the last
        // buy's decision price, position not underwater, flow still positive.
        if (!MOM_PYRAMID || h.arm !== 'mom' || h.exiting || !h.filled || h.invested >= MOM_MAX_PER_COIN - MIN_BUY_SOL) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price < h.lastBuyPrice) continue;
        if (h.lastValue < Number(pos.cost_lamports) / LAM) continue;
        if (flow(t, now, MOM_WINDOW) < MOM_MIN_NET) continue;
        if (rqSol > MOM_MAX_RQ) continue;
        arm = 'mom';
        want = Math.min(MOM_ADD, MOM_MAX_PER_COIN - h.invested);
      }
      const capSol = Number(state.maxBuyLamports(mint)) / LAM;
      let amount = Math.min(capSol, want, MAX_EXPOSURE_SOL - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < MIN_BUY_SOL) continue;
      const lamports = BigInt(Math.floor(amount * LAM));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      exposure += amount;
      if (h === undefined) {
        held.set(mint, {
          arm,
          opened: now,
          peakValue: 0,
          invested: amount,
          exiting: false,
          filled: false,
          lastBuyPrice: price,
          lastValue: 0,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      } else {
        h.invested += amount;
        h.lastBuyPrice = price;
      }
    }

    // --- pacing guardrail: open a probe when fills/coins lag the pace --------
    if (probes.size < MAX_PROBES_OPEN && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
      const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
      const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
      if (needCoins || needFills) {
        const minRq = (PROBE_SOL * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= MAX_PROBES_OPEN) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAM < minRq * 1.5) continue;
          if (free < PROBE_SOL + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE_SOL * LAM)), max_slippage_bps: BUY_SLIP_BPS });
          probes.set(mint, false);
          free -= PROBE_SOL + tx;
        }
      }
    }
    return orders;
  },
});
