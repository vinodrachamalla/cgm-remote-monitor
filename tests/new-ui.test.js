'use strict';
var assert = require('assert');
var fs = require('fs');
var path = require('path');
var ui = require('../static/js/new-ui.js');
var root = path.join(__dirname, '..');

describe('new UI from scratch', function () {
  it('prediction always computes, even IOB/COB zero', function () {
    var r = ui.expectedRange(110, 0, 0, 10, 70, 0);
    assert(r && r.low < 110 && r.high > 110);
  });
  it('balanced meal eventual near current', function () {
    var now = Date.now();
    var r = ui.predictTrajectory({ sgv: 180, icr: 10, isf: 70, nowMs: now,
      treatments: [{ t: now, insulin: 4, carbs: 40 }] });
    assert(Math.abs(r.eventual - 180) <= 45, 'eventual drifts toward equilibrium ' + r.eventual);
  });
  it('prediction v2: curves, trajectory, drivers, confidence', function () {
    assert(ui.insulinEffectFraction(30, 4) < ui.insulinEffectFraction(90, 4));
    assert(ui.insulinEffectFraction(90, 4) < ui.insulinEffectFraction(240, 4));
    assert.strictEqual(ui.insulinEffectFraction(240, 4), 1);
    assert(ui.carbEffectFraction(30, 90, 20) < ui.carbEffectFraction(120, 90, 20));
    var now = Date.now();
    var entries = [];
    for (var i = 0; i <= 5; i++) entries.push({ t: now - (25 - i * 5) * 60000, v: 150 + i * 2 });
    var r = ui.predictTrajectory({ sgv: 160, icr: 15, isf: 70, nowMs: now, entries: entries,
      treatments: [{ t: now - 25 * 60000, insulin: 9, carbs: 90 }] });
    assert.deepStrictEqual(r.points.map(function (p) { return p.min; }), [0, 15, 30, 45, 60, 90, 120]);
    assert(r.drivers[0].label === 'Insulin' && r.drivers[0].value < 0);
    assert(['High', 'Medium', 'Low'].includes(r.confidence));
    var p30 = r.points[2], p120 = r.points[6];
    assert(r.points[5].high - r.points[5].low > p30.high - p30.low, 'uncertainty widens to 90m');
    assert(p120.low >= 40 && p120.high <= 400);
  });
  it('prediction v2: dose age matters, calibration bias capped', function () {
    var now = Date.now();
    var recent = ui.predictTrajectory({ sgv: 160, icr: 10, isf: 70, nowMs: now,
      treatments: [{ t: now - 10 * 60000, insulin: 5, carbs: 0 }] });
    var old = ui.predictTrajectory({ sgv: 160, icr: 10, isf: 70, nowMs: now,
      treatments: [{ t: now - 200 * 60000, insulin: 5, carbs: 0 }] });
    assert(recent.center < old.center, 'recent dose has more effect still to come');
    assert.strictEqual(ui.medianBias([10, 12, 11, 13, 100]), 12);
    assert.strictEqual(ui.medianBias([1, 2]), 0);
  });
  it('window stats max mean low', function () {
    var s = ui.windowStats([{ t: 1, v: 100 }, { t: 2, v: 200 }, { t: 3, v: 50 }], 0, 10);
    assert.deepStrictEqual([s.max, s.mean, s.low], [200, 117, 50]);
  });
  it('trend arrows', function () {
    assert.strictEqual(ui.trendArrow(12), '↑');
    assert.strictEqual(ui.trendArrow(-7), '↘');
    assert.strictEqual(ui.trendArrow(0), '→');
  });
  it('routes: / new, /classic rollback, cache v34', function () {
    var app = fs.readFileSync(path.join(root, 'lib/server/app.js'), 'utf8');
    assert(app.includes('"/classic"') && app.includes('newui.html'));
    var html = fs.readFileSync(path.join(root, 'views/newui.html'), 'utf8');
    assert(html.includes('new-ui.css?v=42') && html.includes('new-ui.js?v=42'));
    assert(html.includes('class="brand" href="/"'), 'brand stays dashboard home');
    assert(!/nightscout\.(org|info)/i.test(html), 'no foundation external link');
    var manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'static', 'manifest.json'), 'utf8'));
    assert.strictEqual(manifest.start_url, '/'); assert.strictEqual(manifest.scope, '/');
    assert(html.includes('/classic') && html.includes('/profile') && html.includes('/admin'));
  });

  it('AI chat sheet has full chat UI, not just Close', function () {
    var html = fs.readFileSync(path.join(root, 'views/newui.html'), 'utf8');
    ['aiLog', 'aiInput', 'aiSend', 'aiProvider', 'aiForm', 'aiClear'].forEach(function (id) {
      assert(html.includes('id="' + id + '"'), 'missing #' + id);
    });
    var js = fs.readFileSync(path.join(root, 'static/js/new-ui.js'), 'utf8');
    assert(js.includes("'/api/ai/chat'") && js.includes("'/api/ai/providers'"));
    assert(js.includes('aiHistory') && js.includes('Thinking'));
    assert(js.includes("'api-secret': hash"), 'admin api-secret preferred over readable JWT');
    assert(js.includes('Admin sign-in required'));
    var css = fs.readFileSync(path.join(root, 'static/css/new-ui.css'), 'utf8');
    assert(css.includes('.ai-sheet') && css.includes('.ai-log') && css.includes('88dvh'));
  });

  it('no predicted-low banner; actual low and stale alerts remain', function () {
    var js = fs.readFileSync(path.join(root, 'static/js/new-ui.js'), 'utf8');
    assert(!js.includes('Predicted low'));
    assert(js.includes('Low glucose') && js.includes('Signal stale'));
  });

  it('graph domain reserves future prediction space only when live', function () {
    var live = ui.graphDomain(0, 3*3600000, 3, true);
    assert(live.plotEnd > live.end && live.futureMs <= 105*60000);
    assert.strictEqual(ui.graphDomain(0, 3*3600000, 3, false).plotEnd, 3*3600000);
  });
  it('adaptive time ticks per range', function () {
    assert.strictEqual(ui.timeTickStep(1), 15*60000);
    assert.strictEqual(ui.timeTickStep(3), 60*60000);
    assert.strictEqual(ui.timeTickStep(24), 4*3600000);
    assert(ui.timeTicks(0, 3*3600000, 3).length >= 3);
  });
  it('scrub info: nearest value, delta, nearby treatments', function () {
    var entries=[{t:0,v:100},{t:5*60000,v:112},{t:10*60000,v:130}];
    var info=ui.scrubInfo(entries,[{created_at:new Date(6*60000).toISOString(),insulin:7,carbs:80}],9*60000);
    assert.strictEqual(info.v,130); assert.strictEqual(info.delta,18);
    assert(info.treatments[0].includes('7U') && info.treatments[0].includes('80g'));
  });
  it('graph UI: Day B compact pills, day nav, scrub tip, stats text', function () {
    var html=fs.readFileSync(path.join(root,'views/newui.html'),'utf8');
    ['rangeSeg','prevDay','nextDay','scrubTip','statsText','daySub'].forEach(function(id){
      assert(html.includes('id="'+id+'"'), id);
    });
    assert(!html.includes('id="statN"') && !html.includes('>Readings<'), 'no readings count stat');
    var js=fs.readFileSync(path.join(root,'static/js/new-ui.js'),'utf8');
    assert(!js.includes('statN'));
    assert(js.includes('pointermove') && js.includes('scrubAt') && js.includes('rangeH: 3'));
    assert(html.includes('range-pills') && !html.includes('liveBtn') && !html.includes('statMax'),
      'compact pills top-right, no Live button, no stat cards');
    assert(html.indexOf('rangeSeg') < html.indexOf('graph-wrap'), 'pills in chart head');
    assert(js.includes("[1, 3, 6, 12, 'day']"), 'pills 1h 3h 6h 12h Day');
    assert(!js.includes('[1, 2, 3, 6, 12, 24]'), 'old hour ranges gone');
  });

  it('Day B: past day/Day is entire 00:00-24:00, stats plain text', function () {
    assert.strictEqual(ui.isDayMode('day', 0), true);
    assert.strictEqual(ui.isDayMode(3, -1), true, 'past day forces full day');
    assert.strictEqual(ui.isDayMode(3, 0), false);
    var now = new Date(2026, 11, 20, 9, 30).getTime();
    var today = ui.dayWindow(0, now), yday = ui.dayWindow(-1, now);
    assert.strictEqual(new Date(today.start).getHours(), 0);
    assert.strictEqual(today.end - today.start, 24*3600000);
    assert.strictEqual(new Date(yday.start).getDate(), 19);
    assert.strictEqual(yday.end, today.start);
    assert.strictEqual(ui.statsText({ max: 215, mean: 129, low: 41 }),
      'Max 215 · Mean 129 · Low 41');
    assert.strictEqual(ui.statsText(null), 'Max -- · Mean -- · Low --');
    var ticks = ui.timeTicks(today.start, today.end, 24);
    assert.strictEqual(ticks[0], today.start);
    assert.strictEqual(ticks[ticks.length-1], today.end, 'axis reaches 24:00');
    var js = fs.readFileSync(path.join(root, 'static/js/new-ui.js'), 'utf8');
    assert(js.includes("state.rangeH = 'day'"), 'changeDay to past forces Day');
    assert(js.includes('00:00–24:00') && js.includes("'24:00'"));
    assert(js.includes("offset + '|day'"), 'full-day cache key, fast cache kept');
    var css = fs.readFileSync(path.join(root, 'static/css/new-ui.css'), 'utf8');
    assert(css.includes('.range-pills') && css.includes('.chart-stats-text'));
    assert(!css.includes('.chart-stats-text{') || !css.includes('grid-template-columns:repeat(3,1fr);gap:8px;margin-top:6px}\n.chart-stats-text'),
      'stats text is not cards');
  });


  it('Option A clean clinical: dot colours, radius, grouped meal pills', function () {
    assert.strictEqual(ui.glucoseColor(65), '#fb7185');
    assert.strictEqual(ui.glucoseColor(120), '#2dd4bf');
    assert.strictEqual(ui.glucoseColor(196), '#fbbf24');
    assert(ui.dotRadius(3) > ui.dotRadius(24));
    var t0 = Date.now() - 3600000;
    var mk = ui.treatmentMarkers([
      { created_at: new Date(t0).toISOString(), insulin: 7, carbs: 90 },
      { created_at: new Date(t0 + 5*60000).toISOString(), insulin: 0, carbs: 10 },
      { created_at: new Date(t0 + 40*60000).toISOString(), insulin: 1.5, carbs: 0 },
      { created_at: new Date(t0 - 7200000).toISOString(), insulin: 9, carbs: 9 }
    ], t0 - 60000, t0 + 3600000);
    assert.strictEqual(mk.length, 2, 'nearby meal entries group into one pill');
    assert.strictEqual(mk[0].label, '7U · 100g');
    assert.strictEqual(mk[1].label, '1.5U');
    var js = fs.readFileSync(path.join(root, 'static/js/new-ui.js'), 'utf8');
    assert(js.includes('dot trace') && js.includes('glucoseColor(e.v)'), 'dot trace drawn');
    assert(!js.includes('area fill'), 'no area fill in Option A');
    assert(js.includes('rangeH: 3'), '3h default kept');
    var html = fs.readFileSync(path.join(root, 'views/newui.html'), 'utf8');
    assert(html.includes('new-ui.js?v=42') && html.includes('id="tirValue"'), 'cache v42, TIR in graph card');
  });

  it('graph date change: window-only fetch plan, cache, abort, loading', function () {
    var now = Date.now();
    var dw = ui.dayWindow(-1, now);
    var plan = ui.graphFetchPlan(dw, -1);
    assert(plan.count <= 1600, 'full past day fetches ~1500 max, not 3000: ' + plan.count);
    assert(plan.end - plan.start <= 25*3600000, 'only the viewed day + pad');
    var plan24 = ui.graphFetchPlan({ start: now - 2*86400000 - 24*3600000, end: now - 2*86400000 }, -2);
    assert(plan24.count <= 1600);
    var js = fs.readFileSync(path.join(root, 'static/js/new-ui.js'), 'utf8');
    assert(!js.includes('count=3000') && !js.includes('count=500'), 'no oversized fetches');
    assert(js.includes('graphCache') && js.includes('AbortController') && js.includes('graphSeq'));
    assert(js.includes('loadGraph') && js.includes('loadLive(true)'), 'graph/live split, incremental poll');
    var html = fs.readFileSync(path.join(root, 'views/newui.html'), 'utf8');
    assert(html.includes('id="graphLoading"'), 'loading indicator');
  });
  it('downsample old days preserves extremes, caps points', function () {
    var pts = [];
    for (var i = 0; i < 1440; i++) pts.push({ t: i*60000, v: 100 + (i % 50) });
    pts[700].v = 260; pts[701].v = 55;
    var out = ui.downsampleEntries(pts, 480);
    assert(out.length <= 520 && out.length < pts.length, out.length);
    assert(out.some(function(e){return e.v===260;}) && out.some(function(e){return e.v===55;}));
    assert.strictEqual(ui.downsampleEntries(pts.slice(0,10), 480).length, 10);
  });

  it('meal-time first prediction: frozen inputs, peak/end/trajectory', function () {
    var at = Date.now() - 100 * 60000;
    var input = { bg: 150, insulin: 9, carbs: 90, icr: 15, isf: 70, diaH: 4, absorbGph: 20, atMs: at };
    var a = ui.mealPrediction(input), b = ui.mealPrediction(input);
    assert.deepStrictEqual(a, b, 'deterministic from meal-time inputs only');
    assert.deepStrictEqual(a.points.map(function (pt) { return pt.min; }), [30, 60, 90, 120]);
    assert.strictEqual(a.end.min, 120);
    assert(a.peak.center >= a.points[0].center && a.peak.low < a.peak.high);
    assert(a.end.low < a.end.center && a.end.center < a.end.high);
    assert.strictEqual(a.bg, 150); assert.strictEqual(a.icr, 15);
    assert.strictEqual(ui.mealPrediction({ bg: 150, insulin: 0, carbs: 0, icr: 15, isf: 70, atMs: at }), null);
    var diff = ui.predictionDifference(a, { center: a.end.center + 25, low: a.end.low + 10, high: a.end.high + 30 });
    assert.strictEqual(diff.center, 25);
  });
  it('selectLatestMeal: latest meal, ignores zeroed duplicate, 6h window', function () {
    var now = Date.now();
    var meal = ui.selectLatestMeal([
      { created_at: new Date(now - 103 * 60000).toISOString(), insulin: 9, carbs: 90, _id: 'a' },
      { created_at: new Date(now - 103 * 60000).toISOString(), insulin: 0, carbs: 0, _id: 'dup' },
      { created_at: new Date(now - 30 * 60000).toISOString(), insulin: 1, carbs: 0, _id: 'corr' }
    ], now, 6);
    assert.strictEqual(meal.insulin, 9); assert.strictEqual(meal.carbs, 90);
    assert.strictEqual(ui.selectLatestMeal([
      { created_at: new Date(now - 7 * 3600000).toISOString(), insulin: 9, carbs: 90 }
    ], now, 6), null);
    assert.strictEqual(ui.selectLatestMeal([], now, 6), null);
  });
  it('bgAtTime: nearest BG at meal for backfill, rejects far readings', function () {
    var at = 100 * 60000;
    var bg = ui.bgAtTime([{ t: at - 3 * 60000, v: 148 }, { t: at + 12 * 60000, v: 170 }], at, 20);
    assert.strictEqual(bg.v, 148); assert.strictEqual(bg.diffMin, -3);
    assert.strictEqual(ui.bgAtTime([{ t: at + 40 * 60000, v: 170 }], at, 20), null);
  });
  it('two predictions UI: at-meal vs live labels, frozen store', function () {
    var html = fs.readFileSync(path.join(root, 'views/newui.html'), 'utf8');
    ['mealPrediction','mealPredPoints','mealPredMeta','predDiff','prediction','predPoints','predMeta'].forEach(function (id) {
      assert(html.includes('id="' + id + '"'), id);
    });
    assert(html.includes('At meal (first)') && html.includes('Live now'));
    assert(html.includes('No meal logged in last 6h'));
    var js = fs.readFileSync(path.join(root, 'static/js/new-ui.js'), 'utf8');
    assert(js.includes('nsMealPredV3') && js.includes('frozenMealPrediction'));
    assert(js.includes('backfilled approx.'));
  });

  it('prediction v3 ensemble: scenarios, eventual, peak/trough timing', function () {
    var now = Date.now();
    var entries = [];
    for (var i = 0; i <= 5; i++) entries.push({ t: now - (25 - i * 5) * 60000, v: 150 + i * 2 });
    var r = ui.predictTrajectory({ model: 'v3', sgv: 160, icr: 15, isf: 70, nowMs: now, entries: entries,
      treatments: [{ t: now - 25 * 60000, insulin: 9, carbs: 90 }] });
    assert.strictEqual(r.model, 'v3-ensemble');
    assert.strictEqual(r.scenarios.length, 7);
    assert(Math.abs(r.scenarios.reduce(function (a, x) { return a + x.weight; }, 0) - 1) < 1e-9);
    assert(r.scenarios.every(function (x) { return isFinite(x.center120) && isFinite(x.eventual); }));
    assert(isFinite(r.eventual) && r.eventualLow <= r.eventual && r.eventual <= r.eventualHigh);
    assert(r.peak.center >= r.trough.center);
    assert([0,15,30,45,60,90,120,180,240,360].includes(r.peak.min));
    assert([0,15,30,45,60,90,120,180,240,360].includes(r.trough.min));
    assert(r.points[6].scenarioLow <= r.points[6].center && r.points[6].center <= r.points[6].scenarioHigh);
    assert(r.adaptation && r.adaptation.sensitivityFactor === 1);
    var v2 = ui.predictTrajectory({ sgv: 160, icr: 15, isf: 70, nowMs: now, entries: entries,
      model: 'v2', treatments: [{ t: now - 25 * 60000, insulin: 9, carbs: 90 }] });
    assert(!v2.scenarios && v2.points.length === 7, 'v2 retained for comparison');
  });
  it('prediction v3 adaptation: learns sensitivity and carb absorption from history', function () {
    var now = 1700000000000, icr = 15, isf = 70;
    var events = [
      { tMin: -300, insulin: 4, carbs: 60 },
      { tMin: -150, insulin: 2, carbs: 0 },
      { tMin: -40, insulin: 6, carbs: 90 }
    ];
    function truth(min) {
      var g = 150;
      events.forEach(function (ev) {
        var age = min - ev.tMin, age0 = -300 - ev.tMin;
        g -= ev.insulin * isf * 1.25 *
          (ui.insulinEffectFraction(age, 4) - ui.insulinEffectFraction(age0, 4));
        g += ev.carbs * (isf / icr) * 1.2 *
          (ui.carbEffectFraction(age, ev.carbs, 30) - ui.carbEffectFraction(age0, ev.carbs, 30));
      });
      return g;
    }
    var entries = [];
    for (var m = -300; m <= 0; m += 5) entries.push({ t: now + m * 60000, v: truth(m) });
    var r = ui.predictTrajectory({ model: 'v3', sgv: truth(0), icr: icr, isf: isf, nowMs: now,
      entries: entries,
      treatments: events.map(function (e) {
        return { t: now + e.tMin * 60000, insulin: e.insulin, carbs: e.carbs };
      }) });
    assert(r.adaptation.sensSamples >= 3, 'sens samples ' + r.adaptation.sensSamples);
    assert(r.adaptation.sensitivityFactor > 1.05,
      'sens learned ' + r.adaptation.sensitivityFactor);
    assert(r.adaptation.carbSamples >= 4, 'carb samples ' + r.adaptation.carbSamples);
    assert(r.adaptation.carbScale > 1.02 || r.adaptation.absorbFactor > 1.08,
      'carb learned scale ' + r.adaptation.carbScale + ' absorb ' + r.adaptation.absorbFactor);
    assert(r.adaptation.sensitivityFactor <= 1.35 && r.adaptation.carbScale <= 1.5,
      'adaptation bounded, profile unchanged');
  });
  it('prediction v3: UAM on unexplained rise, activity lowers trajectory', function () {
    var now = Date.now();
    var rising = [];
    for (var i = 0; i <= 5; i++) rising.push({ t: now - (25 - i * 5) * 60000, v: 130 + i * 7.5 });
    var uam = ui.predictTrajectory({ sgv: 168, icr: 10, isf: 70, nowMs: now,
      entries: rising, treatments: [] });
    assert(uam.deviationPerMin > 0, 'unexplained rise detected as deviation');
    assert(uam.drivers.some(function (d) { return d.label === 'Trend' && d.value > 0; }));
    var flat = [];
    for (var j = 0; j <= 5; j++) flat.push({ t: now - (25 - j * 5) * 60000, v: 150 });
    var base = { sgv: 150, icr: 10, isf: 70, nowMs: now, entries: flat,
      treatments: [{ t: now - 30 * 60000, insulin: 3, carbs: 0 }] };
    var still = ui.predictTrajectory(base);
    var active = ui.predictTrajectory(Object.assign({}, base,
      { activity: [{ t: now - 5 * 60000, steps: 3000, heartrate: 140, activitylevel: 'high' }] }));
    assert(active.activityIntensity > 0.5);
    assert(active.center < still.center, 'activity lowers centre');
    assert(active.drivers.some(function (d) { return d.label === 'Trend' && d.value < 0; }));
    var exercise = ui.predictTrajectory(Object.assign({}, base,
      { treatments: base.treatments.concat([{ t: now - 10 * 60000, insulin: 0, carbs: 0, eventType: 'Exercise' }]) }));
    assert(exercise.activityIntensity > 0.3, 'Exercise treatment counts as activity');
  });

  it('tighter calibrated likely range: centre prominent, not pinned at 40', function () {
    var at = Date.now();
    var meal = ui.mealPrediction({ bg: 137, insulin: 9, carbs: 90, icr: 15,
      isf: 70, diaH: 4, absorbGph: 20, atMs: at });
    assert(meal.end.center > 95 && meal.end.center < 145, 'v4 centre ' + meal.end.center);
    assert(meal.end.low > 40, 'low not pinned at 40: ' + meal.end.low);
    assert(meal.end.low <= 153 && meal.end.high >= 153, 'band covers actual 153');
    assert(meal.end.low < meal.end.center && meal.end.center < meal.end.high);
    assert(meal.peak.center > 150, 'meal peak forms: ' + meal.peak.center);
    var band = ui.predictionBand(100, [
      { center: 80, weight: 0.3 }, { center: 100, weight: 0.4 },
      { center: 130, weight: 0.3 }], 120, { spread: 18, effect: 300 });
    assert.strictEqual(band.q25, 80); assert.strictEqual(band.q75, 130);
    assert(band.high - band.low < 80, 'band width ' + (band.high - band.low));
    var html = fs.readFileSync(path.join(root, 'views/newui.html'), 'utf8');
    assert(html.includes('likely -- · 120m') && html.includes('centre prominent'));
  });

  it('Time in Range below Max/Mean/Low at bottom of graph card', function () {
    var html = fs.readFileSync(path.join(root, 'views/newui.html'), 'utf8');
    var chart = html.indexOf('class="chart-card card"');
    var low = html.indexOf('id="statsText"');
    var tir = html.indexOf('class="tir chart-tir"');
    var footer = html.indexOf('<footer class="foot">');
    assert(chart > -1 && low > chart && tir > low && footer > tir,
      'TIR follows graph stats inside chart card');
    assert.strictEqual((html.match(/id="tirValue"/g) || []).length, 1);
    ['tirRing', 'avgValue', 'gmiValue'].forEach(function (id) {
      assert(html.indexOf('id="' + id + '"') > tir, id + ' stays with TIR');
    });
    assert(!html.includes('class="tir card"'), 'no standalone TIR card');
    var css = fs.readFileSync(path.join(root, 'static/css/new-ui.css'), 'utf8');
    assert(css.includes('.chart-tir{') && css.includes('border-top:1px solid var(--line)'));
  });

  it('prediction sections expandable/collapsible, remembered, accessible', function () {
    var html = fs.readFileSync(path.join(root, 'views/newui.html'), 'utf8');
    ['mealPredToggle', 'livePredToggle'].forEach(function (id) {
      assert(html.includes('id="' + id + '"') && html.includes('aria-expanded="false"'), id);
    });
    assert(html.includes('aria-controls="mealPredDetail"') && html.includes('aria-controls="livePredDetail"'));
    assert(html.includes('id="mealPredDetail" hidden') && html.includes('id="livePredDetail" hidden'));
    assert(html.includes('id="mealPredSummary"') && html.includes('id="livePredSummary"'));
    var js = fs.readFileSync(path.join(root, 'static/js/new-ui.js'), 'utf8');
    assert(js.includes('nsPredExpandV1') && js.includes('applyPredExpand'));
    assert(js.includes("rec.end.center + ' mg/dL'"), 'meal centre prominent');
    assert(js.includes("pred.center + ' mg/dL'"), 'live centre prominent');
    assert(js.includes('likely <b>'), 'likely range secondary');
    var css = fs.readFileSync(path.join(root, 'static/css/new-ui.css'), 'utf8');
    assert(css.includes('.pred-toggle') && css.includes('.pred-detail[hidden]'));
  });

  it('prediction v4 ODE: today meal, model IOB/COB, mismatch fit', function () {
    var at = Date.UTC(2026, 11, 19, 3, 20);
    var meal = ui.mealPrediction({ bg: 137, insulin: 9, carbs: 90, icr: 15,
      isf: 70, absorbGph: 20, atMs: at });
    var actual = { 30: 169, 60: 182, 90: 167, 120: 153 };
    var mae = meal.points.reduce(function (a, pt) {
      return a + Math.abs(pt.center - actual[pt.min]); }, 0) / 4;
    assert(mae < 30, 'v4 meal MAE ' + mae + ' (v3 was 74)');
    assert(meal.trough.center > 65, 'no false deep low trough ' + meal.trough.center);
    var st = ui.treatmentStateV4([{ t: at, insulin: 9, carbs: 90, mealType: 'mixed' }],
      at + 60 * 60000, { icr: 15, isf: 70, absorbGph: 20, insTiming: 1, carbTiming: 1 });
    assert(st.iob > 5 && st.iob < 8.5, 'model IOB ' + st.iob);
    assert(st.cob > 35 && st.cob < 75, 'model COB ' + st.cob);
    var r = ui.predictTrajectory({ sgv: 150, icr: 15, isf: 70, nowMs: at + 3600000,
      treatments: [{ t: at, insulin: 9, carbs: 90, notes: 'breakfast' }] });
    assert.strictEqual(r.model, 'v4-ode-ensemble');
    assert(isFinite(r.iob) && isFinite(r.cob), 'model IOB/COB returned');
    assert(r.adaptation.mismatch > 0.6 && r.adaptation.mismatch < 2.2);
    assert(r.scenarios.length === 27);
  });

  it('Metrics A: one big card 4x3 dividers, taller graph, Loop text', function () {
    var html = fs.readFileSync(path.join(root, 'views/newui.html'), 'utf8');
    assert(html.includes('class="metrics card" id="metrics"'), 'one big metrics card');
    assert(html.includes('new-ui.css?v=42') && html.includes('new-ui.js?v=42'), 'cache v42');
    var css = fs.readFileSync(path.join(root, 'static/css/new-ui.css'), 'utf8');
    assert(css.includes('.metrics{gap:0') && css.includes('.metric:nth-child(-n+4){border-top:none}'));
    assert(css.includes('.metric:nth-child(4n+1){border-left:none}'), 'hairline dividers');
    assert(css.includes('#graph{height:220px}'), 'taller graph from saved space');
    assert.strictEqual(ui.metricText({ label: 'Warning', symbol: '⚠', code: 'warning' }), 'Warning');
    assert.strictEqual(ui.metricText({ display: { label: 'Looping' } }), 'Looping');
    assert.strictEqual(ui.metricText(null, '⚠'), '⚠');
    assert.strictEqual(ui.metricText({ percent: 2.4 }), '2%');
    assert(!String(ui.metricText({})).includes('[object'));
    var js = fs.readFileSync(path.join(root, 'static/js/new-ui.js'), 'utf8');
    assert(js.includes('metricText(p.loop.display'), 'Loop uses metricText');
    ['Min ago','IOB','COB','Basal','CAGE','SAGE','BAGE','DB','Pump','Loop','Uploader','Target']
      .forEach(function (label) { assert(js.includes("['" + label + "'"), label + ' metric kept'); });
  });
  it('v42 whole-UI QA: opaque sheets, page gap, wrap guards, cache v42', function () {
    var css = fs.readFileSync(path.join(root, 'static/css/new-ui.css'), 'utf8');
    assert(css.includes('--sheet:#101826') && css.includes('.sheet,.modal,.auth{background:var(--sheet)}'), 'opaque sheets dark');
    assert(css.includes('html[data-theme=light]{--sheet:#ffffff}'), 'opaque sheets light');
    assert(css.includes('#pageBody{display:grid;gap:10px'), 'stacked page cards separated');
    assert(css.includes('.kv b{flex:0 1 auto;max-width:64%'), 'kv values wrap inside column');
    assert(css.includes('.day-title #dayLabel,.day-sub{overflow:hidden;text-overflow:ellipsis}'), 'day header ellipsizes');
    assert(css.includes('.scrub-tip{max-width:min(230px'), 'scrub tip bounded');
    assert(css.includes('.sheet{max-height:88dvh;overflow-y:auto'), 'menu sheet scrolls');
    var js = fs.readFileSync(path.join(root, 'static/js/new-ui.js'), 'utf8');
    assert(js.includes('tip.offsetWidth / 2'), 'scrub tip clamped by actual width');
    var pages = fs.readFileSync(path.join(root, 'static/js/new-pages.js'), 'utf8');
    assert(!pages.includes('v15') && pages.includes('Groq (admin)'), 'no stale version/AI labels');
  });

});
