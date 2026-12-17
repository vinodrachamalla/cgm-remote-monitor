'use strict';
// Optional activity/sleep/heart-rate records, stored in Nightscout's existing
// activity collection. Apple Health cannot be read by a Northflank server:
// an iPhone-side sync (app/shortcut/export) must POST records here, or the
// user enters them in the panel. No identifiers are accepted.
function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
const TYPES = ['activity', 'sleep', 'heartrate'];
function validateHealthRecord(input, nowMs) {
  if (!input || !TYPES.includes(input.type)) return { error: 'type must be activity, sleep or heartrate' };
  const start = Date.parse(input.start || input.created_at || '');
  if (!isFinite(start) || start > (nowMs || Date.now()) + 3600000) return { error: 'valid start time required' };
  const rec = { created_at: new Date(start).toISOString(), type: input.type,
    source: 'ai-panel' };
  if (input.type === 'activity') {
    if (num(input.steps) !== null) rec.steps = Math.max(0, Math.min(200000, Math.round(input.steps)));
    if (num(input.minutes) !== null) rec.activitylevel = Math.max(0, Math.min(1440, Math.round(input.minutes)));
    if (rec.steps === undefined && rec.activitylevel === undefined) return { error: 'steps or minutes required' };
  }
  if (input.type === 'sleep') {
    const end = Date.parse(input.end || '');
    const mins = isFinite(end) ? Math.round((end - start) / 60000) : num(input.minutes);
    if (!mins || mins <= 0 || mins > 1440) return { error: 'sleep minutes or end time required' };
    rec.sleepMinutes = mins;
  }
  if (input.type === 'heartrate' || num(input.avgHeartRate) !== null) {
    const hr = num(input.avgHeartRate) !== null ? input.avgHeartRate : num(input.heartrate);
    if (hr === null || hr < 25 || hr > 240) return { error: 'avgHeartRate 25-240 required' };
    rec.heartrate = Math.round(hr);
  }
  return { record: rec };
}
function summariseHealth(raw) {
  const list = (Array.isArray(raw) ? raw : []).slice(-100);
  const sum = (fn) => list.reduce((a, r) => a + (fn(r) || 0), 0);
  const hrs = list.map((r) => r.heartrate).filter((v) => typeof v === 'number');
  return {
    records: list.length,
    totalSteps: sum((r) => r.steps),
    activityMinutes: sum((r) => r.activitylevel),
    sleepMinutes: sum((r) => r.sleepMinutes),
    avgHeartRate: hrs.length ? Math.round(hrs.reduce((a, b) => a + b, 0) / hrs.length) : null,
    latest: list.length ? list[list.length - 1] : null,
    appleHealthNote: 'Apple Health is on-device; a phone-side sync or manual entry is required. ' +
      'The server cannot pull Apple Health directly.'
  };
}
module.exports = { validateHealthRecord, summariseHealth };
