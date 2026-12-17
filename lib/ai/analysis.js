'use strict';
// Deterministic glucose-history analysis. No model, no dose advice: numbers
// only, with ICR/correction observations flagged for clinician discussion.
function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
function round(v, d) { const f = Math.pow(10, d || 0); return Math.round(v * f) / f; }

function normalizeSgvs(raw) {
  return (Array.isArray(raw) ? raw : []).map((s) => {
    if (!s) return null;
    const mgdl = num(s.mgdl) !== null ? s.mgdl : num(s.sgv);
    const mills = num(s.mills) !== null ? s.mills : num(s.date);
    return mgdl !== null && mills !== null && mgdl >= 20 && mgdl <= 600 ? { mgdl, mills } : null;
  }).filter(Boolean).sort((a, b) => a.mills - b.mills);
}
function normalizeTreatments(raw) {
  return (Array.isArray(raw) ? raw : []).map((t) => {
    if (!t) return null;
    const mills = num(t.mills) !== null ? t.mills : Date.parse(t.created_at || '');
    if (!isFinite(mills)) return null;
    return { mills, carbs: num(t.carbs), insulin: num(t.insulin),
      eventType: t.eventType ? String(t.eventType).slice(0, 40) : null };
  }).filter(Boolean).sort((a, b) => a.mills - b.mills);
}
function hourInZone(mills, timeZone) {
  try {
    return Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone })
      .format(new Date(mills))) % 24;
  } catch (e) { return new Date(mills).getUTCHours(); }
}
function stats(vals) {
  if (!vals.length) return null;
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  const sd = Math.sqrt(vals.reduce((a, b) => a + Math.pow(b - avg, 2), 0) / vals.length);
  const pct = (fn) => round(100 * vals.filter(fn).length / vals.length, 1);
  return { count: vals.length, avg: round(avg), min: Math.min.apply(null, vals),
    max: Math.max.apply(null, vals), sd: round(sd), cvPercent: avg ? round(100 * sd / avg, 1) : null,
    gmiEstimate: round(3.31 + 0.02392 * avg, 2),
    timeInRange70_180: pct((v) => v >= 70 && v <= 180),
    timeBelow70: pct((v) => v < 70), timeBelow54: pct((v) => v < 54),
    timeAbove180: pct((v) => v > 180), timeAbove250: pct((v) => v > 250) };
}
function episodes(sgvs, test) {
  let count = 0, inEp = false, prev = null;
  sgvs.forEach((s) => {
    if (test(s.mgdl) && (!inEp || (prev !== null && s.mills - prev > 30 * 60000))) count += 1;
    inEp = test(s.mgdl); prev = s.mills;
  });
  return count;
}
function nearest(sgvs, mills, beforeMs, afterMs) {
  let best = null;
  sgvs.forEach((s) => {
    if (s.mills >= mills - beforeMs && s.mills <= mills + afterMs &&
        (!best || Math.abs(s.mills - mills) < Math.abs(best.mills - mills))) best = s;
  });
  return best;
}
function postMeal(sgvs, treatments) {
  return treatments.filter((t) => t.carbs > 0).map((t) => {
    const pre = nearest(sgvs, t.mills, 30 * 60000, 10 * 60000);
    const window = sgvs.filter((s) => s.mills > t.mills && s.mills <= t.mills + 3 * 3600000);
    if (!pre || window.length < 3) return null;
    const peak = window.reduce((a, b) => (b.mgdl > a.mgdl ? b : a));
    const at3h = nearest(sgvs, t.mills + 3 * 3600000, 30 * 60000, 30 * 60000);
    return { at: new Date(t.mills).toISOString(), carbs: t.carbs, insulinLogged: t.insulin,
      preMgdl: pre.mgdl, peakMgdl: peak.mgdl,
      peakAfterMin: round((peak.mills - t.mills) / 60000),
      riseMgdl: peak.mgdl - pre.mgdl, risePer10g: round(10 * (peak.mgdl - pre.mgdl) / t.carbs, 1),
      at3hMgdl: at3h ? at3h.mgdl : null };
  }).filter(Boolean);
}
function bucketOf(mills, tz) {
  const h = hourInZone(mills, tz);
  return h < 6 ? 'overnight' : h < 11 ? 'morning' : h < 16 ? 'midday' : h < 22 ? 'evening' : 'night';
}
function patternObservations(meals, treatments, sgvs, tz) {
  const obs = [];
  const byBucket = {};
  meals.forEach((m) => {
    const b = bucketOf(Date.parse(m.at), tz);
    (byBucket[b] = byBucket[b] || []).push(m);
  });
  Object.keys(byBucket).forEach((b) => {
    const list = byBucket[b];
    if (list.length < 2) return;
    const avgRise = round(list.reduce((a, m) => a + m.riseMgdl, 0) / list.length);
    const avgPeak = round(list.reduce((a, m) => a + m.peakMgdl, 0) / list.length);
    obs.push({ type: 'post-meal', bucket: b, meals: list.length, avgRiseMgdl: avgRise,
      avgPeakMgdl: avgPeak,
      note: 'Observed ' + b + ' post-meal pattern over ' + list.length +
        ' logged meals. For clinician discussion only; no ratio change is suggested.' });
  });
  const corrections = treatments.filter((t) => t.insulin > 0 && !(t.carbs > 0)).map((t) => {
    const pre = nearest(sgvs, t.mills, 15 * 60000, 10 * 60000);
    const at3h = nearest(sgvs, t.mills + 3 * 3600000, 30 * 60000, 30 * 60000);
    return pre && at3h ? { at: new Date(t.mills).toISOString(), insulinLogged: t.insulin,
      preMgdl: pre.mgdl, at3hMgdl: at3h.mgdl, changeMgdl: at3h.mgdl - pre.mgdl } : null;
  }).filter(Boolean);
  if (corrections.length) {
    obs.push({ type: 'correction-observations', count: corrections.length, events: corrections.slice(-10),
      note: 'Observed glucose change 3h after insulin-only logged treatments. ' +
        'Confounded by food, activity and basal; for clinician discussion only.' });
  }
  return obs;
}
function analyse(rawSgvs, rawTreatments, opts) {
  opts = opts || {};
  const now = opts.nowMs || Date.now();
  const windowHours = [24, 168, 336].includes(opts.windowHours) ? opts.windowHours : 24;
  const tz = opts.timeZone || 'Asia/Kolkata';
  const from = now - windowHours * 3600000;
  const sgvs = normalizeSgvs(rawSgvs).filter((s) => s.mills >= from && s.mills <= now);
  const treatments = normalizeTreatments(rawTreatments).filter((t) => t.mills >= from - 3 * 3600000 && t.mills <= now);
  const vals = sgvs.map((s) => s.mgdl);
  const overnight = sgvs.filter((s) => hourInZone(s.mills, tz) < 6).map((s) => s.mgdl);
  const meals = postMeal(sgvs, treatments.filter((t) => t.mills >= from));
  const expected = windowHours * 12; // 5-min cadence reference; VitaTok may be 1-min
  return {
    windowHours, timeZone: tz, from: new Date(from).toISOString(), to: new Date(now).toISOString(),
    disclaimer: 'Descriptive analysis only. Not a diagnosis and not insulin-dose advice.',
    coverage: { readings: sgvs.length,
      note: sgvs.length ? 'Span ' + round((sgvs[sgvs.length - 1].mills - sgvs[0].mills) / 3600000, 1) +
        'h; percentages use readings present, so gaps can bias them (5-min reference would be ~' + expected + ').'
        : 'No readings in window.' },
    glucose: stats(vals),
    hypoEpisodesBelow70: episodes(sgvs, (v) => v < 70),
    hyperEpisodesAbove180: episodes(sgvs, (v) => v > 180),
    overnight00_06: stats(overnight),
    postMealExcursions: meals.slice(-30),
    patternObservations: patternObservations(meals, treatments, sgvs, tz)
  };
}
module.exports = { analyse, normalizeSgvs, normalizeTreatments, stats };
