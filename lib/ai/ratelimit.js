'use strict';

// In-memory fixed-window limiter; fine for the single-instance deployment.
function createRateLimiter(limitPerHour, nowFn) {
  const now = nowFn || Date.now;
  const buckets = new Map();
  return function check(key) {
    const t = now();
    const windowMs = 60 * 60 * 1000;
    let bucket = buckets.get(key);
    if (!bucket || t - bucket.start >= windowMs) {
      bucket = { start: t, count: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > limitPerHour) {
      return { allowed: false, retryAfterSeconds: Math.ceil((bucket.start + windowMs - t) / 1000) };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  };
}

module.exports = { createRateLimiter };
