'use strict';

const assert = require('assert');
const { SYSTEM_PROMPT } = require('../lib/ai/prompt');
const { configuredProviders, defaultProvider, callProvider } = require('../lib/ai/providers');
const { buildContext } = require('../lib/ai/context');
const { createRateLimiter } = require('../lib/ai/ratelimit');
const ai = require('../lib/ai');

describe('ai chat', function () {
  it('prompt forbids dose recommendations', function () {
    assert(/never recommend insulin doses/.test(SYSTEM_PROMPT));
    assert(/not a medical device/.test(SYSTEM_PROMPT));
  });

  it('only configured providers are listed, default honoured', function () {
    const env = { OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'y', AI_DEFAULT_PROVIDER: 'anthropic' };
    const providers = configuredProviders(env);
    assert.deepStrictEqual(providers.map((p) => p.id), ['openai', 'anthropic']);
    assert.strictEqual(defaultProvider(env, providers), 'anthropic');
    assert.strictEqual(configuredProviders({}).length, 0);
    assert(!JSON.stringify(providers).includes('x'));
  });

  it('Groq listed only with key, default model, key not exposed', function () {
    const providers = configuredProviders({ GROQ_API_KEY: 'secret-groq' });
    assert.deepStrictEqual(providers, [{ id: 'groq', label: 'Groq', model: 'openai/gpt-oss-120b' }]);
    assert.strictEqual(defaultProvider({}, providers), 'groq');
    assert(!JSON.stringify(providers).includes('secret-groq'));
    assert.strictEqual(configuredProviders({ GROQ_API_KEY: 'k', GROQ_MODEL: 'custom' })[0].model, 'custom');
  });

  it('mocked Groq call uses OpenAI-compatible endpoint', async function () {
    let seen;
    const fetchFn = async (url, opts) => { seen = { url, opts };
      return { ok: true, status: 200, json: async () => ({ model: 'openai/gpt-oss-120b', choices: [{ message: { content: 'groq reply' } }] }) }; };
    const r = await callProvider('groq', { env: { GROQ_API_KEY: 'gk' }, system: 'sys',
      messages: [{ role: 'user', content: 'hi' }], maxTokens: 10, fetchFn });
    assert.strictEqual(r.text, 'groq reply');
    assert.strictEqual(seen.url, 'https://api.groq.com/openai/v1/chat/completions');
    assert.strictEqual(seen.opts.headers.Authorization, 'Bearer gk');
    const body = JSON.parse(seen.opts.body);
    assert.strictEqual(body.model, 'openai/gpt-oss-120b');
    assert.strictEqual(body.messages[0].role, 'system');
    assert.strictEqual(body.reasoning_effort, 'low');
    assert.strictEqual(body.reasoning_format, 'hidden');
    assert.strictEqual(body.max_completion_tokens, 10);
    assert(!('max_tokens' in body));
  });

  it('mocked OpenAI and Anthropic calls parse replies', async function () {
    const calls = [];
    const fetchFn = async (url, opts) => {
      calls.push({ url, opts });
      if (url.includes('openai')) {
        return { ok: true, status: 200, json: async () => ({ model: 'm1', choices: [{ message: { content: 'openai reply' } }] }) };
      }
      return { ok: true, status: 200, json: async () => ({ model: 'm2', content: [{ type: 'text', text: 'anthropic reply' }] }) };
    };
    const env = { OPENAI_API_KEY: 'k1', ANTHROPIC_API_KEY: 'k2' };
    const a = await callProvider('openai', { env, system: 's', messages: [{ role: 'user', content: 'hi' }], maxTokens: 10, fetchFn });
    const b = await callProvider('anthropic', { env, system: 's', messages: [{ role: 'user', content: 'hi' }], maxTokens: 10, fetchFn });
    assert.strictEqual(a.text, 'openai reply');
    assert.strictEqual(b.text, 'anthropic reply');
    assert.strictEqual(calls[0].opts.headers.Authorization, 'Bearer k1');
    assert.strictEqual(calls[1].opts.headers['x-api-key'], 'k2');
  });

  it('context summarises glucose and treatments without identifiers', function () {
    const now = Date.now();
    const ctx = buildContext({
      sgvs: [
        { mgdl: 120, mills: now - 3600000, direction: 'Flat' },
        { mgdl: 162, mills: now - 60000, direction: 'Flat' }
      ],
      treatments: [{ mills: now - 7200000, carbs: 80, insulin: 7, eventType: 'Meal Bolus' }],
      profiles: []
    }, now);
    assert(/162 mg\/dL, 1 min ago/.test(ctx));
    assert(/80g carbs, 7U insulin/.test(ctx));
  });

  it('rate limiter blocks after limit', function () {
    const check = createRateLimiter(2, () => 1000);
    assert(check('ip').allowed);
    assert(check('ip').allowed);
    assert(!check('ip').allowed);
  });

  it('sanitizeMessages requires trailing user message and truncates', function () {
    assert.strictEqual(ai.sanitizeMessages([{ role: 'assistant', content: 'x' }]), null);
    const many = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'm' + i }));
    many.push({ role: 'user', content: 'last' });
    assert.strictEqual(ai.sanitizeMessages(many).length, 6);
  });

  it('admin-only denies readable subjects and anonymous, allows admin secret', function (done) {
    const scenarios = [
      { subject: { name: 'follow' }, shiros: ['readable'], expect: 401 },
      { subject: null, shiros: [], expect: 401 },
      { subject: null, shiros: ['admin'], expect: null }
    ];
    let i = 0;
    function runNext() {
      if (i >= scenarios.length) return done();
      const sc = scenarios[i++];
      const ctx = {
        authorization: {
          resolveWithRequest: (req, cb) => cb(null, { subject: sc.subject, shiros: sc.shiros }),
          checkMultiple: (perm, shiros) => shiros.includes('admin')
        }
      };
      const req = { header: (h) => (h === 'api-secret' ? 'hash' : null), query: {} };
      const res = { status: (code) => ({ json: () => { assert.strictEqual(code, sc.expect); runNext(); } }) };
      ai.createAdminOnly(ctx)(req, res, () => { assert.strictEqual(sc.expect, null); runNext(); });
    }
    runNext();
  });
});

describe('ai timeout handling', function () {
  it('provider abort becomes clear AI_TIMEOUT error', async function () {
    const fetchFn = (url, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
    });
    await assert.rejects(
      callProvider('groq', { env: { GROQ_API_KEY: 'k' }, system: 's',
        messages: [{ role: 'user', content: 'hi' }], maxTokens: 10, timeoutMs: 1000, fetchFn }),
      /timed out/);
  }).timeout(5000);
  it('upstream error keeps status and detail', async function () {
    const fetchFn = async () => ({ ok: false, status: 429,
      json: async () => ({ error: { message: 'rate limited' } }) });
    await assert.rejects(
      callProvider('groq', { env: { GROQ_API_KEY: 'k' }, system: 's',
        messages: [{ role: 'user', content: 'hi' }], maxTokens: 10, fetchFn }),
      (e) => e.status === 429 && /rate limited/.test(e.message));
  });
});
