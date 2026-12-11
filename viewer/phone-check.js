// Web build only (tools/build_web.sh puts it in the play page's head):
// the game needs a mouse or a big touch screen, so phones go to
// mobile.html before anything loads. Tablets and computers play.
// A phone: the browser says "Mobi"/iPhone/iPod, or a touch-only screen
// whose short side is under 600 CSS pixels. iPads (768 and up) and
// laptops with touch screens (they have a mouse too) are not phones.
// Testing on a phone anyway: add ?phone=ok to the address.
(function () {
  'use strict';
  // On mobile.html itself (loaded at the end of its body, as the CSP
  // allows no inline script): show the page that was asked for.
  if (/mobile\.html$/.test(location.pathname)) { mobilePage(); return; }
  if (/[?&]phone=ok\b/.test(location.search)) return;
  var ua = navigator.userAgent || '';
  var touchOnly = window.matchMedia && matchMedia('(pointer: coarse)').matches &&
    !matchMedia('(any-pointer: fine)').matches;
  var shortSide = Math.min(screen.width || 9999, screen.height || 9999);
  if (/Mobi|iPhone|iPod/i.test(ua) || (touchOnly && shortSide < 600)) {
    // The page the phone asked for (a shared ?map= link, the replays
    // page) rides along, so mobile.html can offer it for a computer.
    location.replace('mobile.html#' + encodeURIComponent(location.href));
  }
  // The page that was asked for rides after the "#", so a shared map
  // link is not lost: show it, with a Copy button. Only links to this
  // same site are shown.
  function mobilePage() {
    scene();
    var want = '';
    try { want = decodeURIComponent(location.hash.slice(1)); } catch (e) { /* */ }
    var here = location.href.replace(/[#?].*$/, '').replace(/[^\/]*$/, '');
    if (want.indexOf(here) !== 0 || /mobile\.html/.test(want)) want = here;
    var a = document.getElementById('link'), b = document.getElementById('copy');
    a.href = want;
    a.textContent = want;
    document.getElementById('go').style.display = 'block';
    b.onclick = function () {
      var done = function () { b.textContent = 'Copied'; setTimeout(function () { b.textContent = 'Copy link'; }, 2000); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(want).then(done, function () { pick(); });
      else pick();
      function pick() {
        var r = document.createRange(); r.selectNodeContents(a);
        var s = getSelection(); s.removeAllRanges(); s.addRange(r);
        try { if (document.execCommand('copy')) done(); } catch (e) { /* */ }
      }
    };
  }
  // The title's sunset over the dunes (art.js, drawn in code) behind
  // the note, gently moving; one still frame with reduced motion.
  function scene() {
    var cv = document.getElementById('scene');
    if (!cv || !window.RtsArt || !cv.getContext) return;
    var g = cv.getContext('2d'), still = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    var last = 0;
    function frame(now) {
      var d = Math.min(2, window.devicePixelRatio || 1), w = Math.round(innerWidth * d), h = Math.round(innerHeight * d);
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
      if (now - last > 33) { last = now; RtsArt.drawTitleScene(g, w, h, now / 1000); }
      if (!still && !document.hidden) requestAnimationFrame(frame);
    }
    document.addEventListener('visibilitychange', function () { if (!document.hidden && !still) requestAnimationFrame(frame); });
    requestAnimationFrame(frame);
  }
})();
