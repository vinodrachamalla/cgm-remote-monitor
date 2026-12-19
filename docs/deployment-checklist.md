# Deployment checklist — AI chat + modern UI fork

Live site today: Northflank Developer Sandbox (free), service running
`nightscout/cgm-remote-monitor:latest`, MongoDB addon, VitaTok uploading.
Only the service image changes in this deployment. Database, URL,
`API_SECRET`, subject tokens and VitaTok settings are not touched.
Rollback is swapping the image back (see end).

Safety boundary, unchanged in this build: the AI explains patterns only.
It never recommends insulin doses or ICR/ISF/basal changes and never
diagnoses. VitaTok remains the alert/treatment source.

## 1. GitHub fork and image build

1. Fork `nightscout/cgm-remote-monitor` to your own GitHub account.
2. Push branch `ai-chat-modern-ui` to your fork.
3. In the fork, open **Actions** and enable workflows if prompted.
4. Confirm **AI fork CI** passes: `npm ci`, lint, AI tests
   (`tests/ai.test.js`, `tests/ai-analysis.test.js`), production bundle.
5. Confirm **Publish Docker image to GHCR** passes on the branch push.
   It publishes, using the existing `Dockerfile`:
   - `ghcr.io/<your-github-username>/cgm-remote-monitor:ai-chat-modern-ui`
   - `ghcr.io/<your-github-username>/cgm-remote-monitor:sha-<full-commit-sha>`
   - `ghcr.io/<your-github-username>/cgm-remote-monitor:latest`
     (branch builds only; `v*` tags publish the tag name and `sha-…`)
6. In GitHub **Packages**, open the `cgm-remote-monitor` package and set
   its visibility to **Public** so Northflank can pull it without registry
   credentials. (The image contains no secrets; keys are runtime env vars.)
7. Note the exact `sha-…` tag for the build you deploy. Prefer pinning
   that immutable tag in Northflank over `latest`.

No GitHub secrets need to be created: GHCR publishing uses the built-in
`GITHUB_TOKEN` with `packages: write` permission declared in the workflow.

## 2. Northflank environment variables

In Northflank: project **nightscout** → Nightscout service →
**Environment variables / Secrets**. Add the variables below. Enter API
keys yourself in Northflank secrets only — never in code, chat, or the
browser. At least one provider key is required for AI features; configure
both to get the provider switcher. Models must be vision-capable for meal
photos.

| Variable | Value |
| --- | --- |
| `AI_CHAT_ENABLED` | `true` |
| `GROQ_API_KEY` | your Groq key (secret) |
| `GROQ_MODEL` | `openai/gpt-oss-120b` |
| `OPENAI_API_KEY` | your OpenAI key (secret) |
| `OPENAI_MODEL` | `gpt-4o-mini` (or another vision-capable model) |
| `ANTHROPIC_API_KEY` | your Anthropic key (secret) |
| `ANTHROPIC_MODEL` | `claude-3-5-haiku-latest` (or another vision-capable model) |
| `AI_DEFAULT_PROVIDER` | `groq`, `openai` or `anthropic` |
| `AI_RATE_LIMIT_PER_HOUR` | `30` |
| `AI_MAX_TOKENS` | `800` |
| `AI_TIMEZONE` | `Asia/Kolkata` |

Do not change the existing variables: `API_SECRET`, `MONGODB_URI`
(from the `mongodb-secrets` group), `DISPLAY_UNITS=mg/dl`,
`AUTH_DEFAULT_ROLES=denied`, `ENABLE`, `SHOW_PLUGINS`, `CUSTOM_TITLE`,
`TIME_FORMAT`, `LANGUAGE`, `SHOW_RAWBG`, `BASAL_RENDER`.

Set a spending limit in each provider account (OpenAI/Anthropic billing)
as a backstop, in addition to the rate limit and token cap above.

## 3. Image swap

1. Northflank → project **nightscout** → Nightscout service → **Settings /
   Deployment** (image source).
2. Change the image from `nightscout/cgm-remote-monitor:latest` to
   `ghcr.io/<your-github-username>/cgm-remote-monitor:sha-<full-commit-sha>`.
3. Keep compute plan, instance count (1), port 1337 and all env vars as-is.
4. Save and redeploy/restart. Wait for the service to report **Running**
   and check logs for Nightscout listening on port 1337 with no AI errors.
5. Confirm VitaTok readings keep arriving (main view shows a reading
   1–2 minutes old) before testing AI features.

## 4. Verification

Access control first — AI routes must be admin-only:

- [ ] Signed out / incognito: main view asks for authentication;
      `/api/ai/providers` is denied (401/403 or 404 if flag off).
- [ ] With a readable subject token (e.g. `follow`): glucose readable,
      but AI panel/routes denied — readable tokens cannot spend API money.
- [ ] Signed in as Admin (API secret, “Admin authorized”): modern UI
      loads on phone and desktop, Careportal “+” visible, AI panel opens.

AI features, as Admin:

- [ ] Provider selector lists exactly the configured providers
      (both, if both keys set) and defaults to `AI_DEFAULT_PROVIDER`.
- [ ] OpenAI chat: ask “Summarise my last 24 hours” — reply arrives,
      cites analysis numbers, contains no dose recommendation.
- [ ] Anthropic chat: switch provider, same question — reply arrives.
- [ ] Analyse 24h / 7d / 14d: time-in-range, overnight and post-meal
      sections render; ICR/correction notes say clinician discussion only.
- [ ] Predict trend: 30/60/120-minute projection with uncertainty band
      and not-for-treatment disclaimer; stale data is refused.
- [ ] Meal photo: upload a meal photo (jpeg/png/webp, ≤4 MB), get a carb
      range + confidence, edit/confirm, log carbs only; confirm no insulin
      was logged. Note: photo metadata stripping is not implemented —
      avoid photos with sensitive location metadata.
- [ ] Health summary opens (empty until a phone-side sync or manual
      entry posts activity/sleep/heart-rate records; the server cannot
      pull Apple Health directly).
- [ ] Rate limit: repeated rapid requests eventually return 429.
- [ ] No API key appears in page source, browser storage, or logs.

## 5. Rollback

1. Northflank → Nightscout service → image source.
2. Set the image back to `nightscout/cgm-remote-monitor:latest`.
3. Redeploy/restart; confirm Running and fresh VitaTok readings.
4. Optionally set `AI_CHAT_ENABLED=false` (or remove the `AI_*`/provider
   variables) — harmless if left, since the official image ignores them.

Database, history, URL, `API_SECRET`, subject tokens and VitaTok uploads
are unchanged by both deployment and rollback.

## 6. After deployment

- Watch Northflank usage to stay inside the free Sandbox allowance
  (2 services, 1 database, up to $20/month of resources).
- Watch OpenAI/Anthropic usage dashboards for the first week.
- Upstream Nightscout updates: merge `nightscout/cgm-remote-monitor`
  into the fork periodically, re-run CI, publish a new `sha-…` image,
  and repeat sections 3–4. Keep the previous `sha-…` tag noted so you
  can roll back to the last known-good fork build as well.
