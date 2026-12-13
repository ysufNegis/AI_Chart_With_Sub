import {
  registerIcon,
  registerSidePanel,
  registerWidgetAction,
  type StrategyState,
  type StrategyTrade,
  type Vela,
  type WidgetContext,
} from '@luxalgo/vela';
import {
  STARTER_SCRIPTS,
  type PineExecutionReport,
  type PineManager,
  type StrategyReportDetail,
} from '../engine/PineManager';
import {
  runTickBacktest,
  type TickBacktestSummary,
  type TickSimulatedTrade,
} from '../engine/TickBacktestEngine';
import { L } from '../i18n';
import { stripPrefix, type Mt5Provider } from '../providers/Mt5Provider';

export interface PineEditorPanelDeps {
  pineManager: PineManager;
  provider?: Mt5Provider;
}

const EDITOR_STORAGE_KEY = 'negischart_pine_editor_code';

const getBlankIndicator = () => L(
  `//@version=5
indicator("Özel İndikatörüm", overlay=true)
len = input.int(20, "Periyot", minval=1)
ma = ta.ema(close, len)
plot(ma, "EMA", color=color.aqua, linewidth=2)`,
  `//@version=5
indicator("My Custom Indicator", overlay=true)
len = input.int(20, "Period", minval=1)
ma = ta.ema(close, len)
plot(ma, "EMA", color=color.aqua, linewidth=2)`,
);

let pinePanelRegistered = false;
let currentPineDeps: PineEditorPanelDeps | null = null;

function extractPineTitle(code: string): string | undefined {
  const m = /(?:indicator|strategy)\s*\(\s*["']([^"']+)["']/.exec(code);
  return m?.[1]?.trim() || undefined;
}

function formatUtcShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '--';
  return new Date(ms).toISOString().slice(2, 16).replace('T', ' ');
}

function computeStrategyMetrics(s: StrategyState) {
  const closedCount = s.wins + s.losses + s.even;
  const winRate = closedCount > 0 ? (s.wins / closedCount) * 100 : 0;
  const netPct = s.initialCapital > 0 ? (s.netPnl / s.initialCapital) * 100 : 0;
  const ddPct = s.initialCapital > 0 ? (s.maxDrawdown / s.initialCapital) * 100 : 0;
  const pf =
    s.grossLoss > 0
      ? (s.grossProfit / s.grossLoss).toFixed(2)
      : s.grossProfit > 0
        ? '∞'
        : '0.00';
  return { closedCount, winRate, netPct, ddPct, pf };
}

export function registerPineEditorPanel(deps: PineEditorPanelDeps): void {
  currentPineDeps = deps;
  if (pinePanelRegistered) {
    return;
  }
  pinePanelRegistered = true;

  registerIcon(
    'nc-pine-code',
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 4.5L2 8l3.5 3.5"/><path d="M10.5 4.5L14 8l-3.5 3.5"/><path d="M9 3l-2 10"/></svg>',
  );

  registerWidgetAction({
    id: 'nc-toggle-pine-editor',
    target: 'topbar',
    align: 'right',
    order: 12,
    icon: 'nc-pine-code',
    label: L('Pine Editör', 'Pine Editor'),
    run: (ctx) => {
      ctx.togglePanel('pine-editor');
    },
  });

  registerSidePanel({
    id: 'pine-editor',
    title: L('Pine Editör', 'Pine Editor'),
    icon: 'nc-pine-code',
    order: 2,
    width: 420,
    resizable: true,
    minWidth: 340,
    maxWidth: 720,
    maximizable: true,
    placement: 'column',
    mount(ctx: WidgetContext, body: HTMLElement, header) {
      let currentChart: Vela | null = null;
      let activeScriptId: string | undefined;

      body.classList.add('nc-pine-panel-body');
      body.replaceChildren();

      // Header controls: template picker + run button
      const hdrControls = document.createElement('div');
      hdrControls.className = 'nc-pine-hdr-controls';

      const templateSelect = document.createElement('select');
      templateSelect.className = 'nc-pine-select';
      templateSelect.setAttribute('aria-label', L('Pine şablonu seç', 'Select Pine template'));

      const customOpt = document.createElement('option');
      customOpt.value = '';
      customOpt.textContent = L('Şablonlar...', 'Templates...');
      templateSelect.appendChild(customOpt);

      const blankOpt = document.createElement('option');
      blankOpt.value = '__blank__';
      blankOpt.textContent = L('+ Boş İndikatör', '+ Blank Indicator');
      templateSelect.appendChild(blankOpt);

      for (const s of STARTER_SCRIPTS) {
        const opt = document.createElement('option');
        opt.value = s.id;
        opt.textContent = s.title;
        templateSelect.appendChild(opt);
      }

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'nc-pine-remove-btn';
      saveBtn.setAttribute('data-testid', 'pine-editor-save-btn');
      saveBtn.title = L('Scripti kütüphaneye kaydet', 'Save script to library');
      saveBtn.textContent = L('Kaydet', 'Save');

      const runBtn = document.createElement('button');
      runBtn.type = 'button';
      runBtn.className = 'nc-pine-run-btn';
      runBtn.setAttribute('data-testid', 'pine-editor-run-btn');
      runBtn.title = L('Kodu derle ve grafiğe ekle (Ctrl+Enter)', 'Compile and add to chart (Ctrl+Enter)');
      runBtn.textContent = L('Grafiğe Ekle', 'Add to Chart');

      hdrControls.append(templateSelect, saveBtn, runBtn);
      header.slot.replaceChildren(hdrControls);

      // Code editor container (line numbers + monospace textarea)
      const editorWrap = document.createElement('div');
      editorWrap.className = 'nc-pine-editor-wrap';

      const gutter = document.createElement('pre');
      gutter.className = 'nc-pine-gutter';
      gutter.setAttribute('aria-hidden', 'true');

      const textarea = document.createElement('textarea');
      textarea.className = 'nc-pine-textarea';
      textarea.setAttribute('data-testid', 'pine-editor-textarea');
      textarea.spellcheck = false;
      textarea.autocapitalize = 'off';
      textarea.autocomplete = 'off';
      textarea.placeholder = '//@version=5\nindicator("...", overlay=true)\n...';

      let initialCode = getBlankIndicator();
      try {
        const saved = window.localStorage.getItem(EDITOR_STORAGE_KEY);
        if (saved && saved.trim()) {
          initialCode = saved;
        }
      } catch {
        // Ignore storage errors
      }
      textarea.value = initialCode;

      editorWrap.append(gutter, textarea);

      // Status / compiler output bar
      const statusBar = document.createElement('div');
      statusBar.className = 'nc-pine-status';
      statusBar.textContent = L('Pine Script v5 · Çalıştırmak için Ctrl+Enter', 'Pine Script v5 · Press Ctrl+Enter to run');

      // Active scripts list on the chart
      const activeBox = document.createElement('div');
      activeBox.className = 'nc-pine-active-box';

      const activeHead = document.createElement('div');
      activeHead.className = 'nc-pine-active-head';
      activeHead.textContent = L('Grafikteki Scriptler', 'Active Scripts');

      const activeList = document.createElement('div');
      activeList.className = 'nc-pine-active-list';

      activeBox.append(activeHead, activeList);

      // Segmented tabs: Editör | Kayıtlı | Backtest
      const tabBarWrap = document.createElement('div');
      tabBarWrap.className = 'nc-ai-tabs-wrap';

      const tabBar = document.createElement('div');
      tabBar.className = 'nc-ai-tabs';
      tabBar.setAttribute('role', 'tablist');

      const editorTabBtn = document.createElement('button');
      editorTabBtn.type = 'button';
      editorTabBtn.className = 'nc-ai-tab is-active';
      editorTabBtn.textContent = L('Editör', 'Editor');

      const savedTabBtn = document.createElement('button');
      savedTabBtn.type = 'button';
      savedTabBtn.className = 'nc-ai-tab';
      savedTabBtn.textContent = L('Kayıtlı', 'Saved');

      const reportTabBtn = document.createElement('button');
      reportTabBtn.type = 'button';
      reportTabBtn.className = 'nc-ai-tab';
      reportTabBtn.textContent = L('Backtest', 'Tester');

      tabBar.append(editorTabBtn, savedTabBtn, reportTabBtn);
      tabBarWrap.appendChild(tabBar);

      // Saved Scripts Library view
      const savedView = document.createElement('div');
      savedView.className = 'nc-bt-view';
      savedView.hidden = true;

      const savedList = document.createElement('div');
      savedList.className = 'nc-pine-active-list';
      savedView.appendChild(savedList);

      // Backtest Report view
      const reportView = document.createElement('div');
      reportView.className = 'nc-bt-view';
      reportView.hidden = true;

      const reportHeader = document.createElement('div');
      reportHeader.className = 'nc-bt-head';

      const reportSelect = document.createElement('select');
      reportSelect.className = 'nc-pine-select nc-bt-select';
      reportSelect.setAttribute('aria-label', L('Strateji seç', 'Select strategy'));

      const reportRefreshBtn = document.createElement('button');
      reportRefreshBtn.type = 'button';
      reportRefreshBtn.className = 'nc-pine-remove-btn';
      reportRefreshBtn.textContent = L('Yenile', 'Refresh');

      reportHeader.append(reportSelect, reportRefreshBtn);

      // Tick-Driven Backtest Engine Controls
      const tickControls = document.createElement('div');
      tickControls.className = 'nc-bt-tick-bar';

      const tickToggleLabel = document.createElement('label');
      tickToggleLabel.className = 'nc-bt-tick-toggle';
      const tickToggleInput = document.createElement('input');
      tickToggleInput.type = 'checkbox';
      tickToggleInput.checked = true;
      tickToggleInput.setAttribute('data-testid', 'bt-tick-mode-toggle');
      const tickToggleText = document.createElement('span');
      tickToggleText.textContent = L('Tick Simülasyonu (MT5)', 'Tick Simulation (MT5)');
      tickToggleLabel.append(tickToggleInput, tickToggleText);

      const slipWrap = document.createElement('label');
      slipWrap.className = 'nc-bt-tick-field';
      slipWrap.textContent = L('Slip(pt):', 'Slip(pt):');
      const slipInput = document.createElement('input');
      slipInput.type = 'number';
      slipInput.className = 'nc-bt-tick-num';
      slipInput.min = '0';
      slipInput.max = '500';
      slipInput.step = '1';
      slipInput.value = '2';
      slipWrap.appendChild(slipInput);

      const slWrap = document.createElement('label');
      slWrap.className = 'nc-bt-tick-field';
      slWrap.textContent = 'SL%:';
      const slInput = document.createElement('input');
      slInput.type = 'number';
      slInput.className = 'nc-bt-tick-num';
      slInput.min = '0';
      slInput.max = '50';
      slInput.step = '0.1';
      slInput.placeholder = '-';
      slWrap.appendChild(slInput);

      const tpWrap = document.createElement('label');
      tpWrap.className = 'nc-bt-tick-field';
      tpWrap.textContent = 'TP%:';
      const tpInput = document.createElement('input');
      tpInput.type = 'number';
      tpInput.className = 'nc-bt-tick-num';
      tpInput.min = '0';
      tpInput.max = '100';
      tpInput.step = '0.1';
      tpInput.placeholder = '-';
      tpWrap.appendChild(tpInput);

      tickControls.append(tickToggleLabel, slipWrap, slWrap, tpWrap);

      const reportBody = document.createElement('div');
      reportBody.className = 'nc-bt-body';
      reportView.append(reportHeader, tickControls, reportBody);

      let activeTab: 'editor' | 'saved' | 'report' = 'editor';
      const setActiveTab = (tab: 'editor' | 'saved' | 'report') => {
        activeTab = tab;
        const isEd = tab === 'editor';
        const isSaved = tab === 'saved';
        const isRep = tab === 'report';
        editorTabBtn.classList.toggle('is-active', isEd);
        savedTabBtn.classList.toggle('is-active', isSaved);
        reportTabBtn.classList.toggle('is-active', isRep);
        editorWrap.hidden = !isEd;
        statusBar.hidden = !isEd;
        activeBox.hidden = !isEd;
        savedView.hidden = !isSaved;
        reportView.hidden = !isRep;
        if (isSaved) {
          renderSavedScripts();
        } else if (isRep) {
          void renderBacktestReport();
        }
      };

      editorTabBtn.addEventListener('click', () => setActiveTab('editor'));
      savedTabBtn.addEventListener('click', () => setActiveTab('saved'));
      reportTabBtn.addEventListener('click', () => setActiveTab('report'));

      body.append(tabBarWrap, editorWrap, statusBar, activeBox, savedView, reportView);

      const syncGutter = () => {
        const lines = textarea.value.split('\n').length;
        let nums = '';
        for (let i = 1; i <= lines; i += 1) {
          nums += i === lines ? `${i}` : `${i}\n`;
        }
        gutter.textContent = nums;
      };

      const saveDraft = () => {
        try {
          window.localStorage.setItem(EDITOR_STORAGE_KEY, textarea.value);
        } catch {
          // Ignore storage errors
        }
      };

      syncGutter();

      textarea.addEventListener('scroll', () => {
        gutter.scrollTop = textarea.scrollTop;
      });

      textarea.addEventListener('input', () => {
        syncGutter();
        saveDraft();
      });

      textarea.addEventListener('keydown', (ev) => {
        if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
          ev.preventDefault();
          void executeCode();
          return;
        }
        if (ev.key === 'Tab') {
          ev.preventDefault();
          const start = textarea.selectionStart;
          const end = textarea.selectionEnd;
          textarea.value = `${textarea.value.slice(0, start)}    ${textarea.value.slice(end)}`;
          textarea.selectionStart = start + 4;
          textarea.selectionEnd = start + 4;
          syncGutter();
          saveDraft();
        }
      });

      templateSelect.addEventListener('change', () => {
        const val = templateSelect.value;
        if (!val) return;
        if (val === '__blank__') {
          textarea.value = getBlankIndicator();
        } else {
          const found = STARTER_SCRIPTS.find((s) => s.id === val);
          if (found) {
            textarea.value = found.code;
          }
        }
        activeScriptId = undefined;
        syncGutter();
        saveDraft();
        templateSelect.value = '';
        textarea.focus();
      });

      const jumpToTradeTime = (timeMs: number) => {
        const chart =
          currentChart ??
          (() => {
            try {
              return ctx.chart;
            } catch {
              return null;
            }
          })();
        if (!chart || !Number.isFinite(timeMs) || timeMs <= 0) return;
        const vr = chart.getVisibleRange();
        const span =
          vr && Number.isFinite(vr.from) && Number.isFinite(vr.to) && vr.to > vr.from
            ? vr.to - vr.from
            : 3_600_000 * 100;
        chart.setVisibleRange({ from: timeMs - span * 0.5, to: timeMs + span * 0.5 });
      };

      const renderTradeRow = (idx: number, t: StrategyTrade): HTMLElement => {
        const tr = document.createElement('tr');
        tr.className = 'nc-bt-tr';
        tr.title = L('Grafikte bu işleme gitmek için tıklayın', 'Click to jump to this trade on the chart');
        tr.addEventListener('click', () => jumpToTradeTime(t.entry.time));

        const tdIdx = document.createElement('td');
        tdIdx.textContent = String(idx + 1);

        const tdSide = document.createElement('td');
        tdSide.className = t.side === 'long' ? 'is-pos' : 'is-neg';
        tdSide.textContent = t.side === 'long' ? 'LONG' : 'SHORT';

        const tdEntry = document.createElement('td');
        tdEntry.innerHTML = `<div>${t.entry.price.toFixed(5).replace(/\.?0+$/, '')}</div><div class="nc-bt-sub">${formatUtcShort(t.entry.time)}</div>`;

        const tdExit = document.createElement('td');
        tdExit.innerHTML = t.exit
          ? `<div>${t.exit.price.toFixed(5).replace(/\.?0+$/, '')}</div><div class="nc-bt-sub">${formatUtcShort(t.exit.time)}</div>`
          : `<span class="nc-bt-sub">${L('Açık', 'Open')}</span>`;

        const tdPnl = document.createElement('td');
        if (typeof t.pnl === 'number' && Number.isFinite(t.pnl)) {
          tdPnl.className = t.pnl >= 0 ? 'is-pos' : 'is-neg';
          tdPnl.textContent = `${t.pnl >= 0 ? '+' : ''}${t.pnl.toFixed(2)}`;
        } else {
          tdPnl.textContent = '--';
        }

        tr.append(tdIdx, tdSide, tdEntry, tdExit, tdPnl);
        return tr;
      };

      const renderBacktestDetail = (detail: StrategyReportDetail) => {
        reportBody.replaceChildren();
        const s = detail.strategy;
        if (!s) {
          const empty = document.createElement('div');
          empty.className = 'nc-pine-active-empty';
          empty.textContent = L(
            'Bu script bir indikatördür; strateji metrikleri üretmez.',
            'This script is an indicator; it does not produce strategy metrics.',
          );
          reportBody.appendChild(empty);
          return;
        }

        const m = computeStrategyMetrics(s);
        const kpiGrid = document.createElement('div');
        kpiGrid.className = 'nc-bt-kpi-grid';

        const kpis: Array<{ label: string; value: string; sub?: string; tone?: 'pos' | 'neg' }> = [
          {
            label: L('Net Kar', 'Net Profit'),
            value: `${s.netPnl >= 0 ? '+' : ''}${s.netPnl.toFixed(2)}`,
            sub: `${m.netPct >= 0 ? '+' : ''}${m.netPct.toFixed(2)}%`,
            tone: s.netPnl >= 0 ? 'pos' : 'neg',
          },
          {
            label: L('Kazanç Oranı', 'Win Rate'),
            value: `${m.winRate.toFixed(1)}%`,
            sub: `${s.wins}W / ${s.losses}L`,
          },
          {
            label: 'Profit Factor',
            value: m.pf,
            sub: `${L('Brüt', 'Gross')}: +${s.grossProfit.toFixed(0)} / -${s.grossLoss.toFixed(0)}`,
          },
          {
            label: 'Max Drawdown',
            value: `-${s.maxDrawdown.toFixed(2)}`,
            sub: `${m.ddPct.toFixed(2)}%`,
            tone: 'neg',
          },
          {
            label: L('Toplam İşlem', 'Total Trades'),
            value: String(detail.tradeCount),
            sub: `${detail.barCount} bar`,
          },
          {
            label: typeof s.sharpe === 'number' ? 'Sharpe' : L('Bakiye (Equity)', 'Equity'),
            value: typeof s.sharpe === 'number' ? s.sharpe.toFixed(2) : s.equity.toFixed(2),
            sub: `${L('Başlangıç', 'Initial')}: ${s.initialCapital.toFixed(0)}`,
          },
        ];

        for (const k of kpis) {
          const card = document.createElement('div');
          card.className = 'nc-bt-kpi';
          const lbl = document.createElement('div');
          lbl.className = 'nc-bt-kpi-lbl';
          lbl.textContent = k.label;
          const val = document.createElement('div');
          val.className = `nc-bt-kpi-val${k.tone ? ` is-${k.tone}` : ''}`;
          val.textContent = k.value;
          card.append(lbl, val);
          if (k.sub) {
            const sub = document.createElement('div');
            sub.className = 'nc-bt-kpi-sub';
            sub.textContent = k.sub;
            card.appendChild(sub);
          }
          kpiGrid.appendChild(card);
        }

        reportBody.appendChild(kpiGrid);

        const tradesHead = document.createElement('div');
        tradesHead.className = 'nc-bt-trades-head';
        tradesHead.textContent = `${L('Son İşlemler', 'Recent Trades')} (${detail.recentTrades.length})`;
        reportBody.appendChild(tradesHead);

        if (detail.recentTrades.length === 0) {
          const noTrades = document.createElement('div');
          noTrades.className = 'nc-pine-active-empty';
          noTrades.textContent = L('Henüz kapanmış veya açılmış işlem yok.', 'No trades executed yet.');
          reportBody.appendChild(noTrades);
          return;
        }

        const tableWrap = document.createElement('div');
        tableWrap.className = 'nc-bt-table-wrap';
        const table = document.createElement('table');
        table.className = 'nc-bt-table';
        table.innerHTML =
          `<thead><tr><th>#</th><th>${L('Yön', 'Side')}</th><th>${L('Giriş', 'Entry')}</th><th>${L('Çıkış', 'Exit')}</th><th>${L('K/Z', 'P&L')}</th></tr></thead>`;
        const tbody = document.createElement('tbody');
        detail.recentTrades.forEach((t, idx) => {
          tbody.appendChild(renderTradeRow(idx, t));
        });
        table.appendChild(tbody);
        tableWrap.appendChild(table);
        reportBody.appendChild(tableWrap);
      };

      let tickAbortController: AbortController | null = null;

      const renderTickTradeRow = (t: TickSimulatedTrade): HTMLElement => {
        const tr = document.createElement('tr');
        tr.className = 'nc-bt-tr';
        tr.title = L(
          `Grafiğe git · MAE: ${t.mae.toFixed(2)} · MFE: +${t.mfe.toFixed(2)} · ${t.ticksEvaluated} tick`,
          `Jump to chart · MAE: ${t.mae.toFixed(2)} · MFE: +${t.mfe.toFixed(2)} · ${t.ticksEvaluated} ticks`,
        );
        tr.addEventListener('click', () => jumpToTradeTime(t.entryTime));

        const tdIdx = document.createElement('td');
        tdIdx.textContent = String(t.index + 1);

        const tdSide = document.createElement('td');
        tdSide.className = t.side === 'long' ? 'is-pos' : 'is-neg';
        const reasonTag =
          t.exitReason === 'sl'
            ? ' SL'
            : t.exitReason === 'tp'
              ? ' TP'
              : '';
        tdSide.textContent = `${t.side === 'long' ? 'LONG' : 'SHORT'}${reasonTag}`;

        const tdEntry = document.createElement('td');
        tdEntry.innerHTML = `<div>${t.entryPrice.toFixed(5).replace(/\.?0+$/, '')}</div><div class="nc-bt-sub">${formatUtcShort(t.entryTime)}</div>`;

        const tdExit = document.createElement('td');
        tdExit.innerHTML =
          t.exitPrice !== null && t.exitTime !== null
            ? `<div>${t.exitPrice.toFixed(5).replace(/\.?0+$/, '')}</div><div class="nc-bt-sub">${formatUtcShort(t.exitTime)}</div>`
            : `<span class="nc-bt-sub">${L('Açık', 'Open')}</span>`;

        const tdPnl = document.createElement('td');
        tdPnl.className = t.pnl >= 0 ? 'is-pos' : 'is-neg';
        tdPnl.textContent = `${t.pnl >= 0 ? '+' : ''}${t.pnl.toFixed(2)}`;

        tr.append(tdIdx, tdSide, tdEntry, tdExit, tdPnl);
        return tr;
      };

      const renderTickBacktestView = (
        detail: StrategyReportDetail,
        tickSummary: TickBacktestSummary,
      ) => {
        reportBody.replaceChildren();

        const banner = document.createElement('div');
        banner.className = 'nc-bt-tick-banner';
        const pfText = Number.isFinite(tickSummary.profitFactor)
          ? tickSummary.profitFactor.toFixed(2)
          : tickSummary.grossProfit > 0
            ? '∞'
            : '0.00';
        const coverageLabel =
          tickSummary.realTickBars > 0
            ? L(
                `Gerçek MT5 Tick: %${tickSummary.realTickCoveragePct.toFixed(0)} (${tickSummary.totalTicksProcessed.toLocaleString()} tick)`,
                `Real MT5 Ticks: ${tickSummary.realTickCoveragePct.toFixed(0)}% (${tickSummary.totalTicksProcessed.toLocaleString()} ticks)`,
              )
            : L(
                `Sentetik Tick Yolu (${tickSummary.totalTicksProcessed.toLocaleString()} tick)`,
                `Synthetic Tick Path (${tickSummary.totalTicksProcessed.toLocaleString()} ticks)`,
              );
        banner.innerHTML = `<span class="nc-bt-tick-dot ${tickSummary.realTickBars > 0 ? 'is-real' : 'is-synth'}"></span><span>${coverageLabel}</span>`;
        reportBody.appendChild(banner);

        const kpiGrid = document.createElement('div');
        kpiGrid.className = 'nc-bt-kpi-grid';

        const totalFriction =
          tickSummary.totalSpreadCost +
          tickSummary.totalSlippageCost +
          tickSummary.totalCommission;
        const barNet = detail.strategy?.netPnl ?? 0;

        const kpis: Array<{ label: string; value: string; sub?: string; tone?: 'pos' | 'neg' }> = [
          {
            label: L('Tick Net Kar', 'Tick Net Profit'),
            value: `${tickSummary.netPnl >= 0 ? '+' : ''}${tickSummary.netPnl.toFixed(2)}`,
            sub: `${tickSummary.netPct >= 0 ? '+' : ''}${tickSummary.netPct.toFixed(2)}% (Bar: ${barNet >= 0 ? '+' : ''}${barNet.toFixed(0)})`,
            tone: tickSummary.netPnl >= 0 ? 'pos' : 'neg',
          },
          {
            label: L('Kazanç Oranı', 'Win Rate'),
            value: `${tickSummary.winRate.toFixed(1)}%`,
            sub: `${tickSummary.wins}W / ${tickSummary.losses}L`,
          },
          {
            label: 'Profit Factor',
            value: pfText,
            sub: `${L('Brüt', 'Gross')}: +${tickSummary.grossProfit.toFixed(0)} / -${tickSummary.grossLoss.toFixed(0)}`,
          },
          {
            label: L('Tick Max DD', 'Tick Max DD'),
            value: `-${tickSummary.maxDrawdown.toFixed(2)}`,
            sub: `${tickSummary.maxDrawdownPct.toFixed(2)}% (${L('mum içi', 'intrabar')})`,
            tone: 'neg',
          },
          {
            label: L('Spread + Slip', 'Spread + Slip'),
            value: `-${totalFriction.toFixed(2)}`,
            sub: `${tickSummary.trades.length} ${L('işlem', 'trades')}`,
          },
          {
            label: L('Bakiye (Equity)', 'Equity'),
            value: tickSummary.equity.toFixed(2),
            sub: `${L('Başlangıç', 'Initial')}: ${tickSummary.initialCapital.toFixed(0)}`,
          },
        ];

        for (const k of kpis) {
          const card = document.createElement('div');
          card.className = 'nc-bt-kpi';
          const lbl = document.createElement('div');
          lbl.className = 'nc-bt-kpi-lbl';
          lbl.textContent = k.label;
          const val = document.createElement('div');
          val.className = `nc-bt-kpi-val${k.tone ? ` is-${k.tone}` : ''}`;
          val.textContent = k.value;
          card.append(lbl, val);
          if (k.sub) {
            const sub = document.createElement('div');
            sub.className = 'nc-bt-kpi-sub';
            sub.textContent = k.sub;
            card.appendChild(sub);
          }
          kpiGrid.appendChild(card);
        }

        reportBody.appendChild(kpiGrid);

        const recentTickTrades = tickSummary.trades.slice(-30);
        const tradesHead = document.createElement('div');
        tradesHead.className = 'nc-bt-trades-head';
        tradesHead.textContent = `${L('Tick İşlemleri', 'Tick-Simulated Trades')} (${recentTickTrades.length}/${tickSummary.trades.length})`;
        reportBody.appendChild(tradesHead);

        if (recentTickTrades.length === 0) {
          const noTrades = document.createElement('div');
          noTrades.className = 'nc-pine-active-empty';
          noTrades.textContent = L('Henüz kapanmış veya açılmış işlem yok.', 'No trades executed yet.');
          reportBody.appendChild(noTrades);
          return;
        }

        const tableWrap = document.createElement('div');
        tableWrap.className = 'nc-bt-table-wrap';
        const table = document.createElement('table');
        table.className = 'nc-bt-table';
        table.innerHTML =
          `<thead><tr><th>#</th><th>${L('Yön', 'Side')}</th><th>${L('Giriş', 'Entry')}</th><th>${L('Çıkış', 'Exit')}</th><th>${L('K/Z', 'P&L')}</th></tr></thead>`;
        const tbody = document.createElement('tbody');
        recentTickTrades.forEach((t) => {
          tbody.appendChild(renderTickTradeRow(t));
        });
        table.appendChild(tbody);
        tableWrap.appendChild(table);
        reportBody.appendChild(tableWrap);
      };

      const renderDetailWithMode = async (detail: StrategyReportDetail) => {
        if (tickAbortController) {
          tickAbortController.abort();
          tickAbortController = null;
        }
        const provider = currentPineDeps?.provider;
        const chart =
          currentChart ??
          (() => {
            try {
              return ctx.chart;
            } catch {
              return null;
            }
          })();

        if (!tickToggleInput.checked || !provider || !chart || !detail.strategy) {
          renderBacktestDetail(detail);
          return;
        }

        const sym = stripPrefix(chart.market.symbol ?? '');
        const tf = chart.market.timeframe ?? '';
        if (!sym || !tf) {
          renderBacktestDetail(detail);
          return;
        }

        const ctrl = new AbortController();
        tickAbortController = ctrl;
        reportBody.replaceChildren();
        const loading = document.createElement('div');
        loading.className = 'nc-pine-active-empty';
        loading.textContent = L(
          'Tick verisi ile gerçekçi backtest hesaplanıyor...',
          'Running tick-level intrabar backtest...',
        );
        reportBody.appendChild(loading);

        try {
          const slipPts = Math.max(0, Number(slipInput.value) || 0);
          const slPct = Number(slInput.value) > 0 ? Number(slInput.value) : undefined;
          const tpPct = Number(tpInput.value) > 0 ? Number(tpInput.value) : undefined;
          const tickSummary = await runTickBacktest({
            provider,
            symbol: sym,
            timeframe: tf,
            trades: detail.allTrades,
            initialCapital: detail.strategy.initialCapital,
            config: {
              useRealTicks: true,
              slippagePoints: slipPts,
              commissionPerTrade: 0,
              stopLossPct: slPct,
              takeProfitPct: tpPct,
            },
            signal: ctrl.signal,
          });
          if (ctrl.signal.aborted) return;
          renderTickBacktestView(detail, tickSummary);
        } catch {
          if (ctrl.signal.aborted) return;
          renderBacktestDetail(detail);
        }
      };

      const renderBacktestReport = async () => {
        const pm = currentPineDeps?.pineManager;
        if (!pm) return;
        const strategies = pm.listActive().filter((r) => r.kind === 'strategy' && r.id);
        const prevChoice = reportSelect.value;
        reportSelect.replaceChildren();
        if (strategies.length === 0) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = L('Aktif strateji yok', 'No active strategy');
          reportSelect.appendChild(opt);
          reportBody.replaceChildren();
          const empty = document.createElement('div');
          empty.className = 'nc-pine-active-empty';
          empty.textContent = L(
            'Backtest raporu görmek için Editör sekmesinden bir strategy(...) çalıştırın (ör. EMA 20/50 Crossover).',
            'Run a strategy(...) from the Editor tab (e.g. EMA 20/50 Crossover) to view its backtest report.',
          );
          reportBody.appendChild(empty);
          return;
        }

        for (const st of strategies) {
          const opt = document.createElement('option');
          opt.value = st.id ?? '';
          opt.textContent = st.title;
          reportSelect.appendChild(opt);
        }
        const targetId = strategies.some((s) => s.id === prevChoice)
          ? prevChoice
          : (strategies[strategies.length - 1].id ?? '');
        reportSelect.value = targetId;

        const detail = await pm.getStrategyReport(targetId);
        if (detail) {
          await renderDetailWithMode(detail);
        }
      };

      reportSelect.addEventListener('change', () => {
        const id = reportSelect.value;
        const pm = currentPineDeps?.pineManager;
        if (id && pm) {
          void pm.getStrategyReport(id).then((d) => {
            if (d) void renderDetailWithMode(d);
          });
        }
      });

      const reRunCurrentReport = () => {
        void renderBacktestReport();
      };
      tickToggleInput.addEventListener('change', reRunCurrentReport);
      slipInput.addEventListener('change', reRunCurrentReport);
      slInput.addEventListener('change', reRunCurrentReport);
      tpInput.addEventListener('change', reRunCurrentReport);

      reportRefreshBtn.addEventListener('click', () => {
        void renderBacktestReport();
      });

      const renderActiveScripts = () => {
        const pm = currentPineDeps?.pineManager;
        if (!pm) return;
        const list = pm.listActive();
        activeList.replaceChildren();
        if (list.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'nc-pine-active-empty';
          empty.textContent = L('Henüz eklenmiş Pine script yok.', 'No Pine scripts added yet.');
          activeList.appendChild(empty);
          return;
        }
        for (const item of list) {
          const row = document.createElement('div');
          row.className = 'nc-pine-active-row';

          const info = document.createElement('div');
          info.className = 'nc-pine-active-info';
          const titleEl = document.createElement('span');
          titleEl.className = 'nc-pine-active-title';
          titleEl.textContent = item.title;
          const metaEl = document.createElement('span');
          metaEl.className = 'nc-pine-active-meta';
          if (item.kind === 'strategy' && item.strategy) {
            const net = item.strategy.netPnl;
            metaEl.textContent = L(
              `Strateji · ${item.tradeCount ?? 0} işlem · Net: ${net >= 0 ? '+' : ''}${net.toFixed(2)}`,
              `Strategy · ${item.tradeCount ?? 0} trades · Net: ${net >= 0 ? '+' : ''}${net.toFixed(2)}`,
            );
          } else {
            metaEl.textContent = L(
              `İndikatör · ${item.barCount ?? 0} bar`,
              `Indicator · ${item.barCount ?? 0} bars`,
            );
          }
          info.append(titleEl, metaEl);

          const actions = document.createElement('div');
          actions.className = 'nc-pine-row-actions';

          if (item.kind === 'strategy' && item.id) {
            const repBtn = document.createElement('button');
            repBtn.type = 'button';
            repBtn.className = 'nc-pine-remove-btn';
            repBtn.textContent = L('Rapor', 'Report');
            repBtn.addEventListener('click', () => {
              reportSelect.value = item.id ?? '';
              setActiveTab('report');
            });
            actions.appendChild(repBtn);
          }

          const remBtn = document.createElement('button');
          remBtn.type = 'button';
          remBtn.className = 'nc-pine-remove-btn';
          remBtn.textContent = L('Kaldır', 'Remove');
          remBtn.addEventListener('click', () => {
            if (item.id) {
              pm.removeScript(item.id);
              if (activeScriptId === item.id) {
                activeScriptId = undefined;
              }
            }
          });
          actions.appendChild(remBtn);

          row.append(info, actions);
          activeList.appendChild(row);
        }
        if (activeTab === 'report') {
          void renderBacktestReport();
        }
      };

      const renderReportStatus = (report: PineExecutionReport) => {
        statusBar.classList.remove('is-ok', 'is-err');
        if (report.ok) {
          statusBar.classList.add('is-ok');
          const extra =
            report.kind === 'strategy'
              ? ` · ${report.tradeCount ?? 0} ${L('işlem', 'trades')}`
              : ` · ${report.barCount ?? 0} ${L('bar', 'bars')}`;
          statusBar.textContent = `✓ "${report.title}" ${L('grafiğe eklendi', 'added to chart')}${extra}`;
        } else {
          statusBar.classList.add('is-err');
          statusBar.textContent = `✕ ${L('Hata', 'Error')}: ${report.error ?? L('Derleme başarısız', 'Compilation failed')}`;
        }
      };

      const executeCode = async () => {
        const pm = currentPineDeps?.pineManager;
        const chart =
          currentChart ??
          (() => {
            try {
              return ctx.chart;
            } catch {
              return null;
            }
          })();
        if (!pm || !chart) {
          ctx.toast(L('Aktif grafik henüz hazır değil.', 'Active chart is not ready yet.'), 'error');
          return;
        }
        const code = textarea.value.trim();
        if (!code) {
          ctx.toast(L('Lütfen Pine Script kodu girin.', 'Please enter Pine Script code.'), 'error');
          return;
        }

        runBtn.disabled = true;
        runBtn.textContent = L('Ekleniyor...', 'Running...');
        try {
          const title = extractPineTitle(code);
          const report = await pm.runScript(chart, code, {
            title,
            replaceId: activeScriptId,
          });
          if (report.ok && report.id) {
            activeScriptId = report.id;
            ctx.toast(`"${report.title}" ${L('grafiğe eklendi', 'added to chart')}`, 'info');
          } else {
            ctx.toast(report.error ?? L('Pine Script hatası', 'Pine Script error'), 'error');
          }
          renderReportStatus(report);
          renderActiveScripts();
        } finally {
          runBtn.disabled = false;
          runBtn.textContent = L('Grafiğe Ekle', 'Add to Chart');
        }
      };

      runBtn.addEventListener('click', () => {
        void executeCode();
      });

      const renderSavedScripts = () => {
        const pm = currentPineDeps?.pineManager;
        if (!pm) return;
        const saved = pm.listSaved();
        savedTabBtn.textContent = `${L('Kayıtlı', 'Saved')} (${saved.length})`;
        savedList.replaceChildren();
        if (saved.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'nc-pine-active-empty';
          empty.textContent = L(
            'Henüz kayıtlı indikatör/strateji yok. Çalıştırdığınız veya Kaydet dediğiniz her script burada saklanır.',
            'No saved scripts yet. Every script you save or run is automatically stored here.',
          );
          savedList.appendChild(empty);
          return;
        }
        for (const item of saved) {
          const row = document.createElement('div');
          row.className = 'nc-pine-active-row';

          const info = document.createElement('div');
          info.className = 'nc-pine-active-info';
          const titleEl = document.createElement('span');
          titleEl.className = 'nc-pine-active-title';
          titleEl.textContent = item.title;
          const metaEl = document.createElement('span');
          metaEl.className = 'nc-pine-active-meta';
          metaEl.textContent = item.description || 'Pine Script v5';
          info.append(titleEl, metaEl);

          const actions = document.createElement('div');
          actions.className = 'nc-pine-row-actions';

          const loadBtn = document.createElement('button');
          loadBtn.type = 'button';
          loadBtn.className = 'nc-pine-remove-btn';
          loadBtn.textContent = L('Aç', 'Load');
          loadBtn.addEventListener('click', () => {
            textarea.value = item.code;
            syncGutter();
            saveDraft();
            setActiveTab('editor');
          });

          const addBtn = document.createElement('button');
          addBtn.type = 'button';
          addBtn.className = 'nc-pine-remove-btn';
          addBtn.textContent = L('Ekle', 'Add');
          addBtn.addEventListener('click', () => {
            textarea.value = item.code;
            syncGutter();
            saveDraft();
            void executeCode();
          });

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'nc-pine-remove-btn';
          delBtn.textContent = L('Sil', 'Del');
          delBtn.addEventListener('click', () => {
            void pm.deleteSavedScript(item.id);
          });

          actions.append(loadBtn, addBtn, delBtn);
          row.append(info, actions);
          savedList.appendChild(row);
        }
      };

      saveBtn.addEventListener('click', () => {
        const pm = currentPineDeps?.pineManager;
        const code = textarea.value.trim();
        if (!pm || !code) return;
        const title = extractPineTitle(code) || L('Özel Script', 'Custom Script');
        void pm.saveScript({ title, code }).then((saved) => {
          if (saved) {
            ctx.toast(`"${saved.title}" ${L('kaydedildi', 'saved')}`, 'info');
            renderSavedScripts();
          }
        });
      });

      const unsub = deps.pineManager.subscribe(() => {
        renderActiveScripts();
        renderSavedScripts();
      });
      renderActiveScripts();
      void deps.pineManager.loadSavedFromBackend().then(() => {
        renderSavedScripts();
      });

      return {
        onChart(nextChart) {
          currentChart = nextChart;
        },
        onOpen() {
          renderActiveScripts();
          textarea.focus();
        },
        destroy() {
          unsub();
        },
      };
    },
  });
}
