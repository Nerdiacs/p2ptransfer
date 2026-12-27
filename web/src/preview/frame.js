// Sandboxed preview runner. This document has an opaque origin, no network
// policy, no parent DOM access, and receives file bytes only through the
// private MessagePort created by the application player.
import {
  FRAME_INIT, FRAME_LOAD, FRAME_PLAY, FRAME_PAUSE, FRAME_SEEK, FRAME_EVENT,
  EVENT_LOADED, EVENT_META, EVENT_STATE, EVENT_SPECTRUM, EVENT_ERROR,
} from './protocol.js';
import {
  SPECTRUM_BANDS, SPECTRUM_FFT_SIZE, SPECTRUM_SMOOTHING, SPECTRUM_INTERVAL_MS,
  spectrumRanges, spectrumLevels,
} from './spectrum.js';

let port = null;
let media = null;
let objectUrl = null;
let kind = null;
let loadToken = 0;
let activeLoadId = null;
let ready = false;
let duration = 0;
let seekable = false;
let audioContext = null;
let mediaSource = null;
let analyser = null;
let spectrumRangesForMedia = null;
let spectrumBytes = null;
let spectrumTimer = 0;
let spectrumAnalysisFailed = false;
const SILENT_BANDS = new Array(SPECTRUM_BANDS).fill(0);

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

function disconnectNode(node) {
  if (!node) return;
  try { node.disconnect(); } catch { /* already disconnected */ }
}

function stopSpectrumLoop(publishIdle = false) {
  if (spectrumTimer) {
    clearInterval(spectrumTimer);
    spectrumTimer = 0;
  }
  if (publishIdle && port && activeLoadId !== null) {
    post({ type: EVENT_SPECTRUM, bands: SILENT_BANDS });
  }
}

function closeSpectrumGraph() {
  stopSpectrumLoop();
  disconnectNode(mediaSource);
  disconnectNode(analyser);
  mediaSource = null;
  analyser = null;
  spectrumRangesForMedia = null;
  spectrumBytes = null;
  const context = audioContext;
  audioContext = null;
  if (!context) return;
  context.onstatechange = null;
  try {
    const closing = context.close();
    if (closing && typeof closing.catch === 'function') closing.catch(() => {});
  } catch { /* already closed */ }
}

function spectrumActive() {
  return Boolean(analyser && port && kind === 'audio' && media &&
    !media.paused && !media.ended && audioContext?.state === 'running');
}

function publishSpectrum() {
  if (!spectrumActive()) {
    stopSpectrumLoop();
    return;
  }
  try {
    analyser.getByteFrequencyData(spectrumBytes);
    post({ type: EVENT_SPECTRUM, bands: spectrumLevels(spectrumBytes, spectrumRangesForMedia) });
  } catch {
    stopSpectrumLoop();
  }
}

function startSpectrumLoop() {
  if (spectrumTimer || !spectrumActive()) return;
  // The audio runner is visually hidden, where browsers may suppress animation
  // frames. Sampling on a timer keeps levels independent of frame rendering.
  spectrumTimer = setInterval(publishSpectrum, SPECTRUM_INTERVAL_MS);
}

function attachSpectrumGraph(context, target) {
  let node = null;
  let source = null;
  try {
    node = context.createAnalyser();
    node.fftSize = SPECTRUM_FFT_SIZE;
    node.smoothingTimeConstant = SPECTRUM_SMOOTHING;
    const ranges = spectrumRanges(context.sampleRate, SPECTRUM_FFT_SIZE, SPECTRUM_BANDS);
    if (!ranges.length) return false;
    source = context.createMediaElementSource(target);
    // An element with a media source node always plays through this context.
    mediaSource = source;
    source.connect(node);
    node.connect(context.destination);
    analyser = node;
    spectrumRangesForMedia = ranges;
    spectrumBytes = new Uint8Array(node.frequencyBinCount);
    return true;
  } catch {
    disconnectNode(node);
    disconnectNode(source);
    if (source) {
      try { source.connect(context.destination); } catch { /* playback may already be audible */ }
    }
    analyser = null;
    spectrumRangesForMedia = null;
    spectrumBytes = null;
    return false;
  }
}

async function prepareSpectrum(target) {
  if (kind !== 'audio' || !target) return;
  // A routed media source still needs its context resumed after analyser
  // setup failed; otherwise playback would go through a suspended context.
  if (spectrumAnalysisFailed && !mediaSource) return;
  let context = audioContext;
  if (!context) {
    const AudioCtor = window.AudioContext;
    if (typeof AudioCtor !== 'function') {
      spectrumAnalysisFailed = true;
      return;
    }
    try {
      context = new AudioCtor();
    } catch {
      spectrumAnalysisFailed = true;
      return;
    }
    audioContext = context;
    context.onstatechange = () => {
      if (audioContext !== context) return;
      if (context.state === 'running') startSpectrumLoop();
      else stopSpectrumLoop();
    };
  }
  if (context.state !== 'running') {
    try {
      await context.resume();
    } catch {
      return; // A later play can retry a suspended context.
    }
  }
  if (audioContext !== context || kind !== 'audio' || media !== target || context.state !== 'running') return;
  if (!analyser) {
    if (spectrumAnalysisFailed) return;
    if (!attachSpectrumGraph(context, target)) {
      spectrumAnalysisFailed = true;
      return;
    }
  }
  startSpectrumLoop();
}

function teardown() {
  loadToken += 1;
  activeLoadId = null;
  ready = false;
  duration = 0;
  seekable = false;
  closeSpectrumGraph();
  spectrumAnalysisFailed = false;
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
    stopSpectrumLoop(true);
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
  const handleStart = () => {
    if (!current()) return;
    mediaState(true);
    if (kind === 'audio') startSpectrumLoop();
  };
  const handleStop = (extra) => {
    if (!current()) return;
    if (kind === 'audio') stopSpectrumLoop(true);
    mediaState(false, extra);
  };
  node.addEventListener('playing', handleStart);
  node.addEventListener('play', handleStart);
  node.addEventListener('pause', () => handleStop());
  node.addEventListener('waiting', () => { if (current()) mediaState(true, { waiting: true }); });
  node.addEventListener('timeupdate', () => { if (current()) mediaState(!node.paused && !node.ended); });
  node.addEventListener('seeked', () => { if (current()) mediaState(!node.paused && !node.ended); });
  node.addEventListener('ended', () => handleStop({ ended: true }));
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
        return;
      }
      if (kind === 'audio') void prepareSpectrum(target);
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
