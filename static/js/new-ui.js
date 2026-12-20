'use strict';
/* Nightscout New UI (from scratch, v14).
   Standalone dashboard: no upstream DOM/plugins. Auth reuses the classic
   UI's stored credential: localStorage 'apisecrethash' sent as api-secret
   header, or ?token= exchanged via /api/v1/status.json for a JWT Bearer.
   Data: entries + treatments + profile + /api/v2/properties, polled.
   Estimate/display only: no dose advice. VitaTok stays treatment source. */
(function () {
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  /* Prediction v3 (display only, no control/dose advice): MPC-style
     multi-scenario ensemble adapted from Loop/OpenAPS/AAPS/CamAPS ideas.
     v2 below is retained verbatim as the comparison model. v3 adds
     autosens-like sensitivity adaptation, carb absorption/scale adaptation,
     UAM + activity terms, scenario bands, eventual BG and peak/trough
     timing. Each dose/meal is integrated over its own age, so only the
     effect still to come in the horizon is counted. */
  function logGamma(z) {
    var c = [0.9999999999998099, 676.5203681218851, -1259.1392167224028,
      771.3234287776531, -176.6150291621406, 12.507343278686905,
      -0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7];
    if (z < 0.5) return Math.log(Math.PI) - Math.log(Math.sin(Math.PI * z)) - logGamma(1 - z);
    z -= 1; var x = c[0];
    for (var i = 1; i < 9; i++) x += c[i] / (z + i);
    var t = z + 7.5;
    return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
  }
  var gammaCache = {};
  function gammaCdf(x, k, theta) {
    if (x <= 0) return 0;
    var cacheKey = k + '|' + Math.round(theta * 10) + '|' + Math.round(x * 2);
    if (gammaCache[cacheKey] != null) return gammaCache[cacheKey];
    /* numeric integration of gamma pdf (Simpson, deterministic) */
    var n = 120, h = x / n, sum = 0;
    function pdf(t) {
      if (t <= 0) return 0;
      return Math.exp((k - 1) * Math.log(t) - t / theta - k * Math.log(theta) -
        logGamma(k));
    }
    for (var i = 0; i <= n; i++) {
      var w = (i === 0 || i === n) ? 1 : (i % 2 ? 4 : 2);
      sum += w * pdf(i * h);
    }
    var out = clamp(sum * h / 3, 0, 1);
    if (Object.keys(gammaCache).length > 6000) gammaCache = {};
    gammaCache[cacheKey] = out;
    return out;
  }
  /* Fiasp: onset ~15-20m, peak effect ~90-120m, profile DIA (default 4h)
     is the modelling horizon. Gamma k=2.2, theta=DIA/3.2 -> peak ~1.5h
     at DIA 4h; renormalised so 100% of effect lands by DIA. */
  function insulinEffectFraction(ageMin, diaH) {
    var dia = clamp(isFinite(diaH) && diaH > 0 ? diaH : 4, 2, 8) * 60;
    if (ageMin <= 0) return 0; if (ageMin >= dia) return 1;
    var theta = dia / 3.2;
    return clamp(gammaCdf(ageMin, 2.2, theta) / gammaCdf(dia, 2.2, theta), 0, 1);
  }
  /* Carbs: bilinear/gamma absorption, peak ~45-60m; duration scales with
     meal size at profile absorption rate (default 20 g/h), 1.5-5h. */
  function carbDurationMin(grams, absorbGph) {
    var rate = isFinite(absorbGph) && absorbGph > 0 ? absorbGph : 20;
    return clamp((grams / rate) * 60, 90, 300);
  }
  function carbEffectFraction(ageMin, grams, absorbGph) {
    var dur = carbDurationMin(grams, absorbGph);
    if (ageMin <= 0) return 0; if (ageMin >= dur) return 1;
    var theta = dur / 3.4;
    return clamp(gammaCdf(ageMin, 2.0, theta) / gammaCdf(dur, 2.0, theta), 0, 1);
  }
  function robustSlope(entries, nowMs) {
    var pts = (entries || []).filter(function (e) {
      return e && e.t <= nowMs && e.t >= nowMs - 25 * 60000 && e.v > 39 && e.v <= 400;
    });
    if (pts.length < 3) return null;
    var sw = 0, sx = 0, sy = 0;
    pts.forEach(function (e) {
      var x = (e.t - nowMs) / 60000, w = Math.exp(x / 18); /* recent weighs more */
      sw += w; sx += w * x; sy += w * e.v;
    });
    var mx = sx / sw, my = sy / sw, num = 0, den = 0, resid = 0;
    pts.forEach(function (e) {
      var x = (e.t - nowMs) / 60000, w = Math.exp(x / 18);
      num += w * (x - mx) * (e.v - my); den += w * (x - mx) * (x - mx);
    });
    var slope = den ? num / den : 0;
    pts.forEach(function (e) {
      var x = (e.t - nowMs) / 60000;
      resid += Math.pow(e.v - (my + slope * (x - mx)), 2);
    });
    return { slope: clamp(slope, -3.5, 3.5), sd: Math.sqrt(resid / pts.length), n: pts.length };
  }
  function medianBias(errors) {
    var v = (errors || []).filter(isFinite).slice(-20).sort(function (a, b) { return a - b; });
    if (v.length < 4) return 0;
    var m = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
    return clamp(m, -25, 25);
  }

  /* Calibrated likely-range band (~70% target, not an 80-90% envelope).
     Backtest errors are asymmetric: downside misses are compressed by
     physiology/sensor floor, upside misses (late carbs/UAM) run longer,
     so low/high offsets differ. Width scales with weighted scenario
     IQR/MAD/spread and effect size, with small floors -- the old
     1.15-sigma band double-counted spread + effect-size terms and
     pinned the low end at 40 (e.g. 40-113). Soft display bounds
     compress extremes instead of hard-clamping at 40. */
  function displayBound(v) {
    if (v < 55) return Math.max(40, 55 - (55 - v) * 0.8);
    if (v > 320) return Math.min(400, 320 + (v - 320) * 0.65);
    return clamp(v, 40, 400);
  }
  function baseBandOffsets(h) {
    var pts = [[0, 6, 6], [15, 10, 18], [30, 14, 26], [45, 15, 32],
      [60, 16, 38], [90, 18, 44], [120, 20, 46], [180, 22, 50],
      [240, 24, 53], [360, 26, 56]];
    if (h <= 0) return { low: 6, high: 6 };
    for (var i = 1; i < pts.length; i++) {
      if (h <= pts[i][0]) {
        var f = (h - pts[i - 1][0]) / (pts[i][0] - pts[i - 1][0]);
        return { low: pts[i - 1][1] + f * (pts[i][1] - pts[i - 1][1]),
          high: pts[i - 1][2] + f * (pts[i][2] - pts[i - 1][2]) };
      }
    }
    return { low: 26, high: 56 };
  }
  function weightedQuantilePairs(pairs, q) {
    var sorted = pairs.slice().sort(function (a, b) { return a.v - b.v; });
    var acc = 0;
    for (var i = 0; i < sorted.length; i++) {
      acc += sorted[i].w;
      if (acc >= q) return sorted[i].v;
    }
    return sorted.length ? sorted[sorted.length - 1].v : NaN;
  }
  function predictionBand(center, vals, h, unc) {
    unc = unc || {};
    var pairs = (vals || []).map(function (r) {
      return { v: r.center, w: r.weight || 0 };
    }).filter(function (r) { return isFinite(r.v) && r.w > 0; });
    if (!pairs.length) pairs = [{ v: center, w: 1 }];
    var q25 = weightedQuantilePairs(pairs, 0.25);
    var q50 = weightedQuantilePairs(pairs, 0.5);
    var q75 = weightedQuantilePairs(pairs, 0.75);
    var mad = weightedQuantilePairs(pairs.map(function (r) {
      return { v: Math.abs(r.v - q50), w: r.w };
    }), 0.5);
    var iqr = Math.max(0, q75 - q25);
    if (h === 0) {
      return { low: Math.round(displayBound(center - 5)),
        high: Math.round(displayBound(center + 5)),
        q25: Math.round(q25), q50: Math.round(q50), q75: Math.round(q75),
        iqr: Math.round(iqr), mad: Math.round(mad), scale: 1 };
    }
    var base = baseBandOffsets(h);
    var scale = clamp(0.78 + 0.005 * (unc.spread || 0) + 0.003 * iqr +
      0.0002 * (unc.effect || 0) + 0.01 * Math.min(unc.staleMin || 0, 15) +
      (unc.assumed ? 0.07 : 0) + (unc.noSlope ? 0.04 : 0) +
      Math.min(0.06, (unc.sensorSd || 0) * 0.004) +
      Math.min(0.08, (unc.residualRmse || 0) * 0.04), 0.68, 1.3);
    var lowDist = Math.min(12 + 0.055 * h,
      Math.max(base.low * scale, (center - q25) * 0.8, mad * 0.85));
    var highDist = Math.min(28 + 0.3 * h,
      Math.max(base.high * scale, (q75 - center) * 0.8, mad * 0.85));
    return { low: Math.round(displayBound(center - lowDist)),
      high: Math.round(displayBound(center + highDist)),
      q25: Math.round(q25), q50: Math.round(q50), q75: Math.round(q75),
      iqr: Math.round(iqr), mad: Math.round(mad),
      scale: Math.round(scale * 100) / 100 };
  }
  function predictTrajectoryV2(input) {
    input = input || {};
    var sgv = input.sgv, icr = input.icr, isf = input.isf;
    if (![sgv, icr, isf].every(isFinite) || icr <= 0 || isf <= 0) return null;
    var now = input.nowMs || Date.now(), diaH = input.diaH || 4;
    var treatments = (input.treatments || []).map(function (tr) {
      var t = tr.t != null ? tr.t : new Date(tr.created_at).getTime();
      return { t: t, insulin: Math.max(0, +tr.insulin || 0), carbs: Math.max(0, +tr.carbs || 0) };
    }).filter(function (tr) { return isFinite(tr.t) && tr.t <= now && (tr.insulin > 0 || tr.carbs > 0); });
    var hasIns = treatments.some(function (tr) { return tr.insulin > 0 && now - tr.t < diaH * 3600000; });
    var hasCarb = treatments.some(function (tr) { return tr.carbs > 0 && now - tr.t < 5 * 3600000; });
    /* Fallbacks when only aggregate IOB/COB are known: synthesise one dose/
       meal whose remaining amount matches IOB/COB at an assumed age. */
    if (!hasIns && input.iob > 0) {
      var ageI = 60, remI = 1 - insulinEffectFraction(ageI, diaH);
      treatments.push({ t: now - ageI * 60000, insulin: input.iob / Math.max(0.15, remI), carbs: 0, assumed: true });
    }
    if (!hasCarb && input.cob > 0) {
      var ageC = 45, grams0 = Math.max(input.cob, 20);
      var remC = 1 - carbEffectFraction(ageC, grams0, input.absorbGph);
      treatments.push({ t: now - ageC * 60000, insulin: 0, carbs: input.cob / Math.max(0.15, remC), assumed: true });
    }
    function effectsAt(hMin) {
      var ins = 0, carb = 0, insRate = 0, carbRate = 0;
      treatments.forEach(function (tr) {
        var age = (now - tr.t) / 60000;
        if (tr.insulin > 0) {
          ins += tr.insulin * isf *
            (insulinEffectFraction(age + hMin, diaH) - insulinEffectFraction(age, diaH));
          if (hMin === 0) insRate += tr.insulin * isf *
            (insulinEffectFraction(age + 5, diaH) - insulinEffectFraction(age, diaH)) / 5;
        }
        if (tr.carbs > 0) {
          carb += tr.carbs * (isf / icr) *
            (carbEffectFraction(age + hMin, tr.carbs, input.absorbGph) -
             carbEffectFraction(age, tr.carbs, input.absorbGph));
          if (hMin === 0) carbRate += tr.carbs * (isf / icr) *
            (carbEffectFraction(age + 5, tr.carbs, input.absorbGph) -
             carbEffectFraction(age, tr.carbs, input.absorbGph)) / 5;
        }
      });
      return { ins: ins, carb: carb, insRate: insRate, carbRate: carbRate };
    }
    var nowFx = effectsAt(0);
    var rs = robustSlope(input.entries, now);
    var observed = rs ? rs.slope : (isFinite(input.delta5) ? input.delta5 / 5 : 0);
    /* Deviation = observed trend minus trend insulin/carbs already explain
       (oref BGI/deviation, Loop momentum+retrospective correction). */
    var deviation = clamp(observed - (nowFx.carbRate - nowFx.insRate), -1.4, 1.4);
    var bias = clamp(isFinite(input.bias) ? input.bias : 0, -25, 25);
    var staleMin = isFinite(input.ageMin) ? Math.max(0, input.ageMin) : 0;
    var assumed = treatments.some(function (tr) { return tr.assumed; });
    var points = [0, 15, 30, 45, 60, 90, 120].map(function (h) {
      var fx = effectsAt(h);
      var momentum = clamp(deviation * 35 * (1 - Math.exp(-h / 35)), -45, 45);
      var calib = bias * Math.min(1, h / 60);
      var center = sgv + fx.carb - fx.ins + momentum + calib;
      /* Soft physiology bound: compress extremes instead of hard cliff. */
      if (center < 55) center = 55 - (55 - center) * 0.35;
      if (center > 320) center = 320 + (center - 320) * 0.5;
      var band = predictionBand(center, [{ center: center, weight: 1 }], h, {
        spread: 0.1 * (fx.ins + fx.carb) + 0.3 * Math.abs(momentum),
        effect: fx.ins + fx.carb, staleMin: staleMin, assumed: assumed,
        noSlope: !rs, sensorSd: rs ? rs.sd : 0 });
      return { min: h, center: Math.round(clamp(center, 40, 400)),
        low: band.low, high: band.high,
        insulin: Math.round(-fx.ins), carbs: Math.round(fx.carb),
        momentum: Math.round(momentum), calibration: Math.round(calib) };
    });
    var p120 = points[points.length - 1];
    var eventualFx = effectsAt(360);
    var score = 100 - staleMin * 4 - (assumed ? 18 : 0) - (!rs ? 15 : 0) -
      ((Math.abs(p120.insulin) + Math.abs(p120.carbs)) > 250 ? 20 : 0);
    var drivers = [
      { label: 'Insulin', value: p120.insulin },
      { label: 'Carbs', value: p120.carbs },
      { label: 'Trend', value: p120.momentum }
    ].filter(function (d) { return d.value !== 0; })
     .sort(function (a, b) { return Math.abs(b.value) - Math.abs(a.value); });
    return { low: p120.low, high: p120.high, center: p120.center,
      eventual: Math.round(clamp(sgv + eventualFx.carb - eventualFx.ins +
        clamp(deviation * 35, -45, 45) + bias, 40, 400)),
      points: points, drivers: drivers,
      confidence: score >= 78 ? 'High' : score >= 55 ? 'Medium' : 'Low',
      deviationPerMin: Math.round(deviation * 100) / 100, bias: Math.round(bias) };
  }

  /* ---------- Prediction v3: MPC-style scenario ensemble ----------
     Prediction-only adaptation of hybrid closed-loop ideas:
     Loop (insulin/carb/momentum/retrospective effects), oref/AAPS
     (deviation vs BGI, UAM line, autosens), CamAPS (adaptive MPC,
     learned sensitivity/carb bioavailability), Control-IQ/Omnipod
     (short-horizon scenario thinking). No insulin is recommended or
     controlled; profile ICR/ISF/DIA are never changed. */
  function softBound(center) {
    if (center < 55) center = 55 - (55 - center) * 0.35;
    if (center > 320) center = 320 + (center - 320) * 0.5;
    return clamp(center, 40, 400);
  }
  function normalizeTreatments(input, now, diaH) {
    var treatments = (input.treatments || []).map(function (tr) {
      var t = tr.t != null ? tr.t : (isFinite(tr.mills) ? tr.mills : new Date(tr.created_at).getTime());
      return { t: t, insulin: Math.max(0, +tr.insulin || 0), carbs: Math.max(0, +tr.carbs || 0),
        eventType: tr.eventType || '', duration: +tr.duration || 0 };
    }).filter(function (tr) { return isFinite(tr.t) && tr.t <= now + 5 * 60000; });
    var hasIns = treatments.some(function (tr) { return tr.insulin > 0 && now - tr.t < diaH * 3600000; });
    var hasCarb = treatments.some(function (tr) { return tr.carbs > 0 && now - tr.t < 5 * 3600000; });
    if (!hasIns && input.iob > 0) {
      var ageI = 60, remI = 1 - insulinEffectFraction(ageI, diaH);
      treatments.push({ t: now - ageI * 60000, insulin: input.iob / Math.max(0.15, remI), carbs: 0, assumed: true });
    }
    if (!hasCarb && input.cob > 0) {
      var ageC = 45, grams0 = Math.max(input.cob, 20);
      var remC = 1 - carbEffectFraction(ageC, grams0, input.absorbGph);
      treatments.push({ t: now - ageC * 60000, insulin: 0, carbs: input.cob / Math.max(0.15, remC), assumed: true });
    }
    return treatments;
  }
  function effectAmounts(treatments, atMs, hMin, p) {
    /* Glucose effect still to come between atMs and atMs+hMin. */
    var ins = 0, carb = 0;
    treatments.forEach(function (tr) {
      var age = (atMs - tr.t) / 60000;
      if (age < -5) return;
      if (tr.insulin > 0) ins += tr.insulin * p.isf * p.sens *
        (insulinEffectFraction(age + hMin, p.diaH * p.diaFactor) -
         insulinEffectFraction(age, p.diaH * p.diaFactor));
      if (tr.carbs > 0) {
        var absorb = (p.absorbGph || 20) * p.absorbFactor;
        carb += tr.carbs * (p.isf / p.icr) * p.carbScale *
          (carbEffectFraction(age + hMin, tr.carbs, absorb) -
           carbEffectFraction(age, tr.carbs, absorb));
      }
    });
    return { ins: ins, carb: carb };
  }
  function effectRates(treatments, atMs, p) {
    var a = effectAmounts(treatments, atMs - 2500 * 60, 5, p);
    return { insRate: a.ins / 5, carbRate: a.carb / 5 };
  }
  function cleanEntries(entries, now) {
    return (entries || []).filter(function (e) {
      return e && isFinite(e.t) && e.t <= now + 60000 && e.v > 39 && e.v <= 400;
    }).slice().sort(function (a, b) { return a.t - b.t; });
  }
  function entryNear(entries, t, tolMin) {
    var e = nearestEntry(entries, t);
    return e && Math.abs(e.t - t) <= (tolMin || 4) * 60000 ? e : null;
  }
  /* Weighted ridge fit y = a*x + b with priors a0/b0 (autosens-style:
     shrink hard toward profile when evidence is thin). Robust second
     pass downweights large residuals (UAM/sensor artefacts). */
  function ridgeFit(rows, a0, b0, priorA, priorB) {
    if (!rows.length) return null;
    function solve(weights) {
      var sxx = priorA, sx = 0, s1 = priorB, sxy = priorA * a0, sy = priorB * b0;
      rows.forEach(function (r, i) {
        var w = r.w * weights[i];
        sxx += w * r.x * r.x; sx += w * r.x; s1 += w;
        sxy += w * r.x * r.y; sy += w * r.y;
      });
      var det = sxx * s1 - sx * sx;
      if (Math.abs(det) < 1e-9) return { a: a0, b: b0 };
      return { a: (sxy * s1 - sx * sy) / det, b: (sxx * sy - sx * sxy) / det };
    }
    var weights = rows.map(function () { return 1; });
    var fit = solve(weights);
    weights = rows.map(function (r) {
      var resid = r.y - (fit.a * r.x + fit.b);
      return 1 / (1 + Math.pow(resid / 0.7, 2));
    });
    fit = solve(weights);
    var sse = 0, sw = 0;
    rows.forEach(function (r, i) {
      var resid = r.y - (fit.a * r.x + fit.b);
      sse += r.w * weights[i] * resid * resid; sw += r.w * weights[i];
    });
    return { a: fit.a, b: fit.b, rmse: Math.sqrt(sse / Math.max(sw, 1e-9)), weight: sw };
  }
  function adaptParameters(input, treatments, entries, now, base) {
    var out = { sens: 1, carbScale: 1, absorbFactor: 1, sensSamples: 0,
      carbSamples: 0, drift: 0, residualRmse: null };
    if (isFinite(input.sensitivityFactor)) out.sens = clamp(input.sensitivityFactor, 0.6, 1.5);
    if (isFinite(input.carbScale)) out.carbScale = clamp(input.carbScale, 0.5, 1.8);
    if (isFinite(input.absorbFactor)) out.absorbFactor = clamp(input.absorbFactor, 0.4, 2.2);
    if (input.noAdapt || entries.length < 12) return out;
    /* 15-min slope intervals over the last 8h vs model-expected slope. */
    var intervals = [];
    for (var back = 15; back <= 480; back += 15) {
      var t1 = now - (back - 15) * 60000, t0 = now - back * 60000;
      var e1 = entryNear(entries, t1), e0 = entryNear(entries, t0);
      if (!e1 || !e0 || e1.t <= e0.t) continue;
      var slope = (e1.v - e0.v) / ((e1.t - e0.t) / 60000);
      if (Math.abs(slope) > 3) continue;
      var mid = (e0.t + e1.t) / 2;
      var rates = effectRates(treatments, mid, base);
      var recentMeal = treatments.some(function (tr) {
        return tr.carbs > 0 && mid - tr.t > -15 * 60000 && mid - tr.t < 180 * 60000;
      });
      intervals.push({ slope: slope, insRate: rates.insRate, carbRate: rates.carbRate,
        mid: mid, carbActive: recentMeal || rates.carbRate > 0.05,
        w: Math.exp(-back / 300) });
    }
    if (!isFinite(input.sensitivityFactor)) {
      /* Autosens-like: non-meal intervals, observed slope vs insulin
         activity (BGI). Intercept absorbs endogenous drift/no basal. */
      var sensRows = intervals.filter(function (r) {
        return !r.carbActive && r.insRate > 0.08;
      }).map(function (r) { return { x: -r.insRate, y: r.slope, w: r.w }; });
      var sensFit = ridgeFit(sensRows, 1, 0, 0.35, 2.5);
      if (sensFit && sensRows.length >= 3) {
        var shrinkS = sensRows.length / (sensRows.length + 6);
        out.sens = clamp(1 + (sensFit.a - 1) * shrinkS, 0.7, 1.35);
        out.drift = clamp(sensFit.b * shrinkS, -0.35, 0.35);
        out.sensSamples = sensRows.length;
        out.residualRmse = sensFit.rmse;
      }
    }
    if (!isFinite(input.carbScale) || !isFinite(input.absorbFactor)) {
      /* Carb adaptation: grid over absorption speed, fit bioavailability
         scale at each speed, prior-penalised (CamAPS-style learning of
         carb bioavailability, heavily shrunk). */
      var carbIntervals = intervals.filter(function (r) { return r.carbActive; });
      if (carbIntervals.length >= 4) {
        var best = null;
        [0.55, 0.75, 1, 1.35, 1.8].forEach(function (factor) {
          var p = { icr: base.icr, isf: base.isf, diaH: base.diaH, diaFactor: 1,
            sens: out.sens, carbScale: 1, absorbGph: base.absorbGph, absorbFactor: factor };
          var rows = carbIntervals.map(function (r) {
            var rates = effectRates(treatments, r.mid, p);
            return { x: rates.carbRate, y: r.slope + out.sens * rates.insRate - out.drift, w: r.w };
          }).filter(function (r) { return r.x > 0.03; });
          var fit = ridgeFit(rows, 1, 0, 0.5, 3);
          if (!fit || rows.length < 4) return;
          var score = fit.rmse + 0.06 * Math.abs(Math.log(factor)) +
            0.05 * Math.abs(fit.a - 1);
          if (!best || score < best.score) best = { factor: factor, fit: fit, score: score, n: rows.length };
        });
        if (best) {
          var shrinkC = best.n / (best.n + 8);
          if (!isFinite(input.carbScale)) {
            out.carbScale = clamp(1 + (best.fit.a - 1) * shrinkC, 0.65, 1.5);
          }
          if (!isFinite(input.absorbFactor)) {
            out.absorbFactor = clamp(Math.exp(Math.log(best.factor) * shrinkC), 0.6, 1.7);
          }
          out.carbSamples = best.n;
          out.residualRmse = out.residualRmse == null ? best.fit.rmse :
            Math.max(out.residualRmse, best.fit.rmse);
        }
      }
    }
    return out;
  }
  function activityIntensity(input, treatments, now) {
    var level = 0;
    var a = input.activity;
    function fromRecord(r) {
      var v = 0, t = r.t != null ? r.t : (isFinite(r.mills) ? r.mills :
        new Date(r.created_at || r.timestamp).getTime());
      if (!isFinite(t) || now - t > 60 * 60000 || t > now + 5 * 60000) return 0;
      var decay = Math.exp(-Math.max(0, now - t) / (45 * 60000));
      if (isFinite(r.intensity)) v = Math.max(v, clamp(r.intensity, 0, 1));
      if (isFinite(r.steps)) v = Math.max(v, clamp(r.steps / 3000, 0, 1));
      if (isFinite(r.heartrate)) v = Math.max(v, clamp((r.heartrate - 95) / 55, 0, 1));
      var lvl = String(r.activitylevel || r.level || '').toLowerCase();
      if (/high|run|vigorous/.test(lvl)) v = Math.max(v, 0.85);
      else if (/moderate|walk|medium/.test(lvl)) v = Math.max(v, 0.5);
      else if (/low|light/.test(lvl)) v = Math.max(v, 0.25);
      return v * decay;
    }
    if (Array.isArray(a)) a.forEach(function (r) { level = Math.max(level, fromRecord(r || {})); });
    else if (a && typeof a === 'object') level = Math.max(level, fromRecord(a));
    else if (isFinite(a)) level = clamp(a, 0, 1);
    treatments.forEach(function (tr) {
      if (/exercise/i.test(tr.eventType || '') && now - tr.t < 90 * 60000 && tr.t <= now) {
        level = Math.max(level, 0.6 * Math.exp(-Math.max(0, now - tr.t) / (60 * 60000)));
      }
    });
    return clamp(level, 0, 1);
  }
  function predictTrajectoryV3(input) {
    input = input || {};
    if (input.model === 'v2') return predictTrajectoryV2(input);
    var sgv = input.sgv, icr = input.icr, isf = input.isf;
    if (![sgv, icr, isf].every(isFinite) || icr <= 0 || isf <= 0) return null;
    var now = input.nowMs || Date.now(), diaH = input.diaH || 4;
    var treatments = normalizeTreatments(input, now, diaH);
    var entries = cleanEntries(input.entries, now);
    var base = { icr: icr, isf: isf, diaH: diaH, diaFactor: 1, sens: 1,
      carbScale: 1, absorbGph: input.absorbGph || 20, absorbFactor: 1 };
    var adapted = adaptParameters(input, treatments, entries, now, base);
    base.sens = adapted.sens; base.carbScale = adapted.carbScale;
    base.absorbFactor = adapted.absorbFactor;
    var nowRates = effectRates(treatments, now, base);
    var rs = robustSlope(entries, now);
    var observed = rs ? rs.slope : (isFinite(input.delta5) ? input.delta5 / 5 : 0);
    var expectedRate = nowRates.carbRate - nowRates.insRate + adapted.drift;
    var deviation = clamp(observed - expectedRate, -1.6, 1.6);
    /* Split unexplained deviation: positive + little COB explained ->
       UAM (unannounced meal / late absorption, longer tail); the rest is
       Loop-style retrospective correction/momentum (faster decay). */
    var cobNow = isFinite(input.cob) ? input.cob : treatments.reduce(function (a, tr) {
      var age = (now - tr.t) / 60000;
      return a + (tr.carbs > 0 ? tr.carbs * (1 - carbEffectFraction(age, tr.carbs,
        base.absorbGph * base.absorbFactor)) : 0);
    }, 0);
    var uamRate = 0;
    if (deviation > 0.3 && (cobNow < 25 || nowRates.carbRate < 0.2 || deviation > 0.85)) {
      uamRate = Math.min(deviation * 0.65, 1.0);
    }
    var retroRate = deviation - uamRate;
    var activity = activityIntensity(input, treatments, now);
    var bias = clamp(isFinite(input.bias) ? input.bias : 0, -25, 25);
    var staleMin = isFinite(input.ageMin) ? Math.max(0, input.ageMin) : 0;
    var assumed = treatments.some(function (tr) { return tr.assumed; });
    /* Scenario ensemble: parameter/disturbance uncertainty, MPC-style.
       Weights are prior plausibility, not probabilities of dosing. */
    var scenarios = [
      { label: 'Base', weight: 0.34, sens: 1, diaFactor: 1, carbScale: 1, absorbFactor: 1, dev: 1, uam: 1, activity: 1 },
      { label: 'More sensitive', weight: 0.12, sens: 1.1, diaFactor: 0.94, carbScale: 0.96, absorbFactor: 1.1, dev: 0.85, uam: 0.85, activity: 1.2 },
      { label: 'More resistant', weight: 0.12, sens: 0.9, diaFactor: 1.06, carbScale: 1.04, absorbFactor: 0.9, dev: 1.05, uam: 1.05, activity: 0.8 },
      { label: 'Fast carbs', weight: 0.12, sens: 0.98, diaFactor: 1, carbScale: 1.04, absorbFactor: 1.35, dev: 0.9, uam: 0.9, activity: 1 },
      { label: 'Slow/long carbs', weight: 0.12, sens: 1, diaFactor: 1.03, carbScale: 1.07, absorbFactor: 0.68, dev: 1, uam: 1.2, activity: 1 },
      { label: 'UAM persists', weight: 0.09, sens: 0.94, diaFactor: 1, carbScale: 1.05, absorbFactor: 0.9, dev: 1.5, uam: 1.7, activity: 0.8 },
      { label: 'Deviation fades', weight: 0.09, sens: 1.04, diaFactor: 0.97, carbScale: 0.97, absorbFactor: 1.05, dev: 0.25, uam: 0.3, activity: 0.7 }
    ];
    function scenarioAt(sc, h) {
      var p = { icr: icr, isf: isf, diaH: diaH, diaFactor: sc.diaFactor,
        sens: base.sens * sc.sens, carbScale: base.carbScale * sc.carbScale,
        absorbGph: base.absorbGph, absorbFactor: base.absorbFactor * sc.absorbFactor };
      var fx = effectAmounts(treatments, now, h, p);
      var retro = clamp(retroRate * sc.dev * 35 * (1 - Math.exp(-h / 35)), -50, 50);
      var uam = clamp(uamRate * sc.uam * 75 * (1 - Math.exp(-h / 75)), 0, 75);
      var driftFx = adapted.drift * 90 * (1 - Math.exp(-h / 90));
      var actFx = -activity * sc.activity *
        Math.min(48, 26 + 0.16 * fx.ins) * (1 - Math.exp(-h / 50));
      /* Activity already partly visible in deviation: halve overlap. */
      if (retro < 0) actFx *= 0.55;
      var calib = bias * Math.min(1, h / 60) * (sc.label === 'Deviation fades' ? 0.5 : 1);
      var raw = sgv + fx.carb - fx.ins + retro + uam + driftFx + actFx + calib;
      return { center: softBound(raw), insulin: -fx.ins, carbs: fx.carb,
        trend: retro, uam: uam, activity: actFx, calibration: calib };
    }
    var horizons = [0, 15, 30, 45, 60, 90, 120, 180, 240, 360];
    var extended = horizons.map(function (h) {
      var vals = scenarios.map(function (sc) {
        var r = scenarioAt(sc, h); r.weight = sc.weight; r.label = sc.label; return r;
      });
      var center = vals.reduce(function (a, r) { return a + r.weight * r.center; }, 0);
      var spread = Math.sqrt(vals.reduce(function (a, r) {
        return a + r.weight * Math.pow(r.center - center, 2);
      }, 0));
      var comp = {};
      ['insulin', 'carbs', 'trend', 'uam', 'activity', 'calibration'].forEach(function (k) {
        comp[k] = vals.reduce(function (a, r) { return a + r.weight * r[k]; }, 0);
      });
      var band = predictionBand(center, vals, h, { spread: spread,
        effect: Math.abs(comp.insulin) + Math.abs(comp.carbs),
        staleMin: staleMin, assumed: assumed, noSlope: !rs,
        sensorSd: rs ? rs.sd : 0, residualRmse: adapted.residualRmse || 0 });
      return { min: h, center: Math.round(clamp(center, 40, 400)),
        low: band.low, high: band.high,
        q25: band.q25, q50: band.q50, q75: band.q75,
        iqr: band.iqr, mad: band.mad, bandScale: band.scale,
        insulin: Math.round(comp.insulin), carbs: Math.round(comp.carbs),
        momentum: Math.round(comp.trend + comp.uam), trend: Math.round(comp.trend),
        uam: Math.round(comp.uam), activity: Math.round(comp.activity),
        calibration: Math.round(comp.calibration),
        scenarioLow: Math.round(Math.min.apply(null, vals.map(function (r) { return r.center; }))),
        scenarioHigh: Math.round(Math.max.apply(null, vals.map(function (r) { return r.center; }))),
        spread: Math.round(spread) };
    });
    var points = extended.filter(function (pt) { return pt.min <= 120; });
    var p120 = points[points.length - 1];
    var eventualPt = extended[extended.length - 1];
    var peak = extended.reduce(function (a, pt) { return pt.center > a.center ? pt : a; }, extended[0]);
    var trough = extended.reduce(function (a, pt) { return pt.center < a.center ? pt : a; }, extended[0]);
    var drivers = [
      { label: 'Insulin', value: p120.insulin },
      { label: 'Carbs', value: p120.carbs },
      { label: 'Trend', value: p120.trend },
      { label: 'UAM', value: p120.uam },
      { label: 'Activity', value: p120.activity },
      { label: 'Calibration', value: p120.calibration }
    ].filter(function (d) { return d.value !== 0; })
     .sort(function (a, b) { return Math.abs(b.value) - Math.abs(a.value); });
    var score = 100 - staleMin * 4 - (assumed ? 18 : 0) - (!rs ? 15 : 0) -
      Math.min(22, p120.spread * 0.35) - (uamRate > 0.3 ? 10 : 0) -
      (activity > 0.5 ? 6 : 0) -
      ((Math.abs(p120.insulin) + Math.abs(p120.carbs)) > 300 ? 14 : 0) +
      Math.min(8, (adapted.sensSamples + adapted.carbSamples) * 0.4);
    return { model: 'v3-ensemble', low: p120.low, high: p120.high, center: p120.center,
      eventual: eventualPt.center, eventualLow: eventualPt.low, eventualHigh: eventualPt.high,
      peak: { min: peak.min, center: peak.center, low: peak.low, high: peak.high },
      trough: { min: trough.min, center: trough.center, low: trough.low, high: trough.high },
      points: points, extendedPoints: extended, drivers: drivers,
      confidence: score >= 78 ? 'High' : score >= 55 ? 'Medium' : 'Low',
      confidenceScore: Math.round(clamp(score, 0, 100)),
      deviationPerMin: Math.round(deviation * 100) / 100,
      uamPerMin: Math.round(uamRate * 100) / 100,
      activityIntensity: Math.round(activity * 100) / 100,
      bias: Math.round(bias),
      adaptation: { sensitivityFactor: Math.round(adapted.sens * 100) / 100,
        carbScale: Math.round(adapted.carbScale * 100) / 100,
        absorbFactor: Math.round(adapted.absorbFactor * 100) / 100,
        effectiveAbsorbGph: Math.round(base.absorbGph * adapted.absorbFactor),
        sensSamples: adapted.sensSamples, carbSamples: adapted.carbSamples,
        driftPerMin: Math.round(adapted.drift * 1000) / 1000 },
      scenarios: scenarios.map(function (sc) {
        return { label: sc.label, weight: sc.weight,
          center120: Math.round(scenarioAt(sc, 120).center),
          eventual: Math.round(scenarioAt(sc, 360).center) };
      }) };
  }

  /* ---------- Prediction v4: physiological ODE ensemble ----------
     Audit of v3 found structural errors (docs/prediction-algorithm.md):
     insulin and carb CDFs had almost identical timing, so no meal peak
     could form; DIA 4h truncated Fiasp's 5-7h PD tail; linear
     ISF/ICR effect sums ignored glucose-dependent disposal and
     endogenous production; sensitivity and carb scale were adapted
     separately although only their ratio is identifiable from meals;
     displayed IOB/COB came from Nightscout's different curves.
     v4 simulates dG/dt in 5-min steps:
       carb appearance (two-phase: fast + fat/protein slow tail)
       - insulin action (delayed gamma PD kernel, peak ~95m, tail to 6h)
         scaled by glucose-dependent disposal
       - glucose effectiveness toward an equilibrium + fitted drift
       + decaying unexplained deviation / UAM + activity.
     One mismatch factor m (carb effect / insulin effect ratio) is
     fitted from recent residuals with a prior; sens=1/sqrt(m),
     carbScale=sqrt(m). A deterministic scenario ensemble over m,
     insulin timing and carb timing gives centre + likely band.
     Display only: no dose advice, profile never changed. */
  function gammaPdf(x, k, theta) {
    if (x <= 0) return 0;
    return Math.exp((k - 1) * Math.log(x) - x / theta -
      k * Math.log(theta) - logGamma(k));
  }
  function mealTypeOf(tr) {
    var txt = ((tr && tr.notes) || '') + ' ' + ((tr && tr.eventType) || '');
    if (/juice|glucose|dextro|sweet|idli|dosa|rice|ponganalu|paniyaram/i.test(txt)) return 'fast';
    if (/biryani|paratha|fried|paneer|pizza|burger|fat|protein|meat|egg/i.test(txt)) return 'slow';
    return 'mixed';
  }
  function insulinPdfV4(ageMin, timing) {
    /* Fiasp PD: first effect ~16-20m, peak GIR 91-133m by dose,
       return to baseline 5-7h (FDA label). Delay 12m, gamma peak
       (k-1)*theta = 1.3*55 = 72m + delay = ~84m activity peak;
       scenarios shift timing x0.82 / x1.22. */
    var scale = timing || 1;
    return gammaPdf((ageMin - 12) / scale, 2.4, 45) / scale;
  }
  function carbPdfV4(ageMin, grams, absorbGph, timing, mealType) {
    /* Two-phase appearance: fast starch phase + slow fat/protein/
       fibre tail (late rise 3-5h). Profile absorbGph (default 20)
       scales speed around the mixed-meal prior; meal size stretches
       the slow phase (gastric emptying is not linear in grams). */
    var speed = clamp((absorbGph || 20) / 20, 0.55, 1.8) * (timing || 1);
    var sizeStretch = clamp(Math.pow(Math.max(grams, 10) / 60, 0.25), 0.8, 1.35);
    var fastFrac = mealType === 'fast' ? 0.84 : mealType === 'slow' ? 0.42 : 0.66;
    var fast = gammaPdf((ageMin - 4) * speed, 2.4, 26) * speed;
    var slow = gammaPdf((ageMin - 18) * speed / sizeStretch, 2.4, 78) *
      speed / sizeStretch;
    return fastFrac * fast + (1 - fastFrac) * slow;
  }
  function kernelCdf(pdfFn, ageMin) {
    if (ageMin <= 0) return 0;
    var n = Math.max(12, Math.min(240, Math.ceil(ageMin / 2))), h = ageMin / n, sum = 0;
    for (var i = 0; i <= n; i++) {
      var w = (i === 0 || i === n) ? 1 : (i % 2 ? 4 : 2);
      sum += w * pdfFn(i * h);
    }
    return clamp(sum * h / 3, 0, 1);
  }
  function normalizeTreatmentsV4(input, now) {
    return (input.treatments || []).map(function (tr) {
      return { t: treatmentTime(tr), insulin: Math.max(0, +tr.insulin || 0),
        carbs: Math.max(0, +tr.carbs || 0), eventType: tr.eventType || '',
        notes: tr.notes || '', mealType: mealTypeOf(tr) };
    }).filter(function (tr) {
      return isFinite(tr.t) && tr.t <= now + 5 * 60000 && now - tr.t < 8 * 3600000;
    });
  }
  /* Model-consistent IOB/COB + instantaneous rates (mg/dL/min). */
  function treatmentStateV4(treatments, atMs, p, ratesOnly) {
    var iob = 0, cob = 0, insRate = 0, carbRate = 0;
    (treatments || []).forEach(function (tr) {
      var age = (atMs - tr.t) / 60000;
      if (age < -5 || age > 480) return;
      if (tr.insulin > 0) {
        if (!ratesOnly) iob += tr.insulin * (1 - kernelCdf(function (t) { return insulinPdfV4(t, p.insTiming); }, age));
        insRate += tr.insulin * p.isf * insulinPdfV4(age, p.insTiming);
      }
      if (tr.carbs > 0) {
        if (!ratesOnly) cob += tr.carbs * (1 - kernelCdf(function (t) {
          return carbPdfV4(t, tr.carbs, p.absorbGph, p.carbTiming, tr.mealType);
        }, age));
        carbRate += tr.carbs * (p.isf / p.icr) *
          carbPdfV4(age, tr.carbs, p.absorbGph, p.carbTiming, tr.mealType);
      }
    });
    return { iob: iob, cob: cob, insRate: insRate, carbRate: carbRate };
  }
  /* Fit the single identifiable mismatch factor m + drift from 15-min
     slope residuals over the last 8h. Prior: log m centred at log(1.28)
     (profile ICR/ISF imply stronger insulin than observed on the
     validation meal; wide sigma so data can override), drift ~0. */
  function fitMismatchV4(treatments, entries, now, base) {
    var rows = [];
    for (var back = 15; back <= 480; back += 15) {
      var t1 = now - (back - 15) * 60000, t0 = now - back * 60000;
      var e1 = entryNear(entries, t1, 6), e0 = entryNear(entries, t0, 6);
      if (!e1 || !e0 || e1.t <= e0.t) continue;
      var slope = (e1.v - e0.v) / ((e1.t - e0.t) / 60000);
      if (Math.abs(slope) > 3) continue;
      var mid = (e0.t + e1.t) / 2, gMid = (e0.v + e1.v) / 2;
      var st = treatmentStateV4(treatments, mid, base, true);
      if (st.insRate + st.carbRate < 0.04) continue;
      rows.push({ slope: slope, ins: st.insRate, carb: st.carbRate,
        ge: -0.003 * (gMid - 115), w: Math.exp(-back / 360) });
    }
    var best = null;
    for (var mi = 0; mi <= 24; mi++) {
      var m = Math.exp(Math.log(0.65) + mi * (Math.log(2.1) - Math.log(0.65)) / 24);
      [0.45, 0.58, 0.68, 0.8, 0.95].forEach(function (effectScale) {
      [-0.25, -0.12, 0, 0.12, 0.25].forEach(function (drift) {
        var loss = Math.pow((Math.log(m) - Math.log(1.28)) / 0.5, 2) * 0.7 +
          Math.pow((Math.log(effectScale) - Math.log(0.68)) / 0.35, 2) * 0.7 +
          Math.pow(drift / 0.18, 2) * 0.8;
        rows.forEach(function (r) {
          var pred = effectScale * (r.carb * Math.sqrt(m) -
            r.ins / Math.sqrt(m)) + r.ge + drift;
          var resid = r.slope - pred;
          loss += r.w * Math.log(1 + Math.pow(resid / 0.45, 2)) * 4;
        });
        if (!best || loss < best.loss) {
          best = { m: m, effectScale: effectScale, drift: drift, loss: loss };
        }
      });
      });
    }
    /* Shrink toward prior when evidence is thin. */
    var shrink = rows.length / (rows.length + 2);
    var mFit = Math.exp(Math.log(1.28) + (Math.log(best.m) - Math.log(1.28)) * shrink);
    var esFit = Math.exp(Math.log(0.68) +
      (Math.log(best.effectScale) - Math.log(0.68)) * shrink);
    return { mismatch: clamp(mFit, 0.65, 2.1),
      effectScale: clamp(esFit, 0.4, 1.1),
      drift: clamp(best.drift * shrink, -0.25, 0.25), samples: rows.length };
  }
  function simulateV4(input, treatments, p, horizonMin) {
    var step = 5, g = input.sgv, out = [], cum = { insulin: 0, carbs: 0, trend: 0 };
    for (var h = 0; h <= horizonMin; h += step) {
      out.push({ min: h, center: g, insulin: cum.insulin, carbs: cum.carbs,
        trend: cum.trend });
      if (h === horizonMin) break;
      var st = treatmentStateV4(treatments, input.nowMs + h * 60000, p, true);
      var carbFx = p.effectScale * st.carbRate * Math.sqrt(p.mismatch);
      var insFx = p.effectScale * st.insRate / Math.sqrt(p.mismatch) *
        Math.pow(clamp(g, 40, 400) / 140, 0.5);
      var devFx = p.deviation * Math.exp(-h / 50);
      var actFx = -p.activity * 0.55 * Math.exp(-h / 70) *
        (0.5 + Math.min(1, st.insRate));
      var dG = carbFx - insFx - 0.003 * (g - 115) + p.drift + devFx + actFx;
      g = clamp(g + dG * step, 38, 420);
      cum.insulin -= insFx * step; cum.carbs += carbFx * step;
      cum.trend += (devFx + actFx + p.drift - 0.003 * (g - 115)) * step;
    }
    return out;
  }
  function predictTrajectoryV4(input) {
    input = input || {};
    var sgv = input.sgv, icr = input.icr, isf = input.isf;
    if (![sgv, icr, isf].every(isFinite) || icr <= 0 || isf <= 0) return null;
    var now = input.nowMs || Date.now();
    var treatments = normalizeTreatmentsV4(input, now);
    var entries = cleanEntries(input.entries, now);
    var base = { icr: icr, isf: isf, absorbGph: input.absorbGph || 20,
      insTiming: 1, carbTiming: 1 };
    var fit = input.noAdapt ? { mismatch: 1.28, effectScale: 0.68, drift: 0, samples: 0 } :
      fitMismatchV4(treatments, entries, now, base);
    if (isFinite(input.mismatch)) fit.mismatch = clamp(input.mismatch, 0.5, 2.4);
    var stateNow = treatmentStateV4(treatments, now, base);
    var rs = robustSlope(entries, now);
    var observed = rs ? rs.slope : (isFinite(input.delta5) ? input.delta5 / 5 : 0);
    var modelRate = fit.effectScale * (stateNow.carbRate * Math.sqrt(fit.mismatch) -
      stateNow.insRate / Math.sqrt(fit.mismatch)) -
      0.003 * (sgv - 115) + fit.drift;
    var deviation = entries.length >= 3 ?
      clamp(observed - modelRate, -1.1, 1.1) : 0;
    var activity = activityIntensity(input, treatments, now);
    var bias = clamp(isFinite(input.bias) ? input.bias : 0, -20, 20);
    var staleMin = isFinite(input.ageMin) ? Math.max(0, input.ageMin) : 0;
    /* Deterministic ensemble: mismatch x insulin timing x carb timing. */
    var mVals = [[0.8, 0.24], [1, 0.52], [1.25, 0.24]];
    var iVals = [[0.82, 0.25], [1, 0.5], [1.22, 0.25]];
    var cVals = [[0.72, 0.25], [1, 0.5], [1.38, 0.25]];
    var scenarios = [];
    mVals.forEach(function (mv) { iVals.forEach(function (iv) {
      cVals.forEach(function (cv) {
        var p = { icr: icr, isf: isf, absorbGph: base.absorbGph,
          insTiming: iv[0], carbTiming: cv[0],
          mismatch: clamp(fit.mismatch * mv[0], 0.45, 2.6), effectScale: fit.effectScale,
          drift: fit.drift, deviation: deviation, activity: activity };
        scenarios.push({ weight: mv[1] * iv[1] * cv[1], p: p,
          label: 'm' + mv[0] + '/i' + iv[0] + '/c' + cv[0],
          traj: simulateV4({ sgv: sgv, nowMs: now }, treatments, p, 360) });
      });
    }); });
    var horizons = [0, 15, 30, 45, 60, 90, 120, 180, 240, 360];
    var extended = horizons.map(function (h) {
      var vals = scenarios.map(function (sc) {
        var pt = sc.traj[h / 5];
        return { center: pt.center + bias * Math.min(1, h / 60),
          weight: sc.weight, insulin: pt.insulin, carbs: pt.carbs,
          trend: pt.trend };
      });
      var center = vals.reduce(function (a, r) { return a + r.weight * r.center; }, 0);
      var q15 = weightedQuantilePairs(vals.map(function (r) {
        return { v: r.center, w: r.weight }; }), 0.15);
      var q85 = weightedQuantilePairs(vals.map(function (r) {
        return { v: r.center, w: r.weight }; }), 0.85);
      var noise = 5 + 1.15 * Math.sqrt(h) + staleMin * 0.7;
      var comp = {};
      ['insulin', 'carbs', 'trend'].forEach(function (k) {
        comp[k] = vals.reduce(function (a, r) { return a + r.weight * r[k]; }, 0);
      });
      return { min: h, center: Math.round(clamp(center, 40, 400)),
        low: Math.round(clamp(Math.min(q15, center) - noise, 40, 400)),
        high: Math.round(clamp(Math.max(q85, center) + noise, 40, 400)),
        insulin: Math.round(comp.insulin), carbs: Math.round(comp.carbs),
        momentum: Math.round(comp.trend), trend: Math.round(comp.trend),
        uam: 0, activity: 0, calibration: Math.round(bias * Math.min(1, h / 60)),
        scenarioLow: Math.round(Math.min.apply(null, vals.map(function (r) { return r.center; }))),
        scenarioHigh: Math.round(Math.max.apply(null, vals.map(function (r) { return r.center; }))) };
    });
    var points = extended.filter(function (pt) { return pt.min <= 120; });
    var p120 = points[points.length - 1], eventualPt = extended[extended.length - 1];
    var peak = extended.reduce(function (a, pt) { return pt.center > a.center ? pt : a; }, extended[0]);
    var trough = extended.reduce(function (a, pt) { return pt.center < a.center ? pt : a; }, extended[0]);
    var drivers = [
      { label: 'Insulin', value: p120.insulin },
      { label: 'Carbs', value: p120.carbs },
      { label: 'Trend', value: p120.trend }
    ].filter(function (d) { return d.value !== 0; })
     .sort(function (a, b) { return Math.abs(b.value) - Math.abs(a.value); });
    var spread120 = p120.high - p120.low;
    var score = 92 - staleMin * 4 - Math.min(30, spread120 * 0.22) -
      (fit.samples < 4 ? 12 : 0) + Math.min(8, fit.samples * 0.3);
    return { model: 'v4-ode-ensemble', low: p120.low, high: p120.high,
      center: p120.center, eventual: eventualPt.center,
      eventualLow: eventualPt.low, eventualHigh: eventualPt.high,
      peak: { min: peak.min, center: peak.center, low: peak.low, high: peak.high },
      trough: { min: trough.min, center: trough.center, low: trough.low, high: trough.high },
      points: points, extendedPoints: extended, drivers: drivers,
      confidence: score >= 72 ? 'High' : score >= 50 ? 'Medium' : 'Low',
      confidenceScore: Math.round(clamp(score, 0, 100)),
      deviationPerMin: Math.round(deviation * 100) / 100,
      uamPerMin: 0, activityIntensity: Math.round(activity * 100) / 100,
      bias: Math.round(bias),
      iob: Math.round(stateNow.iob * 100) / 100,
      cob: Math.round(stateNow.cob),
      adaptation: { mismatch: Math.round(fit.mismatch * 100) / 100,
        sensitivityFactor: Math.round(100 * fit.effectScale / Math.sqrt(fit.mismatch)) / 100,
        carbScale: Math.round(100 * fit.effectScale * Math.sqrt(fit.mismatch)) / 100,
        effectScale: Math.round(fit.effectScale * 100) / 100,
        absorbFactor: 1, effectiveAbsorbGph: Math.round(base.absorbGph),
        sensSamples: fit.samples, carbSamples: fit.samples,
        driftPerMin: Math.round(fit.drift * 1000) / 1000 },
      scenarios: scenarios.map(function (sc) {
        return { label: sc.label, weight: sc.weight,
          center120: Math.round(sc.traj[24].center),
          eventual: Math.round(sc.traj[72].center) };
      }) };
  }
  function predictTrajectory(input) {
    input = input || {};
    if (input.model === 'v2') return predictTrajectoryV2(input);
    if (input.model === 'v3') return predictTrajectoryV3(input);
    return predictTrajectoryV4(input);
  }

  function expectedRange(sgv, iob, cob, icr, isf, delta5, extra) {
    extra = extra || {};
    return predictTrajectory({ sgv: sgv, iob: iob, cob: cob, icr: icr, isf: isf,
      delta5: delta5, entries: extra.entries, treatments: extra.treatments,
      diaH: extra.diaH, absorbGph: extra.absorbGph, bias: extra.bias,
      ageMin: extra.ageMin, nowMs: extra.nowMs, activity: extra.activity,
      model: extra.model });
  }

  /* Meal-time first prediction: computed once from BG/ICR/ISF/dose/carbs
     at logging time and frozen (stored per treatment in localStorage);
     never recomputed as glucose moves. Live v2 keeps updating beside it.
     Display only, no dose advice. */
  function treatmentTime(tr) {
    if (!tr) return NaN;
    if (isFinite(tr.t)) return tr.t;
    if (isFinite(tr.mills)) return tr.mills;
    return new Date(tr.created_at).getTime();
  }
  function mealKey(tr) {
    var t = treatmentTime(tr);
    if (tr && tr._id) return 'id:' + tr._id;
    if (tr && tr.identifier) return 'idn:' + tr.identifier;
    return 't:' + t + ':' + (+tr.insulin || 0) + ':' + (+tr.carbs || 0);
  }
  function selectLatestMeal(treatments, nowMs, maxAgeH) {
    var maxAge = (isFinite(maxAgeH) ? maxAgeH : 6) * 3600000, best = null;
    (treatments || []).forEach(function (tr) {
      var t = treatmentTime(tr), ins = Math.max(0, +tr.insulin || 0),
        carbs = Math.max(0, +tr.carbs || 0);
      if (!isFinite(t) || t > nowMs + 5 * 60000 || nowMs - t > maxAge) return;
      if (!(ins > 0 || carbs > 0)) return; /* ignores zeroed duplicates */
      var cand = { t: t, insulin: ins, carbs: carbs, key: mealKey(tr),
        eventType: tr.eventType || '' };
      /* Prefer a real meal (carbs+dose); a later correction-only dose
         does not replace it unless it is much newer (>2h). */
      if (!best) { best = cand; return; }
      var candMeal = cand.carbs > 0, bestMeal = best.carbs > 0;
      if (candMeal === bestMeal ? cand.t > best.t :
          candMeal ? cand.t > best.t - 2 * 3600000 : cand.t > best.t + 2 * 3600000) best = cand;
    });
    return best;
  }
  function bgAtTime(entries, t, maxDiffMin) {
    var e = nearestEntry(entries, t), maxDiff = (maxDiffMin || 20) * 60000;
    if (!e || Math.abs(e.t - t) > maxDiff) return null;
    return { v: Math.round(e.v), t: e.t, diffMin: Math.round((e.t - t) / 60000) };
  }
  function mealPrediction(input) {
    input = input || {};
    var bg = input.bg, insulin = Math.max(0, +input.insulin || 0),
      carbs = Math.max(0, +input.carbs || 0), atMs = input.atMs;
    if (![bg, input.icr, input.isf, atMs].every(isFinite) ||
        input.icr <= 0 || input.isf <= 0 || !(insulin > 0 || carbs > 0)) return null;
    /* Prior doses/meals still active at meal time are part of the
       frozen first prediction (known then); nothing after atMs is used. */
    var context = (input.contextTreatments || []).filter(function (tr) {
      return treatmentTime(tr) <= atMs && treatmentTime(tr) > atMs - 6 * 3600000;
    });
    var r = predictTrajectory({ sgv: bg, icr: input.icr, isf: input.isf,
      nowMs: atMs, diaH: input.diaH, absorbGph: input.absorbGph,
      treatments: context.concat([{ t: atMs, insulin: insulin, carbs: carbs }]),
      entries: (input.entries || []).filter(function (e) { return e.t <= atMs; }) });
    if (!r) return null;
    var peak = r.points.reduce(function (a, pt) {
      return pt.center > a.center ? pt : a;
    }, r.points[0]);
    var end = r.points[r.points.length - 1];
    return { at: atMs, bg: Math.round(bg), insulin: insulin, carbs: carbs,
      icr: input.icr, isf: input.isf, diaH: input.diaH || 4,
      absorbGph: input.absorbGph || 20,
      points: r.points.filter(function (pt) {
        return [30, 60, 90, 120].indexOf(pt.min) >= 0;
      }),
      peak: r.peak || peak, trough: r.trough || end, end: end, eventual: r.eventual, drivers: r.drivers };
  }
  function predictionDifference(meal, live) {
    if (!meal || !meal.end || !live || !isFinite(live.center)) return null;
    return { center: live.center - meal.end.center,
      low: live.low - meal.end.low, high: live.high - meal.end.high };
  }
  function windowStats(entries, start, end) {
    var vals = (entries || []).filter(function (e) { return e && e.t >= start && e.t <= end && e.v > 39 && e.v <= 400; })
      .map(function (e) { return e.v; });
    if (!vals.length) return null;
    return { max: Math.round(Math.max.apply(null, vals)),
      mean: Math.round(vals.reduce(function (a, b) { return a + b; }, 0) / vals.length),
      low: Math.round(Math.min.apply(null, vals)), n: vals.length };
  }
  function trendArrow(delta5) {
    if (!isFinite(delta5)) return '→';
    if (delta5 >= 15) return '⇈'; if (delta5 >= 10) return '↑'; if (delta5 >= 5) return '↗';
    if (delta5 <= -15) return '⇊'; if (delta5 <= -10) return '↓'; if (delta5 <= -5) return '↘';
    return '→';
  }

  /* Graph helpers (pure, unit-tested). Option A Clean Clinical
     (Dexcom/Libre): dot trace colour-by-range, target band, segmented
     hours, grouped insulin/carbs pills, subtle prediction cone, scrub. */
  function graphDomain(start, end, rangeH, live) {
    var future = live ? Math.min(90 * 60000, rangeH * 3600000 * 0.18) : 0;
    return { start: start, end: end, plotEnd: end + future, futureMs: future };
  }
  function timeTickStep(rangeH) {
    if (rangeH <= 1) return 15 * 60000;
    if (rangeH <= 2) return 30 * 60000;
    if (rangeH <= 3) return 60 * 60000;
    if (rangeH <= 6) return 2 * 3600000;
    if (rangeH <= 12) return 3 * 3600000;
    return 4 * 3600000; /* full day: 0/4/8/12/16/20/24 */
  }
  function timeTicks(start, plotEnd, rangeH) {
    var step = timeTickStep(rangeH), ticks = [];
    var first = Math.ceil(start / step) * step;
    for (var t = first; t <= plotEnd; t += step) ticks.push(t);
    return ticks;
  }
  function yTicks(yMax) {
    var base = [70, 140, 180, 250, 320, 400];
    return base.filter(function (v) { return v <= yMax; });
  }
  function glucoseColor(v) {
    return v < 70 ? '#fb7185' : v > 180 ? '#fbbf24' : '#2dd4bf';
  }
  function dotRadius(rangeH) {
    return rangeH <= 3 ? 3.2 : rangeH <= 6 ? 2.6 : 2;
  }
  /* Group insulin/carbs logged within 15m into one pill marker
     (e.g. a meal bolus 7U + 90g shows once, not as two lane labels). */
  function treatmentMarkers(treatments, start, end) {
    var items = (treatments || []).map(function (tr) {
      return { t: new Date(tr.created_at).getTime(),
        insulin: +tr.insulin || 0, carbs: +tr.carbs || 0 };
    }).filter(function (tr) {
      return isFinite(tr.t) && tr.t >= start && tr.t <= end &&
        (tr.insulin > 0 || tr.carbs > 0);
    }).sort(function (a, b) { return a.t - b.t; });
    var groups = [];
    items.forEach(function (tr) {
      var g = groups[groups.length - 1];
      if (g && tr.t - g.t <= 15 * 60000) {
        g.insulin += tr.insulin; g.carbs += tr.carbs;
      } else groups.push({ t: tr.t, insulin: tr.insulin, carbs: tr.carbs });
    });
    groups.forEach(function (g) {
      var bits = [];
      if (g.insulin > 0) bits.push((Math.round(g.insulin * 100) / 100) + 'U');
      if (g.carbs > 0) bits.push(Math.round(g.carbs) + 'g');
      g.label = bits.join(' · ');
    });
    return groups;
  }
  function nearestEntry(entries, t) {
    var best = null, bd = Infinity;
    (entries || []).forEach(function (e) {
      var d = Math.abs(e.t - t); if (d < bd) { bd = d; best = e; }
    });
    return best;
  }
  function scrubInfo(entries, treatments, t) {
    var e = nearestEntry(entries, t); if (!e) return null;
    var prev = null;
    (entries || []).forEach(function (x) { if (x.t <= e.t - 4 * 60000 && (!prev || x.t > prev.t)) prev = x; });
    var near = (treatments || []).filter(function (tr) {
      var tt = new Date(tr.created_at).getTime();
      return isFinite(tt) && Math.abs(tt - e.t) <= 20 * 60000 && (tr.insulin || tr.carbs);
    }).map(function (tr) {
      var bits = [];
      if (tr.insulin) bits.push((+tr.insulin) + 'U');
      if (tr.carbs) bits.push(Math.round(tr.carbs) + 'g');
      return bits.join(' · ');
    });
    return { t: e.t, v: Math.round(e.v), delta: prev ? Math.round(e.v - prev.v) : null, treatments: near };
  }

  /* Graph performance: fetch only the viewed window, cache past days,
     and downsample for canvas drawing (stats/scrub keep full data). */
  function graphFetchPlan(win, dayOffset) {
    var pad = dayOffset < 0 ? 30 * 60000 : 0;
    var start = win.start - pad, end = win.end + pad;
    return { start: start, end: end,
      count: Math.min(1600, Math.ceil((end - start) / 60000) + 10),
      treatmentCount: (end - start) > 12 * 3600000 ? 200 : 120 };
  }
  /* Day B compact pills: 1h/3h/6h/12h are live windows; Day (and any
     past day) is the entire calendar day 00:00-24:00, no hour-wise. */
  function isDayMode(rangeH, dayOffset) {
    return rangeH === 'day' || dayOffset < 0;
  }
  function dayWindow(dayOffset, nowMs) {
    var d = new Date(nowMs == null ? Date.now() : nowMs);
    var start = new Date(d.getFullYear(), d.getMonth(),
      d.getDate() + (dayOffset || 0)).getTime();
    var e = new Date(start);
    var end = new Date(e.getFullYear(), e.getMonth(), e.getDate() + 1).getTime();
    return { start: start, end: end };
  }
  function statsText(stats) {
    if (!stats) return 'Max -- · Mean -- · Low --';
    return 'Max ' + stats.max + ' · Mean ' + stats.mean + ' · Low ' + stats.low;
  }
  /* Metric values may be objects (e.g. loop.display {label,symbol,code});
     never render [object Object]. */
  function metricText(value, fallback) {
    if (value == null || value === '') return fallback || 'n/a';
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    if (Array.isArray(value)) return value.length ? metricText(value[0], fallback) : (fallback || 'n/a');
    if (typeof value === 'object') {
      if (value.label) return String(value.label);
      if (value.display != null) return metricText(value.display, fallback);
      if (value.symbol) return String(value.symbol);
      if (value.code) return String(value.code);
      if (value.status != null) return metricText(value.status, fallback);
      if (value.value != null) return metricText(value.value, fallback);
      if (value.percent != null) return Math.round(value.percent) + '%';
      if (value.level != null) return value.level + '%';
    }
    return fallback || 'n/a';
  }
  function downsampleEntries(entries, maxPoints) {
    var pts = entries || [];
    if (!maxPoints || pts.length <= maxPoints) return pts.slice();
    var bucketMs = Math.max(60000, Math.ceil((pts[pts.length - 1].t - pts[0].t) /
      Math.max(1, Math.floor(maxPoints / 3))));
    var out = [], bucket = [], bucketStart = null;
    function flush() {
      if (!bucket.length) return;
      var lo = bucket[0], hi = bucket[0];
      bucket.forEach(function (e) { if (e.v < lo.v) lo = e; if (e.v > hi.v) hi = e; });
      [bucket[0], lo, hi, bucket[bucket.length - 1]]
        .sort(function (a, b) { return a.t - b.t; })
        .forEach(function (e) { if (!out.length || out[out.length - 1].t !== e.t) out.push(e); });
      bucket = [];
    }
    pts.forEach(function (e) {
      var b = Math.floor(e.t / bucketMs);
      if (bucketStart == null) bucketStart = b;
      if (b !== bucketStart) { flush(); bucketStart = b; }
      bucket.push(e);
    });
    flush();
    return out;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { expectedRange: expectedRange, predictTrajectory: predictTrajectory, predictTrajectoryV2: predictTrajectoryV2, predictTrajectoryV3: predictTrajectoryV3, predictTrajectoryV4: predictTrajectoryV4, treatmentStateV4: treatmentStateV4, insulinPdfV4: insulinPdfV4, carbPdfV4: carbPdfV4, adaptParameters: adaptParameters, activityIntensity: activityIntensity, insulinEffectFraction: insulinEffectFraction, carbEffectFraction: carbEffectFraction, robustSlope: robustSlope, medianBias: medianBias, windowStats: windowStats, trendArrow: trendArrow, graphDomain: graphDomain, timeTicks: timeTicks, timeTickStep: timeTickStep, yTicks: yTicks, nearestEntry: nearestEntry, scrubInfo: scrubInfo, mealPrediction: mealPrediction, selectLatestMeal: selectLatestMeal, bgAtTime: bgAtTime, mealKey: mealKey, predictionDifference: predictionDifference, predictionBand: predictionBand, graphFetchPlan: graphFetchPlan, downsampleEntries: downsampleEntries, glucoseColor: glucoseColor, dotRadius: dotRadius, treatmentMarkers: treatmentMarkers, isDayMode: isDayMode, dayWindow: dayWindow, statsText: statsText, metricText: metricText };
    return;
  }

  var $ = function (id) { return document.getElementById(id); };
  var state = { entries: [], treatments: [], activity: [], props: {}, profile: null, rangeH: 3, dayOffset: 0, jwt: null, latest: null, graphData: null, liveCoverStart: null };
  var graphCache = {}, graphSeq = 0, graphAbort = null, liveSeq = 0;
  var RANGES = [1, 3, 6, 12, 'day']; /* Day B compact pills, 3h default */

  /* ---------- theme ---------- */
  var theme = localStorage.getItem('nsNewTheme') ||
    (window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  function applyTheme() { document.documentElement.dataset.theme = theme; }
  applyTheme();
  $('themeBtn').onclick = function () {
    theme = theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('nsNewTheme', theme); applyTheme(); draw();
  };

  /* ---------- expandable prediction sections (state remembered) ---------- */
  var predExpand = { meal: false, live: false };
  try {
    var savedExpand = JSON.parse(localStorage.getItem('nsPredExpandV1') || '{}');
    predExpand.meal = !!savedExpand.meal; predExpand.live = !!savedExpand.live;
  } catch (e) { /* defaults collapsed */ }
  function applyPredExpand() {
    $('mealPredToggle').setAttribute('aria-expanded', predExpand.meal ? 'true' : 'false');
    $('mealPredDetail').hidden = !predExpand.meal;
    $('livePredToggle').setAttribute('aria-expanded', predExpand.live ? 'true' : 'false');
    $('livePredDetail').hidden = !predExpand.live;
  }
  function togglePred(which) {
    predExpand[which] = !predExpand[which];
    try { localStorage.setItem('nsPredExpandV1', JSON.stringify(predExpand)); } catch (e) { /* optional */ }
    applyPredExpand();
  }
  $('mealPredToggle').onclick = function () { togglePred('meal'); };
  $('livePredToggle').onclick = function () { togglePred('live'); };
  applyPredExpand();

  /* ---------- auth (same storage as classic UI) ---------- */
  function headers() {
    if (state.jwt) return { Authorization: 'Bearer ' + state.jwt };
    var hash = localStorage.getItem('apisecrethash');
    return hash ? { 'api-secret': hash } : {};
  }
  function api(path, signal) {
    return fetch(path, { headers: headers(), credentials: 'same-origin', signal: signal }).then(function (r) {
      if (r.status === 401 || r.status === 403) { showAuth(); throw new Error('auth'); }
      if (!r.ok) throw new Error('http ' + r.status);
      return r.json();
    });
  }
  function showAuth() { $('authPanel').hidden = false; }
  function sha1Hex(text) {
    return crypto.subtle.digest('SHA-1', new TextEncoder().encode(text)).then(function (buf) {
      return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    });
  }
  $('authBtn').onclick = function () {
    var v = $('authInput').value.trim(); if (!v) return;
    /* Tokens look like name-xxxx; secrets get SHA-1 hashed like classic UI. */
    if (/^[a-z0-9]+-[a-z0-9]+$/i.test(v) && v.length < 40) {
      location.search = '?token=' + encodeURIComponent(v); return;
    }
    sha1Hex(v).then(function (hash) {
      localStorage.setItem('apisecrethash', hash);
      $('authPanel').hidden = true; boot();
    });
  };
  $('signOutBtn').onclick = function () {
    localStorage.removeItem('apisecrethash'); location.href = '/';
  };

  /* ---------- profile helpers ---------- */
  function profileValue(list, fallback, atDate) {
    if (!Array.isArray(list) || !list.length) return fallback;
    var now = atDate || new Date(), mins = now.getHours() * 60 + now.getMinutes(), best = list[0];
    list.forEach(function (item) {
      var t = item.timeAsSeconds != null ? item.timeAsSeconds / 60 :
        (item.time ? (+item.time.split(':')[0]) * 60 + (+item.time.split(':')[1] || 0) : 0);
      if (t <= mins) best = item;
    });
    return parseFloat(best.value != null ? best.value : best);
  }
  function currentProfile(atDate) {
    var p = state.profile && state.profile[0];
    var store = p && p.store && p.store[p.defaultProfile || 'Default'];
    if (!store && p && p.store) store = p.store[Object.keys(p.store)[0]];
    if (!store) return { icr: 10, isf: 70, targetLow: 80, targetHigh: 140, basal: 0, diaH: 4, absorbGph: 20 };
    return {
      icr: profileValue(store.carbratio, 10, atDate), isf: profileValue(store.sens, 70, atDate),
      targetLow: profileValue(store.target_low, 80, atDate), targetHigh: profileValue(store.target_high, 140, atDate),
      basal: profileValue(store.basal, 0, atDate),
      diaH: parseFloat(store.dia) || 4,
      absorbGph: parseFloat(store.carbs_hr || store.carbAbsorptionRate) || 20
    };
  }

  /* ---------- data ---------- */
  function rangeHours() { return isDayMode(state.rangeH, state.dayOffset) ? 24 : state.rangeH; }
  function windowMs() {
    if (isDayMode(state.rangeH, state.dayOffset)) return dayWindow(state.dayOffset);
    var end = Date.now();
    return { start: end - state.rangeH * 3600000, end: end };
  }
  function mapEntries(rows) {
    return (rows || []).map(function (r) { return { t: r.date, v: r.sgv, dir: r.direction }; })
      .filter(function (e) { return isFinite(e.t) && isFinite(e.v); })
      .sort(function (a, b) { return a.t - b.t; });
  }
  function graphEntries() {
    return state.dayOffset === 0 ? state.entries :
      (state.graphData ? state.graphData.entries : []);
  }
  function graphTreatments() {
    return state.dayOffset === 0 ? state.treatments :
      (state.graphData ? state.graphData.treatments : []);
  }
  function setGraphLoading(on) {
    var el = $('graphLoading'); if (el) el.hidden = !on;
    var g = $('graph'); if (g) g.classList.toggle('graph-loading', !!on);
  }
  function updateDayHeader() {
    var win = windowMs(), dayDate = new Date(isDayMode(state.rangeH, state.dayOffset) ? win.start : win.end);
    $('dayLabel').textContent = state.dayOffset === 0 ? 'Today' :
      state.dayOffset === -1 ? 'Yesterday' :
      dayDate.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
    $('daySub').textContent = dayDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) +
      (isDayMode(state.rangeH, state.dayOffset) ? ' · 00:00–24:00' : ' · last ' + state.rangeH + 'h');
    $('nextDay').disabled = state.dayOffset >= 0;
  }
  /* Past-day graph: ONLY the viewed window (+30m pad so the cache stays
     valid as time moves), cached per day+range, stale fetches aborted.
     Hero/prediction live data is never refetched for a date change. */
  function loadGraph(prefetchOffset) {
    var offset = prefetchOffset != null ? prefetchOffset : state.dayOffset;
    if (offset === 0) { setGraphLoading(false); render(); return Promise.resolve(); }
    var win = dayWindow(offset); /* past day: entire 00:00-24:00 */
    var key = offset + '|day';
    var cached = graphCache[key];
    if (cached && cached.start <= win.start && cached.end >= win.end &&
        Date.now() - cached.at < 15 * 60000) {
      if (prefetchOffset == null) {
        state.graphData = cached; setGraphLoading(false); render();
        schedulePrefetch();
      }
      return Promise.resolve();
    }
    var plan = graphFetchPlan(win, offset);
    var isPrefetch = prefetchOffset != null;
    var seq = isPrefetch ? graphSeq : ++graphSeq;
    var controller = null;
    if (!isPrefetch) {
      if (graphAbort) { try { graphAbort.abort(); } catch (e) { /* ignore */ } }
      controller = window.AbortController ? new window.AbortController() : null;
      graphAbort = controller;
      updateDayHeader(); setGraphLoading(true);
    }
    var signal = controller ? controller.signal : undefined;
    return Promise.all([
      api('/api/v1/entries/sgv.json?count=' + plan.count +
        '&find[date][$gte]=' + plan.start + '&find[date][$lte]=' + plan.end, signal)
        .catch(function (e) { if (e && e.name === 'AbortError') throw e; return []; }),
      api('/api/v1/treatments.json?count=' + plan.treatmentCount +
        '&find[created_at][$gte]=' + new Date(plan.start).toISOString() +
        '&find[created_at][$lte]=' + new Date(plan.end).toISOString(), signal)
        .catch(function (e) { if (e && e.name === 'AbortError') throw e; return []; })
    ]).then(function (res) {
      var data = { start: plan.start, end: plan.end, at: Date.now(),
        entries: mapEntries(res[0]), treatments: res[1] || [] };
      graphCache[key] = data;
      var keys = Object.keys(graphCache);
      if (keys.length > 12) delete graphCache[keys[0]];
      if (isPrefetch || seq !== graphSeq || state.dayOffset !== offset) return;
      state.graphData = data; setGraphLoading(false); render();
      schedulePrefetch();
    }).catch(function () {
      if (!isPrefetch && seq === graphSeq) setGraphLoading(false);
    });
  }
  function schedulePrefetch() {
    var offset = state.dayOffset;
    setTimeout(function () {
      if (state.dayOffset === offset && offset < 0) {
        loadGraph(offset - 1);
      }
    }, 900);
  }
  /* Live data: full fetch only when the window is not already covered;
     30s poll is incremental (entries since latest, small counts). */
  function loadLive(incremental) {
    var now = Date.now(), win = windowMs();
    var coverStart = isDayMode(state.rangeH, 0) ? dayWindow(0, now).start :
      now - Math.max(8, state.rangeH + 1) * 3600000;
    var needFull = !incremental || !state.entries.length ||
      state.liveCoverStart == null || state.liveCoverStart > win.start;
    var seq = ++liveSeq;
    var entriesUrl, count;
    if (needFull) {
      count = Math.min(1600, Math.ceil((now - coverStart) / 60000) + 10);
      entriesUrl = '/api/v1/entries/sgv.json?count=' + count +
        '&find[date][$gte]=' + coverStart + '&find[date][$lte]=' + now;
    } else {
      var since = state.latest ? state.latest.t - 5 * 60000 : now - 10 * 60000;
      entriesUrl = '/api/v1/entries/sgv.json?count=30&find[date][$gte]=' + since +
        '&find[date][$lte]=' + now;
    }
    var treatStart = Math.min(now - 8 * 3600000, win.start);
    var treatCount = isDayMode(state.rangeH, 0) ? 200 : 120;
    return Promise.all([
      api(entriesUrl).catch(function () { return null; }),
      api('/api/v2/properties').catch(function () { return null; }),
      api('/api/v1/treatments.json?count=' + treatCount + '&find[created_at][$gte]=' +
        new Date(treatStart).toISOString()).catch(function () { return null; }),
      state.profile ? Promise.resolve(state.profile) :
        api('/api/v1/profile.json').catch(function () { return null; }),
      api('/api/v1/activity.json?count=20&find[created_at][$gte]=' +
        new Date(now - 2 * 3600000).toISOString()).catch(function () { return null; })
    ]).then(function (res) {
      if (seq !== liveSeq) return;
      if (res[0]) {
        var fresh = mapEntries(res[0]);
        if (needFull) {
          state.entries = fresh; state.liveCoverStart = coverStart;
        } else {
          var byT = {};
          state.entries.forEach(function (e) { byT[e.t] = e; });
          fresh.forEach(function (e) { byT[e.t] = e; });
          var pruneBefore = Math.min(dayWindow(0, now).start,
            now - Math.max(25, rangeHours() + 2) * 3600000);
          state.entries = Object.keys(byT).map(function (k) { return byT[k]; })
            .filter(function (e) { return e.t >= pruneBefore; })
            .sort(function (a, b) { return a.t - b.t; });
        }
        state.latest = state.entries.length ? state.entries[state.entries.length - 1] : null;
      }
      if (res[1]) state.props = res[1];
      if (res[2]) state.treatments = res[2];
      if (res[3]) state.profile = res[3];
      if (res[4]) state.activity = res[4];
      render();
    }).catch(function () { /* auth panel already shown */ });
  }
  function load() {
    updateDayHeader();
    if (state.dayOffset === 0) { setGraphLoading(false); return loadLive(false); }
    if (!state.entries.length) loadLive(false);
    return loadGraph();
  }
  function changeDay(offset) {
    state.dayOffset = offset; state.scrub = null; $('scrubTip').hidden = true;
    if (offset < 0) state.rangeH = 'day'; /* past day = full day, no hour-wise */
    syncRangePills();
    updateDayHeader();
    if (offset === 0) { setGraphLoading(false); render(); loadLive(true); }
    else loadGraph();
  }

  function num(v, d) { var n = parseFloat(v); return isFinite(n) ? n : d; }
  function ageText(prop) {
    if (!prop) return 'n/a';
    var mins = prop.age != null ? prop.age : (prop.mills ? (Date.now() - prop.mills) / 60000 : NaN);
    if (!isFinite(mins)) return metricText(prop.display);
    if (mins < 60) return Math.round(mins) + 'm';
    if (mins < 1440) return (mins / 60).toFixed(1) + 'h';
    return (mins / 1440).toFixed(1) + 'd';
  }

  function calibrationBias(latest) {
    try {
      var arr = JSON.parse(localStorage.getItem('nsPredCal') || '[]');
      var changed = false;
      arr.forEach(function (r) {
        if (r.actual == null && latest && latest.t >= r.target) {
          var near = nearestEntry(state.entries, r.target);
          if (near && Math.abs(near.t - r.target) < 10 * 60000) { r.actual = near.v; changed = true; }
        }
      });
      arr = arr.filter(function (r) { return Date.now() - r.t < 3 * 86400000; }).slice(-40);
      if (changed) localStorage.setItem('nsPredCal', JSON.stringify(arr));
      return medianBias(arr.filter(function (r) { return r.actual != null; })
        .map(function (r) { return r.actual - r.pred; }));
    } catch (e) { return 0; }
  }
  function recordPrediction(pred, latest) {
    try {
      if (!pred || !latest) return;
      var arr = JSON.parse(localStorage.getItem('nsPredCal') || '[]');
      if (arr.length && Date.now() - arr[arr.length - 1].t < 15 * 60000) return;
      var p60 = pred.points.filter(function (p) { return p.min === 60; })[0];
      if (!p60) return;
      arr.push({ t: Date.now(), target: latest.t + 60 * 60000, pred: p60.center });
      localStorage.setItem('nsPredCal', JSON.stringify(arr.slice(-40)));
    } catch (e) { /* calibration is optional */ }
  }

  /* Frozen meal prediction store: one record per treatment key in
     localStorage, written once, never recomputed. Backfill (meal logged
     before this feature / first seen late) uses BG nearest the meal time
     from entries + profile ICR scheduled at that time, labelled approx. */
  function frozenMealPrediction() {
    var meal = selectLatestMeal(state.treatments, Date.now(), 6);
    if (!meal) return null;
    var store = {};
    try { store = JSON.parse(localStorage.getItem('nsMealPredV3') || '{}'); } catch (e) { store = {}; }
    if (store[meal.key]) return store[meal.key];
    var bg = bgAtTime(state.entries, meal.t, 20);
    if (!bg) return { meal: meal, missingBg: true };
    var prof = currentProfile(new Date(meal.t));
    var rec = mealPrediction({ bg: bg.v, insulin: meal.insulin, carbs: meal.carbs,
      icr: prof.icr, isf: prof.isf, diaH: prof.diaH, absorbGph: prof.absorbGph,
      atMs: meal.t,
      entries: state.entries,
      contextTreatments: state.treatments.filter(function (tr) {
        return treatmentTime(tr) < meal.t;
      }) });
    if (!rec) return { meal: meal, missingBg: true };
    rec.key = meal.key; rec.bgDiffMin = bg.diffMin;
    rec.backfilled = Date.now() - meal.t > 10 * 60000;
    rec.frozenAt = Date.now();
    store[meal.key] = rec;
    Object.keys(store).forEach(function (k) {
      if (Date.now() - (store[k].at || 0) > 7 * 86400000) delete store[k];
    });
    try { localStorage.setItem('nsMealPredV3', JSON.stringify(store)); } catch (e) { /* optional */ }
    return rec;
  }
  function fmtDose(v) { return (Math.round(v * 10) / 10) + 'U'; }
  function renderMealPrediction(livePred) {
    var rec = null;
    try { rec = frozenMealPrediction(); } catch (e) { rec = null; }
    var diffEl = $('predDiff');
    if (!rec) {
      $('mealPrediction').textContent = '-- mg/dL';
      $('mealPredSummary').textContent = 'likely -- · 120m';
      $('mealPredPoints').innerHTML = '';
      $('mealPredMeta').textContent = 'No meal logged in last 6h';
      diffEl.textContent = '';
      return;
    }
    if (rec.missingBg) {
      $('mealPrediction').textContent = '-- mg/dL';
      $('mealPredSummary').textContent = 'likely -- · 120m';
      $('mealPredPoints').innerHTML = '';
      $('mealPredMeta').textContent = 'Meal ' + fmtTime(rec.meal.t) + ' · BG at meal not available';
      diffEl.textContent = '';
      return;
    }
    $('mealPrediction').textContent = rec.end.center + ' mg/dL';
    $('mealPredSummary').innerHTML = 'likely <b>' + rec.end.low + '–' + rec.end.high + '</b> · 120m';
    $('mealPredPoints').innerHTML = rec.points.map(function (pt) {
      return '<span><b>' + pt.min + 'm</b> ' + pt.center + '</span>';
    }).join('');
    $('mealPredMeta').textContent =
      fmtTime(rec.at) + ' · BG ' + rec.bg + ' · ' + fmtDose(rec.insulin) +
      ' · ' + Math.round(rec.carbs) + 'g · ICR ' + rec.icr +
      (rec.peak.min > 0 ? ' · peak ~' + rec.peak.center + ' at ' + rec.peak.min + 'm' : ' · no rise expected') +
      (rec.trough ? ' · trough ~' + rec.trough.center + ' at ' + rec.trough.min + 'm' : '') +
      (rec.backfilled ? ' · backfilled approx.' : ' · frozen');
    var diff = predictionDifference(rec, livePred);
    diffEl.textContent = diff ?
      'Live 2h centre is ' + (diff.center > 0 ? '+' : '') + diff.center +
      ' mg/dL vs first prediction' : '';
  }
  function render() {
    var p = state.props, prof = currentProfile(), latest = state.latest;
    var delta5 = p.delta ? num(p.delta.scaled != null ? p.delta.scaled : p.delta.mgdl, NaN) : NaN;
    if (!isFinite(delta5) && state.entries.length > 5 && latest) {
      var prev = state.entries[state.entries.length - 6];
      if (prev) delta5 = latest.v - prev.v;
    }
    $('bgValue').textContent = latest ? Math.round(latest.v) : '--';
    $('bgArrow').textContent = trendArrow(delta5);
    $('bgDelta').textContent = 'Δ ' + (isFinite(delta5) ? (delta5 > 0 ? '+' : '') + Math.round(delta5) : '--') + ' mg/dL';
    tickClock();

    var iob = p.iob ? num(p.iob.iob, 0) : 0, cob = p.cob ? num(p.cob.cob, 0) : 0;
    /* v4: display IOB/COB from the same kernels as prediction. */
    var fresh = latest && (Date.now() - latest.t) < 15 * 60000;
    var pred = fresh ? expectedRange(latest.v, iob, cob, prof.icr, prof.isf, delta5,
      { entries: state.entries, treatments: state.treatments, diaH: prof.diaH,
        absorbGph: prof.absorbGph, bias: calibrationBias(latest),
        activity: state.activity,
        ageMin: (Date.now() - latest.t) / 60000 }) : null;
    if (pred && isFinite(pred.iob)) { iob = pred.iob; cob = pred.cob; }
    if (pred) recordPrediction(pred, latest);
    $('prediction').textContent = pred ? pred.center + ' mg/dL' : '-- mg/dL';
    $('livePredSummary').innerHTML = pred ? 'likely <b>' + pred.low + '–' + pred.high + '</b> · 120m' : 'likely -- · 120m';
    if (pred) {
      $('predPoints').innerHTML = pred.points.filter(function (pt) {
        return [30, 60, 90, 120].indexOf(pt.min) >= 0;
      }).map(function (pt) {
        return '<span><b>' + pt.min + 'm</b> ' + pt.center + '</span>';
      }).join('');
      $('predDrivers').textContent = (pred.drivers.length ?
        pred.drivers.slice(0, 4).map(function (d) {
          return d.label + ' ' + (d.value > 0 ? '+' : '') + d.value;
        }).join(' · ') + ' · ' : '') + pred.confidence + ' confidence';
      var ad = pred.adaptation || {};
      $('predMeta').textContent = 'Eventual ~' + pred.eventual +
        ' · peak ~' + pred.peak.center + ' at ' + pred.peak.min + 'm' +
        ' · trough ~' + pred.trough.center + ' at ' + pred.trough.min + 'm' +
        ' · mismatch ×' + (ad.mismatch || 1) + ' · model v4';
    } else { $('predPoints').innerHTML = ''; $('predDrivers').textContent = ''; $('predMeta').textContent = ''; }
    state.prediction = pred;
    renderMealPrediction(pred);

    var basal = p.basal ? num(p.basal.current != null ? p.basal.current : p.basal.basal, prof.basal) : prof.basal;
    var db = p.dbsize ? metricText(p.dbsize.display != null ? p.dbsize.display : p.dbsize) : 'n/a';
    var pump = p.pump ? metricText(p.pump.display != null ? p.pump.display : (p.pump.status != null ? p.pump.status : p.pump), '—') : 'n/a';
    var loop = p.loop ? metricText(p.loop.display, p.loop.lastOkMoment ? 'OK' : '⚠') : 'n/a';
    var upbat = p.upbat ? metricText(p.upbat.display != null ? p.upbat.display : p.upbat) : 'n/a';
    var metrics = [
      ['Min ago', latest ? Math.max(0, Math.round((Date.now() - latest.t) / 60000)) : '--'],
      ['IOB', iob.toFixed(2) + 'U'], ['COB', Math.round(cob) + 'g'], ['Basal', num(basal, 0).toFixed(2) + 'U/h'],
      ['CAGE', ageText(p.cage)], ['SAGE', ageText(p.sage)], ['BAGE', ageText(p.bage)], ['DB', db],
      ['Pump', pump], ['Loop', loop], ['Uploader', upbat],
      ['Target', Math.round(prof.targetLow) + '–' + Math.round(prof.targetHigh)]
    ];
    $('metrics').innerHTML = metrics.map(function (m) {
      return '<div class="metric"><div class="v">' + m[1] + '</div><div class="l">' + m[0] + '</div></div>';
    }).join('');

    var win = windowMs(), dayMode = isDayMode(state.rangeH, state.dayOffset);
    var stats = windowStats(graphEntries(), win.start, dayMode ? win.end - 1 : win.end);
    /* Dexcom/Libre-style: colour by range, TIR ring, GMI, actual-value alerts */
    var hv = document.querySelector('.hero-value');
    hv.className = 'hero-value' + (latest && latest.v < 70 ? ' low' : latest && latest.v > 180 ? ' high' : '');
    var inWin = graphEntries().filter(function(e){return e.t>=win.start&&(dayMode?e.t<win.end:e.t<=win.end)&&e.v>39;});
    state.graphInWin = inWin;
    var tir = inWin.length ? Math.round(100*inWin.filter(function(e){return e.v>=70&&e.v<=180;}).length/inWin.length) : null;
    $('tirValue').textContent = tir==null?'--%':tir+'%';
    $('tirRing').style.strokeDashoffset = String(226*(1-(tir||0)/100));
    $('avgValue').textContent = stats?stats.mean+' mg/dL':'--';
    $('gmiValue').textContent = stats?(3.31+0.02392*stats.mean).toFixed(1)+'%':'--';
    var banner=$('alertBanner'), ageMin=latest?(Date.now()-latest.t)/60000:999;
    if (latest && latest.v<=70){banner.hidden=false;banner.className='alert-banner urgent';banner.textContent='Low glucose — check VitaTok and follow your treatment plan.';}
    else if (ageMin>15){banner.hidden=false;banner.className='alert-banner';banner.textContent='Signal stale — last reading '+Math.round(ageMin)+' min ago.';}
    else banner.hidden=true;
    $('statsText').textContent = statsText(stats); /* plain text, no cards */
    updateDayHeader();
    draw();
  }

  function tickClock() {
    var now = new Date();
    $('clock').textContent = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    if (state.latest) {
      var mins = Math.max(0, Math.round((Date.now() - state.latest.t) / 60000));
      $('bgAge').textContent = mins <= 1 ? '1 min ago' : mins + ' min ago';
    }
  }
  setInterval(tickClock, 5000);

  /* ---------- graph (canvas, from scratch) ---------- */
  function fmtTime(t) {
    return new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
      .replace(' ', '').toLowerCase();
  }
  function draw() {
    var canvas = $('graph'); if (!canvas) return;
    var dpr = window.devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    canvas.width = w * dpr; canvas.height = h * dpr;
    var ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
    var win = windowMs(), prof = currentProfile();
    var dayMode = isDayMode(state.rangeH, state.dayOffset);
    var dom = graphDomain(win.start, win.end, rangeHours(), state.dayOffset === 0 && !dayMode);
    state.domain = dom;
    var padL = 36, padR = 12, padT = 30, padB = 34; /* padT leaves room for meal pills */
    var plotB = h - padB;
    var yMin = 40, yMax = 300;
    var allPts = graphEntries().filter(function (e) { return e.t >= win.start && (dayMode ? e.t < win.end : e.t <= win.end) && e.v > 39; });
    var pts = downsampleEntries(allPts, 480);
    if (allPts.length) { var mx = 0; allPts.forEach(function (e) { if (e.v > mx) mx = e.v; }); yMax = Math.max(220, Math.min(400, mx + 30)); }
    var X = function (t) { return padL + (t - dom.start) / (dom.plotEnd - dom.start) * (w - padL - padR); };
    var Y = function (v) { return padT + (yMax - clamp(v, yMin, yMax)) / (yMax - yMin) * (plotB - padT); };
    state.geom = { X: X, Y: Y, padL: padL, padR: padR, padT: padT, plotB: plotB, w: w, h: h, yMin: yMin, yMax: yMax };
    var muted = getComputedStyle(document.body).getPropertyValue('--muted') || '#93a4b8';
    var line = getComputedStyle(document.body).getPropertyValue('--line') || 'rgba(147,164,184,.18)';
    ctx.font = '11px -apple-system,sans-serif';
    /* target band 80-140 (profile) with edge labels */
    ctx.fillStyle = 'rgba(45,212,191,.10)';
    ctx.fillRect(padL, Y(prof.targetHigh), w - padL - padR, Y(prof.targetLow) - Y(prof.targetHigh));
    ctx.strokeStyle = 'rgba(45,212,191,.32)'; ctx.setLineDash([3, 4]);
    [prof.targetLow, prof.targetHigh].forEach(function (v) {
      ctx.beginPath(); ctx.moveTo(padL, Y(v)); ctx.lineTo(w - padR, Y(v)); ctx.stroke();
    });
    ctx.setLineDash([]);
    ctx.fillStyle='rgba(45,212,191,.8)';ctx.font='bold 10px -apple-system,sans-serif';ctx.textAlign='left';
    ctx.fillText(Math.round(prof.targetLow)+'–'+Math.round(prof.targetHigh),padL+6,Y(prof.targetHigh)+13);
    ctx.font='11px -apple-system,sans-serif';
    /* glucose axis */
    ctx.textAlign = 'right';
    yTicks(yMax).forEach(function (v) {
      ctx.strokeStyle = line; ctx.beginPath();
      ctx.moveTo(padL, Y(v)); ctx.lineTo(w - padR, Y(v)); ctx.stroke();
      ctx.fillStyle = muted; ctx.fillText(String(v), padL - 6, Y(v) + 4);
    });
    /* time axis: adaptive ticks, vertical grid, Now marker */
    ctx.textAlign = 'center';
    timeTicks(dom.start, dom.plotEnd, rangeHours()).forEach(function (t) {
      var x = X(t);
      ctx.fillStyle = muted;
      ctx.fillText(dayMode && t === win.end ? '24:00' : fmtTime(t),
        clamp(x, padL + 16, w - padR - 16), h - 18);
    });
    if (state.dayOffset === 0) {
      var nowX = X(Math.min(Date.now(), win.end));
      ctx.strokeStyle = 'rgba(56,189,248,.35)'; ctx.beginPath();
      ctx.moveTo(nowX, padT); ctx.lineTo(nowX, plotB); ctx.stroke();
      ctx.fillStyle = '#38bdf8'; ctx.font = 'bold 10px -apple-system,sans-serif';
      ctx.fillText('Now', clamp(nowX, padL + 14, w - padR - 14), h - 5);
      ctx.font = '11px -apple-system,sans-serif';
    }
    /* grouped insulin/carbs pills along the top (Option A), faint guide */
    var pillRows = [[], []];
    treatmentMarkers(graphTreatments(), win.start, win.end).forEach(function (mk) {
      var x = X(mk.t);
      ctx.font = 'bold 10px -apple-system,sans-serif';
      var pw = ctx.measureText(mk.label).width + 16;
      var px = clamp(x - pw / 2, padL, w - padR - pw);
      var row = 0;
      while (row < 1 && pillRows[row].some(function (u) {
        return px < u[1] + 4 && px + pw > u[0] - 4;
      })) row++;
      pillRows[row].push([px, px + pw]);
      var py = 2 + row * 22;
      ctx.strokeStyle = 'rgba(147,164,184,.35)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, py + 18); ctx.lineTo(x, plotB); ctx.stroke();
      ctx.fillStyle = mk.carbs > 0 ? '#fbbf24' : '#38bdf8';
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(px, py, pw, 18, 9);
      else ctx.rect(px, py, pw, 18);
      ctx.fill();
      ctx.fillStyle = '#2d2005'; ctx.textAlign = 'center';
      ctx.fillText(mk.label, px + pw / 2, py + 13);
      ctx.font = '11px -apple-system,sans-serif';
    });
    if (pts.length > 1) {
      /* Option A dot trace: faint connector, dots colour-by-range,
         broken at sensor gaps >15 min */
      ctx.lineWidth = 1; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      for (var j = 1; j < pts.length; j++) {
        if (pts[j].t - pts[j - 1].t > 15 * 60000) continue;
        ctx.strokeStyle = 'rgba(147,164,184,.35)';
        ctx.beginPath(); ctx.moveTo(X(pts[j - 1].t), Y(pts[j - 1].v));
        ctx.lineTo(X(pts[j].t), Y(pts[j].v)); ctx.stroke();
      }
      var rDot = dotRadius(rangeHours());
      pts.forEach(function (e) {
        ctx.fillStyle = glucoseColor(e.v);
        ctx.beginPath(); ctx.arc(X(e.t), Y(e.v), rDot, 0, 7); ctx.fill();
      });
      var last = pts[pts.length - 1];
      /* prediction cone: full trajectory band + centre (Loop-style) */
      if (state.prediction && state.prediction.points && state.dayOffset === 0 && !dayMode && dom.futureMs > 0) {
        var ptsP = state.prediction.points.filter(function (pt) {
          return last.t + pt.min * 60000 <= dom.plotEnd + 60000;
        });
        if (ptsP.length > 1) {
          ctx.fillStyle = 'rgba(56,189,248,.08)'; ctx.beginPath();
          ptsP.forEach(function (pt, i) {
            var x = X(last.t + pt.min * 60000), y = Y(pt.high);
            i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
          });
          ptsP.slice().reverse().forEach(function (pt) {
            ctx.lineTo(X(last.t + pt.min * 60000), Y(pt.low));
          });
          ctx.closePath(); ctx.fill();
          ctx.setLineDash([4, 4]); ctx.strokeStyle = 'rgba(56,189,248,.65)'; ctx.lineWidth = 1.5; ctx.beginPath();
          ptsP.forEach(function (pt, i) {
            var x = X(last.t + pt.min * 60000), y = Y(pt.center);
            i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
          });
          ctx.stroke(); ctx.setLineDash([]);
          var lastP = ptsP[ptsP.length - 1];
          ctx.fillStyle = 'rgba(56,189,248,.85)'; ctx.textAlign = 'center'; ctx.font = 'bold 10px -apple-system,sans-serif';
          ctx.fillText(lastP.low + '–' + lastP.high,
            clamp(X(last.t + lastP.min * 60000), padL + 26, w - padR - 26),
            Math.max(padT + 10, Y(lastP.high) - 6));
          ctx.font = '11px -apple-system,sans-serif';
        }
      }
      ctx.fillStyle = glucoseColor(last.v); ctx.beginPath(); ctx.arc(X(last.t), Y(last.v), 5.5, 0, 7); ctx.fill();
      ctx.strokeStyle = getComputedStyle(document.body).getPropertyValue('--bg') || '#070b12';
      ctx.lineWidth = 2.5; ctx.stroke();
      /* scrub crosshair */
      if (state.scrub) {
        var sx = X(state.scrub.t), sy = Y(state.scrub.v);
        ctx.strokeStyle = 'rgba(245,248,252,.75)'; ctx.lineWidth = 1.4; ctx.beginPath();
        ctx.moveTo(sx, padT); ctx.lineTo(sx, plotB); ctx.stroke();
        ctx.fillStyle = '#38bdf8'; ctx.beginPath(); ctx.arc(sx, sy, 6, 0, 7); ctx.fill();
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
      }
    } else {
      ctx.fillStyle = muted; ctx.textAlign = 'center';
      ctx.fillText('No readings in this window', w / 2, h / 2);
    }
  }
  window.addEventListener('resize', draw);

  /* ---------- controls ---------- */
  var seg = $('rangeSeg');
  function syncRangePills() {
    seg.querySelectorAll('button').forEach(function (x) {
      var on = x.dataset.range === String(state.rangeH);
      x.classList.toggle('active', on);
      x.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  RANGES.forEach(function (r) {
    var b = document.createElement('button');
    b.textContent = r === 'day' ? 'Day' : r + 'h';
    b.dataset.range = String(r);
    b.setAttribute('role', 'tab');
    b.onclick = function () {
      state.rangeH = r; state.scrub = null; $('scrubTip').hidden = true;
      if (r !== 'day' && state.dayOffset < 0) state.dayOffset = 0; /* hours = live today */
      syncRangePills(); updateDayHeader();
      if (state.dayOffset === 0) {
        if (state.liveCoverStart != null && state.liveCoverStart <= windowMs().start) render();
        else loadLive(false);
      } else loadGraph();
    };
    seg.appendChild(b);
  });
  syncRangePills();
  $('prevDay').onclick = function () { changeDay(state.dayOffset - 1); };
  $('nextDay').onclick = function () { if (state.dayOffset < 0) changeDay(state.dayOffset + 1); };
  /* Touch: slow drag = scrub readout; quick flick = change day.
     Mouse hover/drag scrubs on desktop. */
  var graphEl = $('graph'), touch = null;
  function scrubAt(clientX) {
    if (!state.geom || !state.domain) return;
    var rect = graphEl.getBoundingClientRect();
    var x = clientX - rect.left, g = state.geom, dom = state.domain;
    var t = dom.start + (x - g.padL) / (g.w - g.padL - g.padR) * (dom.plotEnd - dom.start);
    var win = windowMs();
    var inWin = state.graphInWin || graphEntries().filter(function (e) { return e.t >= win.start && e.t <= win.end && e.v > 39; });
    var info = scrubInfo(inWin, graphTreatments(), clamp(t, win.start, win.end - 1));
    if (!info) return;
    state.scrub = info; draw();
    var tip = $('scrubTip');
    tip.innerHTML = '<b>' + info.v + ' mg/dL</b> · ' + fmtTime(info.t) +
      (info.delta != null ? ' · Δ ' + (info.delta > 0 ? '+' : '') + info.delta : '') +
      (info.treatments.length ? '<br>' + info.treatments.join('<br>') : '');
    tip.hidden = false;
    var sx = state.geom.X(info.t);
    var half = Math.min(tip.offsetWidth / 2 + 4, g.w / 2);
    tip.style.left = clamp(sx, half, Math.max(half, g.w - half)) + 'px';
  }
  function endScrub() { state.scrub = null; $('scrubTip').hidden = true; draw(); }
  graphEl.addEventListener('pointerdown', function (e) {
    touch = { x: e.clientX, t: Date.now(), moved: false };
    graphEl.setPointerCapture && e.pointerId != null && graphEl.setPointerCapture(e.pointerId);
    scrubAt(e.clientX);
  });
  graphEl.addEventListener('pointermove', function (e) {
    if (touch) { if (Math.abs(e.clientX - touch.x) > 6) touch.moved = true; scrubAt(e.clientX); }
    else if (e.pointerType === 'mouse') scrubAt(e.clientX);
  });
  graphEl.addEventListener('pointerup', function (e) {
    var dx = touch ? e.clientX - touch.x : 0, dt = touch ? Date.now() - touch.t : 999;
    touch = null;
    if (Math.abs(dx) > 80 && dt < 280) {
      endScrub();
      if (dx > 0) changeDay(state.dayOffset - 1);
      else if (state.dayOffset < 0) changeDay(state.dayOffset + 1);
    }
  });
  graphEl.addEventListener('pointercancel', function () { touch = null; endScrub(); });
  graphEl.addEventListener('pointerleave', function (e) { if (e.pointerType === 'mouse' && !touch) endScrub(); });
  $('prevDay').addEventListener('click', endScrub);
  $('nextDay').addEventListener('click', endScrub);

  function sheet(id, open) {
    $(id).hidden = !open; $('sheetBackdrop').hidden = !open;
  }
  $('menuBtn').onclick = function () { sheet('menuSheet', true); };

  /* ---------- AI chat (full UI in sheet; admin-only server API) ---------- */
  var aiHistory = [], aiProviders = [], aiConfigured = false, aiInFlight = false, aiLoaded = false;
  /* Admin API requires the API_SECRET session, not a readable subject
     token/JWT, so prefer the stored api-secret hash over any JWT. */
  function aiHeaders() {
    var hash = null;
    try { hash = localStorage.getItem('apisecrethash'); } catch (e) { /* ignore */ }
    if (hash) return { 'api-secret': hash };
    return headers();
  }
  function aiApi(path, opts) {
    opts = opts || {};
    var controller = window.AbortController ? new window.AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, 75000) : null;
    return fetch(path, { method: opts.method || 'GET', credentials: 'same-origin',
      headers: Object.assign({ 'Content-Type': 'application/json' }, aiHeaders()),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: controller ? controller.signal : undefined
    }).then(function (r) {
      return r.text().then(function (text) {
        if (timer) clearTimeout(timer);
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (!r.ok) {
          var err = new Error((data && data.error) || ('Request failed (' + r.status + ')'));
          err.status = r.status; throw err;
        }
        if (data === null) throw new Error('Unexpected response from server');
        return data;
      });
    }).catch(function (err) {
      if (timer) clearTimeout(timer);
      if (err && err.name === 'AbortError') throw new Error('Request timed out — please try again');
      throw err;
    });
  }
  function aiScroll() {
    var log = $('aiLog');
    if (window.requestAnimationFrame) requestAnimationFrame(function () { log.scrollTop = log.scrollHeight; });
    else log.scrollTop = log.scrollHeight;
  }
  function aiAdd(role, text) {
    var div = document.createElement('div');
    div.className = 'ai-msg ai-' + role;
    div.textContent = text;
    $('aiLog').appendChild(div); aiScroll();
    return div;
  }
  function aiRefreshControls() {
    var enabled = aiConfigured && !aiInFlight;
    $('aiInput').disabled = !enabled;
    $('aiSend').disabled = !enabled;
    $('aiProvider').disabled = !enabled;
    $('aiSend').textContent = aiInFlight ? '…' : 'Send';
  }
  function aiAuthError(err) {
    return err && (err.status === 401 || err.status === 403);
  }
  function aiLoadProviders() {
    $('aiState').textContent = 'Checking…';
    return aiApi('/api/ai/providers').then(function (j) {
      aiProviders = (j && j.providers) || [];
      var sel = $('aiProvider');
      sel.innerHTML = '';
      aiProviders.forEach(function (pr) {
        var opt = document.createElement('option');
        opt.value = pr.id; opt.textContent = pr.label + ' · ' + pr.model;
        sel.appendChild(opt);
      });
      var def = aiProviders.filter(function (pr) { return pr.id === j.defaultProvider; })[0] || aiProviders[0];
      if (def) sel.value = def.id;
      sel.hidden = aiProviders.length < 2;
      aiConfigured = aiProviders.length > 0;
      aiLoaded = true;
      $('aiState').textContent = def ?
        'AI chat is enabled (' + def.label + ' · ' + def.model + '). Pattern explanations only — never insulin doses.' :
        'AI chat is not set up on this site yet (no API key).';
      aiRefreshControls();
      if (aiConfigured) $('aiInput').focus();
    }).catch(function (err) {
      aiConfigured = false; aiLoaded = false;
      $('aiState').textContent = aiAuthError(err) ?
        'Admin sign-in required for AI chat. Sign in with your API secret (a readable token cannot use AI chat), then reopen.' :
        'AI chat unavailable: ' + (err.message || 'request failed');
      if (aiAuthError(err)) showAuth();
      aiRefreshControls();
    });
  }
  function aiSend() {
    var text = $('aiInput').value.trim();
    if (!text || aiInFlight || !aiConfigured) return;
    $('aiInput').value = '';
    aiAdd('user', text);
    var messages = aiHistory.concat([{ role: 'user', content: text }]).slice(-10);
    aiInFlight = true; aiRefreshControls();
    var loading = aiAdd('loading', 'Thinking…');
    aiApi('/api/ai/chat', { method: 'POST',
      body: { provider: $('aiProvider').value, messages: messages } })
      .then(function (data) {
        var reply = data && typeof data.reply === 'string' ? data.reply.trim() : '';
        if (!reply) throw new Error('AI returned an empty reply — please try again');
        aiHistory.push({ role: 'user', content: text });
        aiHistory.push({ role: 'assistant', content: reply });
        aiHistory = aiHistory.slice(-20);
        loading.remove(); aiAdd('assistant', reply);
      }).catch(function (err) {
        loading.remove();
        aiAdd('error', aiAuthError(err) ?
          'Admin sign-in required. Sign in with your API secret, then try again.' :
          (err.message || 'Request failed'));
        if (aiAuthError(err)) { aiConfigured = false; showAuth(); }
      }).then(function () {
        aiInFlight = false; aiRefreshControls();
        if (!$('aiInput').disabled) $('aiInput').focus();
      });
  }
  $('aiBtn').onclick = function () {
    sheet('aiSheet', true);
    if (!aiLoaded) aiLoadProviders();
    else if (aiConfigured) $('aiInput').focus();
    aiScroll();
  };
  $('aiForm').addEventListener('submit', function (e) { e.preventDefault(); aiSend(); });
  $('aiInput').addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); aiSend(); }
  });
  $('aiProvider').addEventListener('change', function () {
    var def = aiProviders.filter(function (pr) { return pr.id === $('aiProvider').value; })[0];
    if (def) $('aiState').textContent = 'AI chat is enabled (' + def.label + ' · ' + def.model + '). Pattern explanations only — never insulin doses.';
  });
  $('aiClear').onclick = function () {
    aiHistory = [];
    $('aiLog').innerHTML = '';
    aiAdd('assistant', 'Chat cleared. Ask about your glucose patterns, meals or reports.');
  };
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !$('aiSheet').hidden) sheet('aiSheet', false);
  });
  $('sheetBackdrop').onclick = function () { sheet('menuSheet', false); sheet('aiSheet', false); };
  document.querySelectorAll('[data-close]').forEach(function (b) {
    b.onclick = function () { sheet('menuSheet', false); sheet('aiSheet', false); };
  });

  /* ---------- boot: token exchange, then poll ---------- */
  function boot() {
    var token = new URLSearchParams(location.search).get('token');
    var statusUrl = '/api/v1/status.json' + (token ? '?token=' + encodeURIComponent(token) : '');
    fetch(statusUrl, { headers: headers(), credentials: 'same-origin' })
      .then(function (r) { if (!r.ok) throw new Error('auth'); return r.json(); })
      .then(function (s) {
        if (s.authorized && s.authorized.token) state.jwt = s.authorized.token;
        load();
      }).catch(function () { showAuth(); });
  }
  boot();
  setInterval(function () { if (!document.hidden) loadLive(true); }, 30000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) loadLive(true); });
})();
