// Sandboxed preview runner. This document has an opaque origin, no network
// policy, no parent DOM access, and receives file bytes only through the
// private MessagePort created by the application player.
import {
  FRAME_INIT, FRAME_LOAD, FRAME_PLAY, FRAME_PAUSE, FRAME_SEEK, FRAME_EVENT,
  EVENT_LOADED, EVENT_META, EVENT_STATE, EVENT_ERROR,
} from './protocol.js';

let port = null;
let media = null;
let objectUrl = null;
let kind = null;
let loadToken = 0;
let activeLoadId = null;
let ready = false;
let duration = 0;
let seekable = false;

function post(event) {
  if (!port) return;
  const { type: eventName, ...payload } = event;
  try {
    port.postMessage({
      type: FRAME_EVENT,
      event: eventName,
      ...payload,
      ...(activeLoadId === null ? {} : { loadId: activeLoadId }),
    });
  } catch { /* frame closing */ }
}

function teardown() {
  loadToken += 1;
  activeLoadId = null;
  ready = false;
  duration = 0;
  seekable = false;
  if (media) {
    try { if (typeof media.pause === 'function') media.pause(); } catch { /* ignore */ }
    if ('src' in media) {
      try { media.removeAttribute('src'); if (typeof media.load === 'function') media.load(); } catch { /* ignore */ }
    }
    try { media.remove(); } catch { /* ignore */ }
    media = null;
  }
  if (objectUrl) {
    try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ }
    objectUrl = null;
  }
}

function mediaState(playing, extra = {}) {
  post({
    type: EVENT_STATE,
    playing: Boolean(playing),
    currentTime: Number.isFinite(media?.currentTime) ? media.currentTime : 0,
    duration: Number.isFinite(media?.duration) ? media.duration : duration,
    ...extra,
  });
}

function publishMeta(node, isVideo) {
  if (node !== media) return;
  const d = node.duration;
  duration = Number.isFinite(d) && d >= 0 ? d : 0;
  try {
    seekable = duration > 0 && Boolean(node.seekable) && node.seekable.length > 0;
  } catch {
    seekable = false;
  }
  post({
    type: EVENT_META,
    duration,
    seekable,
    width: isVideo ? node.videoWidth || 0 : 0,
    height: isVideo ? node.videoHeight || 0 : 0,
    live: d === Infinity,
  });
}

function wireMedia(node, isVideo, token) {
  const current = () => token === loadToken && node === media;
  const error = () => {
    if (!current()) return;
    ready = false;
    post({ type: EVENT_ERROR, code: 'decode' });
  };
  const loaded = () => {
    if (!current() || ready) return;
    ready = true;
    publishMeta(node, isVideo);
    mediaState(!node.paused && !node.ended);
    post({ type: EVENT_LOADED });
  };
  node.addEventListener('error', error);
  node.addEventListener('loadedmetadata', () => {
    if (!current()) return;
    publishMeta(node, isVideo);
    loaded();
  });
  node.addEventListener('durationchange', () => { if (current() && ready) publishMeta(node, isVideo); });
  node.addEventListener('canplay', () => { if (current() && ready) publishMeta(node, isVideo); });
  node.addEventListener('playing', () => { if (current()) mediaState(true); });
  node.addEventListener('play', () => { if (current()) mediaState(true); });
  node.addEventListener('pause', () => { if (current()) mediaState(false); });
  node.addEventListener('waiting', () => { if (current()) mediaState(true, { waiting: true }); });
  node.addEventListener('timeupdate', () => { if (current()) mediaState(!node.paused && !node.ended); });
  node.addEventListener('seeked', () => { if (current()) mediaState(!node.paused && !node.ended); });
  node.addEventListener('ended', () => { if (current()) mediaState(false, { ended: true }); });
}

function load({ blob, kind: nextKind, loadId }) {
  teardown();
  if (!(blob instanceof Blob) || (typeof loadId !== 'number' && typeof loadId !== 'string')) {
    post({ type: EVENT_ERROR, code: 'load' });
    return;
  }
  if (!['image', 'audio', 'video'].includes(nextKind)) {
    post({ type: EVENT_ERROR, code: 'load' });
    return;
  }
  activeLoadId = loadId;
  const token = ++loadToken;
  kind = nextKind;
  try {
    objectUrl = URL.createObjectURL(blob);
  } catch {
    post({ type: EVENT_ERROR, code: 'load' });
    return;
  }
  if (kind === 'image') {
    const image = document.createElement('img');
    image.alt = '';
    image.decoding = 'async';
    image.draggable = false;
    image.addEventListener('load', () => {
      if (token !== loadToken || image !== media) return;
      ready = true;
      post({ type: EVENT_LOADED });
      post({ type: EVENT_META, duration: 0, seekable: false, width: image.naturalWidth || 0, height: image.naturalHeight || 0, live: false });
    });
    image.addEventListener('error', () => {
      if (token !== loadToken || image !== media) return;
      ready = false;
      post({ type: EVENT_ERROR, code: 'decode' });
    });
    media = image;
    document.body.append(image);
    image.src = objectUrl;
    return;
  }
  const isVideo = kind === 'video';
  const node = document.createElement(isVideo ? 'video' : 'audio');
  if (isVideo) {
    node.playsInline = true;
    node.setAttribute('playsinline', '');
    node.disablePictureInPicture = true;
    node.disableRemotePlayback = true;
  }
  node.preload = isVideo ? 'auto' : 'metadata';
  node.controls = false;
  node.setAttribute('controlslist', 'nodownload noplaybackrate noremoteplayback');
  node.setAttribute('disableremoteplayback', '');
  wireMedia(node, isVideo, token);
  media = node;
  document.body.append(node);
  node.src = objectUrl;
  try { node.load(); } catch { /* optional */ }
}

function onCommand(message) {
  if (!message || typeof message !== 'object' || typeof message.type !== 'string') return;
  switch (message.type) {
    case FRAME_LOAD:
      load(message);
      return;
    case FRAME_PLAY: {
      if (!media || !ready || kind === 'image' || typeof media.play !== 'function') return;
      const target = media;
      const requestLoad = activeLoadId;
      const playFailed = () => {
        if (media === target && activeLoadId === requestLoad) post({ type: EVENT_ERROR, code: 'playback' });
      };
      try {
        const played = target.play();
        if (played && typeof played.catch === 'function') played.catch(playFailed);
      } catch {
        playFailed();
      }
      return;
    }
    case FRAME_PAUSE:
      if (!media || kind === 'image' || typeof media.pause !== 'function') return;
      try { media.pause(); } catch { /* ignore */ }
      return;
    case FRAME_SEEK: {
      if (!media || !ready || kind === 'image' || !seekable) return;
      const time = Number(message.time);
      if (!Number.isFinite(time) || time < 0) return;
      const max = Number.isFinite(media.duration) ? media.duration : duration;
      try { media.currentTime = Math.min(time, max || 0); } catch { /* ignore */ }
      return;
    }
    default:
  }
}

window.addEventListener('message', (event) => {
  if (port || event.source !== window.parent) return;
  const data = event.data;
  if (!data || typeof data !== 'object' || data.type !== FRAME_INIT) return;
  const supplied = event.ports && event.ports[0];
  if (!supplied) return;
  port = supplied;
  port.onmessage = (ev) => onCommand(ev.data);
  port.start?.();
});

window.addEventListener('pagehide', teardown);
