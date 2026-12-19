# New UI feature matrix (researched 2026-12-18, no assets/code copied)

| App | Best features observed | Adopted in new UI |
|---|---|---|
| Dexcom G7 + Clarity | Hero value+trend arrow, colour by range, 3/6/12/24h graph, target band, event logging (+), TIR/average/GMI cards 3–90d, Urgent Low Soon predictive alert, quiet modes | Hero+colour, range selector, target band, + Careportal, TIR ring + GMI, predictive low banner |
| FreeStyle LibreLink | 1-min readings, colour in-range, low/high/signal-loss alarms, TIR + Daily Patterns (AGP percentiles), logbook notes | Signal-loss/stale banner, TIR, reports summary, day scroll |
| Tidepool | Daily view: glucose + carb circles + bolus bars + basal, Basics stats, AGP reports | Meal/insulin markers on graph, stats row, reports link |
| Sugarmate | Fast glanceable dashboard, daily summary email, watch/widget surfaces | Glanceable hero, widget-style cards, morning/evening briefings via Muse |
| xDrip+ | Deep stats, AGP, predictive alerts, every value visible, calibration | All-values grid, prediction cone, Max/Mean/Low |
| Loop | Prediction curve hours ahead, IOB/COB prominent, safety limits | Prediction cone + expected range, IOB/COB metrics |
| Gluroo | Photo carb estimate, fast logging, widgets/Live Activity, AI ask-your-data, sharing crew | AI pill (Muse agent), meal markers, PWA manifest |
| Nightscout Follow | Lock-screen/widget glucose, IOB/COB, TIR/GMI | TIR ring, GMI, all values |
| Diabox / Shuggah | Simple Libre glance, alarms, widgets | Minimal hero, alert banner |

Design rules: one hero number, colour = range state, prediction always visible,
every Nightscout value present but quiet, graph is the centrepiece, reports
summary (TIR/GMI/average) on dashboard, alerts as banner not noise.
Estimate/display only; VitaTok remains treatment/alert source. No dose advice.

## Graph display v21 (researched 2026-12-19)
- Dexcom G7/LibreLink: segmented 1–24h range, target band, colour-by-range line, clear time/glucose axes.
- Loop: reserved future space so prediction cone is fully visible, dashed centre line + range label.
- Tidepool: insulin/carbs as bottom event lane with dose labels, not cluttering the trace.
- xDrip+: touch scrub crosshair with time, value, delta and nearby treatments; Max/Mean/Low/readings stat tiles.
- Sugarmate: glanceable day title + Live state; quick flick changes day, slow drag scrubs.
