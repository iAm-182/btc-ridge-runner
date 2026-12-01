// Ridge Runner — a breakout rider for the make.fun cbBTC 24h race.
//
// Idea, in one paragraph: minute bars of cbBTC are mostly noise — the
// one-minute standard deviation is about 7 bps while a full round trip
// costs about 26 bps in fees, slippage and price impact — so any bot that
// trades often bleeds itself dry. This bot therefore trades rarely and
// only with the trend: it waits for a new 3-hour high, buys it in full,
// and then lets the position run behind a tight trailing stop, banking the
// move at +3% if it gets there. In a flat or falling market it mostly sits
// in cash, which caps the downside; in a rising market it is long for the
// bulk of the move. Every decision is exact integer arithmetic on the
// closes the harness sends, so two runs on the same bars send the same
// orders, byte for byte.
//
//   - Entry: a bar's close at or above the highest close of the previous
//     180 bars (a new 3-hour high) buys with all available cash.
//   - Exit: the whole position sells when the close falls 0.9% below the
//     highest close seen since entry (trailing stop), or when the position
//     is worth 103% of what it cost (take profit).
//   - After an exit the bot waits for the next new 180-bar high before
//     re-entering, so it never chases the same top twice in a row.
//   - Orders cap their slippage at 100 bps (1%) past the close they were
//     decided on; a fill past that is refused and the exit is retried on
//     the next bar while its reason still holds.
//   - No clock, no randomness, no environment, no files: the only inputs
//     are the bars in each batch, so the run is fully deterministic.
//
// Chosen by sweeping the entry window (60-240 bars), the trailing stop
// (0.8-1.2%) and the take profit (2-5%) over the published dev window
// plus three earlier 24h cbBTC windows from prior races, and keeping the
// setting with the best total across all four windows and the smallest
// worst window: 180 bars / 0.9% / 3%.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

/** Bars of history a close must beat to count as a new high (3 hours). */
const BREAKOUT_BARS = 180;
/** Trailing stop: sell once the close is this far below the peak since entry, in bps. */
const TRAIL_BPS = 90;
/** Take profit: sell once the position is worth this much of its cost, in bps. */
const TAKE_PROFIT_BPS = 10_300;
/** Slippage cap on every order, in bps past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;

/** Per-symbol state: the closes seen so far and the peak close since entry. */
interface Series {
  /** Closes before the bar being answered, oldest first (at most BREAKOUT_BARS). */
  closes: bigint[];
  /** Highest close since the current position was opened, or null when flat. */
  peak: bigint | null;
}

const series = new Map<string, Series>();

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], peak: null };
    series.set(symbol, s);
  }
  return s;
}

/** Highest of the closes before the current bar, or null until 180 are known. */
function priorHigh(s: Series): bigint | null {
  if (s.closes.length < BREAKOUT_BARS) return null;
  let high = s.closes[0]!;
  for (const c of s.closes) if (c > high) high = c;
  return high;
}

/** Record a bar's close as history for the bars after it. */
function remember(s: Series, close: bigint): void {
  s.closes.push(close);
  if (s.closes.length > BREAKOUT_BARS) s.closes.splice(0, s.closes.length - BREAKOUT_BARS);
}

await runBars({
  onBatch(state: BarsState, batch) {
    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    for (const bar of batch.bars) {
      const s = getSeries(bar.symbol);
      const close = BigInt(bar.c);
      const held = state.positions.get(bar.symbol);
      if (!state.warmingUp && held !== undefined) {
        if (s.peak === null || close > s.peak) s.peak = close;
        const value = state.value(bar.symbol, held.qty);
        const stoppedOut = close * 10_000n <= s.peak * (10_000n - BigInt(TRAIL_BPS));
        const tookProfit = value * 10_000n >= held.cost * BigInt(TAKE_PROFIT_BPS);
        if (stoppedOut || tookProfit) {
          sells.push({ side: 'sell', symbol: bar.symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.peak = null;
        }
      } else if (!state.warmingUp && held === undefined) {
        const high = priorHigh(s);
        if (high !== null && close >= high) {
          // New 3-hour high: buy in full, capped by the weight limit and the cash on hand.
          let spend = state.cash;
          const room = state.weightRoom(bar.symbol);
          if (room < spend) spend = room;
          if (spend >= BigInt(fees.min_notional_quote_units)) {
            buys.push({ side: 'buy', symbol: bar.symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
            s.peak = close;
          }
        }
      }
      remember(s, close);
    }
    const orders: (SellInput | BuyInput)[] = [...sells, ...buys];
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
