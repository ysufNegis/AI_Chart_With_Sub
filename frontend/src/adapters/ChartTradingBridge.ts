import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import {
  computePricePnl,
  type OrderSide,
  type QuoteSnapshot,
} from '../engine/PaperTradingEngine';
import type { TradingRouter } from '../engine/TradingRouter';
import { L } from '../i18n';
import { stripPrefix, type Mt5Provider } from '../providers/Mt5Provider';

type BindingRole = 'pos-entry' | 'pos-tp' | 'pos-sl' | 'ord-entry' | 'ord-tp' | 'ord-sl';

interface DrawingBinding {
  key: string;
  drawingId: string;
  role: BindingRole;
  entityId: string;
  lastPrice: number;
  lastLabel: string;
  lastStroke: string;
}

export interface ChartTradingBridgeHandle {
  enterLimitPickMode(side?: OrderSide): void;
  setVisible(visible: boolean): void;
  destroy(): void;
}

function formatPrice(price: number, digits: number): string {
  if (!Number.isFinite(price)) return '--';
  return price.toFixed(Math.max(0, Math.min(8, digits)));
}

function formatMoney(pnl: number): string {
  const sign = pnl >= 0 ? '+' : '-';
  return `${sign}$${Math.abs(pnl).toFixed(2)}`;
}

function roundToDigits(price: number, digits: number): number {
  const factor = Math.pow(10, Math.max(0, Math.min(8, digits)));
  return Math.round(price * factor) / factor;
}

export function mountChartTradingBridge(
  workspace: VelaWorkspace,
  hostEl: HTMLElement,
  provider: Mt5Provider,
  engine: TradingRouter,
): ChartTradingBridgeHandle {
  let destroyed = false;
  let activeSymbol = stripPrefix(workspace.chart.market.symbol ?? '');
  let activeDigits = 5;
  let activePoint = 0.00001;
  let activePipsize = 0.0001;
  let unsubTick: (() => void) | null = null;

  let limitPickMode = false;
  let limitPickForcedSide: OrderSide | undefined;
  let lastCrossPrice: number | null = null;
  let suppressDrawingEvents = false;
  let syncTimer: number | null = null;

  // Map from logical key (e.g. "pos:pos-1:entry") -> DrawingBinding
  const bindingsByKey = new Map<string, DrawingBinding>();
  // Reverse lookup from Vela drawing id -> DrawingBinding
  const bindingsByDrawingId = new Map<string, DrawingBinding>();

  // --- Floating Vela-style Compact Buy/Sell Card ---
  const widget = document.createElement('div');
  widget.className = 'nc-trade-float';
  widget.setAttribute('data-testid', 'instant-trade-bar');

  const topStrip = document.createElement('div');
  topStrip.className = 'nc-trade-card-head';

  const dragHandle = document.createElement('div');
  dragHandle.className = 'nc-replay-drag';
  dragHandle.title = L('Sürükle', 'Drag');
  dragHandle.textContent = '⋮⋮';

  const modeTag = document.createElement('span');
  modeTag.className = 'nc-trade-mode-pill';
  modeTag.textContent = L('Sanal İşlem', 'Paper Trade');

  const simDot = document.createElement('span');
  simDot.className = 'nc-trade-sim-dot';
  simDot.textContent = L('● Simülasyon', '● Simulation');

  const collapseBtn = document.createElement('button');
  collapseBtn.type = 'button';
  collapseBtn.className = 'nc-trade-collapse-btn';
  collapseBtn.title = L('Küçült / Genişlet', 'Collapse / Expand');
  collapseBtn.textContent = '−';

  topStrip.append(dragHandle, modeTag, simDot, collapseBtn);

  const actionRow = document.createElement('div');
  actionRow.className = 'nc-trade-card-row';

  const sellBtn = document.createElement('button');
  sellBtn.type = 'button';
  sellBtn.className = 'nc-trade-btn is-sell';
  sellBtn.setAttribute('data-testid', 'instant-sell-btn');
  sellBtn.innerHTML = `<span class="nc-trade-btn-lbl">${L('Sat', 'Sell')}</span><span class="nc-trade-btn-px">--</span>`;

  const midBox = document.createElement('div');
  midBox.className = 'nc-trade-mid';

  const qtyInput = document.createElement('input');
  qtyInput.type = 'number';
  qtyInput.className = 'nc-trade-qty';
  qtyInput.setAttribute('aria-label', L('Lot Miktarı', 'Order Quantity'));
  qtyInput.min = '0.01';
  qtyInput.max = '1000';
  qtyInput.step = '0.01';
  qtyInput.value = '0.10';

  const spreadTag = document.createElement('span');
  spreadTag.className = 'nc-trade-spread';
  spreadTag.textContent = '--';

  midBox.append(qtyInput, spreadTag);

  const buyBtn = document.createElement('button');
  buyBtn.type = 'button';
  buyBtn.className = 'nc-trade-btn is-buy';
  buyBtn.setAttribute('data-testid', 'instant-buy-btn');
  buyBtn.innerHTML = `<span class="nc-trade-btn-lbl">${L('Al', 'Buy')}</span><span class="nc-trade-btn-px">--</span>`;

  const limitPickBtn = document.createElement('button');
  limitPickBtn.type = 'button';
  limitPickBtn.className = 'nc-trade-limit-btn';
  limitPickBtn.setAttribute('data-testid', 'chart-limit-pick-btn');
  limitPickBtn.title = L(
    'Grafiğe tıklayarak Limit Emir yerleştir',
    'Click on chart to place a Limit Order',
  );
  limitPickBtn.textContent = '+L';

  const panelBtn = document.createElement('button');
  panelBtn.type = 'button';
  panelBtn.className = 'nc-trade-limit-btn';
  panelBtn.title = L('İşlem & Emir Panelini Aç', 'Open Trading & Orders Panel');
  panelBtn.textContent = '≡';

  actionRow.append(sellBtn, midBox, buyBtn, limitPickBtn, panelBtn);
  widget.append(topStrip, actionRow);

  // Limit Pick Prompt Banner
  const pickHint = document.createElement('div');
  pickHint.className = 'nc-trade-pick-banner';
  pickHint.hidden = true;
  const pickHintText = document.createElement('span');
  const pickCancelBtn = document.createElement('button');
  pickCancelBtn.type = 'button';
  pickCancelBtn.className = 'nc-replay-pill-btn is-danger';
  pickCancelBtn.textContent = L('İptal (ESC)', 'Cancel (ESC)');
  pickHint.append(pickHintText, pickCancelBtn);

  hostEl.append(widget, pickHint);

  const sellPxEl = sellBtn.querySelector('.nc-trade-btn-px') as HTMLElement;
  const buyPxEl = buyBtn.querySelector('.nc-trade-btn-px') as HTMLElement;

  const updateFloatingPrices = (q: QuoteSnapshot | null) => {
    if (!q) {
      sellPxEl.textContent = '--';
      buyPxEl.textContent = '--';
      spreadTag.textContent = '--';
      return;
    }
    sellPxEl.textContent = formatPrice(q.bid, q.digits);
    buyPxEl.textContent = formatPrice(q.ask, q.digits);
    const spPts = q.point > 0 ? Math.round((q.ask - q.bid) / q.point) : 0;
    spreadTag.textContent = `${spPts} pt`;
  };

  const getQty = (): number => Math.max(0.01, Number(qtyInput.value) || 0.1);

  const setLimitPickMode = (active: boolean, forcedSide?: OrderSide) => {
    limitPickMode = active;
    limitPickForcedSide = forcedSide;
    pickHint.hidden = !active;
    limitPickBtn.classList.toggle('is-active', active);
    hostEl.classList.toggle('is-replay-picking', active);
    if (active) {
      pickHintText.textContent = L(
        'Limit Emir: Grafikte istediğiniz fiyat seviyesine tıklayın (Fiyat altı = Buy Limit, üstü = Sell Limit)',
        'Limit Order: Click any price level on the chart (Below market = Buy Limit, Above = Sell Limit)',
      );
    }
  };

  // --- On-Chart Draggable Line Sync ---
  const clearAllBoundDrawings = () => {
    const ids = Array.from(bindingsByDrawingId.keys());
    bindingsByKey.clear();
    bindingsByDrawingId.clear();
    if (ids.length === 0) return;
    suppressDrawingEvents = true;
    try {
      workspace.chart.drawings.removeMany(ids);
    } catch {
      // Ignore if chart is switching
    } finally {
      suppressDrawingEvents = false;
    }
  };

  const upsertLine = (spec: {
    key: string;
    role: BindingRole;
    entityId: string;
    price: number;
    label: string;
    stroke: string;
    lineStyle: 'solid' | 'dashed' | 'dotted';
    lineWidth: number;
    locked: boolean;
  }) => {
    const chart = workspace.chart;
    if (!chart.drawings.supported) return;

    const existing = bindingsByKey.get(spec.key);
    const allDrawings = chart.drawings.all();
    const stillExists =
      existing && allDrawings.some((d) => d.id === existing.drawingId);

    const anchorTime = engine.getQuote(activeSymbol)?.timeMs ?? Date.now();

    if (existing && stillExists) {
      if (
        Math.abs(existing.lastPrice - spec.price) < 1e-10 &&
        existing.lastLabel === spec.label &&
        existing.lastStroke === spec.stroke
      ) {
        return;
      }
      suppressDrawingEvents = true;
      try {
        chart.drawings.update(existing.drawingId, {
          anchors: [{ time: anchorTime, price: spec.price }],
          style: {
            lineColor: spec.stroke,
            lineWidth: spec.lineWidth,
            lineStyle: spec.lineStyle,
          },
          text: {
            value: spec.label,
            color: spec.stroke,
            size: 'small',
            hAlign: 'right',
            vAlign: 'top',
            bold: true,
            place: 'end',
            side: 'above',
          },
          locked: spec.locked,
        });
        existing.lastPrice = spec.price;
        existing.lastLabel = spec.label;
        existing.lastStroke = spec.stroke;
      } finally {
        suppressDrawingEvents = false;
      }
      return;
    }

    if (existing) {
      bindingsByKey.delete(spec.key);
      bindingsByDrawingId.delete(existing.drawingId);
    }

    suppressDrawingEvents = true;
    try {
      const added = chart.drawings.add('hline', {
        anchors: [{ time: anchorTime, price: spec.price }],
        style: {
          lineColor: spec.stroke,
          lineWidth: spec.lineWidth,
          lineStyle: spec.lineStyle,
        },
        text: {
          value: spec.label,
          color: spec.stroke,
          size: 'small',
          hAlign: 'right',
          vAlign: 'top',
          bold: true,
          place: 'end',
          side: 'above',
        },
        props: {
          ncTradeKey: spec.key,
        },
      });
      if (added) {
        if (spec.locked) {
          chart.drawings.update(added.id, { locked: true });
        }
        const binding: DrawingBinding = {
          key: spec.key,
          drawingId: added.id,
          role: spec.role,
          entityId: spec.entityId,
          lastPrice: spec.price,
          lastLabel: spec.label,
          lastStroke: spec.stroke,
        };
        bindingsByKey.set(spec.key, binding);
        bindingsByDrawingId.set(added.id, binding);
      }
    } finally {
      suppressDrawingEvents = false;
    }
  };

  const syncDrawingsNow = () => {
    if (destroyed || !activeSymbol) return;
    const positions = engine.getPositions(activeSymbol);
    const orders = engine.getOrders(activeSymbol);
    const wantedKeys = new Set<string>();

    // 1. Open Positions (Entry with live P&L + draggable TP & SL)
    for (const pos of positions) {
      const sideTag = pos.side === 'buy' ? 'LONG' : 'SHORT';
      const pnlStr = formatMoney(pos.unrealizedPnl);
      const pipsStr = `${pos.unrealizedPips >= 0 ? '+' : ''}${pos.unrealizedPips.toFixed(1)}p`;
      const isProfit = pos.unrealizedPnl >= 0;
      const entryKey = `pos:${pos.id}:entry`;
      wantedKeys.add(entryKey);
      upsertLine({
        key: entryKey,
        role: 'pos-entry',
        entityId: pos.id,
        price: pos.entryPrice,
        label: `${sideTag} ${pos.qty} · ${pnlStr} (${pipsStr})`,
        stroke: isProfit ? '#089981' : '#f23645',
        lineStyle: 'solid',
        lineWidth: 2,
        locked: true,
      });

      if (pos.tp !== undefined) {
        const tpKey = `pos:${pos.id}:tp`;
        wantedKeys.add(tpKey);
        const tpPnl = computePricePnl(pos.symbol, pos.side, pos.qty, pos.entryPrice, pos.tp);
        upsertLine({
          key: tpKey,
          role: 'pos-tp',
          entityId: pos.id,
          price: pos.tp,
          label: `TP ${formatPrice(pos.tp, activeDigits)} · ${formatMoney(tpPnl)}`,
          stroke: '#10b981',
          lineStyle: 'dashed',
          lineWidth: 1.5,
          locked: false,
        });
      }

      if (pos.sl !== undefined) {
        const slKey = `pos:${pos.id}:sl`;
        wantedKeys.add(slKey);
        const slPnl = computePricePnl(pos.symbol, pos.side, pos.qty, pos.entryPrice, pos.sl);
        upsertLine({
          key: slKey,
          role: 'pos-sl',
          entityId: pos.id,
          price: pos.sl,
          label: `SL ${formatPrice(pos.sl, activeDigits)} · ${formatMoney(slPnl)}`,
          stroke: '#ef4444',
          lineStyle: 'dashed',
          lineWidth: 1.5,
          locked: false,
        });
      }
    }

    // 2. Pending Limit / Stop Orders (draggable Entry + draggable TP & SL)
    for (const ord of orders) {
      const ordKey = `ord:${ord.id}:entry`;
      wantedKeys.add(ordKey);
      const ordLabel = `${ord.side.toUpperCase()} ${ord.type.toUpperCase()} ${ord.qty} @ ${formatPrice(ord.price, activeDigits)}`;
      upsertLine({
        key: ordKey,
        role: 'ord-entry',
        entityId: ord.id,
        price: ord.price,
        label: ordLabel,
        stroke: ord.side === 'buy' ? '#3b82f6' : '#f59e0b',
        lineStyle: 'dashed',
        lineWidth: 1.5,
        locked: false,
      });

      if (ord.tp !== undefined) {
        const tpKey = `ord:${ord.id}:tp`;
        wantedKeys.add(tpKey);
        const tpPnl = computePricePnl(ord.symbol, ord.side, ord.qty, ord.price, ord.tp);
        upsertLine({
          key: tpKey,
          role: 'ord-tp',
          entityId: ord.id,
          price: ord.tp,
          label: `ORD TP ${formatPrice(ord.tp, activeDigits)} · ${formatMoney(tpPnl)}`,
          stroke: '#10b981',
          lineStyle: 'dotted',
          lineWidth: 1.5,
          locked: false,
        });
      }

      if (ord.sl !== undefined) {
        const slKey = `ord:${ord.id}:sl`;
        wantedKeys.add(slKey);
        const slPnl = computePricePnl(ord.symbol, ord.side, ord.qty, ord.price, ord.sl);
        upsertLine({
          key: slKey,
          role: 'ord-sl',
          entityId: ord.id,
          price: ord.sl,
          label: `ORD SL ${formatPrice(ord.sl, activeDigits)} · ${formatMoney(slPnl)}`,
          stroke: '#ef4444',
          lineStyle: 'dotted',
          lineWidth: 1.5,
          locked: false,
        });
      }
    }

    // Remove stale bindings
    const staleDrawingIds: string[] = [];
    for (const [key, binding] of bindingsByKey.entries()) {
      if (!wantedKeys.has(key)) {
        staleDrawingIds.push(binding.drawingId);
        bindingsByKey.delete(key);
        bindingsByDrawingId.delete(binding.drawingId);
      }
    }
    if (staleDrawingIds.length > 0) {
      suppressDrawingEvents = true;
      try {
        workspace.chart.drawings.removeMany(staleDrawingIds);
      } catch {
        // Ignore
      } finally {
        suppressDrawingEvents = false;
      }
    }
  };

  const scheduleSyncDrawings = () => {
    if (syncTimer !== null) return;
    syncTimer = window.setTimeout(() => {
      syncTimer = null;
      syncDrawingsNow();
    }, 110);
  };

  // --- Handle user dragging Limit/Stop/TP/SL lines directly on chart ---
  const unsubDrawingEdited = workspace.chart.on('drawing:edited', ({ id }) => {
    if (suppressDrawingEvents) return;
    const binding = bindingsByDrawingId.get(id);
    if (!binding) return;
    const doc = workspace.chart.drawings.all().find((d) => d.id === id);
    const newPriceRaw = doc?.anchors?.[0]?.price;
    if (typeof newPriceRaw !== 'number' || !Number.isFinite(newPriceRaw) || newPriceRaw <= 0) {
      return;
    }
    const newPrice = roundToDigits(newPriceRaw, activeDigits);
    binding.lastPrice = newPrice;

    if (binding.role === 'pos-tp') {
      engine.modifyPosition(binding.entityId, { tp: newPrice });
    } else if (binding.role === 'pos-sl') {
      engine.modifyPosition(binding.entityId, { sl: newPrice });
    } else if (binding.role === 'ord-entry') {
      engine.modifyOrder(binding.entityId, { price: newPrice });
    } else if (binding.role === 'ord-tp') {
      engine.modifyOrder(binding.entityId, { tp: newPrice });
    } else if (binding.role === 'ord-sl') {
      engine.modifyOrder(binding.entityId, { sl: newPrice });
    }
  });

  // Handle user deleting a pending order or TP/SL line directly on chart
  const unsubDrawingRemoved = workspace.chart.on('drawing:removed', ({ id }) => {
    if (suppressDrawingEvents) return;
    const binding = bindingsByDrawingId.get(id);
    if (!binding) return;
    bindingsByKey.delete(binding.key);
    bindingsByDrawingId.delete(id);

    if (binding.role === 'pos-tp') {
      engine.modifyPosition(binding.entityId, { tp: null });
    } else if (binding.role === 'pos-sl') {
      engine.modifyPosition(binding.entityId, { sl: null });
    } else if (binding.role === 'ord-entry') {
      engine.cancelOrder(binding.entityId);
    } else if (binding.role === 'ord-tp') {
      engine.modifyOrder(binding.entityId, { tp: null });
    } else if (binding.role === 'ord-sl') {
      engine.modifyOrder(binding.entityId, { sl: null });
    }
  });

  // --- Quote subscription (Live MT5 ticks + Bar Replay bars) ---
  const bindSymbolQuotes = (sym: string) => {
    if (unsubTick) {
      unsubTick();
      unsubTick = null;
    }
    activeSymbol = stripPrefix(sym);
    if (!activeSymbol) return;

    void provider.getSymbolInfo(activeSymbol).then((info) => {
      if (destroyed || !info) return;
      if (typeof info.pipsize === 'number' && info.pipsize > 0) {
        activePipsize = info.pipsize;
      }
    });

    unsubTick = provider.subscribeTicks(activeSymbol, (tick) => {
      if (destroyed || workspace.replay.state.active) return;
      activeDigits = tick.digits ?? activeDigits;
      activePoint = Math.pow(10, -activeDigits);
      activePipsize = activeDigits === 3 || activeDigits === 5 ? activePoint * 10 : activePoint;
      const q: QuoteSnapshot = {
        symbol: activeSymbol,
        bid: tick.bid,
        ask: tick.ask,
        price: tick.bid,
        digits: activeDigits,
        point: activePoint,
        pipsize: activePipsize,
        timeMs: tick.time_ms,
      };
      engine.onQuote(q);
      updateFloatingPrices(q);
    });

    clearAllBoundDrawings();
    syncDrawingsNow();
  };

  // Drive quotes during Bar Replay using the bar's own historical spread (not today's weekend spread)
  const applyReplayBarQuote = (bar: { time: number; close: number; spread?: number }) => {
    const tf = workspace.chart.market.timeframe ?? '';
    const barSpreadPts =
      provider.getBarSpread(activeSymbol, tf, bar.time) ??
      (typeof bar.spread === 'number' ? bar.spread : 0);
    const spreadPrice = Math.max(0, barSpreadPts) * activePoint;
    const bid = bar.close;
    const ask = bar.close + spreadPrice;
    const q: QuoteSnapshot = {
      symbol: activeSymbol,
      bid,
      ask,
      price: bar.close,
      digits: activeDigits,
      point: activePoint,
      pipsize: activePipsize,
      timeMs: bar.time,
    };
    engine.onQuote(q);
    updateFloatingPrices(q);
  };

  const unsubBar = workspace.chart.on('bar', (bar) => {
    if (destroyed || !activeSymbol) return;
    if (!workspace.replay.state.active && engine.getQuote(activeSymbol) !== null) {
      return;
    }
    applyReplayBarQuote(bar);
  });

  const unsubMarket = workspace.chart.on('market:changed', () => {
    const nextSym = stripPrefix(workspace.chart.market.symbol ?? '');
    if (nextSym && nextSym !== activeSymbol) {
      bindSymbolQuotes(nextSym);
    } else {
      scheduleSyncDrawings();
    }
  });

  const unsubCrosshair = workspace.chart.renderer.onCrosshairMove((ev) => {
    if (typeof ev.price === 'number' && Number.isFinite(ev.price) && ev.price > 0) {
      lastCrossPrice = ev.price;
    }
  });

  // --- Click-on-Chart Limit Order Placement ---
  const onHostClickCapture = (ev: MouseEvent) => {
    if (!limitPickMode) return;
    const target = ev.target as HTMLElement | null;
    if (target && (widget.contains(target) || pickHint.contains(target))) {
      return;
    }
    const rect = hostEl.getBoundingClientRect();
    if (ev.clientY - rect.top < 42) return;

    ev.preventDefault();
    ev.stopPropagation();

    if (lastCrossPrice !== null && activeSymbol) {
      const px = roundToDigits(lastCrossPrice, activeDigits);
      const q = engine.getQuote(activeSymbol);
      const refPrice = q ? (q.bid + q.ask) * 0.5 : px;
      const side: OrderSide = limitPickForcedSide ?? (px <= refPrice ? 'buy' : 'sell');
      const ordType =
        (side === 'buy' && px <= refPrice) || (side === 'sell' && px >= refPrice)
          ? 'limit'
          : 'stop';
      // Attach default draggable TP/SL offset (20 pips SL, 40 pips TP) so user can immediately drag them on chart
      const step = activePipsize * 20;
      const sl = roundToDigits(side === 'buy' ? px - step : px + step, activeDigits);
      const tp = roundToDigits(side === 'buy' ? px + step * 2 : px - step * 2, activeDigits);
      engine.placePendingOrder(activeSymbol, side, ordType, getQty(), px, { sl, tp });
    }
    setLimitPickMode(false);
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && limitPickMode) {
      ev.preventDefault();
      setLimitPickMode(false);
    }
  };

  hostEl.addEventListener('click', onHostClickCapture, true);
  window.addEventListener('keydown', onKeyDown);

  // --- Floating Button Handlers ---
  sellBtn.addEventListener('click', () => {
    if (!activeSymbol) return;
    const q = engine.getQuote(activeSymbol);
    const cached = provider.getCachedBars(activeSymbol, workspace.chart.market.timeframe ?? '');
    const fallback = cached.length > 0 ? cached[cached.length - 1].close : undefined;
    engine.placeMarketOrder(activeSymbol, 'sell', getQty(), { fallbackPrice: q?.bid ?? fallback });
  });

  buyBtn.addEventListener('click', () => {
    if (!activeSymbol) return;
    const q = engine.getQuote(activeSymbol);
    const cached = provider.getCachedBars(activeSymbol, workspace.chart.market.timeframe ?? '');
    const fallback = cached.length > 0 ? cached[cached.length - 1].close : undefined;
    engine.placeMarketOrder(activeSymbol, 'buy', getQty(), { fallbackPrice: q?.ask ?? fallback });
  });

  limitPickBtn.addEventListener('click', () => {
    setLimitPickMode(!limitPickMode);
  });

  pickCancelBtn.addEventListener('click', () => {
    setLimitPickMode(false);
  });

  panelBtn.addEventListener('click', () => {
    try {
      workspace.context().togglePanel('trading-panel');
    } catch {
      // Ignore
    }
  });

  // Collapse / Expand toggle
  let collapsed = false;
  collapseBtn.addEventListener('click', () => {
    collapsed = !collapsed;
    widget.classList.toggle('is-collapsed', collapsed);
    collapseBtn.textContent = collapsed ? '+' : '−';
  });

  // Draggable Buy/Sell widget
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let startLeft = 0;
  let startTop = 0;

  dragHandle.addEventListener('pointerdown', (ev) => {
    dragging = true;
    const hostRect = hostEl.getBoundingClientRect();
    const wRect = widget.getBoundingClientRect();
    dragStartX = ev.clientX;
    dragStartY = ev.clientY;
    startLeft = wRect.left - hostRect.left;
    startTop = wRect.top - hostRect.top;
    widget.style.right = 'auto';
    widget.style.left = `${startLeft}px`;
    widget.style.top = `${startTop}px`;
    dragHandle.setPointerCapture(ev.pointerId);
  });

  dragHandle.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    const hostRect = hostEl.getBoundingClientRect();
    const maxLeft = Math.max(8, hostRect.width - widget.offsetWidth - 8);
    const maxTop = Math.max(44, hostRect.height - widget.offsetHeight - 8);
    widget.style.left = `${Math.max(8, Math.min(maxLeft, startLeft + (ev.clientX - dragStartX)))}px`;
    widget.style.top = `${Math.max(44, Math.min(maxTop, startTop + (ev.clientY - dragStartY)))}px`;
  });

  dragHandle.addEventListener('pointerup', (ev) => {
    if (!dragging) return;
    dragging = false;
    try {
      dragHandle.releasePointerCapture(ev.pointerId);
    } catch {
      // Ignore
    }
  });

  const updateModeBadge = () => {
    const mode = engine.getMode();
    modeTag.classList.remove('is-mt5-demo', 'is-mt5-real');
    simDot.classList.remove('is-mt5-real');
    if (mode === 'mt5') {
      const acct = engine.getMt5Account();
      const tm = acct?.trade_mode ?? 'DEMO';
      modeTag.textContent = `MT5 ${tm}`;
      modeTag.classList.add(tm === 'REAL' ? 'is-mt5-real' : 'is-mt5-demo');
      simDot.textContent = tm === 'REAL' ? L('● Canlı', '● Live') : L('● Demo', '● Demo');
      if (tm === 'REAL') simDot.classList.add('is-mt5-real');
    } else {
      modeTag.textContent = L('Sanal İşlem', 'Paper Trade');
      simDot.textContent = L('● Simülasyon', '● Simulation');
    }
  };

  const unsubEngine = engine.subscribe(() => {
    updateModeBadge();
    scheduleSyncDrawings();
  });

  // Safety: never allow live MT5 order routing while Bar Replay is active,
  // and immediately sync Bid/Ask to the active replay candle on start/end.
  const unsubReplayStart = workspace.replay.on('replay:start', ({ cursorTime }) => {
    if (engine.getMode() === 'mt5') {
      engine.disableMt5Mode();
    }
    const tf = workspace.chart.market.timeframe ?? '';
    const cached = provider.getCachedBars(activeSymbol, tf);
    for (let i = cached.length - 1; i >= 0; i--) {
      if (cached[i].time <= cursorTime) {
        applyReplayBarQuote(cached[i]);
        break;
      }
    }
  });

  const unsubReplayEnd = workspace.replay.on('replay:end', () => {
    const live = provider.getLatestTick(activeSymbol);
    if (live && live.bid > 0 && live.ask > 0) {
      const q: QuoteSnapshot = {
        symbol: activeSymbol,
        bid: live.bid,
        ask: Math.max(live.ask, live.bid),
        price: live.bid,
        digits: live.digits ?? activeDigits,
        point: activePoint,
        pipsize: activePipsize,
        timeMs: live.time_ms,
      };
      engine.onQuote(q);
      updateFloatingPrices(q);
    }
  });

  const unsubEvents = engine.onEvent((ev) => {
    try {
      workspace.context().toast(ev.message, ev.tone);
    } catch {
      // Ignore
    }
  });

  // Initial bind once chart is ready
  void workspace.chart.ready().then(() => {
    if (destroyed) return;
    bindSymbolQuotes(workspace.chart.market.symbol ?? '');
  });

  return {
    enterLimitPickMode(side?: OrderSide) {
      setLimitPickMode(true, side);
    },
    setVisible(visible: boolean) {
      widget.hidden = !visible;
    },
    destroy() {
      destroyed = true;
      if (syncTimer !== null) {
        window.clearTimeout(syncTimer);
        syncTimer = null;
      }
      if (unsubTick) unsubTick();
      unsubDrawingEdited();
      unsubDrawingRemoved();
      unsubBar();
      unsubMarket();
      unsubCrosshair();
      unsubEngine();
      unsubReplayStart();
      unsubReplayEnd();
      unsubEvents();
      hostEl.removeEventListener('click', onHostClickCapture, true);
      window.removeEventListener('keydown', onKeyDown);
      clearAllBoundDrawings();
      widget.remove();
      pickHint.remove();
    },
  };
}
