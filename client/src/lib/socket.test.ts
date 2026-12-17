import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionStatus } from '../types';
import { SocketClient, websocketUrl, type WebSocketLike } from './socket';

class FakeSocket implements WebSocketLike {
  readyState = 0;
  sent: string[] = [];
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onerror: WebSocketLike['onerror'] = null;
  onclose: WebSocketLike['onclose'] = null;
  closed = false;
  send(data: string) { this.sent.push(data); }
  close() { this.closed = true; this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(new Event('open')); }
  receive(payload: unknown) { this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent); }
  drop() { this.readyState = 3; this.onclose?.(new CloseEvent('close')); }
  fail() { this.onerror?.(new Event('error')); }
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup() {
  const sockets: FakeSocket[] = [];
  const statuses: ConnectionStatus[] = [];
  const events: Record<string, unknown>[] = [];
  const client = new SocketClient({
    url: 'ws://example.test/api/v1/ws', token: 'test-token', heartbeatMs: 25000,
    onStatus: (s) => statuses.push(s), onEvent: (e) => events.push(e),
    createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; },
  });
  return { client, sockets, statuses, events };
}

describe('SocketClient lifecycle and recovery', () => {
  it('builds a websocket URL from http(s) bases', () => {
    expect(websocketUrl('http://127.0.0.1:28080/')).toBe('ws://127.0.0.1:28080/api/v1/ws');
    expect(websocketUrl('https://chat.example.test')).toBe('wss://chat.example.test/api/v1/ws');
  });
  it('becomes online only after auth.ok and sends token only after transport opens', () => {
    const { client, sockets, statuses, events } = setup();
    client.connect();
    expect(statuses).toEqual(['connecting']);
    expect(client.isOnline()).toBe(false);
    expect(client.send({ type: 'message.send' })).toBe(false);
    sockets[0].open();
    expect(statuses).toEqual(['connecting', 'authenticating']);
    expect(JSON.parse(sockets[0].sent[0])).toEqual({ type: 'auth', token: 'test-token' });
    expect(client.isOnline()).toBe(false);
    sockets[0].receive({ type: 'auth.ok', user: { id: 'u1' } });
    expect(statuses.at(-1)).toBe('online');
    expect(client.isOnline()).toBe(true);
    expect(events).toHaveLength(1);
    expect(client.send({ type: 'message.send' })).toBe(true);
    expect(JSON.parse(sockets[0].sent[1])).toEqual({ type: 'message.send' });
  });
  it('sends application heartbeat pings and parses only valid JSON frames', () => {
    const { client, sockets, events } = setup();
    client.connect(); sockets[0].open(); sockets[0].receive({ type: 'auth.ok' });
    vi.advanceTimersByTime(25000);
    const ping = JSON.parse(sockets[0].sent.at(-1)!);
    expect(ping.type).toBe('ping');
    expect(typeof ping.nonce).toBe('string');
    sockets[0].receive({ type: 'pong', nonce: ping.nonce });
    expect(events.at(-1)).toEqual({ type: 'pong', nonce: ping.nonce });
    sockets[0].onmessage?.({ data: 'not-json' } as MessageEvent);
    expect(events).toHaveLength(2);
  });
  it('reconnects exponentially, ignores stale sockets, and resets the attempt after recovery', () => {
    const { client, sockets, statuses } = setup();
    client.connect(); sockets[0].open(); sockets[0].receive({ type: 'auth.ok' });
    sockets[0].drop();
    expect(statuses.at(-1)).toBe('reconnecting');
    vi.advanceTimersByTime(499); expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1); expect(sockets).toHaveLength(2);
    sockets[0].receive({ type: 'auth.ok' }); // stale socket must be ignored
    expect(client.isOnline()).toBe(false);
    sockets[1].fail();
    vi.advanceTimersByTime(999); expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    sockets[2].open(); sockets[2].receive({ type: 'auth.ok' });
    expect(client.isOnline()).toBe(true);
    sockets[2].drop();
    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(4);
  });
  it('retries immediately on demand and stops timers on explicit stop', () => {
    const { client, sockets, statuses } = setup();
    client.connect(); sockets[0].fail(); vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(2);
    client.retryNow();
    expect(sockets).toHaveLength(3);
    expect(sockets[1].closed).toBe(true);
    sockets[2].open(); sockets[2].receive({ type: 'auth.ok' });
    client.stop();
    expect(client.isOnline()).toBe(false);
    expect(statuses.at(-1)).toBe('offline');
    expect(sockets[2].closed).toBe(true);
    vi.advanceTimersByTime(120000);
    expect(sockets).toHaveLength(3);
  });
});
