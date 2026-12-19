# Prediction algorithm v4 (physiological ODE ensemble)

Display/estimate only. **No dose recommendations, no control, profile
ICR/ISF/DIA never changed.** VitaTok remains treatment/alert source.

## Audit: what was wrong in v3 (evidence)

Validation meal 2026-12-19 08:50 IST: BG 137, 9U, 90g, ICR 15,
ISF 70. Actual: 169/182/167/153 mg/dL at 30/60/90/120 min, trough
~109, no low. v3 at-meal centres: 133/110/76/56 (MAE 74).

1. **Insulin and carb curves had nearly identical timing.**
   v3 effect fractions at 30/60/90/120m: insulin .053/.187/.355/.523,
   carbs (90g, 20g/h) .065/.206/.367/.523. With total insulin effect
   9×70=630 vs carb 90×70/15=420, the centre fell from minute zero;
   no meal peak could ever form.
2. **DIA 4h truncation.** Fiasp label PD: first effect ~16–20m,
   peak GIR 91m (0.1U/kg) to 133m (0.4U/kg), return to baseline
   ~5–7h by dose. v3 forced 100% effect by 4h, overstating
   mid-window insulin and deleting the tail. Loop/oref/AAPS use
   exponential activity curves, ultra-rapid peak 55m, model DIA
   5–6h — but their ISF is fitted inside that system; transplanting
   curve or ISF alone is invalid.
3. **Linear effect sums.** `current + carbEffect − insulinEffect`
   ignores glucose-dependent disposal, endogenous glucose
   production/residual secretion (LADA, no basal), and counter-
   regulation; it predicts negative glucose, hidden by soft bounds.
4. **Unidentifiable adaptation.** Sensitivity and carb scale were
   fitted separately; from meal data only their ratio (and a global
   effect scale) is identifiable. Fits traded off arbitrarily.
5. **Carb model.** Single gamma, duration = grams/20g/h, peak
   absorption ~80m for 90g — too late for fast Indian breakfast
   foods (rice dosa GI ~78), no fat/protein slow tail (late rise
   3–5h), no meal-size gastric-emptying stretch.
6. **Inconsistent treatment display.** IOB/COB tiles came from
   Nightscout properties (different curves) while prediction used
   its own; the same dose showed two different IOB values.
7. **Fabricated band.** Asymmetric offsets tuned to synthetic data
   from the same curve family; coverage claims did not transfer.

## Research basis

- **Fiasp:** appearance ~2.5–5m, plasma Tmax ~63m, PD peak
  91–133m by dose, baseline return 5–7h, within-patient variability
  ~18–19%. FDA label; Heise et al.
- **Loop:** prediction = insulin + carb + momentum + retrospective
  correction effects; exponential insulin model, Fiasp peak 55m,
  delay 10m, duration 6h; dynamic carb absorption from observed CGM.
- **OpenAPS/AAPS:** deviation = observed delta − BGI (insulin-only
  expected delta); eventual BG; UAM line; autosens from non-meal
  deviations; bilinear carb absorption, initial rate ~20g/h,
  remaining absorption time extends as COB falls.
- **CamAPS FX:** adaptive MPC learning insulin sensitivity, active
  insulin time, carbohydrate bioavailability (overall/diurnal/meal).
- **Tandem Control-IQ / Omnipod 5 / Medtronic SmartGuard:** MPC
  30m / MPC 60m with TDD adaptation / PID + insulin feedback.
  Prediction-only borrowing: horizon scenario evaluation, slow
  adaptation; no dosing logic copied (proprietary).
- **Fat/protein:** delayed excursions 3–5h, additive; early rise
  dampened. Indian mixed meals: low-GI thali vs high-GI rice/dosa
  differ mainly in appearance timing, not total carbs.
- **Validation literature:** 30/60/120m MAE ~15/25/30 mg/dL is
  typical even for trained models; single-meal parameter fitting
  is not identifiable. Bands must be honest, not tight.

## v4 model

ODE simulation, 5-min steps to 360m, per scenario:

    dG/dt = effectScale·carbAppearance·sqrt(m)
          − effectScale·insulinAction/sqrt(m)·sqrt(G/140)
          − 0.003·(G−115)            glucose effectiveness/EGP balance
          + drift + deviation·exp(−t/50) + activity term

- **Insulin action:** delayed gamma PD kernel, delay 12m, k=2.4,
  θ=45m (activity peak ~75m, tail to ~6h). Scenarios shift timing
  ×0.82/1/1.22. Profile DIA is *not* used as a truncation.
- **Carb appearance:** two-phase gamma mixture. Mixed meal: 66%
  fast (delay 4m, k=2.4, θ=26m) + 34% slow fat/protein tail
  (delay 18m, θ=78m, stretched by meal size). Fast foods
  (juice/idli/dosa/rice/ponganalu in notes): 84% fast. Slow
  (biryani/paratha/fried/paneer/meat): 42% fast. Profile
  absorption g/h scales speed around 20g/h prior.
- **Identifiable parameters only:** mismatch `m` = carb/insulin
  effect ratio and global `effectScale`, fitted jointly with drift
  from 15-min slope residuals over 8h, robust loss, priors
  m~1.28, effectScale~0.68, shrunk when samples are few.
  sens = effectScale/sqrt(m), carbScale = effectScale·sqrt(m).
  Prior m>1 encodes the observed profile inconsistency (breakfast
  ICR 15 vs dose ratio 10 on validation meal); data overrides it.
- **Deviation:** observed 25-min slope minus model-expected rate
  (oref BGI idea), capped ±1.1 mg/dL/min, decays τ=50m. This is
  the UAM/retrospective term; no separate invented UAM amount.
- **Ensemble:** 27 deterministic scenarios (m × insulin timing ×
  carb timing), weighted centre, 15–85% weighted quantiles plus
  horizon noise = likely band. Eventual (360m), peak/trough timing.
- **IOB/COB display:** computed from the same v4 kernels
  (`treatmentStateV4`), replacing Nightscout property values in
  the tiles so display and prediction agree.
- **At-meal (first):** same v4 from BG/ICR/ISF/dose/carbs at meal
  time, frozen; store bumped to `nsMealPredV3` so v3 frozen
  predictions are discarded. **Live:** refits m/effectScale/drift
  and deviation each poll.
- v2/v3 retained (`model:'v2'|'v3'`) only for backtest comparison.

## Validation

Independent-truth synthetic backtest (`scripts/prediction-backtest.js`,
300 trials; truth = lognormal insulin + Weibull carb ODE, different
family from v4 gamma kernels, sensor noise, UAM, activity):

| Horizon | v3 MAE | v4 MAE | v3 cover | v4 cover | v3 width | v4 width |
|---|---|---|---|---|---|---|
| 30m | 18.3 | 16.6 | 62% | 78% | 35.8 | 46.0 |
| 60m | 28.8 | 24.0 | 57% | 67% | 50.6 | 56.0 |
| 90m | 36.7 | 26.9 | 52% | 69% | 58.4 | 62.1 |
| 120m | 44.3 | 30.1 | 47% | 67% | 61.5 | 67.8 |

At-meal 120m synthetic MAE v4 26.1. Coverage ~67-78%, near the
70% likely-band target; do not tighten without more real meals.

Real meal 2026-12-19: v4 centres 159/169/143/114 vs actual
169/182/167/153, MAE 21.5 (v3: 74.0), peak 170@45m, trough
83@240m (actual trough ~109; still low-biased late). Live at
+60m forecast 114 at +180m vs actual ~109. One meal is not
validation; 5–7 logged meals needed before trusting parameters.

## Uncertainty / limits

Carb-count error ±20–30%, dose timing, injection site, activity,
illness, sensor lag/error, endogenous insulin variation. Priors
m=1.28/effectScale=0.68 are starting points from one validation
meal + literature, not physiology constants. If logged meals
disagree, adaptation moves them; profile values for dosing are
unchanged and any change is a clinician decision.

## Sources

- FDA Fiasp label: https://www.accessdata.fda.gov/drugsatfda_docs/label/2018/208751s001lbl.pdf
- Loop prediction: https://github.com/loopkit/loopdocs/blob/HEAD/docs/operation/algorithm/prediction.md
- OpenAPS determine-basal: https://openaps.readthedocs.io/en/dev/docs/While%20You%20Wait%20For%20Gear/Understand-determine-basal.html
- OpenAPS glossary (COB/UAM): https://openaps.readthedocs.io/en/latest/docs/Resources/glossary.html
- AID comparison (CamAPS/Control-IQ/Omnipod/SmartGuard): https://pmc.ncbi.nlm.nih.gov/articles/PMC11457686/
- Fat/protein delayed rise: https://pmc.ncbi.nlm.nih.gov/articles/PMC3836096/
- Rice vs millet dosa GI: https://ijmr.org.in/?view-pdf=1&embedded=true&article=cf7a5a7628849dcf73ab9006bdf235c7mM3yqBvZf8A%3D
- Prediction validation: https://pmc.ncbi.nlm.nih.gov/articles/PMC8307794/
- Walsh DIA/stacking: https://pmc.ncbi.nlm.nih.gov/articles/PMC4454113/

## History

- v2: single-trajectory curves + deviation. v3: scenario ensemble,
  separate sens/carb adaptation (superseded, see audit).
- v4: ODE ensemble, two-phase carbs, identifiable mismatch fit,
  model-consistent IOB/COB, cache v34.
