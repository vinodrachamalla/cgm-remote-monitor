'use strict';
/* Expected glucose range ~90-120 min ahead (around Fiasp peak action),
   from current SGV + remaining carb effect - remaining insulin effect.
   Estimate only: not treatment or dose advice. CGM app stays source. */
(function () {
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  /* Pure model, unit-tested in tests/expected-range.test.js.
     carbEffect = COB * ISF/ICR (mg/dL still to rise)
     insulinEffect = IOB * ISF (mg/dL still to fall)
     By 90-120 min only a fraction of each remaining effect has landed:
     Fiasp (DIA ~4h) ~60-80% of remaining action, carbs ~65-85% absorbed.
     Low end = more insulin / less carb landed; high end = reverse.
     Band widens with effect magnitude (carb-count and sensitivity error). */
  function expectedRange(sgv, iob, cob, icr, isf, delta5, bias) {
    if (![sgv, iob, cob, icr, isf].every(isFinite) || icr <= 0 || isf <= 0) return null;
    /* Always predict: with no IOB/COB this is current + damped trend. */
    var carbEffect = Math.max(0, cob) * isf / icr;
    var insulinEffect = Math.max(0, iob) * isf;
    var eventual = sgv + carbEffect - insulinEffect;
    /* Real-time momentum: current 5-min delta, damped (IOB/COB already
       explain part of the trend, so weight is small and capped). */
    var momentum = isFinite(delta5) ? clamp(delta5 * 2, -25, 25) : 0;
    /* By ~90-120m: ~80% of remaining carbs absorbed, ~70% of remaining
       Fiasp action landed. Calibration bias learned on-device, capped. */
    var center = sgv + carbEffect * 0.80 - insulinEffect * 0.70 + momentum +
      clamp(isFinite(bias) ? bias : 0, -30, 30);
    var halfBand = clamp(15 + 0.12 * Math.max(carbEffect, insulinEffect), 15, 48);
    return {
      low: Math.round(clamp(center - halfBand, 40, 400)),
      high: Math.round(clamp(center + halfBand, 40, 400)),
      center: Math.round(clamp(center, 40, 400)),
      eventual: Math.round(clamp(eventual, 40, 400)),
      carbEffect: Math.round(carbEffect),
      insulinEffect: Math.round(insulinEffect),
      momentum: Math.round(momentum)
    };
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { expectedRange: expectedRange };
    return;
  }

  var el = null;
  function ensureEl() {
    if (el && document.body.contains(el)) return el;
    var host = document.querySelector('.bgStatus .minorPills') ||
               document.querySelector('.bgStatus');
    if (!host) return null;
    el = document.createElement('div');
    el.id = 'expectedRange';
    el.className = 'expected-range';
    el.setAttribute('role', 'status');
    host.parentNode.insertBefore(el, host.nextSibling);
    return el;
  }
  function num(v) { var n = parseFloat(v); return isFinite(n) ? n : NaN; }

  function update() {
    var node = ensureEl();
    if (!node) return;
    var client = window.Nightscout && window.Nightscout.client;
    var sgv = client && client.latestSGV ? num(client.latestSGV.mgdl) : NaN;
    var ageMin = client && client.latestSGV && client.latestSGV.mills
      ? (Date.now() - client.latestSGV.mills) / 60000 : 999;
    var props = client && client.sbx && client.sbx.properties;
    var iob = props && props.iob ? num(props.iob.iob) : NaN;
    var cob = props && props.cob ? num(props.cob.cob) : NaN;
    var profile = client && client.profilefunctions;
    var icr = profile ? num(profile.getCarbRatio(Date.now())) : NaN;
    var isf = profile ? num(profile.getSensitivity(Date.now())) : NaN;
    var delta5 = props && props.delta ? num(props.delta.scaled) : NaN;
    var cal = calibration(sgv);
    var r = (ageMin <= 15) ? expectedRange(sgv, iob || 0, cob || 0, icr, isf, delta5, cal.bias) : null;
    if (r) recordPrediction(r);
    node.hidden = false;
    if (!r) {
      node.textContent = 'Expected ~90–120m: -- mg/dL';
      node.title = 'Estimate only, not treatment/dose advice. Waiting for a fresh reading.';
      return;
    }
    node.textContent = 'Expected ~90–120m: ' + r.low + '–' + r.high + ' mg/dL';
    node.title = 'Estimate only, not treatment/dose advice. Eventual ~' + r.eventual +
      ' mg/dL (carbs +' + r.carbEffect + ', insulin −' + r.insulinEffect +
      ' from IOB ' + (iob || 0).toFixed(2) + 'U, COB ' + Math.round(cob || 0) +
      'g, ICR ' + icr + ', ISF ' + isf + ', trend ' + r.momentum + ', calibrated on ' + cal.n + ' past predictions). Updates every new reading.';
  }
  /* Self-calibration: store a prediction every 15 min in localStorage;
     when its 90-120m horizon arrives, compare with actual SGV and learn
     a capped median bias. No data leaves the phone. */
  var KEY = 'nsExpectedRangeCal';
  function loadCal() {
    try { return JSON.parse(localStorage.getItem(KEY)) || { pending: [], errors: [] }; }
    catch (e) { return { pending: [], errors: [] }; }
  }
  function calibration(sgv) {
    var cal = loadCal(); var now = Date.now(); var changed = false;
    cal.pending = cal.pending.filter(function (p) {
      var age = (now - p.t) / 60000;
      if (age >= 90 && age <= 150 && isFinite(sgv)) {
        cal.errors.push(sgv - p.center); changed = true; return false;
      }
      return age < 150;
    });
    cal.errors = cal.errors.slice(-30);
    if (changed) { try { localStorage.setItem(KEY, JSON.stringify(cal)); } catch (e) { void e; } }
    if (cal.errors.length < 5) return { bias: 0, n: cal.errors.length };
    var sorted = cal.errors.slice().sort(function (a, b) { return a - b; });
    return { bias: sorted[Math.floor(sorted.length / 2)], n: cal.errors.length };
  }
  function recordPrediction(r) {
    var cal = loadCal(); var now = Date.now();
    var last = cal.pending[cal.pending.length - 1];
    if (last && now - last.t < 15 * 60000) return;
    cal.pending.push({ t: now, center: r.center });
    cal.pending = cal.pending.slice(-20);
    try { localStorage.setItem(KEY, JSON.stringify(cal)); } catch (e) { void e; }
  }
  /* Real-time: recompute every 5s AND immediately when the displayed BG
     changes (new SGV/treatment via websocket), so it never goes stale. */
  setInterval(update, 5000);
  var bgEl = document.querySelector('.currentBG');
  if (bgEl && window.MutationObserver) {
    new MutationObserver(update).observe(bgEl, { childList: true, characterData: true, subtree: true });
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) update(); });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', update);
  } else { update(); }
})();
