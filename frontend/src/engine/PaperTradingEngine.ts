export type OrderSide = 'buy' | 'sell';
export type PendingOrderType = 'limit' | 'stop';
export type ExitReason = 'manual' | 'tp' | 'sl' | 'reverse' | 'close_all';

export interface QuoteSnapshot {
  symbol: string;
  bid: number;
  ask: number;
  price: number;
  digits: number;
  point: number;
  pipsize: number;
  timeMs: number;
}

export interface PendingOrder {
  id: string;
  symbol: string;
  side: OrderSide;
  type: PendingOrderType;
  qty: number;
  price: number;
  sl?: number;
  tp?: number;
  createdAt: number;
  comment?: string;
}

export interface OpenPosition {
  id: string;
  symbol: string;
  side: OrderSide;
  qty: number;
  entryPrice: number;
  entryTime: number;
  sl?: number;
  tp?: number;
  currentPrice: number;
  unrealizedPnl: number;
  unrealizedPips: number;
  commission: number;
  comment?: string;
}

export interface ClosedTrade {
  id: string;
  symbol: string;
  side: OrderSide;
  qty: number;
  entryPrice: number;
  entryTime: number;
  exitPrice: number;
  exitTime: number;
  pnl: number;
  pips: number;
  exitReason: ExitReason;
  commission: number;
}

export interface AccountSummary {
  initialBalance: number;
  balance: number;
  equity: number;
  unrealizedPnl: number;
  realizedPnl: number;
  openCount: number;
  pendingCount: number;
  closedCount: number;
  wins: number;
  losses: number;
  winRate: number;
}

export interface TradingEvent {
  type: 'order_placed' | 'order_filled' | 'order_cancelled' | 'position_opened' | 'position_closed' | 'modified' | 'reset';
  message: string;
  tone: 'info' | 'success' | 'error';
}

interface PersistedState {
  initialBalance: number;
  balance: number;
  orders: PendingOrder[];
  positions: OpenPosition[];
  history: ClosedTrade[];
  seq: number;
}

const STORAGE_KEY = 'negischart_paper_trading_v1';
const DEFAULT_INITIAL_BALANCE = 10_000;

function normSymbol(symbol: string): string {
  return symbol.replace(/^MT5:/i, '').trim().toUpperCase();
}

/**
 * Estimate dollar-per-price-unit contract multiplier for a symbol.
 * FX pairs (~0.5–200) use standard 100,000 lot sizing (so 0.01 lot = 1,000 units);
 * Metals/Indices/Crypto use sensible contract multipliers so P&L feels realistic.
 */
export function estimateContractMultiplier(symbol: string, refPrice: number): number {
  const s = normSymbol(symbol);
  if (s.includes('XAU') || s.includes('GOLD')) return 100;
  if (s.includes('XAG') || s.includes('SILVER')) return 5000;
  if (s.includes('BTC') || s.includes('ETH') || s.includes('SOL')) return 1;
  if (s.includes('US30') || s.includes('NAS100') || s.includes('US100') || s.includes('SPX') || s.includes('GER') || s.includes('DAX')) {
    return 10;
  }
  if (s.includes('JPY')) return 1000;
  if (refPrice > 0 && refPrice < 20) return 100_000;
  return 100;
}

export function computePricePnl(
  symbol: string,
  side: OrderSide,
  qty: number,
  entryPrice: number,
  exitPrice: number,
): number {
  const mult = estimateContractMultiplier(symbol, entryPrice);
  const diff = side === 'buy' ? exitPrice - entryPrice : entryPrice - exitPrice;
  return diff * qty * mult;
}

export function computePips(
  side: OrderSide,
  entryPrice: number,
  exitPrice: number,
  pipsize: number,
): number {
  const pip = pipsize > 0 ? pipsize : 0.0001;
  const diff = side === 'buy' ? exitPrice - entryPrice : entryPrice - exitPrice;
  return diff / pip;
}

export class PaperTradingEngine {
  private initialBalance = DEFAULT_INITIAL_BALANCE;
  private balance = DEFAULT_INITIAL_BALANCE;
  private orders: PendingOrder[] = [];
  private positions: OpenPosition[] = [];
  private history: ClosedTrade[] = [];
  private seq = 1;

  private readonly quotes = new Map<string, QuoteSnapshot>();
  private readonly listeners = new Set<() => void>();
  private readonly eventListeners = new Set<(ev: TradingEvent) => void>();

  constructor() {
    this.load();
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
    this.save();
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

  private load(): void {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      if (typeof parsed.initialBalance === 'number' && parsed.initialBalance > 0) {
        this.initialBalance = parsed.initialBalance;
      }
      if (typeof parsed.balance === 'number' && Number.isFinite(parsed.balance)) {
        this.balance = parsed.balance;
      }
      if (Array.isArray(parsed.orders)) this.orders = parsed.orders;
      if (Array.isArray(parsed.positions)) this.positions = parsed.positions;
      if (Array.isArray(parsed.history)) this.history = parsed.history;
      if (typeof parsed.seq === 'number' && parsed.seq > 0) this.seq = parsed.seq;
    } catch {
      // Ignore storage errors
    }
  }

  private save(): void {
    try {
      const state: PersistedState = {
        initialBalance: this.initialBalance,
        balance: this.balance,
        orders: this.orders,
        positions: this.positions,
        history: this.history.slice(-200),
        seq: this.seq,
      };
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Ignore storage errors
    }
  }

  private nextId(prefix: string): string {
    const id = `${prefix}-${this.seq}`;
    this.seq += 1;
    return id;
  }

  getQuote(symbol: string): QuoteSnapshot | null {
    return this.quotes.get(normSymbol(symbol)) ?? null;
  }

  getPositions(symbol?: string): OpenPosition[] {
    if (!symbol) return this.positions.map((p) => ({ ...p }));
    const key = normSymbol(symbol);
    return this.positions.filter((p) => normSymbol(p.symbol) === key).map((p) => ({ ...p }));
  }

  getOrders(symbol?: string): PendingOrder[] {
    if (!symbol) return this.orders.map((o) => ({ ...o }));
    const key = normSymbol(symbol);
    return this.orders.filter((o) => normSymbol(o.symbol) === key).map((o) => ({ ...o }));
  }

  getHistory(symbol?: string): ClosedTrade[] {
    if (!symbol) return this.history.map((h) => ({ ...h }));
    const key = normSymbol(symbol);
    return this.history.filter((h) => normSymbol(h.symbol) === key).map((h) => ({ ...h }));
  }

  getAccountSummary(): AccountSummary {
    const unrealizedPnl = this.positions.reduce((acc, p) => acc + p.unrealizedPnl, 0);
    const realizedPnl = this.history.reduce((acc, h) => acc + h.pnl, 0);
    let wins = 0;
    let losses = 0;
    for (const h of this.history) {
      if (h.pnl > 1e-8) wins += 1;
      else if (h.pnl < -1e-8) losses += 1;
    }
    const closedCount = this.history.length;
    const winRate = closedCount > 0 ? (wins / closedCount) * 100 : 0;
    return {
      initialBalance: this.initialBalance,
      balance: this.balance,
      equity: this.balance + unrealizedPnl,
      unrealizedPnl,
      realizedPnl,
      openCount: this.positions.length,
      pendingCount: this.orders.length,
      closedCount,
      wins,
      losses,
      winRate,
    };
  }

  placeMarketOrder(
    symbol: string,
    side: OrderSide,
    qty: number,
    opts?: { sl?: number; tp?: number; comment?: string; fallbackPrice?: number },
  ): OpenPosition | null {
    const cleanSym = normSymbol(symbol);
    const cleanQty = Math.max(0.01, Number(qty) || 0.01);
    const quote = this.quotes.get(cleanSym);
    const fillPrice = quote
      ? side === 'buy'
        ? quote.ask
        : quote.bid
      : (opts?.fallbackPrice ?? 0);

    if (!Number.isFinite(fillPrice) || fillPrice <= 0) {
      this.emitEvent({
        type: 'order_cancelled',
        message: `No live quote available for ${cleanSym}`,
        tone: 'error',
      });
      return null;
    }

    const markPrice = quote ? (side === 'buy' ? quote.bid : quote.ask) : fillPrice;
    const pipsize = quote?.pipsize ?? (fillPrice < 20 ? 0.0001 : 0.1);
    const unrealizedPnl = computePricePnl(cleanSym, side, cleanQty, fillPrice, markPrice);
    const unrealizedPips = computePips(side, fillPrice, markPrice, pipsize);

    const pos: OpenPosition = {
      id: this.nextId('pos'),
      symbol: cleanSym,
      side,
      qty: cleanQty,
      entryPrice: fillPrice,
      entryTime: quote?.timeMs ?? Date.now(),
      sl: opts?.sl && Number.isFinite(opts.sl) && opts.sl > 0 ? opts.sl : undefined,
      tp: opts?.tp && Number.isFinite(opts.tp) && opts.tp > 0 ? opts.tp : undefined,
      currentPrice: markPrice,
      unrealizedPnl,
      unrealizedPips,
      commission: 0,
      comment: opts?.comment,
    };

    this.positions.push(pos);
    this.emitChange();
    this.emitEvent({
      type: 'position_opened',
      message: `${side === 'buy' ? 'BUY' : 'SELL'} ${cleanQty} ${cleanSym} @ ${fillPrice}`,
      tone: 'success',
    });
    return { ...pos };
  }

  placePendingOrder(
    symbol: string,
    side: OrderSide,
    type: PendingOrderType,
    qty: number,
    price: number,
    opts?: { sl?: number; tp?: number; comment?: string },
  ): PendingOrder | null {
    const cleanSym = normSymbol(symbol);
    const cleanQty = Math.max(0.01, Number(qty) || 0.01);
    if (!Number.isFinite(price) || price <= 0) {
      return null;
    }

    const order: PendingOrder = {
      id: this.nextId('ord'),
      symbol: cleanSym,
      side,
      type,
      qty: cleanQty,
      price,
      sl: opts?.sl && Number.isFinite(opts.sl) && opts.sl > 0 ? opts.sl : undefined,
      tp: opts?.tp && Number.isFinite(opts.tp) && opts.tp > 0 ? opts.tp : undefined,
      createdAt: Date.now(),
      comment: opts?.comment,
    };

    this.orders.push(order);
    this.emitChange();
    this.emitEvent({
      type: 'order_placed',
      message: `${side.toUpperCase()} ${type.toUpperCase()} ${cleanQty} ${cleanSym} @ ${price}`,
      tone: 'info',
    });
    return { ...order };
  }

  modifyOrder(
    id: string,
    patch: { price?: number; sl?: number | null; tp?: number | null; qty?: number },
  ): boolean {
    const order = this.orders.find((o) => o.id === id);
    if (!order) return false;
    if (typeof patch.price === 'number' && Number.isFinite(patch.price) && patch.price > 0) {
      order.price = patch.price;
    }
    if (typeof patch.qty === 'number' && Number.isFinite(patch.qty) && patch.qty >= 0.01) {
      order.qty = patch.qty;
    }
    if (patch.sl === null) {
      order.sl = undefined;
    } else if (typeof patch.sl === 'number' && Number.isFinite(patch.sl) && patch.sl > 0) {
      order.sl = patch.sl;
    }
    if (patch.tp === null) {
      order.tp = undefined;
    } else if (typeof patch.tp === 'number' && Number.isFinite(patch.tp) && patch.tp > 0) {
      order.tp = patch.tp;
    }
    this.emitChange();
    return true;
  }

  cancelOrder(id: string): boolean {
    const idx = this.orders.findIndex((o) => o.id === id);
    if (idx < 0) return false;
    const [removed] = this.orders.splice(idx, 1);
    this.emitChange();
    this.emitEvent({
      type: 'order_cancelled',
      message: `Cancelled ${removed.side.toUpperCase()} ${removed.type.toUpperCase()} ${removed.symbol}`,
      tone: 'info',
    });
    return true;
  }

  cancelAllOrders(symbol?: string): number {
    const before = this.orders.length;
    if (!symbol) {
      this.orders = [];
    } else {
      const key = normSymbol(symbol);
      this.orders = this.orders.filter((o) => normSymbol(o.symbol) !== key);
    }
    const removed = before - this.orders.length;
    if (removed > 0) {
      this.emitChange();
    }
    return removed;
  }

  modifyPosition(id: string, patch: { sl?: number | null; tp?: number | null }): boolean {
    const pos = this.positions.find((p) => p.id === id);
    if (!pos) return false;
    if (patch.sl === null) {
      pos.sl = undefined;
    } else if (typeof patch.sl === 'number' && Number.isFinite(patch.sl) && patch.sl > 0) {
      pos.sl = patch.sl;
    }
    if (patch.tp === null) {
      pos.tp = undefined;
    } else if (typeof patch.tp === 'number' && Number.isFinite(patch.tp) && patch.tp > 0) {
      pos.tp = patch.tp;
    }
    this.emitChange();
    return true;
  }

  moveStopToBreakeven(id: string): boolean {
    const pos = this.positions.find((p) => p.id === id);
    if (!pos) return false;
    pos.sl = pos.entryPrice;
    this.emitChange();
    return true;
  }

  closePosition(id: string, reason: ExitReason = 'manual', overridePrice?: number): ClosedTrade | null {
    const idx = this.positions.findIndex((p) => p.id === id);
    if (idx < 0) return null;
    const pos = this.positions[idx];
    const quote = this.quotes.get(normSymbol(pos.symbol));
    const exitPrice =
      overridePrice ??
      (quote ? (pos.side === 'buy' ? quote.bid : quote.ask) : pos.currentPrice || pos.entryPrice);
    const pipsize = quote?.pipsize ?? (pos.entryPrice < 20 ? 0.0001 : 0.1);
    const pnl = computePricePnl(pos.symbol, pos.side, pos.qty, pos.entryPrice, exitPrice) - pos.commission;
    const pips = computePips(pos.side, pos.entryPrice, exitPrice, pipsize);

    const closed: ClosedTrade = {
      id: this.nextId('trd'),
      symbol: pos.symbol,
      side: pos.side,
      qty: pos.qty,
      entryPrice: pos.entryPrice,
      entryTime: pos.entryTime,
      exitPrice,
      exitTime: quote?.timeMs ?? Date.now(),
      pnl,
      pips,
      exitReason: reason,
      commission: pos.commission,
    };

    this.positions.splice(idx, 1);
    this.balance += pnl;
    this.history.push(closed);
    this.emitChange();
    this.emitEvent({
      type: 'position_closed',
      message: `Closed ${pos.side.toUpperCase()} ${pos.symbol} (${reason.toUpperCase()}): ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`,
      tone: pnl >= 0 ? 'success' : 'error',
    });
    return closed;
  }

  reversePosition(id: string): OpenPosition | null {
    const pos = this.positions.find((p) => p.id === id);
    if (!pos) return null;
    const opposite: OrderSide = pos.side === 'buy' ? 'sell' : 'buy';
    const qty = pos.qty;
    const sym = pos.symbol;
    this.closePosition(id, 'reverse');
    return this.placeMarketOrder(sym, opposite, qty);
  }

  closeAllPositions(symbol?: string): number {
    const targets = this.getPositions(symbol);
    let count = 0;
    for (const pos of targets) {
      if (this.closePosition(pos.id, 'close_all')) {
        count += 1;
      }
    }
    return count;
  }

  resetAccount(initialBalance = DEFAULT_INITIAL_BALANCE): void {
    this.initialBalance = Math.max(100, Number(initialBalance) || DEFAULT_INITIAL_BALANCE);
    this.balance = this.initialBalance;
    this.orders = [];
    this.positions = [];
    this.history = [];
    this.emitChange();
    this.emitEvent({
      type: 'reset',
      message: `Paper account reset to $${this.initialBalance.toFixed(0)}`,
      tone: 'info',
    });
  }

  /**
   * Process an incoming live or replayed quote:
   * 1. Fill triggered Limit / Stop orders
   * 2. Recompute open position P&L
   * 3. Trigger SL / TP hits
   */
  onQuote(quote: QuoteSnapshot): void {
    const sym = normSymbol(quote.symbol);
    if (!sym || !Number.isFinite(quote.bid) || !Number.isFinite(quote.ask) || quote.bid <= 0) {
      return;
    }
    this.quotes.set(sym, { ...quote, symbol: sym });

    let changed = false;

    // 1. Check pending orders for fills
    for (let i = this.orders.length - 1; i >= 0; i--) {
      const ord = this.orders[i];
      if (normSymbol(ord.symbol) !== sym) continue;
      let triggered = false;
      if (ord.type === 'limit') {
        triggered = ord.side === 'buy' ? quote.ask <= ord.price : quote.bid >= ord.price;
      } else {
        triggered = ord.side === 'buy' ? quote.ask >= ord.price : quote.bid <= ord.price;
      }
      if (triggered) {
        this.orders.splice(i, 1);
        const fillPrice = ord.price;
        const markPrice = ord.side === 'buy' ? quote.bid : quote.ask;
        const pos: OpenPosition = {
          id: this.nextId('pos'),
          symbol: sym,
          side: ord.side,
          qty: ord.qty,
          entryPrice: fillPrice,
          entryTime: quote.timeMs,
          sl: ord.sl,
          tp: ord.tp,
          currentPrice: markPrice,
          unrealizedPnl: computePricePnl(sym, ord.side, ord.qty, fillPrice, markPrice),
          unrealizedPips: computePips(ord.side, fillPrice, markPrice, quote.pipsize),
          commission: 0,
          comment: ord.comment,
        };
        this.positions.push(pos);
        changed = true;
        this.emitEvent({
          type: 'order_filled',
          message: `Filled ${ord.side.toUpperCase()} ${ord.type.toUpperCase()} ${ord.qty} ${sym} @ ${fillPrice}`,
          tone: 'success',
        });
      }
    }

    // 2. Update P&L and check SL/TP on open positions
    const toClose: Array<{ id: string; reason: ExitReason; price: number }> = [];
    for (const pos of this.positions) {
      if (normSymbol(pos.symbol) !== sym) continue;
      const mark = pos.side === 'buy' ? quote.bid : quote.ask;
      const nextPnl = computePricePnl(sym, pos.side, pos.qty, pos.entryPrice, mark);
      const nextPips = computePips(pos.side, pos.entryPrice, mark, quote.pipsize);
      if (Math.abs(nextPnl - pos.unrealizedPnl) > 1e-6 || mark !== pos.currentPrice) {
        pos.currentPrice = mark;
        pos.unrealizedPnl = nextPnl;
        pos.unrealizedPips = nextPips;
        changed = true;
      }
      if (pos.sl !== undefined) {
        const slHit = pos.side === 'buy' ? mark <= pos.sl : mark >= pos.sl;
        if (slHit) {
          toClose.push({ id: pos.id, reason: 'sl', price: pos.sl });
          continue;
        }
      }
      if (pos.tp !== undefined) {
        const tpHit = pos.side === 'buy' ? mark >= pos.tp : mark <= pos.tp;
        if (tpHit) {
          toClose.push({ id: pos.id, reason: 'tp', price: pos.tp });
        }
      }
    }

    for (const item of toClose) {
      this.closePosition(item.id, item.reason, item.price);
      changed = false; // closePosition already emitted change
    }

    if (changed) {
      this.emitChange();
    }
  }
}

export const paperTradingEngine = new PaperTradingEngine();
