import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import nodeCrypto from 'node:crypto';
import {
  buildPng, buildJpeg, sampleExif,
} from '../../web/tests/fixtures.mjs';
import { processFormat } from '../../web/src/strip/index.js';
import { CATEGORIES } from '../../web/src/strip/report.js';
import {
  trackErrors, transportKillInitScript, waitForLink, waitForNewLink, joinAsGuest,
  acceptGuestAndManifest, saveGuestFile, randomBytes, expectNoConsoleErrors,
  wsCaptureInitScript,
} from './helpers.js';

const ALL_STRIP = Object.fromEntries(CATEGORIES.map((c) => [c, true]));
const ONLY_LOCATION = Object.fromEntries(CATEGORIES.map((c) => [c, c === 'location']));

function testDir(testInfo) {
  const dir = testInfo.outputPath('fixtures');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeFixture(dir, name, bytes) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
}

async function openHost(browser, { hooks = false } = {}) {
  const context = await browser.newContext({ acceptDownloads: true });
  if (hooks) await context.addInitScript(transportKillInitScript);
  const page = await context.newPage();
  const errors = trackErrors(page);
  await page.goto('/send');
  return { context, page, errors };
}

async function openGuest(browser) {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  const errors = trackErrors(page);
  return { context, page, errors };
}

test('landing, language preference, legal pages and no console errors', async ({ page }) => {
  const errors = trackErrors(page);
  await page.goto('/');
  await expect(page.locator('h1')).toContainText('Send files like');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('[data-legal-links]')).toBeVisible();
  await expect(page.locator('[data-legal-links] a')).toHaveCount(2);

  await page.locator('.lang-btn[data-lang="de"]').click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await expect(page.locator('h1')).toContainText('Dateien senden wie 2003');
  await expect(page.locator('.lang-btn[data-lang="de"]')).toHaveClass(/active/);

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await expect(page.locator('h1')).toContainText('Dateien senden wie 2003');

  await page.locator('[data-legal-links] a', { hasText: 'Datenschutz' }).click();
  await expect(page.locator('h1')).toHaveText('Datenschutz');
  await expect(page.locator('.legal-text')).toContainText('Arbeitsspeicher');
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');

  await page.goto('/?lang=en');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('h1')).toContainText('Send files like');
  await page.locator('[data-legal-links] a', { hasText: 'Imprint' }).click();
  await expect(page.locator('h1')).toHaveText('Imprint');
  await expect(page.locator('.legal-text')).toContainText('Example Operator');

  await page.goto('/send');
  await expect(page.locator('h1')).toHaveText('Send files');
  await page.locator('.lang-btn[data-lang="de"]').click();
  await expect(page.locator('h1')).toHaveText('Dateien senden');
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await page.locator('.lang-btn[data-lang="en"]').click();
  await expect(page.locator('h1')).toHaveText('Send files');
  await expectNoConsoleErrors(errors);
});

test('encrypted transfer strips metadata, preserves bytes, and leaks no secrets to the relay', async ({ browser }, testInfo) => {
  const dir = testDir(testInfo);
  const originalPng = Buffer.from(buildPng());
  const expected = Buffer.from(processFormat(new Uint8Array(originalPng), 'png', ALL_STRIP).output);
  const pngPath = writeFixture(dir, 'photo.png', originalPng);
  const secrets = ['AcmePhone', 'Model X', 'Alice Example', 'Editor 9', 'private comment', 'private metadata', 'SN-12345', 'Berlin'];
  for (const s of secrets) expect(originalPng.includes(Buffer.from(s)), `fixture should contain ${s}`).toBe(true);
  for (const s of secrets) expect(expected.includes(Buffer.from(s)), `sanitized image should not contain ${s}`).toBe(false);

  const host = await openHost(browser);
  const guest = await openGuest(browser);
  await host.context.addInitScript(wsCaptureInitScript);
  await guest.context.addInitScript(wsCaptureInitScript);
  // Init scripts apply to future navigations only, so reload the already-open pages.
  await host.page.reload();
  await expect(host.page.locator('h1')).toHaveText('Send files');

  await host.page.locator('input[type=file]').setInputFiles(pngPath);
  const link = await waitForLink(host.page);
  await expect(host.page.locator('li.file-row')).toContainText('photo.png');
  await host.page.getByText('Inspect metadata report').click();
  await expect(host.page.locator('.report')).toContainText('GPS location');
  await expect(host.page.locator('.report')).toContainText('Removed');

  const { hostSas, guestSas } = await joinAsGuest(host.page, guest.page, link);
  expect(hostSas).toEqual(guestSas);
  expect(hostSas.symbols.split(/\s+/)).toHaveLength(6);
  expect(hostSas.digits).toMatch(/^\d{3} \d{3}$/);
  expect(new URL(guest.page.url()).hash).toBe(''); // fragment was consumed and removed locally

  await acceptGuestAndManifest(host.page, guest.page);
  await expect(guest.page.locator('h1')).toHaveText('Direct transfer'); // still receiving; h1 is view heading
  await guest.page.getByRole('heading', { name: 'Incoming files' }).waitFor({ state: 'detached' }).catch(() => {});
  await expect(guest.page.getByRole('heading', { name: 'All files received' })).toBeVisible({ timeout: 30000 });
  await expect(host.page.getByRole('heading', { name: 'Transfer complete' })).toBeVisible({ timeout: 30000 });
  await expect(guest.page.locator('#guest-progress')).toHaveJSProperty('value', 1);

  const downloaded = await saveGuestFile(guest.page, 'photo.png');
  expect(downloaded.name).toBe('photo.png');
  expect(downloaded.data.equals(expected), 'decrypted sanitized bytes must match the local sanitizer output').toBe(true);
  expect(downloaded.data.equals(originalPng)).toBe(false);
  for (const s of secrets) expect(downloaded.data.includes(Buffer.from(s))).toBe(false);

  // Relay/WebSocket transcripts must contain only signaling. The URL fragment key,
  // file bytes, filename, metadata and verification code never cross the WebSocket.
  const hostFrames = await host.page.evaluate(() => window.__p2pftWsFrames || []);
  const guestFrames = await guest.page.evaluate(() => window.__p2pftWsFrames || []);
  const all = [...hostFrames, ...guestFrames].join('\n');
  expect(all.length).toBeGreaterThan(100);
  const hostPub = new URL(link).hash.replace(/^#k=/, '');
  expect(all).not.toContain(hostPub);
  expect(all).not.toContain('photo.png');
  expect(all).not.toContain(hostSas.symbols);
  expect(all).not.toContain(hostSas.digits.replace(' ', ''));
  for (const s of secrets) expect(all).not.toContain(s);
  const types = new Set();
  for (const frame of [...hostFrames, ...guestFrames]) {
    try { types.add(JSON.parse(frame).type); } catch { /* all relay frames are JSON */ }
  }
  for (const type of types) {
    expect(['create', 'created', 'join', 'waiting', 'request', 'decision', 'accepted', 'signal', 'resumed', 'peer_online', 'peer_offline', 'error', 'closed']).toContain(type);
  }
  expect(types.has('signal')).toBe(true);

  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

test('keep-all sends the original; custom policy strips only selected categories', async ({ browser }, testInfo) => {
  const dir = testDir(testInfo);
  const originalJpeg = Buffer.from(buildJpeg({ tiff: sampleExif(true), extra: true }));
  const jpegPath = writeFixture(dir, 'Photo Session.JPG', originalJpeg);

  // --- Keep all: byte-identical original ---
  {
    const host = await openHost(browser);
    const guest = await openGuest(browser);
    await host.page.locator('input[type=file]').setInputFiles(jpegPath);
    const oldLink = await waitForLink(host.page);
    const row = host.page.locator('li.file-row').first();
    await row.locator('select.select-small').selectOption('keep');
    const link = await waitForNewLink(host.page, oldLink);
    await expect(host.page.locator('li.file-row')).toContainText('Original sent unchanged');

    const { hostSas, guestSas } = await joinAsGuest(host.page, guest.page, link);
    expect(hostSas).toEqual(guestSas);
    await acceptGuestAndManifest(host.page, guest.page);
    await expect(guest.page.getByRole('heading', { name: 'All files received' })).toBeVisible({ timeout: 30000 });
    const dl = await saveGuestFile(guest.page, 'Photo Session.JPG');
    expect(dl.name).toBe('Photo Session.JPG');
    expect(dl.data.equals(originalJpeg)).toBe(true);
    await expectNoConsoleErrors([...host.errors, ...guest.errors]);
    await host.context.close();
    await guest.context.close();
  }

  // --- Custom: strip GPS/location only; keep device/author/dates (but mixed containers drop) ---
  {
    const host = await openHost(browser);
    const guest = await openGuest(browser);
    await host.page.locator('input[type=file]').setInputFiles(jpegPath);
    const oldLink = await waitForLink(host.page);
    await host.page.locator('li.file-row').first().locator('select.select-small').selectOption('custom');
    // Categories are rendered in CATEGORIES order. Keep location checked, uncheck the other five.
    for (let i = 1; i < CATEGORIES.length; i++) {
      const checkbox = host.page.locator('li.file-row').first().locator('.cat-grid input[type=checkbox]').nth(i);
      await expect(checkbox).toBeChecked();
      await checkbox.click();
    }
    const link = await waitForNewLink(host.page, oldLink, 30000);
    const expected = Buffer.from(processFormat(new Uint8Array(originalJpeg), 'jpeg', ONLY_LOCATION).output);

    const { hostSas, guestSas } = await joinAsGuest(host.page, guest.page, link);
    expect(hostSas).toEqual(guestSas);
    await acceptGuestAndManifest(host.page, guest.page);
    await expect(guest.page.getByRole('heading', { name: 'All files received' })).toBeVisible({ timeout: 30000 });
    const dl = await saveGuestFile(guest.page, 'Photo Session.JPG');
    expect(dl.data.equals(expected)).toBe(true);
    expect(dl.data.includes(Buffer.from('AcmePhone'))).toBe(true); // device kept
    expect(dl.data.includes(Buffer.from('Alice Example'))).toBe(true); // author kept
    expect(dl.data.includes(Buffer.from('GPS 52.1'))).toBe(false); // location removed
    expect(dl.data.includes(Buffer.from('<x:xmpmeta>'))).toBe(false); // mixed container dropped
    expect(dl.data.includes(Buffer.from('MAKERNOTE-GPS-SECRET'))).toBe(false); // maker note dropped
    await expectNoConsoleErrors([...host.errors, ...guest.errors]);
    await host.context.close();
    await guest.context.close();
  }
});

test('unsupported and malformed files require explicit confirmation and never silently pass', async ({ browser }, testInfo) => {
  const dir = testDir(testInfo);
  const binBytes = randomBytes(4096);
  const brokenPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('not a real png chunk stream')]);
  const binPath = writeFixture(dir, 'archive.bin', binBytes);
  const brokenPath = writeFixture(dir, 'broken.png', brokenPng);

  const host = await openHost(browser);
  const guest = await openGuest(browser);
  await host.page.locator('input[type=file]').setInputFiles([binPath, brokenPath]);
  await expect(host.page.locator('li.file-row', { hasText: 'archive.bin' }).locator('.callout-warn')).toBeVisible();
  await expect(host.page.locator('li.file-row', { hasText: 'broken.png' }).locator('.callout-danger')).toBeVisible();
  await expect(host.page.locator('#link-input')).toHaveCount(0);

  // Acknowledging the unsupported file alone is not enough while the PNG is still failing closed.
  await host.page.locator('li.file-row', { hasText: 'archive.bin' }).locator('input[type=checkbox]').click();
  await expect(host.page.locator('#link-input')).toHaveCount(0);

  // Explicit Keep-all is the only way to send the original malformed file.
  await host.page.locator('li.file-row', { hasText: 'broken.png' }).locator('select.select-small').selectOption('keep');
  const link = await waitForLink(host.page);
  await expect(host.page.locator('li.file-row', { hasText: 'broken.png' })).toContainText('Metadata could not be parsed');

  const { hostSas, guestSas } = await joinAsGuest(host.page, guest.page, link);
  expect(hostSas).toEqual(guestSas);
  await acceptGuestAndManifest(host.page, guest.page);
  await expect(guest.page.getByRole('heading', { name: 'All files received' })).toBeVisible({ timeout: 30000 });
  const dlBin = await saveGuestFile(guest.page, 'archive.bin');
  expect(dlBin.name).toBe('archive.bin');
  expect(dlBin.data.equals(binBytes)).toBe(true);
  const dlBroken = await saveGuestFile(guest.page, 'broken.png');
  expect(dlBroken.name).toBe('broken.png');
  expect(dlBroken.data.equals(brokenPng)).toBe(true);
  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

test('pause, resume, and interrupted transport recover from committed bytes', async ({ browser }, testInfo) => {
  const dir = testDir(testInfo);
  const bytes = randomBytes(16 * 1024 * 1024 + 123);
  const hash = nodeCrypto.createHash('sha256').update(bytes).digest('hex');
  const filePath = writeFixture(dir, 'payload.bin', bytes);

  const host = await openHost(browser, { hooks: true });
  const guest = await openGuest(browser);
  await guest.context.addInitScript(transportKillInitScript);
  await host.page.locator('input[type=file]').setInputFiles(filePath);
  await host.page.getByLabel(/I understand: send this file unchanged/).click();
  const link = await waitForLink(host.page);
  const { hostSas, guestSas } = await joinAsGuest(host.page, guest.page, link);
  expect(hostSas).toEqual(guestSas);
  await acceptGuestAndManifest(host.page, guest.page, { padding: 'off' });

  await host.page.waitForFunction(() => {
    const p = document.querySelector('#host-progress');
    return p && Number(p.value) > 0.02;
  }, null, { timeout: 30000 });
  // Invoke the real button handler synchronously: this avoids Playwright's
  // actionability delay letting a fast local transfer finish before the click.
  const pausedClicked = await host.page.evaluate(() => {
    const button = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Pause');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  });
  expect(pausedClicked).toBe(true);
  await expect(host.page.getByText('Transfer paused', { exact: true })).toBeVisible({ timeout: 30000 });
  await expect(guest.page.locator('.callout-warn strong')).toHaveText('Transfer paused', { timeout: 30000 });

  const pausedAt = await host.page.locator('#host-progress').evaluate((el) => Number(el.value));
  await host.page.waitForTimeout(350);
  const stillPausedAt = await guest.page.locator('#guest-progress').evaluate((el) => Number(el.value));
  expect(stillPausedAt).toBeGreaterThan(0);
  expect(Math.abs(stillPausedAt - pausedAt)).toBeLessThan(0.05);

  await host.page.getByRole('button', { name: 'Resume' }).click();
  await expect(guest.page.locator('.callout-warn strong')).toHaveCount(0, { timeout: 15000 });
  await host.page.waitForFunction((min) => {
    const p = document.querySelector('#host-progress');
    return p && Number(p.value) > min;
  }, 0.25, { timeout: 30000 });

  // Simulate a hard transport failure from the host's side while bytes are in flight.
  await host.page.evaluate(() => window.__p2pftKillLatestPc());
  const hostPcCount = await host.page.evaluate(() => window.__p2pftPcs.length);
  expect(hostPcCount).toBeGreaterThan(0);

  await expect(guest.page.getByRole('heading', { name: 'All files received' })).toBeVisible({ timeout: 90000 });
  await expect(host.page.getByRole('heading', { name: 'Transfer complete' })).toBeVisible({ timeout: 90000 });
  // A second RTCPeerConnection proves the transport was renegotiated rather than the old one surviving.
  await expect.poll(() => host.page.evaluate(() => window.__p2pftPcs.length)).toBeGreaterThan(hostPcCount);

  const dl = await saveGuestFile(guest.page, 'payload.bin');
  expect(dl.data.length).toBe(bytes.length);
  expect(nodeCrypto.createHash('sha256').update(dl.data).digest('hex')).toBe(hash);
  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

test('a tampered client key changes the code and authentication blocks the transfer', async ({ browser }, testInfo) => {
  const dir = testDir(testInfo);
  const pngPath = writeFixture(dir, 'secret-photo.png', buildPng());
  const attacker = nodeCrypto.createECDH('prime256v1');
  attacker.generateKeys();
  const attackerPub = attacker.getPublicKey().toString('base64url');

  const host = await openHost(browser);
  const guest = await openGuest(browser);
  let replaced = 0;
  await host.page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      let out = message;
      try {
        const text = typeof message === 'string' ? message : message.toString();
        const obj = JSON.parse(text);
        if (obj.type === 'request') {
          obj.pub = attackerPub;
          out = JSON.stringify(obj);
          replaced += 1;
        }
      } catch { /* leave non-JSON untouched */ }
      ws.send(out);
    });
  });

  await host.page.locator('input[type=file]').setInputFiles(pngPath);
  const link = await waitForLink(host.page);
  const { hostSas, guestSas } = await joinAsGuest(host.page, guest.page, link);
  expect(replaced).toBe(1);
  expect(hostSas).not.toEqual(guestSas);

  // Even if the host ignores the mismatch and accepts, key confirmation must fail.
  await host.page.getByRole('button', { name: 'Accept guest' }).click();
  await expect(guest.page.locator('h1')).toHaveText('Stopped by a security check', { timeout: 30000 });
  await expect(guest.page.locator('.terminal-body')).toContainText(/auth_failed|frame_auth/);
  await expect(guest.page.getByRole('button', { name: 'Accept & receive' })).toHaveCount(0);
  await expect(host.page.getByRole('heading', { name: 'Transfer complete' })).toHaveCount(0);
  await expect(host.page.locator('h1')).toHaveText('Stopped by a security check', { timeout: 30000 });
  await host.context.close();
  await guest.context.close();
});

test('reject, guest decline, invalid link and rejected links behave safely', async ({ browser }, testInfo) => {
  const dir = testDir(testInfo);
  const pngPath = writeFixture(dir, 'photo.png', buildPng());

  // Invalid / incomplete links never attempt a session.
  const invalid = await browser.newPage();
  const invalidErrors = trackErrors(invalid);
  await invalid.goto('/t/AAAAAAAAAAAAAAAAAAAAAA#k=AAAA');
  await expect(invalid.locator('h1')).toHaveText('This link cannot be used');
  await expect(invalid.locator('.terminal-body')).toContainText('public key');
  await invalid.goto('/t/not-a-room#k=AAAA');
  await expect(invalid.locator('h1')).toHaveText('This link cannot be used');
  await invalid.goto('/t/AAAAAAAAAAAAAAAAAAAAAA');
  await expect(invalid.locator('h1')).toHaveText('This link cannot be used');
  await expect(invalid.locator('.terminal-body')).toContainText('missing or invalid');
  await expectNoConsoleErrors(invalidErrors);
  await invalid.close();

  // Host rejects the pending guest; the old link dies and a fresh link is generated.
  const host = await openHost(browser);
  const guest = await openGuest(browser);
  await host.page.locator('input[type=file]').setInputFiles(pngPath);
  const oldLink = await waitForLink(host.page);
  const first = await joinAsGuest(host.page, guest.page, oldLink);
  expect(first.hostSas).toEqual(first.guestSas);
  await host.page.getByRole('button', { name: 'Reject' }).click();
  await expect(guest.page.locator('h1')).toHaveText('Session ended');
  await expect(guest.page.locator('.terminal-body')).toContainText('rejected');
  const freshLink = await waitForNewLink(host.page, oldLink, 30000);
  expect(freshLink).not.toBe(oldLink);

  // Second guest connects to the fresh link and declines the manifest.
  const guest2 = await openGuest(browser);
  const second = await joinAsGuest(host.page, guest2.page, freshLink);
  expect(second.hostSas).toEqual(second.guestSas);
  await host.page.getByRole('button', { name: 'Accept guest' }).click();
  await guest2.page.getByRole('button', { name: 'Accept & receive' }).waitFor({ state: 'visible', timeout: 25000 });
  await guest2.page.getByRole('button', { name: 'Decline', exact: true }).click();
  await expect(guest2.page.locator('h1')).toHaveText('Session ended');
  await expect(guest2.page.locator('.terminal-body')).toContainText('You declined');
  await expect(host.page.locator('h1')).toHaveText('Session ended', { timeout: 20000 });
  await expect(host.page.locator('.terminal-body')).toContainText('guest declined');
  await expect(host.page.getByRole('heading', { name: 'Transfer complete' })).toHaveCount(0);

  await expectNoConsoleErrors([...host.errors, ...guest.errors, ...guest2.errors]);
  await host.context.close();
  await guest.context.close();
  await guest2.context.close();
});
