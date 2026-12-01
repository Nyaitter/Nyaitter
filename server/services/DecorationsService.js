'use strict';

const { getAiService, parseToolCalls } = require('./ai/AiService');
const { extractAiText, textHash } = require('../utils/textLanguage');

const REQUEST_TIMEOUT_MS = 90_000;
const ROUTING_TIMEOUT_MS = 180_000;
const RESULT_CACHE_LIMIT = 200;
const MAX_DIRECTION_LENGTH = 500;
const MAX_NAME_LENGTH = 64;
const MAX_FORMAT_LENGTH = 300;

function serviceError(status, message) {
  return Object.assign(new Error(message), { status });
}

function stripOuterFence(text) {
  const trimmed = String(text || '').trim();
  const match = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

function responseTruncated(response) {
  return response?.choices?.[0]?.finish_reason === 'length'
    || response?.candidates?.[0]?.finishReason === 'MAX_TOKENS';
}

class DecorationsService {
  constructor({ aiService, decorationsConfig = {} } = {}) {
    this.ai = aiService || getAiService();
    this.config = decorationsConfig || {};
    this.queue = [];
    this.activeCount = 0;
    this.resultCache = new Map();
    this.pending = new Map();
  }

  get maxConcurrent() {
    const value = Number(this.config.maxConcurrent);
    return Number.isInteger(value) && value > 0 ? value : 2;
  }

  get queueTimeoutMs() {
    const value = Number(this.config.queueTimeoutMs);
    return Number.isInteger(value) && value > 0 ? value : 30_000;
  }

  get maxTextLength() {
    const value = Number(this.config.maxTextLength);
    return Number.isInteger(value) && value > 0 ? value : 1000;
  }

  get maxListLength() {
    const value = Number(this.config.maxListLength);
    return Number.isInteger(value) && value > 0 ? value : 100;
  }

  _validate({ text, direction, decorations }) {
    const source = typeof text === 'string' ? text : '';
    if (!source.trim()) throw serviceError(400, '装飾する本文がありません');
    if (source.length > this.maxTextLength) throw serviceError(400, '本文が長すぎます');
    const dir = typeof direction === 'string' ? direction.trim() : '';
    if (!dir) throw serviceError(400, '調整方向が指定されていません');
    if (dir.length > MAX_DIRECTION_LENGTH) throw serviceError(400, '調整方向が長すぎます');
    if (!Array.isArray(decorations) || !decorations.length) throw serviceError(400, '使える装飾が指定されていません');
    if (decorations.length > this.maxListLength) throw serviceError(400, '使える装飾の数が多すぎます');
    const list = decorations.map((entry) => {
      const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
      const format = typeof entry?.format === 'string' ? entry.format.trim() : '';
      if (!name || name.length > MAX_NAME_LENGTH || !format || format.length > MAX_FORMAT_LENGTH) {
        throw serviceError(400, '使える装飾の形式が正しくありません');
      }
      return { name, format };
    });
    return { text: source, direction: dir, decorations: list };
  }

  _cacheGet(key) {
    const value = this.resultCache.get(key);
    if (value) {
      this.resultCache.delete(key);
      this.resultCache.set(key, value);
    }
    return value || null;
  }

  _cacheSet(key, value) {
    this.resultCache.delete(key);
    this.resultCache.set(key, value);
    while (this.resultCache.size > RESULT_CACHE_LIMIT) {
      this.resultCache.delete(this.resultCache.keys().next().value);
    }
  }

  async decorate(input = {}) {
    const job = this._validate(input);
    const key = textHash(JSON.stringify([job.text, job.direction, job.decorations]));
    const remembered = this._cacheGet(key);
    if (remembered) return { text: remembered };
    // 同じ入力の装飾が処理中なら、生成を増やさずその完了を待つ。
    if (this.pending.has(key)) return this.pending.get(key);
    const promise = this._enqueue(job).then((result) => {
      this._cacheSet(key, result.text);
      return result;
    });
    this.pending.set(key, promise);
    promise.catch(() => {}).finally(() => {
      if (this.pending.get(key) === promise) this.pending.delete(key);
    });
    return promise;
  }

  _enqueue(job) {
    return new Promise((resolve, reject) => {
      const entry = { job, resolve, reject, timer: null };
      if (this.activeCount < this.maxConcurrent) {
        this._start(entry);
        return;
      }
      entry.timer = setTimeout(() => {
        const index = this.queue.indexOf(entry);
        if (index === -1) return;
        this.queue.splice(index, 1);
        reject(serviceError(503, '今は混み合っています。少し待ってからお試しください'));
      }, this.queueTimeoutMs);
      this.queue.push(entry);
    });
  }

  _start(entry) {
    if (entry.timer) clearTimeout(entry.timer);
    this.activeCount += 1;
    this._run(entry.job).then(entry.resolve, entry.reject).finally(() => {
      this.activeCount -= 1;
      const next = this.queue.shift();
      if (next) this._start(next);
    });
  }

  _system(job, toolMode) {
    const list = job.decorations.map((entry) => `- ${entry.name}: ${entry.format}`).join('\n');
    return [
      'Decorate the user\'s text with the decorations listed below, following the direction.',
      'Use only the decorations in the list. Never invent a decoration that is not listed.',
      'Preserve the meaning of the text exactly. Never change facts, numbers, proper nouns, or claims.',
      'You may adjust line breaks and word order when it makes the text easier to read.',
      'Write the whole text; do not leave out or summarize any part of it.',
      toolMode
        ? 'Report the result by calling the submit_decoration tool with decorated_text set to the decorated text.'
        : 'Output only the decorated text. Do not add explanations, comments, quotation marks, or code fences around it.',
      '',
      `Direction: ${job.direction}`,
      '',
      'Decorations you may use:',
      list,
    ].join('\n');
  }

  // 結果はツール呼び出しで受け取る。本文フィールドにはモデルの思考がそのまま
  // 入って返ることがあるため、ツール形式では本文を結果として採用しない。
  async _generateDecoration(job) {
    const request = {
      provider: this.config.provider || 'auto',
      model: this.config.model || undefined,
      reasoningEffort: this.config.reasoningEffort || undefined,
      text: job.text,
      maxOutputTokens: 8192,
      timeoutMs: REQUEST_TIMEOUT_MS,
      routingTimeoutMs: ROUTING_TIMEOUT_MS,
    };
    let response;
    let toolMode = true;
    try {
      response = await this.ai.generate({
        ...request,
        system: this._system(job, true),
        tools: [{
          name: 'submit_decoration',
          description: 'Report the decorated text.',
          parameters: {
            type: 'object',
            properties: {
              decorated_text: { type: 'string', description: 'The decorated text' },
            },
            required: ['decorated_text'],
          },
        }],
        toolChoice: 'submit_decoration',
      });
    } catch (error) {
      if (!error || error.code !== 'AI_CAPABILITY') throw error;
      toolMode = false;
      response = await this.ai.generate({ ...request, system: this._system(job, false) });
    }
    if (toolMode) {
      if (responseTruncated(response)) return '';
      const call = parseToolCalls(response).find((entry) => entry.name === 'submit_decoration');
      return call ? stripOuterFence(call.args.decorated_text) : '';
    }
    return stripOuterFence(extractAiText(response));
  }

  async _run(job) {
    let decorated;
    try {
      decorated = await this._generateDecoration(job);
      if (!decorated) decorated = await this._generateDecoration(job);
    } catch (error) {
      throw serviceError(502, '装飾に失敗しました');
    }
    if (!decorated) throw serviceError(502, '装飾に失敗しました');
    return { text: decorated };
  }
}

module.exports = { DecorationsService };
