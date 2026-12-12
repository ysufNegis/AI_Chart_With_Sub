import {
  registerIcon,
  registerSidePanel,
  registerWidgetAction,
  type Vela,
  type WidgetContext,
} from '@luxalgo/vela';
import { STARTER_SCRIPTS, type PineExecutionReport, type PineManager } from '../engine/PineManager';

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
    label: 'Pine Editör',
    run: (ctx) => {
      ctx.togglePanel('pine-editor');
    },
  });

  registerSidePanel({
    id: 'pine-editor',
    title: 'Pine Editör',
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
      customOpt.textContent = 'Şablonlar...';
      templateSelect.appendChild(customOpt);

      const blankOpt = document.createElement('option');
      blankOpt.value = '__blank__';
      blankOpt.textContent = '+ Boş İndikatör';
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
      runBtn.title = 'Kodu derle ve grafiğe ekle (Ctrl+Enter)';
      runBtn.textContent = 'Grafiğe Ekle';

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
      statusBar.textContent = 'Pine Script v5 · Çalıştırmak için Ctrl+Enter';

      // Active scripts list on the chart
      const activeBox = document.createElement('div');
      activeBox.className = 'nc-pine-active-box';

      const activeHead = document.createElement('div');
      activeHead.className = 'nc-pine-active-head';
      activeHead.textContent = 'Grafikteki Scriptler';

      const activeList = document.createElement('div');
      activeList.className = 'nc-pine-active-list';

      activeBox.append(activeHead, activeList);

      body.append(editorWrap, statusBar, activeBox);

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
          if (item.kind === 'strategy') {
            metaEl.textContent = `Strateji · ${item.tradeCount ?? 0} işlem · ${item.barCount ?? 0} bar`;
          } else {
            metaEl.textContent = `İndikatör · ${item.barCount ?? 0} bar`;
          }
          info.append(titleEl, metaEl);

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

          row.append(info, remBtn);
          activeList.appendChild(row);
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
        runBtn.textContent = 'Ekleniyor...';
        try {
          const title = extractPineTitle(code);
          const report = await pm.runScript(chart, code, {
            title,
            replaceId: activeScriptId,
          });
          if (report.ok && report.id) {
            activeScriptId = report.id;
            ctx.toast(`"${report.title}" grafiğe eklendi`, 'info');
          } else {
            ctx.toast(report.error ?? 'Pine Script hatası', 'error');
          }
          renderReportStatus(report);
          renderActiveScripts();
        } finally {
          runBtn.disabled = false;
          runBtn.textContent = 'Grafiğe Ekle';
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
