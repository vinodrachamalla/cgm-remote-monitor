'use strict';
/* Synthetic backtest: truth generated from insulin/carb action curves with
   parameter jitter + deviation + sensor noise. Compares old aggregate
   formula vs prediction v2 at 30/60/90/120 min. Not clinical validation. */
const ui = require('../static/js/new-ui.js');
let seed = 42;
function rnd() { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }
function oldPred(sgv, iob, cob, icr, isf, delta5) {
  const carb = cob * isf / icr, ins = iob * isf;
  return sgv + carb * 0.80 - ins * 0.70 + Math.max(-25, Math.min(25, delta5 * 2));
}
const horizons = [30, 60, 90, 120];
const err = { old: {}, neu: {}, cover: {} };
horizons.forEach(h => { err.old[h] = []; err.neu[h] = []; err.cover[h] = 0; });
for (let trial = 0; trial < 400; trial++) {
  const now = 1700000000000;
  const icr = [10, 15][trial % 2], isf = 70;
  const carbs = 30 + rnd() * 80, insulin = carbs / icr * (0.8 + rnd() * 0.45);
  const age = 10 + rnd() * 80; // minutes since meal/dose
  const start = 110 + rnd() * 90, deviation = (rnd() - 0.5) * 1.2;
  const trueDia = 3.6 + rnd() * 1.2, trueAbsorb = 15 + rnd() * 12;
  function truth(h) {
    const ins = insulin * isf * (ui.insulinEffectFraction(age + h, trueDia) - ui.insulinEffectFraction(age, trueDia));
    const carb = carbs * isf / icr * (ui.carbEffectFraction(age + h, carbs, trueAbsorb) - ui.carbEffectFraction(age, carbs, trueAbsorb));
    return start + carb - ins + deviation * 35 * (1 - Math.exp(-h / 35)) + (rnd() - 0.5) * 8;
  }
  const entries = [];
  for (let m = -25; m <= 0; m += 5) {
    const a = age + m;
    const ins = insulin * isf * (ui.insulinEffectFraction(a, trueDia) - ui.insulinEffectFraction(age, trueDia));
    const carb = carbs * isf / icr * (ui.carbEffectFraction(a, carbs, trueAbsorb) - ui.carbEffectFraction(age, carbs, trueAbsorb));
    entries.push({ t: now + m * 60000, v: start + carb - ins + deviation * m * 0.6 + (rnd() - 0.5) * 4 });
  }
  const iob = insulin * (1 - ui.insulinEffectFraction(age, 4));
  const cob = carbs * (1 - ui.carbEffectFraction(age, carbs, 20));
  const delta5 = entries[entries.length - 1].v - entries[entries.length - 2].v;
  const pred = ui.predictTrajectory({ sgv: start, icr, isf, iob, cob, entries,
    treatments: [{ t: now - age * 60000, insulin, carbs }], nowMs: now });
  horizons.forEach(h => {
    const y = truth(h), pt = pred.points.find(p => p.min === h);
    err.old[h].push(Math.abs(oldPred(start, iob, cob, icr, isf, delta5) - y));
    err.neu[h].push(Math.abs(pt.center - y));
    if (y >= pt.low && y <= pt.high) err.cover[h]++;
  });
}
console.log('horizon  oldMAE  newMAE  rangeCoverage');
horizons.forEach(h => {
  const mae = a => (a.reduce((x, y) => x + y, 0) / a.length).toFixed(1);
  console.log(h + 'm      ' + mae(err.old[h]) + '    ' + mae(err.neu[h]) + '    ' +
    Math.round(100 * err.cover[h] / 400) + '%');
});
