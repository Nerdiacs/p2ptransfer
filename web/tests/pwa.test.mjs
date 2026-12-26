import test from 'node:test';
import assert from 'node:assert/strict';
import { detectInstallPlatform, initInstallHint, isStandaloneView } from '../src/pwa/install.js';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';
const IPAD = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36';

test('install platform detection covers Android, iPhone and touch iPads', () => {
  assert.equal(detectInstallPlatform({ userAgent: ANDROID }), 'android');
  assert.equal(detectInstallPlatform({ userAgent: IPHONE }), 'ios');
  assert.equal(detectInstallPlatform({ userAgent: IPAD, platform: 'MacIntel', maxTouchPoints: 5 }), 'ios');
  assert.equal(detectInstallPlatform({ userAgent: IPAD, platform: 'MacIntel', maxTouchPoints: 0 }), null);
  assert.equal(detectInstallPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }), null);
});

test('in-app browsers and empty user agents do not get install instructions', () => {
  assert.equal(detectInstallPlatform({}), null);
  assert.equal(detectInstallPlatform({ userAgent: `${ANDROID} Instagram 350` }), null);
  assert.equal(detectInstallPlatform({ userAgent: `${IPHONE} MicroMessenger` }), null);
  assert.equal(detectInstallPlatform({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9; wv) AppleWebKit/537.36' }), null);
});

test('standalone detection covers display-mode and iOS navigator flag', () => {
  assert.equal(isStandaloneView({ matchMedia: () => ({ matches: true }), navigator: {} }), true);
  assert.equal(isStandaloneView({ matchMedia: () => ({ matches: false }), navigator: {} }), false);
  assert.equal(isStandaloneView({ navigator: { standalone: true } }), true);
  assert.equal(isStandaloneView({ matchMedia: () => { throw new Error('unsupported'); }, navigator: {} }), false);
});

function fakeHint(userAgent) {
  const win = new EventTarget();
  win.navigator = { userAgent, platform: '', maxTouchPoints: 0 };
  win.matchMedia = () => ({ matches: false });
  const body = { textContent: '' };
  const action = new EventTarget();
  action.hidden = false;
  action.disabled = false;
  const dismiss = new EventTarget();
  const root = new EventTarget();
  root.hidden = true;
  root.ownerDocument = { defaultView: win };
  const elements = new Map([
    ['[data-install-body]', body],
    ['#install-hint-action', action],
    ['#install-hint-dismiss', dismiss],
  ]);
  root.querySelector = (selector) => elements.get(selector) ?? null;
  return { win, root, body, action, dismiss };
}

test('iOS hint gives manual steps and dismisses for this view only', () => {
  const ui = fakeHint(IPHONE);
  const hint = initInstallHint(ui.root);
  assert.equal(ui.root.hidden, false);
  assert.match(ui.body.textContent, /Tap Share, then Add to Home Screen/);
  assert.equal(ui.action.hidden, true);
  ui.dismiss.dispatchEvent(new Event('click'));
  assert.equal(ui.root.hidden, true);
  hint.dispose();
});

test('Android hint upgrades to one-click prompt and hides after use', async () => {
  const ui = fakeHint(ANDROID);
  const hint = initInstallHint(ui.root);
  assert.match(ui.body.textContent, /Open your browser menu/);
  assert.equal(ui.action.hidden, true);

  let prompts = 0;
  const beforeInstall = new Event('beforeinstallprompt', { cancelable: true });
  Object.defineProperty(beforeInstall, 'prompt', { value: () => { prompts += 1; } });
  Object.defineProperty(beforeInstall, 'userChoice', { value: Promise.resolve({ outcome: 'accepted' }) });
  ui.win.dispatchEvent(beforeInstall);
  assert.equal(beforeInstall.defaultPrevented, true);
  assert.equal(ui.action.hidden, false);
  assert.match(ui.body.textContent, /Install P2PTransfer/);

  ui.action.dispatchEvent(new Event('click'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prompts, 1);
  assert.equal(ui.root.hidden, true);
  hint.dispose();
});

test('installed or standalone views never show the hint', () => {
  const installed = fakeHint(ANDROID);
  installed.win.navigator.standalone = true;
  initInstallHint(installed.root).dispose();
  assert.equal(installed.root.hidden, true);

  const desktop = fakeHint('Mozilla/5.0 (X11; Linux x86_64)');
  initInstallHint(desktop.root).dispose();
  assert.equal(desktop.root.hidden, true);
});
