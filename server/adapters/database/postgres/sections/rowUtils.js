'use strict';

function parseJsonSafe(value, fallback = null) {
	if (value === null || value === undefined) return fallback;
	if (typeof value === 'object') return value;
	if (typeof value !== 'string') return fallback;
	try {
		return JSON.parse(value);
	} catch (_) {
		return fallback;
	}
}

function toIsoString(value, fallback = null) {
	if (value === null || value === undefined) return fallback;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime()) ? fallback : value.toISOString();
	}
	if (typeof value === 'string') return value;
	return fallback;
}

module.exports = { parseJsonSafe, toIsoString };
