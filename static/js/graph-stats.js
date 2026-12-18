'use strict';
/* Graph stats + day-wise scrolling.
   Default graph range 3h on load. Stats (Max/Mean/Low) for the viewed
   window, recomputed on every new reading / range / day change.
   Prev/next shift the viewed window by whole days; Live returns to now.
   Estimate/display only: no treatment or dose advice. */
(function () {
  var DAY = 86400000;

  /* Pure helpers, unit-tested in tests/graph-stats.test.js.
     entries: [{mills, mgdl, type}] -> stats for [start,end], SGV only,
     implausible values (<=39 error codes, >400) excluded. */
  function windowStats(entries, start, end) {
    var vals = [];
    (entries || []).forEach(function (e) {
      if (!e || (e.type && e.type !== 'sgv')) return;
      var t = e.mills || (e.date ? new Date(e.date).getTime() : NaN);
      var v = parseFloat(e.mgdl);
      if (isFinite(t) && isFinite(v) && t >= start && t <= end && v > 39 && v <= 400) vals.push(v);
    });
    if (!vals.length) return null;
    var sum = vals.reduce(function (a, b) { return a + b; }, 0);
    return {
      max: Math.round(Math.max.apply(null, vals)),
      mean: Math.round(sum / vals.length),
      low: Math.round(Math.min.apply(null, vals)),
      n: vals.length
    };
  }
  function viewWindow(now, focusMs, dayOffset) {
    var end = now + dayOffset * DAY;
    return { start: end - focusMs, end: end };
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { windowStats: windowStats, viewWindow: viewWindow };
    return;
  }

  var dayOffset = 0;          // 0 = live/today, -1 = yesterday, ...
  var defaultApplied = false;
  var fetched = {};           // cacheKey -> entries[] from API (older days)
  var fetching = {};
  var bar = null, labelEl = null, statsEl = null, prevBtn = null, nextBtn = null, liveBtn = null;

  function client() { return window.Nightscout && window.Nightscout.client; }

  function ensureBar() {
    if (bar && document.body.contains(bar)) return bar;
    var host = document.querySelector('.focus-range');
    if (!host || !host.parentNode) return null;
    bar = document.createElement('div');
    bar.id = 'graphStatsBar';
    bar.className = 'graph-stats-bar';
    bar.innerHTML =
      '<button type="button" class="gs-btn" data-gs="prev" aria-label="Previous day">&#8249;</button>' +
      '<span class="gs-label"></span>' +
      '<button type="button" class="gs-btn" data-gs="next" aria-label="Next day">&#8250;</button>' +
      '<button type="button" class="gs-btn gs-live" data-gs="live">Live</button>' +
      '<span class="gs-stats" role="status"></span>';
    host.parentNode.insertBefore(bar, host.nextSibling);
    labelEl = bar.querySelector('.gs-label');
    statsEl = bar.querySelector('.gs-stats');
    prevBtn = bar.querySelector('[data-gs="prev"]');
    nextBtn = bar.querySelector('[data-gs="next"]');
    liveBtn = bar.querySelector('[data-gs="live"]');
    prevBtn.addEventListener('click', function () { setDay(dayOffset - 1); });
    nextBtn.addEventListener('click', function () { if (dayOffset < 0) setDay(dayOffset + 1); });
    liveBtn.addEventListener('click', function () { setDay(0); });
    return bar;
  }

  function focusMs() {
    var c = client();
    if (c && isFinite(c.focusRangeMS) && c.focusRangeMS > 0) return c.focusRangeMS;
    var sel = document.querySelector('.focus-range li.selected[data-hours]');
    return (sel ? parseFloat(sel.getAttribute('data-hours')) : 3) * 3600000;
  }

  /* Default graph range: 3 hours on every load (user can change after). */
  function applyDefaultRange() {
    if (defaultApplied) return;
    var li = document.querySelector('.focus-range li[data-hours="3"]');
    var c = client();
    if (!li || !c || !c.chart) return;   // wait until client/chart ready
    defaultApplied = true;
    if (!li.classList.contains('selected')) li.click();
  }

  function moveBrush(win) {
    var c = client();
    var chart = c && c.chart;
    if (!chart || !chart.theBrush || !chart.brush || !chart.xScale2) return;
    var domain = chart.xScale2.domain();
    var lo = domain[0].getTime(), hi = domain[1].getTime();
    if (win.end < lo || win.start > hi) return;  // outside loaded data; stats still shown
    var start = Math.max(win.start, lo), end = Math.min(win.end, hi);
    try { chart.theBrush.call(chart.brush.move, [chart.xScale2(new Date(start)), chart.xScale2(new Date(end))]); }
    catch (e) { /* brush not ready yet */ }
  }

  function fetchWindow(win, key) {
    if (fetched[key] || fetching[key]) return;
    fetching[key] = true;
    var c = client();
    var url = '/api/v1/entries/sgv.json?count=3000' +
      '&find[date][$gte]=' + win.start + '&find[date][$lte]=' + win.end;
    var headers = {};
    try { headers = (c && c.headers && c.headers()) || {}; } catch (e) { headers = {}; }
    fetch(url, { headers: headers, credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (rows) {
        fetched[key] = (rows || []).map(function (r) {
          return { mills: r.date, mgdl: r.sgv, type: 'sgv' };
        });
        fetching[key] = false;
        update(false);
      })
      .catch(function () { fetching[key] = false; });
  }

  function fmtDay(t) {
    var d = new Date(t);
    var today = new Date(); today.setHours(0, 0, 0, 0);
    var that = new Date(d); that.setHours(0, 0, 0, 0);
    var diff = Math.round((that - today) / DAY);
    if (diff === 0) return 'Today';
    if (diff === -1) return 'Yesterday';
    return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  }

  function setDay(offset) {
    dayOffset = Math.min(0, offset);
    update(true);
  }

  function update(move) {
    if (!ensureBar()) return;
    applyDefaultRange();
    var now = Date.now();
    var win = viewWindow(now, focusMs(), dayOffset);
    var c = client();
    var entries = (c && c.entries) || [];
    var stats = windowStats(entries, win.start, win.end);
    /* Older than loaded history (48h): pull that window from the API. */
    if (!stats || dayOffset <= -2) {
      var key = Math.round(win.start / 3600000) + ':' + Math.round(focusMs() / 3600000);
      if (fetched[key]) stats = windowStats(fetched[key], win.start, win.end) || stats;
      else fetchWindow(win, key);
    }
    labelEl.textContent = fmtDay(win.end);
    nextBtn.disabled = dayOffset >= 0;
    liveBtn.classList.toggle('gs-live-on', dayOffset === 0);
    statsEl.textContent = stats
      ? 'Max ' + stats.max + ' · Mean ' + stats.mean + ' · Low ' + stats.low
      : 'Max – · Mean – · Low –';
    bar.title = (stats ? stats.n + ' readings, ' : 'No readings, ') +
      new Date(win.start).toLocaleString('en-GB') + ' to ' +
      new Date(win.end).toLocaleString('en-GB') + ' (mg/dL). Swipe graph or use arrows to change day.';
    if (move) moveBrush(win);
  }

  /* Swipe left/right on the graph to scroll by day. */
  var touchX = null, touchY = null;
  document.addEventListener('touchstart', function (e) {
    var t = e.changedTouches && e.changedTouches[0];
    if (!t || !e.target.closest || !e.target.closest('#chartContainer')) { touchX = null; return; }
    touchX = t.clientX; touchY = t.clientY;
  }, { passive: true });
  document.addEventListener('touchend', function (e) {
    var t = e.changedTouches && e.changedTouches[0];
    if (!t || touchX === null) return;
    var dx = t.clientX - touchX, dy = t.clientY - touchY;
    touchX = null;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      setDay(dayOffset + (dx < 0 ? 1 : -1));  // swipe left = newer, right = older
    }
  }, { passive: true });

  /* Real-time: every 5s, on each new displayed BG, on range change, refocus. */
  setInterval(function () { update(false); }, 5000);
  var bgEl = document.querySelector('.currentBG');
  if (bgEl && window.MutationObserver) {
    new MutationObserver(function () { update(false); })
      .observe(bgEl, { childList: true, characterData: true, subtree: true });
  }
  document.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('.focus-range li[data-hours]')) {
      setTimeout(function () { update(true); }, 50);
    }
  });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) update(false); });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { update(true); });
  } else { update(true); }
})();
