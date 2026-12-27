// Protocol and receiver resource limits. These are deliberately shared by the
// session, controllers, and tests so every side enforces the same bounds.
export const MAX_TRANSPORTS = 256;
export const MAX_SIGNALS = 512;
export const MAX_PENDING_CANDIDATES = 64;
export const MAX_INBOUND_FRAMES = 128;
export const MAX_INBOUND_BYTES = 2 * 1024 * 1024;
export const MAX_HOST_CONTROL_FRAMES = 512;
export const MAX_PAUSE_CYCLES = 256;
export const MAX_MEMORY_SINK_BYTES = 256 * 1024 * 1024;
export const MAX_CONTROL_FRAME_BYTES = 22 + 65536 + 16;
export const SIGNAL_WINDOW_MS = 10000;
