// Tiny static server for the fixture. Binds to localhost only (WebAuthn needs a hostname, not an IP address).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export function start(port = 0) {
  const srv = http.createServer((req, res) => {
    const route = new URL(req.url, 'http://localhost').pathname;
    if (route === '/' || route === '/index.html') { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(fs.readFileSync(path.join(here, 'index.html'))); }
    else { res.statusCode = 404; res.end('not found'); }
  });
  return new Promise((resolve) => srv.listen(port, 'localhost', () => resolve({ srv, url: 'http://localhost:' + srv.address().port + '/' })));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { url } = await start(Number(process.env.PORT) || 8788);
  console.log('fixture at ' + url);
}
