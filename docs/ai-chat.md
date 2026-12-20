# AI chat + modern UI (fork prototype)

Admin-only AI chat panel inside Nightscout, switchable between Groq, OpenAI and
Anthropic, plus a responsive overlay UI (`static/css/modern.css`) that works
on mobile/PWA and desktop. Nightscout core, plugins, settings, admin and
profile pages are unchanged; removing the modern.css/ai-chat.js includes in
`views/index.html` rolls the UI back.

## Env vars (server secrets only, never in code/chat/browser)
- `AI_CHAT_ENABLED=true` — feature flag; routes 404 and panel hidden if unset
- `GROQ_API_KEY`, `GROQ_MODEL` (optional provider; default `openai/gpt-oss-120b`, OpenAI-compatible endpoint)
- `OPENAI_API_KEY`, `OPENAI_MODEL` (optional provider)
- `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` (optional provider)
- `AI_DEFAULT_PROVIDER=groq|openai|anthropic`
- `AI_RATE_LIMIT_PER_HOUR=30`, `AI_MAX_TOKENS=500`, `AI_TIMEOUT_MS=55000`

Only configured providers appear in the selector. Keys are used only in
server-side provider headers and never returned to the browser.

## Safety
- Admin-only: API_SECRET session required; subject tokens (e.g. readable
  follow/muse) and anonymous requests are denied, so tokens cannot spend
  API money.
- Hard server-side system prompt: pattern explanations only; never insulin
  doses, dose/ICR/ISF/basal changes, or diagnosis. CGM app remains the
  treatment source.
- Minimised context: latest glucose, 6h summary, capped 24h treatments,
  stored-profile summary flagged as possibly placeholder. No identifiers.
- Rate limit + max tokens (default 500) + 55s provider timeout (client 75s). Groq gpt-oss uses low reasoning effort, hidden reasoning, max_completion_tokens; context capped ~3k chars, last 6 messages, 3-day summary. Chat history in browser
  memory only; replies rendered as text.

## Deploy (separate approval)
Fork on GitHub, build image via Actions to GHCR, add env vars in Northflank
(keys entered by the user in secrets), swap service image, verify
unauthenticated denial and both providers. Rollback: restore
`nightscout/cgm-remote-monitor:latest`; DB/URL/API_SECRET/uploads unchanged.

## Analysis, prediction, meal and health (extension)
All routes admin-only under `/api/ai`, feature-flagged as above:
- `GET /analysis?window=24|168|336` — deterministic TIR/avg/SD/CV/GMI-estimate,
  hypo/hyper episodes, overnight 00–06, post-meal excursions, ICR/correction
  pattern observations for clinician discussion only, health summary,
  prediction. Queries entries/treatments/activity collections directly
  (in-memory ddata only holds ~2 days).
- `GET /prediction` — damped-slope 30/60/120-min projection with uncertainty
  band and not-for-treatment disclaimer; refuses stale/insufficient data.
- `POST /meal-estimate` — text and/or jpeg/png/webp photo (≤4MB) to the chosen
  provider (vision model required for photos); returns carb range/confidence.
  `POST /meal-log` — logs carbs only after explicit user confirmation;
  insulin fields are rejected, never auto-logged.
- `GET/POST /health` — activity/sleep/heart-rate records in the existing
  activity collection. Apple Health is on-device: the Northflank server cannot
  pull it; a phone-side sync (app/Shortcut/export) must POST records, or the
  user enters them manually.
- Chat context now includes the deterministic 7-day analysis + projection;
  the model explains numbers, it does not compute doses.
- Optional env: `AI_TIMEZONE` (default Asia/Kolkata).

## UI notes
The AI button is always shown to admin users. If AI is disabled or no
provider key is configured, the panel explains the Northflank setup steps
instead of hiding. Chart layout: modern.css must keep
`#chartContainer{position:relative!important;top:auto!important;height:...!important}`
because upstream JS writes inline top/height for an absolutely-positioned
chart; without the overrides the graph is pushed below the fold.

## UI v3 (screenshot-driven, 2026-12-17 22:12 iPhone)
Phone still showed huge stacked BG/clock cards, wrapping Hours, no graph on
first screen, toolbar title "N.", no visible AI button — stale cached
modern.css (no cache-busting) plus oversized v2 header. v3: compact grid
header via display:contents (BG 56px + clock, small pill chip rows, one-row
Hours), graph clamp(340px,50dvh,560px) on first screen at 390x844
(budget ~668px to graph bottom), floating "AI Chat" FAB bottom-right
(always visible for admin, setup panel if no key), and ?v=3 cache-busting
on modern.css/ai-chat.js in views/index.html. Bump the ?v= on UI changes.
