import type { AddIndicatorOptions, ScriptRun, ScriptRunResult, StrategyState, StrategyTrade } from '@luxalgo/vela';
import { PineWorkerEngine } from '@luxalgo/vela-pinets';

export interface PineChartTarget {
  runScript(source: string, options?: AddIndicatorOptions): Promise<ScriptRunResult>;
}

export function createPineWorkerEngine(): PineWorkerEngine {
  return new PineWorkerEngine();
}

export interface PineExecutionReport {
  ok: boolean;
  id?: string;
  title: string;
  kind?: 'indicator' | 'strategy';
  error?: string;
  warnings: string[];
  strategy?: StrategyState;
  tradeCount?: number;
  barCount?: number;
  executedAt: number;
}

export interface StarterScript {
  id: string;
  title: string;
  description: string;
  code: string;
}

export const STARTER_SCRIPTS: readonly StarterScript[] = [
  {
    id: 'starter-ema-crossover',
    title: 'EMA 20/50 Crossover Strategy',
    description: 'EMA 20/50 kesisimi ile ornek Pine v5 stratejisi (overlay=true)',
    code: `//@version=5
strategy("EMA 20/50 Crossover", overlay=true, initial_capital=10000)
fast = ta.ema(close, 20)
slow = ta.ema(close, 50)
plot(fast, "EMA 20", color=color.aqua, linewidth=2)
plot(slow, "EMA 50", color=color.orange, linewidth=2)
if ta.crossover(fast, slow)
    strategy.entry("Long", strategy.long)
if ta.crossunder(fast, slow)
    strategy.close("Long")`,
  },
  {
    id: 'starter-rsi-14',
    title: 'RSI 14 Indicator',
    description: 'Klasik 14 periyotluk RSI osilatoru (ayri panel)',
    code: `//@version=5
indicator("RSI 14", overlay=false)
r = ta.rsi(close, 14)
plot(r, "RSI", color=color.purple, linewidth=2)
hline(70, "Overbought", color=color.red)
hline(30, "Oversold", color=color.green)`,
  },
];

export interface SavedPineScript {
  id: string;
  title: string;
  code: string;
  script_type?: string;
  description?: string;
  created_at?: number;
  updated_at?: number;
}

export interface StrategyReportDetail {
  id: string;
  title: string;
  kind: 'indicator' | 'strategy';
  strategy?: StrategyState;
  tradeCount: number;
  recentTrades: StrategyTrade[];
  allTrades: StrategyTrade[];
  warnings: string[];
  barCount: number;
}

interface ActiveScriptEntry {
  report: PineExecutionReport;
  run: ScriptRun;
  remove: () => void;
  unsub: () => void;
}

export class PineManager {
  private readonly activeScripts = new Map<string, ActiveScriptEntry>();
  private savedScripts: SavedPineScript[] = [];
  private readonly listeners = new Set<() => void>();
  private lastReport: PineExecutionReport | null = null;

  listSaved(): SavedPineScript[] {
    return this.savedScripts.map((s) => ({ ...s }));
  }

  async loadSavedFromBackend(): Promise<SavedPineScript[]> {
    try {
      const resp = await fetch('/api/scripts');
      if (!resp.ok) return this.listSaved();
      const data = (await resp.json()) as { scripts?: SavedPineScript[] };
      if (Array.isArray(data.scripts)) {
        this.savedScripts = data.scripts;
        this.notify();
      }
    } catch {
      // Ignore transient network errors
    }
    return this.listSaved();
  }

  async saveScript(params: {
    id?: string;
    title: string;
    code: string;
    description?: string;
  }): Promise<SavedPineScript | null> {
    const cleanTitle = params.title.trim() || 'Pine Script';
    const cleanCode = params.code.trim();
    if (!cleanCode) return null;

    // Reuse existing saved script ID if a script with the same title already exists
    const existingByTitle = !params.id
      ? this.savedScripts.find((s) => s.title.trim().toLowerCase() === cleanTitle.toLowerCase())
      : undefined;
    const targetId = params.id ?? existingByTitle?.id;

    try {
      const resp = await fetch('/api/scripts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: targetId,
          title: cleanTitle,
          code: cleanCode,
          script_type: 'pine',
          description: params.description ?? '',
        }),
      });
      if (!resp.ok) return null;
      const saved = (await resp.json()) as SavedPineScript;
      this.savedScripts = [
        saved,
        ...this.savedScripts.filter((s) => s.id !== saved.id),
      ];
      this.notify();
      return saved;
    } catch {
      return null;
    }
  }

  async deleteSavedScript(id: string): Promise<boolean> {
    try {
      const resp = await fetch(`/api/scripts/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!resp.ok) return false;
      this.savedScripts = this.savedScripts.filter((s) => s.id !== id);
      this.notify();
      return true;
    } catch {
      return false;
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  getLastReport(): PineExecutionReport | null {
    return this.lastReport;
  }

  listActive(): PineExecutionReport[] {
    return Array.from(this.activeScripts.values()).map((entry) => entry.report);
  }

  private async buildReportFromRun(run: ScriptRun): Promise<PineExecutionReport> {
    let tradeCount: number | undefined;
    if (run.kind === 'strategy') {
      try {
        const trades = await run.trades();
        tradeCount = trades.length;
      } catch {
        tradeCount = undefined;
      }
    }

    return {
      ok: true,
      id: run.id,
      title: run.title,
      kind: run.kind,
      warnings: run.warnings.map((w) => w.message),
      strategy: run.strategy,
      tradeCount,
      barCount: run.bar + 1,
      executedAt: Date.now(),
    };
  }

  async runScript(
    chart: PineChartTarget,
    source: string,
    options?: { title?: string; replaceId?: string },
  ): Promise<PineExecutionReport> {
    if (options?.replaceId) {
      this.removeScript(options.replaceId);
    }

    const fallbackTitle = options?.title?.trim() || 'Pine Script';

    try {
      const res = await chart.runScript(source, {
        language: 'pine',
        title: options?.title,
      });

      if (!res.ok || res.error || !res.run) {
        const errMsg = res.error?.message ?? String(res.error ?? 'Unknown Pine Script error');
        const failedReport: PineExecutionReport = {
          ok: false,
          title: fallbackTitle,
          error: errMsg,
          warnings: [],
          executedAt: Date.now(),
        };
        this.lastReport = failedReport;
        this.notify();
        return failedReport;
      }

      const initialReport = await this.buildReportFromRun(res.run);
      const scriptId = res.run.id;

      // Clean up any existing entry sharing the same runtime id
      const prev = this.activeScripts.get(scriptId);
      if (prev) {
        prev.unsub();
      }

      const unsub = res.onUpdate((updatedRun) => {
        void this.buildReportFromRun(updatedRun).then((nextReport) => {
          const current = this.activeScripts.get(scriptId);
          if (!current) {
            return;
          }
          current.run = updatedRun;
          current.report = nextReport;
          if (this.lastReport?.id === scriptId) {
            this.lastReport = nextReport;
          }
          this.notify();
        });
      });

      this.activeScripts.set(scriptId, {
        report: initialReport,
        run: res.run,
        remove: res.remove,
        unsub,
      });
      this.lastReport = initialReport;
      this.notify();
      // Auto-persist every successfully compiled indicator/strategy to SQLite
      void this.saveScript({
        title: initialReport.title || fallbackTitle,
        code: source,
        description: initialReport.kind === 'strategy' ? 'Pine Strategy' : 'Pine Indicator',
      });
      return initialReport;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const failedReport: PineExecutionReport = {
        ok: false,
        title: fallbackTitle,
        error: errMsg,
        warnings: [],
        executedAt: Date.now(),
      };
      this.lastReport = failedReport;
      this.notify();
      return failedReport;
    }
  }

  async getStrategyReport(scriptId: string): Promise<StrategyReportDetail | null> {
    const entry = this.activeScripts.get(scriptId);
    if (!entry) {
      return null;
    }
    const { run } = entry;
    let trades: readonly StrategyTrade[] = [];
    if (run.kind === 'strategy') {
      try {
        trades = await run.trades();
      } catch {
        trades = [];
      }
    }
    return {
      id: run.id,
      title: run.title,
      kind: run.kind,
      strategy: run.strategy,
      tradeCount: trades.length,
      recentTrades: trades.slice(-20),
      allTrades: [...trades],
      warnings: run.warnings.map((w) => w.message),
      barCount: run.bar + 1,
    };
  }

  removeScript(id: string): boolean {
    const entry = this.activeScripts.get(id);
    if (!entry) {
      return false;
    }
    entry.unsub();
    entry.remove();
    this.activeScripts.delete(id);
    this.notify();
    return true;
  }

  clearAll(): void {
    for (const entry of this.activeScripts.values()) {
      entry.unsub();
      entry.remove();
    }
    this.activeScripts.clear();
    this.notify();
  }
}
