// Receiver app URL paths shared by link generation and guest boot parsing.
const RECEIVE_PREFIX = '/receive/';

export function receiveLink(origin, room, encodedKey) {
  return `${origin}${RECEIVE_PREFIX}${room}#k=${encodedKey}`;
}

export function receiveRoom(pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith(RECEIVE_PREFIX)) return null;
  const room = pathname.slice(RECEIVE_PREFIX.length);
  return room && !room.includes('/') ? room : null;
}
