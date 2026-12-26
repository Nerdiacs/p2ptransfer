import { onLocaleChange, t } from '../i18n/index.js';

const IN_APP_RE = /(FBAN|FBAV|FB_IAB|Instagram|Line\/|MicroMessenger|TikTok|Snapchat|Twitter|; wv\))/i;

function noop() {
  return { dispose() {} };
}

// Only Android and iOS get the hint. iOS is also reported as desktop Safari on
// iPads, which is identified by a MacIntel platform with touch points.
export function detectInstallPlatform({ userAgent = '', platform = '', maxTouchPoints = 0 } = {}) {
  const ua = String(userAgent || '');
  if (!ua || IN_APP_RE.test(ua)) return null;
  if (/iPad|iPhone|iPod/i.test(ua) || (platform === 'MacIntel' && Number(maxTouchPoints) > 1)) {
    return 'ios';
  }
  if (/Android/i.test(ua)) return 'android';
  return null;
}

export function isStandaloneView(win = globalThis.window) {
  if (!win) return false;
  try {
    if (typeof win.matchMedia === 'function' && win.matchMedia('(display-mode: standalone)').matches) {
      return true;
    }
  } catch {
    // Match media can be unavailable in older embedded views.
  }
  return win.navigator?.standalone === true;
}

// The hint exists only on the landing page and is dismissible for this page
// view. Nothing is persisted, so there is no extra local storage key.
export function initInstallHint(root = typeof document === 'undefined' ? null : document.getElementById('install-hint')) {
  if (!root) return noop();
  const win = root.ownerDocument?.defaultView;
  if (!win) return noop();
  const platform = detectInstallPlatform({
    userAgent: win.navigator?.userAgent,
    platform: win.navigator?.platform,
    maxTouchPoints: win.navigator?.maxTouchPoints,
  });
  if (!platform || isStandaloneView(win)) {
    root.hidden = true;
    return noop();
  }

  const body = root.querySelector('[data-install-body]');
  const action = root.querySelector('#install-hint-action');
  const dismiss = root.querySelector('#install-hint-dismiss');
  if (!body || !action || !dismiss) {
    root.hidden = true;
    return noop();
  }

  const state = { deferred: null, dismissed: false, installed: false };
  const domListeners = [];

  function listen(target, type, handler) {
    target.addEventListener(type, handler);
    domListeners.push(() => target.removeEventListener(type, handler));
  }

  function render() {
    if (state.dismissed || state.installed) {
      root.hidden = true;
      return;
    }
    let bodyKey = 'install.androidBody';
    let canPrompt = false;
    if (platform === 'ios') {
      bodyKey = 'install.iosBody';
    } else if (state.deferred) {
      bodyKey = 'install.androidReadyBody';
      canPrompt = true;
    }
    body.textContent = t(bodyKey);
    action.hidden = !canPrompt;
    root.hidden = false;
  }

  function onBeforeInstallPrompt(event) {
    if (platform !== 'android' || state.dismissed || state.installed) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    state.deferred = event;
    render();
  }

  async function onInstallClick() {
    const promptEvent = state.deferred;
    if (!promptEvent || action.disabled) return;
    state.deferred = null;
    action.disabled = true;
    try {
      promptEvent.prompt();
      if (promptEvent.userChoice && typeof promptEvent.userChoice.then === 'function') {
        await promptEvent.userChoice;
      }
    } catch {
      // A closed or invalid prompt is treated like a dismissal below.
    } finally {
      action.disabled = false;
      state.dismissed = true;
      render();
    }
  }

  function onDismiss() {
    state.deferred = null;
    state.dismissed = true;
    render();
  }

  function onInstalled() {
    state.deferred = null;
    state.installed = true;
    render();
  }

  listen(action, 'click', () => { void onInstallClick(); });
  listen(dismiss, 'click', onDismiss);
  listen(win, 'beforeinstallprompt', onBeforeInstallPrompt);
  listen(win, 'appinstalled', onInstalled);
  const unsubscribeLocale = onLocaleChange(render);

  render();
  return {
    dispose() {
      for (const remove of domListeners) remove();
      unsubscribeLocale();
    },
  };
}
