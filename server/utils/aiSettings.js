const TYPES = new Set(['openai', 'gemini', 'antigravity', 'codex', 'opencode']);

function normalizeProviders(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { throw new Error('AI_PROVIDERS must be a JSON array'); }
  }
  if (!Array.isArray(value)) throw new Error('AI_PROVIDERS must be a JSON array');
  const ids = new Set();
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`AI provider ${index + 1} must be an object`);
    const type = String(entry.type || '').trim().toLowerCase();
    if (!TYPES.has(type)) throw new Error(`AI provider ${index + 1} has an unsupported type`);
    const id = String(entry.id || `${type}:${index + 1}`).trim();
    if (!/^[A-Za-z0-9._:-]+$/.test(id) || id === 'auto' || ids.has(id)) throw new Error(`AI provider ${index + 1} has a duplicate or invalid id`);
    ids.add(id);
    const url = String(entry.url || '').trim().replace(/\/+$/, '');
    if (url) {
      let parsed;
      try { parsed = new URL(url); } catch { throw new Error(`AI provider ${id} has an invalid URL`); }
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error(`AI provider ${id} must use an HTTP(S) base URL without credentials or query parameters`);
      }
      if (['codex', 'opencode', 'antigravity'].includes(type)) throw new Error(`AI provider ${id} uses a CLI and cannot specify url`);
    }
    if (entry.roumodels !== undefined && (!Array.isArray(entry.roumodels) || entry.roumodels.some(m => typeof m !== 'string' || !m.trim()))) {
      throw new Error(`AI provider ${id} roumodels must be an array of model names`);
    }
    const toolcall = String(entry.toolcall || 'auto').trim().toLowerCase();
    if (!['auto', 'required'].includes(toolcall)) {
      throw new Error(`AI provider ${id} toolcall must be auto or required`);
    }
    return {
      id, type, url, apikey: String(entry.apikey || ''),
      defmodel: String(entry.defmodel || '').trim(),
      roumodels: entry.roumodels === undefined ? null : [...new Set(entry.roumodels.map(m => m.trim()))],
      command: String(entry.command || '').trim(),
      toolcall,
    };
  });
}

function readAiProviderSettings(readSetting) {
  const providers = [];
  const configured = readSetting(['AI_PROVIDERS', 'MODEL_PROVIDERS'], ['ai.providers', 'modelProviders', 'AI_PROVIDERS'], undefined);
  if (configured !== undefined) {
    let extra = configured;
    if (typeof extra === 'string') {
      try { extra = JSON.parse(extra); } catch { return normalizeProviders(configured); }
    }
    if (Array.isArray(extra)) providers.push(...extra);
    else return normalizeProviders(configured);
  }
  // 環境変数側の従来プロバイダは、設定側より後ろへ足す。
  const legacyKey = readSetting(['AUTOMOD_API_KEY'], ['autoMod.apiKey', 'automod.apiKey', 'geminiModeration.apiKey'], '');
  const legacyEndpoint = readSetting(['AUTOMOD_ENDPOINT', 'AUTOMOD_BASE_URL', 'OPENAI_BASE_URL'], ['autoMod.endpoint', 'autoMod.baseUrl', 'automod.endpoint'], '');
  const inferredType = legacyEndpoint || process.env.OPENAI_API_KEY ? 'openai' : 'gemini';
  const legacySelection = String(readSetting(['AUTOMOD_PROVIDER'], ['autoMod.provider', 'automod.provider'], inferredType)).trim().toLowerCase();
  const legacyType = legacySelection === 'auto' ? inferredType : legacySelection;
  if (legacyKey && !providers.some(provider => provider.type === legacyType && provider.apikey === legacyKey)) {
    providers.push({ type: legacyType, apikey: legacyKey, url: legacyEndpoint,
      defmodel: readSetting(['AUTOMOD_MODEL', 'GEMINI_MODEL', 'OPENAI_MODEL'], ['autoMod.model', 'automod.model', 'geminiModeration.model'], '') });
  }
  for (const type of ['openai', 'gemini']) {
    const apikey = process.env[`${type.toUpperCase()}_API_KEY`];
    if (apikey && !providers.some(provider => provider.type === type && provider.apikey === apikey)) {
      providers.push({ type, apikey, defmodel: process.env[`${type.toUpperCase()}_MODEL`] || '', url: type === 'openai' ? process.env.OPENAI_BASE_URL || '' : '' });
    }
  }
  return normalizeProviders(providers);
}

function resolveAutoModProvider(providers, selection, requestedModel) {
  const isSarashina = model => /^sarashina(?:[0-9._-]|$)/i.test(model);
  const candidates = providers.flatMap(provider => {
    if (provider.type !== 'openai' || (!provider.apikey && !provider.url)
      || !['auto', provider.type, provider.id.toLowerCase()].includes(selection)) return [];
    const models = (provider.roumodels || [provider.defmodel]).filter(isSarashina);
    const model = isSarashina(requestedModel)
      ? models.find(entry => entry === requestedModel)
      : models.includes(provider.defmodel) ? provider.defmodel : models.length === 1 ? models[0] : null;
    return model ? [{ provider: provider.id, model }] : [];
  });
  return candidates.length === 1 ? candidates[0] : null;
}

module.exports = { normalizeProviders, readAiProviderSettings, resolveAutoModProvider };
