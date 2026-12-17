import type { ConnectionStatus } from '../types';
import { reconnectDelay } from './validation';

export type ServerEvent = Record<string, unknown> & { type: string };
export type WebSocketLike = Pick<WebSocket, 'send' | 'close' | 'readyState'> & {
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
};

interface SocketOptions {
  url: string;
  token: string;
  onStatus: (status: ConnectionStatus) => void;
  onEvent: (event: ServerEvent) => void;
  createSocket?: (url: string) => WebSocketLike;
  heartbeatMs?: number;
}

const SOCKET_OPEN = 1;
const SOCKET_CONNECTING = 0;

export class SocketClient {
  private readonly options: SocketOptions;
  private socket: WebSocketLike | null = null;
  private stopped = true;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private status: ConnectionStatus = 'offline';

  constructor(options: SocketOptions) { this.options = options; }

  private setStatus(status: ConnectionStatus): void {
    this.status = status;
    this.options.onStatus(status);
  }

  connect(): void {
    this.stopped = false;
    this.clearReconnect();
    if (this.socket && (this.socket.readyState === SOCKET_OPEN || this.socket.readyState === SOCKET_CONNECTING)) return;
    this.open();
  }

  retryNow(): void {
    if (this.stopped) return;
    this.clearReconnect();
    this.attempt = 0;
    if (this.socket) {
      this.socket.onclose = null; this.socket.onerror = null; this.socket.onmessage = null;
      try { this.socket.close(); } catch { /* already closed */ }
      this.socket = null;
    }
    this.open();
  }

  stop(): void {
    this.stopped = true;
    this.clearReconnect();
    this.stopHeartbeat();
    if (this.socket) {
      this.socket.onclose = null; this.socket.onerror = null; this.socket.onmessage = null;
      try { this.socket.close(); } catch { /* already closed */ }
      this.socket = null;
    }
    this.setStatus('offline');
  }

  send(payload: Record<string, unknown>): boolean {
    if (!this.socket || this.socket.readyState !== SOCKET_OPEN || this.status !== 'online') return false;
    try { this.socket.send(JSON.stringify(payload)); return true; } catch { return false; }
  }

  isOnline(): boolean { return this.status === 'online'; }

  private open(): void {
    if (this.stopped) return;
    this.setStatus(this.attempt > 0 ? 'reconnecting' : 'connecting');
    let socket: WebSocketLike;
    try {
      socket = this.options.createSocket ? this.options.createSocket(this.options.url) : new WebSocket(this.options.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket || this.stopped) return;
      this.setStatus('authenticating');
      try { socket.send(JSON.stringify({ type: 'auth', token: this.options.token })); } catch { this.handleDrop(socket); }
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket || this.stopped) return;
      let parsed: ServerEvent;
      try { parsed = JSON.parse(String(event.data)) as ServerEvent; } catch { return; }
      if (!parsed || typeof parsed.type !== 'string') return;
      if (parsed.type === 'auth.ok') {
        this.attempt = 0;
        this.setStatus('online');
        this.startHeartbeat();
      }
      this.options.onEvent(parsed);
    };
    socket.onerror = () => { this.handleDrop(socket); };
    socket.onclose = () => { this.handleDrop(socket); };
  }

  private handleDrop(socket: WebSocketLike): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.stopHeartbeat();
    if (this.stopped) return;
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = reconnectDelay(this.attempt);
    this.attempt += 1;
    this.setStatus('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      this.send({ type: 'ping', nonce: `hb-${Date.now()}` });
    }, this.options.heartbeatMs ?? 25000);
  }

  private stopHeartbeat(): void {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }
}

export function websocketUrl(baseUrl: string): string {
  return `${baseUrl.replace(/^http/, 'ws').replace(/\/+$/, '')}/api/v1/ws`;
}
