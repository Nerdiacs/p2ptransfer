// Deterministic, host/guest-shared display names derived from a client's
// public key. The words are data, not translated UI copy, so the same key
// keeps the same name across locales and reconnects.

const ADJECTIVES = [
  'Amber', 'Azure', 'Black', 'Blue', 'Bold', 'Bright', 'Bronze', 'Calm',
  'Cool', 'Coral', 'Copper', 'Cream', 'Crimson', 'Cyan', 'Ebony', 'Emerald',
  'Frost', 'Gold', 'Gray', 'Green', 'Hazel', 'Indigo', 'Ivory', 'Jade',
  'Keen', 'Lemon', 'Lilac', 'Lime', 'Lucky', 'Mint', 'Moss', 'Navy',
  'Olive', 'Onyx', 'Opal', 'Orange', 'Pearl', 'Pink', 'Plum', 'Purple',
  'Quiet', 'Red', 'Rose', 'Ruby', 'Rust', 'Sage', 'Sand', 'Scarlet',
  'Silver', 'Sky', 'Slate', 'Snow', 'Sunny', 'Swift', 'Tan', 'Tawny',
  'Teal', 'Topaz', 'Violet', 'Warm', 'White', 'Yellow',
];

const NOUNS = [
  'Apple', 'Ash', 'Badger', 'Bay', 'Bear', 'Beech', 'Birch', 'Brook',
  'Cedar', 'Cloud', 'Clover', 'Crane', 'Creek', 'Crow', 'Dawn', 'Deer',
  'Dune', 'Eagle', 'Elm', 'Falcon', 'Fern', 'Field', 'Finch', 'Flint',
  'Fox', 'Garden', 'Glen', 'Grove', 'Harbor', 'Hawk', 'Heron', 'Hill',
  'Holly', 'Iris', 'Island', 'Ivy', 'Kestrel', 'Lake', 'Lark', 'Laurel',
  'Leaf', 'Lily', 'Linden', 'Lynx', 'Maple', 'Marsh', 'Meadow', 'Moon',
  'Oak', 'Ocean', 'Otter', 'Owl', 'Palm', 'Peak', 'Pebble', 'Pine',
  'Plain', 'Pond', 'Poppy', 'Rain', 'Raven', 'Reed', 'Ridge', 'River',
  'Robin', 'Rock', 'Shore', 'Spruce', 'Star', 'Stone', 'Storm', 'Sun',
  'Thistle', 'Tide', 'Valley', 'Willow', 'Wind', 'Wolf', 'Wren',
];

function hashPublicKey(bytes, seed) {
  let hash = seed >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i] & 0xff;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function mix32(value) {
  let x = value >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

export function clientNameFromPublicKey(publicKey) {
  if (!publicKey || typeof publicKey.length !== 'number' || publicKey.length === 0) return 'Client';
  const first = hashPublicKey(publicKey, 0x811c9dc5);
  const second = mix32(hashPublicKey(publicKey, 0x9e3779b9) ^ first);
  const adjective = ADJECTIVES[first % ADJECTIVES.length];
  const noun = NOUNS[second % NOUNS.length];
  return `${adjective}${noun}`;
}
