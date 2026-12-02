// btc-race-4h-bot-20261201: a 1-minute scalp bot for make.fun
// btc-race-4h-20261201-1000 (cbBTC/USDC, $1,000 paper, 4-hour race).
//
// Strategy (original): "dual-EMA slice ladder with pace insurance".
//   The bot holds CBBTC in slices of 100 USDC (0..10 slices, i.e. 0..100%
//   of starting equity) and moves one slice per bar toward a target slice
//   count driven by two EMA spreads over bar closes:
//     slow spread = (EMA20 - EMA120) / price, in bps — the multi-hour drift;
//     fast spread = (EMA3 - EMA20) / price, in bps — the minute-scale wiggle.
//   target = clamp(round(8 + slowSpread / 3.5 + fastSpread / 12), 0, 10).
//   The centre of 8 keeps the bot long-biased (BTC drifts up on average
//   over the dev window), the slow term rides multi-hour trends, and the
//   fast term makes the bot trade often. One slice per bar keeps every fill
//   small, so price impact stays near ~1.4 bps per leg instead of ~7 bps
//   for a full-size order, and every leg clears the 100 USDC minimum.
//
//   The race also requires at least 20 trades in 240 bars, and a smooth
//   trend can starve a ladder of turnover (a flat target means no trades).
//   Two pace-insurance rules fire only when fewer than 8 fills arrived in
//   the last 60 bars, so they cost almost nothing in busy markets:
//     - profit-trim: while holding at least ~2 slices, in profit by 20 bps
//       or more with the fast spread still positive, and idle for 8 bars,
//       sell one slice; the ladder buys it straight back while the target
//       still holds, which banks a little profit and keeps the trade count
//       moving in a smooth uptrend.
//     - probe: while flat and idle for 15 bars, buy one slice when the
//       3-bar return is no worse than -20 bps; the ladder sells it back if
//       the trend signal is gone, so a quiet or drifting market still
//       produces trades instead of a silent zero.
//   Fully deterministic: EMAs are seeded from the first bar's close and
//   updated from bar closes only; no clock, no environment, no randomness,
//   no network, no files outside the repository.
//
// Protocol: agent-fun/bars-replay/v1 via the kit SDK shim in vendor/.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// One slice, in micro-USDC (quote units, 10^-6 USDC). 100 USDC is the
// minimum buy notional, so slices cannot be smaller than this.
const SLICE_QUOTE_UNITS = 100_000_000n;
// Maximum slices held: 10 x 100 USDC = 100% of the 1,000 USDC start.
const MAX_SLICES = 10;
// Long-biased centre of the ladder (slices).
const CENTRE_SLICES = 8;
// How many bps of spread move the target by one slice.
const SLOW_SCALE_BPS = 3.5;
const FAST_SCALE_BPS = 12;
// Generous slippage guard: 1-minute moves almost never exceed ~30 bps,
// so 150 bps lets genuine fills through while still bounding disasters.
const MAX_SLIPPAGE_BPS = 150;
// EMA spans, in bars.
const FAST_SPAN = 3;
const MID_SPAN = 20;
const SLOW_SPAN = 120;
// Pace insurance (see header): window, fill-count ceilings, idle gaps.
const PACE_WINDOW = 60;
const PACE_CEILING = 8;
const TRIM_IDLE_BARS = 8;
const PROBE_IDLE_BARS = 15;
// Profit-trim needs +20 bps of unrealised profit (in ten-thousandths).
const TRIM_MIN_PROFIT_BPS = 20;
// A probe needs the 3-bar return no worse than -20 bps.
const PROBE_MIN_3BAR_BPS = -20;

// --- exponential moving averages, updated causally from bar closes only ---

interface EmaSet {
  fast: number | null;
  mid: number | null;
  slow: number | null;
}

const emas: EmaSet = { fast: null, mid: null, slow: null };

function stepEma(prev: number | null, price: number, span: number): number {
  if (prev === null) return price;
  return prev + (2 / (span + 1)) * (price - prev);
}

function updateEmas(close: number): void {
  emas.fast = stepEma(emas.fast, close, FAST_SPAN);
  emas.mid = stepEma(emas.mid, close, MID_SPAN);
  emas.slow = stepEma(emas.slow, close, SLOW_SPAN);
}

// --- trade-pace bookkeeping (fills reported in each batch) ---

/** Seqs of batches that reported at least one filled order. */
const fillSeqs: number[] = [];
/** Seq of the most recent batch that reported a fill (-1000: none yet). */
let lastFillSeq = -1000;
/** Last few closes, oldest first, for the probe's 3-bar return. */
const recentCloses: number[] = [];

function recordFills(seq: number, filled: number): void {
  if (filled <= 0) return;
  fillSeqs.push(seq);
  lastFillSeq = seq;
}

function fillsInWindow(seq: number): number {
  let n = 0;
  for (const s of fillSeqs) if (s > seq - PACE_WINDOW) n++;
  return n;
}

// --- sizing helpers (all integer math in quote units / raw price units) ---

/** Quantity of the symbol worth `quoteUnits` at `closeRaw` (price_scale 5).
 *  Rounded UP: a sell of this quantity is always worth at least
 *  `quoteUnits` at the latest close, so it clears the minimum notional
 *  instead of landing a hair below it through integer truncation. */
function qtyForValue(closeRaw: bigint, quoteUnits: bigint): bigint {
  // value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale)
  //       = qty * price / 10^7   (quote_scale 6, qty_scale 8, price_scale 5)
  return (quoteUnits * 10_000_000n + closeRaw - 1n) / closeRaw;
}

/** Target slice count from the two EMA spreads, clamped to [0, 10]. */
function targetSlices(close: number): number {
  if (emas.fast === null || emas.mid === null || emas.slow === null) return CENTRE_SLICES;
  const slowSpreadBps = ((emas.mid - emas.slow) / close) * 10_000;
  const fastSpreadBps = ((emas.fast - emas.mid) / close) * 10_000;
  const target = Math.round(
    CENTRE_SLICES + slowSpreadBps / SLOW_SCALE_BPS + fastSpreadBps / FAST_SCALE_BPS,
  );
  return Math.max(0, Math.min(MAX_SLICES, target));
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) {
      const close = Number(bar.c);
      updateEmas(close);
      recentCloses.push(close);
      if (recentCloses.length > 4) recentCloses.shift();
    }
    let filled = 0;
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) filled++;
    }
    recordFills(batch.seq, filled);
    if (state.warmingUp || bar === undefined) return [];
    if (emas.fast === null || emas.mid === null || emas.slow === null) return [];

    const { fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const closeRaw = BigInt(bar.c);
    const close = Number(bar.c);
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const heldValue = heldQty === 0n ? 0n : state.value(SYMBOL, heldQty);
    const heldCost = held?.cost ?? 0n;
    const target = targetSlices(close);
    const targetValue = BigInt(target) * SLICE_QUOTE_UNITS;
    const pace = fillsInWindow(batch.seq);
    const idleBars = batch.seq - lastFillSeq;
    const orders: OrderInput[] = [];

    // One slice is worth SLICE_QUOTE_UNITS at the latest close.
    const sliceQty = qtyForValue(closeRaw, SLICE_QUOTE_UNITS);

    if (targetValue > heldValue + SLICE_QUOTE_UNITS / 2n && state.cash >= SLICE_QUOTE_UNITS) {
      // Ladder buy: one slice toward the target.
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_QUOTE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (targetValue < heldValue - SLICE_QUOTE_UNITS / 2n && heldQty > 0n) {
      // Ladder sell: one slice, or the whole position when that is all that is left.
      const sellQty = sliceQty >= heldQty ? heldQty : sliceQty;
      const sellValue = state.value(SYMBOL, sellQty);
      if (sellQty === heldQty || sellValue >= minNotional) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (
      heldQty > 0n &&
      heldValue >= 2n * SLICE_QUOTE_UNITS &&
      idleBars >= TRIM_IDLE_BARS &&
      pace < PACE_CEILING &&
      emas.fast > emas.mid &&
      heldValue * 10_000n >= heldCost * BigInt(10_000 + TRIM_MIN_PROFIT_BPS)
    ) {
      // Profit-trim (pace insurance): sell one slice while the trend holds;
      // the ladder buys it back on the next bar, banking a little profit.
      const sellQty = sliceQty >= heldQty ? heldQty : sliceQty;
      if (state.value(SYMBOL, sellQty) >= minNotional) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (
      heldQty === 0n &&
      idleBars >= PROBE_IDLE_BARS &&
      pace < PACE_CEILING &&
      state.cash >= SLICE_QUOTE_UNITS &&
      recentCloses.length >= 4
    ) {
      // Probe (pace insurance): one slice when flat and quiet, unless the
      // last 3 bars fell hard.
      const older = recentCloses[recentCloses.length - 4];
      const ret3Bps = ((close - older) / older) * 10_000;
      if (ret3Bps > PROBE_MIN_3BAR_BPS) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_QUOTE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    return orders;
  },
});
