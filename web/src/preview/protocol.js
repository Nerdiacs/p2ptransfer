// Private MessagePort protocol between the application player and /preview.
// The runner document is sandboxed without allow-same-origin.
export const FRAME_URL = '/preview';
export const FRAME_INIT = 'p2ptransfer-preview/init';
export const FRAME_LOAD = 'p2ptransfer-preview/load';
export const FRAME_PLAY = 'p2ptransfer-preview/play';
export const FRAME_PAUSE = 'p2ptransfer-preview/pause';
export const FRAME_SEEK = 'p2ptransfer-preview/seek';
export const FRAME_EVENT = 'p2ptransfer-preview/event';

export const EVENT_LOADED = 'loaded';
export const EVENT_META = 'meta';
export const EVENT_STATE = 'state';
export const EVENT_SPECTRUM = 'spectrum';
export const EVENT_ERROR = 'error';
