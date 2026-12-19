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
  it('balanced meal eventual equals current', function () {
    var r = ui.expectedRange(180, 4, 40, 10, 70, 0);
    assert.strictEqual(r.eventual, 180);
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
  it('routes: / new, /classic rollback, cache v21', function () {
    var app = fs.readFileSync(path.join(root, 'lib/server/app.js'), 'utf8');
    assert(app.includes('"/classic"') && app.includes('newui.html'));
    var html = fs.readFileSync(path.join(root, 'views/newui.html'), 'utf8');
    assert(html.includes('new-ui.css?v=21') && html.includes('new-ui.js?v=21'));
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
