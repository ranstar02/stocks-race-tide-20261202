// Tide Runner (stocks): a two-sleeve, long-only bot for the four tokenized stocks
// (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars, agent-fun/bars-replay/v1.
//
// The dev window showed why the kit's trend baselines lose money here: 1-minute
// stock prices are mostly flat noise with a few strong bursts around the US
// pre-market and open, and every round trip costs ~42 bps. So this bot does two
// things, and nothing else:
//
//   CORE sleeve — rides the day's burst. It buys a symbol when its close makes a
//   new 60-minute high, but only between 08:00 and 16:00 UTC, when the burst
//   actually happens; it holds with a 125 bps trailing stop from the peak close
//   and is forced flat at 21:00 UTC, the regular-session close, because the
//   pools drift with no market behind them overnight. After a stop-out it waits
//   120 bars before re-entering the same symbol. Size: 25% of equity per asset.
//
//   SCALP sleeve — buys deep dips. It buys $150 of a symbol when its close sits
//   at least 70 bps under its 60-bar simple moving average, between 04:00 and
//   22:00 UTC, and sells when the close recovers to the average, or at +40 bps /
//   -150 bps against its cost, or after 120 bars.
//
// Everything is a pure function of the bars: all arithmetic is bigint, the hour
// is derived from the bar time, there is no clock, no network, no randomness and
// no environment read, so two runs produce identical action logs.
//
// Local dev grade (kit grade-local, dev window 2026-12-01 04:00 UTC -> 2026-12-02
// 04:00 UTC): net PnL +$20.76, 22 trades, max drawdown 0.63%, fees $4.12.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// --- parameters (all in whole units; bps = basis points) --------------------
const CORE_LOOKBACK = 60; // bars for the rolling 60-minute high
const CORE_TRAIL_BPS = 125; // trailing stop from the peak close
const CORE_SIZE_BPS = 2500; // 25% of equity per core position
const CORE_HOUR_OPEN = 8; // core entries only 08:00-16:00 UTC
const CORE_HOUR_CLOSE = 16;
const CORE_FLAT_HOUR = 21; // forced flat at the regular-session close (21:00 UTC)
const CORE_COOLDOWN_BARS = 120; // bars to wait after a core stop-out
const SCALP_SMA_BARS = 60; // dip measured against the 60-bar SMA
const SCALP_DIP_BPS = 70; // buy at least 70 bps under the SMA
const SCALP_SIZE = 150_000_000n; // $150 in micro-USDC
const SCALP_TP_BPS = 40; // take profit vs cost
const SCALP_SL_BPS = 150; // stop loss vs cost
const SCALP_MAX_HOLD = 120; // bars
const SCALP_HOUR_OPEN = 4; // scalp entries only 04:00-22:00 UTC
const SCALP_HOUR_CLOSE = 22;
const MAX_SLIPPAGE_BPS = 100; // 1% past the close the order was decided on
const HISTORY_BARS = 62; // bars of history before either sleeve may trade

const BPS = 10_000n;

interface Sleeve {
  /** Quantity held by this sleeve, in raw token units (from fills). */
  qty: bigint;
  /** Highest close seen while the core holds (trailing-stop peak). */
  peak: bigint | null;
  /** Bar counter until which the core may not re-enter after a stop-out. */
  coolUntil: number;
  /** Bar counter when the scalp bought. */
  entryBar: number;
  /** Cash spent on the scalp quantity still held (the buy's notional). */
  cost: bigint;
}

interface Series {
  closes: bigint[];
  highs: bigint[];
  /** Running sum of the last SCALP_SMA_BARS closes (for the SMA). */
  smaSum: bigint;
}

const series = new Map<string, Series>();
const sleeves = new Map<string, { core: Sleeve; scalp: Sleeve }>();
let barsSeen = 0;
let orderCounter = 0;

function freshSleeve(): Sleeve {
  return { qty: 0n, peak: null, coolUntil: -1, entryBar: -1, cost: 0n };
}

function sleevesOf(symbol: string): { core: Sleeve; scalp: Sleeve } {
  let s = sleeves.get(symbol);
  if (s === undefined) {
    s = { core: freshSleeve(), scalp: freshSleeve() };
    sleeves.set(symbol, s);
  }
  return s;
}

function seriesOf(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], highs: [], smaSum: 0n };
    series.set(symbol, s);
  }
  return s;
}

/** The SMA of the last SCALP_SMA_BARS closes, or null before enough bars. */
function sma(s: Series): bigint | null {
  if (s.closes.length < SCALP_SMA_BARS) return null;
  return s.smaSum / BigInt(SCALP_SMA_BARS);
}

/** The highest high of the previous CORE_LOOKBACK bars (excluding this bar's),
    or null before enough bars. */
function rollingHigh(s: Series): bigint | null {
  const n = s.highs.length;
  if (n <= CORE_LOOKBACK) return null;
  let m = s.highs[n - CORE_LOOKBACK - 1]!;
  for (let i = n - CORE_LOOKBACK; i < n - 1; i++) {
    const h = s.highs[i]!;
    if (h > m) m = h;
  }
  return m;
}

/** UTC hour of a bar's close time, computed arithmetically from the timestamp. */
function utcHour(tMs: number): number {
  return Math.floor(tMs / 3_600_000) % 24;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    barsSeen += 1;
    const hour = utcHour(batch.t);

    // Fold this batch's fills into the sleeve books first: a fill reported now
    // is an order decided on the previous batch.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const sv = sleevesOf(fill.symbol);
      const qty = BigInt(fill.qty);
      if (fill.client_id.startsWith('core-')) {
        sv.core.qty += fill.side === 'buy' ? qty : -qty;
      } else if (fill.client_id.startsWith('scalp-')) {
        if (fill.side === 'buy') {
          sv.scalp.qty += qty;
          sv.scalp.cost = BigInt(fill.notional_quote_units);
        } else {
          sv.scalp.qty -= qty;
        }
      }
    }

    // Fold this batch's bars into the per-symbol history.
    for (const bar of batch.bars) {
      const s = seriesOf(bar.symbol);
      const c = BigInt(bar.c);
      const h = BigInt(bar.h);
      s.closes.push(c);
      s.highs.push(h);
      s.smaSum += c;
      if (s.closes.length > SCALP_SMA_BARS) s.smaSum -= s.closes[s.closes.length - SCALP_SMA_BARS - 1]!;
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const buys: OrderInput[] = [];
    const sells: OrderInput[] = [];
    let cashLeft = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined || s.closes.length < HISTORY_BARS) continue;
      const close = s.closes[s.closes.length - 1]!;
      const sv = sleevesOf(symbol);
      const avg = sma(s);
      const high = rollingHigh(s);

      // ---- CORE exit: trailing stop, or forced flat at the session close. ----
      if (sv.core.qty > 0n) {
        if (sv.core.peak === null || close > sv.core.peak) sv.core.peak = close;
        const stopped = close * BPS <= sv.core.peak * (BPS - BigInt(CORE_TRAIL_BPS));
        if (stopped || hour >= CORE_FLAT_HOUR) {
          const held = state.positions.get(symbol)?.qty ?? 0n;
          const other = sv.scalp.qty;
          const qty = sv.core.qty < held - other ? sv.core.qty : held - other;
          if (qty > 0n) {
            sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `core-${symbol}-${++orderCounter}` });
          }
          sv.core.peak = null;
          if (stopped) sv.core.coolUntil = barsSeen + CORE_COOLDOWN_BARS;
        }
      }

      // ---- SCALP exit: back to the average, TP, SL, or max hold. ----
      if (sv.scalp.qty > 0n) {
        const held = state.positions.get(symbol)?.qty ?? 0n;
        const other = sv.core.qty;
        const qty = sv.scalp.qty < held - other ? sv.scalp.qty : held - other;
        const v = state.value(symbol, sv.scalp.qty);
        const backToAvg = avg !== null && close >= avg;
        const takeProfit = v * BPS >= sv.scalp.cost * (BPS + BigInt(SCALP_TP_BPS));
        const stopLoss = v * BPS <= sv.scalp.cost * (BPS - BigInt(SCALP_SL_BPS));
        const tooOld = barsSeen - sv.scalp.entryBar >= SCALP_MAX_HOLD;
        if (qty > 0n && (backToAvg || takeProfit || stopLoss || tooOld)) {
          sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `scalp-${symbol}-${++orderCounter}` });
        }
      }

      // ---- CORE entry: new 60-minute high inside the entry window. ----
      if (sv.core.qty === 0n && barsSeen >= sv.core.coolUntil && hour >= CORE_HOUR_OPEN && hour < CORE_HOUR_CLOSE && high !== null && close > high) {
        let size = (state.equity * BigInt(CORE_SIZE_BPS)) / BPS;
        const room = state.weightRoom(symbol);
        if (size > room) size = room;
        if (size > cashLeft) size = cashLeft;
        if (size >= minNotional) {
          buys.push({ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `core-${symbol}-${++orderCounter}` });
          cashLeft -= size;
          sv.core.peak = close;
        }
      }

      // ---- SCALP entry: a deep dip under the 60-bar average. ----
      if (sv.scalp.qty === 0n && hour >= SCALP_HOUR_OPEN && hour < SCALP_HOUR_CLOSE && avg !== null && close * BPS <= avg * (BPS - BigInt(SCALP_DIP_BPS))) {
        let size = SCALP_SIZE;
        const room = state.weightRoom(symbol);
        if (size > room) size = room;
        if (size > cashLeft) size = cashLeft;
        if (size >= minNotional) {
          buys.push({ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `scalp-${symbol}-${++orderCounter}` });
          cashLeft -= size;
          sv.scalp.entryBar = barsSeen;
        }
      }
    }

    // Buys first, then sells: the fills of one open walk the pool in reply
    // order, and the buys are sized against the cash held at decision time.
    orders.push(...buys, ...sells);
    return orders;
  },
});
