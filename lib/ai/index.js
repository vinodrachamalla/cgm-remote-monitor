'use strict';

const { SYSTEM_PROMPT } = require('./prompt');
const { configuredProviders, defaultProvider, callProvider } = require('./providers');
const { buildContext } = require('./context');
const { createRateLimiter } = require('./ratelimit');
const { analyse } = require('./analysis');
const { predict } = require('./prediction');
const { validateHealthRecord, summariseHealth } = require('./health');
const { MEAL_SYSTEM, validateMealInput, parseEstimate, validateCarbLog } = require('./meal');

function isEnabled(env) {
  return String(env.AI_CHAT_ENABLED || '').toLowerCase() === 'true';
}

function sanitizeMessages(input) {
  if (!Array.isArray(input)) return null;
  const cleaned = input
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content.slice(0, 1500) }))
    .filter((m) => m.content.trim().length > 0)
    .slice(-6);
  if (!cleaned.length || cleaned[cleaned.length - 1].role !== 'user') return null;
  return cleaned;
}

// Admin-only: the request must carry a credential, resolve with no subject
// (API_SECRET session, not a subject token such as readable follow/muse),
// and hold the full '*' permission. Readable/admin-role subjects are denied.
function createAdminOnly(ctx) {
  return function adminOnly(req, res, next) {
    const hasCredential = Boolean(
      req.header('api-secret') || req.header('Authorization') ||
      (req.query && (req.query.secret || req.query.token))
    );
    if (!hasCredential || !ctx.authorization || !ctx.authorization.resolveWithRequest) {
      return res.status(401).json({ error: 'Admin authentication required' });
    }
    ctx.authorization.resolveWithRequest(req, (err, permissions) => {
      const ok = !err && permissions && !permissions.subject &&
        ctx.authorization.checkMultiple('*', permissions.shiros);
      if (!ok) return res.status(401).json({ error: 'Admin authentication required' });
      return next();
    });
  };
}

function listAsync(collection, query) {
  return new Promise((resolve) => {
    if (!collection || !collection.list) return resolve([]);
    try {
      const r = collection.list(query, (err, results) => resolve(err ? [] : (results || [])));
      if (r && r.then) r.then((v) => resolve(v || [])).catch(() => resolve([]));
    } catch (e) { resolve([]); }
  });
}
function createAsync(collection, docs) {
  return new Promise((resolve, reject) => {
    if (!collection || !collection.create) return reject(new Error('storage unavailable'));
    try {
      const r = collection.create(docs, (err, created) => err ? reject(err) : resolve(created));
      if (r && r.then) r.then(resolve).catch(reject);
    } catch (e) { reject(e); }
  });
}
// ctx.ddata only holds ~2 days; query collections directly for 7/14d windows.
async function loadWindow(ctx, windowHours, now) {
  const from = now - windowHours * 3600000;
  const [entries, treatments, activity] = await Promise.all([
    listAsync(ctx.entries, { find: { date: { $gte: from } }, sort: { date: 1 } }),
    listAsync(ctx.treatments, { find: { created_at: { $gte: new Date(from - 3*3600000).toISOString() } }, sort: { created_at: 1 } }),
    listAsync(ctx.activity, { find: { created_at: { $gte: new Date(from).toISOString() } }, sort: { created_at: 1 } })
  ]);
  const d = ctx.ddata || {};
  return {
    sgvs: entries.length ? entries : (d.sgvs || []),
    treatments: treatments.length ? treatments : (d.treatments || []),
    activity: activity.length ? activity : (d.activity || [])
  };
}
function createRouter(env, ctx, deps) {
  deps = deps || {};
  const express = require('express');
  const router = express.Router();
  const rateLimit = createRateLimiter(
    Math.max(1, parseInt(env.AI_RATE_LIMIT_PER_HOUR, 10) || 30), deps.nowFn);
  const maxTokens = Math.min(1200, Math.max(100, parseInt(env.AI_MAX_TOKENS, 10) || 500));

  router.use(require('body-parser').json({ limit: '6mb' })); // meal photo data URL
  router.use((req, res, next) => {
    if (!isEnabled(env)) return res.status(404).json({ error: 'AI chat disabled' });
    return next();
  });
  router.use(createAdminOnly(ctx));

  router.get('/providers', (req, res) => {
    const providers = configuredProviders(env);
    res.json({ providers, defaultProvider: defaultProvider(env, providers) });
  });

  router.post('/chat', async (req, res) => {
    const providers = configuredProviders(env);
    if (!providers.length) return res.status(503).json({ error: 'No AI provider configured' });
    const providerId = (req.body && req.body.provider) || defaultProvider(env, providers);
    if (!providers.some((p) => p.id === providerId)) {
      return res.status(400).json({ error: 'Provider not configured' });
    }
    const messages = sanitizeMessages(req.body && req.body.messages);
    if (!messages) return res.status(400).json({ error: 'messages must end with a user message' });
    const limit = rateLimit(req.ip || 'unknown');
    if (!limit.allowed) {
      res.set('Retry-After', String(limit.retryAfterSeconds));
      return res.status(429).json({ error: 'Rate limit exceeded' });
    }
    let context = deps.contextFn ? deps.contextFn() : buildContext(ctx.ddata);
    if (!deps.contextFn) {
      try {
        const now = Date.now();
        const data = await loadWindow(ctx, 72, now);
        const a = analyse(data.sgvs, data.treatments, { windowHours: 72, nowMs: now, timeZone: tz });
        const pr = predict(data.sgvs, { nowMs: now });
        context += '\n3-day summary: ' + JSON.stringify({
          glucose: a.glucose, overnight: a.overnight00_06,
          hypoEpisodes: a.hypoEpisodesBelow70, hyperEpisodes: a.hyperEpisodesAbove180,
          patterns: (a.patternObservations || []).slice(0, 4) });
        if (pr && pr.points) context += '\nTrend projection mg/dL (not for treatment): ' + JSON.stringify(pr.points);
      } catch (e) { /* context stays basic */ }
    }
    const system = SYSTEM_PROMPT + '\n\nCurrent Nightscout context:\n' + context.slice(0, 3000);
    const started = Date.now();
    try {
      const result = await callProvider(providerId, {
        env, system, messages, maxTokens, fetchFn: deps.fetchFn
      });
      console.info('AI chat', providerId, result.model, (Date.now() - started) + 'ms');
      return res.json({ reply: result.text, provider: providerId, model: result.model });
    } catch (err) {
      console.error('AI chat failed', providerId, err.message);
      if (err.code === 'AI_TIMEOUT') return res.status(504).json({ error: err.message });
      if (err.status === 429) return res.status(429).json({ error: 'AI provider rate limit reached — wait a minute and try again' });
      return res.status(502).json({ error: err.message || 'AI provider request failed' });
    }
  });

  const tz = env.AI_TIMEZONE || 'Asia/Kolkata';
  function windowOf(req) {
    const w = parseInt(req.query && req.query.window, 10);
    return [24, 168, 336].includes(w) ? w : 24;
  }
  router.get('/analysis', async (req, res) => {
    const now = Date.now(); const w = windowOf(req);
    const data = deps.dataFn ? await deps.dataFn(w, now) : await loadWindow(ctx, w, now);
    const result = analyse(data.sgvs, data.treatments, { windowHours: w, nowMs: now, timeZone: tz });
    result.health = summariseHealth(data.activity);
    result.prediction = predict(data.sgvs, { nowMs: now });
    return res.json(result);
  });
  router.get('/prediction', async (req, res) => {
    const now = Date.now();
    const data = deps.dataFn ? await deps.dataFn(24, now) : await loadWindow(ctx, 24, now);
    return res.json(predict(data.sgvs, { nowMs: now }));
  });
  router.get('/health', async (req, res) => {
    const now = Date.now(); const w = windowOf(req);
    const data = deps.dataFn ? await deps.dataFn(w, now) : await loadWindow(ctx, w, now);
    return res.json(summariseHealth(data.activity));
  });
  router.post('/health', async (req, res) => {
    const v = validateHealthRecord(req.body);
    if (v.error) return res.status(400).json({ error: v.error });
    try {
      await createAsync(ctx.activity, [v.record]);
      return res.json({ saved: true, record: v.record });
    } catch (e) { return res.status(502).json({ error: 'Health record could not be saved' }); }
  });
  router.post('/meal-estimate', async (req, res) => {
    const providers = configuredProviders(env);
    if (!providers.length) return res.status(503).json({ error: 'No AI provider configured' });
    const providerId = (req.body && req.body.provider) || defaultProvider(env, providers);
    if (!providers.some((p) => p.id === providerId)) return res.status(400).json({ error: 'Provider not configured' });
    const v = validateMealInput(req.body);
    if (v.error) return res.status(400).json({ error: v.error });
    const limit = rateLimit(req.ip || 'unknown');
    if (!limit.allowed) { res.set('Retry-After', String(limit.retryAfterSeconds)); return res.status(429).json({ error: 'Rate limit exceeded' }); }
    try {
      const result = await callProvider(providerId, { env, system: MEAL_SYSTEM,
        messages: [{ role: 'user', content: v.text || 'Estimate carbs in this meal photo.', image: v.image }],
        maxTokens: 400, fetchFn: deps.fetchFn });
      const estimate = parseEstimate(result.text);
      if (!estimate) return res.status(502).json({ error: 'Could not parse carb estimate' });
      return res.json({ estimate, provider: providerId, model: result.model });
    } catch (e) { return res.status(502).json({ error: 'AI provider request failed' }); }
  });
  router.post('/meal-log', async (req, res) => {
    const v = validateCarbLog(req.body);
    if (v.error) return res.status(400).json({ error: v.error });
    try {
      await createAsync(ctx.treatments, [v.treatment]);
      return res.json({ saved: true, carbs: v.treatment.carbs, insulinLogged: false });
    } catch (e) { return res.status(502).json({ error: 'Carb log could not be saved' }); }
  });

  return router;
}

module.exports = createRouter;
module.exports.isEnabled = isEnabled;
module.exports.sanitizeMessages = sanitizeMessages;
module.exports.createAdminOnly = createAdminOnly;
