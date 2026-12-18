'use strict';
/* Nightscout New UI pages (v15): Profile/Reports/Food/Admin/Clock/Settings/
   Careportal/Auth in the new design. Reports: AGP-style percentiles,
   TIR/TBR/TAR, average, GMI, CV, daily profiles, meal/insulin summary,
   PDF via print, email via admin-only /api/report/email with mailto fallback.
   Display/report only: no dose advice. */
(function () {
  function percentile(sorted, q) {
    if (!sorted.length) return null;
    var i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
  }
  function reportStats(entries) {
    var vals = (entries || []).map(function (e) { return e.v; }).filter(function (v) { return v > 39 && v <= 400; });
    if (!vals.length) return null;
    var mean = vals.reduce(function (a, b) { return a + b; }, 0) / vals.length;
    var sd = Math.sqrt(vals.reduce(function (a, b) { return a + (b - mean) * (b - mean); }, 0) / vals.length);
    function pct(fn) { return Math.round(1000 * vals.filter(fn).length / vals.length) / 10; }
    return {
      n: vals.length, mean: Math.round(mean), sd: Math.round(sd),
      cv: Math.round(1000 * sd / mean) / 10, gmi: Math.round((3.31 + 0.02392 * mean) * 10) / 10,
      tir: pct(function (v) { return v >= 70 && v <= 180; }),
      tbr: pct(function (v) { return v < 70; }), tbr54: pct(function (v) { return v < 54; }),
      tar: pct(function (v) { return v > 180; }), tar250: pct(function (v) { return v > 250; }),
      max: Math.max.apply(null, vals), low: Math.min.apply(null, vals)
    };
  }
  function agpBins(entries) {
    var bins = [];
    for (var h = 0; h < 24; h++) bins.push([]);
    (entries || []).forEach(function (e) {
      if (e.v > 39 && e.v <= 400) bins[new Date(e.t).getHours()].push(e.v);
    });
    return bins.map(function (vals) {
      if (!vals.length) return null;
      var s = vals.slice().sort(function (a, b) { return a - b; });
      return { p5: percentile(s, .05), p25: percentile(s, .25), p50: percentile(s, .5),
        p75: percentile(s, .75), p95: percentile(s, .95), n: s.length };
    });
  }
  function validEmail(v) { return /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(String(v || '').trim()); }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { reportStats: reportStats, agpBins: agpBins, percentile: percentile, validEmail: validEmail };
    return;
  }

  var $ = function (id) { return document.getElementById(id); };
  var page = location.pathname.replace(/\/$/, '').split('/').pop() || 'reports';
  var jwt = null;
  var theme = localStorage.getItem('nsNewTheme') || 'dark';
  document.documentElement.dataset.theme = theme;
  $('themeBtn').onclick = function () {
    theme = theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('nsNewTheme', theme); document.documentElement.dataset.theme = theme;
    if (page === 'reports') drawAgp();
  };
  $('menuBtn').onclick = function () { $('menuSheet').hidden = false; $('sheetBackdrop').hidden = false; };
  $('sheetBackdrop').onclick = function () { $('menuSheet').hidden = true; $('sheetBackdrop').hidden = true; };
  $('signOutBtn').onclick = function () { localStorage.removeItem('apisecrethash'); location.href = '/'; };

  function headers(json) {
    var h = {};
    if (jwt) h.Authorization = 'Bearer ' + jwt;
    else { var hash = localStorage.getItem('apisecrethash'); if (hash) h['api-secret'] = hash; }
    if (json) h['Content-Type'] = 'application/json';
    return h;
  }
  function api(path, opts) {
    opts = opts || {}; opts.headers = headers(Boolean(opts.body)); opts.credentials = 'same-origin';
    return fetch(path, opts).then(function (r) {
      if (r.status === 401 || r.status === 403) { $('authPanel').hidden = false; throw new Error('auth'); }
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || ('http ' + r.status)); e.body = j; e.status = r.status; throw e; }
        return j;
      });
    });
  }
  function sha1Hex(text) {
    return crypto.subtle.digest('SHA-1', new TextEncoder().encode(text)).then(function (buf) {
      return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    });
  }
  $('authBtn').onclick = function () {
    var v = $('authInput').value.trim(); if (!v) return;
    if (/^[a-z0-9]+-[a-z0-9]+$/i.test(v) && v.length < 40) { location.search = '?token=' + encodeURIComponent(v); return; }
    sha1Hex(v).then(function (hash) { localStorage.setItem('apisecrethash', hash); $('authPanel').hidden = true; boot(); });
  };
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function card(html) { return '<section class="card page-card">' + html + '</section>'; }
  function rows(list) {
    return list.map(function (r) {
      return '<div class="kv"><span class="muted">' + esc(r[0]) + '</span><b>' + esc(r[1]) + '</b></div>';
    }).join('');
  }
  function title(t) { $('pageTitle').textContent = t; document.title = t + ' · Nightscout'; }

  /* ---------- Careportal (native form -> treatments API) ---------- */
  function careportalPage() {
    title('Careportal');
    $('pageBody').innerHTML = card(
      '<label class="fld">Event type<select id="cpType">' +
      ['Meal Bolus', 'Correction Bolus', 'Carb Correction', 'Note', 'Sensor Start', 'Sensor Change', 'Site Change', 'Insulin Change']
        .map(function (t) { return '<option>' + t + '</option>'; }).join('') + '</select></label>' +
      '<div class="grid2"><label class="fld">Carbs (g)<input id="cpCarbs" type="number" min="0" step="1" inputmode="decimal" placeholder="0"></label>' +
      '<label class="fld">Insulin (U)<input id="cpInsulin" type="number" min="0" step="0.1" inputmode="decimal" placeholder="0"></label></div>' +
      '<label class="fld">Notes<input id="cpNotes" type="text" placeholder="Optional"></label>' +
      '<button class="primary big-btn" id="cpSave">Save treatment</button>' +
      '<p class="muted" id="cpMsg">Logs exactly what you enter — no dose suggestions.</p>' +
      '<p><a class="muted" href="/classic">Open classic Careportal</a></p>');
    $('cpSave').onclick = function () {
      var carbs = parseFloat($('cpCarbs').value), insulin = parseFloat($('cpInsulin').value);
      var body = { eventType: $('cpType').value, created_at: new Date().toISOString(), enteredBy: 'new-ui' };
      if (isFinite(carbs) && carbs > 0) body.carbs = carbs;
      if (isFinite(insulin) && insulin > 0) body.insulin = insulin;
      if ($('cpNotes').value.trim()) body.notes = $('cpNotes').value.trim();
      if (!body.carbs && !body.insulin && !body.notes && /Bolus|Carb/.test(body.eventType)) {
        $('cpMsg').textContent = 'Enter carbs, insulin or a note first.'; return;
      }
      $('cpMsg').textContent = 'Saving…';
      api('/api/v1/treatments.json', { method: 'POST', body: JSON.stringify([body]) })
        .then(function () { $('cpMsg').textContent = 'Saved ✓ Prediction/IOB/COB update on dashboard.'; })
        .catch(function (e) { $('cpMsg').textContent = 'Save failed: ' + e.message + ' (admin login needed).'; });
    };
  }

  /* ---------- Profile / Food / Admin / Clock / Settings ---------- */
  function profilePage() {
    title('Profile');
    api('/api/v1/profile.json').then(function (res) {
      var p = res && res[0], store = p && p.store && p.store[p.defaultProfile || 'Default'];
      if (!store) { $('pageBody').innerHTML = card('<p class="muted">No profile found.</p>'); return; }
      function sched(list, unit) {
        return (list || []).map(function (i) { return (i.time || '00:00') + ' → ' + i.value + unit; }).join(' · ') || '—';
      }
      $('pageBody').innerHTML = card(rows([
        ['Profile', p.defaultProfile || 'Default'], ['Timezone', store.timezone || '—'],
        ['Units', store.units || 'mg/dl'], ['DIA', (store.dia || '—') + ' h'],
        ['ICR (g/U)', sched(store.carbratio, '')], ['ISF (mg/dL/U)', sched(store.sens, '')],
        ['Basal (U/h)', sched(store.basal, '')],
        ['Target', sched(store.target_low, '') + '  to  ' + sched(store.target_high, '')],
        ['Carb absorption', (store.carbs_hr || '—') + ' g/h']
      ]) + '<p><a class="primary big-btn" style="display:block;text-decoration:none" href="/profile">Edit in classic Profile Editor</a></p>');
    }).catch(function () {});
  }
  function foodPage() {
    title('Food');
    api('/api/v1/food.json?count=100').then(function (foods) {
      var list = (foods || []).map(function (f) {
        return '<div class="kv"><span>' + esc(f.name || f.food || 'Food') + '</span><b>' +
          esc(f.carbs != null ? f.carbs + 'g' : '') + '</b></div>';
      }).join('');
      $('pageBody').innerHTML = card((list || '<p class="muted">No saved foods yet.</p>') +
        '<p><a class="muted" href="/food">Open classic Food Editor</a></p>');
    }).catch(function () {
      $('pageBody').innerHTML = card('<p class="muted">Food list unavailable.</p><p><a class="muted" href="/food">Classic Food Editor</a></p>');
    });
  }
  function adminPage() {
    title('Admin Tools');
    $('pageBody').innerHTML = card(
      '<p class="muted">Subjects, roles and tokens are managed in classic Admin Tools. Token values are never shown here.</p>' +
      '<p><a class="primary big-btn" style="display:block;text-decoration:none" href="/admin">Open Admin Tools</a></p>' +
      rows([['New UI', 'v15'], ['Classic UI', '/classic (rollback)'], ['AI Chat', 'Disabled unless API key set']]));
  }
  function clockPage() {
    title('Clock');
    $('pageBody').innerHTML = card('<div class="big-clock" id="bigClock">--:--</div>' +
      '<div class="big-bg" id="clockBg">-- mg/dL</div>' +
      '<p class="muted" style="text-align:center"><a class="muted" href="/clock">Classic clock views</a></p>');
    function tick() {
      $('bigClock').textContent = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    }
    tick(); setInterval(tick, 5000);
    api('/api/v1/entries/sgv.json?count=1').then(function (r) {
      if (r && r[0]) $('clockBg').textContent = Math.round(r[0].sgv) + ' mg/dL ' + (r[0].direction || '');
    }).catch(function () {});
  }
  function settingsPage() {
    title('Settings');
    $('pageBody').innerHTML = card(rows([
      ['Theme', theme], ['Dashboard', 'New UI v15'], ['Classic UI', '/classic']
    ]) + '<button class="big-btn ghost-btn" id="setTheme">Toggle dark / light</button>' +
      '<p><a class="muted" href="/classic">Classic settings & alarms</a></p>' +
      '<button class="big-btn ghost-btn" id="setSignOut">Sign out</button>');
    $('setTheme').onclick = function () { $('themeBtn').click(); settingsPage(); };
    $('setSignOut').onclick = function () { $('signOutBtn').click(); };
  }

  /* ---------- Reports (AGP / Clarity / LibreView / Tidepool style) ---------- */
  var report = { days: 14, entries: [], treatments: [], stats: null };
  function reportsPage() {
    title('Reports');
    $('pageBody').innerHTML =
      card('<div class="segmented" id="repSeg">' + [7, 14, 30].map(function (d) {
        return '<button data-d="' + d + '"' + (d === report.days ? ' class="active"' : '') + '>' + d + ' days</button>';
      }).join('') + '</div><div id="repSummary"><p class="muted">Loading…</p></div>') +
      card('<h3 class="card-h">Ambulatory Glucose Profile</h3><canvas id="agp" aria-label="AGP graph"></canvas>' +
        '<p class="muted small">Median, 25–75th and 5–95th percentile by hour · target 70–180</p>') +
      card('<h3 class="card-h">Daily profiles</h3><div id="repDaily"></div>') +
      card('<h3 class="card-h">Meals & insulin</h3><div id="repMeals"></div>') +
      card('<h3 class="card-h">Share report</h3>' +
        '<button class="primary big-btn" id="repPdf">Export PDF</button>' +
        '<label class="fld" style="margin-top:12px">Send to email<input id="repEmail" type="email" placeholder="you@example.com" value="' +
        esc(localStorage.getItem('nsReportEmail') || '') + '"></label>' +
        '<button class="big-btn ghost-btn" id="repSend">Send report to email</button>' +
        '<p class="muted small" id="repMsg">PDF opens print view — choose “Save as PDF”. Email uses server SMTP if configured.</p>');
    $('repSeg').querySelectorAll('button').forEach(function (b) {
      b.onclick = function () {
        report.days = +b.dataset.d;
        $('repSeg').querySelectorAll('button').forEach(function (x) { x.classList.remove('active'); });
        b.className = 'active'; loadReport();
      };
    });
    $('repPdf').onclick = function () { window.print(); };
    $('repSend').onclick = sendReport;
    loadReport();
  }
  function loadReport() {
    var from = Date.now() - report.days * 86400000;
    Promise.all([
      api('/api/v1/entries/sgv.json?count=50000&find[date][$gte]=' + from),
      api('/api/v1/treatments.json?count=2000&find[created_at][$gte]=' + new Date(from).toISOString())
        .catch(function () { return []; })
    ]).then(function (res) {
      report.entries = (res[0] || []).map(function (r) { return { t: r.date, v: r.sgv }; })
        .filter(function (e) { return isFinite(e.t) && isFinite(e.v); }).sort(function (a, b) { return a.t - b.t; });
      report.treatments = res[1] || [];
      report.stats = reportStats(report.entries);
      renderReport();
    }).catch(function () {});
  }
  function renderReport() {
    var s = report.stats;
    if (!s) { $('repSummary').innerHTML = '<p class="muted">No readings in this range.</p>'; return; }
    $('repSummary').innerHTML =
      '<div class="tir-bar" role="img" aria-label="Time in ranges">' +
      '<span style="width:' + s.tbr + '%;background:var(--bad)"></span>' +
      '<span style="width:' + s.tir + '%;background:var(--accent)"></span>' +
      '<span style="width:' + s.tar + '%;background:var(--warn)"></span></div>' +
      rows([
        ['Time in range 70–180', s.tir + '%'], ['Below 70 / below 54', s.tbr + '% / ' + s.tbr54 + '%'],
        ['Above 180 / above 250', s.tar + '% / ' + s.tar250 + '%'],
        ['Average', s.mean + ' mg/dL'], ['GMI (estimate)', s.gmi + '%'],
        ['CV', s.cv + '%'], ['Max / Low', s.max + ' / ' + s.low + ' mg/dL'],
        ['Readings', s.n + ' over ' + report.days + ' days']
      ]);
    drawAgp();
    var byDay = {};
    report.entries.forEach(function (e) {
      var d = new Date(e.t).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
      (byDay[d] = byDay[d] || []).push(e);
    });
    $('repDaily').innerHTML = Object.keys(byDay).slice(-14).map(function (d) {
      var st = reportStats(byDay[d]);
      return st ? '<div class="kv"><span>' + esc(d) + '</span><b>TIR ' + st.tir + '% · Avg ' + st.mean +
        ' · ' + st.low + '–' + st.max + '</b></div>' : '';
    }).join('') || '<p class="muted">—</p>';
    var carbs = 0, insulin = 0, meals = 0;
    report.treatments.forEach(function (t) {
      if (t.carbs) { carbs += +t.carbs || 0; meals++; }
      if (t.insulin) insulin += +t.insulin || 0;
    });
    $('repMeals').innerHTML = rows([
      ['Logged meals/carb entries', meals], ['Total carbs logged', Math.round(carbs) + ' g'],
      ['Avg carbs/day', Math.round(carbs / report.days) + ' g'],
      ['Total insulin logged', insulin.toFixed(1) + ' U'],
      ['Avg insulin/day', (insulin / report.days).toFixed(1) + ' U']
    ]) + '<p class="muted small">Only logged treatments count.</p>';
  }
  function drawAgp() {
    var canvas = $('agp'); if (!canvas) return;
    var bins = agpBins(report.entries);
    var dpr = window.devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    canvas.width = w * dpr; canvas.height = h * dpr;
    var ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
    var padL = 34, padR = 8, padT = 10, padB = 22, yMin = 40, yMax = 320;
    var X = function (hr) { return padL + hr / 23 * (w - padL - padR); };
    var Y = function (v) { return padT + (yMax - Math.max(yMin, Math.min(yMax, v))) / (yMax - yMin) * (h - padT - padB); };
    var muted = getComputedStyle(document.body).getPropertyValue('--muted');
    ctx.fillStyle = 'rgba(45,212,191,.13)';
    ctx.fillRect(padL, Y(180), w - padL - padR, Y(70) - Y(180));
    ctx.font = '11px -apple-system,sans-serif';
    [70, 140, 180, 250].forEach(function (v) {
      ctx.strokeStyle = 'rgba(147,164,184,.18)'; ctx.beginPath();
      ctx.moveTo(padL, Y(v)); ctx.lineTo(w - padR, Y(v)); ctx.stroke();
      ctx.fillStyle = muted; ctx.fillText(String(v), 4, Y(v) + 4);
    });
    [0, 6, 12, 18, 23].forEach(function (hr) {
      ctx.fillStyle = muted; ctx.fillText(hr + ':00', X(hr) - 12, h - 6);
    });
    function band(lo, hi, color) {
      ctx.fillStyle = color; ctx.beginPath(); var started = false;
      bins.forEach(function (b, hr) { if (b) { started ? ctx.lineTo(X(hr), Y(b[hi])) : ctx.moveTo(X(hr), Y(b[hi])); started = true; } });
      for (var hr = 23; hr >= 0; hr--) if (bins[hr]) ctx.lineTo(X(hr), Y(bins[hr][lo]));
      ctx.closePath(); ctx.fill();
    }
    band('p5', 'p95', 'rgba(56,189,248,.14)');
    band('p25', 'p75', 'rgba(45,212,191,.28)');
    ctx.strokeStyle = '#2dd4bf'; ctx.lineWidth = 2.6; ctx.beginPath();
    var started = false;
    bins.forEach(function (b, hr) { if (b) { started ? ctx.lineTo(X(hr), Y(b.p50)) : ctx.moveTo(X(hr), Y(b.p50)); started = true; } });
    ctx.stroke();
  }
  window.addEventListener('resize', drawAgp);
  function reportText() {
    var s = report.stats; if (!s) return 'No readings.';
    return 'Nightscout glucose report — last ' + report.days + ' days\n' +
      'Time in range 70-180: ' + s.tir + '%\nBelow 70: ' + s.tbr + '% (below 54: ' + s.tbr54 + '%)\n' +
      'Above 180: ' + s.tar + '% (above 250: ' + s.tar250 + '%)\nAverage: ' + s.mean + ' mg/dL\n' +
      'GMI estimate: ' + s.gmi + '%\nCV: ' + s.cv + '%\nMax/Low: ' + s.max + '/' + s.low + ' mg/dL\n' +
      'Readings: ' + s.n + '\n\nFor the AGP graph, open Reports in Nightscout and Export PDF.';
  }
  function sendReport() {
    var to = $('repEmail').value.trim(), msg = $('repMsg');
    if (!validEmail(to)) { msg.textContent = 'Enter a valid email address.'; return; }
    localStorage.setItem('nsReportEmail', to);
    msg.textContent = 'Sending…';
    api('/api/report/email', { method: 'POST', body: JSON.stringify({
      to: to, subject: 'Nightscout glucose report (' + report.days + ' days)', text: reportText()
    }) }).then(function () { msg.textContent = 'Report sent to ' + to + ' ✓'; })
      .catch(function (e) {
        if (e.body && e.body.fallback === 'mailto') {
          var href = 'mailto:' + encodeURIComponent(to) + '?subject=' +
            encodeURIComponent('Nightscout glucose report (' + report.days + ' days)') +
            '&body=' + encodeURIComponent(reportText());
          msg.innerHTML = 'Server email (SMTP) is not configured — nothing was sent automatically. ' +
            '<a href="' + href + '">Open in your mail app instead</a> (fallback).';
        } else msg.textContent = 'Send failed: ' + e.message;
      });
  }

  function boot() {
    var token = new URLSearchParams(location.search).get('token');
    fetch('/api/v1/status.json' + (token ? '?token=' + encodeURIComponent(token) : ''),
      { headers: headers(), credentials: 'same-origin' })
      .then(function (r) { if (!r.ok) throw new Error('auth'); return r.json(); })
      .then(function (s) {
        if (s.authorized && s.authorized.token) jwt = s.authorized.token;
        ({ careportal: careportalPage, profile: profilePage, food: foodPage, admin: adminPage,
           clock: clockPage, settings: settingsPage, reports: reportsPage, report: reportsPage,
           auth: function () { title('Sign in'); $('authPanel').hidden = false;
             $('pageBody').innerHTML = card('<p class="muted">Use the sign-in panel.</p>'); }
        }[page] || reportsPage)();
      }).catch(function () { $('authPanel').hidden = false; });
  }
  boot();
})();
