import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from '@playwright/test';

export function tempDir(prefix = 'p2pft-e2e-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function trackErrors(page) {
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });
  return errors;
}

export function transportKillInitScript() {
  const Native = window.RTCPeerConnection;
  window.__p2pftPcs = [];
  function Wrapped(...args) {
    const pc = new Native(...args);
    window.__p2pftPcs.push(pc);
    return pc;
  }
  Wrapped.prototype = Native.prototype;
  window.RTCPeerConnection = Wrapped;
  window.__p2pftKillLatestPc = () => {
    const pc = window.__p2pftPcs[window.__p2pftPcs.length - 1];
    if (pc) pc.close();
  };
}

export function wsCaptureInitScript() {
  window.__p2pftWsFrames = [];
  const Native = window.WebSocket;
  function Capturing(url, protocols) {
    const ws = protocols === undefined ? new Native(url) : new Native(url, protocols);
    const originalSend = ws.send.bind(ws);
    ws.send = (data) => {
      try { window.__p2pftWsFrames.push(typeof data === 'string' ? data : String(data)); } catch { /* ignore */ }
      return originalSend(data);
    };
    ws.addEventListener('message', (ev) => {
      try { window.__p2pftWsFrames.push(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { /* ignore */ }
    });
    return ws;
  }
  Capturing.prototype = Native.prototype;
  Capturing.CONNECTING = Native.CONNECTING;
  Capturing.OPEN = Native.OPEN;
  Capturing.CLOSING = Native.CLOSING;
  Capturing.CLOSED = Native.CLOSED;
  window.WebSocket = Capturing;
}

export async function waitForNewLink(page, oldLink, timeout = 20000) {
  await page.waitForFunction(
    (old) => {
      const input = document.querySelector('#link-input');
      return Boolean(input && input.value && input.value !== old);
    },
    oldLink,
    { timeout },
  );
  return page.locator('#link-input').inputValue();
}

export async function waitForLink(page) {
  await page.locator('#link-input').waitFor({ state: 'visible' });
  return page.locator('#link-input').inputValue();
}

export async function readSas(page) {
  await page.locator('.sas-symbols').waitFor({ state: 'visible' });
  return {
    symbols: (await page.locator('.sas-symbols').first().innerText()).trim(),
    digits: (await page.locator('.sas-digits').first().innerText()).trim(),
  };
}

export async function joinAsGuest(host, guest, link) {
  await guest.goto(link);
  await host.getByRole('button', { name: 'Accept guest' }).waitFor({ state: 'visible' });
  await guest.locator('.sas-symbols').waitFor({ state: 'visible' });
  const hostSas = await readSas(host);
  const guestSas = await readSas(guest);
  return { hostSas, guestSas };
}

export async function acceptGuestAndManifest(host, guest, { padding } = {}) {
  await host.getByRole('button', { name: 'Accept guest' }).click();
  await guest.getByRole('button', { name: 'Accept & receive' }).waitFor({ state: 'visible', timeout: 25000 });
  if (padding) await host.locator('#padding-mode').selectOption(padding);
  await guest.getByRole('button', { name: 'Accept & receive' }).click();
}

export async function saveGuestFile(guest, name) {
  const row = guest.locator('li.transfer-row', { hasText: name }).first();
  const button = row.getByRole('button', { name: 'Save file' });
  await button.waitFor({ state: 'visible' });
  const [download] = await Promise.all([guest.waitForEvent('download'), button.click()]);
  const filePath = await download.path();
  return { name: download.suggestedFilename(), data: fs.readFileSync(filePath) };
}

export function randomBytes(size) {
  const out = Buffer.allocUnsafe(size);
  // Chunked deterministic-free fill using Node CSPRNG.
  for (let off = 0; off < size; off += 65536) {
    const chunk = out.subarray(off, Math.min(size, off + 65536));
    const rnd = globalThis.crypto.getRandomValues(new Uint8Array(chunk.length));
    chunk.set(rnd);
  }
  return out;
}

export async function expectNoConsoleErrors(errors) {
  // Ignore browser-generated network noise for favicon if a browser requests it on its own.
  const relevant = errors.filter((e) => !/favicon\.ico/.test(e));
  expect(relevant, relevant.join('\n')).toEqual([]);
}
