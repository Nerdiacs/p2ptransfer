import fs from 'node:fs';
import { expect } from '@playwright/test';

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
  window.__p2ptransferPcs = [];
  function Wrapped(...args) {
    const pc = new Native(...args);
    window.__p2ptransferPcs.push(pc);
    return pc;
  }
  Wrapped.prototype = Native.prototype;
  window.RTCPeerConnection = Wrapped;
  window.__p2ptransferKillLatestPc = () => {
    const pc = window.__p2ptransferPcs[window.__p2ptransferPcs.length - 1];
    if (pc) pc.close();
  };
}

export function wsCaptureInitScript() {
  window.__p2ptransferWsFrames = [];
  const Native = window.WebSocket;
  function Capturing(url, protocols) {
    const ws = protocols === undefined ? new Native(url) : new Native(url, protocols);
    const originalSend = ws.send.bind(ws);
    ws.send = (data) => {
      try { window.__p2ptransferWsFrames.push(typeof data === 'string' ? data : String(data)); } catch { /* ignore */ }
      return originalSend(data);
    };
    ws.addEventListener('message', (ev) => {
      try { window.__p2ptransferWsFrames.push(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { /* ignore */ }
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

export async function passDisclaimer(page) {
  const button = page.getByRole('button', { name: 'I understand - choose files' });
  await button.waitFor({ state: 'visible', timeout: 8000 });
  await button.click();
  await expect(page.locator('#window-title')).toHaveText('Send files');
  await page.locator('.files-panel').waitFor({ state: 'visible' });
}

export async function acceptAddedFiles(page) {
  const button = page.getByRole('button', { name: 'Accept all' });
  await button.waitFor({ state: 'visible', timeout: 10000 });
  while (await button.isDisabled()) await page.waitForTimeout(25);
  await button.click();
}

export async function waitForLink(page) {
  await page.locator('#link-input').waitFor({ state: 'visible' });
  return page.locator('#link-input').inputValue();
}

export async function startGuest(page) {
  const button = page.getByRole('button', { name: 'I understand - continue' });
  await button.waitFor({ state: 'visible', timeout: 8000 });
  await button.click();
}

export async function readGuestSas(page) {
  await page.locator('.sas-mini-symbols').waitFor({ state: 'visible' });
  return {
    symbols: (await page.locator('.sas-mini-symbols').first().innerText()).trim(),
    digits: (await page.locator('.sas-mini-digits').first().innerText()).trim(),
  };
}

export async function readHostSas(page) {
  const row = page.locator('.client-row.is-pending').first();
  await row.waitFor({ state: 'visible' });
  return {
    symbols: (await row.locator('.client-symbols').innerText()).trim(),
    digits: (await row.locator('.client-digits').innerText()).trim(),
  };
}

export async function joinAsGuest(host, guest, link) {
  await guest.goto(link);
  await startGuest(guest);
  await guest.locator('.sas-mini-symbols').waitFor({ state: 'visible' });
  await host.locator('.client-row.is-pending').first().waitFor({ state: 'visible' });
  const hostSas = await readHostSas(host);
  const guestSas = await readGuestSas(guest);
  return { hostSas, guestSas };
}

export async function acceptGuest(host, guest) {
  await host.locator('.client-row.is-pending').last().getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(guest.locator('[data-guest-path]')).toContainText('Direct connection', { timeout: 25000 });
}

export async function clickGuestDownload(guest, name, timeout = 30000) {
  const row = guest.locator('li.transfer-row', { hasText: name }).first();
  const download = row.getByRole('button', { name: `Download file ${name}` });
  await download.waitFor({ state: 'visible', timeout });
  await expect(download).toBeEnabled({ timeout });
  await download.click();
  return row;
}

export async function startGuestDownload(guest, name, timeout = 30000) {
  const row = guest.locator('li.transfer-row', { hasText: name }).first();
  const download = row.getByRole('button', { name: `Download file ${name}` });
  if (await download.count()) {
    await expect(download).toBeEnabled({ timeout });
    await download.click();
  }
  await expect(row.locator('[data-guest-status]')).toHaveText('Ready to save', { timeout });
  return row;
}

export async function saveGuestFile(guest, name, timeout = 30000) {
  const row = await startGuestDownload(guest, name, timeout);
  const button = row.getByRole('button', { name: `Save file ${name}` });
  await expect(button).toBeEnabled({ timeout });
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

export async function expectNoConsoleErrors(errors, allowed = []) {
  // Ignore favicon noise and failures explicitly exercised by a test.
  const relevant = errors.filter((e) => !/favicon\.ico/.test(e) && !allowed.some((pattern) => pattern.test(e)));
  expect(relevant, relevant.join('\n')).toEqual([]);
}
