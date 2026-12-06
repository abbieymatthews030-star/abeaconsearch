import { defineConfig, devices } from '@playwright/test';

const PORT = 7811;

/**
 * E2E runs against the production build with live web providers disabled, so
 * the suite is deterministic and never touches third-party search APIs.
 * Set PLAYWRIGHT_CHANNEL=msedge to reuse an installed browser locally;
 * CI installs the bundled Chromium instead.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  expect: { timeout: 8_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    headless: true,
    trace: 'retain-on-failure',
    ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'node dist/server/index.js',
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      BEACON_PORT: String(PORT),
      BEACON_HOST: '127.0.0.1',
      BEACON_DATA_DIR: './.tmp-e2e',
      BEACON_KEYLESS_WEB_SEARCH: '0',
      BEACON_TOR_ENABLED: 'false',
      BEACON_ANSWER_ENABLED: '0',
      BEACON_RATE_LIMIT_MAX: '0',
      BEACON_LOG_LEVEL: 'silent',
    },
  },
});
