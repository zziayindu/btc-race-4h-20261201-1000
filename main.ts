// BTC scalp race bot — btc-race-4h-20261201-1000
//
// Long-only ladder on 1-minute cbBTC bars. The bot holds its position as a
// stack of $100 slices and steers the stack toward a target that depends on
// where the price sits against an anchor (the first close, re-anchored every
// 240 bars so each 4-hour stretch starts from its own level):
//
//   - centre 6 slices at the anchor; one more slice per 12 bps below it,
//     one fewer per 30 bps above it; clamped to 0..10 slices. Buying dips
//     faster than selling rips keeps the bot invested through rallies while
//     still banking slices near the top.
//   - at most 1 order per bar, every order capped at 100 bps of slippage
//     from the latest close (a 1-minute move has never been near that).
//
// When the ladder saturates (target 0 or 10) and no fill has landed for 12
// bars, a flat or steadily trending window would strand the bot below the
// 20-trade guardrail, so it opens a 1-slice scalp in the direction the
// saturation points (buy when empty, sell one slice when full) and exits it
// at +20 bps or after 8 bars, whichever comes first. The scalp slice is kept
// out of the ladder's own slice count, so the ladder never fights it.
//
// Why this shape: on the dev window, trend-following and EMA rules lose to
// 1-minute noise plus the 1-bar fill latency and the ~13 bps round-trip
// cost, while buy-and-hold makes money but only trades once and fails the
// guardrail. The ladder is the only shape found that is both profitable on
// the dev window and busy in every 4-hour block of it.
//
// Deterministic: no clock, no randomness, no network, no files — every
// decision is a pure function of the bars seen so far.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// One slice, in quote units (USDC, 6 decimals): $100, the minimum buy.
const SLICE = 100_000_000n;
const CENTRE = 6;
const MAX_SLICES = 10;
const BUY_STEP_BPS = 12;
const SELL_STEP_BPS = 30;
const MAX_SLIPPAGE_BPS = 100;
const REANCHOR_BARS = 240;
const SCALP_IDLE_BARS = 12;
const SCALP_TP_BPS = 20;
const SCALP_TIMEOUT_BARS = 8;

// How many whole slices a quantity is worth at a price.
function slicesOf(state: BarsState, qty: bigint, price: bigint): bigint {
  if (qty <= 0n) return 0n;
  return state.value(SYMBOL, qty, price) / SLICE;
}

// The quantity of one slice at a price, rounded up so a sell of it is
// always worth at least $100 at the latest close (plus two base units of
// margin against truncation), in the symbol's qty units.
function qtyForSlice(state: BarsState, price: bigint): bigint {
  const sym = state.symbols.get(SYMBOL)!;
  const quoteScale = state.hello.capital.quote_scale;
  const num = SLICE * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = price * 10n ** BigInt(quoteScale);
  return (num + den - 1n) / den + 2n;
}

// Target slices for a price against the anchor.
function targetSlices(price: bigint, anchor: bigint): number {
  let t: number;
  if (price <= anchor) {
    const d = Number(((anchor - price) * 10_000n) / anchor);
    t = CENTRE + Math.floor(d / BUY_STEP_BPS);
  } else {
    const d = Number(((price - anchor) * 10_000n) / anchor);
    t = CENTRE - Math.floor(d / SELL_STEP_BPS);
  }
  if (t < 0) return 0;
  if (t > MAX_SLICES) return MAX_SLICES;
  return t;
}

let anchor: bigint | null = null;
let anchorSeq = 0;
// Seq of the bar whose fills last landed; far in the past before any fill.
let lastTradeSeq = -1_000_000;
// Open scalp: +1 long (bought a slice past the ladder), -1 short (sold one
// early), 0 none. The scalp slice is excluded from the ladder's count.
let scalpDir = 0;
let scalpEntry = 0n;
let scalpAge = 0;

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const price = state.close(SYMBOL);
    if (price === null) return [];
    const held = state.positions.get(SYMBOL)?.qty ?? 0n;

    // Reconcile the previous bar's fills: a filled order refreshes the
    // idle clock; a rejected scalp exit abandons the scalp (its slice just
    // becomes ladder inventory again) instead of jamming the bot.
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        lastTradeSeq = state.seq;
      } else if (f.client_id.startsWith('sx')) {
        scalpDir = 0;
      }
    }

    if (anchor === null) {
      anchor = price;
      anchorSeq = state.seq;
    } else if (state.seq - anchorSeq >= REANCHOR_BARS) {
      anchor = price;
      anchorSeq = state.seq;
    }

    const orders: OrderInput[] = [];
    const tag = `b${state.seq}`;

    if (scalpDir !== 0) scalpAge += 1;

    // --- Scalp exit: take profit, or time out. When the exit leg is placed
    // it owns the bar; when it cannot be placed (no cash for the buy-back,
    // nothing left to sell) the scalp is abandoned and the ladder runs
    // instead, so the bot never idles on an unplaceable exit.
    let exitPlaced = false;
    if (scalpDir === 1) {
      const takeProfit = price >= (scalpEntry * BigInt(10_000 + SCALP_TP_BPS)) / 10_000n;
      if (takeProfit || scalpAge >= SCALP_TIMEOUT_BARS) {
        const q = qtyForSlice(state, price);
        const sellQty = q > held ? held : q;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `sx${tag}` });
          exitPlaced = true;
        }
        scalpDir = 0;
      }
    } else if (scalpDir === -1) {
      const takeProfit = price <= (scalpEntry * BigInt(10_000 - SCALP_TP_BPS)) / 10_000n;
      if (takeProfit || scalpAge >= SCALP_TIMEOUT_BARS) {
        if (state.cash >= SLICE) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `sx${tag}` });
          exitPlaced = true;
        }
        scalpDir = 0;
      }
    }
    if (exitPlaced) return orders;

    // --- Ladder, with the scalp slice excluded from its count.
    const target = targetSlices(price, anchor);
    const oneSliceQty = qtyForSlice(state, price);
    let ladderQty = held;
    if (scalpDir === 1) ladderQty -= oneSliceQty;
    else if (scalpDir === -1) ladderQty += oneSliceQty;
    if (ladderQty < 0n) ladderQty = 0n;
    const curSlices = Number(slicesOf(state, ladderQty, price));
    const idle = state.seq - lastTradeSeq;

    // --- Scalp open: saturated and idle, so the window would otherwise go
    // quiet. One slice only, and this leg owns the bar.
    const saturated = target === 0 || target === MAX_SLICES;
    if (scalpDir === 0 && saturated && idle >= SCALP_IDLE_BARS) {
      if (target === 0 && state.cash >= SLICE) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `so${tag}` });
        scalpDir = 1;
        scalpEntry = price;
        scalpAge = 0;
        return orders;
      }
      if (target === MAX_SLICES && curSlices >= 1 && held >= oneSliceQty) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: oneSliceQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `so${tag}` });
        scalpDir = -1;
        scalpEntry = price;
        scalpAge = 0;
        return orders;
      }
    }

    // --- Move one slice toward the target.
    const diff = target - curSlices;
    if (diff > 0) {
      if (state.cash >= SLICE) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `L${tag}` });
      }
    } else if (diff < 0) {
      const sellQty = oneSliceQty > held ? held : oneSliceQty;
      if (sellQty > 0n) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `L${tag}` });
      }
    }
    return orders;
  },
});
