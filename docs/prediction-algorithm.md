# Prediction algorithm v3 (MPC-style scenario ensemble)

Display/estimate only. **No dose recommendations, no control.** VitaTok
remains the treatment/alert source. Profile ICR/ISF/DIA come from the
user/clinician and are never changed by this model; adaptation below only
scales this display prediction and is bounded/shrunk toward the profile.

## Deep study: how hybrid closed-loop / pump algorithms predict

| System | Algorithm family | Prediction / adaptation ideas | What v3 borrows (prediction-only) |
|---|---|---|---|
| **Loop** (open source) | MPC-style effect sum, recomputed each CGM | Predicted glucose = insulin effect + carb effect + retrospective correction + momentum (momentum blended, not simply added); exponential insulin curves incl. ultra-rapid | Effect decomposition, deviation without double-counting trend, retrospective correction, per-dose/per-meal curves |
| **OpenAPS oref0/oref1** | Rule-based eventual-BG + deviation | Eventual BG = current − ISF×IOB (+ carbs); BGI = insulin activity × ISF; deviation = observed delta − BGI; separate IOB / COB / UAM prediction lines; minGuardBG | Eventual BG, BGI/deviation split, UAM term, trough timing |
| **AndroidAPS SMB/UAM/autosens/DynISF** | oref1 + SMB micro-boluses (control — not borrowed) | UAM detects unannounced meals from unexplained rise; autosens reviews 8h/24h deviations (excluding carb deviations) and adjusts ISF/basal/ICR; DynamicISF adapts ISF from TDD + current/predicted BG | Autosens-like sensitivity factor from non-meal deviations; UAM detection. **Not** SMB, **not** DynISF dosing, profile untouched |
| **CamAPS FX** | Adaptive treat-to-target MPC | Initialised from TDD/weight; automatically estimates/adjusts insulin sensitivity, active insulin time, carbohydrate bioavailability; learns overall/diurnal/meal patterns; Ease-off/Boost modes | Learned sensitivity + carb bioavailability/absorption adaptation, scenario evaluation over horizon |
| **Tandem Control-IQ** | MPC, 30-min prediction | Modulates basal from 30-min predicted glucose, ISF, IOB; fixed DIA 5h, correction target 110 | Short-horizon scenario thinking; 30m point emphasised. No basal/correction logic |
| **Omnipod 5 SmartAdjust** | MPC, 60-min prediction | Microboluses every 5 min from current + 60-min predicted glucose, IOB, target; adaptive basal from total daily insulin, updated per Pod | 60m point, adaptation from insulin history. No microbolus logic |
| **Medtronic SmartGuard 780G** | PID with insulin feedback (+ fuzzy-logic heritage) | Adjusts basal every 5 min from current SG, distance/time from target, rate of change, estimated total insulin; adapts ISF daily from TDD | Rate-of-change + persistence (deviation/drift) terms, daily-scale sensitivity adaptation idea |
| **Dexcom G7** | Predictive alert only (proprietary) | Urgent Low Soon: warns up to 20 min before predicted ≤55 mg/dL | Trough timing / predicted-low visibility; no alert replacement — VitaTok alerts remain authoritative |

Sources:
- Loop: https://loopkit.github.io/loopdocs/operation/algorithm/prediction
- OpenAPS: https://openaps.org/reference-design.html and
  https://openaps.readthedocs.io/en/dev/docs/While You Wait For Gear/Understand-determine-basal.html
- AndroidAPS: https://androidaps.readthedocs.io/en/3.3/DailyLifeWithAaps/KeyAapsFeatures.html
  and https://wiki.aaps.app/en/latest/DailyLifeWithAaps/DynamicISF.html
- CamAPS FX / AID comparison: https://pmc.ncbi.nlm.nih.gov/articles/PMC11535386/
  and https://pmc.ncbi.nlm.nih.gov/articles/PMC10226452/table/T1/
- Control-IQ: https://pmc.ncbi.nlm.nih.gov/articles/PMC10053516/
- Omnipod 5: https://www.omnipod.com/hcp/blog/tips-guidelines/switching-from-AID-to-Omnipod5
- SmartGuard/AID table: https://pmc.ncbi.nlm.nih.gov:443/articles/PMC11457686/table/Tab1/
- Dexcom G7: https://www.dexcom.com/en-us/all-access/dexcom-cgm-explained/g7-overview

Commercial algorithms are proprietary; the table summarises published
descriptions only. Nothing here copies their code or dosing logic.

## v3 model

For horizons 0/15/30/45/60/90/120 min (extended 180/240/360 for
eventual/peak/trough), seven weighted scenarios are simulated MPC-style
and combined:

| Scenario | Weight | Variation |
|---|---|---|
| Base | 0.34 | Adapted parameters as estimated |
| More sensitive | 0.12 | Sensitivity ×1.10, DIA ×0.94, carbs ×0.96, absorption ×1.10 |
| More resistant | 0.12 | Sensitivity ×0.90, DIA ×1.06, carbs ×1.04, absorption ×0.90 |
| Fast carbs | 0.12 | Absorption ×1.35, carb scale ×1.04 |
| Slow/long carbs | 0.12 | Absorption ×0.68, carb scale ×1.07 (fat/protein tail) |
| UAM persists | 0.09 | Deviation ×1.5, UAM ×1.7 |
| Deviation fades | 0.09 | Deviation ×0.25, UAM ×0.3 |

Each scenario centre:

    centre(h) = current
      + Σ meals  grams·(ISF/ICR)·carbScale·[Fc(age+h) − Fc(age)]
      − Σ doses  units·ISF·sensitivity·[Fi(age+h) − Fi(age)]
      + retrospective(h)   deviation, τ=35m, capped ±50
      + UAM(h)             unexplained-rise term, τ=75m, capped +75
      + drift(h)           adapted endogenous drift, τ=90m
      + activity(h)        ≤0, from activity/Exercise if available
      + calibration(h)     phone's own past +60m median error, capped ±25

- `Fi`: gamma insulin-action CDF, k=2.2, peak ≈90 min at profile DIA
  (user DIA 4h for Fiasp modelling). `Fc`: gamma carb-absorption CDF,
  duration = grams / absorption rate (profile 20 g/h), clamped 1.5–5h.
  Only effect *still to come* counts.
- **Deviation** (oref BGI / Loop momentum): robust 25-min observed slope
  minus slope insulin/carbs/drift already explain — trend is not
  double-counted. Positive deviation with little COB explained is split
  into **UAM** (longer tail); the rest is retrospective correction.
- **Autosens-like sensitivity adaptation:** 15-min slope intervals over
  the last 8h; non-meal intervals with meaningful insulin activity are
  fit (observed slope vs −insulin-activity, intercept = drift) with
  ridge priors + robust downweighting, shrunk by sample count, bounded
  ×0.70–1.35. Meal intervals are excluded, as in autosens.
- **Carb adaptation:** meal intervals are fit over an absorption-speed
  grid (×0.55–1.8) with carb bioavailability scale fit at each speed,
  prior-penalised, shrunk, bounded scale ×0.65–1.5, absorption ×0.6–1.7.
- **Activity:** Nightscout activity records (steps/heart rate/level,
  last 2h fetched) and Exercise treatments, if present, add a bounded
  negative term (overlap with deviation halved). No activity data →
  term is zero; nothing is invented.
- **Band (v31, tighter):** calibrated *likely range* (~70% target),
  centre shown prominently with the range secondary. Asymmetric
  horizon offsets (120m: −20/+46 before scaling; downside misses are
  compressed by physiology/sensor floor, upside late-carb/UAM misses
  run longer) scaled by weighted scenario IQR/MAD/spread, effect
  size, staleness, assumed IOB/COB, sensor variability and adaptation
  residuals, with small floors and horizon caps. Soft display bounds
  compress extremes instead of pinning the low end at 40 (the old
  1.15σ band double-counted spread + effect size; e.g. 40–113 for a
  56 centre is now 41–105). Scenario low/high extremes are also
  returned. Not a guaranteed interval (synthetic coverage below).
- **Outputs:** 30/60/90/120 centres + band, drivers at 120m (Insulin /
  Carbs / Trend / UAM / Activity / Calibration), confidence
  (score from freshness, spread, UAM/activity, adaptation samples),
  **eventual BG** (360m, with band), **peak and trough value + timing**
  over 0–360m, adaptation factors, and per-scenario 120m/eventual.

## Two predictions: at meal (first) vs live now

- **At meal (first):** computed once when a meal/dose is first seen, from
  BG at meal time, profile ICR/ISF scheduled at that time, dose and
  carbs, plus only prior active treatments/history known at that time
  (nothing after meal time), then
  frozen per treatment in `localStorage` (`nsMealPredV2`, pruned after
  7 days) and never recomputed. Shows peak, trough, 30/60/90/120
  trajectory and 2-hour end range. Backfill for meals first seen late
  uses BG nearest meal time (within 20 min), labelled "backfilled
  approx." Per-device, not server-synced.
- **Live now:** v3 ensemble above, updating every poll, side by side
  with the frozen first prediction plus their 2h-centre difference.

## Validation

Synthetic backtest (`node scripts/prediction-backtest.js`, 400 trials;
truth from the same curve family with per-trial true sensitivity
×0.80–1.25, carb scale ×0.80–1.25, absorption 13–30 g/h, DIA 3.5–4.8h,
drift/deviation process, 25% unannounced meals, 25% activity; 5h
history given to both models). Same curve family favours both models —
**not clinical validation**:

Coverage is CGM-censored (truth clamped to sensor floor/ceiling
40/400, so a band reaching 40 covers a true value at/below floor).
v31 band vs the previous v3 band on the same trials: width
38.8→33.0 / 57.1→46.7 / 66.7→54.6 / 73.9→58.7 mg/dL at
30/60/90/120m, coverage 76/73/78/82% → 70/68/71/71% — narrower at
the ~70% likely-range target instead of an ~80% envelope.

| Horizon | v2 MAE | v3 MAE | v2 coverage | v3 coverage | v2 width | v3 width |
|---|---|---|---|---|---|---|
| 30m | 16.7 | 14.0 | 65% | 70% | 33.5 | 33.0 |
| 60m | 27.0 | 20.7 | 62% | 68% | 47.9 | 46.7 |
| 90m | 32.5 | 23.2 | 62% | 71% | 55.8 | 54.6 |
| 120m | 35.0 | 24.2 | 62% | 71% | 59.4 | 58.7 |

Frozen at-meal 120m (same trials, judged at meal+120m): MAE 46.5,
coverage 52%, width 62.7 — inherently less accurate than live, which
has seen the meal response and adapted; centre is the headline number.
v3 centre MAE is lower than v2 with a narrower band at better
coverage in this synthetic setting. Real accuracy depends on logged
carbs/insulin accuracy, ICR/ISF/DIA, meal composition, activity and
sensor lag. v2 is retained in code (`model: 'v2'`) for comparison.

## History

- v2: single-trajectory insulin/carb curves + deviation + calibration.
- v26: frozen at-meal vs live two predictions.
- v27: v3 MPC-style scenario ensemble + adaptation/UAM/activity,
  eventual/peak/trough, activity fetch, cache v27.
- v31: tighter calibrated likely range (~70%), asymmetric offsets,
  weighted IQR/MAD, soft display bounds, centre prominent, cache v31.
