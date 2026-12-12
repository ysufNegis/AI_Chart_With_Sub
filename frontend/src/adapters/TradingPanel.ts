import {
  registerIcon,
  registerSidePanel,
  registerWidgetAction,
  type Vela,
  type WidgetContext,
} from '@luxalgo/vela';
import {
  computePricePnl,
  type OrderSide,
} from '../engine/PaperTradingEngine';
import type { TradingRouter } from '../engine/TradingRouter';
import { L } from '../i18n';
import { stripPrefix, type Mt5Provider } from '../providers/Mt5Provider';
import type { ChartTradingBridgeHandle } from './ChartTradingBridge';

export interface TradingPanelDeps {
  engine: TradingRouter;
  provider: Mt5Provider;
  getBridge: () => ChartTradingBridgeHandle | null;
}

let tradingPanelRegistered = false;
let currentTradingDeps: TradingPanelDeps | null = null;

function formatUtcShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '--';
  return new Date(ms).toISOString().slice(2, 16).replace('T', ' ');
}

function fmtPrice(price: number, digits = 5): string {
  if (!Number.isFinite(price)) return '--';
  return price.toFixed(Math.max(0, Math.min(8, digits)));
}

function fmtMoney(val: number): string {
  const sign = val >= 0 ? '+' : '-';
  return `${sign}$${Math.abs(val).toFixed(2)}`;
}

export function registerTradingPanel(deps: TradingPanelDeps): void {
  currentTradingDeps = deps;
  if (tradingPanelRegistered) {
    return;
  }
  tradingPanelRegistered = true;

  registerIcon(
    'nc-trading',
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 5.5h11M10.5 2.5l3 3-3 3"/><path d="M13.5 10.5h-11M5.5 7.5l-3 3 3 3"/></svg>',
  );

  registerWidgetAction({
    id: 'nc-toggle-trading',
    target: 'topbar',
    align: 'right',
    order: 11,
    icon: 'nc-trading',
    label: L('Al / Sat', 'Trade'),
    run: (ctx) => {
      ctx.togglePanel('trading-panel');
    },
  });

  registerSidePanel({
    id: 'trading-panel',
    title: L('Al / Sat (MT5 / Paper)', 'Order Panel (MT5 / Paper)'),
    icon: 'nc-trading',
    order: 1,
    width: 390,
    resizable: true,
    minWidth: 330,
    maxWidth: 620,
    maximizable: false,
    placement: 'column',
    mount(ctx: WidgetContext, body: HTMLElement, header) {
      let currentChart: Vela | null = null;
      let orderSide: OrderSide = 'buy';
      let orderType: 'market' | 'limit' | 'stop' = 'market';
      let activeTab: 'positions' | 'orders' | 'history' = 'positions';

      body.classList.add('nc-trd-panel-body');
      body.replaceChildren();

      // Header: PAPER / MT5 mode toggle + Reset button
      const hdrSlot = document.createElement('div');
      hdrSlot.className = 'nc-trd-hdr-slot';
      const modeSwitchBtn = document.createElement('button');
      modeSwitchBtn.type = 'button';
      modeSwitchBtn.className = 'nc-trd-paper-badge is-clickable';
      modeSwitchBtn.setAttribute('data-testid', 'trading-mode-toggle-btn');
      modeSwitchBtn.textContent = 'PAPER';
      modeSwitchBtn.title = L(
        'Bağlı MT5 Broker hesabına geçmek için tıklayın',
        'Click to switch between Paper and connected MT5 Broker execution',
      );
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'nc-pine-remove-btn';
      resetBtn.textContent = L('Sıfırla', 'Reset');
      hdrSlot.append(modeSwitchBtn, resetBtn);
      header.slot.replaceChildren(hdrSlot);

      // 1. Account Summary Strip
      const acctGrid = document.createElement('div');
      acctGrid.className = 'nc-trd-acct-grid';
      const acctBalance = document.createElement('div');
      const acctEquity = document.createElement('div');
      const acctFloat = document.createElement('div');
      acctGrid.append(acctBalance, acctEquity, acctFloat);

      // 2. Order Ticket Card
      const ticket = document.createElement('div');
      ticket.className = 'nc-trd-ticket';

      const sideRow = document.createElement('div');
      sideRow.className = 'nc-trd-side-row';
      const buySideBtn = document.createElement('button');
      buySideBtn.type = 'button';
      buySideBtn.className = 'nc-trd-side-btn is-buy is-active';
      const sellSideBtn = document.createElement('button');
      sellSideBtn.type = 'button';
      sellSideBtn.className = 'nc-trd-side-btn is-sell';
      sideRow.append(sellSideBtn, buySideBtn);

      const typeRow = document.createElement('div');
      typeRow.className = 'nc-trd-type-row';
      const typeBtns: Record<'market' | 'limit' | 'stop', HTMLButtonElement> = {
        market: document.createElement('button'),
        limit: document.createElement('button'),
        stop: document.createElement('button'),
      };
      typeBtns.market.textContent = L('Piyasa', 'Market');
      typeBtns.limit.textContent = 'Limit';
      typeBtns.stop.textContent = 'Stop';
      for (const k of ['market', 'limit', 'stop'] as const) {
        typeBtns[k].type = 'button';
        typeBtns[k].className = `nc-trd-type-btn${k === orderType ? ' is-active' : ''}`;
        typeRow.appendChild(typeBtns[k]);
      }

      // Entry price row (for Limit / Stop)
      const priceRow = document.createElement('div');
      priceRow.className = 'nc-trd-field-row';
      priceRow.hidden = true;
      const priceLabel = document.createElement('label');
      priceLabel.textContent = L('Emir Fiyatı', 'Order Price');
      const priceInputWrap = document.createElement('div');
      priceInputWrap.className = 'nc-trd-input-wrap';
      const priceInput = document.createElement('input');
      priceInput.type = 'number';
      priceInput.step = 'any';
      priceInput.className = 'nc-trd-input';
      const pickChartBtn = document.createElement('button');
      pickChartBtn.type = 'button';
      pickChartBtn.className = 'nc-trd-mini-btn';
      pickChartBtn.textContent = L('Grafikten', 'Pick');
      pickChartBtn.title = L('Grafiğe tıklayarak limit emir bırak', 'Click on chart to place order');
      priceInputWrap.append(priceInput, pickChartBtn);
      priceRow.append(priceLabel, priceInputWrap);

      // Qty row + quick lot buttons
      const qtyRow = document.createElement('div');
      qtyRow.className = 'nc-trd-field-row';
      const qtyLabel = document.createElement('label');
      qtyLabel.textContent = L('Miktar (Lot)', 'Quantity (Lots)');
      const qtyInput = document.createElement('input');
      qtyInput.type = 'number';
      qtyInput.min = '0.01';
      qtyInput.step = '0.01';
      qtyInput.value = '0.10';
      qtyInput.className = 'nc-trd-input';
      qtyRow.append(qtyLabel, qtyInput);

      const lotPresets = document.createElement('div');
      lotPresets.className = 'nc-trd-lots';
      for (const lot of ['0.01', '0.05', '0.10', '0.50', '1.00']) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'nc-trd-lot-chip';
        b.textContent = lot;
        b.addEventListener('click', () => {
          qtyInput.value = lot;
          updateRiskPreview();
        });
        lotPresets.appendChild(b);
      }

      // SL / TP inputs
      const sltpRow = document.createElement('div');
      sltpRow.className = 'nc-trd-sltp-grid';

      const slBox = document.createElement('div');
      slBox.className = 'nc-trd-field-row';
      const slLabel = document.createElement('label');
      slLabel.textContent = 'Stop Loss (SL)';
      const slInput = document.createElement('input');
      slInput.type = 'number';
      slInput.step = 'any';
      slInput.placeholder = L('Opsiyonel', 'Optional');
      slInput.className = 'nc-trd-input';
      slBox.append(slLabel, slInput);

      const tpBox = document.createElement('div');
      tpBox.className = 'nc-trd-field-row';
      const tpLabel = document.createElement('label');
      tpLabel.textContent = 'Take Profit (TP)';
      const tpInput = document.createElement('input');
      tpInput.type = 'number';
      tpInput.step = 'any';
      tpInput.placeholder = L('Opsiyonel', 'Optional');
      tpInput.className = 'nc-trd-input';
      tpBox.append(tpLabel, tpInput);

      sltpRow.append(slBox, tpBox);

      const riskPreview = document.createElement('div');
      riskPreview.className = 'nc-trd-risk-preview';
      riskPreview.textContent = '';

      const submitBtn = document.createElement('button');
      submitBtn.type = 'button';
      submitBtn.className = 'nc-trd-submit-btn is-buy';
      submitBtn.setAttribute('data-testid', 'order-ticket-submit-btn');

      ticket.append(sideRow, typeRow, priceRow, qtyRow, lotPresets, sltpRow, riskPreview, submitBtn);

      // 3. Tabs: Positions | Orders | History
      const tabsWrap = document.createElement('div');
      tabsWrap.className = 'nc-ai-tabs-wrap';
      const tabsBar = document.createElement('div');
      tabsBar.className = 'nc-ai-tabs';

      const posTabBtn = document.createElement('button');
      posTabBtn.type = 'button';
      posTabBtn.className = 'nc-ai-tab is-active';
      const ordTabBtn = document.createElement('button');
      ordTabBtn.type = 'button';
      ordTabBtn.className = 'nc-ai-tab';
      const histTabBtn = document.createElement('button');
      histTabBtn.type = 'button';
      histTabBtn.className = 'nc-ai-tab';
      tabsBar.append(posTabBtn, ordTabBtn, histTabBtn);
      tabsWrap.appendChild(tabsBar);

      const listContainer = document.createElement('div');
      listContainer.className = 'nc-trd-list';

      body.append(acctGrid, ticket, tabsWrap, listContainer);

      const getChart = (): Vela | null => {
        if (currentChart) return currentChart;
        try {
          return ctx.chart;
        } catch {
          return null;
        }
      };

      const getActiveSymbol = (): string => {
        const ch = getChart();
        return stripPrefix(ch?.market.symbol ?? '');
      };

      const getActiveQuote = () => {
        const sym = getActiveSymbol();
        return sym ? currentTradingDeps?.engine.getQuote(sym) ?? null : null;
      };

      const updateSubmitLabel = () => {
        const sideLabel = orderSide === 'buy' ? 'BUY' : 'SELL';
        const qty = Math.max(0.01, Number(qtyInput.value) || 0.1).toFixed(2);
        const typeLabel =
          orderType === 'market' ? L('Piyasa', 'Market') : orderType.toUpperCase();
        submitBtn.textContent = `${sideLabel} ${typeLabel} · ${qty} Lot`;
        submitBtn.classList.toggle('is-buy', orderSide === 'buy');
        submitBtn.classList.toggle('is-sell', orderSide === 'sell');
      };

      const updateRiskPreview = () => {
        const sym = getActiveSymbol();
        const q = getActiveQuote();
        const qty = Math.max(0.01, Number(qtyInput.value) || 0.1);
        const entry =
          orderType === 'market'
            ? (orderSide === 'buy' ? q?.ask : q?.bid) ?? 0
            : Number(priceInput.value) || 0;
        const sl = Number(slInput.value) || 0;
        const tp = Number(tpInput.value) || 0;
        if (!sym || entry <= 0 || (sl <= 0 && tp <= 0)) {
          riskPreview.textContent = L(
            'SL/TP girerek veya grafikte çizgiyi sürükleyerek risk/ödül ayarlayın.',
            'Set SL/TP here or drag TP/SL lines directly on the chart.',
          );
          return;
        }
        const parts: string[] = [];
        let riskAbs = 0;
        let rewardAbs = 0;
        if (sl > 0) {
          const slPnl = computePricePnl(sym, orderSide, qty, entry, sl);
          riskAbs = Math.abs(slPnl);
          parts.push(`SL: ${fmtMoney(slPnl)}`);
        }
        if (tp > 0) {
          const tpPnl = computePricePnl(sym, orderSide, qty, entry, tp);
          rewardAbs = Math.abs(tpPnl);
          parts.push(`TP: ${fmtMoney(tpPnl)}`);
        }
        if (riskAbs > 0 && rewardAbs > 0) {
          parts.push(`R:R 1:${(rewardAbs / riskAbs).toFixed(2)}`);
        }
        riskPreview.textContent = parts.join(' · ');
      };

      const setSide = (side: OrderSide) => {
        orderSide = side;
        buySideBtn.classList.toggle('is-active', side === 'buy');
        sellSideBtn.classList.toggle('is-active', side === 'sell');
        updateSubmitLabel();
        updateRiskPreview();
      };

      const setOrderType = (next: 'market' | 'limit' | 'stop') => {
        orderType = next;
        for (const k of ['market', 'limit', 'stop'] as const) {
          typeBtns[k].classList.toggle('is-active', k === next);
        }
        priceRow.hidden = next === 'market';
        if (next !== 'market' && !priceInput.value) {
          const q = getActiveQuote();
          if (q) {
            const offset = q.pipsize * 10;
            const suggested =
              (orderSide === 'buy' && next === 'limit') ||
              (orderSide === 'sell' && next === 'stop')
                ? q.bid - offset
                : q.ask + offset;
            priceInput.value = fmtPrice(suggested, q.digits);
          }
        }
        updateSubmitLabel();
        updateRiskPreview();
      };

      const setActiveTab = (tab: 'positions' | 'orders' | 'history') => {
        activeTab = tab;
        posTabBtn.classList.toggle('is-active', tab === 'positions');
        ordTabBtn.classList.toggle('is-active', tab === 'orders');
        histTabBtn.classList.toggle('is-active', tab === 'history');
        renderList();
      };

      const jumpToTime = (timeMs: number) => {
        const ch = getChart();
        if (!ch || !Number.isFinite(timeMs) || timeMs <= 0) return;
        const vr = ch.getVisibleRange();
        const span =
          vr && Number.isFinite(vr.from) && Number.isFinite(vr.to) && vr.to > vr.from
            ? vr.to - vr.from
            : 3_600_000 * 100;
        ch.setVisibleRange({ from: timeMs - span * 0.5, to: timeMs + span * 0.5 });
      };

      const renderList = () => {
        const eng = currentTradingDeps?.engine;
        if (!eng) return;

        const positions = eng.getPositions();
        const orders = eng.getOrders();
        const history = eng.getHistory();

        posTabBtn.textContent = `${L('Pozisyonlar', 'Positions')} (${positions.length})`;
        ordTabBtn.textContent = `${L('Emirler', 'Orders')} (${orders.length})`;
        histTabBtn.textContent = `${L('Geçmiş', 'History')} (${history.length})`;

        listContainer.replaceChildren();

        if (activeTab === 'positions') {
          if (positions.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'nc-pine-active-empty';
            empty.textContent = L('Açık pozisyon yok.', 'No open positions.');
            listContainer.appendChild(empty);
            return;
          }

          if (positions.length > 1) {
            const bar = document.createElement('div');
            bar.className = 'nc-trd-bulk-bar';
            const closeAllBtn = document.createElement('button');
            closeAllBtn.type = 'button';
            closeAllBtn.className = 'nc-pine-remove-btn';
            closeAllBtn.textContent = L('Tümünü Kapat', 'Close All');
            closeAllBtn.addEventListener('click', () => eng.closeAllPositions());
            bar.appendChild(closeAllBtn);
            listContainer.appendChild(bar);
          }

          for (const pos of positions) {
            const q = eng.getQuote(pos.symbol);
            const digits = q?.digits ?? 5;
            const pipsize = q?.pipsize ?? (pos.entryPrice < 20 ? 0.0001 : 0.1);
            const card = document.createElement('div');
            card.className = 'nc-trd-card';

            const top = document.createElement('div');
            top.className = 'nc-trd-card-top';
            const left = document.createElement('div');
            left.innerHTML = `<span class="nc-trd-side-tag ${pos.side === 'buy' ? 'is-pos' : 'is-neg'}">${pos.side === 'buy' ? 'LONG' : 'SHORT'}</span> <strong>${pos.symbol}</strong> <span class="nc-bt-sub">${pos.qty} lot</span>`;
            const right = document.createElement('div');
            right.className = `nc-trd-pnl ${pos.unrealizedPnl >= 0 ? 'is-pos' : 'is-neg'}`;
            right.textContent = `${fmtMoney(pos.unrealizedPnl)} (${pos.unrealizedPips >= 0 ? '+' : ''}${pos.unrealizedPips.toFixed(1)}p)`;
            top.append(left, right);

            const meta = document.createElement('div');
            meta.className = 'nc-trd-card-meta';
            meta.textContent = `${fmtPrice(pos.entryPrice, digits)} → ${fmtPrice(pos.currentPrice, digits)} · SL: ${pos.sl ? fmtPrice(pos.sl, digits) : '--'} · TP: ${pos.tp ? fmtPrice(pos.tp, digits) : '--'}`;

            const actions = document.createElement('div');
            actions.className = 'nc-trd-card-actions';

            const sltpBtn = document.createElement('button');
            sltpBtn.type = 'button';
            sltpBtn.className = 'nc-trd-mini-btn';
            sltpBtn.textContent = pos.sl || pos.tp ? L('TP/SL Sıfırla', 'Reset TP/SL') : L('+ TP/SL Çizgisi', '+ TP/SL Lines');
            sltpBtn.title = L('Grafiğe sürüklenebilir TP ve SL çizgileri ekle', 'Attach draggable TP & SL lines on chart');
            sltpBtn.addEventListener('click', () => {
              const step = pipsize * 20;
              const nextSl =
                pos.side === 'buy' ? pos.entryPrice - step : pos.entryPrice + step;
              const nextTp =
                pos.side === 'buy' ? pos.entryPrice + step * 2 : pos.entryPrice - step * 2;
              eng.modifyPosition(pos.id, {
                sl: Number(fmtPrice(nextSl, digits)),
                tp: Number(fmtPrice(nextTp, digits)),
              });
            });

            const beBtn = document.createElement('button');
            beBtn.type = 'button';
            beBtn.className = 'nc-trd-mini-btn';
            beBtn.textContent = 'BE';
            beBtn.title = L('Stop Loss girişe çek (Breakeven)', 'Move SL to Breakeven');
            beBtn.addEventListener('click', () => eng.moveStopToBreakeven(pos.id));

            const revBtn = document.createElement('button');
            revBtn.type = 'button';
            revBtn.className = 'nc-trd-mini-btn';
            revBtn.textContent = L('Tersine', 'Reverse');
            revBtn.addEventListener('click', () => eng.reversePosition(pos.id));

            const closeBtn = document.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'nc-trd-mini-btn is-danger';
            closeBtn.textContent = L('Kapat', 'Close');
            closeBtn.addEventListener('click', () => eng.closePosition(pos.id, 'manual'));

            actions.append(sltpBtn, beBtn, revBtn, closeBtn);
            card.append(top, meta, actions);
            listContainer.appendChild(card);
          }
          return;
        }

        if (activeTab === 'orders') {
          if (orders.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'nc-pine-active-empty';
            empty.textContent = L(
              'Bekleyen limit/stop emri yok. Grafikten "+ Limit" ile ekleyebilirsiniz.',
              'No pending limit/stop orders. Use "+ Limit" on the chart or the form above.',
            );
            listContainer.appendChild(empty);
            return;
          }

          for (const ord of orders) {
            const q = eng.getQuote(ord.symbol);
            const digits = q?.digits ?? 5;
            const card = document.createElement('div');
            card.className = 'nc-trd-card';

            const top = document.createElement('div');
            top.className = 'nc-trd-card-top';
            const left = document.createElement('div');
            left.innerHTML = `<span class="nc-trd-side-tag ${ord.side === 'buy' ? 'is-pos' : 'is-neg'}">${ord.side.toUpperCase()} ${ord.type.toUpperCase()}</span> <strong>${ord.symbol}</strong> <span class="nc-bt-sub">${ord.qty} lot</span>`;
            const right = document.createElement('div');
            right.className = 'nc-trd-pnl';
            right.textContent = `@ ${fmtPrice(ord.price, digits)}`;
            top.append(left, right);

            const meta = document.createElement('div');
            meta.className = 'nc-trd-card-meta';
            meta.textContent = `SL: ${ord.sl ? fmtPrice(ord.sl, digits) : '--'} · TP: ${ord.tp ? fmtPrice(ord.tp, digits) : '--'} · ${L('Grafikte sürükleyip düzenle', 'Drag line on chart to modify')}`;

            const actions = document.createElement('div');
            actions.className = 'nc-trd-card-actions';
            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'nc-trd-mini-btn is-danger';
            cancelBtn.textContent = L('İptal Et', 'Cancel');
            cancelBtn.addEventListener('click', () => eng.cancelOrder(ord.id));
            actions.appendChild(cancelBtn);

            card.append(top, meta, actions);
            listContainer.appendChild(card);
          }
          return;
        }

        // History tab
        if (history.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'nc-pine-active-empty';
          empty.textContent = L('Henüz kapanmış işlem yok.', 'No closed trades yet.');
          listContainer.appendChild(empty);
          return;
        }

        const recent = [...history].reverse().slice(0, 50);
        for (const tr of recent) {
          const digits = tr.entryPrice < 20 ? 5 : 2;
          const card = document.createElement('div');
          card.className = 'nc-trd-card is-clickable';
          card.title = L('Grafikte bu işleme git', 'Jump to trade on chart');
          card.addEventListener('click', () => jumpToTime(tr.entryTime));

          const top = document.createElement('div');
          top.className = 'nc-trd-card-top';
          const left = document.createElement('div');
          left.innerHTML = `<span class="nc-trd-side-tag ${tr.side === 'buy' ? 'is-pos' : 'is-neg'}">${tr.side === 'buy' ? 'LONG' : 'SHORT'}</span> <strong>${tr.symbol}</strong> <span class="nc-bt-sub">${tr.exitReason.toUpperCase()}</span>`;
          const right = document.createElement('div');
          right.className = `nc-trd-pnl ${tr.pnl >= 0 ? 'is-pos' : 'is-neg'}`;
          right.textContent = fmtMoney(tr.pnl);
          top.append(left, right);

          const meta = document.createElement('div');
          meta.className = 'nc-trd-card-meta';
          meta.textContent = `${fmtPrice(tr.entryPrice, digits)} → ${fmtPrice(tr.exitPrice, digits)} · ${formatUtcShort(tr.exitTime)}`;

          card.append(top, meta);
          listContainer.appendChild(card);
        }
      };

      const renderAll = () => {
        const eng = currentTradingDeps?.engine;
        if (!eng) return;

        const mode = eng.getMode();
        const mt5Acct = eng.getMt5Account();
        modeSwitchBtn.classList.remove('is-mt5-demo', 'is-mt5-real');
        if (mode === 'mt5') {
          const tm = mt5Acct?.trade_mode ?? 'DEMO';
          modeSwitchBtn.textContent = `MT5 ${tm} #${mt5Acct?.login ?? ''}`;
          modeSwitchBtn.classList.add(tm === 'REAL' ? 'is-mt5-real' : 'is-mt5-demo');
          resetBtn.hidden = true;
        } else {
          modeSwitchBtn.textContent = L('PAPER → MT5 Bağla', 'PAPER → Connect MT5');
          resetBtn.hidden = false;
        }

        const acct = eng.getAccountSummary();
        const cur = mode === 'mt5' && mt5Acct?.currency ? `${mt5Acct.currency} ` : '$';
        acctBalance.className = 'nc-trd-acct-cell';
        acctBalance.innerHTML = `<div class="nc-bt-kpi-lbl">${L('Bakiye', 'Balance')}</div><div class="nc-trd-acct-val">${cur}${acct.balance.toFixed(2)}</div>`;

        acctEquity.className = 'nc-trd-acct-cell';
        acctEquity.innerHTML = `<div class="nc-bt-kpi-lbl">${L('Varlık', 'Equity')}</div><div class="nc-trd-acct-val">${cur}${acct.equity.toFixed(2)}</div>`;

        acctFloat.className = 'nc-trd-acct-cell';
        acctFloat.innerHTML = `<div class="nc-bt-kpi-lbl">${L('Açık K/Z', 'Open P&L')}</div><div class="nc-trd-acct-val ${acct.unrealizedPnl >= 0 ? 'is-pos' : 'is-neg'}">${fmtMoney(acct.unrealizedPnl)}</div>`;

        const q = getActiveQuote();
        const bidStr = q ? fmtPrice(q.bid, q.digits) : '--';
        const askStr = q ? fmtPrice(q.ask, q.digits) : '--';
        sellSideBtn.innerHTML = `<span>SELL</span><small>${bidStr}</small>`;
        buySideBtn.innerHTML = `<span>BUY</span><small>${askStr}</small>`;

        updateSubmitLabel();
        updateRiskPreview();
        renderList();
      };

      // Event bindings
      buySideBtn.addEventListener('click', () => setSide('buy'));
      sellSideBtn.addEventListener('click', () => setSide('sell'));
      typeBtns.market.addEventListener('click', () => setOrderType('market'));
      typeBtns.limit.addEventListener('click', () => setOrderType('limit'));
      typeBtns.stop.addEventListener('click', () => setOrderType('stop'));

      qtyInput.addEventListener('input', () => {
        updateSubmitLabel();
        updateRiskPreview();
      });
      priceInput.addEventListener('input', updateRiskPreview);
      slInput.addEventListener('input', updateRiskPreview);
      tpInput.addEventListener('input', updateRiskPreview);

      pickChartBtn.addEventListener('click', () => {
        currentTradingDeps?.getBridge()?.enterLimitPickMode(orderSide);
      });

      submitBtn.addEventListener('click', () => {
        const eng = currentTradingDeps?.engine;
        const sym = getActiveSymbol();
        if (!eng || !sym) return;

        const qty = Math.max(0.01, Number(qtyInput.value) || 0.1);
        const sl = Number(slInput.value) > 0 ? Number(slInput.value) : undefined;
        const tp = Number(tpInput.value) > 0 ? Number(tpInput.value) : undefined;

        if (orderType === 'market') {
          const ch = getChart();
          const cached = currentTradingDeps?.provider.getCachedBars(
            sym,
            ch?.market.timeframe ?? '',
          );
          const fallback =
            cached && cached.length > 0 ? cached[cached.length - 1].close : undefined;
          eng.placeMarketOrder(sym, orderSide, qty, { sl, tp, fallbackPrice: fallback });
          setActiveTab('positions');
        } else {
          const px = Number(priceInput.value);
          if (!Number.isFinite(px) || px <= 0) {
            ctx.toast(L('Geçerli bir emir fiyatı girin.', 'Enter a valid order price.'), 'error');
            return;
          }
          eng.placePendingOrder(sym, orderSide, orderType, qty, px, { sl, tp });
          setActiveTab('orders');
        }
      });

      modeSwitchBtn.addEventListener('click', () => {
        const eng = currentTradingDeps?.engine;
        if (!eng) return;
        if (eng.getMode() === 'mt5') {
          eng.disableMt5Mode();
          return;
        }
        modeSwitchBtn.disabled = true;
        void eng
          .fetchMt5Account()
          .then((acct) => {
            const warning =
              acct.trade_mode === 'REAL'
                ? L(
                    'DİKKAT: Bu GERÇEK PARA (REAL) MT5 hesabıdır!',
                    'WARNING: This is a REAL-MONEY MT5 account!',
                  )
                : L('MT5 Demo/Test hesabı tespit edildi.', 'MT5 Demo account detected.');
            const msg = `${warning}\n\nBroker: ${acct.company}\nServer: ${acct.server}\nAccount: #${acct.login} (${acct.trade_mode})\nBalance: ${acct.balance.toFixed(2)} ${acct.currency}\n\n${L(
              'Emirleri doğrudan bağlı MT5 hesabına iletmeyi onaylıyor musunuz?',
              'Confirm enabling order routing to this connected MT5 account?',
            )}`;
            const confirmed = window.confirm(msg);
            if (confirmed) {
              return eng.enableMt5Mode(true);
            }
            return false;
          })
          .catch((err) => {
            const text = err instanceof Error ? err.message : String(err);
            ctx.toast(
              L(`MT5 hesabı okunamadı: ${text}`, `Failed to read MT5 account: ${text}`),
              'error',
            );
          })
          .finally(() => {
            modeSwitchBtn.disabled = false;
          });
      });

      resetBtn.addEventListener('click', () => {
        currentTradingDeps?.engine.resetAccount(10_000);
      });

      posTabBtn.addEventListener('click', () => setActiveTab('positions'));
      ordTabBtn.addEventListener('click', () => setActiveTab('orders'));
      histTabBtn.addEventListener('click', () => setActiveTab('history'));

      const unsub = deps.engine.subscribe(renderAll);
      renderAll();

      return {
        onChart(nextChart) {
          currentChart = nextChart;
          renderAll();
        },
        onOpen() {
          renderAll();
        },
        destroy() {
          unsub();
        },
      };
    },
  });
}
