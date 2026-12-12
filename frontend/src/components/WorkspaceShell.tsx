import { useEffect, useRef } from 'react';
import type { VelaTheme } from '@luxalgo/vela';
import { VelaWorkspace } from '@luxalgo/vela/workspace';
import { registerAiSidePanel } from '../adapters/AiSidePanel';
import {
  mountChartTradingBridge,
  type ChartTradingBridgeHandle,
} from '../adapters/ChartTradingBridge';
import { registerMt5VelaPlugins } from '../adapters/Mt5Indicators';
import { registerPineEditorPanel } from '../adapters/PineEditorPanel';
import {
  mountReplayOverlay,
  registerReplayTopbarAction,
  type ReplayOverlayHandle,
} from '../adapters/ReplayBarPlugin';
import { registerTradingPanel } from '../adapters/TradingPanel';
import { ActionDispatcher } from '../engine/ActionDispatcher';
import { ChartRpcClient } from '../engine/ChartRpcClient';
import { PineManager, createPineWorkerEngine } from '../engine/PineManager';
import { tradeSignalStore } from '../engine/TradeSignalStore';
import { tradingRouter } from '../engine/TradingRouter';
import { getLang } from '../i18n';
import {
  MT5_SUPPORTED_TIMEFRAMES,
  Mt5Provider,
  stripPrefix,
} from '../providers/Mt5Provider';

const NEGIS_OBSIDIAN_THEME: VelaTheme = {
  background: '#0b0c0e',
  textColor: '#8b92a0',
  gridColor: 'rgba(255, 255, 255, 0.025)',
  borderColor: '#1a1d24',
  upColor: '#089981',
  downColor: '#f23645',
  fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
};

export interface WorkspaceShellProps {
  provider: Mt5Provider;
  pineManager: PineManager;
  initialSymbol: string;
  initialTimeframe: string;
}

export function WorkspaceShell({
  provider,
  pineManager,
  initialSymbol,
  initialTimeframe,
}: WorkspaceShellProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const initialSymbolRef = useRef(initialSymbol);
  const initialTimeframeRef = useRef(initialTimeframe);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) {
      return;
    }

    let workspaceRef: VelaWorkspace | null = null;
    let dispatcherRef: ActionDispatcher | null = null;
    let rpcClientRef: ChartRpcClient | null = null;
    let replayOverlayRef: ReplayOverlayHandle | null = null;
    let tradingBridgeRef: ChartTradingBridgeHandle | null = null;

    tradeSignalStore.bindProvider(provider);
    registerMt5VelaPlugins(provider);
    registerReplayTopbarAction();
    registerTradingPanel({
      engine: tradingRouter,
      provider,
      getBridge: () => tradingBridgeRef,
    });
    registerPineEditorPanel({ pineManager, provider });
    registerAiSidePanel({
      provider,
      pineManager,
      getDispatcher: () => dispatcherRef,
      onClaimRpcFocus: () => rpcClientRef?.claimFocus(),
    });

    const workspace = new VelaWorkspace(el, {
      providers: {
        mt5: () => provider,
      },
      engines: {
        pine: () => createPineWorkerEngine(),
      },
      symbol: initialSymbolRef.current,
      timeframe: initialTimeframeRef.current,
      bars: 5000,
      timeframes: [...MT5_SUPPORTED_TIMEFRAMES],
      layout: '1',
      live: true,
      volume: true,
      drawingToolbar: true,
      statusline: true,
      watermark: true,
      bottombar: true,
      sidebar: true,
      defaultLanguage: 'pine',
      locale: getLang(),
      theme: NEGIS_OBSIDIAN_THEME,
      persist: false,
    });
    workspaceRef = workspace;
    replayOverlayRef = mountReplayOverlay(workspace, el, provider);
    tradingBridgeRef = mountChartTradingBridge(workspace, el, provider, tradingRouter);

    const dispatcher = new ActionDispatcher({
      getChart: () => workspaceRef?.chart ?? null,
      provider,
      pineManager,
      signalStore: tradeSignalStore,
    });
    dispatcherRef = dispatcher;

    const rpcClient = new ChartRpcClient(dispatcher);
    rpcClientRef = rpcClient;
    rpcClient.connect();

    let oldestTime = 0;
    let newestTime = 0;
    let barsLoaded = 0;
    let genesisReached = false;
    let backfillInFlight = false;

    const refreshCachedBounds = () => {
      const sym = stripPrefix(workspace.chart.market.symbol ?? '');
      const tf = workspace.chart.market.timeframe ?? '';
      const cached = sym && tf ? provider.getCachedBars(sym, tf) : [];
      if (cached.length > 0) {
        oldestTime = cached[0].time;
        newestTime = cached[cached.length - 1].time;
      }
      return cached;
    };

    const unsubLoadStart = workspace.chart.on('load:start', () => {
      oldestTime = 0;
      newestTime = 0;
      barsLoaded = 0;
      genesisReached = false;
      backfillInFlight = false;
    });

    const unsubHistoryProgress = workspace.chart.on('history:progress', (payload) => {
      barsLoaded = payload.loaded;
      refreshCachedBounds();
    });

    const unsubHistoryComplete = workspace.chart.on('history:complete', (payload) => {
      oldestTime = payload.oldestTime;
      barsLoaded = payload.barsLoaded;
      genesisReached = payload.reason === 'genesis';
      backfillInFlight = false;
      refreshCachedBounds();
      if (payload.reason === 'depth' && !genesisReached) {
        const vr = workspace.chart.getVisibleRange();
        if (vr && Number.isFinite(vr.from)) {
          maybeBackfillMore(vr.from);
        }
      }
    });

    const maybeBackfillMore = (visibleFromMs: number) => {
      if (workspace.replay.state.active) {
        return;
      }
      const sym = stripPrefix(workspace.chart.market.symbol ?? '');
      const tf = workspace.chart.market.timeframe ?? '';
      if (
        backfillInFlight ||
        genesisReached ||
        oldestTime <= 0 ||
        barsLoaded <= 0 ||
        !provider.hasMoreHistory(sym, tf)
      ) {
        return;
      }

      const cached = provider.getCachedBars(sym, tf);
      const barStepMs =
        cached.length >= 2
          ? Math.max(60_000, cached[cached.length - 1].time - cached[cached.length - 2].time)
          : 3_600_000;
      const loadedSpan = Math.max(0, newestTime - oldestTime);
      const triggerEdge = oldestTime + Math.max(loadedSpan * 0.25, barStepMs * 300);

      if (visibleFromMs <= triggerEdge) {
        backfillInFlight = true;
        void workspace.chart.setMarket({ bars: barsLoaded + 5000 }).catch(() => {
          backfillInFlight = false;
        });
      }
    };

    const unsubViewport = workspace.chart.on('viewport:changed', (payload) => {
      maybeBackfillMore(payload.from);
    });

    let disposed = false;
    void workspace.chart.ready().then(() => {
      if (disposed) return;
      const hasBidAsk = workspace.chart
        .indicators()
        .some((ind) => ind.nativeType === 'mt5.bidask');
      if (!hasBidAsk) {
        workspace.chart.addNativeIndicator('mt5.bidask');
      }
      try {
        workspace.context().togglePanel('ai-assistant', true);
      } catch {
        // Ignore if panel dock is unavailable in current layout
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      workspace.resize();
    });
    resizeObserver.observe(el);

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      unsubLoadStart();
      unsubHistoryProgress();
      unsubHistoryComplete();
      unsubViewport();
      rpcClient.disconnect();
      replayOverlayRef?.destroy();
      tradingBridgeRef?.destroy();
      workspace.destroy();
    };
  }, [provider, pineManager]);

  return (
    <div
      ref={containerRef}
      data-testid="vela-workspace-container"
      className="vela-workspace-host"
    />
  );
}
