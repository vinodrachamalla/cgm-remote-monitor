'use strict';
// Deterministic short-horizon trend projection: damped linear regression on
// the last 30 minutes. A projection, not a treatment tool.
const { normalizeSgvs } = require('./analysis');
function round(v) { return Math.round(v); }
function predict(rawSgvs, opts) {
  opts = opts || {};
  const now = opts.nowMs || Date.now();
  const sgvs = normalizeSgvs(rawSgvs).filter((s) => s.mills >= now - 45 * 60000 && s.mills <= now);
  const disclaimer = 'Trend projection only — not for treatment decisions. ' +
    'Food, insulin, activity and sensor error can change the path quickly; ' +
    'your CGM app and clinician plan remain the treatment source.';
  if (sgvs.length < 4) return { available: false, reason: 'Not enough recent readings', disclaimer };
  const latest = sgvs[sgvs.length - 1];
  if (now - latest.mills > 15 * 60000) {
    return { available: false, reason: 'Latest reading is stale', latestMgdl: latest.mgdl,
      ageMin: round((now - latest.mills) / 60000), disclaimer };
  }
  const pts = sgvs.filter((s) => s.mills >= latest.mills - 30 * 60000);
  const t0 = pts[0].mills;
  const xs = pts.map((s) => (s.mills - t0) / 60000);
  const ys = pts.map((s) => s.mgdl);
  const n = xs.length, mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, den = 0;
  xs.forEach((x, i) => { num += (x - mx) * (ys[i] - my); den += Math.pow(x - mx, 2); });
  let slope = den ? num / den : 0; // mg/dL per minute
  slope = Math.max(-3, Math.min(3, slope));
  const resid = ys.map((y, i) => y - (my + slope * (xs[i] - mx)));
  const sd = Math.sqrt(resid.reduce((a, b) => a + b * b, 0) / n);
  const tau = 45; // damping time constant, minutes
  const horizons = [30, 60, 120].map((min) => {
    const delta = slope * tau * (1 - Math.exp(-min / tau));
    const centre = latest.mgdl + delta;
    const half = Math.max(10, 1.5 * sd + 0.35 * min + Math.abs(slope) * min * 0.25);
    return { minutes: min, projectedMgdl: round(centre),
      lowMgdl: round(Math.max(20, centre - half)), highMgdl: round(centre + half),
      uncertaintyPlusMinus: round(half) };
  });
  return { available: true, latestMgdl: latest.mgdl,
    ageMin: round((now - latest.mills) / 60000),
    slopeMgdlPerMin: Math.round(slope * 100) / 100,
    basedOnReadings: pts.length, horizons, disclaimer,
    drivers: ['recent glucose slope (damped)', 'recent variability for uncertainty'] };
}
module.exports = { predict };
