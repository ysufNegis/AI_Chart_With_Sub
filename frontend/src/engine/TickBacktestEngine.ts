import type { OHLCV, StrategyTrade } from '@luxalgo/vela';
import type { Mt5HistoricalTick, Mt5Provider } from '../providers/Mt5Provider';
import { synthesizeRealisticBarTicks, type IntrabarTickPoint } from './TickPathEngine';

export interface TickBacktestConfig {
  useRealTicks: boolean;
  slippagePoints: number;
  commissionPerTrade: number;
  stopLossPct?: number;
  takeProfitPct?: number;
}

export interface TickSimulatedTrade {
  index: number;
  side: 'long' | 'short';
  qty: number;
  entryTime: number;
  entryPrice: number;
  barEntryPrice: number;
  exitTime: number | null;
  exitPrice: number | null;
  barExitPrice: number | null;
  pnl: number;
  barPnl: number | null;
  spreadCost: number;
  slippageCost: number;
  mae: number;
  mfe: number;
  exitReason: 'signal' | 'sl' | 'tp' | 'open';
  ticksEvaluated: number;
  usedRealTicks: boolean;
}

export interface TickBacktestSummary {
  initialCapital: number;
  equity: number;
  netPnl: number;
  netPct: number;
  grossProfit: number;
  grossLoss: number;
  profitFactor: number;
  wins: number;
  losses: number;
  even: number;
  winRate: number;
  maxDrawdown: number;
  maxDrawdownPct: number;
  totalSpreadCost: number;
  totalSlippageCost: number;
  totalCommission: number;
  totalTicksProcessed: number;
  realTickBars: number;
  syntheticTickBars: number;
  realTickCoveragePct: number;
  trades: TickSimulatedTrade[];
}

function estimateBarSpanMs(bars: readonly OHLCV[], idx: number): number {
  if (idx + 1 < bars.length) {
    const diff = bars[idx + 1].time - bars[idx].time;
    if (diff > 0) return diff;
  }
  if (idx > 0) {
    const diff = bars[idx].time - bars[idx - 1].time;
    if (diff > 0) return diff;
  }
  return 60_000;
}

function findBarIndexAtOrBefore(bars: readonly OHLCV[], timeMs: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid].time <= timeMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function rawTicksToIntrabarPoints(
  rawTicks: readonly Mt5HistoricalTick[],
  fallbackSpread: number,
): IntrabarTickPoint[] {
  const half = Math.max(0, fallbackSpread * 0.5);
  return rawTicks.map((tk) => {
    const bid = tk.bid > 0 ? tk.bid : tk.price - half;
    const ask = tk.ask > 0 ? tk.ask : tk.price + half;
    return {
      time_ms: tk.time_ms,
      price: tk.price,
      bid,
      ask: Math.max(ask, bid),
      high: tk.price,
      low: tk.price,
      volume: tk.volume,
      isReal: true,
    };
  });
}

/**
 * Re-simulate a Pine strategy's trades over chronological tick streams (real MT5
 * ticks when available, deterministic realistic synthetic ticks otherwise) with
 * bid/ask spread, slippage, intrabar SL/TP hit ordering, MAE/MFE, and tick-level
 * peak-to-trough drawdown.
 */
export async function runTickBacktest(params: {
  provider: Mt5Provider;
  symbol: string;
  timeframe: string;
  trades: readonly StrategyTrade[];
  initialCapital: number;
  config: TickBacktestConfig;
  signal?: AbortSignal;
}): Promise<TickBacktestSummary> {
  const { provider, symbol, timeframe, trades, initialCapital, config, signal } = params;
  const bars = provider.getCachedBars(symbol, timeframe);
  const latestTick = provider.getLatestTick(symbol);
  const digits = latestTick?.digits ?? 5;
  const point = Math.pow(10, -digits);
  const defaultSpread = latestTick?.spread_price ?? 0;
  const slippagePrice = Math.max(0, config.slippagePoints) * point;
  const commission = Math.max(0, config.commissionPerTrade);

  // Cache per-bar tick streams across trades that share bars
  const barTickCache = new Map<number, { points: IntrabarTickPoint[]; isReal: boolean }>();
  // Coalesced raw tick fetch cache (windowed up to 1h chunks to avoid N HTTP requests)
  let windowFrom = 0;
  let windowTo = 0;
  let windowTicks: Mt5HistoricalTick[] = [];

  const getBarTicks = async (
    barIdx: number,
  ): Promise<{ points: IntrabarTickPoint[]; isReal: boolean }> => {
    const cached = barTickCache.get(barIdx);
    if (cached) return cached;

    const bar = bars[barIdx];
    const endMs = bar.time + estimateBarSpanMs(bars, barIdx);
    const barSpreadPts = provider.getBarSpread(symbol, timeframe, bar.time);
    const barSpreadPrice =
      barSpreadPts !== null && barSpreadPts >= 0 ? barSpreadPts * point : defaultSpread;

    if (config.useRealTicks && symbol && endMs > bar.time) {
      try {
        let slice: Mt5HistoricalTick[];
        if (bar.time >= windowFrom && endMs <= windowTo) {
          slice = windowTicks.filter((t) => t.time_ms >= bar.time && t.time_ms < endMs);
        } else {
          const span = Math.max(1000, endMs - bar.time);
          const fetchTo = Math.max(endMs, bar.time + Math.min(span * 12, 3_600_000));
          const res = await provider.getHistoricalTicks(symbol, bar.time, fetchTo, {
            maxTicks: 40_000,
            signal,
          });
          windowFrom = bar.time;
          windowTo = fetchTo;
          windowTicks = res.ticks;
          slice = windowTicks.filter((t) => t.time_ms >= bar.time && t.time_ms < endMs);
        }

        if (slice.length > 0) {
          const entry = {
            points: rawTicksToIntrabarPoints(slice, barSpreadPrice),
            isReal: true,
          };
          barTickCache.set(barIdx, entry);
          return entry;
        }
      } catch {
        if (signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
      }
    }

    const synth = synthesizeRealisticBarTicks(bar, 24, endMs, barSpreadPrice);
    const entry = { points: synth, isReal: false };
    barTickCache.set(barIdx, entry);
    return entry;
  };

  let equity = initialCapital > 0 ? initialCapital : 10_000;
  let peakEquity = equity;
  let maxDrawdown = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let wins = 0;
  let losses = 0;
  let even = 0;
  let totalSpreadCost = 0;
  let totalSlippageCost = 0;
  let totalCommission = 0;
  let totalTicksProcessed = 0;
  let realTickBars = 0;
  let syntheticTickBars = 0;

  const simTrades: TickSimulatedTrade[] = [];
  const countedBarIndices = new Set<number>();

  // Cap simulated trades to latest 250 for responsive UI on very deep histories
  const targetTrades = trades.length > 250 ? trades.slice(-250) : trades;

  for (let ti = 0; ti < targetTrades.length; ti++) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const tr = targetTrades[ti];
    const side: 'long' | 'short' = tr.side === 'short' ? 'short' : 'long';
    const qty = Math.abs(tr.qty || 1);

    if (bars.length === 0) {
      const barPnl = typeof tr.pnl === 'number' && Number.isFinite(tr.pnl) ? tr.pnl : 0;
      simTrades.push({
        index: ti,
        side,
        qty,
        entryTime: tr.entry.time,
        entryPrice: tr.entry.price,
        barEntryPrice: tr.entry.price,
        exitTime: tr.exit?.time ?? null,
        exitPrice: tr.exit?.price ?? null,
        barExitPrice: tr.exit?.price ?? null,
        pnl: barPnl,
        barPnl: tr.pnl ?? null,
        spreadCost: 0,
        slippageCost: 0,
        mae: 0,
        mfe: 0,
        exitReason: tr.exit ? 'signal' : 'open',
        ticksEvaluated: 0,
        usedRealTicks: false,
      });
      continue;
    }

    const startIdx = findBarIndexAtOrBefore(bars, tr.entry.time);
    const endIdx = tr.exit
      ? Math.max(startIdx, findBarIndexAtOrBefore(bars, tr.exit.time))
      : bars.length - 1;
    // Cap per-trade bar scan to 400 bars to stay fast on long swing holds
    const effectiveEndIdx = Math.min(endIdx, startIdx + 400);

    let entryPrice = tr.entry.price;
    let entryTime = tr.entry.time;
    let entryFilled = false;
    let entrySpreadCost = 0;
    let exitPrice: number | null = null;
    let exitTime: number | null = null;
    let exitReason: 'signal' | 'sl' | 'tp' | 'open' = tr.exit ? 'signal' : 'open';
    let mae = 0;
    let mfe = 0;
    let ticksEval = 0;
    let usedReal = false;

    let slPrice: number | null = null;
    let tpPrice: number | null = null;

    for (let bi = startIdx; bi <= effectiveEndIdx; bi++) {
      const { points, isReal } = await getBarTicks(bi);
      if (!countedBarIndices.has(bi)) {
        countedBarIndices.add(bi);
        if (isReal) realTickBars += 1;
        else syntheticTickBars += 1;
      }
      if (isReal) usedReal = true;

      for (let pi = 0; pi < points.length; pi++) {
        const pt = points[pi];
        ticksEval += 1;
        totalTicksProcessed += 1;

        if (!entryFilled) {
          if (bi === startIdx && pt.time_ms < tr.entry.time && pi < points.length - 1) {
            continue;
          }
          const spreadHalf = Math.max(0, (pt.ask - pt.bid) * 0.5);
          entryPrice = side === 'long' ? pt.ask + slippagePrice : pt.bid - slippagePrice;
          entryTime = pt.time_ms;
          entrySpreadCost = spreadHalf * qty;
          entryFilled = true;

          if (config.stopLossPct && config.stopLossPct > 0) {
            slPrice =
              side === 'long'
                ? entryPrice * (1 - config.stopLossPct / 100)
                : entryPrice * (1 + config.stopLossPct / 100);
          }
          if (config.takeProfitPct && config.takeProfitPct > 0) {
            tpPrice =
              side === 'long'
                ? entryPrice * (1 + config.takeProfitPct / 100)
                : entryPrice * (1 - config.takeProfitPct / 100);
          }
          continue;
        }

        // Mark-to-market exit quote on this tick
        const markExit = side === 'long' ? pt.bid : pt.ask;
        const unrealized =
          side === 'long' ? (markExit - entryPrice) * qty : (entryPrice - markExit) * qty;

        if (unrealized < mae) mae = unrealized;
        if (unrealized > mfe) mfe = unrealized;

        // Tick-level intrabar equity & drawdown tracking
        const liveEquity = equity + unrealized;
        if (liveEquity > peakEquity) {
          peakEquity = liveEquity;
        } else {
          const dd = peakEquity - liveEquity;
          if (dd > maxDrawdown) maxDrawdown = dd;
        }

        // Chronological intrabar SL / TP check (eliminates OHLC bar ambiguity)
        if (slPrice !== null) {
          const slHit = side === 'long' ? markExit <= slPrice : markExit >= slPrice;
          if (slHit) {
            exitPrice = side === 'long' ? slPrice - slippagePrice : slPrice + slippagePrice;
            exitTime = pt.time_ms;
            exitReason = 'sl';
            break;
          }
        }
        if (tpPrice !== null) {
          const tpHit = side === 'long' ? markExit >= tpPrice : markExit <= tpPrice;
          if (tpHit) {
            exitPrice = side === 'long' ? tpPrice - slippagePrice : tpPrice + slippagePrice;
            exitTime = pt.time_ms;
            exitReason = 'tp';
            break;
          }
        }

        // Signal exit on exit bar
        if (tr.exit && bi === effectiveEndIdx && pt.time_ms >= tr.exit.time) {
          exitPrice = side === 'long' ? pt.bid - slippagePrice : pt.ask + slippagePrice;
          exitTime = pt.time_ms;
          exitReason = 'signal';
          break;
        }
      }

      if (exitPrice !== null) {
        break;
      }
    }

    // If signal exit was at end of exit bar and wasn't triggered mid-bar, settle on exit bar close tick
    if (exitPrice === null && tr.exit) {
      const { points } = await getBarTicks(effectiveEndIdx);
      const lastPt = points[points.length - 1];
      if (lastPt) {
        exitPrice = side === 'long' ? lastPt.bid - slippagePrice : lastPt.ask + slippagePrice;
        exitTime = lastPt.time_ms;
      } else {
        exitPrice = tr.exit.price;
        exitTime = tr.exit.time;
      }
      exitReason = 'signal';
    }

    const exitSpreadCost = exitPrice !== null ? entrySpreadCost : 0;
    const tradeSpreadCost = entrySpreadCost + exitSpreadCost;
    const tradeSlippageCost = slippagePrice * qty * (exitPrice !== null ? 2 : 1);
    const tradeCommission = exitPrice !== null ? commission : commission * 0.5;

    let pnl = 0;
    if (exitPrice !== null) {
      const gross =
        side === 'long' ? (exitPrice - entryPrice) * qty : (entryPrice - exitPrice) * qty;
      pnl = gross - tradeCommission;
      equity += pnl;
      if (equity > peakEquity) peakEquity = equity;
      else if (peakEquity - equity > maxDrawdown) maxDrawdown = peakEquity - equity;

      if (pnl > 1e-8) {
        wins += 1;
        grossProfit += pnl;
      } else if (pnl < -1e-8) {
        losses += 1;
        grossLoss += Math.abs(pnl);
      } else {
        even += 1;
      }
    }

    totalSpreadCost += tradeSpreadCost;
    totalSlippageCost += tradeSlippageCost;
    totalCommission += tradeCommission;

    simTrades.push({
      index: ti,
      side,
      qty,
      entryTime,
      entryPrice,
      barEntryPrice: tr.entry.price,
      exitTime,
      exitPrice,
      barExitPrice: tr.exit?.price ?? null,
      pnl,
      barPnl: typeof tr.pnl === 'number' && Number.isFinite(tr.pnl) ? tr.pnl : null,
      spreadCost: tradeSpreadCost,
      slippageCost: tradeSlippageCost,
      mae,
      mfe,
      exitReason,
      ticksEvaluated: ticksEval,
      usedRealTicks: usedReal,
    });
  }

  const baseCap = initialCapital > 0 ? initialCapital : 10_000;
  const netPnl = equity - baseCap;
  const netPct = (netPnl / baseCap) * 100;
  const closedCount = wins + losses + even;
  const winRate = closedCount > 0 ? (wins / closedCount) * 100 : 0;
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0;
  const maxDrawdownPct = peakEquity > 0 ? (maxDrawdown / peakEquity) * 100 : 0;
  const totalBars = realTickBars + syntheticTickBars;
  const realTickCoveragePct = totalBars > 0 ? (realTickBars / totalBars) * 100 : 0;

  return {
    initialCapital: baseCap,
    equity,
    netPnl,
    netPct,
    grossProfit,
    grossLoss,
    profitFactor,
    wins,
    losses,
    even,
    winRate,
    maxDrawdown,
    maxDrawdownPct,
    totalSpreadCost,
    totalSlippageCost,
    totalCommission,
    totalTicksProcessed,
    realTickBars,
    syntheticTickBars,
    realTickCoveragePct,
    trades: simTrades,
  };
}
