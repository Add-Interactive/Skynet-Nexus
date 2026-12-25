/* ============================================================================
   Skynet Nexus — Christmas Makeover (seasonal overlay)
   ----------------------------------------------------------------------------
   Adds the `xmas` class to <body> (which switches on /assets/css/xmas.css),
   builds a string of Christmas lights along the masthead, adds a small
   "Merry Christmas" ribbon by the logo, and runs a gentle snowfall.

   THE TOGGLE: set XMAS_ENABLED to false — or let the XMAS_UNTIL date pass —
   and this script does nothing at all. A visitor can also opt out for
   themselves with ?xmas=off in the URL. To remove the makeover entirely,
   revert the commit that added this file, xmas.css, and the two include
   lines in each page's <head>.

   Purely presentational: no content, data, or API changes. Degrades
   gracefully — if anything here fails, the site simply looks normal.
   ========================================================================== */
(function () {
  'use strict';

  var XMAS_ENABLED = true;                    // <-- the single on/off flag
  var XMAS_UNTIL = '2027-01-02T00:00:00';     // auto-off after the holidays

  function seasonOff() {
    if (!XMAS_ENABLED) return true;
    try {
      if (new Date() > new Date(XMAS_UNTIL)) return true;
      if (/[?&]xmas=off\b/.test(window.location.search)) return true;
      if (window.localStorage && window.localStorage.getItem('skynet.xmas') === 'off') return true;
    } catch (e) { /* private mode etc. — stay on */ }
    return false;
  }

  if (seasonOff()) return;

  var reducedMotion = false;
  try {
    reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch (e) { /* older browser — animate */ }

  /* --- Garland: an SVG string of lights with a sagging wire ---------------- */
  var BULB_COLORS = ['#ff5a5a', '#ffd166', '#4ade80', '#7dd3fc', '#ff8fab'];

  function buildGarland(header) {
    var garland = document.createElement('div');
    garland.className = 'xmas-garland';
    garland.setAttribute('aria-hidden', 'true');
    if (header) {
      header.insertBefore(garland, header.firstChild);
    } else {
      garland.className += ' xmas-garland--overlay';
      document.body.insertBefore(garland, document.body.firstChild);
    }
    drawGarland(garland);
    var lastWidth = garland.clientWidth;
    var resizeTimer = null;
    window.addEventListener('resize', function () {
      if (resizeTimer) return;
      resizeTimer = window.setTimeout(function () {
        resizeTimer = null;
        if (Math.abs(garland.clientWidth - lastWidth) > 40) {
          lastWidth = garland.clientWidth;
          drawGarland(garland);
        }
      }, 250);
    });
  }

  function drawGarland(garland) {
    var width = garland.clientWidth || window.innerWidth || 1200;
    var spacing = 54;
    var count = Math.max(4, Math.floor(width / spacing));
    var step = width / count;
    var parts = ['<svg viewBox="0 0 ' + width + ' 34" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">'];
    var d = 'M 0 2';
    var points = [];
    for (var i = 0; i < count; i++) {
      var x0 = i * step;
      var x1 = (i + 1) * step;
      var midX = (x0 + x1) / 2;
      d += ' Q ' + midX + ' 16 ' + x1 + ' 2';   // one sagging span of wire
      points.push({ x: midX, y: 11 });          // bulb hangs at the lowest point
    }
    parts.push('<path d="' + d + '" fill="none" stroke="rgba(24,68,38,0.85)" stroke-width="1.6"/>');
    for (var j = 0; j < points.length; j++) {
      var p = points[j];
      var color = BULB_COLORS[j % BULB_COLORS.length];
      var delay = (j % 7) * 0.37;
      parts.push('<line x1="' + p.x + '" y1="' + p.y + '" x2="' + p.x + '" y2="' + (p.y + 5) +
        '" stroke="rgba(24,68,38,0.85)" stroke-width="1.4"/>');
      parts.push('<circle class="xmas-bulb" cx="' + p.x + '" cy="' + (p.y + 9) + '" r="4.4" fill="' + color +
        '" style="filter: drop-shadow(0 0 4px ' + color + '); animation-delay: ' + delay + 's"/>');
    }
    parts.push('</svg>');
    garland.innerHTML = parts.join('');
  }

  /* --- Ribbon badge by the logo -------------------------------------------- */
  function buildRibbon() {
    var host = document.querySelector('.brand, .game-brand, .sky-auth-brand');
    if (!host || host.querySelector('.xmas-ribbon')) return;
    var ribbon = document.createElement('span');
    ribbon.className = 'xmas-ribbon';
    ribbon.textContent = 'Merry Christmas';
    host.appendChild(ribbon);
  }

  /* --- Snowfall -------------------------------------------------------------- */
  function startSnow() {
    if (reducedMotion) return;               // respect prefers-reduced-motion
    var canvas = document.createElement('canvas');
    canvas.id = 'xmas-snow';
    canvas.setAttribute('aria-hidden', 'true');
    document.body.appendChild(canvas);
    var ctx = canvas.getContext('2d');
    if (!ctx) return;

    /* game-ui.css sets `body { perspective: 1200px }` on desktop, which makes
       position:fixed anchor to the document instead of the viewport (the same
       trap PR #197 fixed for the starfield). Detect it and counter-translate
       the canvas by the scroll offset every frame; on pages without the trap
       (and on mobile, where the perspective is stripped) this is a no-op. */
    var trapped = false;
    try {
      trapped = window.getComputedStyle(document.body).perspective !== 'none';
    } catch (e) { /* leave false */ }

    var W = 0, H = 0, flakes = [];
    function sizeCanvas() {
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = window.innerWidth;
      H = window.innerHeight;
      canvas.width = Math.floor(W * dpr);
      canvas.height = Math.floor(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      var target = Math.min(150, Math.floor((W * H) / 13000));
      while (flakes.length < target) {
        flakes.push({
          x: Math.random() * W,
          y: Math.random() * H,
          r: 0.8 + Math.random() * 2.4,
          speed: 0.35 + Math.random() * 0.85,
          phase: Math.random() * Math.PI * 2,
          sway: 0.3 + Math.random() * 0.7
        });
      }
      flakes.length = target;
    }
    sizeCanvas();
    window.addEventListener('resize', sizeCanvas);

    var raf = null;
    var last = 0;
    function tick(now) {
      raf = window.requestAnimationFrame(tick);
      if (now - last < 33) return;            // ~30fps is plenty for snow
      last = now;
      if (trapped) {
        canvas.style.transform = 'translateY(' + (window.pageYOffset || 0) + 'px)';
      }
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
      ctx.beginPath();
      for (var i = 0; i < flakes.length; i++) {
        var f = flakes[i];
        f.y += f.speed;
        f.x += Math.sin(now / 1600 + f.phase) * f.sway * 0.4;
        if (f.y > H + 4) { f.y = -4; f.x = Math.random() * W; }
        if (f.x > W + 4) f.x = -4;
        if (f.x < -4) f.x = W + 4;
        ctx.moveTo(f.x + f.r, f.y);
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      }
      ctx.fill();
    }
    function play() { if (raf === null) raf = window.requestAnimationFrame(tick); }
    function pause() {
      if (raf !== null) { window.cancelAnimationFrame(raf); raf = null; }
    }
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) pause(); else play();
    });
    play();
  }

  /* --- Go --------------------------------------------------------------------- */
  function start() {
    if (!document.body) return;
    document.body.classList.add('xmas');
    var header = document.querySelector('header.topbar, .game-hud-bar, header');
    buildGarland(header);
    buildRibbon();
    startSnow();
    /* Some pages render their masthead a beat late (JS-driven nav). If the
       garland landed in the fallback spot, move it into the header once one
       shows up; also catch a late-appearing logo for the ribbon. */
    var tries = 0;
    var retry = window.setInterval(function () {
      tries++;
      var garland = document.querySelector('.xmas-garland--overlay');
      var lateHeader = document.querySelector('header.topbar, .game-hud-bar, header');
      if (garland && lateHeader) {
        lateHeader.insertBefore(garland, lateHeader.firstChild);
        garland.classList.remove('xmas-garland--overlay');
        drawGarland(garland);
      }
      buildRibbon();
      if (tries >= 6 || (!garland && document.querySelector('.xmas-ribbon'))) {
        window.clearInterval(retry);
      }
    }, 500);
  }

  try {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start);
    } else {
      start();
    }
  } catch (e) { /* the makeover must never break the site */ }
})();
