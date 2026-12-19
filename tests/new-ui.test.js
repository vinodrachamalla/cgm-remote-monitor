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
  it('routes: / new, /classic rollback, cache v19', function () {
    var app = fs.readFileSync(path.join(root, 'lib/server/app.js'), 'utf8');
    assert(app.includes('"/classic"') && app.includes('newui.html'));
    var html = fs.readFileSync(path.join(root, 'views/newui.html'), 'utf8');
    assert(html.includes('new-ui.css?v=19') && html.includes('new-ui.js?v=19'));
    assert(html.includes('/classic') && html.includes('/profile') && html.includes('/admin'));
  });
});
