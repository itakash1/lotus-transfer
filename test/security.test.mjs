import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newIdentity, pairingKey } from '../src/identity.mjs';
import { open, seal } from '../src/transfer.mjs';

const protect = value => Buffer.from(value).toString('base64');
const unprotect = value => Buffer.from(value, 'base64').toString();

test('pairing derives the same key from two distinct identities', () => {
  const laptop = newIdentity(protect);
  const desktop = newIdentity(protect);
  const stranger = newIdentity(protect);
  const key = pairingKey(laptop, desktop.code, unprotect);

  assert.equal(key.length, 32);
  assert.deepEqual(pairingKey(desktop, laptop.code, unprotect), key);
  assert.notDeepEqual(pairingKey(laptop, stranger.code, unprotect), key);
  assert.throws(() => pairingKey(laptop, laptop.code, unprotect), /другого устройства/);
  assert.throws(() => pairingKey(laptop, 'invalid', unprotect));
});

test('encrypted messages reject altered data, another device and another request', () => {
  const laptop = newIdentity(protect);
  const desktop = newIdentity(protect);
  const key = pairingKey(laptop, desktop.code, unprotect);
  const profile = { project: 'demo' };
  const encrypted = seal(profile, key, 'offer:request:1');

  assert.deepEqual(open(encrypted, key, 'offer:request:1'), profile);
  assert.throws(() => open(encrypted, key, 'offer:request:2'));
  assert.throws(() => open(encrypted, pairingKey(laptop, newIdentity(protect).code, unprotect), 'offer:request:1'));
  encrypted[12] ^= 1;
  assert.throws(() => open(encrypted, key, 'offer:request:1'));
});
