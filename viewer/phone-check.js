// Web build only (tools/build_web.sh puts it in the play page's head):
// the game needs a mouse or a big touch screen, so phones go to
// mobile.html before anything loads. Tablets and computers play.
// A phone: the browser says "Mobi"/iPhone/iPod, or a touch-only screen
// whose short side is under 600 CSS pixels. iPads (768 and up) and
// laptops with touch screens (they have a mouse too) are not phones.
// Testing on a phone anyway: add ?phone=ok to the address.
(function () {
  'use strict';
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
})();
