import {
  createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync
} from 'node:crypto';

const prefix = 'LT1-';

export function newIdentity(encrypt) {
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  return {
    code: prefix + publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKey: encrypt(privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'))
  };
}

export function pairingKey(identity, peerCode, decrypt) {
  if (typeof peerCode !== 'string' || !/^LT1-[A-Za-z0-9_-]{59}$/.test(peerCode) || peerCode === identity.code) {
    throw new Error('Вставьте код связи другого устройства');
  }
  let shared;
  try {
    const publicKey = createPublicKey({
      key: Buffer.from(peerCode.slice(prefix.length), 'base64url'), format: 'der', type: 'spki'
    });
    if (publicKey.asymmetricKeyType !== 'x25519' ||
        prefix + publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') !== peerCode) {
      throw new Error('Недопустимый ключ');
    }
    const privateKey = createPrivateKey({
      key: Buffer.from(decrypt(identity.privateKey), 'base64'), format: 'der', type: 'pkcs8'
    });
    shared = diffieHellman({ privateKey, publicKey });
  } catch {
    throw new Error('Не удалось проверить код связи. Проверьте код и системное хранилище ключей');
  }
  const participants = [identity.code, peerCode].sort().join(':');
  return Buffer.from(hkdfSync('sha256', shared, Buffer.from(participants), 'Lotus Transfer v1', 32));
}
