'use strict';

const { getAiService } = require('./ai/AiService');
const { extractAiText } = require('../utils/textLanguage');

const REQUEST_TIMEOUT_MS = 30_000;
const ROUTING_TIMEOUT_MS = 60_000;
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

class DecorationsService {
  constructor({ aiService, decorationsConfig = {} } = {}) {
    this.ai = aiService || getAiService();
    this.config = decorationsConfig || {};
    this.queue = [];
    this.activeCount = 0;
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

  async decorate(input = {}) {
    const job = this._validate(input);
    return this._enqueue(job);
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

  _system(job) {
    const list = job.decorations.map((entry) => `- ${entry.name}: ${entry.format}`).join('\n');
    return [
      'Decorate the user\'s text with the decorations listed below, following the direction.',
      'Use only the decorations in the list. Never invent a decoration that is not listed.',
      'Preserve the meaning of the text exactly. Never change facts, numbers, proper nouns, or claims.',
      'You may adjust line breaks and word order when it makes the text easier to read.',
      'Write the whole text; do not leave out or summarize any part of it.',
      'Output only the decorated text. Do not add explanations, comments, quotation marks, or code fences around it.',
      '',
      `Direction: ${job.direction}`,
      '',
      'Decorations you may use:',
      list,
    ].join('\n');
  }

  async _run(job) {
    let response;
    try {
      response = await this.ai.generate({
        provider: this.config.provider || 'auto',
        model: this.config.model || undefined,
        reasoningEffort: this.config.reasoningEffort || undefined,
        system: this._system(job),
        text: job.text,
        maxOutputTokens: 2048,
        timeoutMs: REQUEST_TIMEOUT_MS,
        routingTimeoutMs: ROUTING_TIMEOUT_MS,
      });
    } catch (error) {
      throw serviceError(502, '装飾に失敗しました');
    }
    const decorated = stripOuterFence(extractAiText(response));
    if (!decorated) throw serviceError(502, '装飾に失敗しました');
    return { text: decorated };
  }
}

module.exports = { DecorationsService };
