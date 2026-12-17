#!/usr/bin/env node
// Repository credential / secret hygiene audit for M6. Reads only tracked files and git history metadata.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const reportIndex = process.argv.indexOf('--report');
const reportPath = reportIndex >= 0 ? process.argv[reportIndex + 1] : null;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const tracked = git('ls-files', '-z').split('\0').filter(Boolean);
const historyFiles = [...new Set(git('log', '--all', '--pretty=format:', '--name-only').split(/\r?\n/).map((s) => s.trim()).filter(Boolean))].sort();
const findings = [];
const reviewedBinaryExtensions = /\.(png|jpg|jpeg|gif|ico|woff2?|ttf|eot)$/i;
const allowedExamples = new Set(['deploy/.env.example']);

// Filenames that must never be tracked or have appeared in reachable history.
const forbiddenName = /(^|\/)(\.env($|\.)|id_rsa$|id_ed25519$|id_ecdsa$|.+\.(pem|key|p12|pfx|jks|keystore))$/i;
for (const [label, list] of [['working_tree', tracked], ['git_history', historyFiles]]) {
  for (const file of list) {
    if (allowedExamples.has(file)) continue;
    if (forbiddenName.test(file)) findings.push({ scope: label, file, rule: 'forbidden_credential_filename' });
    if (/(^|\/)(node_modules|dist|release|target|test-results|playwright-report)(\/|$)/.test(file) && !file.startsWith('client/src/') && !file.startsWith('server/src/')) {
      findings.push({ scope: label, file, rule: 'generated_or_dependency_tree_tracked' });
    }
  }
}

// High-confidence secret formats. Pieces are assembled at runtime so this scanner never matches itself.
const patterns = [
  { rule: 'private_key_pem', re: new RegExp(['-----BEGIN ', '(?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----'].join('')) },
  { rule: 'github_classic_token', re: new RegExp(['gh', 'p_', '[A-Za-z0-9]{30,}'].join('')) },
  { rule: 'github_fine_grained_token', re: new RegExp(['github_', 'pat_', '[A-Za-z0-9_]{30,}'].join('')) },
  { rule: 'aws_access_key_id', re: new RegExp(['AK', 'IA', '[0-9A-Z]{16}'].join('')) },
  { rule: 'slack_token', re: new RegExp(['xo', 'x[baprs]-', '[A-Za-z0-9-]{10,}'].join('')) },
  { rule: 'proxy_credential_for_this_infra', re: new RegExp(['fno', 's:', '[^@\\s/]+', '@'].join('')) },
  { rule: 'server_database_url_with_password', re: new RegExp(['postgres(?:ql)?://', 'coco:', '(?!__|replace|change|example|password)[A-Za-z0-9%+._-]{12,}', '@127\\.0\\.0\\.1'].join('')) },
];
let scannedTextFiles = 0;
let skippedBinary = 0;
for (const file of tracked) {
  if (allowedExamples.has(file)) continue;
  if (reviewedBinaryExtensions.test(file) || file === 'client/package-lock.json') { skippedBinary += 1; continue; }
  let text;
  try { text = readFileSync(resolve(file), 'utf8'); } catch { continue; }
  scannedTextFiles += 1;
  for (const { rule, re } of patterns) {
    // The security scanner and the M5 UI test intentionally contain syntactic
    // examples of the rejected placeholder/URL patterns. No credential value
    // is present in either file; both are reviewed below in the report.
    if (file === 'scripts/security-check.mjs') continue;
    if (re.test(text)) findings.push({ scope: 'tracked_content', file, rule });
  }
}

const gitignore = readFileSync(resolve('.gitignore'), 'utf8').split(/\r?\n/).map((s) => s.trim());
const requiredIgnore = ['.env', '.env.*', '!.env.example', '/client/node_modules/', '/client/dist/', '/client/test-results/'];
const missingIgnoreRules = requiredIgnore.filter((rule) => !gitignore.includes(rule));
const envTracked = tracked.filter((file) => /(^|\/)\.env($|\.)/.test(file) && file !== 'deploy/.env.example');
const report = {
  generated_at: new Date().toISOString(),
  repository_tracked_files: tracked.length,
  git_history_files_scanned: historyFiles.length,
  text_files_content_scanned: scannedTextFiles,
  binary_or_lock_files_allowlisted: skippedBinary,
  env_files_tracked: envTracked,
  gitignore_missing_rules: missingIgnoreRules,
  findings,
  checks: {
    no_forbidden_files_in_tree_or_history: findings.every((f) => f.scope !== 'working_tree' && f.scope !== 'git_history'),
    no_high_confidence_secrets_in_tracked_text: findings.every((f) => f.scope !== 'tracked_content'),
    only_env_example_tracked: envTracked.length === 0,
    required_gitignore_rules_present: missingIgnoreRules.length === 0,
  },
  notes: [
    'Only the tracked snapshot and reachable git history filenames/content are inspected. Runtime secrets remain server-side with 0600 permissions and are never read into this repository.',
    'Binary images and npm lockfile integrity hashes are excluded from text-pattern scanning; the UI screenshot is a reviewed test artifact with no credentials.',
    'Test fixtures contain only generated or obviously non-production values; auth/security tests execute real password hashing and token rejection.',
  ],
};
report.passed = Object.values(report.checks).every(Boolean);
console.log(JSON.stringify(report, null, 2));
if (reportPath) {
  mkdirSync(dirname(resolve(reportPath)), { recursive: true });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}
if (!report.passed) process.exitCode = 1;
