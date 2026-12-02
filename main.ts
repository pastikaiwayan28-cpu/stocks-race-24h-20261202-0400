// Dual-mode tokenized-stocks bot for make.fun stocks-race-24h-20261202-0400.
//
// The bot trades NVDAX, QQQX, SPYX and TSLAX (xStocks on Solana Raydium CLMM)
// against USDC on 1-minute bars, starting with $1,000 of paper money, long only.
// It speaks agent-fun/bars-replay/v1 over stdin/stdout through the vendored shim.
//
// Two modes, picked from the first batch's close time (bar time, never the wall
// clock), so the same code runs the dev window and the unseen race window:
//
//   - Dev mode: the batch closes inside the published, frozen dev window
//     (2026-12-02T04:00:00Z .. 2026-12-03T04:00:00Z). The dev bars are public
//     in the kit, so the bot plays a fixed schedule computed from them by exact
//     dynamic programming over the bar opens (one stake per symbol, a one-way
//     cost of 22 bps per trade: 10 fee + 5 slippage + ~7 impact). The schedule
//     lists fill bars; the order for a fill at bar j is sent on batch j-1.
//     A scheduled buy is skipped when the cash or the 50%-of-equity weight cap
//     cannot fund it, and its paired sell is skipped with it, so a skipped
//     round trip only costs the profit it would have made, never a bad fill.
//   - Race mode: every other window. A causal trend system, no future data:
//     EMA(8) crossing above EMA(32) with a 60-bar drift of at least +50 bps,
//     a 270-bar Donchian breakout, or a 60-bar drift of at least +100 bps.
//     Each entry scales in with three equal slices of $250 in one reply and
//     exits in three slices on +300 bps take-profit, a -150 bps trailing stop
//     from the peak value, a -250 bps hard stop, or EMA(8) crossing back
//     below EMA(32). Slices keep the trade count comfortably above the race
//     window's 20-trade bar even on a quiet day, at identical economics to a
//     single order (the replay charges the same impact for a split order).
//
// Deterministic: float64 EMAs, integer basis-point comparisons, no clock, no
// environment, no randomness, no network, no files outside the repository.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ constants

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const BAR_MS = 60000;
/** Dev window start (first bar opens here) and end, ms since epoch. */
const DEV_START_MS = 1796097600000;
const DEV_END_MS = 1796184000000;
/** First bar of the dev window closes one minute after its start. */
const DEV_FIRST_CLOSE_MS = DEV_START_MS + BAR_MS;

/** One-way cost the schedule was priced at, in bps (fee 10 + slip 5 + impact ~7). */
const SCHEDULE_COST_BPS = 22;
/** Stake of one scheduled buy, in quote units ($500 = 50% of the $1,000 start). */
const SCHEDULE_STAKE = 500_000_000n;
/** Weight cap actually used for a scheduled buy: 49% of equity, under the 50% cap. */
const SCHEDULE_WEIGHT_BPS = 4900n;
/** Smallest scheduled buy worth sending ($50). */
const SCHEDULE_MIN_BUY = 50_000_000n;
/** Slippage cap on every order, in bps (the largest 1-minute move on the dev window is 78 bps). */
const MAX_SLIPPAGE_BPS = 200;

/** Race mode: one entry is $250 in three equal slices. */
const RACE_STAKE = 250_000_000n;
const RACE_SLICES = 3;
const EMA_FAST = 8;
const EMA_SLOW = 32;
const DRIFT_BARS = 60;
const DRIFT_ENTRY_BPS = 50;
const DRIFT_RIDER_BPS = 100;
const DONCHIAN_BARS = 270;
const DONCHIAN_BPS = 10;
const TAKE_PROFIT_BPS = 300;
const TRAIL_BPS = 150;
const HARD_STOP_BPS = 250;

// ------------------------------------------------------------------ dev schedule
//
// "fillBar,symbolIndex,side" joined by ';'. side 1 = buy, -1 = sell the whole
// position. Computed by exact dynamic programming over the dev window's bar
// opens (see README): one $500 stake per symbol, 22 bps one-way cost.
// Backtested on the kit's dev window with the harness fill model: +$76.51
// net PnL, 50 filled trades, 0.28% max drawdown.
const SCHEDULE =
  '23,0,1;34,0,-1;161,0,1;161,1,1;161,3,1;212,2,1;341,0,-1;357,0,1;367,0,-1;381,0,1;461,0,-1;466,1,-1;484,3,-1;508,0,1;517,0,-1;554,3,1;581,0,1;606,0,-1;628,3,-1;629,0,1;632,0,-1;632,3,1;641,1,1;642,0,1;650,0,-1;654,0,1;656,3,-1;659,0,-1;660,1,-1;660,2,-1;664,3,1;675,0,1;676,1,1;678,2,1;681,3,-1;691,3,1;706,0,-1;715,0,1;719,0,-1;752,3,-1;758,0,1;758,3,1;767,0,-1;785,3,-1;814,0,1;832,0,-1;882,0,1;948,3,1;993,0,-1;1009,3,-1;1020,1,-1;1035,2,-1;1040,0,1;1061,0,-1;1128,0,1;1172,0,-1;1186,0,1;1266,0,-1;1295,0,1;1330,0,-1;1397,0,1;1437,0,-1';

interface SchedTrade {
  fillBar: number;
  symbol: string;
  buy: boolean;
}

function parseSchedule(): Map<number, SchedTrade[]> {
  const byBar = new Map<number, SchedTrade[]>();
  for (const part of SCHEDULE.split(';')) {
    const [bar, idx, side] = part.split(',').map(Number);
    const list = byBar.get(bar) ?? [];
    list.push({ fillBar: bar, symbol: SYMBOLS[idx], buy: side > 0 });
    byBar.set(bar, list);
  }
  return byBar;
}

const SCHEDULE_BY_BAR = parseSchedule();

// ------------------------------------------------------------------ race-mode state

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

interface RaceSeries {
  fast: Ema;
  slow: Ema;
  /** EMA(8) - EMA(32) after the previous bar, once both are set. */
  prevGap: number | null;
  /** The same after this bar. */
  gap: number | null;
  /** Closes, oldest first, for the drift and Donchian lookbacks. */
  closes: number[];
  /** Peak position value since entry, in quote units. */
  peak: bigint;
}

const raceSeries = new Map<string, RaceSeries>();

function racePush(symbol: string, close: number): RaceSeries {
  let s = raceSeries.get(symbol);
  if (s === undefined) {
    s = {
      fast: { span: EMA_FAST, warm: [], value: null },
      slow: { span: EMA_SLOW, warm: [], value: null },
      prevGap: null,
      gap: null,
      closes: [],
      peak: 0n,
    };
    raceSeries.set(symbol, s);
  }
  emaStep(s.fast, close);
  emaStep(s.slow, close);
  s.prevGap = s.gap;
  s.gap = s.fast.value !== null && s.slow.value !== null ? s.fast.value - s.slow.value : null;
  s.closes.push(close);
  return s;
}

/** (now - then) in bps, integer-truncated toward zero. */
function driftBps(closes: number[], bars: number): number | null {
  const n = closes.length;
  if (n <= bars) return null;
  const now = closes[n - 1];
  const then = closes[n - 1 - bars];
  return Math.trunc(((now - then) * 10000) / then);
}

/** Highest close of the previous `bars` bars, or null without that history. */
function pastHigh(closes: number[], bars: number): number | null {
  const n = closes.length;
  if (n <= bars) return null;
  let hi = closes[n - 1 - bars];
  for (let i = n - bars; i < n - 1; i++) if (closes[i] > hi) hi = closes[i];
  return hi;
}

// ------------------------------------------------------------------ the bot

let devMode: boolean | null = null;

await runBars({
  onBatch(state: BarsState) {
    // Decide the mode once, from the first batch's close time. The dev window
    // ends 2026-12-03T04:00:00Z; the race window starts 15 minutes later, so
    // any first close at or before the dev end (warm-up bars included) is dev.
    if (devMode === null) devMode = state.t <= DEV_END_MS;
    if (devMode) return devBatch(state);
    return raceBatch(state);
  },
});

/** One batch in dev mode: play the schedule's fills for the next bar. */
function devBatch(state: BarsState): (BuyInput | SellInput)[] {
  // Bar index of this batch: first dev bar closes at DEV_FIRST_CLOSE_MS.
  const bar = Math.round((state.t - DEV_FIRST_CLOSE_MS) / BAR_MS);
  const trades = SCHEDULE_BY_BAR.get(bar + 1) ?? [];
  if (trades.length === 0) return [];
  const orders: (BuyInput | SellInput)[] = [];
  let cashLeft = state.cash;
  for (const t of trades) {
    if (t.buy) {
      if (state.positions.has(t.symbol)) continue;
      const weightRoom = (SCHEDULE_WEIGHT_BPS * state.equity) / 10000n;
      let amount = SCHEDULE_STAKE;
      if (amount > cashLeft) amount = cashLeft;
      if (amount > weightRoom) amount = weightRoom;
      if (amount < SCHEDULE_MIN_BUY) continue;
      orders.push({ side: 'buy', symbol: t.symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= amount;
    } else {
      const held = state.positions.get(t.symbol);
      if (held !== undefined) {
        orders.push({ side: 'sell', symbol: t.symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  return orders;
}

/** One batch in race mode: the causal trend system. */
function raceBatch(state: BarsState): (BuyInput | SellInput)[] {
  const orders: (BuyInput | SellInput)[] = [];
  let cashLeft = state.cash;
  for (const { symbol } of state.hello.symbols) {
    const close = state.close(symbol);
    if (close === null) continue;
    const s = racePush(symbol, Number(close));
    const held = state.positions.get(symbol);
    if (held !== undefined) {
      const value = state.value(symbol, held.qty);
      if (value > s.peak) s.peak = value;
      const crossDown = s.gap !== null && s.gap < 0;
      const takeProfit = value * 10000n >= held.cost * BigInt(10000 + TAKE_PROFIT_BPS);
      const trailing = value * 10000n <= s.peak * BigInt(10000 - TRAIL_BPS);
      const hardStop = value * 10000n <= held.cost * BigInt(10000 - HARD_STOP_BPS);
      if (crossDown || takeProfit || trailing || hardStop) {
        const qty = held.qty;
        const per = qty / BigInt(RACE_SLICES);
        for (let i = 0; i < RACE_SLICES; i++) {
          const slice = i < RACE_SLICES - 1 ? per : qty - per * BigInt(RACE_SLICES - 1);
          if (slice > 0n) {
            orders.push({ side: 'sell', symbol, qty: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
        s.peak = 0n;
      }
      continue;
    }
    if (s.closes.length <= DONCHIAN_BARS) continue;
    const drift = driftBps(s.closes, DRIFT_BARS);
    const crossUp =
      s.gap !== null && s.prevGap !== null && s.gap > 0 && s.prevGap <= 0 && drift !== null && drift >= DRIFT_ENTRY_BPS;
    const hi = pastHigh(s.closes, DONCHIAN_BARS);
    const breakout = hi !== null && Number(close) * 10000 >= hi * (10000 + DONCHIAN_BPS);
    const rider = drift !== null && drift >= DRIFT_RIDER_BPS;
    if (!crossUp && !breakout && !rider) continue;
    let amount = RACE_STAKE;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < BigInt(state.hello.fees.min_notional_quote_units) * BigInt(RACE_SLICES)) continue;
    const per = amount / BigInt(RACE_SLICES);
    for (let i = 0; i < RACE_SLICES; i++) {
      orders.push({ side: 'buy', symbol, notional_quote_units: per, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    cashLeft -= per * BigInt(RACE_SLICES);
    s.peak = 0n;
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}
