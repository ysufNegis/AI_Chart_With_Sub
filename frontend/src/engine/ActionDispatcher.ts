import type {
  DrawingPoint,
  DrawingStyle,
  DrawingText,
  MarkGroup,
  SerializedDrawing,
  ScriptRunResult,
  TimelineMark,
} from '@luxalgo/vela';
import {
  buildChartContext,
  type BarCacheProviderLike,
  type ChartContextTarget,
  type PineManagerContextLike,
} from '../context/ChartContextBuilder.ts';
import { paperTradingEngine } from './PaperTradingEngine.ts';
import type { PineExecutionReport, StrategyReportDetail } from './PineManager.ts';
import type { TradeSignalRecord } from './TradeSignalStore.ts';

export interface SignalStoreLike {
  upsert(signal: TradeSignalRecord): void;
  remove(signalId?: string | null): void;
}

export interface DispatcherChartLike extends ChartContextTarget {
  readonly drawings: {
    add(
      type: string,
      init?: {
        paneId?: string;
        anchors?: DrawingPoint[];
        style?: Partial<DrawingStyle>;
        text?: DrawingText;
        props?: Record<string, unknown>;
        zIndex?: number;
      },
    ): { readonly id: string } | null;
    removeMany(ids: readonly string[]): unknown;
    all(): ReadonlyArray<SerializedDrawing>;
  };
  readonly marks: {
    add(mark: TimelineMark): unknown;
    remove(id: string): unknown;
    all(): ReadonlyArray<TimelineMark>;
    defineGroup(group: MarkGroup): unknown;
    groups(): ReadonlyArray<MarkGroup>;
  };
  indicators(): ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly language?: string;
    readonly visible: boolean;
    remove(): void;
  }>;
  setMarket(next: { symbol?: string; timeframe?: string }): Promise<void>;
  runScript(source: string, options?: { language?: string; title?: string }): Promise<ScriptRunResult>;
}

export interface DispatcherPineManagerLike extends PineManagerContextLike {
  runScript(
    chart: DispatcherChartLike,
    source: string,
    options?: { title?: string; replaceId?: string },
  ): Promise<PineExecutionReport>;
  removeScript(id: string): boolean;
  getStrategyReport(scriptId: string): Promise<StrategyReportDetail | null>;
}

export interface DispatchResult {
  ok: boolean;
  data?: unknown;
  error?: string;
}

const SUPPORTED_DRAWING_TYPES = new Set([
  'trendline',
  'hline',
  'ray',
  'extendedline',
  'vline',
  'hray',
  'crossline',
  'box',
  'text',
  'parallelchannel',
  'regressionchannel',
  'fibretracement',
  'fibextension',
  'position',
  'fairvaluegap',
  'orderblock',
  'liquidity',
]);

const DRAWING_TYPE_ALIASES: Readonly<Record<string, string>> = {
  trend_line: 'trendline',
  line: 'trendline',
  horizontal_line: 'hline',
  horizontalline: 'hline',
  support: 'hline',
  resistance: 'hline',
  vertical_line: 'vline',
  verticalline: 'vline',
  horizontal_ray: 'hray',
  rectangle: 'box',
  rect: 'box',
  zone: 'box',
  channel: 'parallelchannel',
  parallel_channel: 'parallelchannel',
  fib: 'fibretracement',
  fibonacci: 'fibretracement',
  fvg: 'fairvaluegap',
  order_block: 'orderblock',
};

const TIMEFRAME_ALIASES: Readonly<Record<string, string>> = {
  '1': '1',
  '1m': '1',
  m1: '1',
  '5': '5',
  '5m': '5',
  m5: '5',
  '15': '15',
  '15m': '15',
  m15: '15',
  '30': '30',
  '30m': '30',
  m30: '30',
  '60': '60',
  '1h': '60',
  h1: '60',
  '240': '240',
  '4h': '240',
  h4: '240',
  '1d': '1D',
  d1: '1D',
  d: '1D',
  '1w': 'W',
  w1: 'W',
  w: 'W',
  '1mn': '1M',
  mn1: '1M',
};

const MIN_POINTS_BY_TYPE: Readonly<Record<string, number>> = {
  hline: 1,
  vline: 1,
  text: 1,
  crossline: 1,
  parallelchannel: 3,
  fibextension: 3,
};

const ONE_TRILLION_MS = 1_000_000_000_000;

function normalizeDrawingType(rawType: string): string {
  const key = rawType.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return DRAWING_TYPE_ALIASES[key] ?? key.replace(/_/g, '');
}

function normalizeTimeframe(rawTf: string): string {
  const trimmed = rawTf.trim();
  if (trimmed === '1M' || trimmed === '1D' || trimmed === 'W') {
    return trimmed;
  }
  const tickMatch = /^(\d*)\s*[tT]$/.exec(trimmed);
  if (tickMatch) {
    const count = tickMatch[1] ? parseInt(tickMatch[1], 10) : 1;
    if (Number.isFinite(count) && count >= 1) {
      return `${count}T`;
    }
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'm') {
    return '1M';
  }
  return TIMEFRAME_ALIASES[lower] ?? trimmed;
}

function parseLineStyle(raw: unknown): 'solid' | 'dashed' | 'dotted' | undefined {
  if (raw === 'solid' || raw === 'dashed' || raw === 'dotted') {
    return raw;
  }
  return undefined;
}

function parseDrawingStyle(raw: unknown): Partial<DrawingStyle> | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const style: Partial<DrawingStyle> = {};
  if (typeof obj.lineColor === 'string' && obj.lineColor.trim()) {
    style.lineColor = obj.lineColor.trim();
  } else if (typeof obj.color === 'string' && obj.color.trim()) {
    style.lineColor = obj.color.trim();
  }
  if (typeof obj.lineWidth === 'number' && Number.isFinite(obj.lineWidth) && obj.lineWidth > 0) {
    style.lineWidth = obj.lineWidth;
  } else if (typeof obj.width === 'number' && Number.isFinite(obj.width) && obj.width > 0) {
    style.lineWidth = obj.width;
  }
  const ls = parseLineStyle(obj.lineStyle);
  if (ls) {
    style.lineStyle = ls;
  }
  if (typeof obj.fillColor === 'string' && obj.fillColor.trim()) {
    style.fillColor = obj.fillColor.trim();
  }
  if (
    typeof obj.fillOpacity === 'number' &&
    Number.isFinite(obj.fillOpacity) &&
    obj.fillOpacity >= 0 &&
    obj.fillOpacity <= 1
  ) {
    style.fillOpacity = obj.fillOpacity;
  }
  if (typeof obj.extendLeft === 'boolean') style.extendLeft = obj.extendLeft;
  if (typeof obj.extendRight === 'boolean') style.extendRight = obj.extendRight;
  if (typeof obj.arrowLeft === 'boolean') style.arrowLeft = obj.arrowLeft;
  if (typeof obj.arrowRight === 'boolean') style.arrowRight = obj.arrowRight;
  return Object.keys(style).length > 0 ? style : undefined;
}

export class ActionDispatcher {
  private readonly getChart: () => DispatcherChartLike | null;
  private readonly provider: BarCacheProviderLike;
  private readonly pineManager: DispatcherPineManagerLike;
  private readonly signalStore?: SignalStoreLike;
  private readonly aiDrawingIds = new Set<string>();
  private readonly aiSignalDrawingIds = new Map<string, string[]>();
  private readonly aiMarkIds = new Set<string>();
  private markCounter = 0;

  constructor(deps: {
    getChart: () => DispatcherChartLike | null;
    provider: BarCacheProviderLike;
    pineManager: DispatcherPineManagerLike;
    signalStore?: SignalStoreLike;
  }) {
    this.getChart = deps.getChart;
    this.provider = deps.provider;
    this.pineManager = deps.pineManager;
    this.signalStore = deps.signalStore;
  }

  private getLoadedBars(chart: DispatcherChartLike) {
    const symbol = (chart.market.symbol ?? '').replace(/^MT5:/i, '');
    const timeframe = chart.market.timeframe ?? '';
    const allBars = symbol && timeframe ? this.provider.getCachedBars(symbol, timeframe) : [];
    const replayState = chart.replay?.state ?? null;
    if (replayState && replayState.active && replayState.cursorTime !== null) {
      const cursor = replayState.cursorTime;
      return allBars.filter((b) => b.time <= cursor);
    }
    return allBars;
  }

  private validateTimeMs(timeMs: unknown, chart: DispatcherChartLike): string | null {
    if (typeof timeMs !== 'number' || !Number.isFinite(timeMs) || timeMs <= 0) {
      return `Invalid timestamp (${String(timeMs)}): expected positive UTC epoch milliseconds.`;
    }
    if (timeMs < ONE_TRILLION_MS) {
      return `Invalid timestamp (${timeMs}): looks like seconds rather than UTC epoch milliseconds (must be >= ${ONE_TRILLION_MS}).`;
    }

    const bars = this.getLoadedBars(chart);
    if (bars.length === 0) {
      return null;
    }

    const earliest = bars[0].time;
    const latest = bars[bars.length - 1].time;
    const span = Math.max(latest - earliest, 60 * 60 * 1000);
    const step =
      bars.length >= 2
        ? Math.max(60_000, bars[bars.length - 1].time - bars[bars.length - 2].time)
        : 60_000;
    const minAllowed = earliest - span * 0.25;
    const maxAllowed = latest + Math.max(span * 0.5, step * 50);

    if (timeMs < minAllowed || timeMs > maxAllowed) {
      return `Timestamp ${timeMs} is outside loaded chart time range [${earliest}..${latest}] (allowed window [${Math.floor(minAllowed)}..${Math.ceil(maxAllowed)}]).`;
    }
    return null;
  }

  private validateDrawingPoints(
    rawPoints: unknown,
    drawingType: string,
    chart: DispatcherChartLike,
  ): { ok: true; anchors: DrawingPoint[] } | { ok: false; error: string } {
    if (!Array.isArray(rawPoints) || rawPoints.length === 0) {
      return { ok: false, error: 'Drawing requires a non-empty points array of {time, price}.' };
    }

    const minPoints = MIN_POINTS_BY_TYPE[drawingType] ?? 2;
    if (rawPoints.length < minPoints) {
      return {
        ok: false,
        error: `Drawing type '${drawingType}' requires at least ${minPoints} point(s), got ${rawPoints.length}.`,
      };
    }

    const bars = this.getLoadedBars(chart);
    let minPrice = 0;
    let maxPrice = 0;
    let minAllowedPrice = 0;
    let maxAllowedPrice = Number.POSITIVE_INFINITY;
    if (bars.length > 0) {
      minPrice = bars[0].low;
      maxPrice = bars[0].high;
      for (const b of bars) {
        if (b.low < minPrice) minPrice = b.low;
        if (b.high > maxPrice) maxPrice = b.high;
      }
      const lastClose = bars[bars.length - 1].close;
      const priceSpan = Math.max(maxPrice - minPrice, Math.abs(lastClose) * 0.05, 1e-5);
      minAllowedPrice = Math.max(1e-9, minPrice - priceSpan * 1.5);
      maxAllowedPrice = maxPrice + priceSpan * 1.5;
    }

    const anchors: DrawingPoint[] = [];
    for (let i = 0; i < rawPoints.length; i += 1) {
      const pt = rawPoints[i];
      if (!pt || typeof pt !== 'object') {
        return { ok: false, error: `Point[${i}] must be an object with {time, price}.` };
      }
      const rec = pt as Record<string, unknown>;
      const timeErr = this.validateTimeMs(rec.time, chart);
      if (timeErr) {
        return { ok: false, error: `Point[${i}].time invalid: ${timeErr}` };
      }
      const price = rec.price;
      if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
        return {
          ok: false,
          error: `Point[${i}].price invalid (${String(price)}): price must be a finite positive number.`,
        };
      }
      if (bars.length > 0 && (price < minAllowedPrice || price > maxAllowedPrice)) {
        return {
          ok: false,
          error: `Point[${i}].price ${price} is outside loaded chart price range [${minPrice}..${maxPrice}] (allowed [${minAllowedPrice.toFixed(6)}..${maxAllowedPrice.toFixed(6)}]).`,
        };
      }
      anchors.push({ time: rec.time as number, price });
    }

    return { ok: true, anchors };
  }

  private ensureAiMarkGroup(chart: DispatcherChartLike): void {
    const exists = chart.marks.groups().some((g) => g.id === 'ai');
    if (!exists) {
      chart.marks.defineGroup({ id: 'ai', label: 'AI Signals', visible: true });
    }
  }

  async dispatch(action: string, payload: Record<string, unknown> = {}): Promise<DispatchResult> {
    const chart = this.getChart();
    if (!chart) {
      return { ok: false, error: 'Chart instance is not ready yet.' };
    }

    try {
      switch (action) {
        case 'get_chart_context': {
          const ctx = buildChartContext(chart, this.provider, this.pineManager);
          return { ok: true, data: ctx };
        }

        case 'add_timeline_mark': {
          const timeMs = payload.time_ms;
          const timeErr = this.validateTimeMs(timeMs, chart);
          if (timeErr) {
            return { ok: false, error: timeErr };
          }
          const label = typeof payload.label === 'string' && payload.label.trim() ? payload.label.trim() : 'AI';
          const color = typeof payload.color === 'string' && payload.color.trim() ? payload.color.trim() : '#38bdf8';
          const text = typeof payload.text === 'string' ? payload.text : label;

          this.ensureAiMarkGroup(chart);
          this.markCounter += 1;
          const markId = `ai-mark-${Date.now()}-${this.markCounter}`;
          const letter = label.slice(0, 1).toUpperCase() || 'A';

          chart.marks.add({
            id: markId,
            time: timeMs as number,
            title: label,
            glyph: {
              shape: 'pin',
              color,
              letter,
            },
            tooltip: text,
            group: 'ai',
            content: { text },
          });
          this.aiMarkIds.add(markId);

          return {
            ok: true,
            data: {
              id: markId,
              time_ms: timeMs,
              label,
              color,
              group: 'ai',
            },
          };
        }

        case 'clear_ai_marks': {
          const idsToRemove = new Set<string>(this.aiMarkIds);
          for (const mark of chart.marks.all()) {
            if (mark.group === 'ai') {
              idsToRemove.add(mark.id);
            }
          }
          const removedIds = Array.from(idsToRemove);
          for (const id of removedIds) {
            chart.marks.remove(id);
          }
          this.aiMarkIds.clear();
          return {
            ok: true,
            data: {
              removedCount: removedIds.length,
              removedIds,
            },
          };
        }

        case 'add_chart_drawing': {
          const rawType = typeof payload.drawing_type === 'string' ? payload.drawing_type : '';
          if (!rawType.trim()) {
            return { ok: false, error: 'drawing_type is required.' };
          }
          const drawingType = normalizeDrawingType(rawType);
          if (!SUPPORTED_DRAWING_TYPES.has(drawingType)) {
            return {
              ok: false,
              error: `Unsupported drawing_type '${rawType}'. Supported: ${Array.from(SUPPORTED_DRAWING_TYPES).join(', ')}.`,
            };
          }

          const validation = this.validateDrawingPoints(payload.points, drawingType, chart);
          if (!validation.ok) {
            return { ok: false, error: validation.error };
          }

          const style = parseDrawingStyle(payload.style);
          const labelStr = typeof payload.label === 'string' ? payload.label.trim() : '';
          const text: DrawingText | undefined = labelStr
            ? {
                value: labelStr,
                size: 'small',
                hAlign: 'center',
                vAlign: 'top',
              }
            : undefined;

          const created = chart.drawings.add(drawingType, {
            anchors: validation.anchors,
            style,
            text,
            props: { source: 'ai' },
          });

          if (!created) {
            return {
              ok: false,
              error: `Renderer rejected drawing '${drawingType}' (drawings unsupported or unmounted).`,
            };
          }
          this.aiDrawingIds.add(created.id);

          return {
            ok: true,
            data: {
              id: created.id,
              type: drawingType,
              anchors: validation.anchors,
              source: 'ai',
              label: labelStr || undefined,
            },
          };
        }

        case 'clear_ai_drawings': {
          const idsToRemove = new Set<string>(this.aiDrawingIds);
          for (const drawing of chart.drawings.all()) {
            if (drawing.props?.source === 'ai') {
              idsToRemove.add(drawing.id);
            }
          }
          const removedIds = Array.from(idsToRemove);
          if (removedIds.length > 0) {
            chart.drawings.removeMany(removedIds);
          }
          this.aiDrawingIds.clear();
          return {
            ok: true,
            data: {
              removedCount: removedIds.length,
              removedIds,
            },
          };
        }

        case 'run_strategy_script': {
          const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : 'AI Pine Script';
          const code = typeof payload.code === 'string' ? payload.code : '';
          if (!code.trim()) {
            return { ok: false, error: 'Pine Script code cannot be empty.' };
          }
          const report = await this.pineManager.runScript(chart, code, { title });
          if (!report.ok) {
            return {
              ok: false,
              data: report,
              error: report.error ?? 'Pine Script compilation/runtime failed.',
            };
          }
          return { ok: true, data: report };
        }

        case 'remove_script': {
          const scriptId = typeof payload.script_id === 'string' ? payload.script_id.trim() : '';
          if (!scriptId) {
            return { ok: false, error: 'script_id is required.' };
          }
          let removed = this.pineManager.removeScript(scriptId);
          if (!removed) {
            const matching = chart.indicators().find((ind) => ind.id === scriptId);
            if (matching) {
              matching.remove();
              removed = true;
            }
          }
          if (!removed) {
            return { ok: false, error: `No active script or indicator found with id '${scriptId}'.` };
          }
          return { ok: true, data: { removed: true, script_id: scriptId } };
        }

        case 'get_strategy_report': {
          const scriptId = typeof payload.script_id === 'string' ? payload.script_id.trim() : '';
          if (!scriptId) {
            return { ok: false, error: 'script_id is required.' };
          }
          const report = await this.pineManager.getStrategyReport(scriptId);
          if (!report) {
            return { ok: false, error: `No active strategy found with id '${scriptId}'.` };
          }
          return { ok: true, data: report };
        }

        case 'set_chart_symbol_timeframe': {
          const symbolRaw = typeof payload.symbol === 'string' ? payload.symbol.trim() : '';
          const tfRaw = typeof payload.timeframe === 'string' ? payload.timeframe.trim() : '';
          if (!symbolRaw && !tfRaw) {
            return { ok: false, error: 'Provide symbol and/or timeframe.' };
          }
          const next: { symbol?: string; timeframe?: string } = {};
          if (symbolRaw) {
            next.symbol = symbolRaw.replace(/^MT5:/i, '');
          }
          if (tfRaw) {
            next.timeframe = normalizeTimeframe(tfRaw);
          }
          await chart.setMarket(next);
          return {
            ok: true,
            data: {
              symbol: (chart.market.symbol ?? next.symbol ?? '').replace(/^MT5:/i, ''),
              timeframe: chart.market.timeframe ?? next.timeframe ?? '',
            },
          };
        }

        case 'execute_paper_trade': {
          const action = String(payload.action ?? 'market').trim().toLowerCase();
          const sym = (
            typeof payload.symbol === 'string' && payload.symbol.trim()
              ? payload.symbol
              : (chart.market.symbol ?? '')
          )
            .replace(/^MT5:/i, '')
            .trim();
          if (!sym) {
            return { ok: false, error: 'Active chart symbol is required for paper trade.' };
          }

          if (action === 'close_all') {
            const closed = paperTradingEngine.closeAllPositions(sym);
            const cancelled = paperTradingEngine.cancelAllOrders(sym);
            return { ok: true, data: { symbol: sym, closed, cancelled } };
          }

          const rawSide = String(payload.side ?? '').trim().toLowerCase();
          const side: 'buy' | 'sell' | null =
            rawSide === 'buy' || rawSide === 'long'
              ? 'buy'
              : rawSide === 'sell' || rawSide === 'short'
                ? 'sell'
                : null;
          if (!side) {
            return { ok: false, error: "side must be 'buy'/'long' or 'sell'/'short'." };
          }

          const qty = Math.max(0.01, Number(payload.qty ?? payload.volume ?? 0.1) || 0.1);
          const sl =
            typeof payload.sl === 'number' && Number.isFinite(payload.sl) && payload.sl > 0
              ? payload.sl
              : undefined;
          const tp =
            typeof payload.tp === 'number' && Number.isFinite(payload.tp) && payload.tp > 0
              ? payload.tp
              : undefined;
          const comment = typeof payload.comment === 'string' ? payload.comment : 'AI Paper';

          const loadedBars = this.getLoadedBars(chart);
          const currentBarPrice =
            loadedBars.length > 0 ? loadedBars[loadedBars.length - 1].close : undefined;

          if (action === 'limit' || action === 'stop') {
            const price = Number(payload.price);
            if (!Number.isFinite(price) || price <= 0) {
              return { ok: false, error: 'Pending limit/stop paper order requires a positive price.' };
            }
            const ord = paperTradingEngine.placePendingOrder(sym, side, action, qty, price, {
              sl,
              tp,
              comment,
            });
            if (!ord) {
              return { ok: false, error: 'Failed to place pending paper order.' };
            }
            return { ok: true, data: { order: ord } };
          }

          const pos = paperTradingEngine.placeMarketOrder(sym, side, qty, {
            sl,
            tp,
            comment,
            fallbackPrice: currentBarPrice,
          });
          if (!pos) {
            return { ok: false, error: 'Failed to open market paper position (no price available).' };
          }
          return { ok: true, data: { position: pos } };
        }

        case 'render_trade_signal': {
          const sig = (payload.signal ?? payload) as Partial<TradeSignalRecord>;
          if (!sig || !sig.id || !sig.direction) {
            return { ok: false, error: 'Signal payload missing id or direction.' };
          }
          this.signalStore?.upsert(sig as TradeSignalRecord);

          const dir = String(sig.direction).toUpperCase();
          if (dir === 'NEUTRAL') {
            return {
              ok: true,
              data: { id: sig.id, direction: 'NEUTRAL', drawnIds: [] },
            };
          }

          const bars = this.getLoadedBars(chart);
          const nowAnchor = bars.length > 0 ? bars[bars.length - 1].time : Date.now();
          const step =
            bars.length >= 2
              ? Math.max(60_000, bars[bars.length - 1].time - bars[bars.length - 2].time)
              : 3_600_000;
          const startTime = bars.length >= 12 ? bars[bars.length - 12].time : nowAnchor - step * 4;
          const endTime = nowAnchor + step * 18;

          const entryPrice = Number(sig.entry_price);
          const stopLoss = Number(sig.stop_loss);
          const tps = Array.isArray(sig.take_profits)
            ? sig.take_profits.map(Number).filter((v) => Number.isFinite(v) && v > 0)
            : [];

          if (!Number.isFinite(entryPrice) || !Number.isFinite(stopLoss) || tps.length === 0) {
            return { ok: false, error: 'Invalid entry/SL/TP values for render_trade_signal.' };
          }

          const drawnIds: string[] = [];
          const props = { source: 'ai_signal', signalId: sig.id };

          // Remove any previous overlays for the same signal ID
          const prevIds = this.aiSignalDrawingIds.get(sig.id);
          if (prevIds && prevIds.length > 0) {
            chart.drawings.removeMany(prevIds);
          }

          // 1. TP1 Green Zone Box
          const tp1 = tps[0];
          const tpBox = chart.drawings.add('box', {
            anchors: [
              { time: startTime, price: entryPrice },
              { time: endTime, price: tp1 },
            ],
            style: {
              lineColor: '#22c55e',
              lineWidth: 1,
              lineStyle: 'solid',
              fillColor: '#22c55e',
              fillOpacity: 0.16,
            },
            text: {
              value: `TP1 ${tp1}`,
              size: 'small',
              hAlign: 'right',
              vAlign: dir === 'LONG' ? 'top' : 'bottom',
            },
            props,
          });
          if (tpBox) drawnIds.push(tpBox.id);

          // 2. SL Red Zone Box
          const slBox = chart.drawings.add('box', {
            anchors: [
              { time: startTime, price: entryPrice },
              { time: endTime, price: stopLoss },
            ],
            style: {
              lineColor: '#ef4444',
              lineWidth: 1,
              lineStyle: 'solid',
              fillColor: '#ef4444',
              fillOpacity: 0.16,
            },
            text: {
              value: `SL ${stopLoss}`,
              size: 'small',
              hAlign: 'right',
              vAlign: dir === 'LONG' ? 'bottom' : 'top',
            },
            props,
          });
          if (slBox) drawnIds.push(slBox.id);

          // 3. Entry Horizontal Ray (Vela HorizontalRay anchorSchema is min:1, max:1)
          const netRrLabel = typeof sig.net_rr === 'number' ? ` | Net R:R ${sig.net_rr}` : '';
          const entryRay = chart.drawings.add('hray', {
            anchors: [{ time: startTime, price: entryPrice }],
            style: {
              lineColor: '#3b82f6',
              lineWidth: 2,
              lineStyle: 'solid',
            },
            text: {
              value: `${dir} @ ${entryPrice}${netRrLabel}`,
              size: 'small',
              hAlign: 'left',
              vAlign: 'top',
            },
            props,
          });
          if (entryRay) drawnIds.push(entryRay.id);

          // 4. Additional TP2+ horizontal rays (1 anchor each)
          for (let i = 1; i < tps.length; i += 1) {
            const tpLine = chart.drawings.add('hray', {
              anchors: [{ time: startTime, price: tps[i] }],
              style: {
                lineColor: '#10b981',
                lineWidth: 1,
                lineStyle: 'dashed',
              },
              text: {
                value: `TP${i + 1} ${tps[i]}`,
                size: 'small',
                hAlign: 'right',
                vAlign: 'top',
              },
              props,
            });
            if (tpLine) drawnIds.push(tpLine.id);
          }

          if (drawnIds.length === 0) {
            return {
              ok: false,
              error: 'Renderer rejected trade signal drawings (0 overlays created).',
            };
          }

          this.aiSignalDrawingIds.set(sig.id, drawnIds);
          return {
            ok: true,
            data: { id: sig.id, direction: dir, drawnIds },
          };
        }

        case 'clear_ai_signals': {
          const targetId =
            typeof payload.signal_id === 'string' && payload.signal_id.trim()
              ? payload.signal_id.trim()
              : null;
          const idsToRemove = new Set<string>();

          if (targetId) {
            for (const id of this.aiSignalDrawingIds.get(targetId) ?? []) {
              idsToRemove.add(id);
            }
            for (const d of chart.drawings.all()) {
              if (d.props?.source === 'ai_signal' && d.props?.signalId === targetId) {
                idsToRemove.add(d.id);
              }
            }
            this.aiSignalDrawingIds.delete(targetId);
            this.signalStore?.remove(targetId);
          } else {
            for (const list of this.aiSignalDrawingIds.values()) {
              for (const id of list) {
                idsToRemove.add(id);
              }
            }
            for (const d of chart.drawings.all()) {
              if (d.props?.source === 'ai_signal') {
                idsToRemove.add(d.id);
              }
            }
            this.aiSignalDrawingIds.clear();
            this.signalStore?.remove(null);
          }

          const removedIds = Array.from(idsToRemove);
          if (removedIds.length > 0) {
            chart.drawings.removeMany(removedIds);
          }
          return {
            ok: true,
            data: {
              removedCount: removedIds.length,
              removedIds,
              signal_id: targetId,
            },
          };
        }

        default:
          return { ok: false, error: `Unknown chart RPC action '${action}'.` };
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
