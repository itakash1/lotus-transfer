import http from 'node:http';
import { promises as fs } from 'node:fs';
import { createSync } from './sync.mjs';

export async function openInterface(options) {
  const logo = await fs.readFile(new URL('../assets/lotus.svg', import.meta.url), 'utf8');
  const template = await fs.readFile(new URL('./window.html', import.meta.url), 'utf8');
  const script = await fs.readFile(new URL('./window.js', import.meta.url), 'utf8');
  const handle = await createSync(options);
  const page = template.replace('<!-- lotus -->', logo);
  const server = http.createServer(async (req, res) => {
    const authority = '127.0.0.1:' + server.address().port;
    if (req.headers.host !== authority) return res.writeHead(403).end();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'");
    if (req.method === 'GET' && req.url === '/') {
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
    }
    if (req.method === 'GET' && req.url === '/window.js') {
      return res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(script);
    }
    if (req.method !== 'POST' || req.url !== '/action' ||
        req.headers.origin !== 'http://' + authority || req.headers['content-type'] !== 'application/json') {
      return res.writeHead(403).end();
    }
    const chunks = [];
    let size = 0;
    let result;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 16_384) throw new Error('Запрос превышает лимит');
        chunks.push(chunk);
      }
      result = await handle(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } catch (error) {
      res.statusCode = 400;
      result = { error: error.message };
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(result));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return 'http://127.0.0.1:' + server.address().port;
}
