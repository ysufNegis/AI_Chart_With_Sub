import {
  registerIcon,
  registerNativeIndicator,
  registerWidgetAction,
  registerWidgetAttachment,
  type NativeIndicatorContext,
  type SeriesPoint,
  type WidgetContext,
} from '@luxalgo/vela';
import { L, getLang, setLang } from '../i18n';
import {
  stripPrefix,
  type Mt5Bar,
  type Mt5Provider,
  type Mt5Tick,
} from '../providers/Mt5Provider';
import { isReplayModeActive } from './ReplayBarPlugin';

let registeredProvider: Mt5Provider | null = null;
let pluginsRegistered = false;

function registerMt5Icons(): void {
  registerIcon(
    'negischart-brand',
    '<svg viewBox="0 0 18 18" width="16" height="16" fill="none"><path d="M3 3.5L9 14.5L15 3.5H12.2L9 9.5L5.8 3.5H3Z" fill="currentColor"/><path d="M9 2.8L9.9 4.5H8.1L9 2.8Z" fill="currentColor" opacity="0.7"/></svg>',
  );
  registerIcon(
    'mt5-bidask',
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2 5h12M2 11h12"/><path d="M5 3v4M11 9v4"/></svg>',
  );
  registerIcon(
    'mt5-spread',
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2 13h12"/><path d="M4 13V8M8 13V5M12 13V9"/></svg>',
  );
  registerIcon(
    'nc-lang-globe',
    '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2a9 9 0 0 1 0 12M8 2a9 9 0 0 0 0 12"/></svg>',
  );
}

function toggleNativeIndicator(ctx: WidgetContext, type: string): boolean {
  const existing = ctx.chart.indicators().find((ind) => ind.nativeType === type);
  if (existing) {
    existing.remove();
    return false;
  }
  ctx.chart.addNativeIndicator(type);
  return true;
}

function parseUtcDateTimeInput(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;

  // Match YYYY-MM-DD [HH:MM[:SS]] or YYYY/MM/DD [HH:MM[:SS]]
  const isoMatch = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(
    s,
  );
  if (isoMatch) {
    const [, y, m, d, hh = '0', mm = '0', ss = '0'] = isoMatch;
    const ms = Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), Number(ss));
    return Number.isFinite(ms) ? ms : null;
  }

  // Match DD.MM.YYYY [HH:MM[:SS]] or DD/MM/YYYY [HH:MM[:SS]]
  const trMatch = /^(\d{1,2})[./](\d{1,2})[./](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(
    s,
  );
  if (trMatch) {
    const [, d, m, y, hh = '0', mm = '0', ss = '0'] = trMatch;
    const ms = Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), Number(ss));
    return Number.isFinite(ms) ? ms : null;
  }

  const fallback = Date.parse(s);
  return Number.isFinite(fallback) ? fallback : null;
}

export function registerMt5VelaPlugins(provider: Mt5Provider): void {
  registeredProvider = provider;
  if (pluginsRegistered) {
    return;
  }
  pluginsRegistered = true;
  registerMt5Icons();

  // 1. Live Bid / Ask priceLines overlay (legend: false => isolated from AI/user drawings & legend)
  registerNativeIndicator({
    type: 'mt5.bidask',
    title: 'MT5 Bid / Ask',
    shortTitle: 'Bid/Ask',
    paneHint: 'price',
    overlay: true,
    legend: false,
    catalog: false,
    inputsSchema: () => [],
    defaultInputs: () => ({}),
    create: () => {
      let indCtx: NativeIndicatorContext | null = null;
      let unsubTick: (() => void) | null = null;
      let lastKey = '';

      const emitLines = (bid: number, ask: number, digits: number) => {
        if (!indCtx) return;
        if (!Number.isFinite(bid) || bid <= 0 || !Number.isFinite(ask) || ask <= 0) {
          return;
        }
        const safeAsk = Math.max(ask, bid);
        const d = Math.max(0, Math.min(8, digits));
        const key = `${bid.toFixed(d)}|${safeAsk.toFixed(d)}|${d}`;
        if (key === lastKey) return;
        lastKey = key;
        indCtx.emit({
          priceLines: [
            {
              id: 'mt5-ask-line',
              paneId: 'price',
              price: safeAsk,
              color: '#089981',
              lineStyle: 'dashed',
              width: 1,
              title: `Ask ${safeAsk.toFixed(d)}`,
            },
            {
              id: 'mt5-bid-line',
              paneId: 'price',
              price: bid,
              color: '#f23645',
              lineStyle: 'dashed',
              width: 1,
              title: `Bid ${bid.toFixed(d)}`,
            },
          ],
        });
      };

      const emitTick = (tick: Mt5Tick) => {
        if (isReplayModeActive()) return;
        emitLines(tick.bid, tick.ask, tick.digits ?? 5);
      };

      const emitFromReplayBar = () => {
        if (!indCtx) return;
        const bars = indCtx.bars();
        if (bars.length === 0) return;
        const lastBar = bars[bars.length - 1];
        const sym = stripPrefix(indCtx.symbol);
        const tf = indCtx.timeframe;
        const liveTick = sym ? registeredProvider?.getLatestTick(sym) : null;
        const digits = liveTick?.digits ?? (lastBar.close < 20 ? 5 : 2);
        const point = Math.pow(10, -digits);
        const barSpreadPts =
          (sym ? registeredProvider?.getBarSpread(sym, tf, lastBar.time) : null) ??
          (lastBar as Mt5Bar).spread ??
          0;
        const spreadPrice = Math.max(0, barSpreadPts) * point;
        emitLines(lastBar.close, lastBar.close + spreadPrice, digits);
      };

      return {
        start(ctx) {
          indCtx = ctx;
          lastKey = '';
          const sym = stripPrefix(ctx.symbol);
          if (registeredProvider && sym) {
            unsubTick = registeredProvider.subscribeTicks(sym, emitTick);
            if (isReplayModeActive()) {
              emitFromReplayBar();
            } else {
              const current = registeredProvider.getLatestTick(sym);
              if (current) {
                emitTick(current);
              }
            }
          }
        },
        onBars() {
          if (!indCtx || !registeredProvider) return;
          if (isReplayModeActive()) {
            emitFromReplayBar();
            return;
          }
          const sym = stripPrefix(indCtx.symbol);
          const current = sym ? registeredProvider.getLatestTick(sym) : null;
          if (current) {
            emitTick(current);
          }
        },
        onViewport() {},
        setInputs() {},
        suspend() {
          unsubTick?.();
          unsubTick = null;
        },
        resume() {
          if (!indCtx || !registeredProvider) return;
          lastKey = '';
          const sym = stripPrefix(indCtx.symbol);
          if (sym) {
            unsubTick = registeredProvider.subscribeTicks(sym, emitTick);
          }
        },
        stop() {
          unsubTick?.();
          unsubTick = null;
          indCtx = null;
          lastKey = '';
        },
      };
    },
  });

  // 2. Historical bar-by-bar MT5 Spread sub-pane
  registerNativeIndicator({
    type: 'mt5.spread',
    title: 'MT5 Spread (pts)',
    shortTitle: 'MT5 Spread',
    paneHint: 'new',
    overlay: false,
    legend: true,
    catalog: true,
    inputsSchema: () => [],
    defaultInputs: () => ({}),
    create: () => {
      let indCtx: NativeIndicatorContext | null = null;

      const emitSpread = () => {
        if (!indCtx) return;
        const sym = stripPrefix(indCtx.symbol);
        const tf = indCtx.timeframe;
        const bars = indCtx.bars();
        const points: SeriesPoint[] = bars.map((b) => {
          const fromCache = registeredProvider?.getBarSpread(sym, tf, b.time);
          const raw = fromCache ?? (b as Mt5Bar).spread ?? null;
          return {
            time: b.time,
            value: typeof raw === 'number' && Number.isFinite(raw) ? raw : null,
          };
        });
        indCtx.emit({
          series: [
            {
              id: 'mt5-spread-pts',
              title: 'Spread (pts)',
              paneId: 'study',
              kind: 'histogram',
              points,
              style: {
                color: '#f59e0b',
                width: 1,
                lineStyle: 'solid',
                base: 0,
              },
            },
          ],
        });
      };

      return {
        start(ctx) {
          indCtx = ctx;
          emitSpread();
        },
        onBars() {
          emitSpread();
        },
        onViewport() {},
        setInputs() {},
        suspend() {},
        resume() {
          emitSpread();
        },
        stop() {
          indCtx = null;
        },
      };
    },
  });

  // 3. Topbar brand + actions to toggle Bid/Ask lines and MT5 Spread sub-pane
  registerWidgetAction({
    id: 'negischart-brand-action',
    target: 'topbar',
    align: 'left',
    order: 0,
    icon: 'negischart-brand',
    label: 'NegisChart',
    run: (ctx) => {
      ctx.toast('NegisChart · MT5 Terminal', 'info');
    },
  });

  registerWidgetAction({
    id: 'mt5-toggle-bidask',
    target: 'topbar',
    align: 'right',
    order: 10,
    icon: 'mt5-bidask',
    label: L('Bid/Ask Çizgileri', 'Bid/Ask Lines'),
    run: (ctx) => {
      const added = toggleNativeIndicator(ctx, 'mt5.bidask');
      ctx.toast(
        added
          ? L('Bid / Ask çizgileri açıldı', 'Bid / Ask lines enabled')
          : L('Bid / Ask çizgileri kapatıldı', 'Bid / Ask lines disabled'),
        'info',
      );
    },
  });

  registerWidgetAction({
    id: 'mt5-toggle-spread',
    target: 'topbar',
    align: 'right',
    order: 11,
    icon: 'mt5-spread',
    label: 'MT5 Spread',
    run: (ctx) => {
      const added = toggleNativeIndicator(ctx, 'mt5.spread');
      ctx.toast(
        added
          ? L('MT5 Spread alt paneli açıldı', 'MT5 Spread sub-pane enabled')
          : L('MT5 Spread alt paneli kapatıldı', 'MT5 Spread sub-pane disabled'),
        'info',
      );
    },
  });

  registerWidgetAction({
    id: 'nc-toggle-lang',
    target: 'topbar',
    align: 'right',
    order: 13,
    icon: 'nc-lang-globe',
    label: getLang() === 'en' ? 'TR' : 'EN',
    run: () => {
      const next = getLang() === 'en' ? 'tr' : 'en';
      setLang(next);
      window.location.reload();
    },
  });

  // 4. Live Spread & Deep-History HUD strip docked inside Vela shell
  registerWidgetAttachment({
    id: 'mt5-live-hud',
    mount(ctx) {
      const root = document.createElement('div');
      root.className = 'vela-mt5-hud';
      root.setAttribute('data-testid', 'mt5-live-hud');

      const spreadBadge = document.createElement('span');
      spreadBadge.className = 'vela-mt5-hud-badge';
      spreadBadge.setAttribute('data-testid', 'mt5-spread-badge');
      spreadBadge.textContent = 'Bid: -- | Ask: -- | Spread: -- pts';

      const barSpreadBadge = document.createElement('span');
      barSpreadBadge.className = 'vela-mt5-hud-item';
      barSpreadBadge.setAttribute('data-testid', 'mt5-crosshair-spread');
      barSpreadBadge.textContent = 'Bar Spread: --';

      const historyBadge = document.createElement('span');
      historyBadge.className = 'vela-mt5-hud-item vela-mt5-hud-history';
      historyBadge.setAttribute('data-testid', 'mt5-history-status');
      historyBadge.textContent = L('Geçmiş: yükleniyor...', 'History: loading...');

      const controls = document.createElement('div');
      controls.className = 'vela-mt5-hud-controls';

      const gotoForm = document.createElement('form');
      gotoForm.className = 'nc-goto-form';

      const gotoInput = document.createElement('input');
      gotoInput.type = 'text';
      gotoInput.className = 'nc-goto-input';
      gotoInput.setAttribute('data-testid', 'goto-datetime-input');
      gotoInput.placeholder = L('YYYY-AA-GG SS:DD', 'YYYY-MM-DD HH:MM');
      gotoInput.title = L(
        'Örnek: 2026-06-15 14:30 veya 15.06.2026 14:30 (UTC)',
        'Example: 2026-06-15 14:30 or 15.06.2026 14:30 (UTC)',
      );

      const gotoBtn = document.createElement('button');
      gotoBtn.type = 'submit';
      gotoBtn.className = 'vela-mt5-hud-btn';
      gotoBtn.setAttribute('data-testid', 'goto-datetime-btn');
      gotoBtn.textContent = L('Tarihe Git', 'Go to Date');

      gotoForm.append(gotoInput, gotoBtn);

      gotoForm.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const targetMs = parseUtcDateTimeInput(gotoInput.value);
        if (targetMs === null) {
          ctx.toast(
            L(
              'Geçersiz tarih/saat. Örnek: 2026-06-15 14:30 veya 15.06.2026',
              'Invalid date/time. Example: 2026-06-15 14:30',
            ),
            'error',
          );
          return;
        }
        void (async () => {
          gotoBtn.disabled = true;
          gotoBtn.textContent = L('Gidiliyor...', 'Loading...');
          try {
            const sym = stripPrefix(ctx.symbol);
            const tf = ctx.timeframe;
            let cached = registeredProvider?.getCachedBars(sym, tf) ?? [];
            const barStepMs =
              cached.length >= 2
                ? Math.max(60_000, cached[cached.length - 1].time - cached[cached.length - 2].time)
                : 3_600_000;

            if (
              cached.length > 0 &&
              targetMs < cached[0].time &&
              (!registeredProvider || registeredProvider.hasMoreHistory(sym, tf))
            ) {
              const approxMissing = Math.ceil((cached[0].time - targetMs) / barStepMs);
              const extra = Math.max(5000, Math.min(approxMissing + 500, 60000));
              await ctx.chart.setMarket({ bars: cached.length + extra });
              cached = registeredProvider?.getCachedBars(sym, tf) ?? [];
            }

            const vr = ctx.chart.getVisibleRange();
            const span =
              vr && Number.isFinite(vr.from) && Number.isFinite(vr.to) && vr.to > vr.from
                ? vr.to - vr.from
                : barStepMs * 120;

            if (cached.length > 0 && targetMs < cached[0].time) {
              const earliest = cached[0].time;
              const earliestLabel = new Date(earliest).toISOString().slice(0, 16).replace('T', ' ');
              ctx.chart.setVisibleRange({ from: earliest, to: earliest + span });
              ctx.toast(
                L(
                  `En eski mevcut bar (${earliestLabel} UTC) gösteriliyor`,
                  `Showing earliest available bar (${earliestLabel} UTC)`,
                ),
                'info',
              );
            } else {
              ctx.chart.setVisibleRange({
                from: targetMs - span * 0.5,
                to: targetMs + span * 0.5,
              });
            }
          } catch {
            ctx.toast(L('Belirtilen tarihe gidilemedi.', 'Could not jump to target date.'), 'error');
          } finally {
            gotoBtn.disabled = false;
            gotoBtn.textContent = L('Tarihe Git', 'Go to Date');
          }
        })();
      });

      const bidAskBtn = document.createElement('button');
      bidAskBtn.type = 'button';
      bidAskBtn.className = 'vela-mt5-hud-btn';
      bidAskBtn.setAttribute('data-testid', 'toggle-bidask-btn');
      bidAskBtn.textContent = 'Bid/Ask';

      const spreadBtn = document.createElement('button');
      spreadBtn.type = 'button';
      spreadBtn.className = 'vela-mt5-hud-btn';
      spreadBtn.setAttribute('data-testid', 'toggle-spread-btn');
      spreadBtn.textContent = 'MT5 Spread';

      const refreshButtonStates = () => {
        const inds = ctx.chart.indicators();
        const hasBidAsk = inds.some((i) => i.nativeType === 'mt5.bidask');
        const hasSpread = inds.some((i) => i.nativeType === 'mt5.spread');
        bidAskBtn.classList.toggle('is-active', hasBidAsk);
        spreadBtn.classList.toggle('is-active', hasSpread);
      };

      bidAskBtn.addEventListener('click', () => {
        toggleNativeIndicator(ctx, 'mt5.bidask');
        refreshButtonStates();
      });

      spreadBtn.addEventListener('click', () => {
        toggleNativeIndicator(ctx, 'mt5.spread');
        refreshButtonStates();
      });

      controls.append(gotoForm, bidAskBtn, spreadBtn);
      root.append(spreadBadge, barSpreadBadge, historyBadge, controls);

      const undock = ctx.dockStrip(root, { position: 'above-bottombar' });

      let unsubTick: (() => void) | null = null;
      let genesisReached = false;
      let loadedBars = 0;
      let earliestTime = 0;

      const updateHistoryLabel = () => {
        const sym = stripPrefix(ctx.symbol);
        const tf = ctx.timeframe;
        const hasMore = registeredProvider ? registeredProvider.hasMoreHistory(sym, tf) : true;
        const earliestStr =
          earliestTime > 0
            ? new Date(earliestTime).toISOString().slice(0, 16).replace('T', ' ')
            : '--';
        if (genesisReached || !hasMore) {
          historyBadge.textContent = `${loadedBars} bar • ${earliestStr} • ${L('En eski MT5 barına ulaşıldı', 'Earliest MT5 bar reached')}`;
          historyBadge.classList.add('is-genesis');
        } else {
          historyBadge.textContent = `${loadedBars} bar • ${earliestStr}`;
          historyBadge.classList.remove('is-genesis');
        }
      };

      const renderTick = (tick: Mt5Tick | null) => {
        if (!tick) {
          spreadBadge.textContent = 'Bid: -- | Ask: -- | Spread: -- pts';
          return;
        }
        const d = Math.max(0, Math.min(8, tick.digits ?? 5));
        spreadBadge.textContent = `Bid: ${tick.bid.toFixed(d)} | Ask: ${tick.ask.toFixed(d)} | Spread: ${tick.spread_points} pts`;
      };

      const bindSymbolTicks = () => {
        unsubTick?.();
        const sym = stripPrefix(ctx.symbol);
        if (registeredProvider && sym) {
          renderTick(registeredProvider.getLatestTick(sym));
          unsubTick = registeredProvider.subscribeTicks(sym, renderTick);
        } else {
          renderTick(null);
        }
      };

      bindSymbolTicks();
      refreshButtonStates();

      const unsubMarket = ctx.chart.on('market:changed', () => {
        genesisReached = false;
        loadedBars = 0;
        earliestTime = 0;
        barSpreadBadge.textContent = 'Bar Spread: --';
        bindSymbolTicks();
        updateHistoryLabel();
        refreshButtonStates();
      });

      const unsubProgress = ctx.chart.on('history:progress', (p) => {
        loadedBars = p.loaded;
        const sym = stripPrefix(ctx.symbol);
        const cached = registeredProvider?.getCachedBars(sym, ctx.timeframe) ?? [];
        if (cached.length > 0) {
          earliestTime = cached[0].time;
        }
        updateHistoryLabel();
      });

      const unsubComplete = ctx.chart.on('history:complete', (p) => {
        loadedBars = p.barsLoaded;
        earliestTime = p.oldestTime;
        genesisReached = p.reason === 'genesis';
        updateHistoryLabel();
      });

      const unsubExhausted = registeredProvider?.onHistoryExhausted((info) => {
        if (
          info.symbol.toUpperCase() === stripPrefix(ctx.symbol).toUpperCase() &&
          info.timeframe === ctx.timeframe
        ) {
          genesisReached = true;
          updateHistoryLabel();
        }
      });

      const unsubIndAdd = ctx.chart.on('indicator:added', refreshButtonStates);
      const unsubIndRem = ctx.chart.on('indicator:removed', refreshButtonStates);

      const unsubCrosshair = ctx.chart.renderer.onCrosshairMove((ev) => {
        const barTime = ev.ohlc?.time ?? ev.time;
        if (!barTime || !registeredProvider) {
          barSpreadBadge.textContent = 'Bar Spread: --';
          return;
        }
        const spread = registeredProvider.getBarSpread(
          stripPrefix(ctx.symbol),
          ctx.timeframe,
          barTime,
        );
        barSpreadBadge.textContent =
          spread !== null ? `Bar Spread: ${spread} pts` : 'Bar Spread: --';
      });

      return () => {
        unsubTick?.();
        unsubMarket();
        unsubProgress();
        unsubComplete();
        unsubExhausted?.();
        unsubIndAdd();
        unsubIndRem();
        unsubCrosshair();
        undock();
      };
    },
  });
}
