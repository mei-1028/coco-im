#!/usr/bin/env node
// M2 system design baseline automated consistency check. No external dependencies.
import { readFileSync } from 'node:fs';

const read = (name) => readFileSync(new URL(`../docs/${name}`, import.meta.url), 'utf8');
const req = read('REQUIREMENTS.md');
const design = read('DESIGN.md');
const errors = [];
const assert = (ok, msg) => { if (!ok) errors.push(msg); };

const headings = [
  '## 1. 设计目标与边界', '## 2. 总体架构', '## 3. 技术选型与论证',
  '## 4. 数据模型', '## 5. 接口通用约定', '## 6. REST API',
  '## 7. WebSocket 协议', '## 8. 核心流程与一致性', '## 9. 安全设计',
  '## 10. 可靠性、可观测性与部署', '## 11. Electron 客户端设计',
  '## 12. 实施与验证映射', '## 13. 需求追踪（设计覆盖）', '## 14. 决策记录（ADR）',
];
for (const h of headings) assert(design.includes(h), `missing design section: ${h}`);
assert(design.includes('```mermaid') && design.includes('flowchart LR') && design.includes('erDiagram'), 'architecture/ER diagrams missing');
assert(design.includes('ADR-001') && design.includes('ADR-015'), 'ADR range incomplete');

// Every formal requirement row in the SRS must be explicitly covered by the design trace table.
const formalIds = [...new Set([...req.matchAll(/^\| ((?:FR|NFR)-[A-Z]+(?:-[A-Z]+)?-\d{2}) \|/gm)].map(m => m[1]))];
assert(formalIds.length === 62, `expected 62 unique formal requirements, got ${formalIds.length}`);
const missing = formalIds.filter(id => !new RegExp(`\\b${id}\\b`).test(design));
assert(missing.length === 0, `requirements missing from design: ${missing.join(', ')}`);

const adrs = [...design.matchAll(/^\| (ADR-\d{3}) \|/gm)].map(m => m[1]);
assert(adrs.length === 15 && new Set(adrs).size === 15, `expected 15 unique ADRs, got ${adrs.length}`);
const expectedAdr = Array.from({ length: 15 }, (_, i) => `ADR-${String(i + 1).padStart(3, '0')}`);
assert(expectedAdr.every(id => adrs.includes(id)), 'ADR sequence has gaps');

const tables = ['users', 'friend_requests', 'friendships', 'conversations', 'conversation_members', 'messages', 'outbox_events', 'processed_events', 'message_projections'];
for (const t of tables) assert(design.includes(`\`${t}\``), `data table not designed: ${t}`);
const routes = [
  'POST /api/v1/auth/register', 'POST /api/v1/auth/login', 'GET /api/v1/me', 'PATCH /api/v1/me',
  'POST /api/v1/friend-requests', 'GET /api/v1/friends', 'POST /api/v1/groups',
  'GET /api/v1/conversations', 'POST /api/v1/conversations/<id>/messages',
  'GET /api/v1/conversations/<id>/messages', 'GET /api/v1/presence', 'GET /health/live', 'GET /health/ready',
];
for (const r of routes) assert(design.includes(r), `route contract missing: ${r}`);
const wsEvents = ['auth', 'ping', 'pong', 'message.send', 'conversation.read', 'auth.ok', 'message.ack', 'message.created', 'friend.request', 'friend.accepted', 'conversation.updated', 'conversation.removed', 'error'];
for (const e of wsEvents) assert(design.includes(`\`${e}\``), `websocket message not documented: ${e}`);
const invariants = ['Argon2', 'HS256', '4001', 'Outbox', 'FOR UPDATE', 'left_at', 'joined_seq', 'last_read_seq', 'coco.events', 'coco.message.events', 'client_msg_id'];
for (const term of invariants) assert(design.toLowerCase().includes(term.toLowerCase()), `key design term missing: ${term}`);
assert(!design.includes('{{') && !design.includes('}}'), 'unresolved template token in design');

const summary = {
  check: 'M2 system design baseline',
  sections: headings.length,
  requirementsCovered: formalIds.length,
  adrs: adrs.length,
  designedTables: tables.length,
  restRoutesChecked: routes.length,
  wsMessagesChecked: wsEvents.length,
  mermaidDiagrams: (design.match(/```mermaid/g) || []).length,
  lines: design.split('\n').length,
};
console.log(JSON.stringify(summary, null, 2));
if (errors.length) { console.error('FAIL:\n- ' + errors.join('\n- ')); process.exit(1); }
console.log('PASS: design sections, diagrams, requirements traceability, API/WS contract, data tables and ADRs verified.');
