'use strict';
/* Nightscout New UI pages (v22 duplicate guard + treatments edit/delete): Profile/Reports/Food/Admin/Clock/Settings/
   Careportal/Auth in the new design. Reports: AGP-style percentiles,
   TIR/TBR/TAR, average, GMI, CV, daily profiles, meal/insulin summary,
   PDF download (server-side, iOS-safe) + share, email via admin-only /api/report/email with mailto fallback.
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

  function dayKey(t){var d=new Date(t);return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');}
  function dayGroups(entries, treatments){
    var map={}, order=[];
    function get(t){var k=dayKey(t); if(!map[k]){var d=new Date(t); map[k]={key:k,start:new Date(d.getFullYear(),d.getMonth(),d.getDate()).getTime(),
      label:d.toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short',year:'numeric'}),entries:[],treatments:[],insulin:0,carbs:0,meals:0}; order.push(k);} return map[k];}
    (entries||[]).forEach(function(e){ if(isFinite(e.t)&&isFinite(e.v)) get(e.t).entries.push(e); });
    (treatments||[]).forEach(function(tr){ var t=new Date(tr.created_at||tr.date).getTime(); if(!isFinite(t))return; var g=get(t); g.treatments.push(tr);
      if(tr.insulin) g.insulin+=+tr.insulin||0; if(tr.carbs){g.carbs+=+tr.carbs||0; g.meals++;} });
    return order.sort().map(function(k){var g=map[k]; g.entries.sort(function(a,b){return a.t-b.t;}); g.stats=reportStats(g.entries); return g;})
      .filter(function(g){return g.stats;});
  }
  var MAX_REPORT_DAYS = 90;
  function isoDay(d){return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');}
  function parseDateRange(fromStr, toStr, now) {
    now = now || new Date();
    function parse(v){ var m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v||'').trim()); if(!m) return null;
      var d=new Date(+m[1], +m[2]-1, +m[3]);
      return (d.getFullYear()===+m[1] && d.getMonth()===+m[2]-1 && d.getDate()===+m[3]) ? d : null; }
    var from=parse(fromStr), to=parse(toStr);
    if(!from || !to) return { error: 'Select both From and To dates.' };
    var today=new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if(from > today || to > today) return { error: 'Dates cannot be in the future.' };
    if(to < from) return { error: 'To date must be on or after From date.' };
    var days=Math.round((to-from)/86400000)+1;
    if(days > MAX_REPORT_DAYS) return { error: 'Maximum range is ' + MAX_REPORT_DAYS + ' days. Select a shorter range.' };
    var end=new Date(to.getFullYear(), to.getMonth(), to.getDate(), 23,59,59,999);
    return { from: from, to: to, fromMs: from.getTime(), toMs: Math.min(end.getTime(), now.getTime()),
      days: days, fromIso: isoDay(from), toIso: isoDay(to) };
  }
  /* ---------- Direct PDF download (no CDN, works on iPhone Safari) ---------- */
  function pdfText(v) {
    return String(v == null ? '' : v).replace(/[–—]/g, '-').replace(/·/g, '-')
      .replace(/[^\x20-\x7E]/g, '').replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  }
  function reportFilename(days, date, range) {
    if (range && range.fromIso && range.toIso)
      return 'nightscout-report-' + range.fromIso + '_to_' + range.toIso + '.pdf';
    var d = date || new Date();
    return 'nightscout-report-' + days + 'd-' + isoDay(d) + '.pdf';
  }
  function buildReportPdf(data) {
    var W = 595, H = 842, pages = [], ops = [];
    function page() { ops = []; pages.push(ops); }
    function text(x, y, str, size, bold, rgb) {
      ops.push((rgb || '0.07 0.09 0.12') + ' rg BT /' + (bold ? 'F2' : 'F1') + ' ' + (size || 11) +
        ' Tf ' + x + ' ' + y + ' Td (' + pdfText(str) + ') Tj ET');
    }
    function rect(x, y, w, h, rgb) { var r=function(n){return Math.round(n*10)/10;}; ops.push(rgb + ' rg ' + r(x) + ' ' + r(y) + ' ' + Math.max(0,r(w)) + ' ' + r(h) + ' re f'); }
    function line(x1, y1, x2, y2, rgb, width) {
      ops.push((rgb || '0.6 0.65 0.7') + ' RG ' + (width || 0.7) + ' w ' + x1 + ' ' + y1 + ' m ' + x2 + ' ' + y2 + ' l S');
    }
    function kv(x, y, label, value) { text(x, y, label, 11, false, '0.35 0.4 0.47'); text(x + 230, y, value, 11, true); }
    var s = data.stats || {};
    page();
    rect(0, H - 92, W, 92, '0.03 0.47 0.44');
    text(42, H - 52, 'Nightscout Glucose Report', 24, true, '1 1 1');
    text(42, H - 74, (data.custom ? 'Custom range' : 'Last ' + data.days + ' days') + '  |  ' + data.range + '  |  ' + data.days + ' days', 12, false, '0.85 0.98 0.96');
    text(42, H - 122, 'Generated: ' + data.generated, 10, false, '0.35 0.4 0.47');
    var y = H - 158;
    text(42, y, 'Summary', 16, true); y -= 28;
    // TIR bar (below / in / above)
    var barW = W - 84, tbrW = barW * (s.tbr || 0) / 100, tirW = barW * (s.tir || 0) / 100;
    rect(42, y, tbrW, 16, '0.88 0.25 0.25'); rect(42 + tbrW, y, tirW, 16, '0.05 0.65 0.58');
    rect(42 + tbrW + tirW, y, barW - tbrW - tirW, 16, '0.95 0.62 0.12'); y -= 34;
    [['Time in range 70-180 mg/dL', s.tir + '%'],
     ['Below 70 / below 54 mg/dL', s.tbr + '% / ' + s.tbr54 + '%'],
     ['Above 180 / above 250 mg/dL', s.tar + '% / ' + s.tar250 + '%'],
     ['Average glucose', s.mean + ' mg/dL'],
     ['GMI (estimate, not HbA1c)', s.gmi + '%'],
     ['Coefficient of variation (CV)', s.cv + '%'],
     ['Max / Low', s.max + ' / ' + s.low + ' mg/dL'],
     ['Readings', s.n + ' over ' + data.days + ' days']
    ].forEach(function (r) { kv(42, y, r[0], r[1]); y -= 22; });
    y -= 12; text(42, y, 'Ambulatory Glucose Profile (AGP)', 16, true); y -= 16;
    text(42, y, 'Median, 25-75th and 5-95th percentile by hour. Target band 70-180 mg/dL.', 10, false, '0.35 0.4 0.47');
    // AGP graph
    var gx = 72, gw = W - 114, gy = y - 218, gh = 190, yMin = 40, yMax = 320;
    function X(hr) { return Math.round((gx + hr / 23 * gw) * 10) / 10; }
    function Y(v) { return Math.round((gy + (Math.max(yMin, Math.min(yMax, v)) - yMin) / (yMax - yMin) * gh) * 10) / 10; }
    rect(gx, Y(70), gw, Y(180) - Y(70), '0.85 0.97 0.94');
    [70, 140, 180, 250].forEach(function (v) { line(gx, Y(v), gx + gw, Y(v)); text(38, Y(v) - 3, String(v), 9, false, '0.35 0.4 0.47'); });
    [0, 6, 12, 18, 23].forEach(function (hr) { text(X(hr) - 12, gy - 16, hr + ':00', 9, false, '0.35 0.4 0.47'); });
    function band(lo, hi, rgb) {
      var pts = [];
      (data.agp || []).forEach(function (b, hr) { if (b) pts.push([X(hr), Y(b[hi])]); });
      if (pts.length < 2) return;
      var path = rgb + ' rg ' + pts.map(function (pt, i) { return pt[0] + ' ' + pt[1] + (i ? ' l' : ' m'); }).join(' ');
      for (var hr = 23; hr >= 0; hr--) { var b = (data.agp || [])[hr]; if (b) path += ' ' + X(hr) + ' ' + Y(b[lo]) + ' l'; }
      ops.push(path + ' h f');
    }
    band('p5', 'p95', '0.78 0.90 0.98'); band('p25', 'p75', '0.55 0.88 0.82');
    var med = [];
    (data.agp || []).forEach(function (b, hr) { if (b) med.push([X(hr), Y(b.p50)]); });
    if (med.length > 1) ops.push('0.02 0.55 0.50 RG 2.4 w ' +
      med.map(function (pt, i) { return pt[0] + ' ' + pt[1] + (i ? ' l' : ' m'); }).join(' ') + ' S');
    text(42, 42, 'Estimate/report only - not treatment or dose advice. Source: Nightscout CGM readings.', 9, false, '0.35 0.4 0.47');
    // Daily stats table (all days)
    page(); text(42, H - 58, 'Daily profiles', 20, true); y = H - 92;
    [['Day',42],['TIR',168],['Avg',208],['Low-Max',248],['Below',322],['Above',372],['Insulin',424],['Carbs',482]]
      .forEach(function(c){ text(c[1], y, c[0], 10, true); });
    y -= 10; line(42, y, W - 42, y); y -= 20;
    (data.daily || []).forEach(function (d) {
      if (y < 70) { page(); y = H - 70; }
      var st=d.stats||{};
      text(42, y, d.label, 9.5); text(168, y, st.tir + '%', 9.5);
      text(208, y, st.mean + '', 9.5); text(248, y, st.low + '-' + st.max, 9.5);
      text(322, y, st.tbr + '%', 9.5); text(372, y, st.tar + '%', 9.5);
      text(424, y, (d.insulin||0).toFixed(1) + 'U', 9.5); text(482, y, Math.round(d.carbs||0) + 'g', 9.5);
      y -= 18;
    });
    y -= 14; if (y < 170) { page(); y = H - 70; }
    text(42, y, 'Meals & insulin (logged only)', 16, true); y -= 30;
    (data.meals || []).forEach(function (r) { kv(42, y, r[0], r[1]); y -= 22; });
    text(42, 42, 'Nightscout report - generated ' + data.generated, 9, false, '0.35 0.4 0.47');
    // Day-wise graph pages: 2 days per page, vector line, target 80-140
    (data.daily || []).forEach(function (d, di) {
      if (di % 2 === 0) { page(); text(42, H - 48, 'Day-wise graphs', 20, true);
        text(42, H - 68, 'Target band 80-140 mg/dL. Blue = insulin dose, amber = carbs.', 10, false, '0.35 0.4 0.47'); }
      var top = di % 2 === 0 ? H - 96 : H - 452;
      var st = d.stats || {};
      text(42, top, d.label, 14, true);
      text(205, top, 'TIR ' + st.tir + '%  Avg ' + st.mean + '  ' + st.low + '-' + st.max +
        '  B ' + st.tbr + '%  A ' + st.tar + '%  Ins ' + (d.insulin||0).toFixed(1) +
        'U  Carbs ' + Math.round(d.carbs||0) + 'g', 9.5, false, '0.35 0.4 0.47');
      var gx2=72, gw2=W-114, gy2=top-272, gh2=238, yMin2=40, yMax2=320;
      var start=d.start|| (d.entries&&d.entries[0]&&d.entries[0].t) || 0;
      function DX(t){return Math.round((gx2+(t-start)/86400000*gw2)*10)/10;}
      function DY(v){return Math.round((gy2+(Math.max(yMin2,Math.min(yMax2,v))-yMin2)/(yMax2-yMin2)*gh2)*10)/10;}
      rect(gx2, DY(140), gw2, DY(80)-DY(140), '0.85 0.97 0.94');
      [70,80,140,180,250].forEach(function(v){ line(gx2,DY(v),gx2+gw2,DY(v)); text(38,DY(v)-3,String(v),9,false,'0.35 0.4 0.47'); });
      [0,6,12,18,24].forEach(function(hr){ text(DX(start+hr*3600000)-12, gy2-16, hr+':00', 9,false,'0.35 0.4 0.47'); });
      var pts=(d.entries||[]).filter(function(e){return e.v>39&&e.v<=400;});
      var stride=Math.max(1, Math.ceil(pts.length/360));
      var sampled=pts.filter(function(_,i){return i%stride===0;});
      if(sampled.length>1) ops.push('0.02 0.55 0.50 RG 1.8 w '+sampled.map(function(e,i){return DX(e.t)+' '+DY(e.v)+(i?' l':' m');}).join(' ')+' S');
      (d.treatments||[]).forEach(function(tr,ti){
        var t=new Date(tr.created_at||tr.date).getTime(); if(!isFinite(t))return;
        var labelY=gy2+gh2-8-(ti%3)*13;
        if(tr.insulin){ rect(DX(t)-3,labelY-3,6,6,'0.10 0.45 0.95');
          text(Math.min(gx2+gw2-34,DX(t)+5),labelY-3,(+tr.insulin)+'U',9,true,'0.10 0.35 0.85'); }
        if(tr.carbs){ rect(DX(t)-3,labelY-16,6,6,'0.95 0.62 0.12');
          text(Math.min(gx2+gw2-34,DX(t)+5),labelY-16,Math.round(tr.carbs)+'g',9,true,'0.75 0.45 0.05'); }
      });
      if(di%2===1 || di===(data.daily||[]).length-1)
        text(42, 42, 'Nightscout day-wise graphs - generated ' + data.generated, 9, false, '0.35 0.4 0.47');
    });
    // Assemble PDF objects with correct xref offsets (ASCII only)
    var objects = [];
    objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
    var kids = pages.map(function (_, i) { return (5 + i * 2) + ' 0 R'; }).join(' ');
    objects[2] = '<< /Type /Pages /Kids [' + kids + '] /Count ' + pages.length + ' >>';
    objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
    objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>';
    pages.forEach(function (pageOps, i) {
      var stream = pageOps.join('\n');
      objects[5 + i * 2] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + W + ' ' + H +
        '] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ' + (6 + i * 2) + ' 0 R >>';
      objects[6 + i * 2] = '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream';
    });
    var pdf = '%PDF-1.4\n', offsets = [0];
    for (var n = 1; n < objects.length; n++) {
      offsets[n] = pdf.length;
      pdf += n + ' 0 obj\n' + objects[n] + '\nendobj\n';
    }
    var xref = pdf.length;
    pdf += 'xref\n0 ' + objects.length + '\n0000000000 65535 f \n';
    for (var m = 1; m < objects.length; m++) pdf += String(offsets[m]).padStart(10, '0') + ' 00000 n \n';
    pdf += 'trailer\n<< /Size ' + objects.length + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF';
    var bytes = new Uint8Array(pdf.length);
    for (var i = 0; i < pdf.length; i++) bytes[i] = pdf.charCodeAt(i) & 0xff;
    return bytes;
  }

  /* ---------- Duplicate-treatment guard (pure, tested) ---------- */
  var DUPLICATE_WINDOW_MS = 2 * 60 * 1000;
  function treatmentFingerprint(t) {
    t = t || {};
    function num(v) { var n = parseFloat(v); return isFinite(n) && n > 0 ? String(Math.round(n * 1000) / 1000) : ''; }
    return [String(t.eventType || '').trim().toLowerCase(), num(t.insulin), num(t.carbs),
      String(t.notes || '').trim().toLowerCase()].join('|');
  }
  function treatmentTime(t) {
    var ms = new Date((t && (t.created_at || t.date)) || '').getTime();
    if (!isFinite(ms) && t && typeof t.date === 'number') ms = t.date;
    return ms;
  }
  // Identical treatment (same type/insulin/carbs/notes) within 2 minutes.
  function findDuplicateTreatment(body, recent, windowMs) {
    var fp = treatmentFingerprint(body), when = treatmentTime(body);
    if (!isFinite(when)) when = Date.now();
    var win = windowMs == null ? DUPLICATE_WINDOW_MS : windowMs;
    var hits = (recent || []).filter(function (t) {
      var ms = treatmentTime(t);
      return isFinite(ms) && Math.abs(when - ms) <= win && treatmentFingerprint(t) === fp;
    }).sort(function (a, b) { return Math.abs(when - treatmentTime(a)) - Math.abs(when - treatmentTime(b)); });
    return hits[0] || null;
  }
  function markPossibleDuplicates(list, windowMs) {
    var win = windowMs == null ? DUPLICATE_WINDOW_MS : windowMs;
    return (list || []).map(function (t, i) {
      var dup = (list || []).some(function (o, j) {
        return j !== i && treatmentFingerprint(o) === treatmentFingerprint(t) &&
          Math.abs(treatmentTime(o) - treatmentTime(t)) <= win;
      });
      var copy = {}; Object.keys(t).forEach(function (k) { copy[k] = t[k]; });
      copy.possibleDuplicate = dup; return copy;
    });
  }
  // DELETE can return HTTP 200 with deletedCount 0 (nothing matched /
  // not permitted to remove it) - that is NOT a successful delete.
  function deleteCount(resp) {
    if (!resp || typeof resp !== 'object') return null;
    var n = resp.deletedCount != null ? resp.deletedCount : resp.n;
    return n == null ? null : Number(n);
  }
  function treatmentPresent(list, id) {
    return (list || []).some(function (t) { return t && String(t._id) === String(id); });
  }
  function editVerified(list, rec) {
    var found = (list || []).filter(function (t) { return t && String(t._id) === String(rec._id); })[0];
    if (!found) return false;
    function numEq(a, b) { return (a == null || a === 0) && (b == null || b === 0) ||
      Math.abs(Number(a || 0) - Number(b || 0)) < 0.001; }
    return String(found.eventType || '') === String(rec.eventType || '') &&
      numEq(found.insulin, rec.insulin) && numEq(found.carbs, rec.carbs) &&
      String(found.notes || '') === String(rec.notes || '');
  }
  function validEmail(v) { return /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(String(v || '').trim()); }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { reportStats: reportStats, agpBins: agpBins, dayGroups: dayGroups, percentile: percentile, validEmail: validEmail, buildReportPdf: buildReportPdf, reportFilename: reportFilename, parseDateRange: parseDateRange, MAX_REPORT_DAYS: MAX_REPORT_DAYS, treatmentFingerprint: treatmentFingerprint,
      findDuplicateTreatment: findDuplicateTreatment, markPossibleDuplicates: markPossibleDuplicates, DUPLICATE_WINDOW_MS: DUPLICATE_WINDOW_MS, deleteCount: deleteCount, treatmentPresent: treatmentPresent, editVerified: editVerified };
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
    if (page === 'reports') { drawAgp(); drawDayGraphs(); }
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
      if (r.status === 401 || r.status === 403) { $('authPanel').hidden = false; var ae = new Error('not authorised (HTTP ' + r.status + ') - sign in with admin API secret'); ae.status = r.status; throw ae; }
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

  /* ---------- Careportal + Treatments (duplicate guard, edit/delete) ---------- */
  var CP_TYPES = ['Meal Bolus', 'Correction Bolus', 'Carb Correction', 'Note', 'Sensor Start', 'Sensor Change', 'Site Change', 'Insulin Change'];
  function newIdentifier() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'new-ui-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  }
  function treatmentSummary(t) {
    var bits = [];
    if (t.insulin) bits.push((+t.insulin) + 'U insulin');
    if (t.carbs) bits.push(Math.round(t.carbs) + 'g carbs');
    if (t.notes) bits.push(t.notes);
    return bits.join(' · ') || t.eventType || 'Treatment';
  }
  function fmtWhen(t) {
    var d = new Date(treatmentTime(t));
    return isFinite(d.getTime()) ? d.toLocaleString('en-GB',
      { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '';
  }
  // Custom modal (no native confirm/alert). buttons: [{label, kind, onClick}]
  function showModal(titleText, bodyHtml, buttons) {
    closeModal();
    var wrap = document.createElement('div');
    wrap.id = 'nsModalWrap';
    wrap.innerHTML = '<div class="modal-backdrop" id="nsModalBackdrop"></div>' +
      '<section class="modal card" role="dialog" aria-modal="true" aria-label="' + esc(titleText) + '">' +
      '<h2>' + esc(titleText) + '</h2><div class="modal-body">' + bodyHtml + '</div>' +
      '<div class="modal-actions">' + buttons.map(function (b, i) {
        return '<button type="button" data-mi="' + i + '" class="big-btn ' +
          (b.kind === 'primary' ? 'primary' : b.kind === 'danger' ? 'danger-btn' : 'ghost-btn') + '">' +
          esc(b.label) + '</button>';
      }).join('') + '</div></section>';
    document.body.appendChild(wrap);
    $('nsModalBackdrop').onclick = closeModal;
    buttons.forEach(function (b, i) {
      wrap.querySelector('[data-mi="' + i + '"]').onclick = function () { b.onClick(this); };
    });
    var first = wrap.querySelector('.modal-body input, .modal-body select, .modal-actions button');
    if (first) first.focus();
    return wrap;
  }
  function closeModal() { var w = $('nsModalWrap'); if (w) w.remove(); }

  function careportalPage() {
    title('Careportal');
    $('pageBody').innerHTML = card(
      '<label class="fld">Event type<select id="cpType">' +
      CP_TYPES.map(function (t) { return '<option>' + t + '</option>'; }).join('') + '</select></label>' +
      '<div class="grid2"><label class="fld">Carbs (g)<input id="cpCarbs" type="number" min="0" step="1" inputmode="decimal" placeholder="0"></label>' +
      '<label class="fld">Insulin (U)<input id="cpInsulin" type="number" min="0" step="0.1" inputmode="decimal" placeholder="0"></label></div>' +
      '<label class="fld">Notes<input id="cpNotes" type="text" placeholder="Optional"></label>' +
      '<button class="primary big-btn" id="cpSave">Save treatment</button>' +
      '<p class="muted" id="cpMsg">Logs exactly what you enter — no dose suggestions. Double-taps are blocked and identical entries within 2 minutes ask first.</p>' +
      '<p><a class="muted" href="/classic">Open classic Careportal</a></p>') +
      card('<h3 class="card-h">Recent treatments</h3>' +
        '<p class="muted small">Edit or delete a wrong/duplicate entry here — IOB/COB update after.</p>' +
        '<div id="cpList"><p class="muted">Loading…</p></div>' +
        '<button class="big-btn ghost-btn" id="cpRefresh">Refresh list</button>');

    var submitting = false;          // in-flight guard: one POST at a time
    var pendingId = null, pendingFp = null; // idempotency: same intent reuses identifier
    var recent = [];

    function fetchRecent() {
      return api('/api/v1/treatments.json?count=50').then(function (list) {
        recent = markPossibleDuplicates((list || []).slice().sort(function (a, b) {
          return treatmentTime(b) - treatmentTime(a);
        }));
        renderRecent();
        return recent;
      });
    }
    function loadRecent() {
      return fetchRecent().catch(function () {
        $('cpList').innerHTML = '<p class="muted">Treatments unavailable (admin login needed).</p>';
        return [];
      });
    }
    function renderRecent() {
      if (!recent.length) { $('cpList').innerHTML = '<p class="muted">No treatments logged yet.</p>'; return; }
      $('cpList').innerHTML = recent.map(function (t, i) {
        return '<div class="tr-row"><div class="tr-main"><b>' + esc(treatmentSummary(t)) + '</b>' +
          (t.possibleDuplicate ? ' <span class="dup-badge">possible duplicate</span>' : '') +
          '<div class="muted small">' + esc(t.eventType || '') + ' · ' + esc(fmtWhen(t)) + '</div></div>' +
          '<div class="tr-actions"><button class="mini-btn" data-edit="' + i + '">Edit</button>' +
          '<button class="mini-btn danger-text" data-del="' + i + '">Delete</button></div></div>';
      }).join('');
      Array.prototype.forEach.call($('cpList').querySelectorAll('[data-edit]'), function (b) {
        b.onclick = function () { editTreatment(recent[+b.dataset.edit]); };
      });
      Array.prototype.forEach.call($('cpList').querySelectorAll('[data-del]'), function (b) {
        b.onclick = function () { deleteTreatment(recent[+b.dataset.del]); };
      });
    }
    function deleteTreatment(t) {
      if (!t || !t._id) return;
      showModal('Delete treatment?',
        '<p><b>' + esc(treatmentSummary(t)) + '</b></p><p class="muted">' +
        esc(t.eventType || '') + ' · ' + esc(fmtWhen(t)) +
        '</p><p class="muted">This removes only this entry. IOB/COB will recalculate.</p><p class="muted small" id="delMsg"></p>',
        [{ label: 'Cancel', onClick: closeModal },
         { label: 'Delete', kind: 'danger', onClick: function (btn) {
             btn.disabled = true; btn.textContent = 'Deleting…';
             api('/api/v1/treatments/' + encodeURIComponent(t._id), { method: 'DELETE' })
               .then(function (resp) {
                 var n = deleteCount(resp);
                 if (n != null && !(n >= 1)) throw new Error('server removed 0 records - not deleted. Sign in with admin API secret and retry.');
                 return fetchRecent();
               })
               .then(function (list) {
                 if (treatmentPresent(list, t._id)) throw new Error('entry still present after refresh - not deleted. Sign in with admin API secret and retry.');
                 closeModal(); $('cpMsg').textContent = 'Deleted ✓ verified gone. IOB/COB updated.';
               })
               .catch(function (e) { btn.disabled = false; btn.textContent = 'Delete';
                 var m = 'Delete failed: ' + e.message;
                 if ($('delMsg')) $('delMsg').textContent = m;
                 $('cpMsg').textContent = m; loadRecent(); });
           } }]);
    }
    function localInputValue(ms) {
      var d = new Date(ms), pad = function (n) { return String(n).padStart(2, '0'); };
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
        'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }
    function editTreatment(t) {
      if (!t || !t._id) return;
      var types = CP_TYPES.indexOf(t.eventType) >= 0 ? CP_TYPES : [t.eventType || 'Note'].concat(CP_TYPES);
      showModal('Edit treatment',
        '<label class="fld">Event type<select id="edType">' + types.map(function (x) {
          return '<option' + (x === t.eventType ? ' selected' : '') + '>' + esc(x) + '</option>'; }).join('') + '</select></label>' +
        '<div class="grid2"><label class="fld">Carbs (g)<input id="edCarbs" type="number" min="0" step="1" inputmode="decimal" value="' +
          esc(t.carbs != null ? t.carbs : '') + '"></label>' +
        '<label class="fld">Insulin (U)<input id="edInsulin" type="number" min="0" step="0.1" inputmode="decimal" value="' +
          esc(t.insulin != null ? t.insulin : '') + '"></label></div>' +
        '<label class="fld">Time<input id="edWhen" type="datetime-local" value="' +
          esc(localInputValue(treatmentTime(t))) + '"></label>' +
        '<label class="fld">Notes<input id="edNotes" type="text" value="' + esc(t.notes || '') + '"></label>' +
        '<p class="muted small" id="edMsg"></p>',
        [{ label: 'Cancel', onClick: closeModal },
         { label: 'Save changes', kind: 'primary', onClick: function (btn) {
             var when = new Date($('edWhen').value);
             if (!isFinite(when.getTime())) { $('edMsg').textContent = 'Enter a valid time.'; return; }
             var rec = {}; Object.keys(t).forEach(function (k) { rec[k] = t[k]; });
             delete rec.possibleDuplicate;
             ['mills', 'endmills', 'mgdl', 'scaled', 'cuttedby', 'cutting'].forEach(function (k) { delete rec[k]; });
             rec.eventType = $('edType').value;
             var carbs = parseFloat($('edCarbs').value), insulin = parseFloat($('edInsulin').value);
             if (isFinite(carbs) && carbs > 0) rec.carbs = carbs; else delete rec.carbs;
             if (isFinite(insulin) && insulin > 0) rec.insulin = insulin; else delete rec.insulin;
             if ($('edNotes').value.trim()) rec.notes = $('edNotes').value.trim(); else delete rec.notes;
             rec.created_at = when.toISOString();
             if (typeof rec.date === 'number') rec.date = when.getTime(); else delete rec.date;
             btn.disabled = true; btn.textContent = 'Saving…';
             api('/api/v1/treatments/', { method: 'PUT', body: JSON.stringify(rec) })
               .then(function (resp) {
                 if (!resp || (Array.isArray(resp) && !resp.length)) throw new Error('server returned no updated record - not saved.');
                 return fetchRecent();
               })
               .then(function (list) {
                 if (!editVerified(list, rec)) throw new Error('change not verified after refresh - not saved. Sign in with admin API secret and retry.');
                 closeModal(); $('cpMsg').textContent = 'Updated ✓ verified. IOB/COB updated.';
               })
               .catch(function (e) { btn.disabled = false; btn.textContent = 'Save changes';
                 var m = 'Save failed: ' + e.message;
                 if ($('edMsg')) $('edMsg').textContent = m;
                 $('cpMsg').textContent = m; loadRecent(); });
           } }]);
    }
    function setSubmitting(on) {
      submitting = on;
      var btn = $('cpSave'); if (!btn) return;
      btn.disabled = on; btn.textContent = on ? 'Saving…' : 'Save treatment';
    }
    function doSave(body) {
      setSubmitting(true); $('cpMsg').textContent = 'Saving…';
      api('/api/v1/treatments.json', { method: 'POST', body: JSON.stringify([body]) })
        .then(function () {
          pendingId = null; pendingFp = null;
          $('cpCarbs').value = ''; $('cpInsulin').value = ''; $('cpNotes').value = '';
          $('cpMsg').textContent = 'Saved ✓ Prediction/IOB/COB update on dashboard.';
          return loadRecent();
        })
        .catch(function (e) { $('cpMsg').textContent = 'Save failed: ' + e.message + ' (admin login needed). Tap Save to retry — the same entry will not duplicate.'; })
        .then(function () { setSubmitting(false); });
    }
    $('cpRefresh').onclick = loadRecent;
    $('cpSave').onclick = function () {
      if (submitting) return; // double-tap guard
      var carbs = parseFloat($('cpCarbs').value), insulin = parseFloat($('cpInsulin').value);
      var body = { eventType: $('cpType').value, created_at: new Date().toISOString(), enteredBy: 'new-ui' };
      if (isFinite(carbs) && carbs > 0) body.carbs = carbs;
      if (isFinite(insulin) && insulin > 0) body.insulin = insulin;
      if ($('cpNotes').value.trim()) body.notes = $('cpNotes').value.trim();
      if (!body.carbs && !body.insulin && !body.notes && /Bolus|Carb/.test(body.eventType)) {
        $('cpMsg').textContent = 'Enter carbs, insulin or a note first.'; return;
      }
      // Idempotency: one identifier per submit intent; retries reuse it and
      // the server upserts by identifier instead of inserting a duplicate.
      var fp = treatmentFingerprint(body);
      if (!pendingId || pendingFp !== fp) { pendingId = newIdentifier(); pendingFp = fp; }
      body.identifier = pendingId;
      setSubmitting(true); $('cpMsg').textContent = 'Checking for duplicates…';
      api('/api/v1/treatments.json?count=20').then(function (list) {
        var dup = findDuplicateTreatment(body, list || []);
        setSubmitting(false);
        if (!dup) { doSave(body); return; }
        var secs = Math.max(1, Math.round(Math.abs(Date.now() - treatmentTime(dup)) / 1000));
        showModal('Possible duplicate',
          '<p>An identical treatment was logged ' + (secs < 60 ? secs + ' seconds' : Math.round(secs / 60) + ' min') +
          ' ago:</p><p><b>' + esc(treatmentSummary(dup)) + '</b></p><p class="muted">' +
          esc(dup.eventType || '') + ' · ' + esc(fmtWhen(dup)) + '</p>' +
          '<p class="muted">Save another identical entry?</p>',
          [{ label: 'Cancel — already logged', onClick: function () {
               closeModal(); pendingId = null; pendingFp = null;
               $('cpMsg').textContent = 'Not saved again — identical entry already logged.'; loadRecent();
             } },
           { label: 'Save anyway', kind: 'primary', onClick: function () { closeModal(); doSave(body); } }]);
      }).catch(function () { setSubmitting(false); doSave(body); });
    };
    loadRecent();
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
  var report = { days: 14, custom: false, range: null, entries: [], treatments: [], stats: null };
  function rangeLabel() {
    var fmt = function (d) { return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); };
    if (report.custom && report.range) return fmt(report.range.from) + ' - ' + fmt(report.range.to);
    var now = new Date(); return fmt(new Date(now.getTime() - report.days * 86400000)) + ' - ' + fmt(now);
  }
  function reportsPage() {
    title('Reports');
    $('pageBody').innerHTML =
      card('<div class="segmented" id="repSeg">' + [7, 14, 30].map(function (d) {
        return '<button data-d="' + d + '"' + (!report.custom && d === report.days ? ' class="active"' : '') + '>' + d + ' days</button>';
      }).join('') + '</div>' +
        '<div class="date-range"><label class="fld">From<input id="repFrom" type="date" max="' + isoDay(new Date()) + '" value="' +
        esc(report.range ? report.range.fromIso : isoDay(new Date(Date.now() - 13 * 86400000))) + '"></label>' +
        '<label class="fld">To<input id="repTo" type="date" max="' + isoDay(new Date()) + '" value="' +
        esc(report.range ? report.range.toIso : isoDay(new Date())) + '"></label>' +
        '<button class="primary" id="repApply">Apply</button></div>' +
        '<p class="muted small" id="repRangeMsg">Custom range: up to ' + MAX_REPORT_DAYS + ' days.</p>' +
        '<div id="repSummary"><p class="muted">Loading…</p></div>') +
      card('<h3 class="card-h">Ambulatory Glucose Profile</h3><canvas id="agp" aria-label="AGP graph"></canvas>' +
        '<p class="muted small">Median, 25–75th and 5–95th percentile by hour · target 70–180</p>') +
      card('<h3 class="card-h">Daily profiles</h3><div id="repDaily"></div>') +
      card('<h3 class="card-h">Meals & insulin</h3><div id="repMeals"></div>') +
      card('<h3 class="card-h">Share report</h3>' +
         '<button class="primary big-btn" id="repPdf">Download PDF</button>' +
        '<button class="big-btn ghost-btn" id="repOpenPdf" style="margin-top:10px">Open PDF</button>' +
        '<button class="big-btn ghost-btn" id="repSharePdf" style="margin-top:10px">Share PDF</button>' +
        '<label class="fld" style="margin-top:12px">Send to email<input id="repEmail" type="email" placeholder="you@example.com" value="' +
        esc(localStorage.getItem('nsReportEmail') || '') + '"></label>' +
        '<button class="big-btn ghost-btn" id="repSend">Send report to email</button>' +
        '<p class="muted small" id="repMsg">Download PDF is generated on the server and saves/opens as a .pdf on your phone. Email uses server SMTP if configured.</p>');
    $('repSeg').querySelectorAll('button').forEach(function (b) {
      b.onclick = function () {
        report.days = +b.dataset.d; report.custom = false; report.range = null;
        if ($('repRangeMsg')) $('repRangeMsg').textContent = 'Custom range: up to ' + MAX_REPORT_DAYS + ' days.';
        $('repSeg').querySelectorAll('button').forEach(function (x) { x.classList.remove('active'); });
        b.className = 'active'; loadReport();
      };
    });
    $('repApply').onclick = function () {
      var r = parseDateRange($('repFrom').value, $('repTo').value, new Date());
      if (r.error) { $('repRangeMsg').textContent = r.error; return; }
      report.custom = true; report.range = r; report.days = r.days;
      $('repSeg').querySelectorAll('button').forEach(function (x) { x.classList.remove('active'); });
      $('repRangeMsg').textContent = 'Showing ' + rangeLabel() + ' (' + r.days + ' days).';
      loadReport();
    };
    $('repPdf').onclick = function () { submitReportPdf('attachment'); };
    $('repOpenPdf').onclick = function () { submitReportPdf('inline'); };
    $('repSharePdf').onclick = shareReportPdf;
    $('repSend').onclick = sendReport;
    loadReport();
  }
  function loadReport() {
    var to = report.custom && report.range ? report.range.toMs : Date.now();
    var from = report.custom && report.range ? report.range.fromMs : to - report.days * 86400000;
    var entryCount = Math.min(200000, Math.max(50000, report.days * 1600));
    Promise.all([
      api('/api/v1/entries/sgv.json?count=' + entryCount + '&find[date][$gte]=' + from + '&find[date][$lte]=' + to),
      api('/api/v1/treatments.json?count=' + Math.max(2000, report.days * 100) +
        '&find[created_at][$gte]=' + new Date(from).toISOString() +
        '&find[created_at][$lte]=' + new Date(to).toISOString())
        .catch(function () { return []; })
    ]).then(function (res) {
      report.entries = (res[0] || []).map(function (r) { return { t: r.date, v: r.sgv }; })
        .filter(function (e) { return isFinite(e.t) && isFinite(e.v) && e.t >= from && e.t <= to; })
        .sort(function (a, b) { return a.t - b.t; });
      report.treatments = (res[1] || []).filter(function (t) {
        var ms = new Date(t.created_at || t.date).getTime(); return ms >= from && ms <= to; });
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
        ['Readings', s.n + ' over ' + report.days + ' days (' + rangeLabel() + ')']
      ]);
    drawAgp();
    report.daily = dayGroups(report.entries, report.treatments);
    $('repDaily').innerHTML = report.daily.map(function (d, i) {
      var st = d.stats;
      return '<div class="day-card"><div class="day-head"><b>' + esc(d.label) + '</b>' +
        '<span class="muted">TIR ' + st.tir + '% · Avg ' + st.mean + ' · ' + st.low + '–' + st.max + '</span></div>' +
        '<canvas class="day-graph" data-day="' + i + '" aria-label="Glucose graph ' + esc(d.label) + '"></canvas>' +
        '<div class="day-stats muted">Below 70: ' + st.tbr + '% · Above 180: ' + st.tar + '% · Insulin ' +
        d.insulin.toFixed(1) + 'U · Carbs ' + Math.round(d.carbs) + 'g</div></div>';
    }).join('') || '<p class="muted">—</p>';
    drawDayGraphs();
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
  function drawDayGraphs() {
    document.querySelectorAll('.day-graph').forEach(function (canvas) {
      var d = (report.daily || [])[+canvas.dataset.day]; if (!d) return;
      var dpr = window.devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
      if (!w || !h) return;
      canvas.width = w * dpr; canvas.height = h * dpr;
      var ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
      var padL=32,padR=8,padT=18,padB=20,yMin=40,yMax=320;
      var X=function(t){return padL+(t-d.start)/86400000*(w-padL-padR);};
      var Y=function(v){return padT+(yMax-Math.max(yMin,Math.min(yMax,v)))/(yMax-yMin)*(h-padT-padB);};
      var muted=getComputedStyle(document.body).getPropertyValue('--muted');
      ctx.fillStyle='rgba(45,212,191,.14)'; ctx.fillRect(padL,Y(140),w-padL-padR,Y(80)-Y(140));
      ctx.font='10px -apple-system,sans-serif';
      [70,80,140,180,250].forEach(function(v){ctx.strokeStyle='rgba(147,164,184,.18)';ctx.beginPath();
        ctx.moveTo(padL,Y(v));ctx.lineTo(w-padR,Y(v));ctx.stroke();ctx.fillStyle=muted;ctx.fillText(String(v),3,Y(v)+3);});
      [0,6,12,18,24].forEach(function(hr){ctx.fillStyle=muted;ctx.fillText(hr+':00',X(d.start+hr*3600000)-11,h-5);});
      var pts=d.entries.filter(function(e){return e.v>39&&e.v<=400;});
      if(pts.length>1){ctx.strokeStyle='#2dd4bf';ctx.lineWidth=2;ctx.lineJoin='round';ctx.beginPath();
        pts.forEach(function(e,i){i?ctx.lineTo(X(e.t),Y(e.v)):ctx.moveTo(X(e.t),Y(e.v));});ctx.stroke();}
      (d.treatments||[]).forEach(function(tr,ti){
        var t=new Date(tr.created_at||tr.date).getTime(); if(!isFinite(t))return;
        var ly=padT+2+(ti%3)*12;
        ctx.font='bold 10px -apple-system,sans-serif';
        if(tr.insulin){ctx.fillStyle='#38bdf8';ctx.beginPath();ctx.arc(X(t),ly,4,0,7);ctx.fill();
          ctx.fillText((+tr.insulin)+'U',Math.min(w-34,X(t)+6),ly+3);}
        if(tr.carbs){ctx.fillStyle='#fbbf24';ctx.beginPath();ctx.arc(X(t),ly+12,4,0,7);ctx.fill();
          ctx.fillText(Math.round(tr.carbs)+'g',Math.min(w-34,X(t)+6),ly+15);}
      });
    });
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
  window.addEventListener('resize', function(){drawAgp();drawDayGraphs();});
  function reportText() {
    var s = report.stats; if (!s) return 'No readings.';
    return 'Nightscout glucose report — ' + (report.custom ? rangeLabel() : 'last ' + report.days + ' days') + ' (' + report.days + ' days)\n' +
      'Time in range 70-180: ' + s.tir + '%\nBelow 70: ' + s.tbr + '% (below 54: ' + s.tbr54 + '%)\n' +
      'Above 180: ' + s.tar + '% (above 250: ' + s.tar250 + '%)\nAverage: ' + s.mean + ' mg/dL\n' +
      'GMI estimate: ' + s.gmi + '%\nCV: ' + s.cv + '%\nMax/Low: ' + s.max + '/' + s.low + ' mg/dL\n' +
      'Readings: ' + s.n + '\n\nFor the AGP graph, open Reports in Nightscout and Download PDF.';
  }

  function reportPdfParams(disposition) {
    var params = { disposition: disposition || 'attachment',
      tzOffset: String(new Date().getTimezoneOffset()) };
    if (report.custom && report.range) {
      params.from = report.range.fromIso; params.to = report.range.toIso;
    } else params.days = String(report.days);
    return params;
  }
  /* Same-tab form POST: iOS Safari receives a real PDF attachment from the
     server. Client Blob a[download] and window.print are unreliable there.
     Credential travels in the POST body, never in the URL. */
  function submitReportPdf(disposition) {
    var msg = $('repMsg');
    var form = document.createElement('form');
    form.method = 'POST'; form.action = '/api/report/pdf'; form.target = '_self';
    form.style.display = 'none';
    var params = reportPdfParams(disposition);
    var hash = localStorage.getItem('apisecrethash');
    if (jwt) params.token = jwt;
    else if (hash) params.secret = hash;
    Object.keys(params).forEach(function (k) {
      var input = document.createElement('input');
      input.type = 'hidden'; input.name = k; input.value = params[k];
      form.appendChild(input);
    });
    document.body.appendChild(form);
    msg.textContent = disposition === 'inline' ? 'Opening PDF…' : 'Preparing PDF download…';
    form.submit();
    setTimeout(function () { form.remove(); }, 1000);
  }
  function shareReportPdf() {
    var msg = $('repMsg');
    var params = reportPdfParams('attachment');
    msg.textContent = 'Preparing PDF to share…';
    fetch('/api/report/pdf', { method: 'POST', headers: headers(true),
      credentials: 'same-origin', body: JSON.stringify(params) })
      .then(function (r) {
        if (!r.ok) throw new Error('http ' + r.status);
        return r.blob();
      }).then(function (blob) {
        var name = reportFilename(report.days, new Date(),
          report.custom ? report.range : null);
        var file = new File([blob], name, { type: 'application/pdf' });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          return navigator.share({ files: [file], title: 'Nightscout glucose report' })
            .then(function () { msg.textContent = 'PDF shared ✓'; });
        }
        msg.textContent = 'Share not available here — downloading instead.';
        submitReportPdf('attachment');
      }).catch(function (e) {
        if (e && e.name === 'AbortError') { msg.textContent = 'Share cancelled.'; return; }
        msg.textContent = 'Share failed (' + e.message + ') — downloading instead.';
        submitReportPdf('attachment');
      });
  }
  function sendReport() {
    var to = $('repEmail').value.trim(), msg = $('repMsg');
    if (!validEmail(to)) { msg.textContent = 'Enter a valid email address.'; return; }
    localStorage.setItem('nsReportEmail', to);
    msg.textContent = 'Sending…';
    api('/api/report/email', { method: 'POST', body: JSON.stringify({
      to: to, subject: 'Nightscout glucose report (' + (report.custom ? rangeLabel() : report.days + ' days') + ')', text: reportText()
    }) }).then(function () { msg.textContent = 'Report sent to ' + to + ' ✓'; })
      .catch(function (e) {
        if (e.body && e.body.fallback === 'mailto') {
          var href = 'mailto:' + encodeURIComponent(to) + '?subject=' +
            encodeURIComponent('Nightscout glucose report (' + (report.custom ? rangeLabel() : report.days + ' days') + ')') +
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
