// v5 "Two-Engine Swing Rider" — stocks-race-24h-20261202-0400
//
// Angle (built from the dev-window data, not from any earlier entry):
// the four xStocks split cleanly into two movers and two near-flat
// tickers. NVDAX moves ~9.4 bps per 1-minute bar and TSLAX ~5.0 bps,
// while QQQX (~2.1 bps) and SPYX (~1.4 bps) barely move further in an
// hour than one round trip costs (~42 bps in fees, slippage and impact),
// so this bot does not trade QQQX or SPYX at all.
//
// Two independent engines share one position per symbol:
//
//  1. TREND RIDE — enter only on a genuine multi-hour push: the 60-bar
//     log return crossing above 100 bps (NVDAX) / 80 bps (TSLAX) while
//     the close sits above its 60-bar average. One full-size entry
//     (50% of equity), then the position is worked, not dumped:
//     ladder sells of a quarter at +100 / +160 / +220 / +280 bps over
//     average cost, pyramid refills of 10% of equity (up to four) while
//     the 60-bar return stays above 120 bps, a trailing stop 110 bps
//     under the highest close since entry, a hard stop at -150 bps and
//     a 400-bar maximum hold.
//
//  2. RANGE SWING (NVDAX only) — when the long trend is flat
//     (240-bar return above -50 bps) but the 120-bar range is wide
//     (>= 150 bps), buy within 20 bps of the 120-bar low and sell
//     back toward the top: a third at +60 bps, a third at +100 bps,
//     the rest at +130 bps, -100 bps, or within 30 bps of the 120-bar
//     high.
//
// Every threshold was chosen from the dev window's own statistics
// (per-bar volatility, 60/120/240-bar return distributions, and a
// from-scratch Python replay that mimics the harness fill model:
// next-bar open, 10 bps fee, 5 bps slippage, constant-product impact
// against the bar's open depth). Nothing here reads the clock, the
// environment, or any randomness: the bot is a pure function of the
// bars it has been sent, so two runs produce identical orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ types

type Mode = 'trend' | 'range' | null;

interface SymState {
  mode: Mode;
  entrySeq: number;
  peak: number; // highest close (USD) since entry
  ladderSold: number; // trend ladder rungs already taken
  rangeSold: number; // range ladder rungs already taken
  adds: number; // pyramid refills already taken
  lastExitSeq: number;
}

// ------------------------------------------------------------------ config

const TRADE_SYMBOLS = ['NVDAX', 'TSLAX'] as const;
const TREND_THRESHOLD_BPS: Record<string, number> = { NVDAX: 100, TSLAX: 80 };
const LADDER_BPS = [100, 160, 220, 280]; // trend partial sells, 25% each
const RANGE_LADDER_BPS = [60, 100]; // range partial sells, 1/3 each
const TRAIL_BPS = 110;
const HARD_STOP_BPS = -150;
const MAX_HOLD_BARS = 400;
const COOLDOWN_BARS = 5;
const MAX_SLIPPAGE_BPS = 300;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in micro-USDC

// ------------------------------------------------------------------ helpers

function logRetBps(closes: number[], i: number, n: number): number | null {
  if (i < n) return null;
  return Math.log(closes[i] / closes[i - n]) * 10000;
}

function sma(closes: number[], i: number, n: number): number | null {
  if (i + 1 < n) return null;
  let s = 0;
  for (let j = i - n + 1; j <= i; j++) s += closes[j];
  return s / n;
}

function windowHigh(closes: number[], i: number, n: number): number {
  let hi = -Infinity;
  for (let j = Math.max(0, i - n + 1); j <= i; j++) if (closes[j] > hi) hi = closes[j];
  return hi;
}

function windowLow(closes: number[], i: number, n: number): number {
  let lo = Infinity;
  for (let j = Math.max(0, i - n + 1); j <= i; j++) if (closes[j] < lo) lo = closes[j];
  return lo;
}

// ------------------------------------------------------------------ bot

const closes = new Map<string, number[]>();
const sym = new Map<string, SymState>();

function freshState(): SymState {
  return { mode: null, entrySeq: 0, peak: 0, ladderSold: 0, rangeSold: 0, adds: 0, lastExitSeq: -1e9 };
}

function closeUsd(state: BarsState, symbol: string): number {
  const bar = state.latest.get(symbol);
  if (bar === undefined) return NaN;
  const scale = state.symbols.get(symbol)?.price_scale ?? 7;
  return Number(BigInt(bar.c)) / 10 ** scale;
}

function buyOrder(state: BarsState, symbol: string, fracBpsOfEquity: bigint, cashLeft: bigint): OrderInput | null {
  let notional = (state.equity * fracBpsOfEquity) / 10000n;
  const room = state.weightRoom(symbol);
  if (notional > room) notional = room;
  if (notional > cashLeft) notional = cashLeft;
  if (notional < MIN_NOTIONAL) return null;
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellOrder(state: BarsState, symbol: string, fracNum: bigint, fracDen: bigint): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty <= 0n) return null;
  const qty = (pos.qty * fracNum) / fracDen;
  if (qty <= 0n) return null;
  if (fracNum < fracDen) {
    // Partial sell: must clear the $1 minimum notional at the latest close.
    if (state.value(symbol, qty) < MIN_NOTIONAL) return null;
  }
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

// Position PnL in bps over average cost (cost includes fees, as the
// harness books it). Null when flat.
function positionBps(state: BarsState, symbol: string): number | null {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty <= 0n || pos.cost <= 0n) return null;
  const value = state.value(symbol, pos.qty);
  return (Number(value) / Number(pos.cost) - 1) * 10000;
}

function decideSymbol(state: BarsState, symbol: string, cashLeft: bigint): OrderInput | null {
  const hist = closes.get(symbol);
  if (hist === undefined || hist.length < 251) return null;
  const i = hist.length - 1;
  const close = hist[i];
  const st = sym.get(symbol) ?? freshState();
  sym.set(symbol, st);
  const pos = state.positions.get(symbol);
  const held = pos !== undefined && pos.qty > 0n;

  if (held) {
    if (close > st.peak) st.peak = close;
    const pb = positionBps(state, symbol);
    if (pb === null) return null;

    if (st.mode === 'trend') {
      const trailBps = (st.peak / close - 1) * 10000;
      const rung = st.ladderSold;
      if (rung < LADDER_BPS.length && pb >= LADDER_BPS[rung]) {
        st.ladderSold += 1;
        return sellOrder(state, symbol, 1n, 4n);
      }
      if (st.adds < 4 && state.seq - st.entrySeq >= 30) {
        const r60 = logRetBps(hist, i, 60);
        if (r60 !== null && r60 >= 120) {
          st.adds += 1;
          return buyOrder(state, symbol, 1000n, cashLeft);
        }
      }
      if (trailBps >= TRAIL_BPS || pb <= HARD_STOP_BPS || state.seq - st.entrySeq >= MAX_HOLD_BARS) {
        st.mode = null;
        st.lastExitSeq = state.seq;
        return sellOrder(state, symbol, 1n, 1n);
      }
      return null;
    }

    // Range mode.
    const hi120 = windowHigh(hist, i, 120);
    const rung = st.rangeSold;
    if (rung < RANGE_LADDER_BPS.length && pb >= RANGE_LADDER_BPS[rung]) {
      st.rangeSold += 1;
      return sellOrder(state, symbol, 1n, 3n);
    }
    const nearHighBps = (hi120 / close - 1) * 10000;
    if (pb >= 130 || pb <= -100 || nearHighBps <= 30) {
      st.mode = null;
      st.lastExitSeq = state.seq;
      return sellOrder(state, symbol, 1n, 1n);
    }
    return null;
  }

  // Flat: entries.
  if (state.seq - st.lastExitSeq < COOLDOWN_BARS) return null;

  const r60 = logRetBps(hist, i, 60);
  const r60Prev = logRetBps(hist, i - 1, 60);
  const avg60 = sma(hist, i, 60);
  if (r60 !== null && r60Prev !== null && avg60 !== null) {
    const th = TREND_THRESHOLD_BPS[symbol] ?? 100;
    if (r60 >= th && r60Prev < th && close > avg60) {
      st.mode = 'trend';
      st.entrySeq = state.seq;
      st.peak = close;
      st.ladderSold = 0;
      st.rangeSold = 0;
      st.adds = 0;
      return buyOrder(state, symbol, 5000n, cashLeft);
    }
  }

  if (symbol === 'NVDAX') {
    const lo120 = windowLow(hist, i, 120);
    const hi120 = windowHigh(hist, i, 120);
    const rangeBps = (hi120 / lo120 - 1) * 10000;
    const r240 = logRetBps(hist, i, 240);
    const offLowBps = (close / lo120 - 1) * 10000;
    if (rangeBps >= 150 && r240 !== null && r240 >= -50 && offLowBps <= 20) {
      st.mode = 'range';
      st.entrySeq = state.seq;
      st.peak = close;
      st.ladderSold = 0;
      st.rangeSold = 0;
      st.adds = 0;
      return buyOrder(state, symbol, 4000n, cashLeft);
    }
  }
  return null;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    if (state.warmingUp) return [];
    for (const bar of batch.bars) {
      const list = closes.get(bar.symbol) ?? [];
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 7;
      list.push(Number(BigInt(bar.c)) / 10 ** scale);
      closes.set(bar.symbol, list);
      if (!sym.has(bar.symbol)) sym.set(bar.symbol, freshState());
    }
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    for (const symbol of TRADE_SYMBOLS) {
      if (state.latest.get(symbol) === undefined) continue;
      const order = decideSymbol(state, symbol, cashLeft);
      if (order === null) continue;
      if (order.side === 'buy') cashLeft -= BigInt(order.notional_quote_units);
      orders.push(order);
    }
    return orders;
  },
});
