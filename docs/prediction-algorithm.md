# Prediction algorithm v2

Display/estimate only. No dose advice. VitaTok remains the treatment/alert
source; profile ICR/ISF/DIA come from the user/clinician and are not changed
by this model.

## What other systems do (research summary)

- **Loop**: prediction = insulin effect + carb effect + glucose momentum +
  retrospective correction, recomputed on each CGM value; insulin modelled
  with exponential activity curves (separate ultra-rapid Fiasp/Lyumjev curve).
  https://github.com/loopkit/loopdocs/blob/HEAD/docs/operation/algorithm/prediction.md
- **OpenAPS oref / AndroidAPS**: eventual BG from current BG and IOB, plus
  deviation = observed delta minus BGI (expected change from insulin
  activity); separate IOB / COB / UAM prediction lines; bilinear carb
  absorption with remaining carb time extending as COB falls.
  https://openaps.org/reference-design.html
  https://wiki.aaps.app/en/dev/DailyLifeWithAaps/AapsScreens.html
- **Fiasp timing**: onset of glucose-lowering effect ~16-20 min, peak effect
  ~1.5-2.2 h, duration ~5-7 h in labelling; this user's profile DIA is 4 h,
  used here as the modelling horizon (not a recommendation to change it).
  https://rxdruglabels.com/lib/rx/rx-meds/fiasp/page/4/

Dexcom/Libre/Tidepool/Gluroo do not publish a comparable open prediction
model; their contribution here is presentation (range, cone, drivers).

## Model

For each horizon h in {0,15,30,45,60,90,120} min:

    centre(h) = current
              + Σ meals  grams·(ISF/ICR)·[Fc(age+h) − Fc(age)]
              − Σ doses  units·ISF·[Fi(age+h) − Fi(age)]
              + deviation · 35·(1 − e^(−h/35))        (capped ±45)
              + calibrationBias · min(1, h/60)          (capped ±25)

- `Fi`: gamma activity CDF, k=2.2, θ=DIA/3.2 (peak ≈90 min at DIA 4 h),
  renormalised to complete by DIA. Only effect *still to come* in the
  horizon counts — the old model subtracted 70% of all IOB×ISF at once.
- `Fc`: gamma absorption CDF, k=2.0; duration = meal grams / absorption
  rate (profile, default 20 g/h), clamped 1.5–5 h, peak ≈45–60 min.
- Deviation: weighted-regression slope over the last 25 min minus the slope
  insulin/carbs already explain (oref BGI idea), capped ±1.4 mg/dL/min and
  decayed with τ=35 min (Loop momentum/retrospective correction idea), so
  trend is not double-counted.
- If only aggregate IOB/COB exist (no logged treatments), one synthetic
  dose/meal at assumed age 60/45 min is scaled to match IOB/COB, and
  confidence is reduced.
- Calibration: the phone stores its own +60 min predictions (max one per
  15 min, 3 days), scores them against later readings, and applies the
  median error (≥4 samples, capped ±25) — retrospective correction.
- Uncertainty: σ grows with horizon, insulin/carb effect size, momentum,
  staleness, assumed treatments and recent variability; shown range is
  centre ±1.28σ (~80% interval), clamped 40–400 with soft compression of
  extreme centres. Confidence High/Medium/Low from freshness/data quality.
- UI shows 30/60/90/120 centre values, 2 h range, main drivers
  (Insulin/Carbs/Trend at 120 min) and confidence; graph cone is the full
  trajectory band.

## Validation

Synthetic backtest (`node scripts/prediction-backtest.js`, 400 simulated
meals, truth from the same curve family with jittered DIA/absorption,
deviation and noise — so it favours v2 and is **not** clinical validation):

| Horizon | Old MAE | v2 MAE | Range coverage |
|---|---|---|---|
| 30m | 44.0 | 9.7 | 88% |
| 60m | 46.5 | 17.6 | 86% |
| 90m | 42.8 | 24.3 | 84% |
| 120m | 41.4 | 27.9 | 83% |

Real accuracy depends on logged carbs/insulin accuracy, ICR/ISF/DIA,
meal composition, activity and sensor lag. Calibration bias adapts the
centre from this phone's own recent errors over time.
