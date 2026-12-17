'use strict';
const assert = require('assert');
const { analyse } = require('../lib/ai/analysis');
const { predict } = require('../lib/ai/prediction');
const { validateHealthRecord, summariseHealth } = require('../lib/ai/health');
const { validateMealInput, parseEstimate, validateCarbLog } = require('../lib/ai/meal');
const { callProvider } = require('../lib/ai/providers');

function series(now, hours, fn) {
  const out = [];
  for (let m = hours * 60; m >= 0; m -= 5) out.push({ mgdl: fn(m), mills: now - m * 60000 });
  return out;
}
describe('ai analysis/prediction/meal/health', function () {
  it('deterministic 24h/7d/14d analysis with TIR, episodes, overnight, post-meal', function () {
    const now = Date.parse('2026-12-17T12:00:00+05:30');
    const sgvs = series(now, 24, (m) => (m > 600 && m < 660 ? 60 : m < 180 ? 210 : 130));
    const meals = [0, 1].map((i) => ({ mills: now - (5 - i) * 3600000, carbs: 60, insulin: 5, eventType: 'Meal Bolus' }));
    [24, 168, 336].forEach((w) => {
      const a = analyse(sgvs, meals, { windowHours: w, nowMs: now });
      assert.strictEqual(a.windowHours, w);
      assert(a.glucose.timeInRange70_180 > 0 && a.glucose.cvPercent !== null);
      assert(a.hypoEpisodesBelow70 >= 1 && a.hyperEpisodesAbove180 >= 1);
      assert(a.overnight00_06 === null || a.overnight00_06.count > 0);
      assert(/no ratio change is suggested|clinician/.test(JSON.stringify(a.patternObservations) + a.disclaimer));
      assert(!/take \d|inject|dose of/i.test(JSON.stringify(a)));
    });
    const a = analyse(sgvs, meals, { windowHours: 24, nowMs: now });
    assert(a.postMealExcursions.length >= 1 && a.postMealExcursions[0].peakMgdl >= a.postMealExcursions[0].preMgdl);
  });
  it('prediction projects 30/60/120 with uncertainty and disclaimer, refuses stale', function () {
    const now = Date.now();
    const sgvs = series(now, 1, (m) => 160 - m); // rising toward now
    const p = predict(sgvs, { nowMs: now });
    assert(p.available && p.horizons.length === 3);
    assert(p.horizons[2].uncertaintyPlusMinus > p.horizons[0].uncertaintyPlusMinus);
    assert(/not for treatment/.test(p.disclaimer));
    assert(!predict(series(now - 3600000, 1, () => 120), { nowMs: now }).available);
  });
  it('health validation/summary, Apple Health limitation documented', function () {
    assert(validateHealthRecord({ type: 'activity', start: new Date().toISOString(), steps: 8000 }).record.steps === 8000);
    assert(validateHealthRecord({ type: 'sleep', start: new Date().toISOString(), minutes: 420 }).record.sleepMinutes === 420);
    assert(validateHealthRecord({ type: 'heartrate', start: new Date().toISOString(), avgHeartRate: 72 }).record.heartrate === 72);
    assert(validateHealthRecord({ type: 'x', start: new Date().toISOString() }).error);
    const s = summariseHealth([{ steps: 100, heartrate: 70 }, { steps: 50, sleepMinutes: 400 }]);
    assert.strictEqual(s.totalSteps, 150);
    assert(/cannot pull Apple Health directly/.test(s.appleHealthNote));
  });
  it('meal validation, estimate parsing, carb-only confirmed logging', function () {
    assert(validateMealInput({ text: 'rice and dal' }).text);
    assert(validateMealInput({ imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=' }).image);
    assert(validateMealInput({ imageDataUrl: 'data:image/gif;base64,AAAA' }).error);
    assert(validateMealInput({}).error);
    const est = parseEstimate('{"carbsLow":50,"carbsHigh":70,"confidence":"medium","items":[{"name":"rice","carbs":45}],"notes":"portion uncertain"}');
    assert.strictEqual(est.carbsMid, 60);
    assert.strictEqual(parseEstimate('no json'), null);
    assert(validateCarbLog({ carbs: 60 }).error); // unconfirmed
    assert(validateCarbLog({ confirmed: true, carbs: 60, insulin: 5 }).error);
    const log = validateCarbLog({ confirmed: true, carbs: 60 }).treatment;
    assert.strictEqual(log.carbs, 60); assert.strictEqual(log.insulin, undefined);
  });
  it('vision payloads for both providers (mocked)', async function () {
    const bodies = [];
    const fetchFn = async (url, opts) => {
      bodies.push(JSON.parse(opts.body));
      return url.includes('openai')
        ? { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{}' } }] }) }
        : { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: '{}' }] }) };
    };
    const env = { OPENAI_API_KEY: 'k1', ANTHROPIC_API_KEY: 'k2' };
    const msg = [{ role: 'user', content: 'meal', image: { mediaType: 'image/png', base64: 'AAAA' } }];
    await callProvider('openai', { env, system: 's', messages: msg, maxTokens: 10, fetchFn });
    await callProvider('anthropic', { env, system: 's', messages: msg, maxTokens: 10, fetchFn });
    assert(JSON.stringify(bodies[0]).includes('image_url'));
    assert(JSON.stringify(bodies[1]).includes('"type":"image"'));
    assert(!JSON.stringify(bodies).includes('k1'));
  });
});
