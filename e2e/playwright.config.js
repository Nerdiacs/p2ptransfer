import { defineConfig } from '@playwright/test';
import { defaultWorkers, positiveIntFromEnv } from './settings.js';

const workers = positiveIntFromEnv('P2PTRANSFER_E2E_WORKERS', process.env.P2PTRANSFER_E2E_WORKERS, defaultWorkers);

export default defineConfig({
  testDir: './tests',
  timeout: 150_000,
  expect: { timeout: 20_000 },
  fullyParallel: true,
  workers,
  retries: 0,
  reporter: [['list']],
  use: {
    headless: true,
    acceptDownloads: true,
    locale: 'en-US',
    trace: 'retain-on-failure',
  },
});
