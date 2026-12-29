const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { cliModels, cliGenerate } = require('./cli');
const { readResponseJson } = require('../../utils/boundedResponse');

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function baseUrl(provider) {
  return (provider.url || (provider.type === 'gemini' ? 'https://generativelanguage.googleapis.com/v1beta' : 'https://api.openai.com/v1'))
    .replace(/\/(?:chat\/completions|responses)$/, '');
}

function parseRetryAfterMs(value) {
  if (!value) return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - Date.now());
}

async function requestJson(url, options, timeoutMs = 15000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal, redirect: 'error' });
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
      let code = '';
      let param = '';
      let detailMessage = '';
      try {
        const body = await readResponseJson(response, MAX_RESPONSE_BYTES);
        const detail = body?.error;
        code = (typeof detail === 'object' && detail !== null ? detail.code : '') || body?.code || '';
        param = (typeof detail === 'object' && detail !== null ? detail.param : '') || body?.param || '';
        detailMessage = (typeof detail === 'string' ? detail : detail?.message) || body?.message || '';
        if (response.status === 400 && (param === 'model' || /(?:model.*(?:not supported|not found|unavailable)|unknown model)/i.test(detailMessage))) {
          code = 'AI_MODEL_UNAVAILABLE';
        }
      } catch {}
      const error = new Error(`AI API request failed (${response.status})`);
      error.statusCode = response.status;
      error.code = String(code);
      error.param = String(param);
      error.detailMessage = String(detailMessage);
      if (retryAfterMs !== null) error.retryAfterMs = retryAfterMs;
      throw error;
    }
    return await readResponseJson(response, MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error.name === 'AbortError') throw Object.assign(new Error('AI API timed out'), { code: 'AI_TIMEOUT' });
    if (error.statusCode) throw error;
    throw Object.assign(new Error('AI API could not be reached'), { code: error.code || 'AI_NETWORK' });
  } finally {
    clearTimeout(timeout);
  }
}

function headers(provider) {
  const value = { 'content-type': 'application/json' };
  if (provider.apikey) {
    if (provider.type === 'gemini') value['x-goog-api-key'] = provider.apikey;
    else value.authorization = `Bearer ${provider.apikey}`;
  }
  return value;
}

// ツール呼び出し用の共通形式。
// turns: { role: 'user', text?, images? }
//      | { role: 'assistant', text?, toolCalls?: [{ id?, name, args }] }
//      | { role: 'tool', results: [{ id?, name, result }], text?, images? }
// tools: [{ name, description, parameters }]（parameters は JSON Schema）
// 一部のルーターはツール呼び出しを構造化フィールドではなく本文の JSON として
// 返す。その形もツール呼び出しとして読み取る。
function toolCallsFromContent(content) {
  if (typeof content !== 'string') return [];
  let text = content.trim();
  const fence = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(text);
  if (fence) text = fence[1].trim();
  let parsed;
  try { parsed = JSON.parse(text); } catch { return []; }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  const calls = [];
  for (const entry of entries) {
    const fn = entry && typeof entry === 'object'
      ? (entry.function && typeof entry.function === 'object' ? entry.function : entry)
      : null;
    if (!fn || typeof fn.name !== 'string' || !fn.name) return [];
    let args = fn.arguments !== undefined ? fn.arguments : fn.parameters;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { return []; }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
    calls.push({ id: typeof entry.id === 'string' ? entry.id : null, name: fn.name, args });
  }
  return calls;
}

function parseToolCalls(response) {
  const calls = [];
  const message = response?.choices?.[0]?.message;
  if (Array.isArray(message?.tool_calls)) {
    for (const call of message.tool_calls) {
      const name = call?.function?.name;
      if (typeof name !== 'string' || !name) continue;
      let args = call.function.arguments;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { args = {}; }
      }
      calls.push({
        id: typeof call.id === 'string' ? call.id : null,
        name,
        args: args && typeof args === 'object' ? args : {},
      });
    }
    return calls;
  }
  const parts = response?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      const functionCall = part?.functionCall;
      if (functionCall && typeof functionCall.name === 'string' && functionCall.name) {
        calls.push({
          id: null,
          name: functionCall.name,
          args: functionCall.args && typeof functionCall.args === 'object' ? functionCall.args : {},
        });
      }
    }
  }
  if (!calls.length) calls.push(...toolCallsFromContent(message?.content));
  return calls;
}

function geminiTurns(turns) {
  const contents = [];
  for (const turn of turns || []) {
    if (!turn || typeof turn !== 'object') continue;
    if (turn.role === 'assistant') {
      const parts = [];
      if (turn.text) parts.push({ text: String(turn.text) });
      for (const call of turn.toolCalls || []) {
        parts.push({ functionCall: { name: call.name, args: call.args || {} } });
      }
      if (parts.length) contents.push({ role: 'model', parts });
      continue;
    }
    if (turn.role === 'tool') {
      const parts = [];
      for (const entry of turn.results || []) {
        const result = entry.result && typeof entry.result === 'object' ? entry.result : { value: entry.result ?? null };
        parts.push({ functionResponse: { name: entry.name, response: { result } } });
      }
      if (turn.text) parts.push({ text: String(turn.text) });
      for (const image of turn.images || []) parts.push({ inlineData: image });
      if (parts.length) contents.push({ role: 'user', parts });
      continue;
    }
    const parts = [];
    if (turn.text) parts.push({ text: String(turn.text) });
    for (const image of turn.images || []) parts.push({ inlineData: image });
    if (parts.length) contents.push({ role: 'user', parts });
  }
  return contents;
}

function openAiTurns(turns) {
  const messages = [];
  let pendingCallIds = [];
  let sequence = 0;
  for (const turn of turns || []) {
    if (!turn || typeof turn !== 'object') continue;
    if (turn.role === 'assistant') {
      const message = { role: 'assistant', content: turn.text ? String(turn.text) : null };
      pendingCallIds = [];
      if (Array.isArray(turn.toolCalls) && turn.toolCalls.length) {
        message.tool_calls = turn.toolCalls.map((call) => {
          const id = typeof call.id === 'string' && call.id ? call.id : `call_${++sequence}`;
          pendingCallIds.push({ id, name: call.name });
          return { id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args || {}) } };
        });
      }
      messages.push(message);
      continue;
    }
    if (turn.role === 'tool') {
      for (const entry of turn.results || []) {
        let toolCallId = typeof entry.id === 'string' && entry.id ? entry.id : null;
        if (!toolCallId) {
          const index = pendingCallIds.findIndex((pending) => pending.name === entry.name);
          toolCallId = (index >= 0 ? pendingCallIds.splice(index, 1)[0] : pendingCallIds.shift())?.id || `call_${++sequence}`;
        } else {
          const index = pendingCallIds.findIndex((pending) => pending.id === toolCallId);
          if (index >= 0) pendingCallIds.splice(index, 1);
        }
        messages.push({
          role: 'tool',
          tool_call_id: toolCallId,
          content: JSON.stringify(entry.result ?? null),
        });
      }
      if (turn.text || (Array.isArray(turn.images) && turn.images.length)) {
        const content = [];
        if (turn.text) content.push({ type: 'text', text: String(turn.text) });
        for (const image of turn.images || []) {
          content.push({ type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.data}` } });
        }
        messages.push({ role: 'user', content });
      }
      continue;
    }
    if (turn.text && !(Array.isArray(turn.images) && turn.images.length)) {
      messages.push({ role: 'user', content: String(turn.text) });
      continue;
    }
    const content = [];
    if (turn.text) content.push({ type: 'text', text: String(turn.text) });
    for (const image of turn.images || []) {
      content.push({ type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.data}` } });
    }
    if (content.length) messages.push({ role: 'user', content });
  }
  return messages;
}

function modelSupportsGeneration(model, type) {
  if (type === 'gemini') return model.supportedGenerationMethods?.includes('generateContent');
  return !/(?:embedding|whisper|tts|dall-e|moderation|image|realtime|transcribe|audio|sora)/i.test(model.id || '');
}

function isModelDb(database) {
  return database?.version === 1 && Array.isArray(database.providers)
    && database.providers.every(entry => entry && typeof entry.id === 'string' && Array.isArray(entry.models)
      && entry.models.every(model => typeof model === 'string' && model.length > 0));
}

// OpenAI reasoning effort (Chat Completions: `reasoning_effort`): the
// full API vocabulary. The configured value is used exactly as written
// and never rewritten; which values a given model accepts is decided
// by the API, not by a table here.
const REASONING_EFFORT_VALUES = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function resolveReasoningEffort(value) {
  if (value === undefined || value === null || value === '') return null;
  return REASONING_EFFORT_VALUES.includes(value) ? value : null;
}

function isValidReasoningEffort(value) {
  if (value === undefined || value === null || value === '') return true;
  return REASONING_EFFORT_VALUES.includes(value);
}

// Non-reasoning model families reject the parameter itself, so it is
// omitted for them. For every other model the configured value is sent
// as-is; if the API rejects the value, the call is retried once without
// it (see _generateApi).
function modelOmitsReasoningEffort(model) {
  const id = String(model || '').toLowerCase();
  return /^(?:gpt-4|gpt-3\.5|chatgpt-4o)/.test(id);
}

// True only when the API rejected the reasoning_effort value itself
// (the error response names the parameter), never for unrelated errors.
function isReasoningEffortError(error) {
  if (error?.statusCode !== 400) return false;
  if (error.param === 'reasoning_effort' || error.param === 'reasoning') return true;
  return /reasoning/.test(error.code || '') || /reasoning/.test(error.detailMessage || '');
}

// Only an explicit rejection of the entire tools parameter is a missing capability.
// A bad function schema, choice, or credential must remain an error.
function isToolsUnsupported(error) {
  return [400, 422].includes(error?.statusCode)
    && error.param === 'tools' && error.code === 'unsupported_parameter';
}

// Providers declare how tool calls are sent in their definition
// (toolcall: 'required' always forces a call in the generic form).
// The retry with that form below is only a safety net for providers
// whose definition does not declare it.
function isToolChoiceRejection(error) {
  return [400, 422].includes(error?.statusCode) && !isToolsUnsupported(error);
}

// A request that already carries tool results continues a tool
// conversation. Forcing a call there would keep the conversation
// from ending, so forced forms apply only to its first request.
function isToolContinuation(request) {
  return Array.isArray(request.turns) && request.turns.some((turn) => turn && (
    (turn.role === 'assistant' && Array.isArray(turn.toolCalls) && turn.toolCalls.length > 0)
    || (turn.role === 'tool' && Array.isArray(turn.results) && turn.results.length > 0)
  ));
}

// A 429 is a per-account limit: trying another model on the same
// provider cannot help and only adds load, so the same model is
// retried after a wait (Retry-After when given, else backoff).
const RATE_LIMIT_MAX_RETRIES = 3;
const RATE_LIMIT_MAX_DELAY_MS = 30000;

function rateLimitDelayMs(error, retryCount) {
  const retryAfterMs = Number(error?.retryAfterMs);
  if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) return Math.min(retryAfterMs, RATE_LIMIT_MAX_DELAY_MS);
  return Math.min(1000 * 2 ** (retryCount - 1), RATE_LIMIT_MAX_DELAY_MS);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class AiService {
  constructor({ providers = [], modelDbPath = path.resolve(__dirname, '../../data/models.json'), workDir = path.resolve(__dirname, '../../data/ai/requests') } = {}) {
    this.providers = providers;
    this.modelDbPath = modelDbPath;
    this.workDir = workDir;
    this.fingerprint = crypto.createHash('sha256').update(JSON.stringify(providers)).digest('hex');
    this.database = null;
    this.updatePromise = null;
  }

  async _discover(provider) {
    if (!['openai', 'gemini'].includes(provider.type)) return cliModels(provider);
    let models = [];
    let pageToken = '';
    const seen = new Set();
    const deadline = Date.now() + 15000;
    do {
      const url = new URL(`${baseUrl(provider)}/models`);
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('AI model discovery timed out');
      const result = await requestJson(url, { headers: headers(provider) }, remaining);
      const list = provider.type === 'gemini' ? result.models : result.data;
      if (!Array.isArray(list)) throw new Error('AI model list has an invalid format');
      models.push(...list.filter(model => modelSupportsGeneration(model, provider.type))
        .map(model => String(model.id || model.name || '').replace(/^models\//, '')).filter(Boolean));
      pageToken = provider.type === 'gemini' ? result.nextPageToken || '' : '';
      if (seen.has(pageToken) || seen.size >= 20) break;
      seen.add(pageToken);
    } while (pageToken);
    return [...new Set(models)];
  }

  async ensureModelDb() {
    if (this.database) return this.database;
    try {
      const database = JSON.parse(await fs.promises.readFile(this.modelDbPath, 'utf8'));
      if (isModelDb(database) && database.fingerprint === this.fingerprint) {
        this.database = database;
        return database;
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) console.warn('[ai] ModelDB could not be read; rebuilding it');
    }
    return this.updateModelDb();
  }

  async updateModelDb() {
    if (this.updatePromise) return this.updatePromise;
    this.updatePromise = this._updateModelDb().finally(() => { this.updatePromise = null; });
    return this.updatePromise;
  }

  async _updateModelDb() {
    let previous = this.database;
    if (!previous) {
      try { previous = JSON.parse(await fs.promises.readFile(this.modelDbPath, 'utf8')); } catch {}
    }
    const entries = await Promise.all(this.providers.map(async provider => {
      let discovered = [];
      let discoveryFailed = false;
      if (provider.roumodels === null) {
        try { discovered = await this._discover(provider); }
        catch {
          discoveryFailed = true;
          if (isModelDb(previous) && previous.fingerprint === this.fingerprint) discovered = previous.providers.find(entry => entry.id === provider.id)?.models || [];
          console.warn(`[ai] Model discovery failed for ${provider.id}; configured models remain usable`);
        }
      }
      return {
        id: provider.id, type: provider.type, defmodel: provider.defmodel,
        models: [...new Set([provider.defmodel, ...(provider.roumodels || discovered)].filter(Boolean))],
        discoveryFailed,
      };
    }));
    const database = { version: 1, fingerprint: this.fingerprint, updatedAt: new Date().toISOString(), providers: entries };
    this.database = database;
    const temporary = `${this.modelDbPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.promises.mkdir(path.dirname(this.modelDbPath), { recursive: true });
      await fs.promises.writeFile(temporary, JSON.stringify(database, null, 2) + '\n', { mode: 0o600 });
      await fs.promises.rename(temporary, this.modelDbPath);
    } catch {
      console.warn('[ai] ModelDB could not be saved; using the in-memory model list');
    } finally {
      await fs.promises.unlink(temporary).catch(() => {});
    }
    return database;
  }

  async generate(request = {}) {
    if (request.singleAttempt) {
      const provider = this.providers.find(entry => entry.id === request.provider);
      if (provider?.type !== 'openai' || !request.model || request.model === 'auto') {
        throw Object.assign(new Error('A fixed OpenAI provider and model are required'), { code: 'AI_CAPABILITY' });
      }
      return this._generateApi(provider, request.model, request);
    }
    const selection = String(request.provider || 'auto').toLowerCase();
    const providers = request.fixedProvider
      ? this.providers.filter(provider => provider.type === 'openai' && provider.id === request.provider)
      : this.providers.filter(provider => selection === 'auto' || provider.type === selection || provider.id.toLowerCase() === selection);
    if (!providers.length) throw new Error('No configured AI provider matches the requested provider');
    if (request.fixedProvider && (!request.model || request.model === 'auto')) {
      throw Object.assign(new Error('A fixed OpenAI provider and model are required'), { code: 'AI_CAPABILITY' });
    }
    const database = request.fixedProvider ? null : await this.ensureModelDb();
    const deadline = Date.now() + (request.routingTimeoutMs || 90000);
    let lastError;
    for (const provider of providers) {
      const entry = database?.providers.find(value => value.id === provider.id);
      const explicitModel = request.model && request.model !== 'auto' ? request.model : '';
      const nativeDefault = !provider.defmodel && !['openai', 'gemini'].includes(provider.type);
      // An explicitly requested model is pinned: no other model is tried.
      const models = explicitModel
        ? [explicitModel]
        : [...new Set([provider.defmodel, ...(entry?.models || [])].filter(Boolean))];
      if (!explicitModel && nativeDefault) models.unshift(null);
      if (!models.length) { lastError = new Error(`No model is available for AI provider ${provider.id}; set defmodel or a feature model`); continue; }
      for (const model of models) {
        let moveToNextProvider = false;
        for (let rateLimitRetries = 0; ; rateLimitRetries++) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw lastError || Object.assign(new Error('AI routing timed out'), { code: 'AI_TIMEOUT' });
          const attempt = { ...request, workDir: this.workDir, timeoutMs: Math.min(request.timeoutMs || 45000, remaining) };
          try {
            if (request.tools && !['openai', 'gemini'].includes(provider.type)) {
              throw Object.assign(new Error('Tool calls are not supported by this AI provider'), { code: 'AI_CAPABILITY' });
            }
            if (!['openai', 'gemini'].includes(provider.type)) return await cliGenerate(provider, model, attempt);
            return await this._generateApi(provider, model, attempt);
          } catch (error) {
            lastError = error;
            if ([401, 403].includes(error.statusCode) || ['ENOENT', 'AI_AUTH', 'AI_CLI_FAILED', 'AI_CLI_UNAVAILABLE', 'AI_CLI_PERMISSIONS', 'AI_CAPABILITY'].includes(error.code)) { moveToNextProvider = true; break; }
            if (error.statusCode === 429) {
              const waitMs = rateLimitDelayMs(error, rateLimitRetries + 1);
              if (rateLimitRetries + 1 > RATE_LIMIT_MAX_RETRIES || Date.now() + waitMs >= deadline) { moveToNextProvider = true; break; }
              await sleep(waitMs);
              continue;
            }
            const retryable = [404, 408, 500, 502, 503, 504].includes(error.statusCode)
              || /model.*(?:not_found|not_available|unsupported)|unsupported.model|AI_(?:TIMEOUT|NETWORK|MODEL_UNAVAILABLE|MODEL_CAPABILITY)/i.test(error.code || '');
            if (!retryable) {
              if (selection !== 'auto') throw error;
              moveToNextProvider = true;
            }
            break;
          }
        }
        if (moveToNextProvider) break;
      }
    }
    throw lastError || new Error('No AI model is available');
  }

  async _generateApi(provider, model, request) {
    if (provider.type === 'gemini') {
      const contents = Array.isArray(request.turns) && request.turns.length
        ? geminiTurns(request.turns)
        : [{ role: 'user', parts: [{ text: request.text || '' }, ...(request.images || []).map(image => ({ inlineData: image }))] }];
      const payload = {
        systemInstruction: { parts: [{ text: request.system || '' }] },
        contents,
        generationConfig: { candidateCount: 1, maxOutputTokens: request.maxOutputTokens || 256 },
      };
      // Gemini では reasoning effort の none だけを思考の停止として渡す。
      if (resolveReasoningEffort(request.reasoningEffort) === 'none') {
        payload.generationConfig.thinkingConfig = { thinkingBudget: 0 };
      }
      const hasTools = Array.isArray(request.tools) && request.tools.length > 0;
      if (hasTools) {
        payload.tools = [{
          functionDeclarations: request.tools.map(tool => ({
            name: tool.name,
            description: tool.description || '',
            parameters: tool.parameters || { type: 'object', properties: {} },
          })),
        }];
        if (typeof request.toolChoice === 'string' && request.toolChoice) {
          payload.toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [request.toolChoice] } };
        }
      }
      const sendGemini = (body) => requestJson(`${baseUrl(provider)}/models/${encodeURIComponent(String(model).replace(/^models\//, ''))}:generateContent`, {
        method: 'POST', headers: headers(provider),
        body: JSON.stringify(body),
      }, request.timeoutMs || 45000);
      if (!hasTools) return sendGemini(payload);
      const requiredPayload = { ...payload, toolConfig: { functionCallingConfig: { mode: 'ANY' } } };
      if (provider.toolcall === 'required' && !isToolContinuation(request)) return sendGemini(requiredPayload);
      let response;
      let requiredTried = false;
      try {
        response = await sendGemini(payload);
      } catch (error) {
        if (!payload.toolConfig || !isToolChoiceRejection(error)) throw error;
        requiredTried = true;
        response = await sendGemini(requiredPayload);
      }
      if (!requiredTried && !isToolContinuation(request) && !parseToolCalls(response).length) {
        try {
          const retry = await sendGemini(requiredPayload);
          if (parseToolCalls(retry).length) response = retry;
        } catch {}
      }
      return response;
    }
    const content = [{ type: 'text', text: request.text || '' }, ...(request.images || []).map(image => ({
      type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.data}` },
    }))];
    const messages = Array.isArray(request.turns) && request.turns.length
      ? [{ role: 'system', content: request.system || '' }, ...openAiTurns(request.turns)]
      : [{ role: 'system', content: request.system || '' }, { role: 'user', content }];
    const body = {
      model, messages,
      [provider.url ? 'max_tokens' : 'max_completion_tokens']: request.maxOutputTokens || 256,
    };
    if (Array.isArray(request.tools) && request.tools.length) {
      body.tools = request.tools.map(tool => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description || '',
          parameters: tool.parameters || { type: 'object', properties: {} },
        },
      }));
      if (typeof request.toolChoice === 'string' && request.toolChoice) {
        body.tool_choice = { type: 'function', function: { name: request.toolChoice } };
      }
    }
    const reasoningEffort = modelOmitsReasoningEffort(model) ? null : resolveReasoningEffort(request.reasoningEffort);
    if (reasoningEffort) body.reasoning_effort = reasoningEffort;
    const send = (payload) => requestJson(`${baseUrl(provider)}/chat/completions`, {
      method: 'POST', headers: headers(provider),
      body: JSON.stringify(payload),
    }, request.timeoutMs || 45000);
    const sendOnce = async (payload) => {
      if (!reasoningEffort || request.singleAttempt) return send(payload);
      try {
        return await send(payload);
      } catch (error) {
        if (!isReasoningEffortError(error)) throw error;
        console.warn(`[ai] reasoning_effort '${reasoningEffort}' was rejected for model ${model}; retrying without it`);
        const { reasoning_effort: _dropped, ...retryBody } = payload;
        return send(retryBody);
      }
    };
    const hasTools = Array.isArray(request.tools) && request.tools.length > 0;
    if (!hasTools) return sendOnce(body);
    if (provider.toolcall === 'required' && !isToolContinuation(request)) return sendOnce({ ...body, tool_choice: 'required' });
    let response;
    let requiredTried = false;
    try {
      response = await sendOnce(body);
    } catch (error) {
      if (!body.tool_choice || !isToolChoiceRejection(error)) throw error;
      requiredTried = true;
      response = await sendOnce({ ...body, tool_choice: 'required' });
    }
    if (!requiredTried && !isToolContinuation(request) && !parseToolCalls(response).length) {
      try {
        const retry = await sendOnce({ ...body, tool_choice: 'required' });
        if (parseToolCalls(retry).length) response = retry;
      } catch {}
    }
    return response;
  }
}

let sharedService;
function getAiService() {
  if (!sharedService) sharedService = new AiService(require('../../config').ai);
  return sharedService;
}

module.exports = { AiService, getAiService, parseToolCalls, REASONING_EFFORT_VALUES, resolveReasoningEffort, isValidReasoningEffort, modelOmitsReasoningEffort, isReasoningEffortError, isToolsUnsupported, parseRetryAfterMs, rateLimitDelayMs };
