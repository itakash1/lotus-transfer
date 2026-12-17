import http from 'node:http';
import path from 'node:path';
import { createWriteStream, promises as fs } from 'node:fs';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';

const metadataLimit = 32 * 1024 * 1024;
const entryLimit = 100_000;
const chunkSize = 256 * 1024;
const idleTimeout = 45_000;
const tagSize = 16;

function privateKeyContent(data) {
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|^PuTTY-User-Key-File-/m.test(data.toString('utf8'));
}

function excluded(name) {
  return /^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|\.gnupg|\.npmrc|\.pypirc|known_hosts|authorized_keys|id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-].*)?|credentials(?:\..*)?|secrets?(?:\..*)?|node_modules|\.cache|\.venv|__pycache__)$/i.test(name)
    || /^\.lotus-part-/.test(name)
    || /\.(?:pem|key|p12|pfx|ppk|kdbx|sql|sqlite3?|dump|bak)$/i.test(name);
}

function validateName(name) {
  if (typeof name !== 'string' || name.split('/').some(part =>
    !part || part === '.' || part === '..' || /[<>:"\\|?*\x00-\x1f]|[. ]$/u.test(part) ||
    /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part))) {
    throw new Error('Имя несовместимо с Windows: ' + name);
  }
}

async function statIfPresent(target) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function checkDirectory(target) {
  const info = await statIfPresent(target);
  if (info && !info.isDirectory()) throw new Error('По пути папки находится файл или ссылка: ' + target);
}

async function checkParents(root, name) {
  await checkDirectory(root);
  let current = root;
  for (const part of name.split('/').slice(0, -1)) {
    current = path.join(current, part);
    await checkDirectory(current);
  }
}

async function openFile(target, info) {
  const file = await fs.open(target, 'r');
  try {
    const actual = await file.stat();
    if (!actual.isFile() || info.dev !== actual.dev || info.ino !== actual.ino) {
      throw new Error('Файл изменился во время открытия');
    }
    return { file, actual };
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function fingerprint(target, inspectHeader = false, signal) {
  const info = await statIfPresent(target);
  if (!info) return null;
  if (!info.isFile()) throw new Error('По пути файла находится папка или ссылка: ' + target);
  signal?.throwIfAborted();
  const { file, actual } = await openFile(target, info);
  try {
    if (inspectHeader) {
      const prefix = Buffer.alloc(4096);
      const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
      if (privateKeyContent(prefix.subarray(0, bytesRead))) return null;
    }
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of file.createReadStream({ start: 0, autoClose: false, highWaterMark: chunkSize, signal })) {
      bytes += chunk.length;
      hash.update(chunk);
    }
    const after = await file.stat();
    if (bytes !== actual.size || after.size !== actual.size || after.mtimeMs !== actual.mtimeMs || after.ctimeMs !== actual.ctimeMs) {
      throw new Error('Файл изменился во время проверки: ' + path.basename(target));
    }
    return { hash: hash.digest('hex'), size: bytes };
  } finally {
    await file.close();
  }
}

async function snapshot(root, signal, relative = '', entries = []) {
  signal.throwIfAborted();
  const folder = path.join(root, relative);
  const info = await fs.lstat(folder);
  if (!info.isDirectory()) throw new Error('Папка недоступна');
  const children = await fs.readdir(folder, { withFileTypes: true });
  for (const entry of children.sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1)) {
    signal.throwIfAborted();
    if (excluded(entry.name)) continue;
    const name = relative ? relative + '/' + entry.name : entry.name;
    validateName(name);
    if (entries.length >= entryLimit) throw new Error('В проекте слишком много файлов');
    if (entry.isDirectory()) {
      entries.push({ name, directory: true });
      await snapshot(root, signal, name, entries);
    } else if (entry.isFile()) {
      const file = await fingerprint(path.join(root, name), true, signal);
      if (file) entries.push({ name, ...file });
    }
  }
  return entries;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', resolve);
  });
}

function sendResponse(res, value, key, action, challenge) {
  const data = seal(value, key, action + ':response:' + challenge);
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': 'no-store'
  }).end(data);
}

export async function serveProjects(key, { getProject, onConfirmed, onOffer, onJob, onProfile, onProgress }) {
  const snapshots = new Map();
  const offerNonces = new Map();
  const server = http.createServer({ requestTimeout: idleTimeout }, async (req, res) => {
    const route = /^\/(manifest|file|confirmed|offer|job|profile|lease)\/([a-f0-9]{32})$/.exec(req.url ?? '');
    if (req.method !== 'POST' || !route) return res.writeHead(404).end();
    const [, action, challenge] = route;
    const respond = value => sendResponse(res, value, key, action, challenge);
    const address = req.socket.remoteAddress;
    try {
      const request = open(await readBody(req), key, action + ':request:' + challenge);
      if (action === 'profile') return respond(onProfile());
      if (action === 'job') return respond(onJob(request, address));
      if (action === 'offer') {
        const now = Date.now();
        for (const [nonce, expiration] of offerNonces) if (expiration < now) offerNonces.delete(nonce);
        if (!Number.isSafeInteger(request.time) || Math.abs(now - request.time) > 30_000 ||
            offerNonces.has(challenge) || offerNonces.size >= 256) return res.writeHead(409).end();
        offerNonces.set(challenge, now + 60_000);
        try {
          return respond(await onOffer(request, address));
        } catch (error) {
          return respond({ error: error.message });
        }
      }
      const project = getProject(request, address, res);
      if (!project) return res.writeHead(404).end();
      if (action === 'lease') return respond(true);
      const { root, signal } = project;
      let state = snapshots.get(request.grant);
      if (action === 'manifest' && !state) {
        for (const [token, item] of snapshots) if (item.signal.aborted) snapshots.delete(token);
        if (snapshots.size >= 4) return res.writeHead(409).end();
        state = { signal, pending: true };
        snapshots.set(request.grant, state);
        void snapshot(root, signal).then(entries => {
          const names = new Set(entries.map(entry => entry.name.normalize('NFC').toLowerCase()));
          if (names.size !== entries.length) throw new Error('В папке есть имена, совпадающие без учёта регистра');
          state.entries = entries;
          state.files = new Map(entries.filter(entry => !entry.directory).map(entry => [entry.name, entry]));
        }).catch(error => {
          state.error = error.code === 'ENOENT' ? 'Папка отправителя недоступна' : error.message;
        }).finally(() => { state.pending = false; });
      }
      if (!state) return res.writeHead(409).end();
      if (action === 'manifest') {
        if (state.pending) return respond({ pending: true });
        return respond(state.error ? { error: state.error } : { entries: state.entries });
      }
      if (state.pending || !state.files) return res.writeHead(409).end();
      if (action === 'confirmed') {
        const expected = Object.fromEntries([...state.files.values()].map(entry => [entry.name, entry.hash]));
        if (JSON.stringify(request.files) !== JSON.stringify(expected)) return res.writeHead(409).end();
        await onConfirmed(request, root, expected);
        snapshots.delete(request.grant);
        return respond(true);
      }
      const entry = state.files.get(request.name);
      if (!entry || entry.hash !== request.hash) return res.writeHead(409).end();
      await streamFile(res, key, challenge, root, entry, signal, bytes =>
        onProgress?.(request.project, entry.name, bytes, entry.size));
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy(error);
      else res.writeHead(error.code === 'ENOENT' ? 410 : 400).end();
    }
  });
  await listen(server);
  return server;
}

export async function requestOffer(url, key, offer, signal) {
  let result = await requestSnapshot(url, key, 'offer', { ...offer, time: Date.now() }, signal);
  const job = result.job;
  while (result.pending) {
    await delay(350, undefined, { signal });
    result = await requestSnapshot(url, key, 'job', { job }, signal);
  }
  if (result.error) throw new Error(result.error);
  return result;
}

export function requestProfile(url, key, signal) {
  return requestSnapshot(url, key, 'profile', {}, signal);
}

export function seal(value, key, context) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context));
  const result = Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]);
  if (result.length > metadataLimit) throw new Error('Список файлов слишком большой');
  return result;
}

export function open(data, key, context) {
  if (data.length < 28) throw new Error('Неполная передача');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(data.subarray(-tagSize));
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(12, -tagSize)), decipher.final()]));
}

async function readBody(body) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > metadataLimit) throw new Error('Список файлов слишком большой');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function fetchSnapshot(url, key, action, request, signal, controller) {
  const challenge = randomBytes(16).toString('hex');
  const timeout = setTimeout(() => controller.abort(new Error('Устройство не ответило')), idleTimeout);
  try {
    const response = await fetch(url + '/' + action + '/' + challenge, {
      method: 'POST',
      body: seal(request, key, action + ':request:' + challenge),
      redirect: 'error',
      signal: AbortSignal.any([signal, controller.signal])
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) throw new Error('Разрешение на передачу истекло или устройства используют разные версии приложения');
      if (response.status === 409) throw new Error('Снимок изменился. Запустите передачу снова');
      if (response.status === 410) throw new Error('Папка на отправителе недоступна');
      throw new Error('Отправитель не смог подготовить данные: ' + response.status);
    }
    return { response, challenge };
  } finally {
    clearTimeout(timeout);
  }
}

async function requestSnapshot(url, key, action, request, signal) {
  const controller = new AbortController();
  const { response, challenge } = await fetchSnapshot(url, key, action, request, signal, controller);
  const timeout = setTimeout(() => controller.abort(new Error('Устройство не ответило')), idleTimeout);
  try {
    return open(await readBody(response.body), key, action + ':response:' + challenge);
  } finally {
    clearTimeout(timeout);
  }
}

function fileKey(key, challenge) {
  return createHmac('sha256', key).update('lotus-file-v1:' + challenge).digest();
}

function chunkNonce(prefix, index) {
  const nonce = Buffer.alloc(12);
  prefix.copy(nonce);
  nonce.writeUInt32BE(index, 8);
  return nonce;
}

function chunkContext(challenge, index, size) {
  return Buffer.from('file:' + challenge + ':' + index + ':' + size);
}

function frameCount(size) {
  if (!Number.isSafeInteger(size) || size < 0 || size > chunkSize * 2 ** 32) throw new Error('Недопустимый размер файла');
  return Math.max(1, Math.ceil(size / chunkSize));
}

async function streamFile(res, key, challenge, root, entry, signal, progress) {
  await checkParents(root, entry.name);
  const target = path.join(root, entry.name);
  const info = await fs.lstat(target);
  if (!info.isFile() || info.size !== entry.size) throw new Error('Файл изменился');
  const { file } = await openFile(target, info);
  try {
    const prefix = randomBytes(8);
    const encryptionKey = fileKey(key, challenge);
    const frames = frameCount(entry.size);
    const contentPrefix = Buffer.alloc(Math.min(4096, entry.size));
    const { bytesRead } = await file.read(contentPrefix, 0, contentPrefix.length, 0);
    if (privateKeyContent(contentPrefix.subarray(0, bytesRead))) throw new Error('Запрещённый файл');
    res.setTimeout(idleTimeout, () => res.destroy(new Error('Передача остановилась')));
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': 8 + entry.size + frames * tagSize,
      'Cache-Control': 'no-store'
    });
    await pipeline(async function* () {
      yield prefix;
      let position = 0;
      for (let index = 0; index < frames; index++) {
        signal.throwIfAborted();
        const length = Math.min(chunkSize, entry.size - position);
        const data = Buffer.alloc(length);
        let offset = 0;
        while (offset < length) {
          const { bytesRead } = await file.read(data, offset, length - offset, position + offset);
          if (!bytesRead) throw new Error('Файл изменился во время передачи');
          offset += bytesRead;
        }
        const cipher = createCipheriv('aes-256-gcm', encryptionKey, chunkNonce(prefix, index));
        cipher.setAAD(chunkContext(challenge, index, entry.size));
        yield Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
        position += length;
        progress(position);
      }
    }, res, { signal });
  } finally {
    await file.close();
  }
}

async function receiveFile(url, key, request, entry, target, signal, progress) {
  const controller = new AbortController();
  const { response, challenge } = await fetchSnapshot(url, key, 'file', request, signal, controller);
  const frames = frameCount(entry.size);
  const expectedLength = 8 + entry.size + frames * tagSize;
  const encryptionKey = fileKey(key, challenge);
  const hash = createHash('sha256');
  let prefix;
  let index = 0;
  let bytes = 0;
  let buffered = Buffer.alloc(0);
  let header = Buffer.alloc(0);
  const timeout = setTimeout(() => controller.abort(new Error('Передача остановилась')), idleTimeout);
  try {
    if (Number(response.headers.get('content-length')) !== expectedLength) throw new Error('Получен неожиданный размер файла');
    await pipeline(async function* () {
      for await (const chunk of response.body) {
        timeout.refresh();
        buffered = Buffer.concat([buffered, chunk]);
        if (!prefix && buffered.length >= 8) {
          prefix = buffered.subarray(0, 8);
          buffered = buffered.subarray(8);
        }
        while (prefix && index < frames) {
          const length = Math.min(chunkSize, entry.size - bytes);
          if (buffered.length < length + tagSize) break;
          const decipher = createDecipheriv('aes-256-gcm', encryptionKey, chunkNonce(prefix, index));
          decipher.setAAD(chunkContext(challenge, index, entry.size));
          decipher.setAuthTag(buffered.subarray(length, length + tagSize));
          const data = Buffer.concat([decipher.update(buffered.subarray(0, length)), decipher.final()]);
          buffered = buffered.subarray(length + tagSize);
          if (header.length < 4096) header = Buffer.concat([header, data.subarray(0, 4096 - header.length)]);
          hash.update(data);
          bytes += length;
          index++;
          yield data;
          progress(bytes);
        }
        if (index === frames && buffered.length) throw new Error('Получены лишние данные');
      }
    }, createWriteStream(target, { flags: 'wx', mode: 0o666 }), { signal: AbortSignal.any([signal, controller.signal]) });
    if (index !== frames || hash.digest('hex') !== entry.hash) throw new Error('Файл не прошёл проверку: ' + entry.name);
    if (privateKeyContent(header)) throw new Error('В снимке обнаружен приватный ключ');
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

export async function updateCopy(url, key, project, grant, root, baseline, signal, onApplied, beforeReplace, onProgress = () => {}) {
  const request = { project, grant };
  const heartbeat = new AbortController();
  const leaseSignal = AbortSignal.any([signal, heartbeat.signal]);
  const timer = setInterval(() => {
    void requestSnapshot(url, key, 'lease', request, leaseSignal).catch(() => {});
  }, 30_000);
  try {
    return await transferCopy(url, key, request, root, baseline, signal, onApplied, beforeReplace, onProgress);
  } finally {
    clearInterval(timer);
    heartbeat.abort();
  }
}

async function transferCopy(url, key, request, root, baseline, signal, onApplied, beforeReplace, onProgress) {
  onProgress({ phase: 'compare' });
  let manifest;
  do {
    if (manifest) await delay(300, undefined, { signal });
    manifest = await requestSnapshot(url, key, 'manifest', request, signal);
  } while (manifest.pending);
  if (manifest.error) throw new Error(manifest.error);
  const directories = new Set(['']);
  const names = new Set();
  const changes = [];
  let unchanged = 0;
  let added = 0;
  let updated = 0;
  const nextBaseline = Object.create(null);
  await checkDirectory(root);

  if (!Array.isArray(manifest.entries) || manifest.entries.length > entryLimit) throw new Error('Некорректный список файлов');
  for (const entry of manifest.entries) {
    signal.throwIfAborted();
    validateName(entry.name);
    if (entry.name.split('/').some(excluded)) throw new Error('Снимок содержит исключённый файл');
    const normalized = entry.name.normalize('NFC').toLowerCase();
    const parent = path.posix.dirname(entry.name);
    if (names.has(normalized) || !directories.has(parent === '.' ? '' : parent)) {
      throw new Error('Конфликт имён или некорректная структура: ' + entry.name);
    }
    names.add(normalized);
    const target = path.join(root, entry.name);
    if (entry.directory === true) {
      await checkDirectory(target);
      directories.add(entry.name);
      continue;
    }
    frameCount(entry.size);
    if (!/^[a-f0-9]{64}$/.test(entry.hash ?? '')) throw new Error('Некорректная контрольная сумма');
    const before = (await fingerprint(target, false, signal))?.hash ?? null;
    if (before === entry.hash) unchanged++;
    else if (before !== null && before !== baseline[entry.name]) {
      throw new Error('Есть локальные правки: ' + entry.name);
    } else changes.push({ entry, before });
    nextBaseline[entry.name] = entry.hash;
  }

  for (const directory of directories) {
    signal.throwIfAborted();
    const target = path.join(root, directory);
    await checkDirectory(target);
    await fs.mkdir(target, { recursive: true });
  }
  const total = changes.reduce((bytes, { entry }) => bytes + entry.size, 0);
  let done = 0;
  for (const { entry, before } of changes) {
    signal.throwIfAborted();
    await checkParents(root, entry.name);
    const target = path.join(root, entry.name);
    const stage = await fs.mkdtemp(path.join(path.dirname(target), '.lotus-part-'));
    const temporary = path.join(stage, 'file');
    try {
      const progress = bytes => onProgress({ phase: 'transfer', file: entry.name, bytes: done + bytes, total });
      progress(0);
      await receiveFile(url, key, { ...request, name: entry.name, hash: entry.hash }, entry, temporary, signal, progress);
      await checkParents(root, entry.name);
      const current = (await fingerprint(target, false, signal))?.hash ?? null;
      if (current !== before) throw new Error('Файл изменился во время передачи: ' + entry.name + '. Уже записано: ' + (added + updated));
      if (before !== null) {
        const mode = (await fs.lstat(target)).mode;
        await beforeReplace(entry.name, target);
        await fs.chmod(temporary, mode & 0o777);
      }
      signal.throwIfAborted();
      await fs.rename(temporary, target);
      await onApplied(entry.name, entry.hash);
      if (before === null) added++;
      else updated++;
      done += entry.size;
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
  }

  await requestSnapshot(url, key, 'confirmed', { ...request, files: nextBaseline }, signal);
  return { added, updated, unchanged, baseline: nextBaseline };
}
