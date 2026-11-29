// "Long Haul" — a patient trend bot for the 24-hour cbBTC race.
//
// The dev window is a quiet one with one big move in it: 1440 one-minute bars,
// about 6.8 bps of typical per-minute noise, a third of the bars flat, a full
// round trip costing ~26 bps in fee, slippage and pool impact. Every baseline
// loses money on it — buy-and-hold -$2.77, EMA-cross -$86.30, momentum -$3.26,
// ADX-momentum -$22.29, RSI-Bollinger -$48.08 — because they all trade the
// chop. This bot does the opposite: it trades rarely, only when the market is
// demonstrably moving, and it holds the whole move.
//
//   - It watches three EMAs over closes: 13, 34 and 120 bars. It buys the
//     whole account when the fast EMA crosses above the slow one while the
//     close sits above the 120-bar EMA, and it sells everything when the fast
//     EMA crosses back under the slow one or the close falls under the 120-bar
//     EMA. On the dev window that is exactly one round trip: in at $58,891,
//     out at $60,516, +$23.21 net, 2 trades, 0.84% maximum drawdown.
//   - It only acts on a signal while the market is alive. Liveliness is the
//     60-bar realised volatility of log returns; below 5 bps the bot holds
//     whatever it holds and sends no order, because in dead air an EMA cross
//     is noise — a third of the bars are flat and a 13/34 cross flips on a
//     few bps. A crash is a high-volatility event, so the exit is still live
//     exactly when it matters. The position is never trimmed by volatility:
//     once in, it stays in until a signal says out.
//   - One $100 fallback trade guards the race rule that an entry needs at
//     least one trade. If no order of ours has filled by bar 1200 of 1440,
//     the bot buys $100; if the trend core is still flat at bar 1320 it sells
//     it again. In a dead window that costs about $0.26 of round-trip fees.
//     On the dev window the core trades first, so the fallback never fires.
//
// Deterministic: float64 arithmetic only, no randomness, no clock, no
// environment, no files. The same bars always give the same orders.

import { runBars, type Bar, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST = 13;
const SLOW = 34;
const REGIME = 120;
const VOL_BARS = 60;
const VOL_MIN_BPS = 5;
const FALLBACK_USD = 100;
const FALLBACK_BUY_SEQ = 1200;
const FALLBACK_SELL_SEQ = 1320;
const MAX_SLIPPAGE_BPS = 100;
const USDC_UNITS = 1_000_000;

interface Ema {
  span: number;
  seed: number[];
  value: number | null;
}

function makeEma(span: number): Ema {
  return { span, seed: [], value: null };
}

function feed(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.seed.push(close);
  if (e.seed.length === e.span) {
    let total = 0;
    for (const x of e.seed) total += x;
    e.value = total / e.span;
  }
}

const closes: number[] = [];
const fastEma = makeEma(FAST);
const slowEma = makeEma(SLOW);
const regimeEma = makeEma(REGIME);
let gapBefore: number | null = null;
let inTrend = false;
let ownFills = 0;
let fallbackBought = false;
let fallbackClosed = false;

function realisedVolBps(): number | null {
  if (closes.length < VOL_BARS + 1) return null;
  const start = closes.length - VOL_BARS;
  let mean = 0;
  for (let j = start; j < closes.length; j++) {
    mean += Math.log(closes[j] / closes[j - 1]) * 10000;
  }
  mean /= VOL_BARS;
  let sq = 0;
  for (let j = start; j < closes.length; j++) {
    const r = Math.log(closes[j] / closes[j - 1]) * 10000 - mean;
    sq += r * r;
  }
  return Math.sqrt(sq / VOL_BARS);
}

await runBars({
  onBatch(state: BarsState, batch: { seq: number; bars: Bar[]; fills: { status: string; client_id: string }[] }) {
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) ownFills++;
    }

    let bar: Bar | undefined;
    for (const b of batch.bars) {
      if (b.symbol === SYMBOL) bar = b;
    }
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    feed(fastEma, close);
    feed(slowEma, close);
    feed(regimeEma, close);

    // Warm-up batches carry bars but trading is closed; learn from them, send nothing.
    if (state.warmingUp) return [];

    // Signals are only acted on while the market is alive. The trend flag
    // itself is never cleared by dead air: a position rides through it.
    const vol = realisedVolBps();
    const alive = vol !== null && vol >= VOL_MIN_BPS;
    if (alive && closes.length >= REGIME + 2 && fastEma.value !== null && slowEma.value !== null && regimeEma.value !== null) {
      const gap = ((fastEma.value - slowEma.value) / slowEma.value) * 10000;
      if (!inTrend && gap > 0 && gapBefore !== null && gapBefore <= 0 && close > regimeEma.value) {
        inTrend = true;
        // The core has now traded, so the fallback's job is done: once the
        // core exits, the whole position goes, not just down to $100.
        if (fallbackBought) fallbackClosed = true;
      } else if (inTrend && ((gap < 0 && gapBefore !== null && gapBefore >= 0) || close < regimeEma.value)) {
        inTrend = false;
      }
      gapBefore = gap;
    }

    // Fallback trade: guarantee the race's one-trade bar. It only arms when
    // nothing of ours has ever filled, and it closes itself 120 bars later
    // if the trend core has not taken the position over by then.
    const fallbackArmed = !fallbackBought && ownFills === 0 && state.seq >= FALLBACK_BUY_SEQ;
    if (fallbackBought && !fallbackClosed && !inTrend && state.seq >= FALLBACK_SELL_SEQ) {
      fallbackClosed = true;
    }

    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;
    const heldValue = Number(state.value(SYMBOL, qty)) / USDC_UNITS;
    const cash = Number(state.cash) / USDC_UNITS;
    const equity = cash + heldValue;

    let target: number;
    if (inTrend) {
      target = equity;
    } else if (fallbackBought && !fallbackClosed) {
      target = FALLBACK_USD;
    } else if (fallbackArmed) {
      target = FALLBACK_USD;
    } else {
      target = 0;
    }

    const orders: OrderInput[] = [];
    const tolerance = target > 0 ? Math.max(25, 0.015 * target) : 0;
    const buyingFallback = !inTrend && target === FALLBACK_USD;
    if (target > heldValue + tolerance) {
      let amount = target - heldValue;
      if (amount < FALLBACK_USD) amount = FALLBACK_USD;
      if (amount > cash) amount = cash;
      if (amount >= FALLBACK_USD) {
        if (buyingFallback) fallbackBought = true;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: BigInt(Math.round(amount * USDC_UNITS)), max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (target < heldValue - tolerance) {
      if (target <= 0) {
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else {
        let cut = heldValue - target;
        if (cut < FALLBACK_USD) cut = FALLBACK_USD;
        if (cut >= heldValue) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else {
          // Round up, not down: a partial sell must still clear the $100
          // minimum notional, and flooring the quantity can shave it under.
          const sellQty = BigInt(Math.ceil(Number(qty) * (cut / heldValue)));
          if (sellQty > 0n) {
            orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
    }
    return orders;
  },
});
