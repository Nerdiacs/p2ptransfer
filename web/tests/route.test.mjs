import test from 'node:test';
import assert from 'node:assert/strict';
import { receiveLink, receiveRoom } from '../src/app/route.js';

test('receiver links use /receive/ and guest parsing accepts only that path', () => {
  const room = 'AAAAAAAAAAAAAAAAAAAAAA';
  const link = receiveLink('https://p2ptransfer.example', room, 'key');
  assert.equal(link, `https://p2ptransfer.example/receive/${room}#k=key`);

  const url = new URL(link);
  assert.equal(receiveRoom(url.pathname), room);
  assert.equal(receiveRoom(`/receive/${room}`), room);
  assert.equal(receiveRoom(`/t/${room}`), null);
  assert.equal(receiveRoom('/receive/'), null);
  assert.equal(receiveRoom(`/receive/${room}/extra`), null);
  assert.equal(receiveRoom('/send'), null);
});
