// Private MessagePort protocol between the application player and /preview.
// The runner document is sandboxed without allow-same-origin.
export const FRAME_URL = '/preview';
export const FRAME_INIT = 'p2pft-preview/init';
export const FRAME_LOAD = 'p2pft-preview/load';
export const FRAME_PLAY = 'p2pft-preview/play';
export const FRAME_PAUSE = 'p2pft-preview/pause';
export const FRAME_SEEK = 'p2pft-preview/seek';
export const FRAME_EVENT = 'p2pft-preview/event';

export const EVENT_LOADED = 'loaded';
export const EVENT_META = 'meta';
export const EVENT_STATE = 'state';
export const EVENT_ERROR = 'error';
