'use strict';
/* Synthetic backtest v3 ensemble vs v2. Truth: same insulin/carb curve
   family (so not clinical validation) but with per-trial true sensitivity,
   carb scale/absorption, DIA, drift/deviation process, occasional
   unannounced meal (UAM) and activity. History (-5h..0) is given to both
   models; only v3 adapts sensitivity/carb parameters from it. */
const ui = require('../static/js/new-ui.js');
let seed = 20261219;
function rnd() { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }
const horizons = [30, 60, 90, 120];
const err = { v2: {}, v3: {}, cover2: {}, cover3: {}, width2: {}, width3: {} };
const mealErr = [], mealCover = { n: 0 }, mealWidth = [];
horizons.forEach(h => { err.v2[h] = []; err.v3[h] = []; err.cover2[h] = 0; err.cover3[h] = 0; err.width2[h] = []; err.width3[h] = []; });

for (let trial = 0; trial < 400; trial++) {
  const now = 1700000000000;
  const icr = [10, 15][trial % 2], isf = 70;
  const trueSens = 0.8 + rnd() * 0.45;          // autosens-like truth
  const trueCarbScale = 0.8 + rnd() * 0.45;     // bioavailability / ICR mismatch
  const trueAbsorb = 13 + rnd() * 17;           // g/h
  const trueDia = 3.5 + rnd() * 1.3;
  const drift = (rnd() - 0.5) * 0.12;           // mg/dL/min endogenous
  const devAmp = (rnd() - 0.5) * 0.7, devPhase = rnd() * 6.28;
  const uamGrams = rnd() < 0.25 ? 15 + rnd() * 20 : 0;
  const activity = rnd() < 0.25 ? 0.5 + rnd() * 0.5 : 0;

  const priorCarbs = 40 + rnd() * 50;
  const curCarbs = 30 + rnd() * 80;
  const curAge = 10 + rnd() * 70;
  const events = [
    { tMin: -300, insulin: priorCarbs / icr * (0.85 + rnd() * 0.3), carbs: priorCarbs },
    { tMin: -150, insulin: 1 + rnd() * 2, carbs: 0 },
    { tMin: -curAge, insulin: curCarbs / icr * (0.8 + rnd() * 0.45), carbs: curCarbs }
  ];
  if (uamGrams) events.push({ tMin: -25, insulin: 0, carbs: uamGrams, hidden: true });
  const start = 130 + rnd() * 60; // at -300m
  function truthAt(min) { // min relative to now, -300..120
    let g = start + drift * (min + 300);
    events.forEach(ev => {
      const age = min - ev.tMin, age0 = -300 - ev.tMin;
      if (ev.insulin) g -= ev.insulin * isf * trueSens *
        (ui.insulinEffectFraction(age, trueDia) - ui.insulinEffectFraction(age0, trueDia));
      if (ev.carbs) g += ev.carbs * (isf / icr) * trueCarbScale *
        (ui.carbEffectFraction(age, ev.carbs, trueAbsorb) - ui.carbEffectFraction(age0, ev.carbs, trueAbsorb));
    });
    g += devAmp * 30 * Math.sin(min / 55 + devPhase);
    if (activity) { // started 20m ago, continues, decays after 90m
      const actAge = min + 20;
      if (actAge > 0) g -= activity * 34 * (1 - Math.exp(-Math.min(actAge, 110) / 50));
    }
    if (g < 55) g = 55 - (55 - g) * 0.35;   // counter-regulation / bounds
    if (g > 320) g = 320 + (g - 320) * 0.5;
    return Math.max(40, Math.min(400, g));
  }
  const entries = [];
  for (let m = -300; m <= 0; m += 5) {
    entries.push({ t: now + m * 60000, v: truthAt(m) + (rnd() - 0.5) * 5 });
  }
  const treatments = events.filter(e => !e.hidden)
    .map(e => ({ t: now + e.tMin * 60000, insulin: e.insulin, carbs: e.carbs }));
  const sgv = entries[entries.length - 1].v;
  const input = { sgv, icr, isf, entries, treatments, nowMs: now,
    activity: activity ? [{ t: now - 10 * 60000, intensity: activity }] : [] };
  const p2 = ui.predictTrajectoryV2(input);
  const p3 = ui.predictTrajectory(input);
  /* Frozen at-meal prediction for the current meal, judged at meal+120m. */
  const mealAt = now - curAge * 60000;
  const mealBg = entries.reduce((a, e) =>
    Math.abs(e.t - mealAt) < Math.abs(a.t - mealAt) ? e : a, entries[0]).v;
  const meal = ui.mealPrediction({ bg: mealBg, insulin: events[2].insulin,
    carbs: curCarbs, icr, isf, atMs: mealAt,
    contextTreatments: treatments.slice(0, 2), entries });
  if (meal) {
    const yMeal = Math.max(40, Math.min(400,
      truthAt(120 - curAge) + (rnd() - 0.5) * 6));
    mealErr.push(Math.abs(meal.end.center - yMeal));
    if (yMeal >= meal.end.low && yMeal <= meal.end.high) mealCover.n++;
    mealWidth.push(meal.end.high - meal.end.low);
  }
  horizons.forEach(h => {
    /* CGM-censored truth: sensor floor/ceiling 40/400, so a band
       reaching 40 covers a true value at/below the floor. */
    const y = Math.max(40, Math.min(400, truthAt(h) + (rnd() - 0.5) * 6));
    const a = p2.points.find(p => p.min === h), b = p3.points.find(p => p.min === h);
    err.v2[h].push(Math.abs(a.center - y)); err.v3[h].push(Math.abs(b.center - y));
    if (y >= a.low && y <= a.high) err.cover2[h]++;
    if (y >= b.low && y <= b.high) err.cover3[h]++;
    err.width2[h].push(a.high - a.low); err.width3[h].push(b.high - b.low);
  });
}
console.log('horizon  v2MAE  v3MAE  v2cover  v3cover  v2width  v3width');
horizons.forEach(h => {
  const mae = a => (a.reduce((x, y) => x + y, 0) / a.length).toFixed(1);
  console.log(h + 'm      ' + mae(err.v2[h]) + '   ' + mae(err.v3[h]) + '   ' +
    Math.round(100 * err.cover2[h] / 400) + '%      ' + Math.round(100 * err.cover3[h] / 400) + '%      ' +
    mae(err.width2[h]) + '     ' + mae(err.width3[h]));
});

const avg = a => (a.reduce((x, y) => x + y, 0) / a.length).toFixed(1);
console.log('at-meal 120m MAE ' + avg(mealErr) + ' cover ' +
  Math.round(100 * mealCover.n / mealErr.length) + '% width ' + avg(mealWidth) +
  ' (n=' + mealErr.length + ')');
