import type {
  BarRange,
  DataProvider,
  OHLCV,
  ProviderInfo,
  SymbolDescriptor,
  SymbolInfo,
} from '@luxalgo/vela';

export const MT5_SUPPORTED_TIMEFRAMES = [
  '1T',
  '10T',
  '50T',
  '100T',
  '500T',
  '1000T',
  '1',
  '5',
  '15',
  '30',
  '60',
  '240',
  '1D',
  'W',
  '1M',
] as const;

export function isTickTimeframe(timeframe: string): boolean {
  return /^\d*\s*[tT]$/.test(timeframe.trim());
}

export interface Mt5HistoricalTick {
  time_ms: number;
  bid: number;
  ask: number;
  last: number;
  price: number;
  volume: number;
  flags: number;
}

export interface Mt5HistoricalTicksResult {
  symbol: string;
  from_ms: number;
  to_ms: number;
  ticks: Mt5HistoricalTick[];
  count: number;
  total_raw: number;
}

export interface Mt5Bar extends OHLCV {
  spread?: number;
}

export interface Mt5Tick {
  symbol: string;
  bid: number;
  ask: number;
  spread_points: number;
  spread_price: number;
  digits: number;
  time_ms: number;
}

export interface Mt5FetchMeta {
  symbol: string;
  timeframe: string;
  count: number;
  toMs?: number;
  earliestMs?: number;
  latestMs?: number;
  hasMore: boolean;
}

export interface Mt5ProviderOptions {
  baseUrl?: string;
  onBarsFetched?: (meta: Mt5FetchMeta) => void;
}

interface BackendSymbolItem {
  ticker: string;
  name?: string;
  description?: string;
  group?: string;
  pipsize?: number;
  visible?: boolean;
}

interface BackendSymbolInfoResponse {
  ticker: string;
  digits?: number;
  pipsize?: number;
  bid?: number;
  ask?: number;
  spread?: number;
  spread_points?: number;
  spread_price?: number;
  time_ms?: number | null;
}

interface BackendBarsResponse {
  bars: Mt5Bar[];
  has_more?: boolean;
  bid?: number;
  ask?: number;
  spread_points?: number;
  spread_price?: number;
  digits?: number;
}

interface WsStreamMessage {
  type?: string;
  symbol?: string;
  bar?: Mt5Bar;
  bid?: number;
  ask?: number;
  spread_points?: number;
  spread_price?: number;
  digits?: number;
  time_ms?: number;
}

export function stripPrefix(ticker: string): string {
  return ticker.replace(/^MT5:/i, '').trim();
}

export class Mt5Provider implements DataProvider {
  private readonly baseUrl: string;
  private onBarsFetched?: (meta: Mt5FetchMeta) => void;
  private cachedSymbols: SymbolDescriptor[] | null = null;
  private inflightSymbols: Promise<SymbolDescriptor[]> | null = null;
  private readonly barCache = new Map<string, Mt5Bar[]>();
  private readonly barSpreadIndex = new Map<string, Map<number, number>>();
  private readonly hasMoreByMarket = new Map<string, boolean>();
  private readonly latestTickBySymbol = new Map<string, Mt5Tick>();
  private readonly tickListeners = new Map<string, Set<(tick: Mt5Tick) => void>>();
  private readonly exhaustedListeners = new Set<(info: { symbol: string; timeframe: string }) => void>();
  private readonly historicalTickCache = new Map<string, Mt5HistoricalTicksResult>();

  private cacheKey(symbol: string, timeframe: string): string {
    return `${stripPrefix(symbol).toUpperCase()}|${timeframe}`;
  }

  private symbolKey(symbol: string): string {
    return stripPrefix(symbol).toUpperCase();
  }

  private barIdentityKey(bar: Mt5Bar): string {
    return typeof bar.seq === 'number' && Number.isFinite(bar.seq)
      ? `${bar.time}:${bar.seq}`
      : String(bar.time);
  }

  private mergeBars(symbol: string, timeframe: string, incoming: readonly Mt5Bar[]): void {
    if (incoming.length === 0) {
      return;
    }
    const key = this.cacheKey(symbol, timeframe);
    const merged = new Map<string, Mt5Bar>();
    for (const bar of this.barCache.get(key) ?? []) {
      merged.set(this.barIdentityKey(bar), bar);
    }
    let spreadMap = this.barSpreadIndex.get(key);
    if (!spreadMap) {
      spreadMap = new Map<number, number>();
      this.barSpreadIndex.set(key, spreadMap);
    }
    for (const bar of incoming) {
      if (Number.isFinite(bar.time)) {
        merged.set(this.barIdentityKey(bar), bar);
        if (typeof bar.spread === 'number' && Number.isFinite(bar.spread)) {
          spreadMap.set(bar.time, bar.spread);
        }
      }
    }
    const sorted = Array.from(merged.values()).sort(
      (a, b) => a.time - b.time || (a.seq ?? 0) - (b.seq ?? 0),
    );
    const capped = sorted.length > 200000 ? sorted.slice(-200000) : sorted;
    this.barCache.set(key, capped);
    if (spreadMap.size > 200000) {
      const trimmed = new Map<number, number>();
      for (const b of capped) {
        if (typeof b.spread === 'number') {
          trimmed.set(b.time, b.spread);
        }
      }
      this.barSpreadIndex.set(key, trimmed);
    }
  }

  private emitTick(symbol: string, tick: Mt5Tick): void {
    const symKey = this.symbolKey(symbol);
    this.latestTickBySymbol.set(symKey, tick);
    const listeners = this.tickListeners.get(symKey);
    if (listeners) {
      for (const cb of listeners) {
        try {
          cb(tick);
        } catch {
          // Isolate listener failures
        }
      }
    }
  }

  getCachedBars(symbol: string, timeframe: string): Mt5Bar[] {
    const key = this.cacheKey(symbol, timeframe);
    const cached = this.barCache.get(key);
    return cached ? [...cached] : [];
  }

  getBarSpread(symbol: string, timeframe: string, timeMs: number): number | null {
    const key = this.cacheKey(symbol, timeframe);
    const val = this.barSpreadIndex.get(key)?.get(timeMs);
    return typeof val === 'number' && Number.isFinite(val) ? val : null;
  }

  hasMoreHistory(symbol: string, timeframe: string): boolean {
    const key = this.cacheKey(symbol, timeframe);
    return this.hasMoreByMarket.get(key) ?? true;
  }

  getLatestTick(symbol: string): Mt5Tick | null {
    return this.latestTickBySymbol.get(this.symbolKey(symbol)) ?? null;
  }

  subscribeTicks(symbol: string, cb: (tick: Mt5Tick) => void): () => void {
    const symKey = this.symbolKey(symbol);
    let set = this.tickListeners.get(symKey);
    if (!set) {
      set = new Set();
      this.tickListeners.set(symKey, set);
    }
    set.add(cb);
    const current = this.latestTickBySymbol.get(symKey);
    if (current) {
      cb(current);
    }
    return () => {
      set?.delete(cb);
      if (set && set.size === 0) {
        this.tickListeners.delete(symKey);
      }
    };
  }

  onHistoryExhausted(cb: (info: { symbol: string; timeframe: string }) => void): () => void {
    this.exhaustedListeners.add(cb);
    return () => {
      this.exhaustedListeners.delete(cb);
    };
  }

  constructor(options: Mt5ProviderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.onBarsFetched = options.onBarsFetched;
  }

  setOnBarsFetched(handler?: (meta: Mt5FetchMeta) => void): void {
    this.onBarsFetched = handler;
  }

  info(): ProviderInfo {
    return {
      name: 'mt5',
      displayName: 'MetaTrader 5',
      requiresApiKey: false,
      supportedTimeframes: MT5_SUPPORTED_TIMEFRAMES,
      capabilities: {
        enumerate: true,
        stream: true,
        symbolInfo: true,
      },
    };
  }

  async listSymbols(): Promise<SymbolDescriptor[]> {
    if (this.cachedSymbols !== null) {
      return this.cachedSymbols;
    }
    if (this.inflightSymbols !== null) {
      return this.inflightSymbols;
    }

    this.inflightSymbols = (async () => {
      const resp = await fetch(`${this.baseUrl}/api/mt5/symbols?only_visible=false&limit=2000`);
      if (!resp.ok) {
        throw new Error(`MT5 symbols request failed (${resp.status})`);
      }
      const data = (await resp.json()) as { symbols?: BackendSymbolItem[] };
      const mapped: SymbolDescriptor[] = (data.symbols ?? []).map((s) => ({
        ticker: s.ticker,
        description: s.description || s.name || s.ticker,
        group: s.group,
        type: s.group,
        provider: 'mt5',
      }));
      this.cachedSymbols = mapped;
      return mapped;
    })();

    try {
      return await this.inflightSymbols;
    } finally {
      this.inflightSymbols = null;
    }
  }

  async getSymbolInfo(ticker: string): Promise<SymbolInfo | undefined> {
    const clean = stripPrefix(ticker);
    if (!clean) {
      return undefined;
    }

    const resp = await fetch(
      `${this.baseUrl}/api/mt5/symbol-info?symbol=${encodeURIComponent(clean)}`,
    );
    if (resp.status === 404) {
      return undefined;
    }
    if (!resp.ok) {
      throw new Error(`MT5 symbol-info request failed (${resp.status})`);
    }
    const data = (await resp.json()) as BackendSymbolInfoResponse;
    if (typeof data.bid === 'number' && typeof data.ask === 'number') {
      this.emitTick(clean, {
        symbol: clean,
        bid: data.bid,
        ask: data.ask,
        spread_points: data.spread_points ?? data.spread ?? 0,
        spread_price: data.spread_price ?? Math.max(0, data.ask - data.bid),
        digits: data.digits ?? 5,
        time_ms: data.time_ms ?? Date.now(),
      });
    }

    return {
      ticker: clean,
      timezone: 'Etc/UTC',
      timeframes: {
        finest: '1T',
        default: '60',
        list: MT5_SUPPORTED_TIMEFRAMES,
      },
      volume: true,
      ohlc: true,
      pipsize: data.pipsize,
    };
  }

  async getBars(ticker: string, timeframe: string, range: BarRange): Promise<OHLCV[]> {
    const clean = stripPrefix(ticker);
    if (!clean) {
      return [];
    }

    const limit = Math.max(1, Math.min(Math.floor(range.limit ?? 3000), 5000));
    const params = new URLSearchParams({
      symbol: clean,
      timeframe,
      limit: String(limit),
    });

    const toMs = range.to !== undefined && Number.isFinite(range.to) ? Math.floor(range.to) : undefined;
    const fromMs =
      range.from !== undefined && Number.isFinite(range.from) ? Math.floor(range.from) : undefined;

    if (toMs !== undefined) {
      params.set('to_ms', String(toMs));
    }
    if (fromMs !== undefined) {
      params.set('from_ms', String(fromMs));
    }

    const resp = await fetch(`${this.baseUrl}/api/mt5/bars?${params.toString()}`);
    if (!resp.ok) {
      throw new Error(`MT5 bars request failed (${resp.status}) for ${clean} ${timeframe}`);
    }
    const headerHasMore = resp.headers.get('X-MT5-Has-More');
    const payload = (await resp.json()) as BackendBarsResponse;

    const deduped = new Map<string, Mt5Bar>();
    for (const bar of payload.bars ?? []) {
      if (Number.isFinite(bar.time)) {
        deduped.set(this.barIdentityKey(bar), bar);
      }
    }
    const sorted = Array.from(deduped.values()).sort(
      (a, b) => a.time - b.time || (a.seq ?? 0) - (b.seq ?? 0),
    );
    this.mergeBars(clean, timeframe, sorted);

    const hasMore =
      headerHasMore !== null
        ? headerHasMore.toLowerCase() !== 'false'
        : payload.has_more ?? sorted.length > 0;
    this.hasMoreByMarket.set(this.cacheKey(clean, timeframe), hasMore);

    if (!hasMore && toMs !== undefined) {
      for (const cb of this.exhaustedListeners) {
        cb({ symbol: clean, timeframe });
      }
    }

    if (
      typeof payload.bid === 'number' &&
      typeof payload.ask === 'number' &&
      payload.bid > 0 &&
      payload.ask > 0
    ) {
      const existing = this.getLatestTick(clean);
      this.emitTick(clean, {
        symbol: clean,
        bid: payload.bid,
        ask: Math.max(payload.ask, payload.bid),
        spread_points: payload.spread_points ?? existing?.spread_points ?? 0,
        spread_price: payload.spread_price ?? Math.max(0, payload.ask - payload.bid),
        digits: payload.digits ?? existing?.digits ?? 5,
        time_ms: Date.now(),
      });
    }

    this.onBarsFetched?.({
      symbol: clean,
      timeframe,
      count: sorted.length,
      toMs,
      earliestMs: sorted[0]?.time,
      latestMs: sorted[sorted.length - 1]?.time,
      hasMore,
    });

    return sorted;
  }

  async getHistoricalTicks(
    ticker: string,
    fromMs: number,
    toMs: number,
    options?: { maxTicks?: number; signal?: AbortSignal },
  ): Promise<Mt5HistoricalTicksResult> {
    const clean = stripPrefix(ticker);
    const from = Math.floor(fromMs);
    const to = Math.floor(toMs);
    const maxTicks = Math.max(1, Math.min(Math.floor(options?.maxTicks ?? 20_000), 100_000));
    if (!clean || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
      return { symbol: clean, from_ms: from, to_ms: to, ticks: [], count: 0, total_raw: 0 };
    }

    const cacheKey = `${clean.toUpperCase()}|${from}|${to}|${maxTicks}`;
    const cached = this.historicalTickCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const params = new URLSearchParams({
      symbol: clean,
      from_ms: String(from),
      to_ms: String(to),
      max_ticks: String(maxTicks),
    });

    const resp = await fetch(`${this.baseUrl}/api/mt5/ticks?${params.toString()}`, {
      signal: options?.signal,
    });
    if (!resp.ok) {
      throw new Error(`MT5 ticks request failed (${resp.status}) for ${clean}`);
    }
    const payload = (await resp.json()) as Mt5HistoricalTicksResult;
    const normalized: Mt5HistoricalTicksResult = {
      symbol: payload.symbol ?? clean,
      from_ms: payload.from_ms ?? from,
      to_ms: payload.to_ms ?? to,
      ticks: Array.isArray(payload.ticks) ? payload.ticks : [],
      count: payload.count ?? (Array.isArray(payload.ticks) ? payload.ticks.length : 0),
      total_raw: payload.total_raw ?? payload.count ?? 0,
    };

    this.historicalTickCache.set(cacheKey, normalized);
    if (this.historicalTickCache.size > 120) {
      const oldestKey = this.historicalTickCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.historicalTickCache.delete(oldestKey);
      }
    }
    return normalized;
  }

  subscribe(ticker: string, timeframe: string, onBar: (bar: OHLCV) => void): () => void {
    const clean = stripPrefix(ticker);
    if (!clean) {
      return () => undefined;
    }

    let closed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let backoffMs = 500;

    const connect = () => {
      if (closed) {
        return;
      }
      const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const host = this.baseUrl ? new URL(this.baseUrl).host : window.location.host;
      const url = `${wsProtocol}//${host}/ws/mt5/stream?symbol=${encodeURIComponent(
        clean,
      )}&timeframe=${encodeURIComponent(timeframe)}`;

      const ws = new WebSocket(url);
      socket = ws;

      ws.onopen = () => {
        backoffMs = 500;
      };

      ws.onmessage = (event: MessageEvent<string>) => {
        if (closed) {
          return;
        }
        try {
          const msg = JSON.parse(event.data) as WsStreamMessage;
          if (msg.type === 'bar' && msg.bar && Number.isFinite(msg.bar.time)) {
            this.mergeBars(clean, timeframe, [msg.bar]);
            onBar(msg.bar);
          } else if (
            msg.type === 'tick' &&
            typeof msg.bid === 'number' &&
            typeof msg.ask === 'number'
          ) {
            this.emitTick(clean, {
              symbol: clean,
              bid: msg.bid,
              ask: msg.ask,
              spread_points: msg.spread_points ?? 0,
              spread_price: msg.spread_price ?? Math.max(0, msg.ask - msg.bid),
              digits: msg.digits ?? 5,
              time_ms: msg.time_ms ?? Date.now(),
            });
          }
        } catch {
          // Ignore malformed frame or heartbeat messages
        }
      };

      ws.onclose = () => {
        if (closed) {
          return;
        }
        const delay = backoffMs;
        backoffMs = Math.min(5000, backoffMs * 2);
        reconnectTimer = window.setTimeout(connect, delay);
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (socket !== null) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        socket.close();
        socket = null;
      }
    };
  }
}
