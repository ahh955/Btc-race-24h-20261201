import { BarsState, runBars, type Bar, type Batch } from './vendor/makefun-bars.ts';

// Retuned volatility-compression + grind-rider (v2).
// BUG FIX vs v1: fill.fill_bar is a millisecond TIMESTAMP, not a bar index.
// Using it for entryFillBar/cooldownUntil froze the bot after its first trade
// (cooldownUntil became ~1.8e12, so state.seq < cooldownUntil forever).
// Now state.seq (the bar index) is used for both.
// Parameters are kept together for repeatable local sweeps via kit grade-local.
const PARAMS = {
  coilBars: 18,
  compressionRatio: 0.8,
  breakoutAtr: 0.2,
  trailAtr: 2.5,
  trailArmAtr: 1.0,
  stopAtr: 1.8,
  trailBps: 200,
  trailArmBps: 50,
  stopBps: 150,
  maxHoldBars: 1200,
  cooldownBars: 360,
  positionBps: 10000,
  trendMode: 1,
  trendEmaFast: 30,
  trendEmaSlow: 90,
  trendSlopeBars: 30,
  trendLookback: 18,
  dipAtr: 0.5,
};

const SYMBOL = 'CBBTC';
const BPS = 10_000n;
const history: Bar[] = [];
let pendingBuy = false;
let pendingSell = false;
let pendingEntryAtr = 0;
let entryPrice = 0;
let entryAtr = 0;
let entryFillBar = -1;
let peakClose = 0;
let cooldownUntil = 0;

function number(value: string): number {
  return Number(value);
}

function trueRange(bars: Bar[], index: number): number {
  const high = number(bars[index]!.h);
  const low = number(bars[index]!.l);
  const close = number(bars[index]!.c);
  const previousClose = number(bars[index - 1]!.c);
  return Math.max(high - low, Math.abs(high - previousClose), Math.abs(low - previousClose));
}

function averageRange(bars: Bar[], endExclusive: number, length: number): number {
  const start = endExclusive - length;
  if (start < 1) return 0;
  let total = 0;
  for (let i = start; i < endExclusive; i++) total += trueRange(bars, i);
  return total / length;
}

function closes(): number[] {
  const out: number[] = [];
  for (const b of history) out.push(number(b.c));
  return out;
}

function ema(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = new Array(values.length).fill(0);
  let prev = values[0]!;
  out[0] = prev;
  for (let i = 1; i < values.length; i++) {
    prev = values[i]! * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function entrySignal(): { atr: number } | null {
  const n = history.length;
  const length = PARAMS.coilBars;
  if (n < length * 4 + 10) return null;

  // Trigger 1: volatility-compression release.
  // All channel and volatility values stop before the current bar; the current close is only the trigger.
  const recentEnd = n - 1;
  const recentStart = recentEnd - length;
  const baseStart = recentStart - length * 3;
  const recentAtr = averageRange(history, recentEnd, length);
  const baseAtr = averageRange(history, recentStart, length * 3);
  if (recentAtr > 0 && baseAtr > 0 && recentAtr <= baseAtr * PARAMS.compressionRatio) {
    let ceiling = 0;
    for (let i = recentStart; i < recentEnd; i++) ceiling = Math.max(ceiling, number(history[i]!.h));
    const current = history[n - 1]!;
    const close = number(current.c);
    const open = number(current.o);
    const confirmation = number(history[n - 8]!.c);
    if (close > ceiling + recentAtr * PARAMS.breakoutAtr && close > open && close > confirmation) {
      return { atr: recentAtr };
    }
  }

  // Trigger 2: trend rider (mode 0 disables it).
  if (PARAMS.trendMode !== 0 && n >= PARAMS.trendEmaSlow + PARAMS.trendSlopeBars + 2) {
    const cs = closes();
    const fast = ema(cs, PARAMS.trendEmaFast);
    const slow = ema(cs, PARAMS.trendEmaSlow);
    const last = n - 1;
    const prev = last - PARAMS.trendSlopeBars;
    const current = history[last]!;
    const close = number(current.c);
    const open = number(current.o);
    const atr = averageRange(history, last, length);
    if (atr <= 0) return null;
    const uptrend = fast[last]! > slow[last]! && fast[last]! > fast[prev]! && slow[last]! > slow[prev]!;
    if (!uptrend) return null;
    if (PARAMS.trendMode === 1) {
      // Momentum rider: buy the grind while it runs.
      if (close > fast[last]! && close > number(history[last - PARAMS.trendLookback]!.c) && close > open) {
        return { atr };
      }
    } else {
      // Dip-buy rider: buy the turn up off the fast EMA, not the top.
      // Price pulled back to within dipAtr of the fast EMA (or below it),
      // still above the slow EMA, and turning up (close > open, close > prev close).
      const prevClose = number(history[last - 1]!.c);
      if (
        close > slow[last]! &&
        close <= fast[last]! + atr * PARAMS.dipAtr &&
        close > open &&
        close > prevClose
      ) {
        return { atr };
      }
    }
  }

  return null;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const bar = batch.bars.find((candidate) => candidate.symbol === SYMBOL);
    if (bar) history.push(bar);

    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        pendingBuy = false;
        if (fill.status === 'filled') {
          entryPrice = number(fill.price);
          entryAtr = pendingEntryAtr;
          // fill.fill_bar is a millisecond timestamp, NOT a bar index.
          entryFillBar = state.seq;
          peakClose = Math.max(entryPrice, number(state.latest.get(SYMBOL)!.c));
        }
      } else if (fill.side === 'sell') {
        pendingSell = false;
        if (fill.status === 'filled') {
          cooldownUntil = state.seq + PARAMS.cooldownBars;
          entryPrice = 0;
          entryAtr = 0;
          entryFillBar = -1;
          peakClose = 0;
        }
      }
    }

    const position = state.positions.get(SYMBOL);
    if (!bar || state.warmingUp || state.seq >= 1439) return [];

    if (position && position.qty > 0n) {
      const close = number(bar.c);
      peakClose = Math.max(peakClose, close);
      const age = entryFillBar >= 0 ? state.seq - entryFillBar : 0;
      // Hard stop: percentage-based when stopBps > 0, else ATR-based.
      const hardStop = entryPrice > 0 && (PARAMS.stopBps > 0
        ? close <= entryPrice * (1 - PARAMS.stopBps / 10000)
        : close <= entryPrice - Math.max(entryAtr * PARAMS.stopAtr, entryPrice * 0.006));
      // Trailing stop: percentage-based when trailBps > 0 (wide, rides the grind),
      // else ATR-based. Armed only after the arm threshold is reached.
      const trailingStop = PARAMS.trailBps > 0
        ? peakClose >= entryPrice * (1 + PARAMS.trailArmBps / 10000) && close <= peakClose * (1 - PARAMS.trailBps / 10000)
        : peakClose >= entryPrice + entryAtr * PARAMS.trailArmAtr && close <= peakClose - entryAtr * PARAMS.trailAtr;
      const timeExit = age >= PARAMS.maxHoldBars;
      if (!pendingSell && (hardStop || trailingStop || timeExit)) {
        pendingSell = true;
        return [{ side: 'sell', symbol: SYMBOL, qty: position.qty, max_slippage_bps: 75, client_id: `s${state.seq}` }];
      }
      return [];
    }

    if (pendingBuy || state.seq < cooldownUntil) return [];
    const signal = entrySignal();
    if (!signal) return [];
    const sized = (state.equity * BigInt(PARAMS.positionBps)) / BPS;
    const notional = sized < state.weightRoom(SYMBOL) ? sized : state.weightRoom(SYMBOL);
    if (notional < 1_000_000n || notional > state.cash) return [];
    pendingBuy = true;
    pendingEntryAtr = signal.atr;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: 75, client_id: `b${state.seq}` }];
  },
});
