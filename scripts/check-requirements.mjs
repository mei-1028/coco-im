#!/usr/bin/env node
// M1 requirements baseline automated check. No external dependencies.
import { readFileSync } from 'node:fs';

const file = new URL('../docs/REQUIREMENTS.md', import.meta.url);
const text = readFileSync(file, 'utf8');
const errors = [];
const assert = (ok, msg) => { if (!ok) errors.push(msg); };

const requiredHeadings = [
  '## 1. 引言与产品愿景', '## 2. 用户角色与权限', '## 3. 功能需求',
  '## 4. 非功能需求', '## 5. 关键用例', '## 6. 验收标准（Definition of Done）',
  '## 7. 范围边界与非目标', '## 8. 假设、约束与依赖', '## 9. 需求追踪与变更',
];
for (const h of requiredHeadings) assert(text.includes(h), `missing section: ${h}`);

const ids = [...text.matchAll(/\b(?:FR|NFR)-[A-Z]+(?:-[A-Z]+)?-\d{2}\b/g)].map(m => m[0]);
const unique = new Set(ids);
for (const prefix of ['FR-AUTH', 'FR-FRIEND', 'FR-CONV', 'FR-GROUP', 'FR-MSG', 'FR-RT', 'FR-ASYNC', 'FR-OPS', 'FR-UI', 'NFR-SEC', 'NFR-REL', 'NFR-PERF', 'NFR-USE', 'NFR-MAINT', 'NFR-OBS', 'NFR-PORT', 'NFR-COMPAT']) {
  assert(ids.some(id => id.startsWith(prefix + '-')), `missing requirement group ${prefix}`);
}
const frRows = [...text.matchAll(/^\| (FR-[A-Z]+(?:-[A-Z]+)?-\d{2}) \| P[012] \|/gm)];
assert(frRows.length >= 35, `expected >=35 formal FR rows, got ${frRows.length}`);
const nfrRows = [...text.matchAll(/^\| (NFR-[A-Z]+-\d{2}) \|/gm)];
assert(nfrRows.length >= 10, `expected >=10 formal NFR rows, got ${nfrRows.length}`);
assert(new Set(frRows.map(m => m[1])).size === frRows.length, 'duplicate FR row ID');
const acRows = [...text.matchAll(/^\| (AC-\d{2}) \|/gm)];
assert(acRows.length === 12, `expected 12 acceptance criteria, got ${acRows.length}`);
assert((text.match(/^### UC-\d{2} /gm) || []).length >= 8, 'expected at least 8 use cases');

const p0 = frRows.filter((_, i) => text.includes(`${frRows[i][1]} | P0`)).length;
assert(p0 >= 30, `expected >=30 P0 requirements, got ${p0}`);
assert(text.includes('RabbitMQ') && text.includes('Electron') && text.includes('PostgreSQL') && text.includes('Redis'), 'required technology terms missing');
assert(text.includes('非目标') && text.includes('端到端加密'), 'scope exclusions missing');
assert(!/\{\{[^}]+\}\}/.test(text.replaceAll('RabbitMQ', '')), 'unresolved template token in requirements');

// Every P0 functional ID must be referenced by at least one acceptance criterion or another section.
for (const [, id] of frRows) {
  const mentions = text.split(id).length - 1;
  assert(mentions >= 2, `requirement ${id} is not referenced by acceptance/traceability`);
}

const summary = { check: 'M1 requirements baseline', requirements: unique.size, formalFunctional: frRows.length, P0: p0, formalNonFunctional: new Set(nfrRows.map(m => m[1])).size, acceptanceCriteria: acRows.length, useCases: (text.match(/^### UC-\d{2} /gm) || []).length, lines: text.split('\n').length };
console.log(JSON.stringify(summary, null, 2));
if (errors.length) { console.error('FAIL:\n- ' + errors.join('\n- ')); process.exit(1); }
console.log('PASS: requirements structure, IDs, acceptance traceability and scope baseline verified.');
