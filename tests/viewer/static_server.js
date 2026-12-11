// Tiny static file server for the web-build smoke test: serves a folder
// (build-web/site) under a URL prefix, as IIS would serve it from a
// subfolder; anything outside the prefix is 404. Binds 127.0.0.1.
// It sends the custom headers from the folder's web.config (the CSP and
// nosniff), so the tests run under the headers IIS will send.
//   node tests/viewer/static_server.js <dir> <port> [prefix, default /rts/]
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const dir = path.resolve(process.argv[2] || '.');
const port = +(process.argv[3] || 8370);
const prefix = process.argv[4] || '/rts/';
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.wasm': 'application/wasm', '.rtsr': 'application/octet-stream', '.png': 'image/png'
};

const headers = {};
try {
  const conf = fs.readFileSync(path.join(dir, 'web.config'), 'utf8');
  const block = (/<customHeaders>([\s\S]*?)<\/customHeaders>/.exec(conf) || [])[1] || '';
  for (const m of block.matchAll(/<add name="([^"]+)" value="([^"]*)"/g)) headers[m[1]] = m[2];
} catch (e) { /* no web.config: no extra headers */ }

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method !== 'GET' || !url.pathname.startsWith(prefix)) { res.writeHead(404); res.end(); return; }
  const rel = decodeURIComponent(url.pathname.slice(prefix.length)) || 'index.html';
  const file = path.join(dir, path.normalize(rel));
  if (!file.startsWith(dir + path.sep) || !MIME[path.extname(file)]) { res.writeHead(404); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, Object.assign({ 'Content-Type': MIME[path.extname(file)], 'Cache-Control': 'no-store' },
      headers));
    res.end(data);
  });
});
server.on('error', (e) => { console.error('static_server: ' + e.message); process.exit(3); });
server.listen(port, '127.0.0.1', () => console.log('static_server: ' + dir + ' at http://localhost:' + port + prefix +
  ' (headers: ' + (Object.keys(headers).join(', ') || 'none') + ')'));
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
