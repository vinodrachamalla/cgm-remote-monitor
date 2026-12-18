'use strict';
const assert = require('assert');
const { windowStats, viewWindow } = require('../static/js/graph-stats');

const H = 3600000, now = Date.UTC(2026, 11, 18, 15, 0, 0);
// Live 3h window
let w = viewWindow(now, 3 * H, 0);
assert.strictEqual(w.end - w.start, 3 * H);
assert.strictEqual(w.end, now);
// Yesterday: same clock window, one day earlier
let y = viewWindow(now, 3 * H, -1);
assert.strictEqual(y.end, now - 86400000);
assert.strictEqual(y.end - y.start, 3 * H);

const entries = [
  { mills: now - 2.5 * H, mgdl: 98, type: 'sgv' },
  { mills: now - 2 * H, mgdl: 236, type: 'sgv' },
  { mills: now - 1 * H, mgdl: 142, type: 'sgv' },
  { mills: now - 4 * H, mgdl: 300, type: 'sgv' },   // outside window
  { mills: now - 1.5 * H, mgdl: 9, type: 'sgv' },   // error code, excluded
  { mills: now - 0.5 * H, mgdl: 500, type: 'mbg' }  // not SGV, excluded
];
let s = windowStats(entries, w.start, w.end);
assert.deepStrictEqual(s, { max: 236, mean: 159, low: 98, n: 3 });
// Empty / no data
assert.strictEqual(windowStats([], w.start, w.end), null);
assert.strictEqual(windowStats(entries, y.start, y.end), null);
// API-shaped rows (date epoch + sgv mapped by caller to mills/mgdl)
s = windowStats([{ mills: y.start + H, mgdl: 120, type: 'sgv' }], y.start, y.end);
assert.deepStrictEqual(s, { max: 120, mean: 120, low: 120, n: 1 });
console.log('graph-stats tests passed', s);
