'use strict';

const MAX_PRESENT = 1024;
const MAX_SEEN = 256;
const SEEN_TTL_SECONDS = 72 * 3600;
const HALF_LIFE_SECONDS = 6 * 3600;
const MAX_DEMOTION = 0.92;

function readRecommendationHead(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const { limit = 30, present_ids: present = [], seen = [] } = body;
    const validId = id => Number.isSafeInteger(id) && id > 0 && id <= 2147483647;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100
        || !Array.isArray(present) || present.length > MAX_PRESENT || !present.every(validId)
        || !Array.isArray(seen) || seen.length > MAX_SEEN) return null;
    const presentIds = new Set(present);
    const seenFactors = new Map();
    for (const entry of seen) {
        if (!validId(entry?.id) || !Number.isSafeInteger(entry.age_seconds) || entry.age_seconds < 0) return null;
        if (entry.age_seconds >= SEEN_TTL_SECONDS || presentIds.has(entry.id)) continue;
        // The same post stays eligible; the discount halves every six hours.
        const factor = 1 - MAX_DEMOTION * Math.pow(0.5, entry.age_seconds / HALF_LIFE_SECONDS);
        seenFactors.set(entry.id, Math.min(factor, seenFactors.get(entry.id) ?? 1));
    }
    return { limit, presentIds, seenFactors };
}

module.exports = { readRecommendationHead };
