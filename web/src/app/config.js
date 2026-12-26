// Runtime configuration fetched from the same-origin server.
let cached = null;

export async function loadConfig() {
  if (cached) return cached;
  const res = await fetch('/api/config', { cache: 'no-store', credentials: 'same-origin' });
  if (!res.ok) throw new Error('config_http');
  const raw = await res.json();
  if (!raw || typeof raw !== 'object') throw new Error('config_invalid');
  const iceServers = Array.isArray(raw.iceServers) ? raw.iceServers.filter((s) => s && (typeof s.urls === 'string' || Array.isArray(s.urls))) : [];
  const legal = { privacy: Boolean(raw.legal?.privacy), imprint: Boolean(raw.legal?.imprint) };
  cached = Object.freeze({
    iceServers,
    roomTtl: Number.isFinite(raw.roomTtl) ? raw.roomTtl : 600,
    pendingTtl: Number.isFinite(raw.pendingTtl) ? raw.pendingTtl : 120,
    sessionTtl: Number.isFinite(raw.sessionTtl) ? raw.sessionTtl : 43200,
    legal,
  });
  return cached;
}

export function legalPages(config, lang) {
  const links = [];
  if (config?.legal?.privacy) links.push({ href: `/privacy?lang=${encodeURIComponent(lang)}`, key: 'nav.privacy' });
  if (config?.legal?.imprint) links.push({ href: `/imprint?lang=${encodeURIComponent(lang)}`, key: 'nav.imprint' });
  return links;
}
