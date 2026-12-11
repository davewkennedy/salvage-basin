// Replay tools for the Replays page (replays.html in the web build):
// turns a commands-only replay ("RTSC 1", what Download replay saves)
// back into a full one the viewer can play, by re-running the match in
// the engine (local-worker.js + rts.wasm, loaded on first use).
//
//   RTS_REPLAY.isCompact(text)   true for an "RTSC 1" file
//   RTS_REPLAY.expand(text, cb)  cb(error, fullText): error is '' on
//                                success, else why (fullText is then
//                                ''). A file that does not re-run to
//                                its recorded hashes (another version
//                                of the game made it) is an error.
//   RTS_REPLAY.busy()            true while an expand is running
//   RTS_REPLAY.cancel()          stops it: its cb gets "cancelled" (the
//                                engine restarts on the next expand).
//                                The engine refuses files that claim
//                                over 4 hours, but a long real match
//                                still takes a while.
// The viewer calls expand before it parses a file that isCompact.
(function () {
  'use strict';
  var worker = null, waiting = {}, nextId = 1;

  function start() {
    if (worker) return worker;
    worker = new Worker('local-worker.js');
    worker.onmessage = function (ev) {
      var m = ev.data;
      if (m.type === 'expand') {
        var cb = waiting[m.id];
        delete waiting[m.id];
        if (cb) cb(m.error || '', m.text || '');
      } else if (m.type === 'error') {
        failAll(m.message);
      }
    };
    worker.onerror = function (ev) {
      ev.preventDefault();
      failAll(ev.message || 'the replay engine did not start');
    };
    return worker;
  }

  function failAll(why) {
    var w = waiting;
    waiting = {};
    worker = null;  // try again next time
    Object.keys(w).forEach(function (id) { w[id](why, ''); });
  }

  window.RTS_REPLAY = {
    busy: function () { return Object.keys(waiting).length > 0; },
    cancel: function () {
      if (!worker) return;
      worker.terminate();
      failAll('cancelled');
    },
    isCompact: function (text) { return /^RTSC 1\r?\n/.test(String(text)); },
    expand: function (text, cb) {
      var id = nextId++;
      waiting[id] = cb;
      try {
        start().postMessage({ type: 'expand', id: id, text: String(text) });
      } catch (e) {
        delete waiting[id];
        cb((e && e.message) || String(e), '');
      }
    }
  };
})();
