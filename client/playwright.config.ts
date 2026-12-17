import { defineConfig } from '@playwright/test';

/**
 * Desktop E2E talks to a real Coco-IM server. Point COCO_E2E_SERVER_URL at
 * an already running backend (see README); the test creates throwaway users.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  outputDir: 'test-results',
  use: { trace: 'off', screenshot: 'off' },
});
