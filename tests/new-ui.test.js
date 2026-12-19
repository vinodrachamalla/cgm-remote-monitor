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
    assert(Math.abs(r.eventual - 180) <= 35, 'eventual ' + r.eventual);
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
    assert(p120.high - p120.low > p30.high - p30.low, 'uncertainty widens');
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
  it('routes: / new, /classic rollback, cache v25', function () {
    var app = fs.readFileSync(path.join(root, 'lib/server/app.js'), 'utf8');
    assert(app.includes('"/classic"') && app.includes('newui.html'));
    var html = fs.readFileSync(path.join(root, 'views/newui.html'), 'utf8');
    assert(html.includes('new-ui.css?v=25') && html.includes('new-ui.js?v=25'));
    assert(html.includes('/classic') && html.includes('/profile') && html.includes('/admin'));
  });

  it('graph domain reserves future prediction space only when live', function () {
    var live = ui.graphDomain(0, 3*3600000, 3, true);
    assert(live.plotEnd > live.end && live.futureMs <= 105*60000);
    assert.strictEqual(ui.graphDomain(0, 3*3600000, 3, false).plotEnd, 3*3600000);
  });
  it('adaptive time ticks per range', function () {
    assert.strictEqual(ui.timeTickStep(1), 15*60000);
    assert.strictEqual(ui.timeTickStep(3), 60*60000);
    assert.strictEqual(ui.timeTickStep(24), 6*3600000);
    assert(ui.timeTicks(0, 3*3600000, 3).length >= 3);
  });
  it('scrub info: nearest value, delta, nearby treatments', function () {
    var entries=[{t:0,v:100},{t:5*60000,v:112},{t:10*60000,v:130}];
    var info=ui.scrubInfo(entries,[{created_at:new Date(6*60000).toISOString(),insulin:7,carbs:80}],9*60000);
    assert.strictEqual(info.v,130); assert.strictEqual(info.delta,18);
    assert(info.treatments[0].includes('7U') && info.treatments[0].includes('80g'));
  });
  it('graph UI: segmented ranges, day nav, scrub tip, stat tiles', function () {
    var html=fs.readFileSync(path.join(root,'views/newui.html'),'utf8');
    ['rangeSeg','prevDay','nextDay','liveBtn','scrubTip','statMax','statMean','statLow','daySub'].forEach(function(id){
      assert(html.includes('id="'+id+'"'), id);
    });
    var js=fs.readFileSync(path.join(root,'static/js/new-ui.js'),'utf8');
    assert(js.includes('pointermove') && js.includes('scrubAt') && js.includes('rangeH: 3'));
  });
});
