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
import { L } from '../i18n';

export interface PineEditorPanelDeps {
  pineManager: PineManager;
}

const EDITOR_STORAGE_KEY = 'negischart_pine_editor_code';

const BLANK_INDICATOR = `//@version=5
indicator("Özel İndikatörüm", overlay=true)
len = input.int(20, "Periyot", minval=1)
ma = ta.ema(close, len)
plot(ma, "EMA", color=color.aqua, linewidth=2)`;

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
      templateSelect.setAttribute('aria-label', 'Pine şablonu seç');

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

      const runBtn = document.createElement('button');
      runBtn.type = 'button';
      runBtn.className = 'nc-pine-run-btn';
      runBtn.setAttribute('data-testid', 'pine-editor-run-btn');
      runBtn.title = L('Kodu derle ve grafiğe ekle (Ctrl+Enter)', 'Compile and add to chart (Ctrl+Enter)');
      runBtn.textContent = L('Grafiğe Ekle', 'Add to Chart');

      hdrControls.append(templateSelect, runBtn);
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

      let initialCode = BLANK_INDICATOR;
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

      // Segmented tabs: Editör | Backtest Raporu
      const tabBarWrap = document.createElement('div');
      tabBarWrap.className = 'nc-ai-tabs-wrap';

      const tabBar = document.createElement('div');
      tabBar.className = 'nc-ai-tabs';
      tabBar.setAttribute('role', 'tablist');

      const editorTabBtn = document.createElement('button');
      editorTabBtn.type = 'button';
      editorTabBtn.className = 'nc-ai-tab is-active';
      editorTabBtn.textContent = L('Editör', 'Editor');

      const reportTabBtn = document.createElement('button');
      reportTabBtn.type = 'button';
      reportTabBtn.className = 'nc-ai-tab';
      reportTabBtn.textContent = L('Backtest Raporu', 'Strategy Tester');

      tabBar.append(editorTabBtn, reportTabBtn);
      tabBarWrap.appendChild(tabBar);

      // Backtest Report view
      const reportView = document.createElement('div');
      reportView.className = 'nc-bt-view';
      reportView.hidden = true;

      const reportHeader = document.createElement('div');
      reportHeader.className = 'nc-bt-head';

      const reportSelect = document.createElement('select');
      reportSelect.className = 'nc-pine-select nc-bt-select';
      reportSelect.setAttribute('aria-label', 'Strateji seç');

      const reportRefreshBtn = document.createElement('button');
      reportRefreshBtn.type = 'button';
      reportRefreshBtn.className = 'nc-pine-remove-btn';
      reportRefreshBtn.textContent = L('Yenile', 'Refresh');

      reportHeader.append(reportSelect, reportRefreshBtn);

      const reportBody = document.createElement('div');
      reportBody.className = 'nc-bt-body';
      reportView.append(reportHeader, reportBody);

      let activeTab: 'editor' | 'report' = 'editor';
      const setActiveTab = (tab: 'editor' | 'report') => {
        activeTab = tab;
        const isEd = tab === 'editor';
        editorTabBtn.classList.toggle('is-active', isEd);
        reportTabBtn.classList.toggle('is-active', !isEd);
        editorWrap.hidden = !isEd;
        statusBar.hidden = !isEd;
        activeBox.hidden = !isEd;
        reportView.hidden = isEd;
        if (!isEd) {
          void renderBacktestReport();
        }
      };

      editorTabBtn.addEventListener('click', () => setActiveTab('editor'));
      reportTabBtn.addEventListener('click', () => setActiveTab('report'));

      body.append(tabBarWrap, editorWrap, statusBar, activeBox, reportView);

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
          textarea.value = BLANK_INDICATOR;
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
        tr.title = 'Grafikte bu işleme gitmek için tıklayın';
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
          : '<span class="nc-bt-sub">Açık</span>';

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
          empty.textContent = 'Bu script bir indikatördür; strateji metrikleri üretmez.';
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

      const renderBacktestReport = async () => {
        const pm = currentPineDeps?.pineManager;
        if (!pm) return;
        const strategies = pm.listActive().filter((r) => r.kind === 'strategy' && r.id);
        const prevChoice = reportSelect.value;
        reportSelect.replaceChildren();
        if (strategies.length === 0) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = 'Aktif strateji yok';
          reportSelect.appendChild(opt);
          reportBody.replaceChildren();
          const empty = document.createElement('div');
          empty.className = 'nc-pine-active-empty';
          empty.textContent =
            'Backtest raporu görmek için Editör sekmesinden bir strategy(...) çalıştırın (ör. EMA 20/50 Crossover).';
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
          renderBacktestDetail(detail);
        }
      };

      reportSelect.addEventListener('change', () => {
        const id = reportSelect.value;
        const pm = currentPineDeps?.pineManager;
        if (id && pm) {
          void pm.getStrategyReport(id).then((d) => {
            if (d) renderBacktestDetail(d);
          });
        }
      });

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
          empty.textContent = 'Henüz eklenmiş Pine script yok.';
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
            metaEl.textContent = `Strateji · ${item.tradeCount ?? 0} işlem · Net: ${net >= 0 ? '+' : ''}${net.toFixed(2)}`;
          } else {
            metaEl.textContent = `İndikatör · ${item.barCount ?? 0} bar`;
          }
          info.append(titleEl, metaEl);

          const actions = document.createElement('div');
          actions.className = 'nc-pine-row-actions';

          if (item.kind === 'strategy' && item.id) {
            const repBtn = document.createElement('button');
            repBtn.type = 'button';
            repBtn.className = 'nc-pine-remove-btn';
            repBtn.textContent = 'Rapor';
            repBtn.addEventListener('click', () => {
              reportSelect.value = item.id ?? '';
              setActiveTab('report');
            });
            actions.appendChild(repBtn);
          }

          const remBtn = document.createElement('button');
          remBtn.type = 'button';
          remBtn.className = 'nc-pine-remove-btn';
          remBtn.textContent = 'Kaldır';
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
              ? ` · ${report.tradeCount ?? 0} işlem`
              : ` · ${report.barCount ?? 0} bar`;
          statusBar.textContent = `✓ "${report.title}" grafiğe eklendi${extra}`;
        } else {
          statusBar.classList.add('is-err');
          statusBar.textContent = `✕ Hata: ${report.error ?? 'Derleme başarısız'}`;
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
          ctx.toast('Aktif grafik henüz hazır değil.', 'error');
          return;
        }
        const code = textarea.value.trim();
        if (!code) {
          ctx.toast('Lütfen Pine Script kodu girin.', 'error');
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

      const unsub = deps.pineManager.subscribe(renderActiveScripts);
      renderActiveScripts();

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
