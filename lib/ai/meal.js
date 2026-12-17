'use strict';
// Meal carb estimation via the chosen provider (text and/or photo).
// Estimate only: user must confirm/edit before any carb logging; insulin is
// never logged or suggested here.
const MEAL_SYSTEM = [
  'You estimate carbohydrate content of a meal from a description and/or photo.',
  'Reply with ONLY a JSON object: {"carbsLow":number,"carbsHigh":number,',
  '"confidence":"low|medium|high","items":[{"name":string,"carbs":number}],"notes":string}.',
  'Give a realistic range, not false precision. Never mention insulin or doses.'
].join(' ');
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
function validateMealInput(input) {
  input = input || {};
  const text = typeof input.text === 'string' ? input.text.trim().slice(0, 1000) : '';
  let image = null;
  if (input.imageDataUrl) {
    const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(input.imageDataUrl));
    if (!m) return { error: 'image must be a jpeg/png/webp data URL' };
    const bytes = Math.floor(m[2].length * 3 / 4);
    if (bytes > MAX_IMAGE_BYTES) return { error: 'image too large (max 4MB)' };
    image = { mediaType: 'image/' + m[1], base64: m[2] };
  }
  if (!text && !image) return { error: 'meal text or photo required' };
  return { text, image };
}
function parseEstimate(replyText) {
  const match = /\{[\s\S]*\}/.exec(replyText || '');
  if (!match) return null;
  try {
    const o = JSON.parse(match[0]);
    const low = Number(o.carbsLow), high = Number(o.carbsHigh);
    if (!isFinite(low) || !isFinite(high) || low < 0 || high < low || high > 500) return null;
    return { carbsLow: Math.round(low), carbsHigh: Math.round(high),
      carbsMid: Math.round((low + high) / 2),
      confidence: ['low', 'medium', 'high'].includes(o.confidence) ? o.confidence : 'low',
      items: Array.isArray(o.items) ? o.items.slice(0, 12).map((i) => ({
        name: String(i && i.name || '').slice(0, 60), carbs: Math.round(Number(i && i.carbs) || 0) })) : [],
      notes: String(o.notes || '').slice(0, 300),
      disclaimer: 'Carb estimate only — confirm or edit before logging. No insulin advice.' };
  } catch (e) { return null; }
}
function validateCarbLog(input) {
  input = input || {};
  if (input.confirmed !== true) return { error: 'user confirmation required before logging' };
  const carbs = Number(input.carbs);
  if (!isFinite(carbs) || carbs <= 0 || carbs > 500) return { error: 'carbs 1-500 required' };
  // Insulin fields are deliberately ignored/rejected: this route logs carbs only.
  if (input.insulin !== undefined) return { error: 'insulin logging is not supported here' };
  return { treatment: { eventType: 'Carb Correction', carbs: Math.round(carbs),
    notes: String(input.notes || 'Meal carbs (AI estimate, user-confirmed)').slice(0, 200),
    created_at: new Date().toISOString(), enteredBy: 'ai-panel' } };
}
module.exports = { MEAL_SYSTEM, validateMealInput, parseEstimate, validateCarbLog, MAX_IMAGE_BYTES };
