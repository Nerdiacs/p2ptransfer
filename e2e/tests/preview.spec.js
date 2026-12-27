import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from './fixtures.js';
import { buildTiffFile } from '../../web/tests/media-fixtures.mjs';
import {
  trackErrors, passDisclaimer, waitForLink, joinAsGuest, expectNoConsoleErrors,
} from './helpers.js';

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  name.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([name, data])), 8 + data.length);
  return out;
}

function validPng(width = 32, height = 24) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const p = row + 1 + x * 4;
      raw[p] = Math.round((x / (width - 1)) * 255);
      raw[p + 1] = Math.round((y / (height - 1)) * 255);
      raw[p + 2] = 120;
      raw[p + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function validWav(seconds = 2, sampleRate = 8000, frequency = 440) {
  const samples = Math.floor(seconds * sampleRate);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * frequency * i) / sampleRate) * 5000), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

async function fakeSavePicker(context) {
  await context.addInitScript(() => {
    window.__savedFile = { name: '', chunks: [], closed: false, aborted: false };
    const picker = async ({ suggestedName }) => {
      window.__savedFile.name = suggestedName;
      return {
        createWritable: async () => ({
          write: async (value) => {
            const bytes = value instanceof ArrayBuffer
              ? new Uint8Array(value)
              : new Uint8Array(value.buffer, value.byteOffset || 0, value.byteLength);
            window.__savedFile.chunks.push(Array.from(bytes));
          },
          close: async () => { window.__savedFile.closed = true; },
          abort: async () => { window.__savedFile.aborted = true; },
        }),
      };
    };
    Object.defineProperty(window, 'showSaveFilePicker', { value: picker, configurable: true });
  });
}

async function downloadWithPicker(page, name, timeout = 30000) {
  const row = page.locator('li.transfer-row', { hasText: name }).first();
  await row.getByRole('button', { name: `Download file ${name}` }).click();
  await expect(row.locator('[data-guest-status]')).toHaveText('Saved', { timeout });
  return row;
}

async function openPage(browser, baseURL, options = {}) {
  const context = await browser.newContext({ acceptDownloads: true, baseURL, ...options });
  await fakeSavePicker(context);
  const page = await context.newPage();
  const errors = trackErrors(page);
  return { context, page, errors };
}

async function openHost(browser, baseURL, options = {}) {
  const host = await openPage(browser, baseURL, options);
  await host.page.goto('/send');
  await passDisclaimer(host.page);
  return host;
}

function writeFixtures(testInfo) {
  const dir = testInfo.outputPath('preview-fixtures');
  fs.mkdirSync(dir, { recursive: true });
  const png = validPng();
  const wav = validWav();
  const tiff = Buffer.from(buildTiffFile());
  const paths = {
    png: path.join(dir, 'photo.png'),
    wav: path.join(dir, 'tone.wav'),
    tiff: path.join(dir, 'scan.tiff'),
  };
  fs.writeFileSync(paths.png, png);
  fs.writeFileSync(paths.wav, wav);
  fs.writeFileSync(paths.tiff, tiff);
  return { paths, png, wav, tiff };
}

async function sendFiles(host, files) {
  await host.page.locator('input[type=file]').setInputFiles([files.png, files.wav, files.tiff]);
  const acceptAll = host.page.getByRole('button', { name: 'Accept all' });
  await acceptAll.waitFor({ state: 'visible' });
  while (await acceptAll.isDisabled()) await host.page.waitForTimeout(25);
  await acceptAll.click();
  return waitForLink(host.page);
}

async function spectrumLevels(page) {
  return page.locator('.preview-music-bar').evaluateAll((bars) =>
    bars.map((bar) => Number(bar.style.getPropertyValue('--level') || 0)));
}

async function spectrumLayout(page) {
  return page.evaluate(() => {
    const stage = document.querySelector('.preview-stage').getBoundingClientRect();
    const musicNode = document.querySelector('.preview-music');
    const music = musicNode.getBoundingClientRect();
    const style = getComputedStyle(musicNode);
    const bars = Array.from(document.querySelectorAll('.preview-music-bar'));
    const rects = bars.map((bar) => bar.getBoundingClientRect());
    const padding = {
      top: parseFloat(style.paddingTop),
      bottom: parseFloat(style.paddingBottom),
    };
    const gaps = rects.slice(1).map((rect, index) => rect.left - rects[index].right);
    return {
      stage: { left: stage.left, top: stage.top, width: stage.width, height: stage.height },
      music: { left: music.left, top: music.top, right: music.right, width: music.width, height: music.height },
      contentHeight: music.height - padding.top - padding.bottom,
      firstLeft: rects[0].left,
      lastRight: rects.at(-1).right,
      barWidths: bars.map((bar) => bar.offsetWidth),
      barHeights: bars.map((bar) => bar.offsetHeight),
      gaps,
      animation: getComputedStyle(bars[0]).animationName,
    };
  });
}

async function acceptClient(host, guest, link) {
  await joinAsGuest(host.page, guest.page, link);
  await host.page.locator('.client-row.is-pending').last().getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(host.page.locator('.client-row.is-accepted')).toHaveCount(1, { timeout: 25000 });
}

async function guestGeometry(page) {
  return page.locator('[data-guest-id]').evaluateAll((rows) => rows.map((row) => {
    const box = row.getBoundingClientRect();
    const preview = row.querySelector('.entry-preview-slot').getBoundingClientRect();
    const save = row.querySelector('.btn-save').getBoundingClientRect();
    const badge = row.querySelector('.file-badge').getBoundingClientRect();
    return {
      height: box.height,
      width: box.width,
      previewLeft: preview.left - box.left,
      previewWidth: preview.width,
      saveRight: box.right - save.right,
      saveWidth: save.width,
      previewAfterBadge: preview.left >= badge.right,
      previewOnRight: preview.left >= box.left + box.width / 2,
    };
  }));
}

test('completed files offer stable preview and Save actions with isolated media playback', async ({ browser, relay }, testInfo) => {
  const files = writeFixtures(testInfo);
  const desktop = { viewport: { width: 1100, height: 1000 } };
  const host = await openHost(browser, relay.baseURL, desktop);
  const guest = await openPage(browser, relay.baseURL, desktop);
  const link = await sendFiles(host, files.paths);
  await acceptClient(host, guest, link);

  // The host has accepted the file set: preview is available immediately, but the host never gets a Save action.
  await expect(host.page.locator('.transfer-row')).toHaveCount(3, { timeout: 20000 });
  await expect(host.page.locator('.btn-save')).toHaveCount(0);
  await expect(host.page.locator('.preview-open:not(:disabled)')).toHaveCount(2);
  const hostPreview = host.page.locator('li.transfer-row', { hasText: 'photo.png' }).getByRole('button', { name: /Preview photo\.png/ });
  const hostButtonSide = await host.page.locator('li.transfer-row', { hasText: 'photo.png' }).evaluate((row) => {
    const info = row.querySelector('.file-info').getBoundingClientRect();
    const preview = row.querySelector('.entry-preview-slot').getBoundingClientRect();
    return { previewOnRight: preview.left >= info.right };
  });
  expect(hostButtonSide.previewOnRight).toBe(true);
  await hostPreview.click();
  await expect(host.page.locator('.preview-player')).toHaveAttribute('data-kind', 'image');
  await expect(host.page.locator('.preview-player')).toHaveAttribute('data-status', 'ready', { timeout: 15000 });
  await host.page.keyboard.press('Escape');
  await expect(host.page.locator('.preview-player')).toHaveCount(0);
  await expect(hostPreview).toBeFocused();

  // Accepted files stay unavailable until each row's Download click.
  await expect(guest.page.locator('[data-guest-id]')).toHaveCount(3);
  await expect(guest.page.locator('li.transfer-row')).toContainText(['Available', 'Available', 'Available']);
  for (const name of ['photo.png', 'tone.wav', 'scan.tiff']) await downloadWithPicker(guest.page, name);
  await expect(guest.page.locator('li.transfer-row.is-complete')).toHaveCount(3, { timeout: 30000 });
  await expect(guest.page.locator('.btn-save:disabled')).toHaveCount(0);
  await expect(guest.page.locator('.preview-open:not(:disabled)')).toHaveCount(2);
  await expect(guest.page.locator('li.transfer-row', { hasText: 'scan.tiff' }).locator('.preview-open')).toHaveCount(0);
  await expect(guest.page.getByRole('button', { name: 'Accept files' })).toHaveCount(0);
  const after = await guestGeometry(guest.page);
  expect(after.every((row) => row.previewAfterBadge && row.previewOnRight)).toBe(true);

  const imageButton = guest.page.locator('li.transfer-row', { hasText: 'photo.png' }).getByRole('button', { name: /Preview photo\.png/ });
  await imageButton.click();
  const dialog = guest.page.locator('.preview-player');
  await expect(dialog).toBeVisible();
  const previewLogo = dialog.locator('.preview-titlebar .brand-logo');
  await expect(previewLogo).toHaveAttribute('src', /^\/assets\/icon-192\.[0-9a-f]+\.png$/);
  await expect.poll(() => previewLogo.evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true);
  await expect(dialog.locator('.preview-app-icon')).toHaveCount(0);
  await expect(dialog).toHaveAttribute('data-kind', 'image');
  await expect(dialog).toHaveAttribute('data-status', 'ready', { timeout: 15000 });
  const desktopBox = await dialog.boundingBox();
  expect(desktopBox.width).toBeLessThan(1100);
  expect(desktopBox.height).toBeLessThan(1000);
  expect(desktopBox.x).toBeGreaterThan(0);
  expect(desktopBox.y).toBeGreaterThan(0);
  await expect(guest.page.locator('.preview-frame')).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(guest.page.locator('.preview-play')).toBeDisabled();
  await expect(guest.page.locator('.preview-timeline')).toBeHidden();
  await expect(guest.page.locator('.preview-prev')).toBeDisabled();
  await expect(guest.page.locator('.preview-next')).toBeEnabled();

  const frame = guest.page.frames().find((candidate) => new URL(candidate.url()).pathname === '/preview');
  expect(frame, 'sandboxed preview frame must load').toBeTruthy();
  await expect.poll(() => frame.evaluate(() => document.querySelector('img')?.naturalWidth || 0)).toBe(32);
  expect(await guest.page.evaluate(() => {
    const node = document.querySelector('.preview-frame');
    try { void node.contentWindow.document.body; return 'accessible'; } catch { return 'blocked'; }
  })).toBe('blocked');
  expect(await frame.evaluate(() => {
    try { return parent.document.title; } catch (err) { return err.name; }
  })).toBe('SecurityError');

  await guest.page.locator('.preview-next').click();
  await expect(dialog).toHaveAttribute('data-kind', 'audio');
  await expect(dialog).toHaveAttribute('data-status', 'ready', { timeout: 15000 });
  const play = guest.page.locator('.preview-play');
  const seek = guest.page.locator('.preview-seek');
  await expect(play).toBeEnabled();
  await expect(guest.page.locator('.preview-music-bar')).toHaveCount(18);
  await expect(seek).toBeEnabled({ timeout: 5000 });
  await expect(guest.page.locator('.preview-next')).toBeDisabled();
  await expect(guest.page.locator('.preview-prev')).toBeEnabled();
  await play.click();
  await expect(dialog).toHaveAttribute('data-playing', 'true');
  await expect.poll(() => frame.evaluate(() => {
    const audio = document.querySelector('audio');
    return Boolean(audio && !audio.paused);
  }), { timeout: 10000 }).toBe(true);
  await expect.poll(async () => Math.max(...(await spectrumLevels(guest.page)).slice(0, 10)), { timeout: 10000 })
    .toBeGreaterThan(0.25);
  const playingLevels = await spectrumLevels(guest.page);
  const lowTone = Math.max(...playingLevels.slice(0, 10));
  const highTone = Math.max(...playingLevels.slice(12));
  expect(lowTone).toBeGreaterThan(0.25);
  expect(lowTone).toBeGreaterThan(highTone + 0.2);
  expect(highTone).toBeLessThan(0.15);
  const layout = await spectrumLayout(guest.page);
  expect(Math.abs(layout.music.left - layout.stage.left)).toBeLessThan(1);
  expect(Math.abs(layout.music.top - layout.stage.top)).toBeLessThan(1);
  expect(Math.abs(layout.music.width - layout.stage.width)).toBeLessThan(1);
  expect(Math.abs(layout.music.height - layout.stage.height)).toBeLessThan(1);
  expect(layout.animation).toBe('none');
  expect(layout.barWidths).toHaveLength(18);
  expect(Math.abs(layout.firstLeft - layout.music.left)).toBeLessThan(1);
  expect(Math.abs(layout.lastRight - layout.music.right)).toBeLessThan(1);
  expect(Math.abs(layout.lastRight - layout.firstLeft - layout.stage.width)).toBeLessThan(1);
  expect(Math.max(...layout.barWidths) - Math.min(...layout.barWidths)).toBeLessThan(1.1);
  expect(Math.max(...layout.gaps) - Math.min(...layout.gaps)).toBeLessThan(0.6);
  expect(Math.min(...layout.barHeights)).toBeGreaterThan(layout.contentHeight - 2);
  expect(Math.max(...layout.barHeights)).toBeLessThan(layout.contentHeight + 2);
  await seek.evaluate((node) => {
    node.value = '500';
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await expect.poll(() => frame.evaluate(() => document.querySelector('audio')?.currentTime || 0), { timeout: 10000 }).toBeGreaterThan(0.5);
  await expect(play).toHaveAttribute('aria-label', 'Pause');
  await play.click();
  await expect(dialog).toHaveAttribute('data-playing', 'false');
  await expect.poll(() => frame.evaluate(() => Boolean(document.querySelector('audio')?.paused)), { timeout: 10000 }).toBe(true);
  await expect.poll(async () => Math.max(...(await spectrumLevels(guest.page))), { timeout: 5000 }).toBeLessThan(0.01);
  await guest.page.locator('.preview-prev').click();
  await expect(dialog).toHaveAttribute('data-kind', 'image');
  await expect(dialog).toHaveAttribute('data-status', 'ready', { timeout: 15000 });
  await expect.poll(async () => Math.max(...(await spectrumLevels(guest.page)))).toBe(0);
  await expect(play).toBeDisabled();
  await guest.page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(imageButton).toBeFocused();

  // Save streams through the File System Access path without an in-memory reconstruction.
  const nonPreviewRow = guest.page.locator('li.transfer-row', { hasText: 'scan.tiff' });
  const saveFile = nonPreviewRow.locator('.btn-save');
  await expect(saveFile).toHaveText('Saved');
  await expect(saveFile).toBeEnabled();
  await guest.page.evaluate(() => {
    window.__savedFile = { name: '', chunks: [], closed: false, aborted: false };
  });
  await saveFile.click();
  await expect(saveFile).toHaveText('Saved', { timeout: 10000 });
  await expect(saveFile).toHaveClass(/is-saved/);
  await expect(saveFile).toBeEnabled();
  await expect(guest.page.locator('.file-state')).toHaveCount(0);
  const saved = await guest.page.evaluate(() => ({
    name: window.__savedFile.name,
    closed: window.__savedFile.closed,
    aborted: window.__savedFile.aborted,
    data: window.__savedFile.chunks.flat(),
  }));
  expect(saved.name).toBe('scan.tiff');
  expect(saved.closed).toBe(true);
  expect(saved.aborted).toBe(false);
  expect(saved.data.length).toBeGreaterThan(8);
  expect(Buffer.from(saved.data.slice(0, 4)).toString('latin1')).toBe('II*\0');

  // Saved persists while the verified file stays cached and allows another download.
  await guest.page.waitForTimeout(1900);
  await expect(saveFile).toHaveText('Saved');
  await expect(saveFile).toHaveClass(/is-saved/);
  await expect(saveFile).toBeEnabled();
  await guest.page.evaluate(() => {
    window.__savedFile = { name: '', chunks: [], closed: false, aborted: false };
  });
  await saveFile.click();
  await expect.poll(() => guest.page.evaluate(() => window.__savedFile.closed)).toBe(true);
  expect(await guest.page.evaluate(() => window.__savedFile.name)).toBe('scan.tiff');
  expect(await guest.page.evaluate(() => window.__savedFile.chunks.flat().length)).toBeGreaterThan(8);
  await expect(saveFile).toHaveText('Saved');
  await expect(saveFile).toHaveClass(/is-saved/);
  await expect(saveFile).toBeEnabled();

  const staged = await guest.page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const stage = await root.getDirectoryHandle('p2ptransfer-staging');
    const sessions = [];
    for await (const session of stage.keys()) {
      const files = [];
      const dir = await stage.getDirectoryHandle(session);
      for await (const name of dir.keys()) files.push(name);
      sessions.push({ session, files });
    }
    return sessions;
  });
  expect(staged.length).toBeGreaterThan(0);
  for (const session of staged) {
    expect(session.session).toMatch(/^s-[0-9a-f]{32}$/);
    expect(session.files.every((name) => /^f-\d+\.bin$/.test(name))).toBe(true);
  }
  expect(JSON.stringify(staged)).not.toContain('photo');
  expect(JSON.stringify(staged)).not.toContain('scan');

  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

test('audio preview still plays with idle bars when the analyzer cannot start', async ({ browser, relay }, testInfo) => {
  const dir = testInfo.outputPath('preview-analyzer-fallback');
  fs.mkdirSync(dir, { recursive: true });
  const audioPath = path.join(dir, 'tone.wav');
  fs.writeFileSync(audioPath, validWav());

  const host = await openHost(browser, relay.baseURL);
  await host.page.locator('input[type=file]').setInputFiles(audioPath);
  const acceptAll = host.page.getByRole('button', { name: 'Accept all' });
  await acceptAll.waitFor({ state: 'visible' });
  while (await acceptAll.isDisabled()) await host.page.waitForTimeout(25);
  await acceptAll.click();
  const link = await waitForLink(host.page);

  const guest = await openPage(browser, relay.baseURL);
  await guest.context.addInitScript(() => {
    class BlockedAudioContext {
      constructor() { this.state = 'suspended'; }
      resume() { return Promise.reject(new Error('analyzer blocked')); }
      close() { return Promise.resolve(); }
    }
    Object.defineProperty(window, 'AudioContext', { value: BlockedAudioContext, configurable: true });
    Object.defineProperty(window, 'webkitAudioContext', { value: BlockedAudioContext, configurable: true });
  });
  await acceptClient(host, guest, link);
  await downloadWithPicker(guest.page, 'tone.wav');
  await guest.page.locator('.preview-open:not(:disabled)').click();
  const dialog = guest.page.locator('.preview-player');
  await expect(dialog).toHaveAttribute('data-status', 'ready', { timeout: 15000 });
  await expect(dialog).toHaveAttribute('data-kind', 'audio');
  await guest.page.locator('.preview-play').click();
  await expect(dialog).toHaveAttribute('data-playing', 'true');
  const frame = guest.page.frames().find((candidate) => new URL(candidate.url()).pathname === '/preview');
  expect(frame).toBeTruthy();
  await expect.poll(() => frame.evaluate(() => {
    const audio = document.querySelector('audio');
    return audio ? audio.currentTime : 0;
  }), { timeout: 10000 }).toBeGreaterThan(0.2);
  await guest.page.waitForTimeout(250);
  expect(Math.max(...(await spectrumLevels(guest.page)))).toBe(0);
  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

test('mp3 preview fills the stage and animates when runner animation frames are suppressed', async ({ browser, relay }) => {
  const mp3Path = fileURLToPath(new URL('./fixtures/tone-440.mp3', import.meta.url));
  const host = await openHost(browser, relay.baseURL);
  await host.page.locator('input[type=file]').setInputFiles(mp3Path);
  const acceptAll = host.page.getByRole('button', { name: 'Accept all' });
  await acceptAll.waitFor({ state: 'visible' });
  while (await acceptAll.isDisabled()) await host.page.waitForTimeout(25);
  await acceptAll.click();
  const link = await waitForLink(host.page);

  const guest = await openPage(browser, relay.baseURL);
  await guest.context.addInitScript(() => {
    if (location.pathname !== '/preview') return;
    window.requestAnimationFrame = () => 0;
    window.cancelAnimationFrame = () => {};
  });
  await acceptClient(host, guest, link);
  await downloadWithPicker(guest.page, 'tone-440.mp3');
  await guest.page.locator('.preview-open:not(:disabled)').click();
  const dialog = guest.page.locator('.preview-player');
  await expect(dialog).toHaveAttribute('data-status', 'ready', { timeout: 15000 });
  await expect(dialog).toHaveAttribute('data-kind', 'audio');
  const frame = guest.page.frames().find((candidate) => new URL(candidate.url()).pathname === '/preview');
  expect(frame).toBeTruthy();
  expect(await frame.evaluate(() => requestAnimationFrame(() => {}))).toBe(0);
  const maxBarScale = () => guest.page.locator('.preview-music-bar').evaluateAll((bars) => Math.max(...bars.map((bar) => {
    const transform = getComputedStyle(bar).transform;
    return transform === 'none' ? 1 : new DOMMatrixReadOnly(transform).d;
  })));
  expect(await maxBarScale()).toBeLessThan(0.1);

  await guest.page.locator('.preview-play').click();
  await expect(dialog).toHaveAttribute('data-playing', 'true');
  await expect.poll(() => frame.evaluate(() => document.querySelector('audio')?.currentTime || 0), { timeout: 10000 })
    .toBeGreaterThan(0.15);
  await expect.poll(async () => Math.max(...(await spectrumLevels(guest.page)).slice(0, 10)), { timeout: 10000 })
    .toBeGreaterThan(0.25);
  await expect.poll(maxBarScale, { timeout: 10000 }).toBeGreaterThan(0.25);

  const layout = await spectrumLayout(guest.page);
  expect(Math.abs(layout.music.left - layout.stage.left)).toBeLessThan(1);
  expect(Math.abs(layout.music.top - layout.stage.top)).toBeLessThan(1);
  expect(Math.abs(layout.music.width - layout.stage.width)).toBeLessThan(1);
  expect(Math.abs(layout.music.height - layout.stage.height)).toBeLessThan(1);
  expect(Math.abs(layout.firstLeft - layout.music.left)).toBeLessThan(1);
  expect(Math.abs(layout.lastRight - layout.music.right)).toBeLessThan(1);
  expect(Math.min(...layout.barHeights)).toBeGreaterThan(layout.stage.height - 2);
  expect(Math.max(...layout.barHeights)).toBeLessThan(layout.stage.height + 2);

  await guest.page.locator('.preview-play').click();
  await expect(dialog).toHaveAttribute('data-playing', 'false');
  await expect.poll(async () => Math.max(...(await spectrumLevels(guest.page))), { timeout: 5000 }).toBeLessThan(0.01);
  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

test('storage write failure stops cleanly without exposing a partial file', async ({ browser, relay }, testInfo) => {
  const dir = testInfo.outputPath('preview-storage');
  fs.mkdirSync(dir, { recursive: true });
  const imagePath = path.join(dir, 'large.png');
  fs.writeFileSync(imagePath, validPng(24, 24));

  const host = await openHost(browser, relay.baseURL);
  await host.page.locator('input[type=file]').setInputFiles(imagePath);
  const acceptAll = host.page.getByRole('button', { name: 'Accept all' });
  await acceptAll.waitFor({ state: 'visible' });
  while (await acceptAll.isDisabled()) await host.page.waitForTimeout(25);
  await acceptAll.click();
  const link = await waitForLink(host.page);

  const guest = await openPage(browser, relay.baseURL);
  await guest.context.addInitScript(() => {
    const Handle = globalThis.FileSystemFileHandle;
    if (!Handle || !Handle.prototype || typeof Handle.prototype.createWritable !== 'function') return;
    const original = Handle.prototype.createWritable;
    Handle.prototype.createWritable = async function wrapped(options) {
      const stream = await original.call(this, options);
      if (!/^f-\d+\.bin$/.test(this.name)) return stream;
      let fail = true;
      return {
        write: async (chunk) => {
          if (fail) {
            fail = false;
            throw new DOMException('test quota', 'QuotaExceededError');
          }
          return stream.write(chunk);
        },
        close: async () => stream.close(),
        abort: async () => stream.abort(),
      };
    };
  });
  await acceptClient(host, guest, link);
  await guest.page.locator('li.transfer-row').first().getByRole('button', { name: 'Download file large.png' }).click();

  await expect(guest.page.locator('.callout-danger')).toContainText('Browser storage is unavailable', { timeout: 30000 });
  await expect(guest.page.getByRole('heading', { name: 'All files received' })).toHaveCount(0);
  await expect(guest.page.locator('.btn-save:disabled')).toHaveCount(1);
  await expect(guest.page.locator('.preview-open:disabled')).toHaveCount(1);
  await expect(guest.page.locator('.guest-session-note')).toHaveCount(0);
  await expect(guest.page.locator('.callout-danger')).toContainText('Files already verified in this list can still be saved or previewed');
  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

test('preview fills phones and tablets and survives orientation changes', async ({ browser, relay }, testInfo) => {
  const dir = testInfo.outputPath('preview-mobile');
  fs.mkdirSync(dir, { recursive: true });
  const png = validPng(20, 16);
  const imagePath = path.join(dir, 'portrait.png');
  fs.writeFileSync(imagePath, png);
  const audioPath = path.join(dir, 'tone.wav');
  fs.writeFileSync(audioPath, validWav());

  const host = await openHost(browser, relay.baseURL);
  await host.page.locator('input[type=file]').setInputFiles([imagePath, audioPath]);
  const acceptAll = host.page.getByRole('button', { name: 'Accept all' });
  await acceptAll.waitFor({ state: 'visible' });
  while (await acceptAll.isDisabled()) await host.page.waitForTimeout(25);
  await acceptAll.click();
  const link = await waitForLink(host.page);

  const guest = await openPage(browser, relay.baseURL, {
    viewport: { width: 768, height: 1024 }, hasTouch: true, isMobile: true,
  });
  await acceptClient(host, guest, link);
  await downloadWithPicker(guest.page, 'portrait.png');
  await downloadWithPicker(guest.page, 'tone.wav');
  await guest.page.locator('li.transfer-row', { hasText: 'tone.wav' }).locator('.preview-open:not(:disabled)').click();
  const dialog = guest.page.locator('.preview-player');
  await expect(dialog).toHaveAttribute('data-status', 'ready', { timeout: 15000 });
  await expect(dialog).toHaveAttribute('data-kind', 'audio');

  const fill = async (width, height) => {
    await guest.page.setViewportSize({ width, height });
    await expect.poll(async () => {
      const box = await dialog.boundingBox();
      return box ? [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)] : null;
    }).toEqual([0, 0, width, height]);
    await expect(dialog).toHaveAttribute('data-status', 'ready');
    const metrics = await guest.page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      controls: document.querySelector('.preview-controls').getBoundingClientRect().toJSON(),
      close: document.querySelector('.preview-close').getBoundingClientRect().toJSON(),
      stage: document.querySelector('.preview-stage').getBoundingClientRect().height,
    }));
    expect(metrics.overflow).toBeLessThanOrEqual(0);
    expect(metrics.controls.bottom).toBeLessThanOrEqual(height + 0.5);
    expect(metrics.close.right).toBeLessThanOrEqual(width + 0.5);
    expect(metrics.stage).toBeGreaterThan(80);
    const visualizer = await spectrumLayout(guest.page);
    expect(Math.abs(visualizer.music.width - visualizer.stage.width)).toBeLessThan(1);
    expect(Math.abs(visualizer.music.height - visualizer.stage.height)).toBeLessThan(1);
    expect(Math.abs(visualizer.firstLeft - visualizer.music.left)).toBeLessThan(1);
    expect(Math.abs(visualizer.lastRight - visualizer.music.right)).toBeLessThan(1);
    expect(Math.abs(visualizer.lastRight - visualizer.firstLeft - visualizer.stage.width)).toBeLessThan(1);
    expect(Math.max(...visualizer.barWidths) - Math.min(...visualizer.barWidths)).toBeLessThan(1.1);
    expect(Math.max(...visualizer.gaps) - Math.min(...visualizer.gaps)).toBeLessThan(0.6);
    expect(Math.min(...visualizer.barHeights)).toBeGreaterThan(visualizer.contentHeight - 2);
    expect(Math.max(...visualizer.barHeights)).toBeLessThan(visualizer.contentHeight + 2);
  };

  await fill(768, 1024); // tablet portrait
  await fill(1024, 768); // tablet landscape, coarse pointer
  await fill(390, 844); // phone portrait
  await fill(844, 390); // phone landscape
  await guest.page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});
