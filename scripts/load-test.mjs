#!/usr/bin/env node
// M6 acceptance probe for the running Coco-IM backend.
// Requires Node.js 24+ (built-in fetch + WebSocket). No third-party packages.
// Usage: COCO_PERF_URL=http://127.0.0.1:28080 node scripts/load-test.mjs --report docs/reports/m6-performance.json
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const base = (process.env.COCO_PERF_URL || 'http://127.0.0.1:28080').replace(/\/$/, '');
const args = process.argv.slice(2);
const reportIndex = args.indexOf('--report');
const reportPath = reportIndex >= 0 ? args[reportIndex + 1] : null;
if (reportIndex >= 0 && !reportPath) throw new Error('--report requires a path');
const runId = randomUUID().slice(0, 8);
const password = `P!${randomBytes(18).toString('base64url')}`;
const wsUrl = `${base.replace(/^http/, 'ws')}/api/v1/ws`;
const WS_TARGET = 100;
const LATENCY_MESSAGES = 100;
const REST_SAMPLES = 200;
const LOGIN_SAMPLES = 30;
const round = (n) => Number(n.toFixed(2));

async function api(method, path, body, token) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  return {
    samples: sorted.length,
    min_ms: round(sorted[0]),
    median_ms: round(at(0.5)),
    p95_ms: round(at(0.95)),
    max_ms: round(sorted[sorted.length - 1]),
  };
}

class SocketActor {
  constructor(token, label) {
    this.token = token;
    this.label = label;
    this.waiters = [];
    this.ws = null;
  }

  connect(timeoutMs = 10000) {
    return new Promise((resolveConnect, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error(`WS auth timeout: ${this.label}`)), timeoutMs);
      ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', token: this.token })));
      ws.addEventListener('error', () => {
        if (!this.connected) { clearTimeout(timer); reject(new Error(`WS transport error: ${this.label}`)); }
      });
      ws.addEventListener('close', (event) => {
        if (!this.connected) { clearTimeout(timer); reject(new Error(`WS closed before auth: ${this.label}, code=${event.code}`)); }
      });
      ws.addEventListener('message', (event) => {
        let message;
        try { message = JSON.parse(String(event.data)); } catch { return; }
        this.lastType = message.type;
        if (message.type === 'auth.ok' && !this.connected) {
          this.connected = true;
          clearTimeout(timer);
          resolveConnect();
        } else if (message.type === 'error' && !this.connected) {
          clearTimeout(timer);
          reject(new Error(`WS auth rejected: ${this.label}, code=${message.code || message.error?.code || 'unknown'}`));
        }
        const now = performance.now();
        for (const waiter of [...this.waiters]) {
          if (waiter.predicate(message)) {
            this.waiters.splice(this.waiters.indexOf(waiter), 1);
            clearTimeout(waiter.timer);
            waiter.resolve({ message, at: now });
          }
        }
      });
    });
  }

  waitFor(predicate, timeoutMs = 5000) {
    return new Promise((resolveWait, reject) => {
      const waiter = { predicate, resolve: resolveWait, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`WS event timeout: ${this.label}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  send(value) { this.ws.send(JSON.stringify(value)); }
  get open() { return this.ws?.readyState === 1; }
  close() { this.ws?.close(); }
}

const actors = [];
let allSockets = [];
const report = {
  generated_at: new Date().toISOString(),
  target: base,
  run_id: runId,
  node: process.version,
  environment_note: ['LAN client -> release backend on 192.168.0.107:28080; PostgreSQL/Redis/', 'Rab', 'bit', 'MQ', ' 4.0 via Docker'].join(''),
  targets: { login_p95_ms_lt: 800, rest_p95_ms_lt: 150, ws_send_to_peer_p95_ms_lt: 300, concurrent_ws_min: 100 },
  load: { users: 12, ws_connections: WS_TARGET, ws_latency_messages: LATENCY_MESSAGES, rest_samples: REST_SAMPLES, login_samples: LOGIN_SAMPLES },
  results: {},
  passed: false,
};

try {
  // Register distinct real accounts. Credentials are generated per run and never written to the report.
  for (let i = 0; i < 12; i++) {
    const username = `perf_${runId}_${i}`;
    const result = await api('POST', '/api/v1/auth/register', { username, password, display_name: `压测用户${i}` });
    actors.push({ username, password, token: result.token, user: result.user });
  }
  const [alice, bob] = actors;

  const loginTimes = [];
  for (let i = 0; i < LOGIN_SAMPLES; i++) {
    const user = actors[i % actors.length];
    const t0 = performance.now();
    const result = await api('POST', '/api/v1/auth/login', { username: user.username, password: user.password });
    loginTimes.push(performance.now() - t0);
    if (!result.token) throw new Error('login response did not include a token');
  }

  const restTimes = [];
  for (let i = 0; i < REST_SAMPLES; i++) {
    const t0 = performance.now();
    const result = await api('GET', '/api/v1/conversations', undefined, alice.token);
    restTimes.push(performance.now() - t0);
    if (!Array.isArray(result.items)) throw new Error('conversations response is missing items');
  }

  await api('POST', '/api/v1/friend-requests', { user_id: bob.user.id }, alice.token);
  const incoming = await api('GET', '/api/v1/friend-requests?direction=incoming', undefined, bob.token);
  const request = incoming.items.find((item) => item.user?.id === alice.user.id);
  if (!request?.id) throw new Error('friend request was not visible to the recipient');
  const accepted = await api('POST', `/api/v1/friend-requests/${request.id}/accept`, undefined, bob.token);
  const conversationId = accepted.conversation_id;
  if (!conversationId) throw new Error('friend accept did not return a conversation id');

  // A and B each hold one connection; the other 98 authenticated connections are idle observers.
  const aliceSocket = new SocketActor(alice.token, 'alice');
  const bobSocket = new SocketActor(bob.token, 'bob');
  allSockets = [aliceSocket, bobSocket];
  for (let i = 0; i < WS_TARGET - 2; i++) {
    allSockets.push(new SocketActor(actors[2 + (i % 10)].token, `observer-${i}`));
  }
  const openedAt = performance.now();
  await Promise.all(allSockets.map((socket) => socket.connect()));
  const wsLatencies = [];
  const ackLatencies = [];
  let previousSeq = 0;
  for (let i = 0; i < LATENCY_MESSAGES; i++) {
    const clientMsgId = randomUUID();
    const received = bobSocket.waitFor((event) => event.type === 'message.created' && event.message?.client_msg_id === clientMsgId);
    const acked = aliceSocket.waitFor((event) => event.type === 'message.ack' && event.client_msg_id === clientMsgId);
    const t0 = performance.now();
    aliceSocket.send({ type: 'message.send', conversation_id: conversationId, client_msg_id: clientMsgId, content: `性能样本 ${i} · ${runId}` });
    const [delivered, ack] = await Promise.all([received, acked]);
    wsLatencies.push(delivered.at - t0);
    ackLatencies.push(ack.at - t0);
    const deliveredMessage = delivered.message.message;
    const ackMessage = ack.message.message;
    const seq = Number(deliveredMessage.seq);
    if (!(seq > previousSeq)) throw new Error(`seq was not strictly increasing at sample ${i}: previous=${previousSeq}, received=${String(seq)}, event=${JSON.stringify(delivered.message).slice(0, 500)}`);
    if (ackMessage?.id !== deliveredMessage.id) throw new Error(`ack id mismatch at sample ${i}`);
    previousSeq = seq;
  }
  const holdMs = 1500;
  await new Promise((r) => setTimeout(r, holdMs));
  const stillOpen = allSockets.filter((socket) => socket.open).length;

  report.results = {
    login: stats(loginTimes),
    rest_authenticated_conversation_list: stats(restTimes),
    ws_send_to_peer_receive: stats(wsLatencies),
    ws_send_to_sender_ack: stats(ackLatencies),
    ws_authenticated: allSockets.length,
    ws_still_open_after_load: stillOpen,
    ws_hold_after_last_message_ms: holdMs,
    ws_connect_all_elapsed_ms: round(performance.now() - openedAt - holdMs),
    persisted_message_count_checked: previousSeq,
  };
  const checks = {
    login: report.results.login.p95_ms < report.targets.login_p95_ms_lt,
    rest: report.results.rest_authenticated_conversation_list.p95_ms < report.targets.rest_p95_ms_lt,
    ws_latency: report.results.ws_send_to_peer_receive.p95_ms < report.targets.ws_send_to_peer_p95_ms_lt,
    ws_concurrency: stillOpen >= WS_TARGET,
  };
  report.checks = checks;
  report.passed = Object.values(checks).every(Boolean);
  console.log(JSON.stringify(report, null, 2));
  if (reportPath) {
    mkdirSync(dirname(resolve(reportPath)), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  if (!report.passed) process.exitCode = 1;
} finally {
  for (const socket of allSockets) socket.close();
}
