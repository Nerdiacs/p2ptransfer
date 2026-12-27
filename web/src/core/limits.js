// Protocol and receiver resource limits. These are deliberately shared by the
// session, controllers, and tests so every side enforces the same bounds.
export const MAX_TRANSPORTS = 256;
export const MAX_SIGNALS = 512;
export const MAX_NEGOTIATION_SIGNALS = 16;
export const MAX_REQUEST_OFFER_SIGNALS = 8;
export const MAX_PENDING_CANDIDATES = 64;
export const MAX_INBOUND_FRAMES = 128;
export const MAX_INBOUND_BYTES = 2 * 1024 * 1024;
export const MAX_HOST_CONTROL_FRAMES = 512;
export const MAX_HOST_SESSION_CONTROL_FRAMES = 4096;
export const MAX_GUEST_CONTROL_OVERHEAD_FRAMES = 64;
export const MAX_GUEST_CONTROL_OVERHEAD_BYTES = 64 * 1024;
export const MAX_GUEST_CONTROL_BYTES_PER_CREDIT = 1024;
export const MAX_IGNORED_SYNC_CONTROLS = 32; // stale ACK/file_done allowance per manifest resync
export const MAX_PAUSE_CYCLES = 256;
export const MAX_MEMORY_SINK_BYTES = 256 * 1024 * 1024;
export const MAX_CONTROL_FRAME_BYTES = 22 + 65536 + 16;
export const MAX_SDP_BYTES = 64 * 1024;
export const MAX_SIGNAL_DATA_BYTES = 64 * 1024;
export const MAX_RELAY_MESSAGE_BYTES = 70 * 1024;
export const SIGNAL_WINDOW_MS = 10000;
