import { defineConfig } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.P2PFT_E2E_PORT || 18181);
const baseURL = `http://127.0.0.1:${port}`;
// Test-only secret; never use this value outside automated tests.
const testSecret = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

export default defineConfig({
  testDir: './tests',
  timeout: 150_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL,
    headless: true,
    acceptDownloads: true,
    locale: 'en-US',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: './run-server.sh',
    url: `${baseURL}/healthz`,
    cwd: here,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      ...process.env,
      P2PFT_LISTEN: `127.0.0.1:${port}`,
      P2PFT_PUBLIC_ORIGINS: baseURL,
      P2PFT_SESSION_SECRET: testSecret,
      P2PFT_LEGAL_DIR: path.join(here, 'legal'),
    },
  },
});
