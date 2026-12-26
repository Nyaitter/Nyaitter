'use strict';

function readAiRecommendationSettings(readSetting, providers, adapter) {
  const errors = [];
  const read = (env, key, fallback) => readSetting(
    ['AI_RECOMMENDATIONS_' + env], ['aiRecommendations.' + key], fallback,
  );
  const boolean = (env, key) => {
    const raw = read(env, key, false);
    const value = typeof raw === 'boolean' || typeof raw === 'string' ? String(raw).trim().toLowerCase() : '';
    if (value !== 'true' && value !== 'false') errors.push(key);
    return value === 'true';
  };
  const integer = (env, key, fallback, min, max) => {
    const setting = read(env, key, fallback);
    const raw = typeof setting === 'string' || typeof setting === 'number' ? String(setting).trim() : '';
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
      errors.push(key);
      return fallback;
    }
    return value;
  };
  const enabled = boolean('ENABLED', 'enabled');
  const shadow = boolean('SHADOW', 'shadow');
  const provider = String(read('PROVIDER', 'provider', '')).trim().toLowerCase();
  const matches = providers.filter(entry => entry.id.toLowerCase() === provider);
  const selected = matches[0];
  const model = String(read('MODEL', 'model', selected?.defmodel || '')).trim();
  const settings = {
    enabled, shadow, provider: selected?.id || provider, model,
    dailyTokens: integer('DAILY_TOKENS', 'dailyTokens', 0, 0, 1e12),
    dailyBudgetMicroUsd: integer('DAILY_BUDGET_MICRO_USD', 'dailyBudgetMicroUsd', 0, 0, 1e12),
    inputPrice: integer('INPUT_PRICE', 'inputPrice', 0, 0, 1e9),
    outputPrice: integer('OUTPUT_PRICE', 'outputPrice', 0, 0, 1e9),
    requestsPerMinute: integer('REQUESTS_PER_MINUTE', 'requestsPerMinute', 30, 1, 600),
    maxConcurrent: integer('MAX_CONCURRENT', 'maxConcurrent', 2, 1, 8),
    timeoutMs: integer('TIMEOUT_MS', 'timeoutMs', 8000, 100, 30000),
    batchSize: integer('BATCH_SIZE', 'batchSize', 8, 1, 8),
    maxPendingJobs: integer('MAX_PENDING_JOBS', 'maxPendingJobs', 5000, 1, 10000),
    cacheSize: integer('CACHE_SIZE', 'cacheSize', 5000, 1, 20000),
    cacheTtlMs: integer('CACHE_TTL_MS', 'cacheTtlMs', 3600000, 1000, 86400000),
    errors,
  };
  if (enabled && shadow) errors.push('shadow');
  if (settings.maxConcurrent > settings.requestsPerMinute) errors.push('maxConcurrent');
  if (enabled || shadow) {
    if (!['postgres', 'memory'].includes(adapter)) errors.push('database.adapter');
    if (matches.length !== 1 || selected.type !== 'openai' || !selected.apikey ||
      provider === 'auto' || providers.some(entry => entry.type === provider)) errors.push('provider');
    if (!model || model.toLowerCase() === 'auto' || (selected?.roumodels && !selected.roumodels.includes(model))) {
      errors.push('model');
    }
    const endpoint = selected?.url || 'https://api.openai.com/v1';
    const allowed = read('ALLOWED_BASE_URLS', 'allowedBaseUrls', 'https://api.openai.com/v1');
    const urls = (Array.isArray(allowed) ? allowed : String(allowed).split(','))
      .map(value => String(value).trim().replace(/\/+$/, ''));
    if (!endpoint.startsWith('https://') || !urls.includes(endpoint)) errors.push('allowedBaseUrls');
    if (!settings.dailyTokens || !settings.dailyBudgetMicroUsd) errors.push('dailyLimits');
    if (read('INPUT_PRICE', 'inputPrice', null) == null || read('OUTPUT_PRICE', 'outputPrice', null) == null) {
      errors.push('prices');
    }
  }
  return settings;
}

module.exports = { readAiRecommendationSettings };
