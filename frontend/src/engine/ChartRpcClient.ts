import { ActionDispatcher } from './ActionDispatcher.ts';

export type RpcConnectionState = 'disconnected' | 'connecting' | 'connected';

interface ChartActionEnvelope {
  type?: string;
  requestId?: string;
  action?: string;
  payload?: Record<string, unknown>;
}

export class ChartRpcClient {
  private readonly dispatcher: ActionDispatcher;
  private readonly onStateChange?: (state: RpcConnectionState) => void;
  private socket: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private closed = false;
  private backoffMs = 500;
  private focusBound = false;

  private readonly handleFocusSignal = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      return;
    }
    this.sendFocus();
  };

  private sendFocus(): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ type: 'focus' }));
    }
  }

  private bindFocusListeners(): void {
    if (this.focusBound || typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }
    this.focusBound = true;
    window.addEventListener('focus', this.handleFocusSignal);
    document.addEventListener('visibilitychange', this.handleFocusSignal);
  }

  private unbindFocusListeners(): void {
    if (!this.focusBound || typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }
    this.focusBound = false;
    window.removeEventListener('focus', this.handleFocusSignal);
    document.removeEventListener('visibilitychange', this.handleFocusSignal);
  }

  constructor(
    dispatcher: ActionDispatcher,
    onStateChange?: (state: RpcConnectionState) => void,
  ) {
    this.dispatcher = dispatcher;
    this.onStateChange = onStateChange;
  }

  connect(): void {
    this.closed = false;
    this.bindFocusListeners();
    this.openSocket();
  }

  claimFocus(): void {
    this.sendFocus();
  }

  private openSocket(): void {
    if (this.closed) {
      return;
    }
    this.onStateChange?.('connecting');
    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${wsProtocol}//${window.location.host}/ws/chart/rpc`;
    const ws = new WebSocket(url);
    this.socket = ws;

    ws.onopen = () => {
      if (this.closed) {
        ws.close();
        return;
      }
      this.backoffMs = 500;
      this.onStateChange?.('connected');
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        this.sendFocus();
      }
    };

    ws.onmessage = (event: MessageEvent<string>) => {
      if (this.closed) {
        return;
      }
      void this.handleFrame(event.data, ws);
    };

    ws.onclose = () => {
      if (this.socket === ws) {
        this.socket = null;
      }
      if (this.closed) {
        this.onStateChange?.('disconnected');
        return;
      }
      this.onStateChange?.('disconnected');
      const delay = this.backoffMs;
      this.backoffMs = Math.min(5000, this.backoffMs * 2);
      this.reconnectTimer = window.setTimeout(() => this.openSocket(), delay);
    };

    ws.onerror = () => {
      ws.close();
    };
  }

  private async handleFrame(raw: string, ws: WebSocket): Promise<void> {
    let msg: ChartActionEnvelope;
    try {
      msg = JSON.parse(raw) as ChartActionEnvelope;
    } catch {
      return;
    }

    if (msg.type !== 'chart_action' || !msg.requestId || !msg.action) {
      return;
    }

    const result = await this.dispatcher.dispatch(msg.action, msg.payload ?? {});
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'action_result',
          requestId: msg.requestId,
          ok: result.ok,
          data: result.data ?? null,
          error: result.error ?? null,
        }),
      );
    }
  }

  disconnect(): void {
    this.closed = true;
    this.unbindFocusListeners();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket !== null) {
      this.socket.onopen = null;
      this.socket.onmessage = null;
      this.socket.onclose = null;
      this.socket.onerror = null;
      this.socket.close();
      this.socket = null;
    }
    this.onStateChange?.('disconnected');
  }
}
