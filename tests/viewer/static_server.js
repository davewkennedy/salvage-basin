// Tiny static file server for the web-build smoke test: serves a folder
// (build-web/site) under a URL prefix, as IIS would serve it from a
// subfolder; anything outside the prefix is 404. Binds 127.0.0.1.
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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method !== 'GET' || !url.pathname.startsWith(prefix)) { res.writeHead(404); res.end(); return; }
  const rel = decodeURIComponent(url.pathname.slice(prefix.length)) || 'index.html';
  const file = path.join(dir, path.normalize(rel));
  if (!file.startsWith(dir + path.sep) || !MIME[path.extname(file)]) { res.writeHead(404); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)], 'Cache-Control': 'no-store' });
    res.end(data);
  });
});
server.on('error', (e) => { console.error('static_server: ' + e.message); process.exit(3); });
server.listen(port, '127.0.0.1', () => console.log('static_server: ' + dir + ' at http://localhost:' + port + prefix));
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
