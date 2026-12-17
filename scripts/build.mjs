import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const builder = path.join(root, 'node_modules', 'electron-builder', 'cli.js');
const output = path.join(root, 'dist');
const staging = await fs.mkdtemp(path.join(tmpdir(), 'lotus-transfer-build-'));

try {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      builder,
      ...process.argv.slice(2),
      '--publish=never',
      '--config.directories.output=' + staging
    ], { cwd: root, stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error('Сборка завершилась с ошибкой: ' + (signal ?? code)));
    });
  });
  const files = (await fs.readdir(staging))
    .filter(name => /^Lotus-Transfer-.*\.(dmg|exe)(\.blockmap)?$/.test(name) && !name.includes('.__uninstaller'));
  if (!files.some(name => !name.endsWith('.blockmap'))) {
    throw new Error('В результате сборки нет установщиков DMG или EXE');
  }
  await fs.mkdir(output, { recursive: true });
  for (const name of files) {
    await fs.copyFile(path.join(staging, name), path.join(output, name));
  }
  console.log('Установщики: ' + output);
} finally {
  await fs.rm(staging, { recursive: true, force: true });
}
