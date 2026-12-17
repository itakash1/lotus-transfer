import dgram from 'node:dgram';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomBytes } from 'node:crypto';
import { open, requestOffer, requestProfile, seal, serveProjects, updateCopy } from './transfer.mjs';
import { newIdentity, pairingKey } from './identity.mjs';

const discoveryPort = 45837;
const interval = 3_000;
const staleAfter = 12_000;
const discoveryContext = 'lotus-discovery-v4';
const grantIdle = 120_000;
const namePattern = /^[\p{L}\p{N}][\p{L}\p{N}_. -]{0,63}$/u;

export async function createSync({ directory, encrypt, decrypt, chooseFolder, platform = process.platform }) {
  const settingsFile = path.join(directory, 'sync.json');
  const id = randomBytes(16).toString('hex');
  let config = { identity: null, peerCode: '', profile: [], folders: [], baselines: {}, history: [] };
  let runtime;
  let transition = false;
  let connectionError = '';
  const statuses = new Map();
  const busy = new Map();
  const jobs = new Map();
  const grants = new Map();

  await fs.mkdir(directory, { recursive: true });
  try {
    const { code: oldSharedCode, ...saved } = JSON.parse(await fs.readFile(settingsFile, 'utf8'));
    config = { ...config, ...saved };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  config.folders = config.folders.map(({ directory: oldPath, direction, ...folder }) => ({
    ...folder,
    paths: folder.paths ?? { [platform]: oldPath }
  }));

  let writes = Promise.resolve();
  function save() {
    const content = JSON.stringify(config, null, 2) + '\n';
    const operation = writes.catch(() => {}).then(async () => {
      const temporary = settingsFile + '.' + randomBytes(8).toString('hex');
      try {
        await fs.writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
        await fs.rename(temporary, settingsFile);
      } finally {
        await fs.rm(temporary, { force: true });
      }
    });
    writes = operation;
    return operation;
  }

  function folderFor(key) {
    return config.folders.find(folder => folder.key === key);
  }

  function state() {
    const peers = runtime ? [...runtime.peers.values()] : [];
    return {
      paired: Boolean(config.peerCode),
      hasCode: Boolean(config.identity),
      profile: config.profile,
      history: config.history,
      platform,
      folders: config.folders.map(folder => ({
        ...folder,
        online: peers.some(peer => peer.projects.includes(folder.key)),
        busy: busy.has(folder.key),
        status: statuses.get(folder.key)
      })),
      busy: transition,
      peers: new Set(peers.map(peer => peer.id)).size,
      connectionError
    };
  }

  async function saveFolder(input) {
    const name = String(input.name ?? '').trim().normalize('NFC');
    if (!namePattern.test(name)) throw new Error('Введите название проекта до 64 символов');
    const key = name.toLowerCase();
    const previous = input.key ? folderFor(input.key) : undefined;
    if (input.key && !previous) throw new Error('Проект не найден');
    if (!previous && config.folders.length >= 24) throw new Error('В этой версии можно добавить до 24 папок');
    if (config.folders.some(folder => folder !== previous && folder.key === key)) {
      throw new Error('Такое название уже используется');
    }

    const paths = { [platform]: String(input.directory ?? '').trim() };
    if (!path.isAbsolute(paths[platform] ?? '')) throw new Error('Выберите папку проекта на этом устройстве');
    const localPath = await fs.realpath(paths[platform]);
    if (!(await fs.stat(localPath)).isDirectory()) throw new Error('Выберите папку проекта');
    const normalize = value => platform === 'win32' || platform === 'darwin'
      ? value.normalize('NFC').toLowerCase() : value;
    const candidate = normalize(localPath);
    const overlaps = (a, b) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
    if (localPath === path.parse(localPath).root || config.folders.some(folder => folder !== previous &&
      folder.paths[platform] && overlaps(candidate, normalize(folder.paths[platform])))) {
      throw new Error('Выберите отдельную папку проекта без пересечения с другими путями');
    }
    paths[platform] = localPath;
    const folder = { key, name, paths };
    config.folders = previous
      ? config.folders.map(existing => existing === previous ? folder : existing)
      : [...config.folders, folder];
    if (previous && previous.key !== key) {
      const baseline = config.baselines[previous.key];
      if (baseline?.directory === localPath) config.baselines[key] = baseline;
      delete config.baselines[previous.key];
      statuses.delete(previous.key);
    }
    if (config.baselines[key]?.directory !== localPath) delete config.baselines[key];
  }

  async function configure(action, input) {
    if (transition || busy.size) throw new Error('Дождитесь завершения текущей передачи');
    transition = true;
    const previous = config;
    config = { ...config, baselines: { ...config.baselines } };
    try {
      if (action === 'generate') {
        config.identity ??= newIdentity(encrypt);
      } else if (action === 'pair') {
        if (config.peerCode) throw new Error('Сначала отзовите связь с другим устройством');
        const code = String(input.code ?? '').trim();
        config.identity ??= newIdentity(encrypt);
        pairingKey(config.identity, code, decrypt);
        config.peerCode = code;
      } else if (action === 'unpair') {
        config.peerCode = '';
        config.identity = null;
        config.profile = [];
      } else if (action === 'saveFolder') {
        await saveFolder(input);
      } else if (action === 'remove') {
        config.folders = config.folders.filter(folder => folder.key !== input.key);
        delete config.baselines[input.key];
        statuses.delete(input.key);
      }
      await save();
    } catch (error) {
      config = previous;
      throw error;
    } finally {
      transition = false;
    }
    await connect();
  }

  async function connect() {
    if (!config.peerCode || !config.identity) {
      if (runtime) {
        runtime.controller.abort();
        clearInterval(runtime.timer);
        runtime.socket.close();
        runtime.server.closeAllConnections();
        runtime.server.close();
        runtime = undefined;
      }
      for (const token of grants.keys()) revoke(token);
      jobs.clear();
      connectionError = '';
      return;
    }
    if (runtime) {
      runtime.announce();
      return;
    }
    transition = true;
    let current;
    try {
      const key = pairingKey(config.identity, config.peerCode, decrypt);
      current = { key, controller: new AbortController(), peers: new Map() };
      current.server = await serveProjects(key, {
        getProject: (request, address, response) => {
          const grant = grants.get(request.grant);
          if (!grant || grant.project !== request.project || grant.address !== address ||
              (!grant.active && grant.expires < Date.now())) return;
          const root = folderFor(request.project)?.paths[platform];
          if (!root) return;
          grant.active++;
          response.once('close', () => {
            grant.active--;
            grant.expires = Date.now() + grantIdle;
          });
          return { root, signal: grant.controller.signal };
        },
        onConfirmed: async (request, localPath, files) => {
          await saveBaseline(request.project, localPath, files);
          if (grants.get(request.grant)?.hold) {
            await record(folderFor(request.project), 'send', { text: 'Передача завершена' });
          }
          revoke(request.grant);
        },
        onOffer: async (request, address) => {
          const peer = await findSender(current, request, address);
          return incomingOffer(current, request, peer);
        },
        onJob: (request, address) => {
          const job = jobs.get(request.job);
          if (!job || job.address !== address) return { error: 'Передача завершилась или устарела' };
          return job.result ?? { pending: true };
        },
        onProgress: (project, file, bytes, total) => showProgress(project, 'send', { phase: 'transfer', file, bytes, total }),
        onProfile: localProfile
      });
      current.socket = await discover(current, id, platform, localProfile, peer => refreshProfile(current, peer));
      runtime = current;
      current.timer = setInterval(() => {
        prunePeers(current);
        for (const [token, grant] of grants) {
          if (!grant.active && grant.expires < Date.now()) {
            if (grant.hold) statuses.set(grant.project, { text: 'Передача прервана', error: true });
            revoke(token);
          }
        }
        for (const [job, entry] of jobs) if (entry.expires < Date.now()) jobs.delete(job);
        current.announce();
      }, interval);
      current.announce();
      connectionError = '';
    } catch (error) {
      current?.server?.closeAllConnections();
      current?.server?.close();
      current?.socket?.close();
      connectionError = 'Не удалось запустить поиск устройств: ' + error.message;
    } finally {
      transition = false;
    }
  }

  async function saveBaseline(project, localPath, files) {
    const saved = config.baselines[project];
    if (saved?.directory === localPath && JSON.stringify(saved.files) === JSON.stringify(files)) return;
    config.baselines[project] = { directory: localPath, files };
    await save();
  }

  function localProfile() {
    return config.folders.filter(folder => folder.paths[platform]).map(folder => ({
      key: folder.key, name: folder.name, platform, directory: folder.paths[platform]
    }));
  }

  async function refreshProfile(current, peer) {
    if (current.profileRequest || current.profileRevision === peer.revision) return;
    current.profileRequest = true;
    try {
      const profile = await requestProfile(peer.url, current.key, current.controller.signal);
      if (!Array.isArray(profile) || profile.length > 24) return;
      const clean = profile.filter(folder => typeof folder.name === 'string' && namePattern.test(folder.name) &&
        folder.key === folder.name.normalize('NFC').toLowerCase() && folder.platform === peer.platform &&
        typeof folder.directory === 'string' && folder.directory.length <= 2048);
      if (runtime !== current) return;
      if (JSON.stringify(config.profile) !== JSON.stringify(clean)) {
        config.profile = clean;
        await save();
      }
      current.profileRevision = peer.revision;
    } catch {
      // Discovery retries while the peer remains available.
    } finally {
      current.profileRequest = false;
    }
  }

  async function findSender(current, request, address) {
    const until = Date.now() + interval + 500;
    do {
      const peer = current.peers.get(request.id + ':' + address);
      if (peer && Date.now() - peer.seen <= staleAfter && peer.projects.includes(request.project)) return peer;
      await delay(150, undefined, { signal: current.controller.signal });
    } while (Date.now() < until);
    throw new Error('Связанное устройство не найдено в локальной сети');
  }

  function permit(project, peer, hold = false) {
    const token = randomBytes(32).toString('hex');
    grants.set(token, {
      project, address: peer.address, expires: Date.now() + grantIdle,
      active: 0, hold, controller: new AbortController()
    });
    return token;
  }

  function revoke(token) {
    const grant = grants.get(token);
    if (!grant) return;
    grants.delete(token);
    grant.controller.abort();
    if (grant.hold) busy.delete(grant.project);
  }

  function showProgress(project, direction, progress) {
    const text = progress.phase === 'compare' ? 'Проверяем файлы…'
      : direction === 'send' ? 'Отправляем файлы…' : 'Получаем файлы…';
    statuses.set(project, { text, progress });
  }

  async function receiveCopy(current, peer, folder, token) {
    const localPath = folder.paths[platform];
    const saved = config.baselines[folder.key];
    const baseline = Object.assign(Object.create(null), saved?.directory === localPath ? saved.files : {});
    let backup;
    let applied = false;
    try {
      const result = await updateCopy(peer.url, current.key, folder.key, token, localPath, baseline, current.controller.signal,
        (entry, hash) => {
          baseline[entry] = hash;
          applied = true;
        },
        async (entry, target) => {
          backup ??= await fs.mkdtemp(path.join(directory, 'backup-'));
          const destination = path.join(backup, entry);
          await fs.mkdir(path.dirname(destination), { recursive: true });
          await fs.copyFile(target, destination);
        },
        progress => showProgress(folder.key, 'receive', progress));
      await saveBaseline(folder.key, localPath, result.baseline);
      return { added: result.added, updated: result.updated, unchanged: result.unchanged, backup };
    } catch (error) {
      if (applied) await saveBaseline(folder.key, localPath, baseline);
      if (backup) error.backup = backup;
      throw error;
    } finally {
      if (backup) await pruneBackups(backup);
    }
  }

  async function pruneBackups(latest) {
    const entries = (await fs.readdir(directory, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && /^backup-[a-zA-Z0-9]{6}$/.test(entry.name));
    const ordered = await Promise.all(entries.map(async entry => {
      const target = path.join(directory, entry.name);
      return { target, time: (await fs.stat(target)).mtimeMs };
    }));
    ordered.sort((a, b) => b.time - a.time);
    await Promise.all(ordered.slice(5).filter(entry => entry.target !== latest)
      .map(entry => fs.rm(entry.target, { recursive: true, force: true })));
  }

  async function record(folder, direction, result) {
    const { added = 0, updated = 0, unchanged = 0, backup, error } = result;
    const text = error || result.text || (added || updated
      ? `Добавлено: ${added} · Обновлено: ${updated}`
      : `Без изменений: ${unchanged}`);
    statuses.set(folder.key, { text, error: Boolean(error) });
    config.history = [{ name: folder.name, direction, text, backup, time: Date.now() }, ...config.history].slice(0, 30);
    await save();
  }

  function incomingOffer(current, request, peer) {
    const folder = folderFor(request.project);
    if (transition || !folder?.paths[platform] || busy.size ||
        !['send', 'receive'].includes(request.direction)) throw new Error('Устройство занято или проект недоступен');
    if (request.direction === 'receive') {
      busy.set(folder.key, 'send');
      showProgress(folder.key, 'send', { phase: 'compare' });
      return { grant: permit(folder.key, peer, true) };
    }
    if (!/^[a-f0-9]{64}$/.test(request.grant ?? '')) throw new Error('Некорректное разрешение на передачу');
    const id = randomBytes(16).toString('hex');
    const job = { address: peer.address, expires: Infinity };
    jobs.set(id, job);
    busy.set(folder.key, 'receive');
    void (async () => {
      try {
        const result = await receiveCopy(current, peer, folder, request.grant);
        await record(folder, 'receive', result);
        const { backup, ...counts } = result;
        job.result = counts;
      } catch (error) {
        job.result = { error: error.message };
        await record(folder, 'receive', { error: error.message, backup: error.backup }).catch(() => {});
      } finally {
        job.expires = Date.now() + grantIdle;
        busy.delete(folder.key);
      }
    })();
    return { job: id, pending: true };
  }

  async function runTransfer(key, direction) {
    if (transition || busy.size) throw new Error('Дождитесь завершения текущей передачи');
    const current = runtime;
    const folder = folderFor(key);
    if (!current || !folder?.paths[platform]) throw new Error('Настройте связь и выберите папку на этом устройстве');
    prunePeers(current);
    const candidates = [...current.peers.values()].filter(peer => peer.projects.includes(key));
    const peers = new Set(candidates.map(peer => peer.id));
    if (peers.size !== 1) throw new Error(peers.size
      ? 'Найдено несколько устройств с этим проектом'
      : 'Откройте Lotus Transfer на втором устройстве и добавьте проект с тем же именем');
    busy.set(key, direction);
    showProgress(key, direction, { phase: 'compare' });
    try {
      let result;
      for (const peer of candidates) {
        const grant = direction === 'send' ? permit(key, peer) : undefined;
        try {
          const offer = await requestOffer(peer.url, current.key, { project: key, id, direction, grant }, current.controller.signal);
          result = direction === 'send' ? offer : await receiveCopy(current, peer, folder, offer.grant);
          break;
        } catch (error) {
          if (!['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(error.cause?.code)) throw error;
        } finally {
          if (grant) revoke(grant);
        }
      }
      if (!result) throw new Error('Проверьте доступ Lotus Transfer к локальной сети на втором устройстве');
      await record(folder, direction, result);
    } catch (error) {
      await record(folder, direction, { error: error.message, backup: error.backup });
      throw error;
    } finally {
      busy.delete(key);
    }
  }

  await connect();

  return async function action(input) {
    const { action } = input;
    if (action === 'state') return state();
    if (action === 'chooseFolder') return { directory: await chooseFolder() };
    if (action === 'showCode') return { code: config.identity?.code ?? '' };
    if (action === 'send' || action === 'receive') await runTransfer(input.key, action);
    else if (['saveFolder', 'remove', 'generate', 'pair', 'unpair'].includes(action)) await configure(action, input);
    else throw new Error('Неизвестная команда');
    return state();
  };
}

function prunePeers(current) {
  for (const [address, peer] of current.peers) {
    if (Date.now() - peer.seen > staleAfter) current.peers.delete(address);
  }
}

function broadcastAddresses() {
  const targets = new Set(['255.255.255.255']);
  for (const address of Object.values(os.networkInterfaces()).flat()) {
    if (address.internal || address.family !== 'IPv4') continue;
    const mask = address.netmask.split('.').map(Number);
    targets.add(address.address.split('.').map((part, index) => Number(part) | (255 ^ mask[index])).join('.'));
  }
  return targets;
}

async function discover(current, id, platform, localProfile, onPeer) {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(discoveryPort, '0.0.0.0', () => {
      socket.removeListener('error', reject);
      resolve();
    });
  });
  socket.on('error', () => {});
  try {
    socket.setBroadcast(true);
  } catch (error) {
    socket.close();
    throw error;
  }
  socket.on('message', (packet, remote) => {
    if (packet.length < 28 || packet.length > 8192) return;
    try {
      const data = open(packet, current.key, discoveryContext);
      if (data.id === id || !/^[a-f0-9]{32}$/.test(data.id ?? '') ||
          Math.abs(Date.now() - data.time) > staleAfter || !Number.isInteger(data.port) ||
          data.port < 1 || data.port > 65535 || !Array.isArray(data.projects)) return;
      const peer = {
        id: data.id,
        address: remote.address,
        platform: data.platform,
        revision: data.revision,
        url: 'http://' + remote.address + ':' + data.port,
        projects: data.projects,
        seen: Date.now()
      };
      current.peers.set(data.id + ':' + remote.address, peer);
      void onPeer(peer);
    } catch {
      // Ignore malformed announcements.
    }
  });
  current.announce = () => {
    const profile = localProfile();
    const revision = createHash('sha256').update(JSON.stringify(profile)).digest('hex');
    const packet = seal({
      id, platform, time: Date.now(), port: current.server.address().port,
      projects: profile.map(folder => folder.key), revision
    }, current.key, discoveryContext);
    for (const target of broadcastAddresses()) socket.send(packet, discoveryPort, target, () => {});
  };
  return socket;
}
