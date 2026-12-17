#!/usr/bin/env node
// M6 capacity probe for NFR-PERF-02 on a real running backend.
// Creates 200 real users, a 200-member group and 10,000 persisted/paginated messages.
// Usage: node scripts/capacity-test.mjs --report docs/reports/m6-capacity.json
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const base = (process.env.COCO_CAPACITY_URL || 'http://127.0.0.1:28080').replace(/\/$/, '');
const args = process.argv.slice(2);
const reportIndex = args.indexOf('--report');
const reportPath = reportIndex >= 0 ? args[reportIndex + 1] : null;
if (reportIndex >= 0 && !reportPath) throw new Error('--report requires a path');
const wsUrl = `${base.replace(/^http/, 'ws')}/api/v1/ws`;
const runId = randomUUID().slice(0, 8);
const password = `C!${randomBytes(18).toString('base64url')}`;
const USERS = 200;
const MESSAGES = 10000;
const BATCH = 200;
const round = (n) => Number(n.toFixed(2));
const report = {
  generated_at: new Date().toISOString(),
  target: base,
  run_id: runId,
  node: process.version,
  requirement: 'NFR-PERF-02: one group with 200 members; at least 10,000 messages in one conversation with bounded pagination',
  expected: { users: USERS, group_members: USERS, messages: MESSAGES, max_page_size: 200 },
  results: {},
  passed: false,
};

async function api(method, path, body, token) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

class AckSocket {
  constructor(token) {
    this.token = token;
    this.acks = [];
    this.waiters = [];
    this.ws = null;
    this.failure = null;
  }
  connect(timeoutMs = 10000) {
    return new Promise((resolveConnect, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      let authenticated = false;
      const timer = setTimeout(() => reject(new Error('WS auth timeout')), timeoutMs);
      const fail = (error) => {
        this.failure = error;
        if (!authenticated) { clearTimeout(timer); reject(error); }
        for (const waiter of this.waiters.splice(0)) { clearTimeout(waiter.timer); waiter.reject(error); }
      };
      ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', token: this.token })));
      ws.addEventListener('error', () => fail(new Error('WS transport error')));
      ws.addEventListener('close', (event) => { if (event.code !== 1000) fail(new Error(`WS closed with code ${event.code}`)); });
      ws.addEventListener('message', (event) => {
        let message;
        try { message = JSON.parse(String(event.data)); } catch { return; }
        if (message.type === 'auth.ok') {
          authenticated = true;
          clearTimeout(timer);
          resolveConnect();
        } else if (message.type === 'error') {
          fail(new Error(`WS error: ${message.code || message.error?.code || 'unknown'}`));
        } else if (message.type === 'message.ack') {
          this.acks.push(Number(message.message?.seq));
          this.wake();
        }
      });
    });
  }
  wake() {
    for (const waiter of [...this.waiters]) {
      if (this.acks.length >= waiter.count) {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
    }
  }
  waitForCount(count, timeoutMs = 30000) {
    if (this.failure) return Promise.reject(this.failure);
    if (this.acks.length >= count) return Promise.resolve();
    return new Promise((resolveWait, reject) => {
      const waiter = { count, resolve: resolveWait, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`ack timeout: wanted ${count}, received ${this.acks.length}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
  send(message) { this.ws.send(JSON.stringify(message)); }
  close() { this.ws?.close(); }
}

let socket;
const startedAt = performance.now();
try {
  const users = [];
  const registerStart = performance.now();
  for (let i = 0; i < USERS; i++) {
    const username = `cap_${runId}_${i}`;
    const result = await api('POST', '/api/v1/auth/register', { username, password, display_name: `容量用户${i}` });
    users.push({ username, token: result.token, id: result.user.id });
    if ((i + 1) % 50 === 0) console.error(`registered ${i + 1}/${USERS} users`);
  }
  report.results.registration = { users: users.length, elapsed_ms: round(performance.now() - registerStart) };
  const owner = users[0];
  const groupStart = performance.now();
  const group = await api('POST', '/api/v1/groups', {
    name: `容量验证群 ${runId}`,
    member_ids: users.slice(1).map((user) => user.id),
  }, owner.token);
  const groupId = group.id;
  const readback = await api('GET', `/api/v1/conversations/${groupId}/members`, undefined, owner.token);
  const memberCount = readback.items?.length ?? 0;
  if (!groupId || memberCount !== USERS) throw new Error(`group member count was ${memberCount}, expected ${USERS}`);
  report.results.group = { members_read_back: memberCount, owner_is_first_user: readback.items.some((m) => m.id === owner.id && m.role === 'owner'), create_elapsed_ms: round(performance.now() - groupStart) };

  const baseline = await api('GET', '/health/ready');
  report.results.async_baseline = baseline.async;
  socket = new AckSocket(owner.token);
  await socket.connect();
  const sendStart = performance.now();
  for (let start = 0; start < MESSAGES; start += BATCH) {
    const end = Math.min(MESSAGES, start + BATCH);
    for (let i = start; i < end; i++) {
      socket.send({ type: 'message.send', conversation_id: groupId, client_msg_id: randomUUID(), content: `容量样本 ${i} · ${runId}` });
    }
    await socket.waitForCount(end);
    if (end % 1000 === 0) console.error(`acked ${end}/${MESSAGES} messages`);
  }
  const sendElapsed = performance.now() - sendStart;
  const seqCount = socket.acks.length;
  const strictlyIncreasing = socket.acks.every((seq, index) => seq === index + 1);
  if (seqCount !== MESSAGES || !strictlyIncreasing) throw new Error(`ack sequence mismatch: count=${seqCount}, consecutive=${strictlyIncreasing}`);
  report.results.burst_send = { messages_acked: seqCount, consecutive_seq_1_to_10000: strictlyIncreasing, elapsed_ms: round(sendElapsed), average_ms_per_message: round(sendElapsed / MESSAGES) };
  socket.close();

  const reader = users[1];
  const page = async (query) => {
    const result = await api('GET', `/api/v1/conversations/${groupId}/messages?${query}`, undefined, reader.token);
    if (!Array.isArray(result.items) || result.items.length > 200) throw new Error(`invalid page for ${query}`);
    return result;
  };

  const pageStart = performance.now();
  const backwardSeqs = [];
  let cursor = null;
  let backwardRequests = 0;
  let maxPage = 0;
  do {
    const query = cursor === null ? 'limit=200' : `before_seq=${cursor}&limit=200`;
    const result = await page(query);
    backwardRequests += 1;
    maxPage = Math.max(maxPage, result.items.length);
    const seqs = result.items.map((item) => Number(item.seq));
    if (!seqs.every((seq, i) => i === 0 || seq > seqs[i - 1])) throw new Error('backward page was not ascending');
    backwardSeqs.unshift(...seqs);
    if (result.has_more) {
      if (result.next_before_seq === null || (cursor !== null && result.next_before_seq >= cursor)) throw new Error('backward cursor did not advance');
      cursor = result.next_before_seq;
    } else {
      cursor = null;
    }
  } while (cursor !== null);
  const backwardOk = backwardSeqs.length === MESSAGES && backwardSeqs.every((seq, i) => seq === i + 1);

  const forwardSeqs = [];
  let after = 0;
  let forwardRequests = 0;
  for (;;) {
    const result = await page(`after_seq=${after}&limit=200`);
    forwardRequests += 1;
    maxPage = Math.max(maxPage, result.items.length);
    const seqs = result.items.map((item) => Number(item.seq));
    if (!seqs.every((seq, i) => i === 0 || seq > seqs[i - 1])) throw new Error('forward page was not ascending');
    forwardSeqs.push(...seqs);
    if (!result.has_more) break;
    if (result.next_after_seq === null || result.next_after_seq <= after) throw new Error('forward cursor did not advance');
    after = result.next_after_seq;
  }
  const forwardOk = forwardSeqs.length === MESSAGES && forwardSeqs.every((seq, i) => seq === i + 1);
  report.results.history_pagination = {
    read_as_non_owner_member: true,
    backward_pages: backwardRequests,
    forward_pages: forwardRequests,
    unique_messages_backward: new Set(backwardSeqs).size,
    unique_messages_forward: new Set(forwardSeqs).size,
    backward_complete_and_ordered: backwardOk,
    forward_complete_and_ordered: forwardOk,
    max_page_size_observed: maxPage,
    max_page_size_allowed: 200,
    pagination_elapsed_ms: round(performance.now() - pageStart),
  };

  const drainStart = performance.now();
  let health;
  for (;;) {
    health = await api('GET', '/health/ready');
    const pending = health.async?.outbox_pending;
    const processedDelta = health.async?.processed - baseline.async.processed;
    if (pending === 0 && processedDelta >= MESSAGES) break;
    if (performance.now() - drainStart > 180000) throw new Error(`outbox did not drain within 180s: pending=${pending}, processedDelta=${processedDelta}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  const processedDelta = health.async.processed - baseline.async.processed;
  const publishedDelta = health.async.outbox_published - baseline.async.outbox_published;
  report.results.async_drain = {
    outbox_pending_after: health.async.outbox_pending,
    published_delta: publishedDelta,
    processed_delta: processedDelta,
    dependency_checks: health.checks,
    elapsed_until_drained_ms: round(performance.now() - drainStart),
  };
  report.checks = {
    group_200_members: memberCount === 200 && report.results.group.owner_is_first_user,
    ten_thousand_acks_consecutive: seqCount === MESSAGES && strictlyIncreasing,
    backward_pagination_complete: backwardOk,
    forward_pagination_complete: forwardOk,
    bounded_page_size: maxPage > 0 && maxPage <= 200,
    async_events_fully_drained: health.async.outbox_pending === 0 && processedDelta >= MESSAGES && publishedDelta >= MESSAGES,
  };
  report.passed = Object.values(report.checks).every(Boolean);
  report.results.total_elapsed_ms = round(performance.now() - startedAt);
  console.log(JSON.stringify(report, null, 2));
  if (reportPath) {
    mkdirSync(dirname(resolve(reportPath)), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  if (!report.passed) process.exitCode = 1;
} finally {
  socket?.close();
}
