import { test, expect } from './fixtures.js';
import fs from 'node:fs';
import path from 'node:path';
import nodeCrypto from 'node:crypto';
import {
  buildPng, buildJpeg, sampleExif,
} from '../../web/tests/fixtures.mjs';
import { buildWav } from '../../web/tests/media-fixtures.mjs';
import { processFormat } from '../../web/src/strip/index.js';
import {
  trackErrors, transportKillInitScript, waitForLink, joinAsGuest,
  acceptGuest, saveGuestFile, clickGuestDownload, startGuestDownload, randomBytes, expectNoConsoleErrors,
  wsCaptureInitScript, passDisclaimer, readGuestSas, readHostSas, acceptAddedFiles, startGuest,
} from './helpers.js';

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

async function openHost(browser, baseURL, { hooks = false } = {}) {
  const context = await browser.newContext({ acceptDownloads: true, baseURL });
  if (hooks) await context.addInitScript(transportKillInitScript);
  const page = await context.newPage();
  const errors = trackErrors(page);
  await page.goto('/send');
  await passDisclaimer(page);
  return { context, page, errors };
}

async function openGuest(browser, baseURL) {
  const context = await browser.newContext({ acceptDownloads: true, baseURL });
  // Existing download assertions exercise the native <a download> fallback.
  // File System Access streaming is covered separately with a test picker.
  await context.addInitScript(() => {
    try { Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true }); } catch { /* ignore */ }
  });
  const page = await context.newPage();
  const errors = trackErrors(page);
  return { context, page, errors };
}

test('landing, language preference, legal pages and no console errors', async ({ page }) => {
  const errors = trackErrors(page);
  await page.goto('/');
  await expect(page.locator('h1')).toHaveText('Send files without the upload.');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('[data-legal-links]')).toBeVisible();
  await expect(page.locator('[data-legal-links] a')).toHaveCount(2);
  await expect(page.locator('.footer-source')).toHaveAttribute('href', 'https://github.com/Nerdiacs/p2ptransfer');
  await expect(page.locator('.footer-source')).toBeVisible();

  await page.locator('.lang-btn[data-lang="de"]').click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await expect(page.locator('h1')).toHaveText('Dateien senden ohne Upload.');
  await expect(page.locator('.lang-btn[data-lang="de"]')).toHaveClass(/active/);

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await expect(page.locator('h1')).toHaveText('Dateien senden ohne Upload.');

  await page.locator('[data-legal-links] a', { hasText: 'Datenschutz' }).click();
  await expect(page.locator('h1')).toHaveText('Datenschutz');
  await expect(page.locator('.legal-text')).toContainText('Arbeitsspeicher');
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');

  await page.goto('/?lang=en');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('h1')).toHaveText('Send files without the upload.');
  await page.locator('[data-legal-links] a', { hasText: 'Imprint' }).click();
  await expect(page.locator('h1')).toHaveText('Imprint');
  await expect(page.locator('.legal-text')).toContainText('Example Operator');

  await page.goto('/send');
  await expect(page.locator('h1')).toHaveText('Before you send');
  await page.locator('.lang-btn[data-lang="de"]').click();
  await expect(page.locator('h1')).toHaveText('Bevor du sendest');
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await page.locator('.lang-btn[data-lang="en"]').click();
  await expect(page.locator('h1')).toHaveText('Before you send');
  await page.getByRole('button', { name: 'I understand - choose files' }).click();
  await expect(page.locator('h1')).toHaveText('Send files');
  await expectNoConsoleErrors(errors);
});

test('landing keeps totals compact and trust and FAQ content full-width', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/');
  await expect(page.locator('[data-stats-panel]')).toBeVisible();
  const layout = await page.evaluate(() => {
    const width = (selector) => document.querySelector(selector).getBoundingClientRect().width;
    const height = (selector) => document.querySelector(selector).getBoundingClientRect().height;
    return {
      steps: width('.steps-list'),
      trust: width('.trust-panel'),
      faq: width('.faq-list'),
      faqColumns: getComputedStyle(document.querySelector('.faq-list')).gridTemplateColumns.split(' ').length,
      trustLeadMaxWidth: getComputedStyle(document.querySelector('.trust-panel .section-lead')).maxWidth,
      totalsHeight: height('.pulse-panel'),
    };
  });
  expect(Math.abs(layout.faq - layout.steps)).toBeLessThan(2);
  expect(Math.abs(layout.trust - layout.steps)).toBeLessThan(2);
  expect(layout.faqColumns).toBe(2);
  expect(layout.trustLeadMaxWidth).toBe('none');
  expect(layout.totalsHeight).toBeLessThan(180);

  const leftColumn = page.locator('.faq-column').first();
  const rightItem = page.locator('.faq-column').nth(1).locator('details').first();
  const before = await leftColumn.boundingBox();
  await rightItem.locator('summary').click();
  await expect(rightItem).toHaveAttribute('open', '');
  await expect(rightItem.locator('p')).toBeVisible();
  const after = await leftColumn.boundingBox();
  expect(Math.abs(after.width - before.width)).toBeLessThan(1);
  expect(Math.abs(after.height - before.height)).toBeLessThan(1);
});

test('shared footer is the same on landing, app and legal pages and stays visible on mobile', async ({ browser, relay }) => {
  const context = await browser.newContext({ baseURL: relay.baseURL, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const errors = trackErrors(page);
  const note = 'Open protocol. No tracking. Browser-native cryptography.';
  for (const route of ['/', '/send']) {
    await page.goto(route);
    const footer = page.locator('footer');
    await expect(footer.locator('.footer-note')).toBeVisible();
    await expect(footer.locator('.footer-main')).toHaveText(`${note} Source Code.`);
    await expect(footer.locator('.footer-source')).toHaveAttribute('href', 'https://github.com/Nerdiacs/p2ptransfer');
    await expect(footer.locator('[data-legal-links] a')).toHaveText(['Privacy', 'Imprint']);
  }
  await page.locator('.lang-btn[data-lang="de"]').click();
  await expect(page.locator('.footer-main')).toHaveText('Offenes Protokoll. Kein Tracking. Kryptografie direkt aus dem Browser. Quellcode.');
  await expect(page.locator('[data-legal-links] a')).toHaveText(['Datenschutz', 'Impressum']);
  await page.goto('/privacy?lang=en');
  const legalFooter = page.locator('.legal-footer');
  await expect(legalFooter.locator('.footer-note')).toBeVisible();
  await expect(legalFooter.locator('.footer-main')).toHaveText(`${note} Source Code.`);
  await expect(legalFooter.locator('.footer-source')).toHaveAttribute('href', 'https://github.com/Nerdiacs/p2ptransfer');
  await expect(legalFooter.locator('.footer-links a')).toHaveText(['Privacy', 'Imprint']);
  await page.goto('/imprint?lang=de');
  await expect(page.locator('.legal-footer .footer-note')).toBeVisible();
  await expect(page.locator('.legal-footer .footer-main')).toHaveText('Offenes Protokoll. Kein Tracking. Kryptografie direkt aus dem Browser. Quellcode.');
  await expect(page.locator('.legal-footer .footer-links a')).toHaveText(['Datenschutz', 'Impressum']);
  await expectNoConsoleErrors(errors);
  await context.close();

  const noLegalContext = await browser.newContext({ baseURL: relay.baseURL });
  const noLegal = await noLegalContext.newPage();
  await noLegal.route('**/api/config', (route) => route.fulfill({ json: { legal: { privacy: false, imprint: false }, stats: true } }));
  await noLegal.goto('/');
  await expect(noLegal.locator('[data-legal-links]')).toBeHidden();
  await expect(noLegal.locator('footer')).toHaveText(`${note} Source Code.`);
  await noLegalContext.close();
});

test('landing totals show a calm zero state, refresh from real totals and hide when disabled', async ({ page }) => {
  let stats = { enabled: true, completedTransfers: '0', activeSessions: '0' };
  let status = 200;
  await page.route('**/api/stats', (route) => route.fulfill({ status, json: stats }));
  await page.goto('/');
  const panel = page.locator('[data-stats-panel]');
  const completed = panel.locator('[data-stat-completed]');
  const live = panel.locator('[data-live-cell]');
  const active = panel.locator('[data-stat-active]');
  await expect(panel).toBeVisible();
  await expect(panel.locator('#pulse-title')).toHaveText('Real numbers. Nothing personal.');
  await expect(panel).not.toContainText('Only the total is saved');
  await expect(panel).not.toContainText('No live connections right now.');
  await expect(panel.locator('[data-i18n="landing.completedLabel"]')).toHaveText('Completed');
  await expect(completed).toHaveText('0');
  await expect(active).toHaveText('0');
  await expect(live).toHaveClass(/is-zero/);
  await expect(live.locator('.pulse-value')).toHaveCSS('color', 'rgb(131, 146, 168)');

  stats = { enabled: true, completedTransfers: '1234567', activeSessions: '2' };
  await page.reload();
  await expect(panel).toBeVisible();
  await expect(completed).toHaveText('1,234,567');
  await expect(active).toHaveText('2');
  await expect(live).not.toHaveClass(/is-zero/);
  await expect(live.locator('.pulse-value')).toHaveCSS('color', 'rgb(106, 169, 255)');

  stats = { enabled: true, completedTransfers: '18446744073709551615', activeSessions: '18446744073709551615' };
  await page.reload();
  await expect(completed).toHaveText('18,446,744,073,709,551,615');
  await expect(completed).toHaveClass(/is-long/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth)).toBe(true);
  stats = { enabled: true, completedTransfers: '1234567', activeSessions: '2' };
  await page.reload();

  await page.locator('.lang-btn[data-lang="de"]').click();
  await expect(panel.locator('#pulse-title')).toHaveText('Echte Zahlen. Nichts Persönliches.');
  await expect(panel.locator('[data-i18n="landing.completedLabel"]')).toHaveText('Abgeschlossen');
  await expect(completed).toHaveText('1.234.567');
  stats = { enabled: true, completedTransfers: '1234567', activeSessions: '0' };
  await page.reload();
  await expect(live).toHaveClass(/is-zero/);

  stats = { enabled: false };
  await page.reload();
  await expect(panel).toBeHidden();

  status = 500;
  await page.reload();
  await expect(panel).toBeHidden();
});

test('brand chrome uses the generated logo artwork instead of the CSS mark', async ({ page }) => {
  const errors = trackErrors(page);
  const logoSrc = /^\/assets\/icon-192\.[0-9a-f]+\.png$/;
  await page.goto('/');
  const landingLogo = page.locator('.brand .brand-logo');
  await expect(landingLogo).toHaveCount(1);
  await expect(landingLogo).toHaveAttribute('src', logoSrc);
  await expect(page.locator('.brand-mark')).toHaveCount(0);
  await expect.poll(() => landingLogo.evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true);

  await page.goto('/send');
  const appLogo = page.locator('.xp-titlebar .brand-logo');
  await expect(appLogo).toHaveCount(1);
  await expect(appLogo).toHaveAttribute('src', logoSrc);
  await expect.poll(() => appLogo.evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true);

  await page.getByRole('button', { name: 'I understand - choose files' }).click();
  await expect(page.locator('.host-screen')).toBeVisible();
  await page.locator('.titlebar-close').click();
  await expect(page.locator('.xp-dialog .brand-logo')).toHaveAttribute('src', logoSrc);
  await expect(page.locator('.xp-dialog .brand-mark')).toHaveCount(0);
  await expectNoConsoleErrors(errors);
});

test('PWA metadata is linked and install hint is landing-only on iOS and Android', async ({ browser, relay }) => {
  const iphoneUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';
  const androidUA = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36';

  const iosContext = await browser.newContext({ baseURL: relay.baseURL, userAgent: iphoneUA, viewport: { width: 390, height: 844 } });
  const iosPage = await iosContext.newPage();
  const iosErrors = trackErrors(iosPage);
  await iosPage.goto('/');
  const iosHint = iosPage.locator('#install-hint');
  await expect(iosHint).toBeVisible();
  await expect(iosHint).toContainText('Tap Share, then Add to Home Screen');
  await expect(iosPage.locator('#install-hint-action')).toBeHidden();
  await iosPage.locator('.lang-btn[data-lang="de"]').click();
  await expect(iosHint).toContainText('Tippe auf Teilen');
  await expect(iosPage.locator('link[rel="manifest"]')).toHaveAttribute('href', /^\/assets\/site\.[0-9a-f]+\.webmanifest$/);
  await iosPage.goto('/send');
  await expect(iosPage.locator('#install-hint')).toHaveCount(0);
  await expectNoConsoleErrors(iosErrors);
  await iosContext.close();

  const standaloneContext = await browser.newContext({ baseURL: relay.baseURL, userAgent: iphoneUA, viewport: { width: 390, height: 844 } });
  await standaloneContext.addInitScript(() => {
    Object.defineProperty(window.navigator, 'standalone', { get: () => true, configurable: true });
  });
  const standalonePage = await standaloneContext.newPage();
  await standalonePage.goto('/');
  await expect(standalonePage.locator('#install-hint')).toBeHidden();
  await standaloneContext.close();

  const androidContext = await browser.newContext({ baseURL: relay.baseURL, userAgent: androidUA, viewport: { width: 390, height: 844 } });
  const androidPage = await androidContext.newPage();
  const androidErrors = trackErrors(androidPage);
  await androidPage.goto('/');
  const androidHint = androidPage.locator('#install-hint');
  await expect(androidHint).toBeVisible();
  await expect(androidHint).toContainText('Open your browser menu');
  const action = androidPage.locator('#install-hint-action');
  await expect(action).toBeHidden();
  const origin = new URL(androidPage.url()).origin;
  const manifestHref = await androidPage.locator('link[rel="manifest"]').getAttribute('href');
  const manifestResponse = await androidPage.request.get(new URL(manifestHref, origin).toString());
  expect(manifestResponse.ok()).toBeTruthy();
  const manifest = await manifestResponse.json();
  expect(manifest.start_url).toBe('/');
  expect(manifest.scope).toBe('/');
  expect(manifest.display).toBe('standalone');
  expect(manifest.icons.map((icon) => `${icon.sizes} ${icon.purpose}`)).toEqual([
    '192x192 any', '512x512 any', '192x192 maskable', '512x512 maskable',
  ]);
  for (const icon of manifest.icons) {
    const iconResponse = await androidPage.request.get(new URL(icon.src, origin).toString());
    expect(iconResponse.ok(), icon.src).toBeTruthy();
    expect(iconResponse.headers()['content-type']).toBe('image/png');
  }
  const prevented = await androidPage.evaluate(() => {
    window.__p2ptransferInstallPrompts = 0;
    const event = new Event('beforeinstallprompt', { cancelable: true });
    Object.defineProperty(event, 'prompt', {
      value: () => { window.__p2ptransferInstallPrompts += 1; },
    });
    Object.defineProperty(event, 'userChoice', {
      value: Promise.resolve({ outcome: 'accepted' }),
    });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(prevented).toBeTruthy();
  await expect(action).toBeVisible();
  await expect(action).toHaveText('Install app');
  await action.click();
  await expect(androidHint).toBeHidden();
  expect(await androidPage.evaluate(() => window.__p2ptransferInstallPrompts)).toBe(1);
  await expectNoConsoleErrors(androidErrors);
  await androidContext.close();
});

test('disclaimer is shown on every fresh send visit before any key or link exists', async ({ page }) => {
  const errors = trackErrors(page);
  await page.goto('/send');
  await expect(page.locator('h1')).toHaveText('Before you send');
  await expect(page.locator('#window-title')).toHaveText('Acknowledgement');
  await expect(page.locator('.xp-kicker')).toHaveCount(0);
  await expect(page.locator('.client-panel')).toHaveCount(0);
  await expect(page.locator('#net-status')).toHaveCount(0);
  await expect(page.locator('#overall-progress')).toHaveCount(0);
  await expect(page.locator('.link-state')).toHaveCount(0);
  await expect(page.getByText('IP addresses are visible')).toBeVisible();
  const disclaimerText = await page.locator('.disclaimer-panel').innerText();
  expect(disclaimerText).not.toMatch(/STUN|TURN|hole[- ]punch|server relay/i);
  await expect(page.locator('input[type=file]')).toHaveCount(0);
  await expect(page.locator('#link-input')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('h1')).toHaveText('Before you send');
  await expect(page.locator('.client-panel')).toHaveCount(0);
  await expect(page.locator('input[type=file]')).toHaveCount(0);
  await page.getByRole('button', { name: 'I understand - choose files' }).click();
  await expect(page.locator('h1')).toHaveText('Send files');
  await expect(page.locator('#window-title')).toHaveText('Send files');
  await expect(page.getByRole('heading', { name: 'Clients' })).toBeVisible();
  await expect(page.locator('.count-badge')).toHaveText('0 / 20');
  await expect(page.locator('.xp-kicker')).toHaveCount(0);
  await expect(page.locator('#link-input')).toBeVisible();
  await expect(page.getByText('Inactive until files are accepted')).toHaveCount(0);
  await expectNoConsoleErrors(errors);
});

test('private key setup does not delay room creation after key generation', async ({ browser, relay }) => {
  const context = await browser.newContext({ baseURL: relay.baseURL });
  const page = await context.newPage();
  const errors = trackErrors(page);
  await page.goto('/send');
  await expect(page.getByText('The server is needed to connect')).toBeVisible();
  const started = Date.now();
  await page.getByRole('button', { name: 'I understand - choose files' }).click();
  await page.locator('.files-panel').waitFor({ state: 'visible', timeout: 5000 });
  expect(Date.now() - started).toBeLessThan(4000);
  await expect(page.locator('#link-input')).toBeVisible();
  await expectNoConsoleErrors(errors);
  await context.close();

  const slowContext = await browser.newContext({ baseURL: relay.baseURL });
  await slowContext.addInitScript(() => {
    const proto = SubtleCrypto.prototype;
    const original = proto.generateKey;
    proto.generateKey = async function generateKey(...args) {
      const result = await original.apply(this, args);
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return result;
    };
  });
  const slowPage = await slowContext.newPage();
  const slowErrors = trackErrors(slowPage);
  await slowPage.goto('/send');
  const slowStarted = Date.now();
  await slowPage.getByRole('button', { name: 'I understand - choose files' }).click();
  const slowSetup = slowPage.locator('.key-setup-panel');
  await expect(slowSetup).toBeVisible();
  await expect(slowSetup).not.toContainText(/server|relay|TURN|STUN/i);
  await slowPage.locator('.files-panel').waitFor({ state: 'visible', timeout: 6000 });
  expect(Date.now() - slowStarted).toBeGreaterThanOrEqual(2800);
  expect(Date.now() - slowStarted).toBeLessThan(5500);
  await expectNoConsoleErrors(slowErrors);
  await slowContext.close();
});

test('guest setup stays key-only and connection state is shown per client after acceptance', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const pngPath = writeFixture(dir, 'setup-check.png', buildPng());
  const host = await openHost(browser, relay.baseURL);
  await host.page.locator('input[type=file]').setInputFiles(pngPath);
  await acceptAddedFiles(host.page);
  const link = await waitForLink(host.page);

  const guest = await openGuest(browser, relay.baseURL);
  await guest.context.addInitScript(wsCaptureInitScript);
  const guestStarted = Date.now();
  await guest.page.goto(link);
  await expect(guest.page.locator('#window-title')).toHaveText('Acknowledgement');
  await expect(guest.page.getByRole('heading', { name: 'Before you receive' })).toBeVisible();
  await expect(guest.page.locator('.notice-item')).toHaveCount(4);
  await expect(guest.page.locator('.notice-item').first()).toContainText('Receive only from people you trust');
  await expect(guest.page.getByRole('heading', { name: 'Before you receive', level: 1 })).toHaveCount(1);
  await expect(guest.page.locator('.guest-session-panel')).toHaveCount(0);
  await expect.poll(() => guest.page.evaluate(() => (window.__p2ptransferWsFrames || []).length)).toBe(0);
  await guest.page.getByRole('button', { name: 'I understand - continue' }).click();
  await guest.page.locator('.sas-mini-symbols').waitFor({ state: 'visible', timeout: 15000 });
  expect(Date.now() - guestStarted).toBeLessThan(4000);
  await host.page.locator('.client-row.is-pending').first().waitFor({ state: 'visible' });

  await host.page.locator('.client-row.is-pending').getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(guest.page.locator('[data-guest-path]').first()).toContainText('Direct connection', { timeout: 25000 });
  await expect(guest.page.getByRole('button', { name: 'Accept files' })).toHaveCount(0);
  await expect(guest.page.getByRole('button', { name: 'Connect' })).toHaveCount(0);
  await expect(guest.page.locator('.guest-requirement')).toHaveCount(0);
  await expect(guest.page.getByText('Connection setup needs the server')).toHaveCount(0);
  await expect(guest.page.getByText('The P2PTransfer server only helps this browser')).toHaveCount(0);
  const acceptedRow = host.page.locator('.client-row.is-accepted');
  await expect(acceptedRow.locator('.connection-path')).toContainText('Direct connection', { timeout: 25000 });
  await expect(acceptedRow.locator('.client-status')).toHaveText('Complete', { timeout: 25000 });
  await expect(guest.page.locator('[data-guest-path]').first()).toContainText('Direct connection', { timeout: 25000 });
  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

test('file drops on the disclaimer are blocked until acknowledged', async ({ page }) => {
  const errors = trackErrors(page);
  await page.goto('/send');
  const dispatchFileDrop = async (type) => page.evaluate((eventType) => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array([1, 2, 3])], 'blocked.bin', { type: 'application/octet-stream' }));
    window.dispatchEvent(new DragEvent(eventType, { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, type);

  await dispatchFileDrop('dragenter');
  await expect(page.locator('.drop-overlay')).toBeVisible();
  await expect(page.locator('.drop-overlay')).toContainText('Acknowledge first');
  await expect(page.locator('.drop-overlay')).toContainText('cannot be added until you acknowledge');
  await dispatchFileDrop('drop');
  await expect(page.locator('.drop-overlay')).toBeHidden();
  await expect(page.locator('.disclaimer-drop-warning')).toContainText('Files cannot be added until you acknowledge this notice.');
  await expect(page.locator('h1')).toHaveText('Before you send');
  await expect(page.locator('input[type=file]')).toHaveCount(0);
  await expect(page.locator('.dropzone')).toHaveCount(0);

  await page.getByRole('button', { name: 'I understand - choose files' }).click();
  await expect(page.locator('.files-panel')).toBeVisible();
  await expect(page.locator('li.file-row')).toHaveCount(0);
  await expect(page.locator('.dropzone')).toBeVisible();
  await expectNoConsoleErrors(errors);
});

test('added files require share acceptance, support accept all/deny, and accept drops anywhere', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const firstPath = writeFixture(dir, 'first.png', buildPng({ author: 'Alice One' }));
  const secondPath = writeFixture(dir, 'second.png', buildPng({ author: 'Alice Two' }));
  const host = await openHost(browser, relay.baseURL);
  await expect(host.page.getByRole('heading', { name: 'Clients' })).toBeVisible();
  await expect(host.page.locator('.count-badge')).toHaveText('0 / 20');
  const link = await waitForLink(host.page);

  await host.page.locator('input[type=file]').setInputFiles([firstPath, secondPath]);
  const rows = host.page.locator('li.file-row');
  await expect(rows).toHaveCount(2);
  await expect(host.page.locator('li.file-row.is-pending')).toHaveCount(2);
  await expect(host.page.getByRole('button', { name: 'Accept all' })).toBeVisible();
  expect(await waitForLink(host.page)).toBe(link);

  // Deny one individually, accept the other individually; the link never changes.
  await host.page.locator('li.file-row', { hasText: 'first.png' }).getByRole('button', { name: 'Deny' }).click();
  await expect(rows).toHaveCount(1);
  expect(await waitForLink(host.page)).toBe(link);
  const secondRow = host.page.locator('li.file-row', { hasText: 'second.png' });
  await expect(secondRow.locator('.file-strip')).toBeVisible();
  await expect(secondRow.getByRole('button', { name: 'Metadata' })).toBeVisible();
  await expect(secondRow.getByRole('button', { name: 'Accept', exact: true })).toBeVisible();
  await expect(secondRow.getByRole('button', { name: 'Deny' })).toBeVisible();
  await secondRow.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(host.page.locator('li.file-row.is-pending')).toHaveCount(0);
  await expect(secondRow.locator('.file-strip')).toHaveCount(0);
  await expect(secondRow.locator('.preview-open')).toBeVisible();
  await expect(secondRow.getByRole('button', { name: 'Metadata' })).toBeEnabled();
  await expect(secondRow.getByRole('button', { name: 'Remove' })).toBeVisible();
  await expect(host.page.locator('.file-state')).toHaveCount(0);
  await expect(host.page.locator('#net-status')).toHaveCount(0);
  expect(await waitForLink(host.page)).toBe(link);

  // Drop a file outside the dropzone; it still has to be accepted before joining the manifest.
  const droppedPng = buildPng({ author: 'Alice Dropped' });
  await host.page.evaluate((bytes) => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(bytes)], 'dropped.png', { type: 'image/png' }));
    document.querySelector('main').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, Array.from(droppedPng));
  const dropped = host.page.locator('li.file-row', { hasText: 'dropped.png' });
  await expect(dropped).toBeVisible();
  await expect(dropped).toHaveClass(/is-pending/);
  expect(await waitForLink(host.page)).toBe(link);
  await dropped.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(host.page.locator('li.file-row.is-pending')).toHaveCount(0);
  expect(await waitForLink(host.page)).toBe(link);
  await expectNoConsoleErrors(host.errors);
  await host.context.close();
});

test('duplicate files are skipped by content hash even across names and strip choices', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const png = buildPng();
  const firstPath = writeFixture(dir, 'duplicate-a.png', png);
  const secondPath = writeFixture(dir, 'duplicate-b.png', png);
  const host = await openHost(browser, relay.baseURL);
  await host.page.locator('input[type=file]').setInputFiles([firstPath, secondPath]);
  await expect(host.page.locator('li.file-row')).toHaveCount(1);
  await expect(host.page.locator('.host-toast')).toContainText('already in the list');

  const row = host.page.locator('li.file-row').first();
  const toggle = row.locator('.file-strip input[type=checkbox]');
  if (await toggle.count()) {
    await toggle.uncheck();
    await expect(row.locator('.file-status')).toHaveCount(0);
  }
  await host.page.locator('input[type=file]').setInputFiles(secondPath);
  await expect(host.page.locator('li.file-row')).toHaveCount(1);

  await row.getByRole('button', { name: 'Deny' }).click();
  await expect(host.page.locator('li.file-row')).toHaveCount(0);
  await host.page.locator('input[type=file]').setInputFiles(secondPath);
  await expect(host.page.locator('li.file-row')).toHaveCount(1);
  await expectNoConsoleErrors(host.errors);
  await host.context.close();
});

test('encrypted transfer strips metadata, preserves bytes, and leaks no secrets to the relay', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const originalPng = Buffer.from(buildPng());
  const expected = Buffer.from(processFormat(new Uint8Array(originalPng), 'png', true).output);
  const pngPath = writeFixture(dir, 'photo.png', originalPng);
  const secrets = ['AcmePhone', 'Model X', 'Alice Example', 'Editor 9', 'private comment', 'private metadata', 'SN-12345', 'Berlin'];
  for (const s of secrets) expect(originalPng.includes(Buffer.from(s)), `fixture should contain ${s}`).toBe(true);
  for (const s of secrets) expect(expected.includes(Buffer.from(s)), `sanitized image should not contain ${s}`).toBe(false);

  const host = await openHost(browser, relay.baseURL);
  const guest = await openGuest(browser, relay.baseURL);
  await host.context.addInitScript(wsCaptureInitScript);
  await guest.context.addInitScript(wsCaptureInitScript);
  // Init scripts apply to future navigations only, so reload the already-open pages.
  await host.page.reload();
  await passDisclaimer(host.page);
  await expect(host.page.locator('h1')).toHaveText('Send files');
  const beforeStats = await host.page.evaluate(() => fetch('/api/stats', { cache: 'no-store' }).then((res) => res.json()));
  expect(beforeStats.enabled).toBe(true);
  expect(typeof beforeStats.completedTransfers).toBe('string');
  expect(typeof beforeStats.activeSessions).toBe('string');

  await host.page.locator('input[type=file]').setInputFiles(pngPath);
  await acceptAddedFiles(host.page);
  const link = await waitForLink(host.page);
  await expect(host.page.locator('li.file-row')).toContainText('photo.png');
  await host.page.locator('li.file-row').getByRole('button', { name: 'Metadata' }).click();
  const metadataWindow = host.page.locator('.metadata-window');
  await expect(metadataWindow).toBeVisible();
  await expect(metadataWindow).toContainText('GPS location');
  await expect(metadataWindow).toContainText('Removed');
  await metadataWindow.locator('.metadata-window-close').click();
  await expect(metadataWindow).toHaveCount(0);

  const { hostSas, guestSas } = await joinAsGuest(host.page, guest.page, link);
  expect(hostSas).toEqual(guestSas);
  expect(hostSas.symbols.split(/\s+/)).toHaveLength(6);
  expect(hostSas.digits).toMatch(/^\d{3} \d{3}$/);
  const hostClientName = await host.page.locator('.client-row.is-pending .client-name').innerText();
  expect(hostClientName).toMatch(/^[A-Z][a-z]+[A-Z][a-z]+$/);
  await expect(guest.page.locator('.guest-client-name')).toHaveText(hostClientName);
  expect(new URL(guest.page.url()).hash).toBe(''); // fragment was consumed and removed locally

  await host.page.locator('.client-row.is-pending').getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(guest.page.getByRole('button', { name: 'Accept files' })).toHaveCount(0);
  await expect(guest.page.getByRole('button', { name: 'Connect' })).toHaveCount(0);
  await expect(guest.page.locator('.files-panel')).toBeVisible();
  await expect(guest.page.locator('.file-row.transfer-row')).toHaveCount(1);
  await expect(guest.page.locator('.file-row.transfer-row')).not.toContainText('Waiting for approval');
  await expect(guest.page.locator('.file-state')).toHaveCount(0);
  await expect(guest.page.locator('.guest-client-name')).toHaveText(hostClientName);
  await expect(host.page.locator('.file-state')).toHaveCount(0);
  await expect(guest.page.locator('li.transfer-row')).toContainText('Available');
  await expect(host.page.locator('.client-row.is-accepted .client-status')).toHaveText('Connected');
  await startGuestDownload(guest.page, 'photo.png');
  await expect(guest.page.locator('li.transfer-row.is-complete')).toHaveCount(1, { timeout: 30000 });
  await expect(guest.page.locator('li.transfer-row')).toContainText('Ready to save');
  await expect(guest.page.getByRole('button', { name: 'Save all files' })).toHaveCount(0);
  await expect(guest.page.getByRole('heading', { name: 'All files received' })).toHaveCount(0);
  await expect(host.page.locator('#window-title')).toHaveText('Transfer complete', { timeout: 30000 });
  await expect(guest.page.locator('[data-guest-bar]').first()).toHaveJSProperty('value', 1);
  await expect(guest.page.locator('.guest-client-name')).toHaveText(hostClientName);

  const expectedCompleted = (BigInt(beforeStats.completedTransfers) + 1n).toString();
  await expect.poll(() => host.page.evaluate(() => fetch('/api/stats', { cache: 'no-store' }).then((res) => res.json()).then((s) => s.completedTransfers))).toBe(expectedCompleted);
  const afterStats = await host.page.evaluate(() => fetch('/api/stats', { cache: 'no-store' }).then((res) => res.json()));
  expect(afterStats.activeSessions).toBe('1');
  expect(fs.readFileSync(relay.statsFile, 'utf8')).toBe(`${expectedCompleted}\n`);

  const landingContext = await browser.newContext({ baseURL: relay.baseURL });
  const landing = await landingContext.newPage();
  const landingErrors = trackErrors(landing);
  await landing.goto('/');
  const statsPanel = landing.locator('[data-stats-panel]');
  await expect(statsPanel).toBeVisible();
  const enCompleted = new Intl.NumberFormat('en-US').format(BigInt(expectedCompleted));
  await expect(statsPanel.locator('[data-stat-completed]')).toHaveText(enCompleted);
  await expect(statsPanel.locator('[data-stat-active]')).toHaveText('1');
  await expect(statsPanel.locator('[data-live-cell]')).not.toHaveClass(/is-zero/);
  await landing.locator('.lang-btn[data-lang="de"]').click();
  const deCompleted = new Intl.NumberFormat('de-DE').format(BigInt(expectedCompleted));
  await expect(statsPanel.locator('[data-stat-completed]')).toHaveText(deCompleted);
  await expect(statsPanel.locator('[data-stat-active]')).toHaveText('1');
  await expectNoConsoleErrors(landingErrors);
  await landingContext.close();

  const downloaded = await saveGuestFile(guest.page, 'photo.png');
  expect(downloaded.name).toBe('photo.png');
  expect(downloaded.data.equals(expected), 'decrypted sanitized bytes must match the local sanitizer output').toBe(true);
  expect(downloaded.data.equals(originalPng)).toBe(false);
  for (const s of secrets) expect(downloaded.data.includes(Buffer.from(s))).toBe(false);

  // Relay/WebSocket transcripts must contain only signaling. The URL fragment key,
  // file bytes, filename, metadata and verification code never cross the WebSocket.
  const hostFrames = await host.page.evaluate(() => window.__p2ptransferWsFrames || []);
  const guestFrames = await guest.page.evaluate(() => window.__p2ptransferWsFrames || []);
  const all = [...hostFrames, ...guestFrames].join('\n');
  expect(all.length).toBeGreaterThan(100);
  const hostPub = new URL(link).hash.replace(/^#k=/, '');
  expect(all).not.toContain(hostPub);
  expect(all).not.toContain('photo.png');
  expect(all).not.toContain(hostSas.symbols);
  expect(all).not.toContain(hostSas.digits.replace(' ', ''));
  for (const s of secrets) expect(all).not.toContain(s);
  const types = new Set();
  const completeFrames = [];
  for (const frame of [...hostFrames, ...guestFrames]) {
    try {
      const parsed = JSON.parse(frame);
      types.add(parsed.type);
      if (parsed.type === 'complete') completeFrames.push(parsed);
    } catch { /* all relay frames are JSON */ }
  }
  for (const type of types) {
    expect(['create', 'created', 'join', 'waiting', 'request', 'decision', 'accepted', 'signal', 'complete', 'resumed', 'peer_online', 'peer_offline', 'request_closed', 'remove', 'expire', 'close', 'error', 'closed']).toContain(type);
  }
  expect(types.has('signal')).toBe(true);
  expect(completeFrames).toHaveLength(1);
  expect(Object.keys(completeFrames[0]).sort()).toEqual(['client', 'type']);

  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

test('host accepts a client before any files exist and later additions connect without another action', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const pngPath = writeFixture(dir, 'late.png', buildPng());
  const host = await openHost(browser, relay.baseURL);
  const guest = await openGuest(browser, relay.baseURL);
  const link = await waitForLink(host.page);
  const beforeStats = await host.page.evaluate(() => fetch('/api/stats', { cache: 'no-store' }).then((res) => res.json()));
  expect(beforeStats.enabled).toBe(true);

  const { hostSas, guestSas } = await joinAsGuest(host.page, guest.page, link);
  expect(hostSas).toEqual(guestSas);

  const pending = host.page.locator('.client-row.is-pending').last();
  const accept = pending.getByRole('button', { name: 'Accept', exact: true });
  await expect(accept).toBeEnabled();
  await accept.click();
  await expect(guest.page.locator('[data-guest-path]')).toContainText('Direct connection', { timeout: 25000 });
  await expect(host.page.locator('.client-row.is-accepted .client-status')).toHaveText('Connected', { timeout: 25000 });

  await expect(guest.page.getByRole('heading', { name: 'No files yet' })).toHaveCount(0);
  await expect(guest.page.locator('.files-panel')).not.toContainText('No files yet');
  await expect(guest.page.getByRole('button', { name: 'Connect' })).toHaveCount(0);
  await expect(guest.page.getByRole('button', { name: 'Accept files' })).toHaveCount(0);
  await expect(guest.page.getByRole('button', { name: 'Decline' })).toHaveCount(0);
  await expect(guest.page.getByRole('button', { name: 'Leave' })).toHaveCount(0);
  await expect(guest.page.locator('.guest-header')).toContainText(guestSas.symbols);
  await expect(guest.page.locator('.guest-header')).toContainText(guestSas.digits);
  await expect(guest.page.locator('.files-panel [data-guest-id]')).toHaveCount(0);
  await expect(guest.page.locator('#window-title')).toHaveText('Waiting for files');
  await expect(host.page.locator('#window-title')).toHaveText('Direct transfer');
  await expect(host.page.locator('.client-row.is-accepted')).toContainText('Waiting for files');
  await expect(host.page.locator('.client-row.is-complete')).toHaveCount(0);
  await host.page.waitForTimeout(750);
  await expect(host.page.locator('#window-title')).toHaveText('Direct transfer');
  await expect(host.page.locator('.client-row.is-complete')).toHaveCount(0);
  const unchangedStats = await host.page.evaluate(() => fetch('/api/stats', { cache: 'no-store' }).then((res) => res.json()));
  expect(unchangedStats.completedTransfers).toBe(beforeStats.completedTransfers);

  await host.page.locator('input[type=file]').setInputFiles(pngPath);
  await acceptAddedFiles(host.page);
  const lateRow = guest.page.locator('li.file-row.transfer-row');
  await expect(lateRow).toContainText('late.png', { timeout: 30000 });
  await expect(lateRow.locator('[data-guest-status]')).toHaveText('Available');
  await expect(lateRow.getByRole('button', { name: 'Download file late.png' })).toBeEnabled();
  await expect(host.page.locator('.client-row.is-accepted .client-status')).toHaveText('Connected');
  await expect(host.page.locator('li.transfer-row [data-transfer-bar]').first()).toHaveJSProperty('value', 0);
  await host.page.waitForTimeout(500);
  await expect(lateRow.locator('[data-guest-status]')).toHaveText('Available');
  const waitingStats = await host.page.evaluate(() => fetch('/api/stats', { cache: 'no-store' }).then((res) => res.json()));
  expect(waitingStats.completedTransfers).toBe(beforeStats.completedTransfers);
  await startGuestDownload(guest.page, 'late.png');
  await expect(lateRow).toContainText('Ready to save');
  await expect(guest.page.locator('#window-title')).toHaveText('Direct transfer');
  await expect(host.page.locator('.client-row.is-accepted')).toHaveClass(/is-complete/);
  const oneCompleted = (BigInt(beforeStats.completedTransfers) + 1n).toString();
  await expect.poll(() => host.page.evaluate(() => fetch('/api/stats', { cache: 'no-store' }).then((res) => res.json()).then((s) => s.completedTransfers))).toBe(oneCompleted);
  const downloaded = await saveGuestFile(guest.page, 'late.png');
  expect(downloaded.name).toBe('late.png');
  expect(downloaded.data.length).toBeGreaterThan(0);

  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

async function measureAcknowledgement(page) {
  return page.evaluate(() => {
    const body = document.querySelector('.window-body');
    const bodyStyle = getComputedStyle(body);
    const bodyRect = body.getBoundingClientRect();
    const ackRect = document.querySelector('.ack-layout').getBoundingClientRect();
    const stageRect = document.querySelector('.ack-layout .stage-head').getBoundingClientRect();
    const panelRect = document.querySelector('.disclaimer-panel').getBoundingClientRect();
    const buttons = Array.from(document.querySelectorAll('.disclaimer-panel .actions .btn')).map((button) => {
      const rect = button.getBoundingClientRect();
      return { top: rect.top, height: rect.height };
    });
    return {
      content: {
        left: bodyRect.left + parseFloat(bodyStyle.paddingLeft),
        right: bodyRect.right - parseFloat(bodyStyle.paddingRight),
        top: bodyRect.top + parseFloat(bodyStyle.paddingTop),
        bottom: bodyRect.bottom - parseFloat(bodyStyle.paddingBottom),
      },
      ack: { left: ackRect.left, right: ackRect.right, top: ackRect.top, bottom: ackRect.bottom },
      stage: { left: stageRect.left, right: stageRect.right },
      panel: { left: panelRect.left, right: panelRect.right },
      buttons,
      buttonsBottom: Math.max(...buttons.map((button) => button.top + button.height)),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

test('send and receive acknowledgements are centered with even spacing', async ({ browser, relay }) => {
  const hostContext = await browser.newContext({ baseURL: relay.baseURL, viewport: { width: 1440, height: 900 } });
  const guestContext = await browser.newContext({ baseURL: relay.baseURL, viewport: { width: 1440, height: 900 } });
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  const hostErrors = trackErrors(host);
  const guestErrors = trackErrors(guest);

  await host.goto('/send');
  await expect(host.getByRole('heading', { name: 'Before you send' })).toBeVisible();
  const hostAck = await measureAcknowledgement(host);
  expect(Math.abs((hostAck.ack.left - hostAck.content.left) - (hostAck.content.right - hostAck.ack.right))).toBeLessThan(1.5);
  expect(Math.abs((hostAck.ack.top - hostAck.content.top) - (hostAck.content.bottom - hostAck.ack.bottom))).toBeLessThan(1.5);
  expect(hostAck.ack.right - hostAck.ack.left).toBeLessThanOrEqual(1081);
  expect(Math.abs(hostAck.stage.left - hostAck.ack.left)).toBeLessThan(1);
  expect(Math.abs(hostAck.panel.left - hostAck.ack.left)).toBeLessThan(1);
  expect(Math.abs(hostAck.stage.right - hostAck.ack.right)).toBeLessThan(1);
  expect(Math.abs(hostAck.panel.right - hostAck.ack.right)).toBeLessThan(1);
  expect(Math.max(...hostAck.buttons.map((button) => button.top)) - Math.min(...hostAck.buttons.map((button) => button.top))).toBeLessThan(1);
  expect(Math.max(...hostAck.buttons.map((button) => button.height)) - Math.min(...hostAck.buttons.map((button) => button.height))).toBeLessThan(1);
  expect(hostAck.buttonsBottom).toBeLessThanOrEqual(hostAck.content.bottom + 1);
  expect(hostAck.overflow).toBeLessThanOrEqual(1);

  await passDisclaimer(host);
  const link = await waitForLink(host);
  await guest.goto(link);
  await expect(guest.getByRole('heading', { name: 'Before you receive' })).toBeVisible();
  const guestAck = await measureAcknowledgement(guest);
  expect(Math.abs((guestAck.ack.left - guestAck.content.left) - (guestAck.content.right - guestAck.ack.right))).toBeLessThan(1.5);
  expect(Math.abs((guestAck.ack.top - guestAck.content.top) - (guestAck.content.bottom - guestAck.ack.bottom))).toBeLessThan(1.5);
  expect(guestAck.ack.right - guestAck.ack.left).toBeLessThanOrEqual(1081);
  expect(Math.abs(guestAck.stage.left - guestAck.ack.left)).toBeLessThan(1);
  expect(Math.abs(guestAck.panel.left - guestAck.ack.left)).toBeLessThan(1);
  expect(Math.abs(guestAck.stage.right - guestAck.ack.right)).toBeLessThan(1);
  expect(Math.abs(guestAck.panel.right - guestAck.ack.right)).toBeLessThan(1);
  expect(Math.max(...guestAck.buttons.map((button) => button.top)) - Math.min(...guestAck.buttons.map((button) => button.top))).toBeLessThan(1);
  expect(guestAck.buttonsBottom).toBeLessThanOrEqual(guestAck.content.bottom + 1);
  expect(guestAck.overflow).toBeLessThanOrEqual(1);

  await guest.setViewportSize({ width: 390, height: 844 });
  const mobileAck = await measureAcknowledgement(guest);
  expect(mobileAck.overflow).toBeLessThanOrEqual(1);
  expect(Math.abs((mobileAck.panel.left - mobileAck.content.left) - (mobileAck.content.right - mobileAck.panel.right))).toBeLessThan(1.5);
  await expectNoConsoleErrors([...hostErrors, ...guestErrors]);
  await hostContext.close();
  await guestContext.close();
});

async function measureGuestHeader(page) {
  return page.evaluate(() => {
    const header = document.querySelector('.guest-header');
    const headerRect = header.getBoundingClientRect();
    const items = Array.from(header.querySelectorAll('.guest-header-item')).map((item) => {
      const rect = item.getBoundingClientRect();
      return { top: rect.top, center: rect.top + rect.height / 2, left: rect.left, right: rect.right, width: rect.width };
    });
    return {
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      headerLeft: headerRect.left,
      headerRight: headerRect.right,
      items,
    };
  });
}

test('guest header fits one desktop row and reflows without overflow on a narrow screen', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const pngPath = writeFixture(dir, 'header.png', buildPng());
  const host = await openHost(browser, relay.baseURL);
  const guest = await openGuest(browser, relay.baseURL);
  await host.page.locator('input[type=file]').setInputFiles(pngPath);
  await acceptAddedFiles(host.page);
  const link = await waitForLink(host.page);
  await joinAsGuest(host.page, guest.page, link);
  await acceptGuest(host.page, guest.page);
  await guest.page.setViewportSize({ width: 1440, height: 900 });
  await expect(guest.page.locator('.guest-header-label')).toHaveText(['Client', 'Connection', 'Verification code']);
  await expect(guest.page.locator('.guest-header')).toContainText('Direct connection');

  const desktop = await measureGuestHeader(guest.page);
  expect(desktop.overflow).toBeLessThanOrEqual(1);
  expect(Math.max(...desktop.items.map((item) => item.center)) - Math.min(...desktop.items.map((item) => item.center))).toBeLessThan(2);
  expect(desktop.items[0].left - desktop.headerLeft).toBeLessThan(2);
  expect(desktop.headerRight - desktop.items.at(-1).right).toBeLessThan(2);
  expect(desktop.items[0].left).toBeLessThan(desktop.items[1].left);
  expect(desktop.items[1].left).toBeLessThan(desktop.items[2].left);

  await guest.page.locator('.lang-btn[data-lang="de"]').click();
  await expect(guest.page.locator('.guest-header-label')).toHaveText(['Client', 'Verbindung', 'Prüfcode']);
  const german = await measureGuestHeader(guest.page);
  expect(german.overflow).toBeLessThanOrEqual(1);
  expect(Math.max(...german.items.map((item) => item.center)) - Math.min(...german.items.map((item) => item.center))).toBeLessThan(2);

  await guest.page.setViewportSize({ width: 390, height: 844 });
  const narrow = await measureGuestHeader(guest.page);
  expect(narrow.overflow).toBeLessThanOrEqual(1);
  expect(narrow.items[2].center).toBeGreaterThan(narrow.items[0].center + 10);
  expect(narrow.items[2].center).toBeGreaterThan(narrow.items[1].center + 10);
  for (const item of narrow.items) {
    expect(item.left).toBeGreaterThanOrEqual(narrow.headerLeft - 1);
    expect(item.right).toBeLessThanOrEqual(narrow.headerRight + 1);
  }

  await guest.page.setViewportSize({ width: 320, height: 700 });
  const smallest = await measureGuestHeader(guest.page);
  expect(smallest.overflow).toBeLessThanOrEqual(1);
  for (const item of smallest.items) {
    expect(item.left).toBeGreaterThanOrEqual(smallest.headerLeft - 1);
    expect(item.right).toBeLessThanOrEqual(smallest.headerRight + 1);
  }
  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

test('guest keeps verified files savable after the host ends without showing a completion state', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const pngBytes = buildPng();
  const pngPath = writeFixture(dir, 'still-savable.png', pngBytes);
  const host = await openHost(browser, relay.baseURL);
  const guest = await openGuest(browser, relay.baseURL);
  await host.page.locator('input[type=file]').setInputFiles(pngPath);
  await acceptAddedFiles(host.page);
  const link = await waitForLink(host.page);
  await joinAsGuest(host.page, guest.page, link);
  await acceptGuest(host.page, guest.page);

  const row = guest.page.locator('li.transfer-row', { hasText: 'still-savable.png' });
  await expect(row.locator('[data-guest-status]')).toHaveText('Available');
  await startGuestDownload(guest.page, 'still-savable.png');
  await expect(row).toHaveClass(/is-complete/, { timeout: 30000 });
  await expect(row.locator('[data-guest-status]')).toHaveText('Ready to save');
  await expect(guest.page.getByRole('heading', { name: 'All files received' })).toHaveCount(0);

  host.page.once('dialog', (dialog) => dialog.accept());
  await host.page.getByRole('button', { name: 'End session' }).click();
  await expect(host.page.locator('h1')).toHaveText('Session ended');
  await expect(host.page.locator('.terminal-body')).toContainText('This transfer is no longer active.');
  await expect(host.page.locator('.host-layout')).toHaveCount(0);
  await expect(host.page.locator('.client-panel')).toHaveCount(0);
  const hostScreenBox = await host.page.locator('.screen.host-screen').boundingBox();
  const hostCardBox = await host.page.locator('.complete-card').boundingBox();
  expect(Math.abs((hostCardBox.x + hostCardBox.width / 2) - (hostScreenBox.x + hostScreenBox.width / 2))).toBeLessThan(2);
  expect(Math.abs((hostCardBox.y + hostCardBox.height / 2) - (hostScreenBox.y + hostScreenBox.height / 2))).toBeLessThan(12);
  await expect(guest.page.locator('.callout-warn')).toContainText('This session has ended. Verified files can still be saved.', { timeout: 30000 });
  await expect(guest.page.locator('.guest-header')).toContainText('Disconnected');
  await expect(row).toBeVisible();
  await expect(row.locator('.btn-save')).toBeEnabled();
  await expect(row.locator('[data-guest-status]')).toHaveText('Ready to save');
  await expect(guest.page.getByRole('heading', { name: 'All files received' })).toHaveCount(0);

  const downloaded = await saveGuestFile(guest.page, 'still-savable.png');
  expect(downloaded.name).toBe('still-savable.png');
  expect(downloaded.data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
  await expect(row.locator('.btn-save')).toHaveText('Saved');
  await expect(row.locator('[data-guest-status]')).toHaveText('Saved');
  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

test('per-file strip is locked on accept and the global toggle replicates state', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const originalJpeg = Buffer.from(buildJpeg({ tiff: sampleExif(true), extra: true }));
  const jpegPath = writeFixture(dir, 'Photo Session.JPG', originalJpeg);
  const wav = Buffer.from(buildWav());
  const wavPath = writeFixture(dir, 'recording.dat', wav);

  // --- Disable stripping before accepting: original bytes are sent and locked ---
  {
    const host = await openHost(browser, relay.baseURL);
    const guest = await openGuest(browser, relay.baseURL);
    await host.page.locator('input[type=file]').setInputFiles(jpegPath);
    const row = host.page.locator('li.file-row').first();
    const fileToggle = row.locator('.file-strip input[type=checkbox]');
    await expect(fileToggle).toBeVisible();
    await expect(fileToggle).toBeChecked();
    await fileToggle.uncheck();
    await expect(row.locator('.file-strip input[type=checkbox]')).not.toBeChecked();
    await expect(host.page.getByText('Share this file?')).toHaveCount(0);
    await row.getByRole('button', { name: 'Accept', exact: true }).click();
    await expect(row.locator('.file-strip')).toHaveCount(0);
    await expect(row.locator('select')).toHaveCount(0);
    await expect(row.locator('.preview-open')).toBeVisible();
    await expect(row.getByRole('button', { name: 'Metadata' })).toBeEnabled();
    await expect(row.getByRole('button', { name: 'Remove' })).toBeVisible();
    await expect(host.page.locator('.file-state')).toHaveCount(0);
    const link = await waitForLink(host.page);

    const { hostSas, guestSas } = await joinAsGuest(host.page, guest.page, link);
    expect(hostSas).toEqual(guestSas);
    await acceptGuest(host.page, guest.page);
    await expect(guest.page.locator('li.transfer-row').first().locator('[data-guest-status]')).toHaveText('Available');
    const dl = await saveGuestFile(guest.page, 'Photo Session.JPG');
    expect(dl.name).toBe('Photo Session.JPG');
    expect(dl.data.equals(originalJpeg)).toBe(true);
    await expectNoConsoleErrors([...host.errors, ...guest.errors]);
    await host.context.close();
    await guest.context.close();
  }

  // --- Global toggle applies to all pending eligible files, new files inherit it, content wins over extension ---
  {
    const host = await openHost(browser, relay.baseURL);
    const link = await waitForLink(host.page);
    const global = host.page.locator('[data-global-strip]');
    await expect(global).toBeChecked();
    await host.page.locator('input[type=file]').setInputFiles([jpegPath, wavPath]);
    await expect(host.page.locator('li.file-row')).toHaveCount(2);
    const toggles = host.page.locator('.file-strip input[type=checkbox]');
    await expect(toggles).toHaveCount(2);
    await expect(toggles.nth(0)).toBeChecked();
    await expect(toggles.nth(1)).toBeChecked();
    await expect(host.page.locator('li.file-row', { hasText: 'recording.dat' }).locator('.file-strip')).toBeVisible();

    // Per-file override makes the global control mixed; the next click applies to every pending file.
    await toggles.nth(1).uncheck();
    await expect(host.page.locator('.file-strip input[type=checkbox]').nth(1)).not.toBeChecked();
    expect(await global.evaluate((el) => el.indeterminate)).toBe(true);
    await global.click();
    await expect(global).not.toHaveJSProperty('indeterminate', true);
    await expect(host.page.locator('.file-strip input[type=checkbox]').nth(0)).toBeChecked();
    await expect(host.page.locator('.file-strip input[type=checkbox]').nth(1)).toBeChecked();

    await global.click();
    await expect(host.page.locator('.file-strip input[type=checkbox]').nth(0)).not.toBeChecked();
    await expect(host.page.locator('.file-strip input[type=checkbox]').nth(1)).not.toBeChecked();

    // A newly added file follows the current global default.
    const anotherPath = writeFixture(dir, 'third.png', buildPng());
    await host.page.locator('input[type=file]').setInputFiles(anotherPath);
    const third = host.page.locator('li.file-row', { hasText: 'third.png' }).locator('.file-strip input[type=checkbox]');
    await expect(third).toBeVisible();
    await expect(third).not.toBeChecked();
    await global.click();
    await expect(host.page.locator('.file-strip input[type=checkbox]')).toHaveCount(3);
    for (let i = 0; i < 3; i++) await expect(host.page.locator('.file-strip input[type=checkbox]').nth(i)).toBeChecked();

    await host.page.getByRole('button', { name: 'Accept all' }).click();
    await expect(host.page.locator('li.file-row.is-pending')).toHaveCount(0);
    await expect(host.page.locator('.file-strip')).toHaveCount(0);
    await expect(host.page.locator('.file-row.transfer-row')).toHaveCount(3);
    let acceptedRows = 0;
    for (const acceptedRow of await host.page.locator('.file-row.transfer-row').all()) {
      await expect(acceptedRow.locator('.entry-preview-slot')).toBeVisible();
      await expect(acceptedRow.getByRole('button', { name: 'Metadata' })).toBeEnabled();
      await expect(acceptedRow.getByRole('button', { name: 'Remove' })).toBeVisible();
      acceptedRows += 1;
    }
    expect(acceptedRows).toBe(3);
    expect(await waitForLink(host.page)).toBe(link);
    await expectNoConsoleErrors(host.errors);
    await host.context.close();
  }
});

test('unsupported and malformed files require explicit confirmation and never silently pass', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const binBytes = randomBytes(4096);
  const brokenPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('not a real png chunk stream')]);
  const binPath = writeFixture(dir, 'archive.bin', binBytes);
  const brokenPath = writeFixture(dir, 'broken.png', brokenPng);

  const host = await openHost(browser, relay.baseURL);
  const guest = await openGuest(browser, relay.baseURL);
  const link = await waitForLink(host.page);
  await host.page.locator('input[type=file]').setInputFiles([binPath, brokenPath]);
  const binRow = host.page.locator('li.file-row', { hasText: 'archive.bin' });
  const brokenRow = host.page.locator('li.file-row', { hasText: 'broken.png' });
  await expect(binRow).toHaveClass(/is-pending/);
  await expect(binRow).toContainText('Not inspected');
  await expect(brokenRow.getByRole('button', { name: 'Share original without stripping' })).toBeVisible();
  expect(await waitForLink(host.page)).toBe(link);

  // Acknowledging the unsupported file alone is not enough while the PNG is still failing closed.
  await binRow.getByRole('button', { name: 'Send unchanged' }).click();
  await expect(binRow).not.toHaveClass(/is-pending/);
  expect(await waitForLink(host.page)).toBe(link);

  // Explicit Keep-all is the only way to send the original malformed file.
  await brokenRow.getByRole('button', { name: 'Share original without stripping' }).click();
  await expect(host.page.locator('li.file-row.is-pending')).toHaveCount(0);
  expect(await waitForLink(host.page)).toBe(link);
  await brokenRow.getByRole('button', { name: 'Metadata' }).click();
  await expect(host.page.locator('.metadata-window')).toContainText('Metadata could not be parsed');
  await host.page.locator('.metadata-window-close').click();

  const { hostSas, guestSas } = await joinAsGuest(host.page, guest.page, link);
  expect(hostSas).toEqual(guestSas);
  await acceptGuest(host.page, guest.page);
  await expect(guest.page.locator('li.transfer-row').first().locator('[data-guest-status]')).toHaveText('Available');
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

test('pause, resume, and interrupted transport recover from committed bytes', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const bytes = randomBytes(16 * 1024 * 1024 + 123);
  const hash = nodeCrypto.createHash('sha256').update(bytes).digest('hex');
  const filePath = writeFixture(dir, 'payload.bin', bytes);

  const host = await openHost(browser, relay.baseURL, { hooks: true });
  const guest = await openGuest(browser, relay.baseURL);
  await guest.context.addInitScript(transportKillInitScript);
  await host.page.locator('input[type=file]').setInputFiles(filePath);
  await host.page.getByRole('button', { name: 'Send unchanged' }).click();
  const link = await waitForLink(host.page);
  const { hostSas, guestSas } = await joinAsGuest(host.page, guest.page, link);
  expect(hostSas).toEqual(guestSas);
  await acceptGuest(host.page, guest.page);
  await clickGuestDownload(guest.page, 'payload.bin');

  await host.page.waitForFunction(() => {
    const p = document.querySelector('[data-client-bar]');
    return p && Number(p.value) > 0.02;
  }, null, { timeout: 30000 });
  // Invoke the real button handler synchronously: this avoids Playwright's
  // actionability delay letting a fast local transfer finish before the click.
  const pausedClicked = await host.page.evaluate(() => {
    const button = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Pause all');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  });
  expect(pausedClicked).toBe(true);
  await expect(host.page.locator('.client-row.is-paused')).toHaveCount(1, { timeout: 30000 });
  await expect(host.page.getByText('Transfer paused', { exact: true })).toHaveCount(0);
  await expect(guest.page.locator('li.transfer-row.is-paused')).toHaveCount(1, { timeout: 30000 });
  await expect(guest.page.locator('.callout-warn')).toHaveCount(0);
  await expect(host.page.getByRole('button', { name: 'Pause all', exact: true })).toHaveCount(0);
  await expect(host.page.getByRole('button', { name: 'Resume all', exact: true })).toHaveCount(1);
  await expect(host.page.locator('.client-row.is-accepted .client-actions')).toContainText('Resume');

  const pausedAt = await host.page.locator('[data-client-bar]').first().evaluate((el) => Number(el.value));
  await host.page.waitForTimeout(350);
  const stillPausedAt = await guest.page.locator('[data-guest-bar]').first().evaluate((el) => Number(el.value));
  expect(stillPausedAt).toBeGreaterThan(0);
  expect(Math.abs(stillPausedAt - pausedAt)).toBeLessThan(0.05);

  await host.page.getByRole('button', { name: 'Resume all' }).click();
  await expect(guest.page.locator('li.transfer-row.is-paused')).toHaveCount(0, { timeout: 15000 });
  await host.page.waitForFunction((min) => {
    const p = document.querySelector('[data-client-bar]');
    return p && Number(p.value) > min;
  }, 0.25, { timeout: 30000 });

  // Simulate a hard transport failure from the host's side while bytes are in flight.
  await host.page.evaluate(() => window.__p2ptransferKillLatestPc());
  const hostPcCount = await host.page.evaluate(() => window.__p2ptransferPcs.length);
  expect(hostPcCount).toBeGreaterThan(0);

  await expect(guest.page.locator('li.transfer-row.is-complete').first()).toBeVisible({ timeout: 90000 });
  await expect(host.page.locator('#window-title')).toHaveText('Transfer complete', { timeout: 90000 });
  // A second RTCPeerConnection proves the transport was renegotiated rather than the old one surviving.
  await expect.poll(() => host.page.evaluate(() => window.__p2ptransferPcs.length)).toBeGreaterThan(hostPcCount);

  const dl = await saveGuestFile(guest.page, 'payload.bin');
  expect(dl.data.length).toBe(bytes.length);
  expect(nodeCrypto.createHash('sha256').update(dl.data).digest('hex')).toBe(hash);
  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

test('a specific client can be paused and resumed without pausing the others', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const bytes = randomBytes(16 * 1024 * 1024 + 7);
  const filePath = writeFixture(dir, 'specific.bin', bytes);
  const host = await openHost(browser, relay.baseURL);
  const guest1 = await openGuest(browser, relay.baseURL);
  const guest2 = await openGuest(browser, relay.baseURL);
  await host.page.locator('input[type=file]').setInputFiles(filePath);
  await host.page.locator('li.file-row', { hasText: 'specific.bin' }).getByRole('button', { name: 'Send unchanged' }).click();
  const link = await waitForLink(host.page);
  await joinAndAccept(host.page, guest1.page, link);
  await joinAndAccept(host.page, guest2.page, link);
  await clickGuestDownload(guest1.page, 'specific.bin');
  await clickGuestDownload(guest2.page, 'specific.bin');

  await host.page.waitForFunction(() => {
    const bars = Array.from(document.querySelectorAll('[data-client-bar]'));
    return bars.length === 2 && bars.every((bar) => Number(bar.value) > 0);
  }, null, { timeout: 30000 });
  const pausedIndex = await host.page.evaluate(() => new Promise((resolve) => {
    const deadline = performance.now() + 30000;
    const attempt = () => {
      const rows = Array.from(document.querySelectorAll('.client-row.is-accepted'));
      for (let i = 0; i < rows.length; i += 1) {
        const button = Array.from(rows[i].querySelectorAll('button')).find((b) => b.textContent === 'Pause' && !b.disabled);
        if (button) {
          button.click();
          resolve(i);
          return;
        }
      }
      if (performance.now() > deadline) {
        resolve(-1);
        return;
      }
      requestAnimationFrame(attempt);
    };
    attempt();
  }));
  expect(pausedIndex).toBeGreaterThanOrEqual(0);
  const firstRow = host.page.locator('.client-row.is-accepted').nth(pausedIndex);
  const otherRow = host.page.locator('.client-row.is-accepted').nth(pausedIndex === 0 ? 1 : 0);
  const pausedGuest = pausedIndex === 0 ? guest1 : guest2;
  await expect(firstRow.locator('.client-status')).toHaveText('Paused', { timeout: 30000 });
  await expect(firstRow).toHaveClass(/is-paused/);
  await expect(firstRow.getByRole('button', { name: 'Resume', exact: true })).toBeEnabled();
  await expect(otherRow.locator('.client-status')).not.toHaveText('Paused');
  await expect(otherRow).not.toHaveClass(/is-paused/);
  await expect(pausedGuest.page.locator('li.transfer-row.is-paused').first()).toBeVisible({ timeout: 30000 });
  await expect(pausedGuest.page.locator('.callout-warn')).toHaveCount(0);

  await firstRow.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(guest1.page.locator('li.transfer-row.is-complete').first()).toBeVisible({ timeout: 90000 });
  await expect(guest2.page.locator('li.transfer-row.is-complete').first()).toBeVisible({ timeout: 90000 });
  await expect(host.page.locator('#window-title')).toHaveText('Transfer complete', { timeout: 90000 });
  await expectNoConsoleErrors([...host.errors, ...guest1.errors, ...guest2.errors]);
  await host.context.close();
  await guest1.context.close();
  await guest2.context.close();
});

test('a tampered client key changes the code and authentication blocks the transfer', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const pngPath = writeFixture(dir, 'secret-photo.png', buildPng());
  const attacker = nodeCrypto.createECDH('prime256v1');
  attacker.generateKeys();
  const attackerPub = attacker.getPublicKey().toString('base64url');

  const host = await openHost(browser, relay.baseURL);
  const guest = await openGuest(browser, relay.baseURL);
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
  // The host opens its relay socket as soon as the disclaimer is accepted, so
  // load the page again after installing the WebSocket route.
  await host.page.reload();
  await passDisclaimer(host.page);

  await host.page.locator('input[type=file]').setInputFiles(pngPath);
  await acceptAddedFiles(host.page);
  const link = await waitForLink(host.page);
  const { hostSas, guestSas } = await joinAsGuest(host.page, guest.page, link);
  expect(replaced).toBe(1);
  expect(hostSas).not.toEqual(guestSas);

  // Even if the host ignores the mismatch and accepts, key confirmation must fail.
  await host.page.locator('.client-row.is-pending').getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(guest.page.locator('h1')).toHaveText('Stopped by a security check', { timeout: 30000 });
  await expect(guest.page.locator('.terminal-body')).toContainText(/auth_failed|frame_auth/);
  await expect(guest.page.getByRole('button', { name: 'Accept files' })).toHaveCount(0);
  await expect(host.page.locator('#window-title')).not.toHaveText('Transfer complete');
  await expect(host.page.locator('.client-row.is-accepted')).toContainText('Stopped', { timeout: 30000 });
  await expect(host.page.locator('h1')).not.toHaveText('Stopped by a security check');
  await host.context.close();
  await guest.context.close();
});

test('host relay loss replaces the invite link and registers a new room with a fresh identity', async ({ browser, relay }) => {
  const context = await browser.newContext({ baseURL: relay.baseURL });
  const page = await context.newPage();
  const errors = trackErrors(page);
  const sockets = [];
  await page.routeWebSocket('**/ws', (ws) => {
    const server = ws.connectToServer();
    sockets.push({ ws, server });
  });
  await page.goto('/send');
  await passDisclaimer(page);
  const oldLink = await waitForLink(page);
  expect(sockets.length).toBe(1);

  const closing = Promise.allSettled([
    sockets[0].server.close({ code: 1011, reason: 'test outage' }),
    sockets[0].ws.close({ code: 1011, reason: 'test outage' }),
  ]);
  const notice = page.locator('.link-slot .link-offline');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('Server connection lost');
  await expect(page.locator('#link-input')).toHaveCount(0);
  await expect(page.locator('.link-slot').getByRole('button', { name: 'Copy link' })).toHaveCount(0);
  await closing;

  await expect(page.locator('#link-input')).toBeVisible({ timeout: 15000 });
  const newLink = await waitForLink(page);
  expect(newLink).not.toBe(oldLink);
  expect(new URL(newLink).hash).not.toBe(new URL(oldLink).hash);
  await expect(notice).toHaveCount(0);
  await expectNoConsoleErrors(errors);
  await context.close();
});

test('reject, guest decline before joining, invalid link and rejected links behave safely', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const pngPath = writeFixture(dir, 'photo.png', buildPng());

  // Invalid / incomplete links never attempt a session.
  const invalidContext = await browser.newContext({ baseURL: relay.baseURL });
  const invalid = await invalidContext.newPage();
  const invalidErrors = trackErrors(invalid);
  await invalid.goto('/receive/AAAAAAAAAAAAAAAAAAAAAA#k=AAAA');
  await expect(invalid.locator('h1')).toHaveText('This link cannot be used');
  await expect(invalid.locator('.terminal-body')).toContainText('public key');
  await expect(invalid.locator('.guest-layout')).toBeVisible();
  await expect(invalid.locator('.guest-screen')).toHaveCount(1);
  await expect(invalid.locator('#net-status')).toHaveCount(0);
  await expect(invalid.locator('#overall-progress')).toHaveCount(0);
  await invalid.goto('/receive/not-a-room#k=AAAA');
  await expect(invalid.locator('h1')).toHaveText('This link cannot be used');
  await invalid.goto('/receive/AAAAAAAAAAAAAAAAAAAAAA');
  await expect(invalid.locator('h1')).toHaveText('This link cannot be used');
  await expect(invalid.locator('.terminal-body')).toContainText('missing or invalid');
  await expectNoConsoleErrors(invalidErrors);
  await invalidContext.close();

  // Host denies the pending guest; the room link stays active while the host is active.
  const host = await openHost(browser, relay.baseURL);
  const guest = await openGuest(browser, relay.baseURL);
  await host.page.locator('input[type=file]').setInputFiles(pngPath);
  await acceptAddedFiles(host.page);
  const link = await waitForLink(host.page);
  const first = await joinAsGuest(host.page, guest.page, link);
  expect(first.hostSas).toEqual(first.guestSas);
  await host.page.locator('.client-row.is-pending').getByRole('button', { name: 'Deny', exact: true }).click();
  await expect(guest.page.locator('h1')).toHaveText('Session ended');
  await expect(guest.page.locator('.terminal-body')).toContainText('rejected');
  await expect(host.page.locator('.client-row.is-pending')).toHaveCount(0);
  expect(await waitForLink(host.page)).toBe(link);

  // A second guest can decline on the acknowledgement page before joining.
  const guest2 = await openGuest(browser, relay.baseURL);
  await guest2.page.goto(link);
  await expect(guest2.page.getByRole('heading', { name: 'Before you receive' })).toBeVisible();
  await expect(host.page.locator('.client-row.is-pending')).toHaveCount(0);
  await guest2.page.locator('.disclaimer-panel').getByRole('link', { name: 'Back to home' }).click();
  await expect(guest2.page).toHaveURL(/\/$/);
  await expect(host.page.locator('.client-row.is-pending')).toHaveCount(0);
  await expect(host.page.locator('#window-title')).toHaveText('Send files');
  await expect(host.page.locator('#window-title')).not.toHaveText('Transfer complete');
  expect(await waitForLink(host.page)).toBe(link);

  await expectNoConsoleErrors([...host.errors, ...guest.errors, ...guest2.errors]);
  await host.context.close();
  await guest.context.close();
  await guest2.context.close();
});

async function joinAndAccept(host, guest, link) {
  await guest.goto(link);
  await startGuest(guest);
  await guest.locator('.sas-mini-symbols').waitFor({ state: 'visible' });
  const pending = host.locator('.client-row.is-pending').last();
  await pending.waitFor({ state: 'visible' });
  const hostSas = await readHostSas(host);
  const guestSas = await readGuestSas(guest);
  expect(hostSas).toEqual(guestSas);
  const hostName = await pending.locator('.client-name').innerText();
  await expect(guest.locator('.guest-client-name')).toHaveText(hostName);
  await pending.getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(guest.locator('[data-guest-path]')).toContainText('Direct connection', { timeout: 25000 });
}

test('multiple clients receive concurrently, disconnected clients grey out, and slots can be removed', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const pngPath = writeFixture(dir, 'shared.png', buildPng());
  const host = await openHost(browser, relay.baseURL);
  const guest1 = await openGuest(browser, relay.baseURL);
  const guest2 = await openGuest(browser, relay.baseURL);
  await host.page.locator('input[type=file]').setInputFiles(pngPath);
  await acceptAddedFiles(host.page);
  const link = await waitForLink(host.page);

  await joinAndAccept(host.page, guest1.page, link);
  await startGuestDownload(guest1.page, 'shared.png');
  await expect(guest1.page.locator('li.transfer-row.is-complete').first()).toBeVisible({ timeout: 30000 });
  await expect(host.page.locator('.client-row.is-accepted')).toHaveCount(1);

  await joinAndAccept(host.page, guest2.page, link);
  await startGuestDownload(guest2.page, 'shared.png');
  await expect(guest2.page.locator('li.transfer-row.is-complete').first()).toBeVisible({ timeout: 30000 });
  await expect(host.page.locator('#window-title')).toHaveText('Transfer complete', { timeout: 30000 });
  await expect(host.page.locator('.client-row')).toHaveCount(2);
  await expect(host.page.locator('.client-row.is-complete')).toHaveCount(2);
  await expect(host.page.locator('.count-badge')).toHaveText('2 / 20');
  await expect(host.page.locator('[data-client-bar]')).toHaveCount(2);
  const completedBars = await host.page.locator('[data-client-bar]').evaluateAll((bars) => bars.map((bar) => Number(bar.value)));
  expect(completedBars).toEqual([1, 1]);

  const dl = await saveGuestFile(guest2.page, 'shared.png');
  expect(dl.name).toBe('shared.png');

  // Closing one guest keeps its row in the list, greyed out; the other stays live.
  await guest1.context.close();
  await expect(host.page.locator('.client-row.is-offline')).toHaveCount(1, { timeout: 20000 });
  await expect(host.page.locator('.client-row.is-offline')).toContainText('Disconnected');
  await expect(host.page.locator('.client-row.is-complete')).toHaveCount(1);

  host.page.once('dialog', (dialog) => dialog.accept());
  await host.page.locator('.client-row.is-offline').getByRole('button', { name: 'Remove' }).click();
  await expect(host.page.locator('.client-row')).toHaveCount(1);
  await expect(host.page.locator('.count-badge')).toHaveText('1 / 20');

  await expectNoConsoleErrors([...host.errors, ...guest2.errors]);
  await host.context.close();
  await guest2.context.close();
});

test('the app window keeps margins on big screens and fills phones and tablets', async ({ page }) => {
  const errors = trackErrors(page);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/send');
  await page.locator('.app-window').waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'I understand - choose files' }).click();

  const boxAt = async () => {
    const box = await page.locator('.app-window').boundingBox();
    expect(box).not.toBeNull();
    return box;
  };
  const fullHd = await boxAt();
  expect(fullHd.width).toBeLessThanOrEqual(1820);
  expect(fullHd.height).toBeLessThanOrEqual(1024);
  expect(fullHd.x).toBeGreaterThanOrEqual(50);
  expect(fullHd.y).toBeGreaterThanOrEqual(50);
  expect(1920 - (fullHd.x + fullHd.width)).toBeGreaterThanOrEqual(50);
  expect(1080 - (fullHd.y + fullHd.height)).toBeGreaterThanOrEqual(50);
  const fullHdClient = await page.locator('.client-panel').boundingBox();
  const fullHdMain = await page.locator('.host-main').boundingBox();
  expect(fullHdClient.width).toBeGreaterThan(420);
  expect(fullHdMain.width).toBeGreaterThan(900);
  expect(Number(await page.locator('.app-window').evaluate((el) => getComputedStyle(el).opacity))).toBeGreaterThan(0.7);
  expect(Number(await page.locator('.app-window').evaluate((el) => getComputedStyle(el).opacity))).toBeLessThan(1);
  await expect(page.locator('#bg')).toHaveCSS('display', 'block');

  await page.setViewportSize({ width: 3840, height: 2160 });
  await page.waitForTimeout(80);
  const uhd = await boxAt();
  expect(uhd.width).toBeLessThanOrEqual(1820);
  expect(uhd.height).toBeLessThanOrEqual(1024);
  expect(uhd.x).toBeGreaterThanOrEqual(50);
  expect(uhd.y).toBeGreaterThanOrEqual(50);
  const uhdClient = await page.locator('.client-panel').boundingBox();
  expect(uhdClient.width).toBeGreaterThan(fullHdClient.width);

  for (const size of [{ width: 768, height: 1024 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await page.waitForTimeout(80);
    const box = await boxAt();
    expect(Math.abs(box.x)).toBeLessThan(1);
    expect(Math.abs(box.y)).toBeLessThan(1);
    expect(Math.abs(box.width - size.width)).toBeLessThan(1);
    expect(Math.abs(box.height - size.height)).toBeLessThan(2);
    expect(Number(await page.locator('.app-window').evaluate((el) => getComputedStyle(el).opacity))).toBe(1);
    await expect(page.locator('#bg')).toHaveCSS('display', 'none');
    await expect(page.locator('.files-panel')).not.toContainText('null');
    await expect(page.locator('.client-panel')).not.toContainText('null');
    await expect(page.locator('.pager')).toHaveCount(0);
  }
  await expect(page.locator('#net-status')).toHaveCount(0);
  await expect(page.locator('#overall-progress')).toHaveCount(0);
  await expect(page.locator('.link-state')).toHaveCount(0);
  await expectNoConsoleErrors(errors);
});

test('landing background animates without stats and avoids backdrop blur', async ({ page }) => {
  const errors = trackErrors(page);
  await page.route('**/api/stats', (route) => route.fulfill({
    status: 503, contentType: 'application/json', body: '{}',
  }));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/');
  const canvas = page.locator('#bg');
  await expect(page.locator('[data-stats-panel]')).toBeHidden();
  await expect.poll(() => canvas.evaluate((node) => node.toDataURL().length)).toBeGreaterThan(1000);
  const first = await canvas.evaluate((node) => node.toDataURL());
  await expect.poll(() => canvas.evaluate((node) => node.toDataURL())).not.toBe(first);
  const filters = await page.locator('.landing *').evaluateAll((nodes) => nodes.map((node) => {
    const style = getComputedStyle(node);
    return style.backdropFilter || style.webkitBackdropFilter || 'none';
  }));
  expect(filters.every((value) => value === 'none')).toBe(true);
  await expectNoConsoleErrors(errors, [/status of 503/]);
});

test('landing background stays static when reduced motion is requested', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/');
  const canvas = page.locator('#bg');
  await expect.poll(() => canvas.evaluate((node) => node.toDataURL().length)).toBeGreaterThan(1000);
  const first = await canvas.evaluate((node) => node.toDataURL());
  await page.waitForTimeout(350);
  const second = await canvas.evaluate((node) => node.toDataURL());
  expect(second).toBe(first);
});

test('landing background does not draw while hidden and resumes when shown', async ({ page }) => {
  await page.addInitScript(() => {
    window.__backgroundDrawCalls = 0;
    for (const name of ['fill', 'stroke', 'fillRect']) {
      const original = CanvasRenderingContext2D.prototype[name];
      CanvasRenderingContext2D.prototype[name] = function patchedDraw(...args) {
        window.__backgroundDrawCalls += 1;
        return original.apply(this, args);
      };
    }
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/');
  const canvas = page.locator('#bg');
  await expect.poll(() => page.evaluate(() => window.__backgroundDrawCalls)).toBeGreaterThan(5);
  await canvas.evaluate((node) => { node.style.display = 'none'; });
  await page.waitForTimeout(150);
  const hiddenCalls = await page.evaluate(() => window.__backgroundDrawCalls);
  await page.waitForTimeout(350);
  expect(await page.evaluate(() => window.__backgroundDrawCalls)).toBe(hiddenCalls);
  await canvas.evaluate((node) => { node.style.removeProperty('display'); });
  await expect.poll(() => page.evaluate(() => window.__backgroundDrawCalls)).toBeGreaterThan(hiddenCalls);
});

test('window close shows an XP confirmation dialog only on active pages; acknowledgement closes directly', async ({ browser, relay }) => {
  const acknowledgement = await browser.newContext({ baseURL: relay.baseURL });
  const ackPage = await acknowledgement.newPage();
  const ackErrors = trackErrors(ackPage);
  await ackPage.goto('/send');
  await expect(ackPage.locator('h1')).toHaveText('Before you send');
  await ackPage.locator('.titlebar-close').click();
  await expect(ackPage).toHaveURL(/\/$/);
  await expect(ackPage.locator('.xp-dialog')).toHaveCount(0);
  await expectNoConsoleErrors(ackErrors);
  await acknowledgement.close();

  const host = await openHost(browser, relay.baseURL);
  const page = host.page;
  const dialog = page.locator('.xp-dialog');
  const backdrop = page.locator('.xp-modal-backdrop');

  await page.locator('.titlebar-close').click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Close P2PTransfer?');
  await expect(backdrop).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('#window-title')).toHaveText('Send files');

  await page.locator('.titlebar-close').click();
  await expect(dialog).toBeVisible();
  await backdrop.click({ position: { x: 4, y: 4 } });
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.files-panel')).toBeVisible();

  await page.locator('.titlebar-close').click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'OK' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('h1')).toHaveText('Send files without the upload.');
  await expectNoConsoleErrors(host.errors);
  await host.context.close();
});

test('desktop host keeps slots stable and paginates files using available height', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const paths = [];
  for (let i = 1; i <= 12; i++) paths.push(writeFixture(dir, `page-${i}.png`, buildPng({ author: `Alice ${i}` })));
  const host = await openHost(browser, relay.baseURL);
  await host.page.setViewportSize({ width: 1440, height: 900 });
  await host.page.waitForTimeout(120);
  const link = await waitForLink(host.page);
  const before = await host.page.locator('.files-panel').boundingBox();

  await host.page.locator('input[type=file]').setInputFiles(paths);
  await host.page.locator('.file-row').first().waitFor({ state: 'visible' });
  const filePager = host.page.locator('[data-file-pager]');
  await expect(filePager).toBeVisible();
  await expect(filePager.locator('.pager-label')).toHaveText(/Page \d+ of \d+/);
  const visibleRows = await host.page.locator('[data-file-viewport] .file-row').count();
  expect(visibleRows).toBeGreaterThan(0);
  expect(visibleRows).toBeLessThan(12);

  const labelBefore = await filePager.locator('.pager-label').innerText();
  await filePager.getByRole('button', { name: 'Previous' }).click();
  await expect(filePager.locator('.pager-label')).not.toHaveText(labelBefore);
  const afterPaging = await host.page.locator('.files-panel').boundingBox();
  expect(Math.abs(afterPaging.y - before.y)).toBeLessThan(1);
  expect(Math.abs(afterPaging.height - before.height)).toBeLessThan(1);
  const body = await host.page.locator('.window-body').evaluate((el) => ({ sh: el.scrollHeight, ch: el.clientHeight }));
  expect(body.sh).toBeLessThanOrEqual(body.ch + 1);

  await host.page.getByRole('button', { name: 'Accept all' }).click();
  await expect(host.page.locator('.file-row.is-pending')).toHaveCount(0);
  expect(await waitForLink(host.page)).toBe(link);
  const afterAccept = await host.page.locator('.files-panel').boundingBox();
  expect(Math.abs(afterAccept.y - before.y)).toBeLessThan(1);
  expect(Math.abs(afterAccept.height - before.height)).toBeLessThan(1);
  await expect(host.page.locator('[data-client-pager]')).toBeVisible();
  await expect(host.page.locator('[data-client-pager] .pager-label')).toHaveText('Page 1 of 1');
  await expectNoConsoleErrors(host.errors);
  await host.context.close();
});

test('manifest edits while a guest is pending send the current snapshot after approval', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const firstPath = writeFixture(dir, 'pending-first.png', buildPng({ author: 'Alice First' }));
  const secondPath = writeFixture(dir, 'pending-second.png', buildPng({ author: 'Alice Second' }));
  const host = await openHost(browser, relay.baseURL);
  const guest = await openGuest(browser, relay.baseURL);
  await host.page.locator('input[type=file]').setInputFiles(firstPath);
  await acceptAddedFiles(host.page);
  const link = await waitForLink(host.page);
  const { hostSas, guestSas } = await joinAsGuest(host.page, guest.page, link);
  expect(hostSas).toEqual(guestSas);

  // Edit the shared list before approving the pending guest.
  await host.page.locator('input[type=file]').setInputFiles(secondPath);
  await acceptAddedFiles(host.page);
  await host.page.locator('li.transfer-row', { hasText: 'pending-first.png' }).getByRole('button', { name: 'Remove' }).click();
  await expect(host.page.locator('li.transfer-row', { hasText: 'pending-first.png' })).toHaveCount(0);

  await host.page.locator('.client-row.is-pending').getByRole('button', { name: 'Accept', exact: true }).click();
  const row = guest.page.locator('li.transfer-row', { hasText: 'pending-second.png' });
  await expect(row).toHaveCount(1, { timeout: 30000 });
  await expect(row.locator('[data-guest-status]')).toHaveText('Available');
  await startGuestDownload(guest.page, 'pending-second.png');
  await expect(row).toHaveClass(/is-complete/, { timeout: 30000 });
  await expect(guest.page.locator('li.transfer-row', { hasText: 'pending-first.png' })).toHaveCount(0);
  await expect(guest.page.getByRole('button', { name: 'Accept files' })).toHaveCount(0);
  await expect(host.page.locator('#window-title')).toHaveText('Transfer complete', { timeout: 30000 });
  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

test('host adds and removes files while clients stay connected and downloaded files stay listed', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const firstPath = writeFixture(dir, 'first.png', buildPng());
  const largeBytes = randomBytes(48 * 1024 * 1024 + 17);
  const largePath = writeFixture(dir, 'large.bin', largeBytes);
  const smallBytes = randomBytes(2048);
  const smallPath = writeFixture(dir, 'small.bin', smallBytes);
  const host = await openHost(browser, relay.baseURL);
  const guest = await openGuest(browser, relay.baseURL);
  await host.context.addInitScript(wsCaptureInitScript);
  await guest.context.addInitScript(wsCaptureInitScript);
  await host.page.reload();
  await passDisclaimer(host.page);
  await host.page.locator('input[type=file]').setInputFiles(firstPath);
  await acceptAddedFiles(host.page);
  const link = await waitForLink(host.page);
  await joinAndAccept(host.page, guest.page, link);
  const firstGuest = guest.page.locator('li.transfer-row', { hasText: 'first.png' });
  const firstDownload = await saveGuestFile(guest.page, 'first.png');
  await expect(firstGuest).toHaveClass(/is-complete/, { timeout: 30000 });
  expect(firstDownload.data.length).toBeGreaterThan(0);
  await expect(firstGuest.locator('.btn-save')).toHaveText('Saved');
  await expect(firstGuest.locator('[data-guest-status]')).toHaveText('Saved');
  await expect(guest.page.locator('.guest-header')).toBeVisible();
  await expect(guest.page.locator('#window-title')).toHaveText('Direct transfer');
  await expect(guest.page.getByRole('heading', { name: 'All files received' })).toHaveCount(0);
  await expect(guest.page.getByRole('button', { name: 'Save all files' })).toHaveCount(0);

  // Add a large file after every current file is saved: the guest updates
  // automatically and stays in the active session without another prompt.
  await host.page.locator('input[type=file]').setInputFiles(largePath);
  const largePending = host.page.locator('li.file-row', { hasText: 'large.bin' });
  await largePending.getByRole('button', { name: 'Send unchanged' }).click();
  const largeGuest = guest.page.locator('li.transfer-row', { hasText: 'large.bin' });
  await expect(largeGuest).toBeVisible({ timeout: 15000 });
  await expect(largeGuest.locator('[data-guest-status]')).toHaveText('Available');
  await expect(guest.page.getByRole('button', { name: 'Accept files' })).toHaveCount(0);
  const largeHost = host.page.locator('li.transfer-row', { hasText: 'large.bin' });
  await expect(host.page.locator('.file-state')).toHaveCount(0);
  await expect(largeHost.locator('[data-transfer-bar]')).toHaveJSProperty('value', 0);
  await host.page.waitForTimeout(500);
  await expect(largeGuest.locator('[data-guest-status]')).toHaveText('Available');
  await clickGuestDownload(guest.page, 'large.bin');
  await expect.poll(() => largeHost.locator('[data-transfer-bar]').evaluate((bar) => Number(bar.value))).toBeGreaterThan(0.005, { timeout: 15000 });
  await expect.poll(() => largeGuest.locator('[data-guest-bar]').evaluate((bar) => Number(bar.value))).toBeGreaterThan(0, { timeout: 15000 });

  // Remove the large file while it is being sent: both sides drop it and partial bytes are discarded.
  await largeHost.getByRole('button', { name: 'Remove' }).evaluate((button) => button.click());
  await expect(largeHost).toHaveCount(0);
  await expect(largeGuest).toHaveCount(0, { timeout: 15000 });
  await expect(guest.page.locator('li.transfer-row.is-complete').first()).toBeVisible({ timeout: 30000 });
  await expect(guest.page.locator('.guest-header')).toBeVisible();
  await expect(guest.page.locator('.guest-header')).not.toContainText('Disconnected');
  await expect(guest.page.locator('.terminal-body')).toHaveCount(0);
  await expect(host.page.locator('.client-row.is-accepted')).toHaveCount(1);

  // Add another file; the guest receives it, downloads it, and keeps it after the host removes it.
  await host.page.locator('input[type=file]').setInputFiles(smallPath);
  const smallPending = host.page.locator('li.file-row', { hasText: 'small.bin' });
  await smallPending.getByRole('button', { name: 'Send unchanged' }).click();
  const smallGuest = guest.page.locator('li.transfer-row', { hasText: 'small.bin' });
  await expect(smallGuest).toBeVisible({ timeout: 15000 });
  await expect(smallGuest.locator('[data-guest-status]')).toHaveText('Available');
  await host.page.waitForTimeout(500);
  await expect(smallGuest.locator('[data-guest-status]')).toHaveText('Available');
  const downloaded = await saveGuestFile(guest.page, 'small.bin');
  expect(downloaded.data.equals(smallBytes)).toBe(true);
  await expect(smallGuest.locator('.btn-save')).toHaveText('Saved');
  await expect(smallGuest.locator('.btn-save')).toBeEnabled();
  await expect(smallGuest.locator('.btn-save')).toHaveClass(/is-saved/);

  const smallHost = host.page.locator('li.transfer-row', { hasText: 'small.bin' });
  await smallHost.getByRole('button', { name: 'Remove' }).click();
  await expect(smallHost).toHaveCount(0);
  await expect(smallGuest).toHaveClass(/is-retained/, { timeout: 15000 });
  await expect(smallGuest.locator('.btn-save')).toBeDisabled();
  await expect(smallGuest.locator('.btn-save')).toHaveText('Saved');
  await expect(smallGuest.locator('.btn-save')).toHaveClass(/is-saved/);
  await expect(host.page.locator('li.transfer-row', { hasText: 'first.png' })).toHaveCount(1);
  await expect(guest.page.locator('li.transfer-row', { hasText: 'first.png' })).toHaveCount(1);
  const hostFrames = await host.page.evaluate(() => window.__p2ptransferWsFrames || []);
  const guestFrames = await guest.page.evaluate(() => window.__p2ptransferWsFrames || []);
  const relayTranscript = [...hostFrames, ...guestFrames].join('\n');
  expect(relayTranscript.length).toBeGreaterThan(100);
  for (const name of ['first.png', 'large.bin', 'small.bin']) expect(relayTranscript).not.toContain(name);
  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

test('removing the last active file keeps the client connected for a later file', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const activeBytes = randomBytes(32 * 1024 * 1024 + 11);
  const activePath = writeFixture(dir, 'active-last.bin', activeBytes);
  const laterBytes = randomBytes(1536);
  const laterPath = writeFixture(dir, 'later.bin', laterBytes);
  const host = await openHost(browser, relay.baseURL);
  const guest = await openGuest(browser, relay.baseURL);

  await host.page.locator('input[type=file]').setInputFiles(activePath);
  await host.page.locator('li.file-row', { hasText: 'active-last.bin' }).getByRole('button', { name: 'Send unchanged' }).click();
  const link = await waitForLink(host.page);
  await joinAndAccept(host.page, guest.page, link);

  const activeHost = host.page.locator('li.transfer-row', { hasText: 'active-last.bin' });
  const activeGuest = guest.page.locator('li.transfer-row', { hasText: 'active-last.bin' });
  await expect(activeGuest.locator('[data-guest-status]')).toHaveText('Available');
  await clickGuestDownload(guest.page, 'active-last.bin');
  await expect.poll(() => activeHost.locator('[data-transfer-bar]').evaluate((bar) => Number(bar.value))).toBeGreaterThan(0.005, { timeout: 15000 });

  await activeHost.getByRole('button', { name: 'Remove' }).evaluate((button) => button.click());
  await expect(activeHost).toHaveCount(0);
  await expect(activeGuest).toHaveCount(0, { timeout: 15000 });
  await expect(guest.page.locator('li.transfer-row')).toHaveCount(0);
  await expect(guest.page.locator('.guest-header')).toBeVisible();
  await expect(guest.page.locator('.guest-header')).not.toContainText('Disconnected');
  await expect(guest.page.locator('.terminal-body')).toHaveCount(0);
  await expect(guest.page.locator('#window-title')).toHaveText('Waiting for files');
  await expect(host.page.locator('.client-row.is-accepted .client-status')).toHaveText('Connected', { timeout: 15000 });

  await host.page.locator('input[type=file]').setInputFiles(laterPath);
  await host.page.locator('li.file-row', { hasText: 'later.bin' }).getByRole('button', { name: 'Send unchanged' }).click();
  const laterGuest = guest.page.locator('li.transfer-row', { hasText: 'later.bin' });
  await expect(laterGuest).toHaveCount(1, { timeout: 15000 });
  await expect(laterGuest.locator('[data-guest-status]')).toHaveText('Available');
  const downloaded = await saveGuestFile(guest.page, 'later.bin');
  expect(downloaded.data.equals(laterBytes)).toBe(true);
  await expect(laterGuest.locator('[data-guest-status]')).toHaveText('Saved', { timeout: 30000 });
  await expect(guest.page.locator('#window-title')).toHaveText('Direct transfer');
  await expect(guest.page.locator('.terminal-body')).toHaveCount(0);
  await expectNoConsoleErrors([...host.errors, ...guest.errors]);
  await host.context.close();
  await guest.context.close();
});

test('host file progress averages client progress and resumes synchronized edits after transport loss', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const bytes = randomBytes(12 * 1024 * 1024 + 5);
  const payloadPath = writeFixture(dir, 'joint.bin', bytes);
  const host = await openHost(browser, relay.baseURL, { hooks: true });
  const guest1 = await openGuest(browser, relay.baseURL);
  const guest2 = await openGuest(browser, relay.baseURL);
  await guest1.context.addInitScript(transportKillInitScript);
  await host.page.locator('input[type=file]').setInputFiles(payloadPath);
  await host.page.locator('li.file-row', { hasText: 'joint.bin' }).getByRole('button', { name: 'Send unchanged' }).click();
  const link = await waitForLink(host.page);
  await joinAndAccept(host.page, guest1.page, link);
  await joinAndAccept(host.page, guest2.page, link);
  await clickGuestDownload(guest1.page, 'joint.bin');
  await clickGuestDownload(guest2.page, 'joint.bin');
  await host.page.waitForFunction(() => {
    const bars = Array.from(document.querySelectorAll('[data-client-bar]'));
    return bars.length === 2 && bars.every((bar) => Number(bar.value) > 0.01);
  }, null, { timeout: 30000 });
  const pausedClicked = await host.page.evaluate(() => {
    const button = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === 'Pause all');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  });
  expect(pausedClicked).toBe(true);
  await expect(host.page.locator('.client-row.is-paused')).toHaveCount(2, { timeout: 30000 });
  await expect(host.page.getByText('Transfer paused', { exact: true })).toHaveCount(0);
  await expect(host.page.getByRole('button', { name: 'Pause all', exact: true })).toHaveCount(0);
  await expect(host.page.getByRole('button', { name: 'Resume all', exact: true })).toHaveCount(1);
  const clientBars = await host.page.locator('[data-client-bar]').evaluateAll((bars) => bars.map((bar) => Number(bar.value)));
  const combined = await host.page.locator('[data-transfer-bar]').first().evaluate((bar) => Number(bar.value));
  const average = clientBars.reduce((sum, value) => sum + value, 0) / clientBars.length;
  expect(Math.abs(combined - average)).toBeLessThan(0.03);

  // Kill one direct transport, change the list while it reconnects, and verify reconciliation.
  await guest1.page.evaluate(() => window.__p2ptransferKillLatestPc());
  const extraBytes = randomBytes(1024);
  const extraPath = writeFixture(dir, 'late.bin', extraBytes);
  await host.page.locator('input[type=file]').setInputFiles(extraPath);
  await host.page.locator('li.file-row', { hasText: 'late.bin' }).getByRole('button', { name: 'Send unchanged' }).click();
  const lateHost = host.page.locator('li.transfer-row', { hasText: 'late.bin' });
  await expect(lateHost).toBeVisible({ timeout: 15000 });
  await expect(guest1.page.locator('li.transfer-row', { hasText: 'late.bin' })).toHaveCount(1, { timeout: 30000 });
  await expect(guest2.page.locator('li.transfer-row', { hasText: 'late.bin' })).toHaveCount(1, { timeout: 30000 });
  await clickGuestDownload(guest1.page, 'late.bin');
  await clickGuestDownload(guest2.page, 'late.bin');
  await expect(host.page.locator('.client-row.is-offline')).toHaveCount(0, { timeout: 30000 });
  await host.page.getByRole('button', { name: 'Resume all' }).click();
  await expect(host.page.locator('#window-title')).toHaveText('Transfer complete', { timeout: 90000 });
  for (const guest of [guest1, guest2]) {
    await expect(guest.page.locator('li.transfer-row.is-complete').first()).toBeVisible({ timeout: 90000 });
    const payload = await saveGuestFile(guest.page, 'joint.bin');
    expect(payload.data.equals(bytes)).toBe(true);
    const late = await saveGuestFile(guest.page, 'late.bin');
    expect(late.data.equals(extraBytes)).toBe(true);
  }
  await expectNoConsoleErrors([...host.errors, ...guest1.errors, ...guest2.errors]);
  await host.context.close();
  await guest1.context.close();
  await guest2.context.close();
});

test('host file progress follows automatically accepted clients on the same download', async ({ browser, relay }, testInfo) => {
  const dir = testDir(testInfo);
  const pngPath = writeFixture(dir, 'counted.png', buildPng());
  const host = await openHost(browser, relay.baseURL);
  const guest1 = await openGuest(browser, relay.baseURL);
  const guest2 = await openGuest(browser, relay.baseURL);
  await host.page.locator('input[type=file]').setInputFiles(pngPath);
  await acceptAddedFiles(host.page);
  const link = await waitForLink(host.page);

  await joinAsGuest(host.page, guest1.page, link);
  await host.page.locator('.client-row.is-pending').getByRole('button', { name: 'Accept', exact: true }).click();
  await startGuestDownload(guest1.page, 'counted.png');
  await expect(guest1.page.locator('li.transfer-row.is-complete').first()).toBeVisible({ timeout: 30000 });
  const hostBar = host.page.locator('[data-transfer-bar]').first();
  const hostRow = host.page.locator('li.transfer-row').first();
  await expect(hostBar).toHaveJSProperty('value', 1);
  await expect(hostRow).toHaveClass(/is-complete/);
  await expect(host.page.locator('[data-transfer-state]')).toHaveCount(0);
  await expect(guest1.page.getByRole('button', { name: 'Accept files' })).toHaveCount(0);

  const second = await joinAsGuest(host.page, guest2.page, link);
  expect(second.hostSas).toEqual(second.guestSas);
  await host.page.locator('.client-row.is-pending').getByRole('button', { name: 'Accept', exact: true }).click();
  await startGuestDownload(guest2.page, 'counted.png');
  await expect(guest2.page.locator('li.transfer-row.is-complete').first()).toBeVisible({ timeout: 30000 });
  await expect(host.page.locator('#window-title')).toHaveText('Transfer complete', { timeout: 30000 });
  await expect(hostBar).toHaveJSProperty('value', 1);
  await expectNoConsoleErrors([...host.errors, ...guest1.errors, ...guest2.errors]);
  await host.context.close();
  await guest1.context.close();
  await guest2.context.close();
});
