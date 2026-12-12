import {
  computePips,
  paperTradingEngine,
  type AccountSummary,
  type ClosedTrade,
  type ExitReason,
  type OpenPosition,
  type OrderSide,
  type PaperTradingEngine,
  type PendingOrder,
  type PendingOrderType,
  type QuoteSnapshot,
  type TradingEvent,
} from './PaperTradingEngine';

export type TradingMode = 'paper' | 'mt5';

export interface Mt5AccountInfo {
  login: number;
  server: string;
  company: string;
  currency: string;
  trade_mode: 'DEMO' | 'CONTEST' | 'REAL';
  leverage: number;
  balance: number;
  equity: number;
  profit: number;
  margin: number;
  margin_free: number;
  trade_allowed: boolean;
}

function normSymbol(symbol: string): string {
  return symbol.replace(/^MT5:/i, '').trim().toUpperCase();
}

export class TradingRouter {
  private readonly paper: PaperTradingEngine;
  private mode: TradingMode = 'paper';
  private mt5Account: Mt5AccountInfo | null = null;
  private mt5Positions: OpenPosition[] = [];
  private mt5Orders: PendingOrder[] = [];
  private mt5History: ClosedTrade[] = [];
  private pollTimer: number | null = null;
  private pollInFlight = false;
  private historyCounter = 0;

  private readonly listeners = new Set<() => void>();
  private readonly eventListeners = new Set<(ev: TradingEvent) => void>();

  constructor(paper: PaperTradingEngine = paperTradingEngine) {
    this.paper = paper;
    this.paper.subscribe(() => {
      if (this.mode === 'paper') {
        this.emitChange();
      }
    });
    this.paper.onEvent((ev) => {
      if (this.mode === 'paper') {
        this.emitEvent(ev);
      }
    });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onEvent(listener: (ev: TradingEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emitChange(): void {
    for (const cb of this.listeners) {
      try {
        cb();
      } catch {
        // Isolate listener failures
      }
    }
  }

  private emitEvent(ev: TradingEvent): void {
    for (const cb of this.eventListeners) {
      try {
        cb(ev);
      } catch {
        // Isolate listener failures
      }
    }
  }

  getMode(): TradingMode {
    return this.mode;
  }

  getMt5Account(): Mt5AccountInfo | null {
    return this.mt5Account ? { ...this.mt5Account } : null;
  }

  async fetchMt5Account(): Promise<Mt5AccountInfo> {
    const resp = await fetch('/api/mt5/account');
    if (!resp.ok) {
      const detail = await this.readErrorDetail(resp);
      throw new Error(detail || `MT5 account request failed (${resp.status})`);
    }
    const acct = (await resp.json()) as Mt5AccountInfo;
    this.mt5Account = acct;
    return acct;
  }

  async enableMt5Mode(confirmed: boolean): Promise<boolean> {
    if (!confirmed) {
      return false;
    }
    try {
      const acct = await this.fetchMt5Account();
      this.mode = 'mt5';
      await this.refreshMt5State(true);
      this.startPolling();
      this.emitChange();
      this.emitEvent({
        type: 'modified',
        message: `MT5 ${acct.trade_mode} connected (#${acct.login} · ${acct.server})`,
        tone: 'success',
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emitEvent({
        type: 'order_cancelled',
        message: `MT5 connection failed: ${msg}`,
        tone: 'error',
      });
      return false;
    }
  }

  disableMt5Mode(): void {
    if (this.mode === 'paper') return;
    this.mode = 'paper';
    this.stopPolling();
    this.emitChange();
    this.emitEvent({
      type: 'modified',
      message: 'Switched back to Paper Trading mode',
      tone: 'info',
    });
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollTimer = window.setInterval(() => {
      void this.refreshMt5State(false);
    }, 650);
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async readErrorDetail(resp: Response): Promise<string> {
    try {
      const body = (await resp.json()) as { detail?: string };
      return body.detail ?? '';
    } catch {
      return '';
    }
  }

  async refreshMt5State(includeHistory = false): Promise<void> {
    if (this.mode !== 'mt5' || this.pollInFlight) return;
    this.pollInFlight = true;
    try {
      this.historyCounter += 1;
      const fetchHist = includeHistory || this.historyCounter % 8 === 1;

      const [acctResp, posResp, ordResp, histResp] = await Promise.all([
        fetch('/api/mt5/account'),
        fetch('/api/mt5/positions'),
        fetch('/api/mt5/orders'),
        fetchHist ? fetch('/api/mt5/history?days=14') : Promise.resolve(null),
      ]);

      if (acctResp.ok) {
        this.mt5Account = (await acctResp.json()) as Mt5AccountInfo;
      }
      if (posResp.ok) {
        const data = (await posResp.json()) as { positions?: Array<Record<string, unknown>> };
        this.mt5Positions = (data.positions ?? []).map((p) => {
          const sym = String(p.symbol ?? '');
          const side: OrderSide = p.side === 'sell' ? 'sell' : 'buy';
          const entryPrice = Number(p.entryPrice ?? 0);
          const currentPrice = Number(p.currentPrice ?? entryPrice);
          const q = this.getQuote(sym);
          const pipsize = q?.pipsize ?? (entryPrice < 20 ? 0.0001 : 0.1);
          return {
            id: String(p.id ?? p.ticket ?? ''),
            symbol: sym,
            side,
            qty: Number(p.qty ?? 0),
            entryPrice,
            entryTime: Number(p.entryTime ?? Date.now()),
            sl: typeof p.sl === 'number' && p.sl > 0 ? p.sl : undefined,
            tp: typeof p.tp === 'number' && p.tp > 0 ? p.tp : undefined,
            currentPrice,
            unrealizedPnl: Number(p.unrealizedPnl ?? 0),
            unrealizedPips: computePips(side, entryPrice, currentPrice, pipsize),
            commission: Number(p.commission ?? 0),
            comment: typeof p.comment === 'string' ? p.comment : undefined,
          };
        });
      }
      if (ordResp.ok) {
        const data = (await ordResp.json()) as { orders?: Array<Record<string, unknown>> };
        this.mt5Orders = (data.orders ?? []).map((o) => ({
          id: String(o.id ?? o.ticket ?? ''),
          symbol: String(o.symbol ?? ''),
          side: o.side === 'sell' ? 'sell' : 'buy',
          type: o.type === 'stop' ? 'stop' : 'limit',
          qty: Number(o.qty ?? 0),
          price: Number(o.price ?? 0),
          sl: typeof o.sl === 'number' && o.sl > 0 ? o.sl : undefined,
          tp: typeof o.tp === 'number' && o.tp > 0 ? o.tp : undefined,
          createdAt: Number(o.createdAt ?? Date.now()),
          comment: typeof o.comment === 'string' ? o.comment : undefined,
        }));
      }
      if (histResp && histResp.ok) {
        const data = (await histResp.json()) as { history?: ClosedTrade[] };
        this.mt5History = Array.isArray(data.history) ? data.history : [];
      }
      this.emitChange();
    } catch {
      // Transient polling errors are ignored
    } finally {
      this.pollInFlight = false;
    }
  }

  private async postMt5(path: string, payload: Record<string, unknown>): Promise<boolean> {
    try {
      const resp = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, confirm_live: true }),
      });
      if (!resp.ok) {
        const detail = await this.readErrorDetail(resp);
        this.emitEvent({
          type: 'order_cancelled',
          message: detail || `MT5 request failed (${resp.status})`,
          tone: 'error',
        });
        return false;
      }
      void this.refreshMt5State(true);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emitEvent({
        type: 'order_cancelled',
        message: `MT5 request error: ${msg}`,
        tone: 'error',
      });
      return false;
    }
  }

  // --- Shared Quote & Read API ---
  onQuote(quote: QuoteSnapshot): void {
    this.paper.onQuote(quote);
  }

  getQuote(symbol: string): QuoteSnapshot | null {
    return this.paper.getQuote(symbol);
  }

  getPositions(symbol?: string): OpenPosition[] {
    if (this.mode === 'paper') {
      return this.paper.getPositions(symbol);
    }
    if (!symbol) return this.mt5Positions.map((p) => ({ ...p }));
    const key = normSymbol(symbol);
    return this.mt5Positions
      .filter((p) => normSymbol(p.symbol) === key)
      .map((p) => ({ ...p }));
  }

  getOrders(symbol?: string): PendingOrder[] {
    if (this.mode === 'paper') {
      return this.paper.getOrders(symbol);
    }
    if (!symbol) return this.mt5Orders.map((o) => ({ ...o }));
    const key = normSymbol(symbol);
    return this.mt5Orders
      .filter((o) => normSymbol(o.symbol) === key)
      .map((o) => ({ ...o }));
  }

  getHistory(symbol?: string): ClosedTrade[] {
    if (this.mode === 'paper') {
      return this.paper.getHistory(symbol);
    }
    if (!symbol) return this.mt5History.map((h) => ({ ...h }));
    const key = normSymbol(symbol);
    return this.mt5History
      .filter((h) => normSymbol(h.symbol) === key)
      .map((h) => ({ ...h }));
  }

  getAccountSummary(): AccountSummary {
    if (this.mode === 'paper') {
      return this.paper.getAccountSummary();
    }
    const acct = this.mt5Account;
    let wins = 0;
    let losses = 0;
    let realizedPnl = 0;
    for (const h of this.mt5History) {
      realizedPnl += h.pnl;
      if (h.pnl > 1e-8) wins += 1;
      else if (h.pnl < -1e-8) losses += 1;
    }
    const closedCount = this.mt5History.length;
    return {
      initialBalance: acct?.balance ?? 0,
      balance: acct?.balance ?? 0,
      equity: acct?.equity ?? 0,
      unrealizedPnl: acct?.profit ?? 0,
      realizedPnl,
      openCount: this.mt5Positions.length,
      pendingCount: this.mt5Orders.length,
      closedCount,
      wins,
      losses,
      winRate: closedCount > 0 ? (wins / closedCount) * 100 : 0,
    };
  }

  // --- Shared Execution API ---
  placeMarketOrder(
    symbol: string,
    side: OrderSide,
    qty: number,
    opts?: { sl?: number; tp?: number; comment?: string; fallbackPrice?: number },
  ): void {
    if (this.mode === 'paper') {
      this.paper.placeMarketOrder(symbol, side, qty, opts);
      return;
    }
    void this.postMt5('/api/mt5/order', {
      symbol,
      side,
      order_type: 'market',
      volume: qty,
      sl: opts?.sl,
      tp: opts?.tp,
      comment: opts?.comment ?? 'NegisChart',
    }).then((ok) => {
      if (ok) {
        this.emitEvent({
          type: 'position_opened',
          message: `MT5 ${side.toUpperCase()} ${qty} ${symbol} executed`,
          tone: 'success',
        });
      }
    });
  }

  placePendingOrder(
    symbol: string,
    side: OrderSide,
    type: PendingOrderType,
    qty: number,
    price: number,
    opts?: { sl?: number; tp?: number; comment?: string },
  ): void {
    if (this.mode === 'paper') {
      this.paper.placePendingOrder(symbol, side, type, qty, price, opts);
      return;
    }
    void this.postMt5('/api/mt5/order', {
      symbol,
      side,
      order_type: type,
      volume: qty,
      price,
      sl: opts?.sl,
      tp: opts?.tp,
      comment: opts?.comment ?? 'NegisChart',
    }).then((ok) => {
      if (ok) {
        this.emitEvent({
          type: 'order_placed',
          message: `MT5 ${side.toUpperCase()} ${type.toUpperCase()} ${qty} ${symbol} @ ${price}`,
          tone: 'info',
        });
      }
    });
  }

  modifyOrder(
    id: string,
    patch: { price?: number; sl?: number | null; tp?: number | null; qty?: number },
  ): void {
    if (this.mode === 'paper') {
      this.paper.modifyOrder(id, patch);
      return;
    }
    const ticket = Number(id);
    if (!Number.isFinite(ticket) || ticket <= 0) return;
    void this.postMt5('/api/mt5/order/modify', {
      ticket,
      price: patch.price,
      sl: patch.sl === null ? undefined : patch.sl,
      tp: patch.tp === null ? undefined : patch.tp,
      clear_sl: patch.sl === null,
      clear_tp: patch.tp === null,
    });
  }

  cancelOrder(id: string): void {
    if (this.mode === 'paper') {
      this.paper.cancelOrder(id);
      return;
    }
    const ticket = Number(id);
    if (!Number.isFinite(ticket) || ticket <= 0) return;
    void this.postMt5('/api/mt5/order/cancel', { ticket }).then((ok) => {
      if (ok) {
        this.emitEvent({
          type: 'order_cancelled',
          message: `MT5 order #${ticket} cancelled`,
          tone: 'info',
        });
      }
    });
  }

  modifyPosition(id: string, patch: { sl?: number | null; tp?: number | null }): void {
    if (this.mode === 'paper') {
      this.paper.modifyPosition(id, patch);
      return;
    }
    const ticket = Number(id);
    if (!Number.isFinite(ticket) || ticket <= 0) return;
    void this.postMt5('/api/mt5/position/modify', {
      ticket,
      sl: patch.sl === null ? undefined : patch.sl,
      tp: patch.tp === null ? undefined : patch.tp,
      clear_sl: patch.sl === null,
      clear_tp: patch.tp === null,
    });
  }

  moveStopToBreakeven(id: string): void {
    if (this.mode === 'paper') {
      this.paper.moveStopToBreakeven(id);
      return;
    }
    const pos = this.mt5Positions.find((p) => p.id === id);
    if (!pos) return;
    this.modifyPosition(id, { sl: pos.entryPrice });
  }

  closePosition(id: string, reason: ExitReason = 'manual'): void {
    if (this.mode === 'paper') {
      this.paper.closePosition(id, reason);
      return;
    }
    const ticket = Number(id);
    if (!Number.isFinite(ticket) || ticket <= 0) return;
    void this.postMt5('/api/mt5/position/close', { ticket }).then((ok) => {
      if (ok) {
        this.emitEvent({
          type: 'position_closed',
          message: `MT5 position #${ticket} closed`,
          tone: 'info',
        });
      }
    });
  }

  reversePosition(id: string): void {
    if (this.mode === 'paper') {
      this.paper.reversePosition(id);
      return;
    }
    const pos = this.mt5Positions.find((p) => p.id === id);
    if (!pos) return;
    const ticket = Number(id);
    const opposite: OrderSide = pos.side === 'buy' ? 'sell' : 'buy';
    void this.postMt5('/api/mt5/position/close', { ticket }).then((ok) => {
      if (ok) {
        this.placeMarketOrder(pos.symbol, opposite, pos.qty);
      }
    });
  }

  closeAllPositions(symbol?: string): void {
    if (this.mode === 'paper') {
      this.paper.closeAllPositions(symbol);
      return;
    }
    const targets = this.getPositions(symbol);
    for (const pos of targets) {
      this.closePosition(pos.id, 'close_all');
    }
  }

  resetAccount(initialBalance = 10_000): void {
    if (this.mode === 'paper') {
      this.paper.resetAccount(initialBalance);
    }
  }
}

export const tradingRouter = new TradingRouter(paperTradingEngine);
