import type { OHLCV } from '@luxalgo/vela';

export interface ChartContextTarget {
  readonly market: {
    readonly symbol?: string;
    readonly provider?: string;
    readonly timeframe?: string;
    readonly bars?: number;
    readonly offline: boolean;
  };
  getVisibleRange(): { from: number; to: number } | null;
  indicators(): ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly language?: string;
    readonly visible: boolean;
  }>;
  readonly drawings: {
    all(): ReadonlyArray<{
      readonly id: string;
      readonly type: string;
      readonly paneId: string;
      readonly anchors: ReadonlyArray<{ time: number; price: number }>;
      readonly text?: { value: string };
      readonly visible: boolean;
      readonly props?: Record<string, unknown>;
    }>;
  };
  readonly marks: {
    all(): ReadonlyArray<{
      readonly id: string;
      readonly time: number;
      readonly title?: string;
      readonly group?: string;
      readonly tooltip?: string;
    }>;
  };
  readonly replay?: {
    readonly state: {
      readonly active: boolean;
      readonly playing: boolean;
      readonly cursorTime: number | null;
      readonly remaining: number;
    };
  };
}

export interface Mt5ContextBar extends OHLCV {
  spread?: number;
}

export interface BarCacheProviderLike {
  getCachedBars(symbol: string, timeframe: string): Mt5ContextBar[];
  getLatestTick?(symbol: string): {
    bid: number;
    ask: number;
    spread_points: number;
    spread_price: number;
  } | null;
}

export interface ContextActiveScriptSummary {
  id?: string;
  title: string;
  kind?: 'indicator' | 'strategy';
  barCount?: number;
  tradeCount?: number;
}

export interface PineManagerContextLike {
  listActive(): ContextActiveScriptSummary[];
}

export interface SwingPoint {
  time: number;
  price: number;
}

export interface ChartContextSnapshot {
  symbol: string;
  provider: string;
  timeframe: string;
  offline: boolean;
  replay: {
    active: boolean;
    playing: boolean;
    cursorTime: number | null;
    remaining: number;
  } | null;
  visibleRange: { from: number; to: number } | null;
  loadedRange: {
    fromTime: number;
    toTime: number;
    minPrice: number;
    maxPrice: number;
    barCount: number;
  } | null;
  bid: number | null;
  ask: number | null;
  spread_points: number | null;
  spread_price: number | null;
  lastBar: Mt5ContextBar | null;
  atr14: number | null;
  swings: {
    highs: SwingPoint[];
    lows: SwingPoint[];
  };
  recentBars: Mt5ContextBar[];
  indicators: Array<{
    id: string;
    title: string;
    language?: string;
    visible: boolean;
  }>;
  activeScripts: ContextActiveScriptSummary[];
  drawings: Array<{
    id: string;
    type: string;
    paneId: string;
    anchors: ReadonlyArray<{ time: number; price: number }>;
    label?: string;
    visible: boolean;
    source: 'ai' | 'ai_signal' | 'user';
  }>;
  marks: Array<{
    id: string;
    time: number;
    title?: string;
    group?: string;
    tooltip?: string;
  }>;
}

export function computeAtr14(bars: readonly OHLCV[]): number | null {
  if (bars.length < 2) {
    return null;
  }
  const trueRanges: number[] = [];
  for (let i = 1; i < bars.length; i += 1) {
    const curr = bars[i];
    const prevClose = bars[i - 1].close;
    const tr = Math.max(
      curr.high - curr.low,
      Math.abs(curr.high - prevClose),
      Math.abs(curr.low - prevClose),
    );
    if (Number.isFinite(tr)) {
      trueRanges.push(tr);
    }
  }
  if (trueRanges.length === 0) {
    return null;
  }
  const period = Math.min(14, trueRanges.length);
  let atr = 0;
  for (let i = 0; i < period; i += 1) {
    atr += trueRanges[i];
  }
  atr /= period;
  for (let i = period; i < trueRanges.length; i += 1) {
    atr = (atr * (period - 1) + trueRanges[i]) / period;
  }
  return Number(atr.toFixed(6));
}

export function detectSwings(
  bars: readonly OHLCV[],
  window = 3,
): { highs: SwingPoint[]; lows: SwingPoint[] } {
  const highs: SwingPoint[] = [];
  const lows: SwingPoint[] = [];
  if (bars.length < window * 2 + 1) {
    return { highs, lows };
  }

  for (let i = window; i < bars.length - window; i += 1) {
    const candidate = bars[i];
    let isHigh = true;
    let isLow = true;
    for (let j = i - window; j <= i + window; j += 1) {
      if (j === i) {
        continue;
      }
      if (bars[j].high >= candidate.high) {
        isHigh = false;
      }
      if (bars[j].low <= candidate.low) {
        isLow = false;
      }
      if (!isHigh && !isLow) {
        break;
      }
    }
    if (isHigh) {
      highs.push({ time: candidate.time, price: candidate.high });
    }
    if (isLow) {
      lows.push({ time: candidate.time, price: candidate.low });
    }
  }

  return {
    highs: highs.slice(-10),
    lows: lows.slice(-10),
  };
}

export function buildChartContext(
  chart: ChartContextTarget,
  provider: BarCacheProviderLike,
  pineManager?: PineManagerContextLike,
): ChartContextSnapshot {
  const symbol = (chart.market.symbol ?? '').replace(/^MT5:/i, '');
  const timeframe = chart.market.timeframe ?? '';
  const allBars = symbol && timeframe ? provider.getCachedBars(symbol, timeframe) : [];
  const replayState = chart.replay?.state ?? null;
  const replayCursor =
    replayState && replayState.active && replayState.cursorTime !== null
      ? replayState.cursorTime
      : null;
  const isReplaying = replayCursor !== null;
  const bars = isReplaying
    ? allBars.filter((b) => b.time <= replayCursor)
    : allBars;

  let loadedRange: ChartContextSnapshot['loadedRange'] = null;
  if (bars.length > 0) {
    let minPrice = Number.POSITIVE_INFINITY;
    let maxPrice = Number.NEGATIVE_INFINITY;
    for (const bar of bars) {
      if (bar.low < minPrice) minPrice = bar.low;
      if (bar.high > maxPrice) maxPrice = bar.high;
    }
    loadedRange = {
      fromTime: bars[0].time,
      toTime: bars[bars.length - 1].time,
      minPrice,
      maxPrice,
      barCount: bars.length,
    };
  }

  const recentBars = bars.slice(-150).map((b) => ({
    time: b.time,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
    ...(typeof b.spread === 'number' ? { spread: b.spread } : {}),
  }));

  const drawings = chart.drawings.all().map((d) => ({
    id: d.id,
    type: String(d.type),
    paneId: d.paneId,
    anchors: d.anchors.map((a) => ({ time: a.time, price: a.price })),
    label: d.text?.value,
    visible: d.visible,
    source:
      d.props?.source === 'ai_signal'
        ? ('ai_signal' as const)
        : d.props?.source === 'ai'
          ? ('ai' as const)
          : ('user' as const),
  }));

  const marks = chart.marks.all().map((m) => ({
    id: m.id,
    time: m.time,
    title: m.title,
    group: m.group,
    tooltip: m.tooltip,
  }));

  const tick = symbol ? provider.getLatestTick?.(symbol) ?? null : null;
  const lastBar = bars.length > 0 ? { ...bars[bars.length - 1] } : null;
  const pointEstimate = lastBar && lastBar.close < 20 ? 0.00001 : 0.01;
  const replaySpreadPts =
    isReplaying && lastBar && typeof lastBar.spread === 'number' && lastBar.spread >= 0
      ? lastBar.spread
      : null;
  const effectiveSpreadPoints = isReplaying
    ? (replaySpreadPts ?? 0)
    : (tick?.spread_points ?? null);
  const effectiveSpreadPrice = isReplaying
    ? (replaySpreadPts ?? 0) * pointEstimate
    : (tick?.spread_price ?? null);
  const effectiveBid = isReplaying ? (lastBar?.close ?? null) : (tick?.bid ?? null);
  const effectiveAsk = isReplaying
    ? (lastBar ? lastBar.close + (effectiveSpreadPrice ?? 0) : null)
    : (tick?.ask ?? null);

  return {
    symbol,
    provider: chart.market.provider ?? 'mt5',
    timeframe,
    offline: chart.market.offline,
    replay: isReplaying && replayState
      ? {
          active: true,
          playing: replayState.playing,
          cursorTime: replayState.cursorTime,
          remaining: replayState.remaining,
        }
      : null,
    visibleRange: chart.getVisibleRange(),
    loadedRange,
    bid: effectiveBid,
    ask: effectiveAsk,
    spread_points: effectiveSpreadPoints,
    spread_price: effectiveSpreadPrice,
    lastBar,
    atr14: computeAtr14(bars),
    swings: detectSwings(bars),
    recentBars,
    indicators: chart.indicators().map((ind) => ({
      id: ind.id,
      title: ind.title,
      language: ind.language,
      visible: ind.visible,
    })),
    activeScripts: pineManager?.listActive() ?? [],
    drawings,
    marks,
  };
}
