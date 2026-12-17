import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { serveProjects, updateCopy } from '../src/transfer.mjs';

test('a project over 32 MiB resumes after interruption without rewriting completed files', async t => {
  const temp = await fs.mkdtemp(path.join(tmpdir(), 'lotus-streaming-'));
  const source = path.join(temp, 'source');
  const target = path.join(temp, 'target');
  await fs.mkdir(source);
  await fs.mkdir(target);
  const a = path.join(source, 'a.txt');
  await fs.writeFile(a, 'first');
  await fs.writeFile(path.join(source, 'empty.txt'), '');
  await fs.mkdir(path.join(source, 'node_modules'));
  await fs.writeFile(path.join(source, 'node_modules', 'excluded.txt'), 'excluded');
  const large = 36 * 1024 * 1024 + 19;
  const file = await fs.open(path.join(source, 'z.bin'), 'w');
  try {
    await file.truncate(large);
    await file.write(Buffer.from('end'), 0, 3, large - 3);
  } finally {
    await file.close();
  }
  const key = randomBytes(32);
  const controller = new AbortController();
  const server = await serveProjects(key, {
    getProject: () => ({ root: source, signal: controller.signal }),
    onConfirmed: () => {},
    onProfile: () => []
  });
  t.after(async () => {
    controller.abort();
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
    await fs.rm(temp, { recursive: true, force: true });
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const baseline = Object.create(null);
  const apply = (name, hash) => { baseline[name] = hash; };
  const cancel = new AbortController();
  await assert.rejects(updateCopy(url, key, 'demo', 'first', target, baseline, cancel.signal, apply, () => {}, progress => {
    if (progress.file === 'z.bin' && progress.bytes > 1024 * 1024) cancel.abort();
  }), /abort/i);
  assert.deepEqual((await fs.readdir(target)).sort(), ['a.txt', 'empty.txt']);
  const before = (await fs.stat(path.join(target, 'a.txt'))).mtimeMs;

  const result = await updateCopy(url, key, 'demo', 'second', target, baseline,
    controller.signal, apply, () => {});
  assert.equal(result.added, 1);
  assert.equal(result.unchanged, 2);
  assert.equal((await fs.stat(path.join(target, 'a.txt'))).mtimeMs, before);
  const received = await fs.open(path.join(target, 'z.bin'));
  try {
    assert.equal((await received.stat()).size, large);
    const tail = Buffer.alloc(3);
    await received.read(tail, 0, tail.length, large - 3);
    assert.equal(tail.toString(), 'end');
  } finally {
    await received.close();
  }
});
