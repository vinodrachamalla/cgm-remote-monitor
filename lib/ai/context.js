'use strict';

// Builds a minimised, identifier-free glucose context from ctx.ddata.
// Defensive throughout: missing/odd data yields a shorter context, never a throw.
function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }

function buildContext(ddata, nowMs) {
  const now = nowMs || Date.now();
  const lines = [];
  try {
    const sgvs = (ddata && Array.isArray(ddata.sgvs) ? ddata.sgvs : [])
      .filter((s) => s && num(s.mgdl) !== null && num(s.mills) !== null)
      .sort((a, b) => a.mills - b.mills);
    if (sgvs.length) {
      const latest = sgvs[sgvs.length - 1];
      const ageMin = Math.max(0, Math.round((now - latest.mills) / 60000));
      lines.push('Latest glucose: ' + latest.mgdl + ' mg/dL, ' + ageMin + ' min ago' +
        (latest.direction ? ', direction ' + latest.direction : '') + '.');
      const sixH = sgvs.filter((s) => s.mills >= now - 6 * 3600000);
      if (sixH.length > 1) {
        const vals = sixH.map((s) => s.mgdl);
        const avg = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
        const inRange = Math.round(100 * vals.filter((v) => v >= 70 && v <= 180).length / vals.length);
        lines.push('Last 6h (' + sixH.length + ' readings): avg ' + avg + ' mg/dL, min ' +
          Math.min.apply(null, vals) + ', max ' + Math.max.apply(null, vals) +
          ', ' + inRange + '% between 70-180 mg/dL.');
      }
    } else {
      lines.push('No recent glucose readings available.');
    }
    const treatments = (ddata && Array.isArray(ddata.treatments) ? ddata.treatments : [])
      .filter((t) => t && num(t.mills) !== null && t.mills >= now - 24 * 3600000)
      .sort((a, b) => b.mills - a.mills)
      .slice(0, 20);
    if (treatments.length) {
      lines.push('Recent treatments (last 24h, newest first):');
      treatments.forEach((t) => {
        const when = new Date(t.mills).toISOString();
        const bits = [];
        if (num(t.carbs) !== null) bits.push(t.carbs + 'g carbs');
        if (num(t.insulin) !== null) bits.push(t.insulin + 'U insulin');
        if (t.eventType) bits.push(String(t.eventType).slice(0, 40));
        if (bits.length) lines.push('- ' + when + ': ' + bits.join(', '));
      });
    }
    const profile = ddata && Array.isArray(ddata.profiles) && ddata.profiles[0];
    const store = profile && profile.store && profile.defaultProfile && profile.store[profile.defaultProfile];
    if (store) {
      const bits = [];
      if (num(store.dia) !== null) bits.push('DIA ' + store.dia + 'h');
      if (Array.isArray(store.carbratio) && store.carbratio.length) {
        bits.push('ICR ' + store.carbratio.map((c) => c.value).join('/'));
      }
      if (Array.isArray(store.sens) && store.sens.length) {
        bits.push('ISF ' + store.sens.map((s) => s.value).join('/'));
      }
      if (Array.isArray(store.target_low) && store.target_low.length &&
          Array.isArray(store.target_high) && store.target_high.length) {
        bits.push('target ' + store.target_low[0].value + '-' + store.target_high[0].value + ' mg/dL');
      }
      if (bits.length) {
        lines.push('Stored profile (may contain placeholders; do not treat as clinician-set): ' + bits.join(', ') + '.');
      }
    }
  } catch (err) {
    lines.push('Glucose context could not be fully built.');
  }
  return lines.join('\n');
}

module.exports = { buildContext };
