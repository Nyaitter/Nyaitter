'use strict';

const { getAiService, parseToolCalls } = require('./ai/AiService');
const { extractAiText, textHash } = require('../utils/textLanguage');
const {
  validateNyarkDown,
  resolveBracketTagName,
  resolveStandaloneTagName,
  BRACKET_TAG_NAMES,
  STANDALONE_TAG_NAMES,
} = require('../utils/nyarkdown');

const REQUEST_TIMEOUT_MS = 90_000;
const ROUTING_TIMEOUT_MS = 180_000;
const RESULT_CACHE_LIMIT = 200;
const MAX_DIRECTION_LENGTH = 500;
const MAX_NAME_LENGTH = 64;
const MAX_FORMAT_LENGTH = 300;
const MAX_RESUBMISSIONS = 2;
const MAX_PROBLEM_LINES = 10;
const MAX_VALIDATED_LENGTH = 12000;
const OBJ_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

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

// コードの中身は装飾として解釈されないので、検証の対象から外す。
function stripCodeSpans(text) {
  return String(text || '')
    .replace(/```[\s\S]*?(?:```|$)/g, (span) => span.replace(/[^\n]/g, ' '))
    .replace(/`[^`\r\n]{1,500}`/g, (span) => ' '.repeat(span.length));
}

function isEscapedAt(text, index) {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

function countFormalNameMatches(name) {
  const lower = name.toLowerCase();
  let count = 0;
  for (const formal of BRACKET_TAG_NAMES) if (formal.startsWith(lower)) count += 1;
  for (const formal of STANDALONE_TAG_NAMES) if (formal.startsWith(lower)) count += 1;
  return count;
}

// 装飾の数を数える。コードの中身は数えない。
function countDecorations(source) {
  const text = stripCodeSpans(source);
  let count = 0;
  const codePattern = /\[(?:\/([a-z]+)|([a-z]+)(?:=[^\]\r\n]*)?(\s*\/)?)\]/gi;
  let match;
  while ((match = codePattern.exec(text)) !== null) {
    if (isEscapedAt(text, match.index)) continue;
    if (text[match.index - 1] === '[' && text[match.index + match[0].length] === ']') continue;
    const name = match[1] !== undefined ? match[1] : match[2];
    if (!name) continue;
    if (resolveBracketTagName(name) || resolveStandaloneTagName(name)) count += 1;
  }
  const markers = text.match(/\*\*|__|~~|==|\+\+|\|\|/g);
  if (markers) count += markers.length;
  return count;
}

const NO_DECORATION_PROBLEM = '- The submitted text has no decoration added. Decorate the text with the decorations listed, following the direction, and submit the full decorated text.';

function hasObjectClose(text, from) {
  const pattern = /\[\/([a-z]*)\]/gi;
  pattern.lastIndex = from;
  let candidate;
  while ((candidate = pattern.exec(text)) !== null) {
    if (!candidate[1] || resolveBracketTagName(candidate[1]) === 'object') return true;
  }
  return false;
}

// 装飾文に含まれる無効な ND を、モデルへの指摘文の形で返す。
// 名前の解決はライブラリに従い、名前の長さには上限を置かない。
function findDecorationProblems(source) {
  // 閉じていないコードが大量にある本文では検証が本文長の二乗に膨らむため、
  // 長すぎる結果は検証対象にしない。
  if (String(source || '').length > MAX_VALIDATED_LENGTH) return [];
  const text = stripCodeSpans(source);
  const problems = [];
  const seen = new Set();
  const add = (key, line) => {
    if (seen.has(key) || problems.length >= MAX_PROBLEM_LINES) return;
    seen.add(key);
    problems.push(line);
  };
  const addNameProblem = (name, code) => {
    if (countFormalNameMatches(name) > 1) {
      add(`name-ambiguous:${name.toLowerCase()}`, `- ${code}: "${name}" matches more than one decoration. Write the full decoration name.`);
    } else {
      add(`name-unknown:${name.toLowerCase()}`, `- ${code}: "${name}" is not a decoration that exists. Use only the decorations listed.`);
    }
  };

  const definedObjects = new Set();
  const references = [];
  const codePattern = /\[(?:\/([a-z]+)|([a-z]+)(?:=([^\]\r\n]*))?(\s*\/)?)\]/gi;
  let match;
  while ((match = codePattern.exec(text)) !== null) {
    if (isEscapedAt(text, match.index)) continue;
    // [[キー]] の内側はコードとして扱わない。
    if (text[match.index - 1] === '[' && text[match.index + match[0].length] === ']') continue;
    if (match[1] !== undefined) {
      if (!match[1]) continue;
      if (!resolveBracketTagName(match[1])) addNameProblem(match[1], match[0]);
      continue;
    }
    const name = match[2];
    let value = match[3];
    let selfClosing = Boolean(match[4]);
    if (typeof value === 'string') {
      const trimmed = value.replace(/\s+$/, '');
      if (trimmed.endsWith('/')) {
        selfClosing = true;
        value = trimmed.slice(0, -1).replace(/\s+$/, '');
      }
    }
    const resolved = resolveBracketTagName(name) || resolveStandaloneTagName(name);
    if (!resolved) {
      // リンクのラベルはコードではない。
      if (text[match.index + match[0].length] === '(') continue;
      addNameProblem(name, match[0]);
      continue;
    }
    if (resolved === 'object') {
      const id = String(value || '').trim();
      if (selfClosing) {
        references.push({ code: match[0], id });
      } else if (OBJ_ID_PATTERN.test(id) && hasObjectClose(text, match.index + match[0].length)) {
        definedObjects.add(id);
      }
      continue;
    }
    if (resolved === 'animate') {
      const id = String(value || '').trim().split(/\s+/)[0] || '';
      references.push({ code: match[0], id });
    }
  }
  for (const reference of references) {
    if (!OBJ_ID_PATTERN.test(reference.id)) {
      add(`ref-form:${reference.code}`, `- ${reference.code}: this does not name an object. [animate] and [object /] must name an object defined with [object=...] in the same text.`);
    } else if (!definedObjects.has(reference.id)) {
      add(`ref-undefined:${reference.id}`, `- ${reference.code}: "${reference.id}" is not defined in this text. Define it with [object=${reference.id}] in the same text, or remove this code.`);
    }
  }

  for (const diagnostic of validateNyarkDown(text)) {
    switch (diagnostic.kind) {
      case 'invalid-decoration-value': {
        const code = diagnostic.value !== undefined ? `[${diagnostic.name}=${diagnostic.value}]` : `[${diagnostic.name}]`;
        add(`value:${diagnostic.name}:${diagnostic.value ?? ''}`, `- ${code}: this form is not valid for "${diagnostic.name}". Follow the format shown in the list.`);
        break;
      }
      case 'unclosed-tip':
        add('unclosed:tip', '- A [tip] code is not closed. Close it with [/tip].');
        break;
      case 'unclosed-object':
        add('unclosed:object', '- An [object] code is not closed. Close it with [/object].');
        break;
      case 'unclosed-animate':
        add('unclosed:animate', '- An [animate] code is not closed. Close it with [/animate].');
        break;
      case 'unclosed-math':
        add('unclosed:math', '- A [math] code is not closed. Close it with [/math].');
        break;
      case 'unclosed-draw':
        add('unclosed:draw', '- A [draw] code is not closed. Close it with [/draw].');
        break;
      case 'invalid-obj-id':
        add(`obj-id:${diagnostic.id}`, `- [object=${diagnostic.id}]: object ids use 1 to 32 letters, digits, "-" or "_".`);
        break;
      case 'attach-id-too-long':
        add('attach-id-too-long', '- An [attach=...] id is longer than 32 characters.');
        break;
      case 'nested-tip':
        add('nested-tip', '- A [tip] inside another [tip] is not allowed.');
        break;
      case 'tip-multiline':
        add('tip-multiline', '- A [tip] text must not contain a line break.');
        break;
      default:
        break;
    }
  }
  return problems;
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

  get maxQueueLength() {
    const value = Number(this.config.maxQueueLength);
    return Number.isInteger(value) && value > 0 ? value : 50;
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
      // 本文が変わらなかった結果は覚えない。次回は作り直す。
      if (result.text !== job.text) this._cacheSet(key, result.text);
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
      if (this.queue.length >= this.maxQueueLength) {
        reject(serviceError(503, '今は混み合っています。少し待ってからお試しください'));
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

  _system(job, toolMode, revision) {
    const list = job.decorations.map((entry) => `- ${entry.name}: ${entry.format}`).join('\n');
    const lines = [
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
    ];
    if (revision) {
      lines.push(
        '',
        'The text given this time is your previous decorated result, and it has the problems listed below.',
        'Fix every problem listed below and submit the full corrected text. Keep everything else exactly as it is.',
        '',
        'Problems:',
        ...revision.problems,
      );
    }
    return lines.join('\n');
  }

  // 結果はツール呼び出しで受け取る。本文フィールドにはモデルの思考がそのまま
  // 入って返ることがあるため、ツール形式では本文を結果として採用しない。
  async _generateDecoration(job, revision) {
    const request = {
      provider: this.config.provider || 'auto',
      model: this.config.model || undefined,
      reasoningEffort: this.config.reasoningEffort || undefined,
      text: revision ? revision.previous : job.text,
      maxOutputTokens: 8192,
      timeoutMs: REQUEST_TIMEOUT_MS,
      routingTimeoutMs: ROUTING_TIMEOUT_MS,
    };
    let response;
    let toolMode = true;
    try {
      response = await this.ai.generate({
        ...request,
        system: this._system(job, true, revision),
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
      response = await this.ai.generate({ ...request, system: this._system(job, false, revision) });
    }
    if (toolMode) {
      if (responseTruncated(response)) return '';
      const call = parseToolCalls(response).find((entry) => entry.name === 'submit_decoration');
      return call ? stripOuterFence(call.args.decorated_text) : '';
    }
    return stripOuterFence(extractAiText(response));
  }

  async _run(job) {
    // 装飾で本文が際限なく膨らんだ結果は、保存も返却もしない。
    const maxDecoratedLength = Math.min(100000, Math.max(4000, job.text.length * 10));
    const acceptable = (text) => (text && text.length <= maxDecoratedLength ? text : '');
    let decorated;
    try {
      decorated = acceptable(await this._generateDecoration(job));
      if (!decorated) decorated = acceptable(await this._generateDecoration(job));
    } catch (error) {
      throw serviceError(502, '装飾に失敗しました');
    }
    if (!decorated) throw serviceError(502, '装飾に失敗しました');
    // 無効な ND や、装飾が増えていない本文は、問題点を伝えて再提出させる。
    // 直らなければ、最後の本文をそのまま返す。
    for (let attempt = 0; attempt < MAX_RESUBMISSIONS; attempt += 1) {
      if (decorated.length > MAX_VALIDATED_LENGTH) break;
      const problems = findDecorationProblems(decorated);
      if (!problems.length && countDecorations(decorated) <= countDecorations(job.text)) {
        problems.push(NO_DECORATION_PROBLEM);
      }
      if (!problems.length) break;
      let revised = '';
      try {
        revised = acceptable(await this._generateDecoration(job, { previous: decorated, problems }));
      } catch (_) {
        break;
      }
      if (!revised) break;
      decorated = revised;
    }
    return { text: decorated };
  }
}

module.exports = { DecorationsService, findDecorationProblems };
