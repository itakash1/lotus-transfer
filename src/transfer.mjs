import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const limit = 32 * 1024 * 1024;
const digest = data => createHash('sha256').update(data).digest('hex');

function privateKeyContent(data) {
  const header = data.subarray(0, 4096).toString('utf8');
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|^PuTTY-User-Key-File-/m.test(header);
}

function excluded(name) {
  return /^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|\.gnupg|\.npmrc|\.pypirc|known_hosts|authorized_keys|id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-].*)?|credentials(?:\..*)?|secrets?(?:\..*)?)$/i.test(name)
    || /\.(?:pem|key|p12|pfx|ppk|kdbx|sql|sqlite3?|dump|bak)$/i.test(name);
}

async function snapshot(root, relative = '', files = [], budget = { bytes: 0 }) {
  for (const entry of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
    if (excluded(entry.name)) continue;
    const name = relative ? relative + '/' + entry.name : entry.name;
    validateName(name);
    if (entry.isDirectory()) {
      files.push({ name, directory: true });
      await snapshot(root, name, files, budget);
    } else if (entry.isFile()) {
      const file = await fs.open(path.join(root, name), 'r');
      try {
        const { size } = await file.stat();
        budget.bytes += size;
        if (budget.bytes > limit) throw new Error('Лимит папки — 32 МиБ');
        const data = Buffer.alloc(size);
        const { bytesRead } = await file.read(data, 0, size, 0);
        if (bytesRead !== size || (await file.stat()).size !== size) {
          throw new Error('Файл изменился во время чтения: ' + name);
        }
        if (!privateKeyContent(data)) files.push({ name, hash: digest(data), data: data.toString('base64') });
      } finally {
        await file.close();
      }
    } else {
      throw new Error('Неподдерживаемый тип файла: ' + name);
    }
  }
  return files;
}

function validateName(name) {
  if (typeof name !== 'string' || name.split('/').some(part =>
    !part || part === '.' || part === '..' || /[<>:"\\|?*\x00-\x1f]|[. ]$/u.test(part) ||
    /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part))) {
    throw new Error('Имя несовместимо с Windows: ' + name);
  }
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
}

export async function serveProjects(key, { getProject, onConfirmed, onOffer, onProfile }) {
  const snapshots = new Map();
  const receiveRequests = new Map();
  const server = http.createServer({ requestTimeout: 15_000 }, async (req, res) => {
    const route = /^\/(manifest|files|confirmed|offer|profile)\/([a-f0-9]{32})$/.exec(req.url ?? '');
    if (req.method !== 'POST' || !route) return res.writeHead(404).end();
    const [, action, challenge] = route;
    const context = action + ':request:' + challenge;
    try {
      const request = open(await readBody(req), key, context);
      if (action === 'profile') return sendResponse(res, onProfile(), key, action, challenge);
      if (action === 'offer') {
        const now = Date.now();
        for (const [nonce, expiration] of receiveRequests) {
          if (expiration < now) receiveRequests.delete(nonce);
        }
        if (!Number.isSafeInteger(request.time) || Math.abs(now - request.time) > 30_000 ||
            receiveRequests.has(challenge) || receiveRequests.size >= 256) return res.writeHead(409).end();
        receiveRequests.set(challenge, now + 60_000);
        let result;
        try {
          result = await onOffer(request, req.socket.remoteAddress);
        } catch (error) {
          result = { error: error.message };
        }
        return sendResponse(res, result, key, action, challenge);
      }
      const project = getProject(request, req.socket.remoteAddress);
      if (!project) return res.writeHead(404).end();
      let result;
      if (action === 'manifest') {
        await checkDirectory(project);
        const files = await snapshot(project);
        const manifest = files.map(({ data, ...entry }) => entry);
        const names = new Set(manifest.map(entry => entry.name.normalize('NFC').toLowerCase()));
        if (names.size !== files.length) throw new Error('В папке есть имена, совпадающие без учёта регистра');
        if (snapshots.size >= 4 && !snapshots.has(request.grant)) snapshots.delete(snapshots.keys().next().value);
        snapshots.set(request.grant, files);
        result = manifest;
      } else if (action === 'confirmed') {
        const files = snapshots.get(request.grant);
        if (!files) return res.writeHead(409).end();
        const expected = Object.fromEntries(files.filter(entry => !entry.directory)
          .map(entry => [entry.name, entry.hash]));
        if (JSON.stringify(request.files) !== JSON.stringify(expected)) return res.writeHead(409).end();
        await onConfirmed(request, project, expected);
        snapshots.delete(request.grant);
        result = true;
      } else {
        const wanted = new Map(request.wanted);
        result = (snapshots.get(request.grant) ?? []).filter(entry => wanted.has(entry.name) && wanted.get(entry.name) === entry.hash);
      }
      sendResponse(res, result, key, action, challenge);
    } catch (error) {
      if (res.destroyed) return;
      // Filesystem errors belong to the sender. Avoid sending its local paths.
      res.writeHead(error.code === 'ENOENT' ? 410 : 400).end();
    }
  });
  await listen(server, 0, '0.0.0.0');
  return server;
}

function sendResponse(res, value, key, action, challenge) {
  const data = seal(value, key, action + ':response:' + challenge);
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': 'no-store'
  }).end(data);
}

export async function requestOffer(url, key, offer, signal) {
  const result = await requestSnapshot(url, key, 'offer', { ...offer, time: Date.now() }, signal);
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
  if (result.length > limit * 2 + 28) throw new Error('Передача превышает лимит');
  return result;
}

export function open(data, key, context) {
  if (data.length < 28) throw new Error('Неполная передача');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(data.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]));
}

async function readBody(body) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > limit * 2 + 28) throw new Error('Передача превышает лимит');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function requestSnapshot(url, key, action, request, signal) {
  const challenge = randomBytes(16).toString('hex');
  const response = await fetch(url + '/' + action + '/' + challenge, {
    method: 'POST',
    body: seal(request, key, action + ':request:' + challenge),
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(action === 'offer' ? 80_000 : 15_000)])
  });
  if (response.status === 404) throw new Error('Отправитель больше не раздаёт эту папку');
  if (response.status === 409) throw new Error('Передача устарела. Запустите её ещё раз');
  if (response.status === 410) throw new Error('Папка на отправителе недоступна');
  if (response.status === 400) throw new Error('Отправитель не смог подготовить папку. Проверьте её путь, имена файлов и лимит 32 МиБ');
  if (!response.ok) throw new Error('Отправитель ответил кодом ' + response.status);
  return open(await readBody(response.body), key, action + ':response:' + challenge);
}

async function statIfPresent(target) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function localHash(target) {
  const info = await statIfPresent(target);
  if (!info) return null;
  if (!info.isFile()) throw new Error('По пути файла находится папка или ссылка: ' + target);
  if (info.size > limit) return 'oversize';
  return digest(await fs.readFile(target));
}

async function checkDirectory(target) {
  const info = await statIfPresent(target);
  if (info && !info.isDirectory()) throw new Error('По пути папки находится файл или ссылка: ' + target);
}

export async function updateCopy(url, key, project, grant, root, baseline, signal, onApplied, beforeReplace) {
  const manifest = await requestSnapshot(url, key, 'manifest', { project, grant }, signal);
  signal.throwIfAborted();
  const directories = new Set(['']);
  const names = new Set();
  const changes = new Map();
  let unchanged = 0;
  const nextBaseline = Object.create(null);
  await checkDirectory(root);

  for (const entry of manifest) {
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
    if (!/^[a-f0-9]{64}$/.test(entry.hash ?? '')) throw new Error('Некорректная контрольная сумма');
    const before = await localHash(target);
    if (before === entry.hash) unchanged++;
    else if (before === 'oversize') throw new Error('Локальный файл превышает лимит: ' + entry.name);
    else if (before !== null && before !== baseline[entry.name]) {
      throw new Error('Есть локальные правки: ' + entry.name);
    } else changes.set(entry.name, { before, after: entry.hash });
    nextBaseline[entry.name] = entry.hash;
  }

  const files = changes.size ? await requestSnapshot(url, key, 'files', {
    project, grant,
    wanted: [...changes].map(([name, entry]) => [name, entry.after])
  }, signal) : [];
  signal.throwIfAborted();
  const stage = await fs.mkdtemp(path.join(path.dirname(root), '.mac-test-'));
  let added = 0;
  let updated = 0;
  try {
    const pending = new Set(changes.keys());
    for (const entry of files) {
      if (!pending.delete(entry.name) || typeof entry.data !== 'string') {
        throw new Error('Получен неожиданный файл');
      }
      const data = Buffer.from(entry.data, 'base64');
      if (privateKeyContent(data)) throw new Error('В снимке обнаружен приватный ключ');
      if (digest(data) !== changes.get(entry.name).after) throw new Error('Файл не прошёл проверку: ' + entry.name);
      await fs.writeFile(path.join(stage, String(files.length - pending.size)), data, { flag: 'wx' });
    }
    if (pending.size) throw new Error('Отправитель вернул неполный набор файлов');
    for (const directory of directories) {
      signal.throwIfAborted();
      const target = path.join(root, directory);
      await checkDirectory(target);
      await fs.mkdir(target, { recursive: true });
    }
    for (const [index, entry] of files.entries()) {
      signal.throwIfAborted();
      const target = path.join(root, entry.name);
      const { before } = changes.get(entry.name);
      if (await localHash(target) !== before) {
        throw new Error('Файл изменился во время передачи: ' + entry.name + '. Уже записано: ' + (added + updated));
      }
      if (before !== null) await beforeReplace(entry.name, target);
      await fs.rename(path.join(stage, String(index + 1)), target);
      await onApplied(entry.name, changes.get(entry.name).after);
      if (before === null) added++;
      else updated++;
    }
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
  await requestSnapshot(url, key, 'confirmed', { project, grant, files: nextBaseline }, signal);
  return { added, updated, unchanged, baseline: nextBaseline };
}
