'use strict';
/* Nightscout New UI (from scratch, v14).
   Standalone dashboard: no upstream DOM/plugins. Auth reuses the classic
   UI's stored credential: localStorage 'apisecrethash' sent as api-secret
   header, or ?token= exchanged via /api/v1/status.json for a JWT Bearer.
   Data: entries + treatments + profile + /api/v2/properties, polled.
   Estimate/display only: no dose advice. VitaTok stays treatment source. */
(function () {
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function expectedRange(sgv, iob, cob, icr, isf, delta5) {
    if (![sgv, iob, cob, icr, isf].every(isFinite) || icr <= 0 || isf <= 0) return null;
    var carb = Math.max(0, cob) * isf / icr, ins = Math.max(0, iob) * isf;
    var momentum = isFinite(delta5) ? clamp(delta5 * 2, -25, 25) : 0;
    var center = sgv + carb * 0.80 - ins * 0.70 + momentum;
    var half = clamp(15 + 0.12 * Math.max(carb, ins), 15, 48);
    return { low: Math.round(clamp(center - half, 40, 400)), high: Math.round(clamp(center + half, 40, 400)),
      center: Math.round(clamp(center, 40, 400)), eventual: Math.round(clamp(sgv + carb - ins, 40, 400)) };
  }
  function windowStats(entries, start, end) {
    var vals = (entries || []).filter(function (e) { return e && e.t >= start && e.t <= end && e.v > 39 && e.v <= 400; })
      .map(function (e) { return e.v; });
    if (!vals.length) return null;
    return { max: Math.round(Math.max.apply(null, vals)),
      mean: Math.round(vals.reduce(function (a, b) { return a + b; }, 0) / vals.length),
      low: Math.round(Math.min.apply(null, vals)), n: vals.length };
  }
  function trendArrow(delta5) {
    if (!isFinite(delta5)) return '→';
    if (delta5 >= 15) return '⇈'; if (delta5 >= 10) return '↑'; if (delta5 >= 5) return '↗';
    if (delta5 <= -15) return '⇊'; if (delta5 <= -10) return '↓'; if (delta5 <= -5) return '↘';
    return '→';
  }

  /* Graph helpers (pure, unit-tested). Borrowed patterns: Dexcom/Libre
     segmented range + target band, Loop future prediction space, Tidepool
     bottom event lane, xDrip scrub readout, Sugarmate glance stats. */
  function graphDomain(start, end, rangeH, live) {
    var future = live ? Math.min(105 * 60000, rangeH * 3600000 * 0.22) : 0;
    return { start: start, end: end, plotEnd: end + future, futureMs: future };
  }
  function timeTickStep(rangeH) {
    if (rangeH <= 1) return 15 * 60000;
    if (rangeH <= 2) return 30 * 60000;
    if (rangeH <= 3) return 60 * 60000;
    if (rangeH <= 6) return 2 * 3600000;
    if (rangeH <= 12) return 3 * 3600000;
    return 6 * 3600000;
  }
  function timeTicks(start, plotEnd, rangeH) {
    var step = timeTickStep(rangeH), ticks = [];
    var first = Math.ceil(start / step) * step;
    for (var t = first; t <= plotEnd; t += step) ticks.push(t);
    return ticks;
  }
  function yTicks(yMax) {
    var base = [70, 140, 180, 250, 320, 400];
    return base.filter(function (v) { return v <= yMax; });
  }
  function nearestEntry(entries, t) {
    var best = null, bd = Infinity;
    (entries || []).forEach(function (e) {
      var d = Math.abs(e.t - t); if (d < bd) { bd = d; best = e; }
    });
    return best;
  }
  function scrubInfo(entries, treatments, t) {
    var e = nearestEntry(entries, t); if (!e) return null;
    var prev = null;
    (entries || []).forEach(function (x) { if (x.t <= e.t - 4 * 60000 && (!prev || x.t > prev.t)) prev = x; });
    var near = (treatments || []).filter(function (tr) {
      var tt = new Date(tr.created_at).getTime();
      return isFinite(tt) && Math.abs(tt - e.t) <= 20 * 60000 && (tr.insulin || tr.carbs);
    }).map(function (tr) {
      var bits = [];
      if (tr.insulin) bits.push((+tr.insulin) + 'U');
      if (tr.carbs) bits.push(Math.round(tr.carbs) + 'g');
      return bits.join(' · ');
    });
    return { t: e.t, v: Math.round(e.v), delta: prev ? Math.round(e.v - prev.v) : null, treatments: near };
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { expectedRange: expectedRange, windowStats: windowStats, trendArrow: trendArrow, graphDomain: graphDomain, timeTicks: timeTicks, timeTickStep: timeTickStep, yTicks: yTicks, nearestEntry: nearestEntry, scrubInfo: scrubInfo };
    return;
  }

  var $ = function (id) { return document.getElementById(id); };
  var state = { entries: [], treatments: [], props: {}, profile: null, rangeH: 3, dayOffset: 0, jwt: null, latest: null };
  var RANGES = [1, 2, 3, 6, 12, 24];

  /* ---------- theme ---------- */
  var theme = localStorage.getItem('nsNewTheme') ||
    (window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  function applyTheme() { document.documentElement.dataset.theme = theme; }
  applyTheme();
  $('themeBtn').onclick = function () {
    theme = theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('nsNewTheme', theme); applyTheme(); draw();
  };

  /* ---------- auth (same storage as classic UI) ---------- */
  function headers() {
    if (state.jwt) return { Authorization: 'Bearer ' + state.jwt };
    var hash = localStorage.getItem('apisecrethash');
    return hash ? { 'api-secret': hash } : {};
  }
  function api(path) {
    return fetch(path, { headers: headers(), credentials: 'same-origin' }).then(function (r) {
      if (r.status === 401 || r.status === 403) { showAuth(); throw new Error('auth'); }
      if (!r.ok) throw new Error('http ' + r.status);
      return r.json();
    });
  }
  function showAuth() { $('authPanel').hidden = false; }
  function sha1Hex(text) {
    return crypto.subtle.digest('SHA-1', new TextEncoder().encode(text)).then(function (buf) {
      return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    });
  }
  $('authBtn').onclick = function () {
    var v = $('authInput').value.trim(); if (!v) return;
    /* Tokens look like name-xxxx; secrets get SHA-1 hashed like classic UI. */
    if (/^[a-z0-9]+-[a-z0-9]+$/i.test(v) && v.length < 40) {
      location.search = '?token=' + encodeURIComponent(v); return;
    }
    sha1Hex(v).then(function (hash) {
      localStorage.setItem('apisecrethash', hash);
      $('authPanel').hidden = true; boot();
    });
  };
  $('signOutBtn').onclick = function () {
    localStorage.removeItem('apisecrethash'); location.href = '/';
  };

  /* ---------- profile helpers ---------- */
  function profileValue(list, fallback) {
    if (!Array.isArray(list) || !list.length) return fallback;
    var now = new Date(), mins = now.getHours() * 60 + now.getMinutes(), best = list[0];
    list.forEach(function (item) {
      var t = item.timeAsSeconds != null ? item.timeAsSeconds / 60 :
        (item.time ? (+item.time.split(':')[0]) * 60 + (+item.time.split(':')[1] || 0) : 0);
      if (t <= mins) best = item;
    });
    return parseFloat(best.value != null ? best.value : best);
  }
  function currentProfile() {
    var p = state.profile && state.profile[0];
    var store = p && p.store && p.store[p.defaultProfile || 'Default'];
    if (!store && p && p.store) store = p.store[Object.keys(p.store)[0]];
    if (!store) return { icr: 10, isf: 70, targetLow: 80, targetHigh: 140, basal: 0 };
    return {
      icr: profileValue(store.carbratio, 10), isf: profileValue(store.sens, 70),
      targetLow: profileValue(store.target_low, 80), targetHigh: profileValue(store.target_high, 140),
      basal: profileValue(store.basal, 0)
    };
  }

  /* ---------- data ---------- */
  function windowMs() {
    var end = Date.now() + state.dayOffset * 86400000;
    return { start: end - state.rangeH * 3600000, end: end };
  }
  function load() {
    var win = windowMs();
    var entriesUrl = '/api/v1/entries/sgv.json?count=3000&find[date][$gte]=' + (win.start - 3600000) +
      '&find[date][$lte]=' + Math.max(win.end, Date.now());
    return Promise.all([
      api(entriesUrl).catch(function () { return []; }),
      api('/api/v2/properties').catch(function () { return {}; }),
      api('/api/v1/treatments.json?count=500&find[created_at][$gte]=' + new Date(win.start).toISOString()).catch(function () { return []; }),
      state.profile ? Promise.resolve(state.profile) : api('/api/v1/profile.json').catch(function () { return null; })
    ]).then(function (res) {
      state.entries = (res[0] || []).map(function (r) { return { t: r.date, v: r.sgv, dir: r.direction }; })
        .filter(function (e) { return isFinite(e.t) && isFinite(e.v); }).sort(function (a, b) { return a.t - b.t; });
      state.props = res[1] || {}; state.treatments = res[2] || []; state.profile = res[3];
      state.latest = state.entries.length ? state.entries[state.entries.length - 1] : null;
      render();
    }).catch(function () { /* auth panel already shown */ });
  }

  function num(v, d) { var n = parseFloat(v); return isFinite(n) ? n : d; }
  function ageText(prop) {
    if (!prop) return 'n/a';
    var mins = prop.age != null ? prop.age : (prop.mills ? (Date.now() - prop.mills) / 60000 : NaN);
    if (!isFinite(mins)) return prop.display || 'n/a';
    if (mins < 60) return Math.round(mins) + 'm';
    if (mins < 1440) return (mins / 60).toFixed(1) + 'h';
    return (mins / 1440).toFixed(1) + 'd';
  }

  function render() {
    var p = state.props, prof = currentProfile(), latest = state.latest;
    var delta5 = p.delta ? num(p.delta.scaled != null ? p.delta.scaled : p.delta.mgdl, NaN) : NaN;
    if (!isFinite(delta5) && state.entries.length > 5 && latest) {
      var prev = state.entries[state.entries.length - 6];
      if (prev) delta5 = latest.v - prev.v;
    }
    $('bgValue').textContent = latest ? Math.round(latest.v) : '--';
    $('bgArrow').textContent = trendArrow(delta5);
    $('bgDelta').textContent = 'Δ ' + (isFinite(delta5) ? (delta5 > 0 ? '+' : '') + Math.round(delta5) : '--') + ' mg/dL';
    tickClock();

    var iob = p.iob ? num(p.iob.iob, 0) : 0, cob = p.cob ? num(p.cob.cob, 0) : 0;
    var fresh = latest && (Date.now() - latest.t) < 15 * 60000;
    var pred = fresh ? expectedRange(latest.v, iob, cob, prof.icr, prof.isf, delta5) : null;
    $('prediction').textContent = pred ? pred.low + '–' + pred.high + ' mg/dL' : '-- mg/dL';
    state.prediction = pred;

    var basal = p.basal ? num(p.basal.current != null ? p.basal.current : p.basal.basal, prof.basal) : prof.basal;
    var db = p.dbsize ? (p.dbsize.display || (p.dbsize.percent != null ? Math.round(p.dbsize.percent) + '%' : 'n/a')) : 'n/a';
    var pump = p.pump ? (p.pump.display || p.pump.status || '—') : 'n/a';
    var loop = p.loop ? (p.loop.display || (p.loop.lastOkMoment ? 'OK' : '⚠')) : 'n/a';
    var upbat = p.upbat ? (p.upbat.display || (p.upbat.level != null ? p.upbat.level + '%' : 'n/a')) : 'n/a';
    var metrics = [
      ['Min ago', latest ? Math.max(0, Math.round((Date.now() - latest.t) / 60000)) : '--'],
      ['IOB', iob.toFixed(2) + 'U'], ['COB', Math.round(cob) + 'g'], ['Basal', num(basal, 0).toFixed(2) + 'U/h'],
      ['CAGE', ageText(p.cage)], ['SAGE', ageText(p.sage)], ['BAGE', ageText(p.bage)], ['DB', db],
      ['Pump', pump], ['Loop', loop], ['Uploader', upbat],
      ['Target', Math.round(prof.targetLow) + '–' + Math.round(prof.targetHigh)]
    ];
    $('metrics').innerHTML = metrics.map(function (m) {
      return '<div class="metric"><div class="v">' + m[1] + '</div><div class="l">' + m[0] + '</div></div>';
    }).join('');

    var win = windowMs(), stats = windowStats(state.entries, win.start, win.end);
    /* Dexcom/Libre-style: colour by range, TIR ring, GMI, predictive alert */
    var hv = document.querySelector('.hero-value');
    hv.className = 'hero-value' + (latest && latest.v < 70 ? ' low' : latest && latest.v > 180 ? ' high' : '');
    var inWin = state.entries.filter(function(e){return e.t>=win.start&&e.t<=win.end&&e.v>39;});
    var tir = inWin.length ? Math.round(100*inWin.filter(function(e){return e.v>=70&&e.v<=180;}).length/inWin.length) : null;
    $('tirValue').textContent = tir==null?'--%':tir+'%';
    $('tirRing').style.strokeDashoffset = String(226*(1-(tir||0)/100));
    $('avgValue').textContent = stats?stats.mean+' mg/dL':'--';
    $('gmiValue').textContent = stats?(3.31+0.02392*stats.mean).toFixed(1)+'%':'--';
    var banner=$('alertBanner'), ageMin=latest?(Date.now()-latest.t)/60000:999;
    if (latest && latest.v<=70){banner.hidden=false;banner.className='alert-banner urgent';banner.textContent='Low glucose — check VitaTok and follow your treatment plan.';}
    else if (pred && pred.low<70){banner.hidden=false;banner.className='alert-banner';banner.textContent='Predicted low soon (expected '+pred.low+'–'+pred.high+') — keep fast carbs nearby.';}
    else if (ageMin>15){banner.hidden=false;banner.className='alert-banner';banner.textContent='Signal stale — last reading '+Math.round(ageMin)+' min ago.';}
    else banner.hidden=true;
    $('statMax').textContent = stats ? stats.max : '--';
    $('statMean').textContent = stats ? stats.mean : '--';
    $('statLow').textContent = stats ? stats.low : '--';
    $('statN').textContent = stats ? stats.n : '--';
    var dayDate = new Date(win.end);
    $('dayLabel').textContent = state.dayOffset === 0 ? 'Today' :
      state.dayOffset === -1 ? 'Yesterday' :
      dayDate.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
    $('daySub').textContent = dayDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) +
      ' · last ' + state.rangeH + 'h';
    $('nextDay').disabled = state.dayOffset >= 0;
    $('liveBtn').className = 'live-btn' + (state.dayOffset === 0 ? ' on' : '');
    $('liveBtn').setAttribute('aria-pressed', state.dayOffset === 0 ? 'true' : 'false');
    draw();
  }

  function tickClock() {
    var now = new Date();
    $('clock').textContent = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    if (state.latest) {
      var mins = Math.max(0, Math.round((Date.now() - state.latest.t) / 60000));
      $('bgAge').textContent = mins <= 1 ? '1 min ago' : mins + ' min ago';
    }
  }
  setInterval(tickClock, 5000);

  /* ---------- graph (canvas, from scratch) ---------- */
  function fmtTime(t) {
    return new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
      .replace(' ', '').toLowerCase();
  }
  function draw() {
    var canvas = $('graph'); if (!canvas) return;
    var dpr = window.devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    canvas.width = w * dpr; canvas.height = h * dpr;
    var ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
    var win = windowMs(), prof = currentProfile();
    var dom = graphDomain(win.start, win.end, state.rangeH, state.dayOffset === 0);
    state.domain = dom;
    var padL = 36, padR = 12, padT = 14, padB = 34;
    var plotB = h - padB;
    var yMin = 40, yMax = 300;
    var pts = state.entries.filter(function (e) { return e.t >= win.start && e.t <= win.end && e.v > 39; });
    if (pts.length) yMax = Math.max(220, Math.min(400, Math.max.apply(null, pts.map(function (e) { return e.v; })) + 30));
    var X = function (t) { return padL + (t - dom.start) / (dom.plotEnd - dom.start) * (w - padL - padR); };
    var Y = function (v) { return padT + (yMax - clamp(v, yMin, yMax)) / (yMax - yMin) * (plotB - padT); };
    state.geom = { X: X, Y: Y, padL: padL, padR: padR, padT: padT, plotB: plotB, w: w, h: h, yMin: yMin, yMax: yMax };
    var muted = getComputedStyle(document.body).getPropertyValue('--muted') || '#93a4b8';
    var line = getComputedStyle(document.body).getPropertyValue('--line') || 'rgba(147,164,184,.18)';
    ctx.font = '11px -apple-system,sans-serif';
    /* target band 80-140 (profile) with edge labels */
    ctx.fillStyle = 'rgba(45,212,191,.13)';
    ctx.fillRect(padL, Y(prof.targetHigh), w - padL - padR, Y(prof.targetLow) - Y(prof.targetHigh));
    ctx.strokeStyle = 'rgba(45,212,191,.45)'; ctx.setLineDash([3, 4]);
    [prof.targetLow, prof.targetHigh].forEach(function (v) {
      ctx.beginPath(); ctx.moveTo(padL, Y(v)); ctx.lineTo(w - padR, Y(v)); ctx.stroke();
    });
    ctx.setLineDash([]);
    ctx.fillStyle='rgba(45,212,191,.8)';ctx.font='bold 10px -apple-system,sans-serif';ctx.textAlign='left';
    ctx.fillText(Math.round(prof.targetLow)+'–'+Math.round(prof.targetHigh),padL+6,Y(prof.targetHigh)+13);
    ctx.font='11px -apple-system,sans-serif';
    /* glucose axis */
    ctx.textAlign = 'right';
    yTicks(yMax).forEach(function (v) {
      ctx.strokeStyle = line; ctx.beginPath();
      ctx.moveTo(padL, Y(v)); ctx.lineTo(w - padR, Y(v)); ctx.stroke();
      ctx.fillStyle = muted; ctx.fillText(String(v), padL - 6, Y(v) + 4);
    });
    /* time axis: adaptive ticks, vertical grid, Now marker */
    ctx.textAlign = 'center';
    timeTicks(dom.start, dom.plotEnd, state.rangeH).forEach(function (t) {
      var x = X(t);
      ctx.strokeStyle = line; ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, plotB); ctx.stroke();
      if (x > padL + 18 && x < w - padR - 18) { ctx.fillStyle = muted; ctx.fillText(fmtTime(t), x, h - 18); }
    });
    if (state.dayOffset === 0) {
      ctx.strokeStyle = 'rgba(56,189,248,.55)'; ctx.beginPath();
      ctx.moveTo(X(win.end), padT); ctx.lineTo(X(win.end), plotB); ctx.stroke();
      ctx.fillStyle = '#38bdf8'; ctx.font = 'bold 10px -apple-system,sans-serif';
      ctx.fillText('Now', clamp(X(win.end), padL + 14, w - padR - 14), h - 5);
      ctx.font = '11px -apple-system,sans-serif';
    }
    /* event lane (Tidepool-style): markers along bottom, labels staggered */
    var laneY = plotB + 8, used = [];
    (state.treatments || []).forEach(function (tr) {
      var t = new Date(tr.created_at).getTime();
      if (t < win.start || t > win.end || (!tr.insulin && !tr.carbs)) return;
      var x = X(t), label = tr.insulin ? (+tr.insulin) + 'U' : Math.round(tr.carbs) + 'g';
      var lx = clamp(x, padL + 12, w - padR - 12);
      used.forEach(function (u) { if (Math.abs(u - lx) < 34) lx = clamp(u + 34, padL + 12, w - padR - 12); });
      used.push(lx);
      ctx.strokeStyle = tr.insulin ? 'rgba(56,189,248,.35)' : 'rgba(251,191,36,.35)';
      ctx.beginPath(); ctx.moveTo(x, padT + 4); ctx.lineTo(x, laneY); ctx.stroke();
      ctx.fillStyle = tr.insulin ? '#38bdf8' : '#fbbf24';
      ctx.beginPath(); ctx.arc(x, laneY, 4, 0, 7); ctx.fill();
      ctx.font = 'bold 10px -apple-system,sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(label, lx, laneY - 7);
      ctx.font = '11px -apple-system,sans-serif';
    });
    if (pts.length > 1) {
      /* area fill, broken at sensor gaps >15 min */
      var grad = ctx.createLinearGradient(0, padT, 0, plotB);
      grad.addColorStop(0, 'rgba(56,189,248,.30)'); grad.addColorStop(1, 'rgba(45,212,191,.02)');
      ctx.fillStyle = grad;
      var seg = [pts[0]];
      var flushFill = function flushFill() {
        if (seg.length < 2) return;
        ctx.beginPath();
        seg.forEach(function (e, i) { i ? ctx.lineTo(X(e.t), Y(e.v)) : ctx.moveTo(X(e.t), Y(e.v)); });
        ctx.lineTo(X(seg[seg.length - 1].t), plotB); ctx.lineTo(X(seg[0].t), plotB); ctx.closePath(); ctx.fill();
      };
      for (var i = 1; i < pts.length; i++) {
        if (pts[i].t - pts[i - 1].t > 15 * 60000) { flushFill(); seg = []; }
        seg.push(pts[i]);
      }
      flushFill();
      /* line coloured by range state per segment */
      ctx.lineWidth = 2.6; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      for (var j = 1; j < pts.length; j++) {
        if (pts[j].t - pts[j - 1].t > 15 * 60000) continue;
        var v = pts[j].v;
        ctx.strokeStyle = v < 70 ? '#fb7185' : v > 180 ? '#fbbf24' : '#2dd4bf';
        ctx.beginPath(); ctx.moveTo(X(pts[j - 1].t), Y(pts[j - 1].v)); ctx.lineTo(X(pts[j].t), Y(pts[j].v)); ctx.stroke();
      }
      var last = pts[pts.length - 1];
      /* prediction cone into reserved future space (Loop-style) */
      if (state.prediction && state.dayOffset === 0 && dom.futureMs > 0) {
        var t2 = last.t + 105 * 60000;
        ctx.fillStyle = 'rgba(56,189,248,.16)'; ctx.beginPath();
        ctx.moveTo(X(last.t), Y(last.v)); ctx.lineTo(X(t2), Y(state.prediction.high));
        ctx.lineTo(X(t2), Y(state.prediction.low)); ctx.closePath(); ctx.fill();
        ctx.setLineDash([4, 4]); ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 2; ctx.beginPath();
        ctx.moveTo(X(last.t), Y(last.v)); ctx.lineTo(X(t2), Y(state.prediction.center)); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#38bdf8'; ctx.textAlign = 'center'; ctx.font = 'bold 10px -apple-system,sans-serif';
        ctx.fillText(state.prediction.low + '–' + state.prediction.high,
          clamp(X(t2), padL + 26, w - padR - 26), Math.max(padT + 10, Y(state.prediction.high) - 6));
        ctx.font = '11px -apple-system,sans-serif';
      }
      ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(X(last.t), Y(last.v), 5, 0, 7); ctx.fill();
      ctx.strokeStyle = '#2dd4bf'; ctx.lineWidth = 2.5; ctx.stroke();
      /* scrub crosshair */
      if (state.scrub) {
        var sx = X(state.scrub.t), sy = Y(state.scrub.v);
        ctx.strokeStyle = 'rgba(245,248,252,.75)'; ctx.lineWidth = 1.4; ctx.beginPath();
        ctx.moveTo(sx, padT); ctx.lineTo(sx, plotB); ctx.stroke();
        ctx.fillStyle = '#38bdf8'; ctx.beginPath(); ctx.arc(sx, sy, 6, 0, 7); ctx.fill();
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
      }
    } else {
      ctx.fillStyle = muted; ctx.textAlign = 'center';
      ctx.fillText('No readings in this window', w / 2, h / 2);
    }
  }
  window.addEventListener('resize', draw);

  /* ---------- controls ---------- */
  var seg = $('rangeSeg');
  RANGES.forEach(function (r) {
    var b = document.createElement('button'); b.textContent = r + 'h'; b.setAttribute('role','tab'); b.setAttribute('aria-pressed', r===state.rangeH?'true':'false');
    if (r === state.rangeH) b.className = 'active';
    b.onclick = function () {
      state.rangeH = r;
      seg.querySelectorAll('button').forEach(function (x) { x.classList.remove('active'); x.setAttribute('aria-pressed','false'); }); b.setAttribute('aria-pressed','true'); state.scrub=null; $('scrubTip').hidden=true;
      b.className = 'active'; load();
    };
    seg.appendChild(b);
  });
  $('prevDay').onclick = function () { state.dayOffset--; load(); };
  $('nextDay').onclick = function () { if (state.dayOffset < 0) { state.dayOffset++; load(); } };
  $('liveBtn').onclick = function () { state.dayOffset = 0; load(); };
  /* Touch: slow drag = scrub readout; quick flick = change day.
     Mouse hover/drag scrubs on desktop. */
  var graphEl = $('graph'), touch = null;
  function scrubAt(clientX) {
    if (!state.geom || !state.domain) return;
    var rect = graphEl.getBoundingClientRect();
    var x = clientX - rect.left, g = state.geom, dom = state.domain;
    var t = dom.start + (x - g.padL) / (g.w - g.padL - g.padR) * (dom.plotEnd - dom.start);
    var win = windowMs();
    var inWin = state.entries.filter(function (e) { return e.t >= win.start && e.t <= win.end && e.v > 39; });
    var info = scrubInfo(inWin, state.treatments, clamp(t, win.start, win.end));
    if (!info) return;
    state.scrub = info; draw();
    var tip = $('scrubTip');
    tip.innerHTML = '<b>' + info.v + ' mg/dL</b> · ' + fmtTime(info.t) +
      (info.delta != null ? ' · Δ ' + (info.delta > 0 ? '+' : '') + info.delta : '') +
      (info.treatments.length ? '<br>' + info.treatments.join('<br>') : '');
    tip.hidden = false;
    var sx = state.geom.X(info.t);
    tip.style.left = clamp(sx, 74, g.w - 74) + 'px';
  }
  function endScrub() { state.scrub = null; $('scrubTip').hidden = true; draw(); }
  graphEl.addEventListener('pointerdown', function (e) {
    touch = { x: e.clientX, t: Date.now(), moved: false };
    graphEl.setPointerCapture && e.pointerId != null && graphEl.setPointerCapture(e.pointerId);
    scrubAt(e.clientX);
  });
  graphEl.addEventListener('pointermove', function (e) {
    if (touch) { if (Math.abs(e.clientX - touch.x) > 6) touch.moved = true; scrubAt(e.clientX); }
    else if (e.pointerType === 'mouse') scrubAt(e.clientX);
  });
  graphEl.addEventListener('pointerup', function (e) {
    var dx = touch ? e.clientX - touch.x : 0, dt = touch ? Date.now() - touch.t : 999;
    touch = null;
    if (Math.abs(dx) > 80 && dt < 280) {
      endScrub();
      if (dx > 0) { state.dayOffset--; load(); }
      else if (state.dayOffset < 0) { state.dayOffset++; load(); }
    }
  });
  graphEl.addEventListener('pointercancel', function () { touch = null; endScrub(); });
  graphEl.addEventListener('pointerleave', function (e) { if (e.pointerType === 'mouse' && !touch) endScrub(); });
  $('prevDay').addEventListener('click', endScrub);
  $('nextDay').addEventListener('click', endScrub);
  $('liveBtn').addEventListener('click', endScrub);

  function sheet(id, open) {
    $(id).hidden = !open; $('sheetBackdrop').hidden = !open;
  }
  $('menuBtn').onclick = function () { sheet('menuSheet', true); };
  $('aiBtn').onclick = function () {
    sheet('aiSheet', true);
    fetch('/api/ai/providers', { headers: headers() }).then(function (r) { return r.json(); })
      .then(function (j) {
        $('aiState').textContent = j && j.enabled ?
          'AI chat is enabled on this site.' : 'AI chat is not set up on this site yet (no API key).';
      }).catch(function () { $('aiState').textContent = 'AI chat is not set up on this site yet (no API key).'; });
  };
  $('sheetBackdrop').onclick = function () { sheet('menuSheet', false); sheet('aiSheet', false); };
  document.querySelectorAll('[data-close]').forEach(function (b) {
    b.onclick = function () { sheet('menuSheet', false); sheet('aiSheet', false); };
  });

  /* ---------- boot: token exchange, then poll ---------- */
  function boot() {
    var token = new URLSearchParams(location.search).get('token');
    var statusUrl = '/api/v1/status.json' + (token ? '?token=' + encodeURIComponent(token) : '');
    fetch(statusUrl, { headers: headers(), credentials: 'same-origin' })
      .then(function (r) { if (!r.ok) throw new Error('auth'); return r.json(); })
      .then(function (s) {
        if (s.authorized && s.authorized.token) state.jwt = s.authorized.token;
        load();
      }).catch(function () { showAuth(); });
  }
  boot();
  setInterval(load, 30000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) load(); });
})();
