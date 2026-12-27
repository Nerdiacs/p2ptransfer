// Runtime configuration fetched from the same-origin server.
import { parseCount } from './format.js';

let cached = null;

export const PADDING_SETTINGS = Object.freeze(['disabled', 'balanced', 'strong']);

export function normalizePaddingMode(value) {
  return PADDING_SETTINGS.includes(value) ? value : 'balanced';
}

// The session protocol keeps its existing 'off' label for the disabled profile.
export function sessionPaddingMode(value) {
  const mode = normalizePaddingMode(value);
  return mode === 'disabled' ? 'off' : mode;
}

function stunURL(value) {
  if (typeof value !== 'string' || value.length <= 5 || !value.startsWith('stun:') || /\s/.test(value)) return null;
  return value;
}

// Keep only the single relay-free URL shape exposed by the server and discard
// credentials. The server never sends TURN, and the browser refuses it too.
export function normalizeICEServers(raw) {
  if (!Array.isArray(raw)) return Object.freeze([]);
  const servers = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const url = stunURL(entry.urls);
    if (url) servers.push(Object.freeze({ urls: url }));
  }
  return Object.freeze(servers);
}

export async function loadConfig() {
  if (cached) return cached;
  const res = await fetch('/api/config', { cache: 'no-store', credentials: 'same-origin' });
  if (!res.ok) throw new Error('config_http');
  const raw = await res.json();
  if (!raw || typeof raw !== 'object') throw new Error('config_invalid');
  const iceServers = normalizeICEServers(raw.iceServers);
  const legal = { privacy: Boolean(raw.legal?.privacy), imprint: Boolean(raw.legal?.imprint) };
  const maxClients = Number.isInteger(raw.maxClients) && raw.maxClients > 0 && raw.maxClients <= 20 ? raw.maxClients : 20;
  cached = Object.freeze({
    iceServers,
    maxClients,
    pendingTtl: Number.isFinite(raw.pendingTtl) ? raw.pendingTtl : 120,
    sessionTtl: Number.isFinite(raw.sessionTtl) ? raw.sessionTtl : 43200,
    paddingMode: normalizePaddingMode(raw.paddingMode),
    legal,
    stats: raw.stats === true,
  });
  return cached;
}

export function legalPages(config, lang) {
  const links = [];
  if (config?.legal?.privacy) links.push({ href: `/privacy?lang=${encodeURIComponent(lang)}`, key: 'nav.privacy' });
  if (config?.legal?.imprint) links.push({ href: `/imprint?lang=${encodeURIComponent(lang)}`, key: 'nav.imprint' });
  return links;
}

// Landing-only aggregate counters. Values are decimal strings from the
// server and parsed as BigInt to preserve precision; disabled stats return null.
export async function loadStats() {
  const res = await fetch('/api/stats', { cache: 'no-store', credentials: 'same-origin' });
  if (!res.ok) throw new Error('stats_http');
  const raw = await res.json();
  if (!raw || typeof raw !== 'object') throw new Error('stats_invalid');
  if (raw.enabled !== true) return null;
  const completedTransfers = parseCount(raw.completedTransfers);
  const activeSessions = parseCount(raw.activeSessions);
  if (completedTransfers === null || activeSessions === null) throw new Error('stats_invalid');
  return Object.freeze({ completedTransfers, activeSessions });
}
