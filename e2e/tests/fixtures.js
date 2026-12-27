import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { test as base } from '@playwright/test';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultBasePort, positiveIntFromEnv } from '../settings.js';

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const e2eDir = path.resolve(testsDir, '..');
const serverScript = path.join(e2eDir, 'run-server.sh');
// Test-only secret; never use this value outside automated tests.
const testSecret = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const maxLogBytes = 32 * 1024;
const basePort = positiveIntFromEnv('P2PTRANSFER_E2E_PORT', process.env.P2PTRANSFER_E2E_PORT, defaultBasePort);

async function waitForExit(child, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      once(child, 'exit').then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch (err) {
    if (err.code === 'ESRCH') return;
    try {
      process.kill(pid, signal);
    } catch (fallbackErr) {
      if (fallbackErr.code !== 'ESRCH') throw fallbackErr;
    }
  }
}

function startRelay(port, baseURL, statsFile) {
  const logs = { text: '' };
  const capture = (chunk) => {
    logs.text += chunk.toString();
    if (logs.text.length > maxLogBytes) logs.text = logs.text.slice(-maxLogBytes);
  };
  const child = spawn(serverScript, [], {
    cwd: e2eDir,
    env: {
      ...process.env,
      P2PTRANSFER_LISTEN: `127.0.0.1:${port}`,
      P2PTRANSFER_PUBLIC_ORIGINS: baseURL,
      P2PTRANSFER_SESSION_SECRET: testSecret,
      P2PTRANSFER_LEGAL_DIR: path.join(e2eDir, 'legal'),
      P2PTRANSFER_STATS_FILE: statsFile,
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  const state = { exit: null, spawnError: null };
  child.once('error', (err) => { state.spawnError = err; });
  child.once('exit', (code, signal) => { state.exit = { code, signal }; });
  return { child, logs, state };
}

async function waitForRelay(baseURL, relay, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { exit, spawnError } = relay.state;
    if (spawnError) {
      throw new Error(`relay failed to spawn: ${spawnError.message}\n${relay.logs.text}`);
    }
    if (exit) {
      throw new Error(`relay exited before readiness (code=${exit.code}, signal=${exit.signal})\n${relay.logs.text}`);
    }
    try {
      const res = await fetch(`${baseURL}/healthz`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // The relay may still be compiling or starting.
    }
    await sleep(100);
  }
  throw new Error(`relay did not become ready at ${baseURL}/healthz within ${timeoutMs}ms\n${relay.logs.text}`);
}

async function stopRelay(relay) {
  const { child, logs } = relay;
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  signalGroup(child.pid, 'SIGTERM');
  if (await waitForExit(child, 5000)) return;
  signalGroup(child.pid, 'SIGKILL');
  if (!(await waitForExit(child, 2000))) {
    console.error(`relay process group ${child.pid} did not exit after SIGKILL\n${logs.text}`);
  }
}

export const test = base.extend({
  relay: [async ({}, use, workerInfo) => {
    const port = basePort + workerInfo.workerIndex;
    if (port > 65535) {
      throw new Error(`P2PTRANSFER_E2E_PORT ${basePort} leaves no TCP port for worker ${workerInfo.workerIndex}`);
    }
    const baseURL = `http://127.0.0.1:${port}`;
    const statsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2ptransfer-e2e-'));
    const statsFile = path.join(statsDir, 'stats');
    const relay = startRelay(port, baseURL, statsFile);
    try {
      await waitForRelay(baseURL, relay);
      await use({ baseURL, port, statsFile });
    } finally {
      await stopRelay(relay);
      fs.rmSync(statsDir, { recursive: true, force: true });
    }
  }, { scope: 'worker' }],
  baseURL: [async ({ relay }, use) => {
    await use(relay.baseURL);
  }, { box: true }],
});

export { expect } from '@playwright/test';
