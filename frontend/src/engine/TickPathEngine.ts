import type { OHLCV, ReplayTick, ReplayTickSource } from '@luxalgo/vela';
import type { Mt5HistoricalTick, Mt5Provider } from '../providers/Mt5Provider';

export type TickResolutionMode = 'smart' | 'raw';

export interface ReplayTickSourceInfo {
  mode: 'real' | 'synthetic';
  rawCount: number;
  stepCount: number;
  barTime: number;
}

export interface IntrabarTickPoint {
  time_ms: number;
  price: number;
  bid: number;
  ask: number;
  high: number;
  low: number;
  volume: number;
  isReal: boolean;
}

/**
 * Deterministic fast PRNG (Mulberry32) seeded by bar timestamp so synthetic
 * fallback paths are reproducible across replays and backtest runs.
 */
function seededRng(seed: number): () => number {
  let a = (seed >>> 0) || 1;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Synthesize a realistic intrabar Brownian-bridge tick path bounded strictly in
 * [bar.low, bar.high] when broker tick history is unavailable for ancient bars.
 * Bullish bars visit low -> high -> close; bearish bars visit high -> low -> close.
 */
export function synthesizeRealisticBarTicks(
  bar: OHLCV,
  steps = 24,
  endMs?: number,
  spreadPrice = 0,
): IntrabarTickPoint[] {
  const count = Math.max(4, Math.min(120, Math.floor(steps)));
  const spanMs = Math.max(1000, (endMs ?? bar.time + 60_000) - bar.time);
  const rng = seededRng(Math.floor(bar.time / 1000) ^ Math.floor(bar.close * 10000));
  const bullish = bar.close >= bar.open;
  const firstExtreme = bullish ? bar.low : bar.high;
  const secondExtreme = bullish ? bar.high : bar.low;
  const range = Math.max(0, bar.high - bar.low);
  const halfSpread = Math.max(0, spreadPrice * 0.5);

  // Waypoints: open -> firstExtreme -> secondExtreme -> close
  const i1 = Math.max(1, Math.floor(count * (0.2 + rng() * 0.15)));
  const i2 = Math.max(i1 + 1, Math.floor(count * (0.65 + rng() * 0.15)));
  const lastIdx = count - 1;

  const prices: number[] = new Array(count);
  prices[0] = bar.open;
  prices[i1] = firstExtreme;
  prices[i2] = secondExtreme;
  prices[lastIdx] = bar.close;

  const fillBridge = (start: number, end: number) => {
    const p0 = prices[start];
    const p1 = prices[end];
    const len = end - start;
    if (len <= 1) return;
    for (let k = 1; k < len; k++) {
      const frac = k / len;
      const linear = p0 + (p1 - p0) * frac;
      // Bridge variance vanishes at endpoints
      const jitterScale = range * 0.12 * Math.sin(Math.PI * frac);
      const jitter = (rng() - 0.5) * 2 * jitterScale;
      const clamped = Math.max(bar.low, Math.min(bar.high, linear + jitter));
      prices[start + k] = clamped;
    }
  };

  fillBridge(0, i1);
  fillBridge(i1, i2);
  fillBridge(i2, lastIdx);

  const totalVol = typeof bar.volume === 'number' && Number.isFinite(bar.volume) ? bar.volume : count;
  const perVol = totalVol / count;
  const points: IntrabarTickPoint[] = [];

  for (let i = 0; i < count; i++) {
    const p = prices[i];
    const ts = bar.time + Math.floor((spanMs * i) / count);
    points.push({
      time_ms: ts,
      price: p,
      bid: p - halfSpread,
      ask: p + halfSpread,
      high: p,
      low: p,
      volume: perVol,
      isReal: false,
    });
  }
  return points;
}

/**
 * Convert real MT5 historical ticks for a bar into Vela ReplayTick[] updates.
 * When rawTicks exceeds maxSteps, consecutive ticks are bucketed while preserving
 * exact intrabar high/low extremes and volume in each ReplayTick slice.
 */
export function buildReplayTicksFromRaw(
  bar: OHLCV,
  rawTicks: readonly Mt5HistoricalTick[],
  maxSteps = 80,
): ReplayTick[] {
  if (rawTicks.length === 0) {
    return [];
  }

  const limit = Math.max(4, Math.floor(maxSteps));
  const result: ReplayTick[] = [];

  if (rawTicks.length <= limit) {
    for (let i = 0; i < rawTicks.length; i++) {
      const tk = rawTicks[i];
      const tickObj: ReplayTick = {
        price: tk.price,
        volume: tk.volume,
      };
      if (i === 0) {
        tickObj.open = bar.open;
      }
      result.push(tickObj);
    }
  } else {
    const step = rawTicks.length / limit;
    for (let b = 0; b < limit; b++) {
      const start = Math.floor(b * step);
      const end = Math.min(rawTicks.length, Math.floor((b + 1) * step));
      if (start >= end) continue;
      let hi = rawTicks[start].price;
      let lo = rawTicks[start].price;
      let vol = 0;
      for (let j = start; j < end; j++) {
        const p = rawTicks[j].price;
        if (p > hi) hi = p;
        if (p < lo) lo = p;
        vol += rawTicks[j].volume;
      }
      const closePrice = rawTicks[end - 1].price;
      const tickObj: ReplayTick = {
        price: closePrice,
        high: hi,
        low: lo,
        volume: vol,
      };
      if (result.length === 0) {
        tickObj.open = bar.open;
      }
      result.push(tickObj);
    }
  }

  // Ensure the final tick settles cleanly on the stored OHLCV bar close & extremes
  if (result.length > 0) {
    const last = result[result.length - 1];
    last.price = bar.close;
    last.high = Math.max(last.high ?? last.price, bar.close);
    last.low = Math.min(last.low ?? last.price, bar.close);
  }
  return result;
}

/**
 * Create a Vela ReplayTickSource backed by real MT5 historical ticks (with
 * window prefetching to minimize HTTP round-trips) and automatic deterministic
 * synthetic tick fallback for ancient bars without broker tick history.
 */
export function createMt5ReplayTickSource(
  provider: Mt5Provider,
  getSymbol: () => string,
  options?: {
    getResolution?: () => TickResolutionMode;
    onSourceUsed?: (info: ReplayTickSourceInfo) => void;
  },
): ReplayTickSource {
  let prefetchedSymbol = '';
  let prefetchedFrom = 0;
  let prefetchedTo = 0;
  let prefetchedTicks: Mt5HistoricalTick[] = [];

  const ensureWindow = async (
    symbol: string,
    fromMs: number,
    endMs: number,
    signal: AbortSignal,
  ): Promise<Mt5HistoricalTick[]> => {
    const cleanSym = symbol.toUpperCase();
    if (
      prefetchedSymbol === cleanSym &&
      fromMs >= prefetchedFrom &&
      endMs <= prefetchedTo
    ) {
      return prefetchedTicks.filter((t) => t.time_ms >= fromMs && t.time_ms < endMs);
    }

    const barSpan = Math.max(1000, endMs - fromMs);
    // Batch prefetch up to 8 bars ahead (capped at 60 minutes) for smooth playback
    const batchSpan = Math.min(Math.max(barSpan * 8, barSpan), 3_600_000);
    const fetchTo = Math.max(endMs, fromMs + batchSpan);

    const res = await provider.getHistoricalTicks(symbol, fromMs, fetchTo, {
      maxTicks: 40_000,
      signal,
    });
    prefetchedSymbol = cleanSym;
    prefetchedFrom = fromMs;
    prefetchedTo = fetchTo;
    prefetchedTicks = res.ticks;

    return prefetchedTicks.filter((t) => t.time_ms >= fromMs && t.time_ms < endMs);
  };

  return async (bar, { end, signal }) => {
    const symbol = getSymbol();
    const resolution = options?.getResolution?.() ?? 'smart';
    const maxSteps = resolution === 'raw' ? 400 : 60;

    if (symbol && end > bar.time) {
      try {
        const rawTicks = await ensureWindow(symbol, bar.time, end, signal);
        if (signal.aborted) {
          return [];
        }
        if (rawTicks.length > 0) {
          const replayTicks = buildReplayTicksFromRaw(bar, rawTicks, maxSteps);
          options?.onSourceUsed?.({
            mode: 'real',
            rawCount: rawTicks.length,
            stepCount: replayTicks.length,
            barTime: bar.time,
          });
          return replayTicks;
        }
      } catch {
        if (signal.aborted) {
          return [];
        }
        // Fall through to deterministic synthetic tick path
      }
    }

    const synth = synthesizeRealisticBarTicks(bar, 24, end);
    const replayTicks: ReplayTick[] = synth.map((pt, idx) => ({
      price: pt.price,
      open: idx === 0 ? bar.open : undefined,
      volume: pt.volume,
    }));
    options?.onSourceUsed?.({
      mode: 'synthetic',
      rawCount: 0,
      stepCount: replayTicks.length,
      barTime: bar.time,
    });
    return replayTicks;
  };
}
