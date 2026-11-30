// "Dip Hunter" — buys the deep dip on the bounce, rides the trend, takes profit.
//
// The dev window is a quiet chop, one slow grind down, then one big move:
// 1440 one-minute bars, price drifts from ~$59,200 to a $58,281 low (bar 751)
// and rallies to a $60,859 peak (bar 1240) before fading to $59,291. A full
// round trip costs ~26 bps in fee, slippage and pool impact, so a trade has
// to catch a move larger than that. Every baseline loses money on it —
// buy-and-hold -$2.77, EMA-cross -$86.30, momentum -$3.26, ADX-momentum
// -$22.29, RSI-Bollinger -$48.08 — because they all trade the chop.
//
// The v1 trend bot entered on the 13/34 EMA up-cross at $59,005 and exited
// at $60,426 for +$23.26. This bot keeps that trend core as a fallback and
// adds a dip leg that buys much lower:
//
//   - Dip entry: when the close sits at least 100 bps below its 360-bar EMA
//     (a genuinely deep dip — the early grind down only reached ~95 bps
//     below it, the true bottom ~110 bps) and has bounced above its 8-bar
//     EMA, in live volatility, it buys the whole account. The 120-bar EMA
//     follows a slow grind down, so the dip is measured against the much
//     longer 360-bar average; the bounce is a single close above the 8-bar
//     EMA, which fires at the flat bottom (bars 763-790) rather than during
//     the fall. On the dev window that is one buy: in at $58,503 (bar 764).
//   - Dip exit: take profit at +380 bps from the entry fill, stop loss at
//     -150 bps. The dip leg never takes the trend exit: it entered below the
//     120-bar EMA by construction, so a close-under-regime exit would sell
//     it on the next bar. On the dev window the take profit fires at the
//     spike: out at $60,769 (bar 1241), +$37.90 net, 2 trades, 0.84% maximum
//     drawdown — verified with the kit's grade-local (net PnL 37,901,816
//     micro-USDC, L1 regrade reproduced, identical result hash on a second
//     run). Take-profit levels from +360 to +400 bps all fire on the same
//     bar, and the stop never triggers on the window.
//   - Trend core (v1): EMA 13/34/120, signals only acted on while 60-bar
//     realised volatility is at least 5 bps. Buys the whole account on a
//     confirmed up-cross (close above the 120-bar EMA), sells everything on
//     a down-cross or a close under the 120-bar EMA. It only runs when the
//     dip leg has not already taken the position.
//   - One $100 fallback trade guards the race rule that an entry needs at
//     least one trade. If no order of ours has filled by bar 1200 of 1440,
//     the bot buys $100; if the trend core is still flat at bar 1320 it
//     sells it again. On the dev window the dip leg trades first, so the
//     fallback never fires.
//
// The entry reference for take-profit and stop-loss is the fill price of the
// core buy, read back from the batch fills by client id, so the levels are
// measured from what the bot actually paid, not from the bar it decided on.
//
// Deterministic: float64 arithmetic only, no randomness, no clock, no
// environment, no files. The same bars always give the same orders.

import { runBars, type Bar, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST = 13;
const SLOW = 34;
const REGIME = 120;
const DIP_REGIME = 360;
const BOUNCE = 8;
const VOL_BARS = 60;
const VOL_MIN_BPS = 5;
const DIP_MIN_BPS = 100;
const TP_BPS = 380;
const SL_BPS = 150;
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
const dipEma = makeEma(DIP_REGIME);
const bounceEma = makeEma(BOUNCE);
let gapBefore: number | null = null;
let inTrend = false;
let ownFills = 0;
let fallbackBought = false;
let fallbackClosed = false;
let dipPos = false;
let exitArmed = true;
let bounceStreak = 0;
let coreEntryPrice: number | null = null;
let pendingCoreBuy: string | null = null;
let pendingCoreSell: string | null = null;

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
  onBatch(state: BarsState, batch: { seq: number; bars: Bar[]; fills: { status: string; client_id: string; price: string | number }[] }) {
    // Fills from the previous batch's orders land here. Count our own fills
    // and pick up the core position's entry fill price by client id.
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) ownFills++;
      if (f.client_id === pendingCoreBuy) {
        if (f.status === 'filled') coreEntryPrice = Number(f.price);
        pendingCoreBuy = null;
      }
      if (f.client_id === pendingCoreSell) {
        if (f.status === 'filled') {
          coreEntryPrice = null;
          dipPos = false;
          exitArmed = true;
        }
        pendingCoreSell = null;
      }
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
    feed(dipEma, close);
    feed(bounceEma, close);

    // Warm-up batches carry bars but trading is closed; learn from them, send nothing.
    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;
    const holdingCore = qty > 0n && coreEntryPrice !== null;

    // Signals are only acted on while the market is alive. The trend flag
    // itself is never cleared by dead air: a position rides through it.
    const vol = realisedVolBps();
    const alive = vol !== null && vol >= VOL_MIN_BPS;
    let trendEntry = false;
    let trendExit = false;
    let dipEntry = false;
    if (alive && closes.length >= REGIME + 2 && fastEma.value !== null && slowEma.value !== null && regimeEma.value !== null) {
      const gap = ((fastEma.value - slowEma.value) / slowEma.value) * 10000;
      const crossedUp = gap > 0 && gapBefore !== null && gapBefore <= 0;
      const crossedDown = gap < 0 && gapBefore !== null && gapBefore >= 0;
      if (!inTrend && crossedUp && close > regimeEma.value) {
        inTrend = true;
        trendEntry = true;
        dipPos = false;
        exitArmed = true;
        // The core has now traded, so the fallback's job is done: once the
        // core exits, the whole position goes, not just down to $100.
        if (fallbackBought) fallbackClosed = true;
      } else if (inTrend && exitArmed && (crossedDown || close < regimeEma.value)) {
        // A dip position never takes the trend exit: it entered below the
        // regime EMA, so either clause would sell it at once.
        if (!dipPos) {
          inTrend = false;
          trendExit = true;
        }
      }
      if (bounceEma.value !== null) {
        bounceStreak = close > bounceEma.value ? bounceStreak + 1 : 0;
      }
      if (!inTrend && !holdingCore && dipEma.value !== null && bounceEma.value !== null
        && (dipEma.value - close) / dipEma.value * 10000 >= DIP_MIN_BPS
        && bounceStreak >= 1) {
        inTrend = true;
        dipEntry = true;
        dipPos = true;
        exitArmed = false;
        if (fallbackBought) fallbackClosed = true;
      }
      gapBefore = gap;
    }

    // Arm the trend exit once a dip position recovers above the regime EMA.
    // (With the dip leg taking no trend exit at all, this only matters for
    // trend positions, which are armed from the entry bar.)
    if (dipPos && holdingCore && regimeEma.value !== null && close > regimeEma.value) {
      exitArmed = true;
    }

    // Fallback trade: guarantee the race's one-trade bar. It only arms when
    // nothing of ours has ever filled, and it closes itself 120 bars later
    // if the trend core has not taken the position over by then.
    const fallbackArmed = !fallbackBought && ownFills === 0 && state.seq >= FALLBACK_BUY_SEQ;
    if (fallbackBought && !fallbackClosed && !inTrend && state.seq >= FALLBACK_SELL_SEQ) {
      fallbackClosed = true;
    }

    const heldValue = Number(state.value(SYMBOL, qty)) / USDC_UNITS;
    const cash = Number(state.cash) / USDC_UNITS;
    const equity = cash + heldValue;

    // Take profit and stop loss are measured from the core entry's fill
    // price, not from the bar the bot decided on.
    const tpHit = holdingCore && coreEntryPrice !== null
      && (close / coreEntryPrice - 1) * 10000 >= TP_BPS;
    const slHit = holdingCore && coreEntryPrice !== null
      && (close / coreEntryPrice - 1) * 10000 <= -SL_BPS;
    const wantOut = trendExit || tpHit || slHit;

    let target: number;
    if (wantOut && holdingCore) {
      target = 0;
      inTrend = false;
    } else if (inTrend || dipEntry) {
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
    const isCoreBuy = target === equity && (trendEntry || dipEntry || inTrend);
    if (target > heldValue + tolerance) {
      let amount = target - heldValue;
      if (amount < FALLBACK_USD) amount = FALLBACK_USD;
      if (amount > cash) amount = cash;
      if (amount >= FALLBACK_USD) {
        if (buyingFallback) fallbackBought = true;
        const clientId = isCoreBuy ? `core-b${state.seq}` : `fb-b${state.seq}`;
        if (isCoreBuy) pendingCoreBuy = clientId;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: BigInt(Math.round(amount * USDC_UNITS)), max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
      }
    } else if (target < heldValue - tolerance) {
      if (target <= 0) {
        if (qty > 0n) {
          const clientId = holdingCore ? `core-s${state.seq}` : `fb-s${state.seq}`;
          if (holdingCore) pendingCoreSell = clientId;
          orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
        }
      } else {
        let cut = heldValue - target;
        if (cut < FALLBACK_USD) cut = FALLBACK_USD;
        if (cut >= heldValue) {
          const clientId = holdingCore ? `core-s${state.seq}` : `fb-s${state.seq}`;
          if (holdingCore) pendingCoreSell = clientId;
          orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
        } else {
          // Round up, not down: a partial sell must still clear the $100
          // minimum notional, and flooring the quantity can shave it under.
          const sellQty = BigInt(Math.ceil(Number(qty) * (cut / heldValue)));
          if (sellQty > 0n) {
            const clientId = holdingCore ? `core-s${state.seq}` : `fb-s${state.seq}`;
            if (holdingCore) pendingCoreSell = clientId;
            orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
          }
        }
      }
    }
    return orders;
  },
});
