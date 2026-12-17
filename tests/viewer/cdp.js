// Minimal DevTools-protocol driver for headless chromium (node's built-in
// WebSocket and fetch; no packages). Used by the viewer smoke tests.
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch(port, width, height) {
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'rts-cdp-'));
  // --mute-audio: in WSL, chromium's sound reaches the Windows speakers
  // (WSLg PulseAudio), and the game plays ambience, barks and story cues.
  const chrome = spawn('chromium', ['--headless=new', '--no-sandbox', '--disable-gpu', '--mute-audio',
    '--user-data-dir=' + prof, '--remote-debugging-port=' + port,
    '--window-size=' + (width || 1400) + ',' + (height || 860), '--allow-file-access-from-files',
    'about:blank'], { stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 50 && !target; i++) {
    await sleep(200);
    try {
      const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
      target = list.find((t) => t.type === 'page');
    } catch (e) { /* not up yet */ }
  }
  if (!target) { chrome.kill(); throw new Error('chromium did not start'); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let nextId = 1;
  const pending = new Map();
  const errors = [];
  // console.error calls and browser log errors (failed loads, worker
  // errors), kept apart from uncaught exceptions; local_smoke checks them.
  const consoleErrors = [];
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if (d.error) p.reject(new Error(d.error.message)); else p.resolve(d.result);
    } else if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') {
      consoleErrors.push(d.params.args.map((a) => a.value !== undefined ? a.value : a.description).join(' '));
    } else if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error') {
      consoleErrors.push(d.params.entry.text + (d.params.entry.url ? ' ' + d.params.entry.url : ''));
    } else if (d.method === 'Runtime.exceptionThrown') {
      errors.push(d.params.exceptionDetails.exception
        ? d.params.exceptionDetails.exception.description : d.params.exceptionDetails.text);
    }
  };
  const cdp = (method, params) => {
    const id = nextId++;
    ws.send(JSON.stringify({ id, method, params: params || {} }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  };
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Log.enable');
  const b = {
    cdp, errors, consoleErrors,
    async eval(expr) {
      const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true });
      if (r.exceptionDetails) throw new Error('page error: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
      return r.result.value;
    },
    async mouse(type, x, y, button) {
      await cdp('Input.dispatchMouseEvent', { type, x, y, button: button || 'left', clickCount: 1 });
    },
    async click(x, y, button) {
      await b.mouse('mouseMoved', x, y, 'none');
      await b.mouse('mousePressed', x, y, button);
      await b.mouse('mouseReleased', x, y, button);
    },
    async shot(file) {
      const r = await cdp('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      console.log('  screenshot ' + file);
    },
    async close() {
      try { ws.close(); } catch (e) { /* ignore */ }
      chrome.kill();
      await sleep(300);
      fs.rmSync(prof, { recursive: true, force: true });
    }
  };
  return b;
}

function checker() {
  let fails = 0;
  const check = (ok, what) => {
    console.log((ok ? 'PASS ' : 'FAIL ') + what);
    if (!ok) fails++;
  };
  check.fails = () => fails;
  return check;
}

module.exports = { launch, sleep, checker };
