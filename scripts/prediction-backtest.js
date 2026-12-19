'use strict';
/* Backtest v4 vs v3. Truth is an independent ODE simulator (different
   kernels: lognormal insulin action, Weibull carb appearance, glucose-
   dependent disposal, endogenous drift, sensor noise), NOT the v4
   gamma kernels. Also reports 2026-12-19 validation meal.
   Synthetic + one real meal: not clinical validation. */
const ui = require('../static/js/new-ui.js');
let seed = 20261219;
function rnd() { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }
function lognormPdf(x, mu, sigma) {
  return x <= 0 ? 0 : Math.exp(-Math.pow(Math.log(x) - mu, 2) / (2 * sigma * sigma)) /
    (x * sigma * Math.sqrt(2 * Math.PI));
}
function weibullPdf(x, k, lam) {
  return x <= 0 ? 0 : (k / lam) * Math.pow(x / lam, k - 1) * Math.exp(-Math.pow(x / lam, k));
}
const horizons = [30, 60, 90, 120];
const err = { v3: {}, v4: {}, cover3: {}, cover4: {}, width3: {}, width4: {} };
horizons.forEach(h => { err.v3[h] = []; err.v4[h] = []; err.cover3[h] = 0;
  err.cover4[h] = 0; err.width3[h] = []; err.width4[h] = []; });
const mealErr = [];
for (let trial = 0; trial < 300; trial++) {
  const now = 1700000000000;
  const icr = [10, 15][trial % 2], isf = 70;
  const trueMismatch = Math.exp((rnd() - 0.35) * 0.9);
  const trueEffect = 0.5 + rnd() * 0.45;
  const insMu = Math.log(62 + rnd() * 45), insSigma = 0.42 + rnd() * 0.2;
  const carbLam = 65 + rnd() * 70, slowFrac = 0.15 + rnd() * 0.4;
  const drift = (rnd() - 0.5) * 0.14;
  const gb = 102 + rnd() * 30, kge = 0.0015 + rnd() * 0.004;
  const uamGrams = rnd() < 0.22 ? 12 + rnd() * 22 : 0;
  const activity = rnd() < 0.22 ? 0.4 + rnd() * 0.6 : 0;
  const priorCarbs = 40 + rnd() * 50, curCarbs = 30 + rnd() * 80;
  const curAge = 10 + rnd() * 70;
  const events = [
    { tMin: -300, insulin: priorCarbs / icr * (0.85 + rnd() * 0.3), carbs: priorCarbs },
    { tMin: -150, insulin: 1 + rnd() * 2, carbs: 0 },
    { tMin: -curAge, insulin: curCarbs / icr * (0.8 + rnd() * 0.45), carbs: curCarbs }
  ];
  if (uamGrams) events.push({ tMin: -25, insulin: 0, carbs: uamGrams, hidden: true });
  let g = 125 + rnd() * 55;
  const truth = {};
  for (let min = -300; min <= 180; min += 5) {
    truth[min] = g;
    let carbRate = 0, insRate = 0;
    events.forEach(ev => {
      const age = min - ev.tMin;
      if (ev.carbs) carbRate += ev.carbs * (isf / icr) *
        ((1 - slowFrac) * weibullPdf(age, 1.7, carbLam) +
         slowFrac * weibullPdf(age, 1.9, carbLam * 2.4));
      if (ev.insulin) insRate += ev.insulin * isf * lognormPdf(age - 8, insMu, insSigma);
    });
    let dG = trueEffect * (carbRate * Math.sqrt(trueMismatch) -
      insRate / Math.sqrt(trueMismatch) * Math.pow(Math.max(g, 40) / 140, 0.5)) -
      kge * (g - gb) + drift;
    if (activity && min > -20) dG -= activity * 0.5 * Math.exp(-(min + 20) / 80);
    g = Math.max(38, Math.min(420, g + dG * 5));
  }
  const entries = [];
  for (let m = -300; m <= 0; m += 5) {
    entries.push({ t: now + m * 60000, v: truth[m] + (rnd() - 0.5) * 6 });
  }
  const treatments = events.filter(e => !e.hidden)
    .map(e => ({ t: now + e.tMin * 60000, insulin: e.insulin, carbs: e.carbs }));
  const sgv = entries[entries.length - 1].v;
  const input = { sgv, icr, isf, entries, treatments, nowMs: now,
    activity: activity ? [{ t: now - 10 * 60000, intensity: activity }] : [] };
  const p3 = ui.predictTrajectory(Object.assign({ model: 'v3' }, input));
  const p4 = ui.predictTrajectory(input);
  horizons.forEach(h => {
    const y = Math.max(40, Math.min(400, truth[h] + (rnd() - 0.5) * 6));
    const a = p3.points.find(p => p.min === h), b = p4.points.find(p => p.min === h);
    err.v3[h].push(Math.abs(a.center - y)); err.v4[h].push(Math.abs(b.center - y));
    if (y >= a.low && y <= a.high) err.cover3[h]++;
    if (y >= b.low && y <= b.high) err.cover4[h]++;
    err.width3[h].push(a.high - a.low); err.width4[h].push(b.high - b.low);
  });
  const mealAt = now - curAge * 60000;
  const mealBg = entries.reduce((a, e) =>
    Math.abs(e.t - mealAt) < Math.abs(a.t - mealAt) ? e : a, entries[0]).v;
  const meal = ui.mealPrediction({ bg: mealBg, insulin: events[2].insulin,
    carbs: curCarbs, icr, isf, atMs: mealAt,
    contextTreatments: treatments.slice(0, 2), entries });
  if (meal) mealErr.push(Math.abs(meal.end.center - truth[Math.round((120 - curAge) / 5) * 5]));
}
const avg = a => (a.reduce((x, y) => x + y, 0) / a.length).toFixed(1);
console.log('Independent-truth synthetic backtest (300 trials)');
console.log('horizon  v3MAE  v4MAE  v3cover  v4cover  v3width  v4width');
horizons.forEach(h => {
  console.log(h + 'm      ' + avg(err.v3[h]) + '   ' + avg(err.v4[h]) + '   ' +
    Math.round(100 * err.cover3[h] / 300) + '%      ' +
    Math.round(100 * err.cover4[h] / 300) + '%      ' +
    avg(err.width3[h]) + '     ' + avg(err.width4[h]));
});
console.log('at-meal 120m MAE v4 ' + avg(mealErr) + ' (n=' + mealErr.length + ')');
const at = Date.UTC(2026, 11, 19, 3, 20);
const actual = { 30: 169, 60: 182, 90: 167, 120: 153 };
const meal4 = ui.mealPrediction({ bg: 137, insulin: 9, carbs: 90, icr: 15,
  isf: 70, absorbGph: 20, atMs: at });
const meal3 = ui.predictTrajectory({ model: 'v3', sgv: 137, icr: 15, isf: 70,
  nowMs: at, treatments: [{ t: at, insulin: 9, carbs: 90 }] });
console.log('2026-12-19 meal: actual ' + JSON.stringify(actual) + ' trough ~109');
console.log(' v4 centres ' + meal4.points.map(p => p.min + 'm:' + p.center).join(' ') +
  ' peak ' + meal4.peak.center + '@' + meal4.peak.min + 'm trough ' +
  meal4.trough.center + '@' + meal4.trough.min + 'm');
console.log(' v3 centres ' + meal3.points.filter(p => actual[p.min])
  .map(p => p.min + 'm:' + p.center).join(' '));
const mae = pts => avg(pts.filter(p => actual[p.min])
  .map(p => Math.abs(p.center - actual[p.min])));
console.log(' meal MAE v3 ' + mae(meal3.points) + ' v4 ' + mae(meal4.points));
