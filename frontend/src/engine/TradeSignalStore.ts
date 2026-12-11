import { stripPrefix, type Mt5Provider, type Mt5Tick } from '../providers/Mt5Provider';

export interface TradeSignalRecord {
  id: string;
  symbol: string;
  timeframe: string;
  direction: 'LONG' | 'SHORT' | 'NEUTRAL';
  entry_type: 'market' | 'limit' | 'stop';
  entry_price: number;
  stop_loss: number;
  take_profits: number[];
  confidence: number;
  rationale: string;
  invalidation: string;
  spread_points: number;
  spread_price: number;
  net_rr: number;
  spread_warning: boolean;
  status: string;
  valid_until_ms?: number | null;
  activated_at?: number | null;
  closed_at?: number | null;
  exit_price?: number | null;
  created_at: number;
  updated_at: number;
}

export function evaluateLocalPaperTick(
  signal: TradeSignalRecord,
  bid: number,
  ask: number,
  nowMs = Date.now(),
): { nextStatus: string; exitPrice?: number } | null {
  const status = signal.status.toUpperCase();
  if (signal.direction !== 'LONG' && signal.direction !== 'SHORT') {
    return null;
  }
  if (['TP1', 'TP2', 'TP3', 'SL', 'EXPIRED', 'CANCELLED'].includes(status)) {
    return null;
  }

  if (
    status === 'PENDING' &&
    typeof signal.valid_until_ms === 'number' &&
    nowMs > signal.valid_until_ms
  ) {
    return { nextStatus: 'EXPIRED' };
  }

  if (status === 'PENDING') {
    if (signal.entry_type === 'market') {
      return {
        nextStatus: 'ACTIVE',
        exitPrice: signal.direction === 'LONG' ? ask : bid,
      };
    }
    if (signal.direction === 'LONG') {
      const hit =
        signal.entry_type === 'limit' ? ask <= signal.entry_price : ask >= signal.entry_price;
      if (hit) {
        return { nextStatus: 'ACTIVE', exitPrice: ask };
      }
    } else {
      const hit =
        signal.entry_type === 'limit' ? bid >= signal.entry_price : bid <= signal.entry_price;
      if (hit) {
        return { nextStatus: 'ACTIVE', exitPrice: bid };
      }
    }
    return null;
  }

  // ACTIVE monitoring: LONG exits on bid, SHORT exits on ask (local paper-trade only)
  if (signal.direction === 'LONG') {
    if (bid <= signal.stop_loss) {
      return { nextStatus: 'SL', exitPrice: bid };
    }
    for (let i = signal.take_profits.length - 1; i >= 0; i -= 1) {
      if (bid >= signal.take_profits[i]) {
        return { nextStatus: `TP${i + 1}`, exitPrice: bid };
      }
    }
  } else {
    if (ask >= signal.stop_loss) {
      return { nextStatus: 'SL', exitPrice: ask };
    }
    for (let i = signal.take_profits.length - 1; i >= 0; i -= 1) {
      if (ask <= signal.take_profits[i]) {
        return { nextStatus: `TP${i + 1}`, exitPrice: ask };
      }
    }
  }

  return null;
}

export class TradeSignalStore {
  private readonly signals = new Map<string, TradeSignalRecord>();
  private readonly listeners = new Set<(signals: TradeSignalRecord[]) => void>();
  private readonly symbolUnsubs = new Map<string, () => void>();
  private readonly pendingUpdates = new Set<string>();
  private provider: Mt5Provider | null = null;

  list(): TradeSignalRecord[] {
    return Array.from(this.signals.values()).sort((a, b) => b.created_at - a.created_at);
  }

  subscribe(listener: (signals: TradeSignalRecord[]) => void): () => void {
    this.listeners.add(listener);
    listener(this.list());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    const snapshot = this.list();
    for (const cb of this.listeners) {
      try {
        cb(snapshot);
      } catch {
        // Ignore subscriber error
      }
    }
  }

  bindProvider(provider: Mt5Provider): void {
    if (this.provider === provider) {
      return;
    }
    this.disposeTickWatches();
    this.provider = provider;
    this.syncTickSubscriptions();
  }

  async loadFromBackend(): Promise<void> {
    try {
      const resp = await fetch('/api/signals?limit=20');
      if (!resp.ok) return;
      const data = (await resp.json()) as { signals?: TradeSignalRecord[] };
      this.signals.clear();
      for (const sig of data.signals ?? []) {
        this.signals.set(sig.id, sig);
      }
      this.syncTickSubscriptions();
      this.notify();
    } catch {
      // Ignore transient load error
    }
  }

  upsert(signal: TradeSignalRecord): void {
    this.signals.set(signal.id, signal);
    this.syncTickSubscriptions();
    this.notify();
  }

  remove(signalId?: string | null): void {
    if (signalId) {
      this.signals.delete(signalId);
    } else {
      this.signals.clear();
    }
    this.syncTickSubscriptions();
    this.notify();
  }

  private syncTickSubscriptions(): void {
    if (!this.provider) return;
    const neededSymbols = new Set<string>();
    for (const sig of this.signals.values()) {
      const st = sig.status.toUpperCase();
      if (
        (sig.direction === 'LONG' || sig.direction === 'SHORT') &&
        (st === 'PENDING' || st === 'ACTIVE')
      ) {
        neededSymbols.add(stripPrefix(sig.symbol).toUpperCase());
      }
    }

    for (const [sym, unsub] of this.symbolUnsubs.entries()) {
      if (!neededSymbols.has(sym)) {
        unsub();
        this.symbolUnsubs.delete(sym);
      }
    }

    for (const sym of neededSymbols) {
      if (!this.symbolUnsubs.has(sym)) {
        const unsub = this.provider.subscribeTicks(sym, (tick) => {
          this.handleTick(sym, tick);
        });
        this.symbolUnsubs.set(sym, unsub);
      }
    }
  }

  private handleTick(symUpper: string, tick: Mt5Tick): void {
    const now = Date.now();
    for (const sig of this.signals.values()) {
      if (stripPrefix(sig.symbol).toUpperCase() !== symUpper) continue;
      if (this.pendingUpdates.has(sig.id)) continue;

      const transition = evaluateLocalPaperTick(sig, tick.bid, tick.ask, now);
      if (!transition) continue;

      const updated: TradeSignalRecord = {
        ...sig,
        status: transition.nextStatus,
        exit_price: transition.exitPrice ?? sig.exit_price,
        updated_at: now,
      };
      this.signals.set(sig.id, updated);
      this.notify();
      this.syncTickSubscriptions();
      void this.persistStatus(sig.id, transition.nextStatus, transition.exitPrice);
    }
  }

  private async persistStatus(
    signalId: string,
    status: string,
    exitPrice?: number,
  ): Promise<void> {
    this.pendingUpdates.add(signalId);
    try {
      const resp = await fetch(`/api/signals/${encodeURIComponent(signalId)}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, exit_price: exitPrice ?? null }),
      });
      if (resp.ok) {
        const data = (await resp.json()) as { signal?: TradeSignalRecord };
        if (data.signal && this.signals.has(signalId)) {
          this.signals.set(signalId, data.signal);
          this.notify();
        }
      }
    } catch {
      // Best-effort SQLite persistence
    } finally {
      this.pendingUpdates.delete(signalId);
    }
  }

  private disposeTickWatches(): void {
    for (const unsub of this.symbolUnsubs.values()) {
      unsub();
    }
    this.symbolUnsubs.clear();
  }

  destroy(): void {
    this.disposeTickWatches();
    this.listeners.clear();
  }
}

export const tradeSignalStore = new TradeSignalStore();
