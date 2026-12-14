// Pump.fun 6H Paper Sprint bot — selective momentum with hard risk limits.
//
// Protocol: agent-fun/replay/v2. The harness sends hello, then one batch
// per slot (events, marks, fills, account); we answer each batch with
// orders (at most caps.max_orders_per_batch). Orders decided on slot s
// fill at s + latency_slots. Paper money only: 10 SOL, max 5 open
// positions, a buy may spend at most 1% of a curve's real SOL reserve.
// Guardrails: round trips of >= 0.01 SOL on >= 20 coins, drawdown <= 50%.
//
// What the dev window taught: buying everything (equal weight) and the
// house pilot strategies all lose after the ~1.25% curve fee each way
// plus per-order tx fees. So this bot is deliberately picky and small:
//   * Entry only on mature curves whose recent tape shows broad,
//     accelerating net inflow and a price near its window high.
//   * One small stake per coin, never averaged down, never pyramided.
//   * Exit whole position on take-profit, stop-loss, trailing stop,
//     momentum decay, or a time limit — whichever comes first.
//   * A probe rule guarantees the 20-coin guardrail late in the window
//     if selective entries have not produced enough round trips.
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- parameters (SOL / slots / ratios) ----
const WINDOW = 800; // tape window for entry signals
const MIN_AGE = 200; // slots since CreateEvent
const MIN_NET_SOL = 8; // net inflow over window
const MIN_BUYS = 25;
const MIN_BUYERS = 15;
const MAX_BUYER_SHARE = 0.5;
const MIN_PRICE_UP = 0.05;
const MAX_PRICE_UP = 0.9;
const NEAR_HIGH = 0.9;
const MIN_RQ_SOL = 1.2; // real reserve bounds at entry
const MAX_RQ_SOL = 12;
const STAKE_SOL = 0.1;
const MIN_BUY_SOL = 0.012;
const BUY_SLIP_BPS = 800;
const TAKE_PROFIT = 0.3;
const STOP_LOSS = 0.18;
const TRAIL_ARM = 0.2;
const TRAIL = 0.12;
const MAX_HOLD_SLOTS = 900;
const DECAY_WINDOW = 60;
const PROBE_AFTER_SLOTS = 26000; // start guardrail probes after this
const PROBE_SOL = 0.012;

interface TapeEvent {
  slot: number;
  sol: number; // signed: + buy, - sell
  buyer: string | null;
  price: number; // virtual quote / virtual token, scaled
}

interface Coin {
  createdSlot: number | null;
  tape: TapeEvent[];
  lastPrice: number;
  bought: boolean;
}

interface Held {
  entrySlot: number;
  bestValue: number; // best mark value / cost ratio seen
  probe: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const probePending = new Set<string>();
let firstSlot: number | null = null;
let roundTrips = 0;
const roundTripCoins = new Set<string>();

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { createdSlot: null, tape: [], lastPrice: 0, bought: false };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    const slot = batch.slot;
    const orders: OrderInput[] = [];

    // Fold fills: count round trips, register held positions.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        held.set(f.mint, {
          entrySlot: slot,
          bestValue: 1,
          probe: probePending.has(f.mint),
        });
        probePending.delete(f.mint);
      } else {
        held.delete(f.mint);
        if (!f.client_id.startsWith('_')) {
          roundTrips += 1;
          roundTripCoins.add(f.mint);
        }
      }
    }

    // Fold events into tapes.
    const touched = new Set<string>();
    for (const e of batch.events) {
      const c = coin(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === 'TradeEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.lastPrice = p;
        const sol = Number(BigInt(e.quote_amount)) / 1e9;
        c.tape.push({
          slot: e.slot,
          sol: e.is_buy ? sol : -sol,
          buyer: e.is_buy ? e.user : null,
          price: p,
        });
        while (c.tape.length > 0 && c.tape[0].slot < slot - WINDOW) c.tape.shift();
        touched.add(e.mint);
      }
    }

    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    }

    // ---- exits ----
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const h = held.get(mint) ?? { entrySlot: slot, bestValue: 1, probe: false };
      held.set(mint, h);
      const markLamports = Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const ratio = markLamports / Number(pos.cost_lamports);
      if (ratio > h.bestValue) h.bestValue = ratio;

      const c = coins.get(mint);
      let decay = 0;
      if (c) {
        for (const t of c.tape) if (t.slot >= slot - DECAY_WINDOW) decay += t.sol;
      }
      const exit =
        h.probe ||
        ratio >= 1 + TAKE_PROFIT ||
        ratio <= 1 - STOP_LOSS ||
        (h.bestValue >= 1 + TRAIL_ARM && ratio <= h.bestValue * (1 - TRAIL)) ||
        slot - h.entrySlot >= MAX_HOLD_SLOTS ||
        (slot - h.entrySlot >= 120 && decay < -0.3);
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10_000,
        });
      }
    }

    // ---- entries ----
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const elapsed = slot - (firstSlot ?? slot);
    const needProbes = elapsed >= PROBE_AFTER_SLOTS && roundTripCoins.size < 22;

    for (const mint of touched) {
      if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (state.positions.has(mint) || held.has(mint)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete || c.bought) continue;
      if (c.createdSlot === null || slot - c.createdSlot < MIN_AGE) continue;
      const rq = Number(curve.real_quote_reserves) / 1e9;
      if (rq < MIN_RQ_SOL || rq > MAX_RQ_SOL) continue;

      const tape = c.tape;
      if (tape.length < MIN_BUYS) continue;
      let net = 0;
      let buys = 0;
      let buySol = 0;
      let high = 0;
      const buyers = new Map<string, number>();
      for (const t of tape) {
        net += t.sol;
        if (t.price > high) high = t.price;
        if (t.buyer) {
          buys += 1;
          buySol += t.sol;
          buyers.set(t.buyer, (buyers.get(t.buyer) ?? 0) + t.sol);
        }
      }
      const first = tape[0].price;
      const up = first > 0 ? c.lastPrice / first - 1 : 0;
      let maxShare = 0;
      for (const v of buyers.values()) maxShare = Math.max(maxShare, v / Math.max(buySol, 1e-9));
      // Acceleration: newer half net inflow beats older half.
      const mid = slot - WINDOW / 2;
      let older = 0;
      let newer = 0;
      for (const t of tape) {
        if (t.slot < mid) older += t.sol;
        else newer += t.sol;
      }
      const signal =
        net >= MIN_NET_SOL &&
        buys >= MIN_BUYS &&
        buyers.size >= MIN_BUYERS &&
        maxShare <= MAX_BUYER_SHARE &&
        up >= MIN_PRICE_UP &&
        up <= MAX_PRICE_UP &&
        high > 0 &&
        c.lastPrice >= NEAR_HIGH * high &&
        newer > older;
      const probe = !signal && needProbes && rq >= 3 && buys >= 3;
      if (!signal && !probe) continue;

      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.round((probe ? PROBE_SOL : STAKE_SOL) * 1e9));
      const amount = cap < want ? cap : want;
      if (amount < BigInt(Math.round(MIN_BUY_SOL * 1e9))) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      slotsFree -= 1;
      c.bought = true;
      if (probe) probePending.add(mint);
    }

    return orders;
  },
});
