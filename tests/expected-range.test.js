'use strict';
const assert = require('assert');
const { expectedRange } = require('../static/js/expected-range');

// Breakfast today: SGV 139, 7U logged, ~80g carbs, ICR 15, ISF 70.
// At meal time IOB~7 COB~80: carb +373, insulin -490, eventual ~22 -> clamped band low.
let r = expectedRange(139, 7, 80, 15, 70);
assert(r && r.low >= 40 && r.high > r.low && r.carbEffect === 373 && r.insulinEffect === 490);
// Balanced meal: 60g, 6U, ICR10 ISF70 -> eventual = SGV
r = expectedRange(120, 6, 60, 10, 70);
assert.strictEqual(r.eventual, 120);
assert(r.low < 120 && r.high > 120);
// No IOB/COB -> always-on trend prediction around current
r = expectedRange(120, 0, 0, 10, 70, 0);
assert(r && r.low < 120 && r.high > 120 && r.eventual === 120);
r = expectedRange(120, 0, 0, 10, 70, 5);
assert(r.center > 120);
// Broken profile -> hidden
assert.strictEqual(expectedRange(120, 2, 30, 0, 70), null);
assert.strictEqual(expectedRange(NaN, 2, 30, 10, 70), null);
// Insulin only, high SGV
r = expectedRange(260, 2, 0, 10, 70);
assert.strictEqual(r.eventual, 120);
assert(r.high < 260);
// Band widens with magnitude
const small = expectedRange(150, 1, 10, 10, 70);
const big = expectedRange(150, 6, 60, 10, 70);
assert((big.high - big.low) > (small.high - small.low));
console.log('expected-range tests passed', r);
