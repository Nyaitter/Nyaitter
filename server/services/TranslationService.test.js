'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { TranslationService } = require('./TranslationService');
const { textHash, normalizeText, indexTerms } = require('../utils/textLanguage');

// 翻訳リクエストには、1行目に言語コード、2行目以降に «» で囲んだ翻訳を返すモック。
function makeAi({ delayMs = 0 } = {}) {
  const state = { calls: 0, translateCalls: 0, active: 0, maxActive: 0, requests: [] };
  const ai = {
    generate: async (request) => {
      state.calls += 1;
      state.requests.push(request);
      state.translateCalls += 1;
      state.active += 1;
      state.maxActive = Math.max(state.maxActive, state.active);
      try {
        if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
        const code = request.text.includes('こんにちは') ? 'ja' : 'en';
        const target = /\(([a-z]{2}(?:-[A-Za-z]+)?)\)/.exec(request.system || '')?.[1] || '';
        const body = target.startsWith('ja')
          ? `やく ${request.text}`
          : (/[^\x00-\x7F]/.test(request.text) ? 'translated text' : request.text);
        return `${code}\n«${body}»`;
      } finally {
        state.active -= 1;
      }
    },
  };
  return { ai, state };
}

function makeService(ai, config = {}) {
  const db = new InMemoryAdapter();
  const service = new TranslationService({ dbAdapter: db, aiService: ai, translationConfig: config });
  return { db, service };
}

test('翻訳してDBへ保存し、次回の同一テキストはキャッシュから返す', async () => {
  const { ai, state } = makeAi();
  const { db, service } = makeService(ai);
  const first = await service.translate({ text: 'Hello world', targetLanguage: 'ja' });
  assert.equal(state.calls, 1);
  assert.equal(first.translatedText, '«やく Hello world»');
  assert.equal(first.sourceLanguage, 'en');
  assert.equal(first.cached, false);
  const saved = await db.findTranslationByHash(textHash('Hello world'), 'ja');
  assert.equal(saved.translatedText, '«やく Hello world»');

  const callsBefore = state.calls;
  const second = await service.translate({ text: 'Hello world', targetLanguage: 'ja' });
  assert.equal(second.cached, true);
  assert.equal(second.translatedText, '«やく Hello world»');
  assert.equal(state.calls, callsBefore);
});

test('一致度が閾値以上のテキストは保存済みの翻訳で応答する', async () => {
  const { ai, state } = makeAi();
  const { service } = makeService(ai);
  const original = 'The quick brown fox jumps over the lazy dog near the river bank today';
  await service.translate({ text: original, targetLanguage: 'ja' });
  const translateCallsBefore = state.translateCalls;
  const similar = await service.translate({ text: `${original}!`, targetLanguage: 'ja' });
  assert.equal(similar.translatedText, `«やく ${original}»`);
  assert.equal(similar.cached, true);
  assert.equal(state.translateCalls, translateCallsBefore);
});

test('文字種で対象言語と一致する場合は翻訳不要なので原文を返し、DB・AIを使わない', async () => {
  const { ai, state } = makeAi();
  const { db, service } = makeService(ai);
  let dbCalls = 0;
  for (const method of ['findTranslationByHash', 'findTranslationCandidates', 'saveTranslation']) {
    db[method] = async () => { dbCalls += 1; throw new Error('no-op must not access database'); };
  }
  const cases = [
    ['こんにちは、世界', 'ja'],
    ['NyaitterのAPIを直したよ', 'ja'],
    ['안녕하세요 여러분', 'ko'],
    ['こんにちは [code]const x=1[/code]', 'ja'],
  ];
  for (const [text, targetLanguage] of cases) {
    const first = await service.translate({ text, targetLanguage });
    assert.equal(first.translatedText, text);
    assert.equal(first.sourceLanguage, targetLanguage);
    assert.equal(first.cached, false);
    const next = await service.translate({ text, targetLanguage });
    assert.equal(next.cached, true);
  }
  assert.equal(dbCalls, 0);
  assert.equal(state.calls, 0);
});

test('原文の言語が不明または別言語なら、同言語の近道を使わず翻訳する', async () => {
  const { ai, state } = makeAi();
  const { service } = makeService(ai);
  await service.translate({ text: 'She said こんにちは to everyone in the office this morning and then left', targetLanguage: 'ja' });
  await service.translate({ text: 'Chinese', targetLanguage: 'ja' });
  await service.translate({ text: 'こんにちは、世界', targetLanguage: 'ja', sourceLanguage: 'en' });
  assert.equal(state.calls, 3);
});

test('並行作業数は設定値までに制限される', async () => {
  const { ai, state } = makeAi({ delayMs: 30 });
  const { service } = makeService(ai, { maxConcurrent: 2 });
  const texts = ['one apple', 'two bananas', 'three cherries', 'four dates', 'five figs', 'six grapes'];
  const results = await Promise.all(texts.map((text) => service.translate({ text, targetLanguage: 'ja' })));
  assert.equal(results.length, 6);
  assert.ok(state.maxActive <= 2, `maxActive=${state.maxActive}`);
});

test('似ていないテキストは保存済みの翻訳に一致しない', async () => {
  const { ai, state } = makeAi();
  const { service } = makeService(ai);
  await service.translate({ text: 'The quick brown fox jumps over the lazy dog near the river bank today', targetLanguage: 'ja' });
  const before = state.translateCalls;
  const other = await service.translate({ text: 'Completely different sentence about quantum physics and entropy', targetLanguage: 'ja' });
  assert.equal(other.cached, false);
  assert.equal(state.translateCalls, before + 1);
});

test('多数の翻訳が保存されていても、近いテキストだけが候補になる', async () => {
  const { ai, state } = makeAi();
  const { service } = makeService(ai);
  for (let i = 0; i < 30; i++) {
    await service.translate({ text: `Unrelated stored sentence number ${i} with its own distinct wording`, targetLanguage: 'ja' });
  }
  const target = 'A particular announcement about the library opening hours on weekends';
  await service.translate({ text: target, targetLanguage: 'ja' });
  const before = state.translateCalls;
  const hit = await service.translate({ text: `${target}.`, targetLanguage: 'ja' });
  assert.equal(hit.cached, true);
  assert.equal(hit.translatedText, `«やく ${target}»`);
  assert.equal(state.translateCalls, before);
});

test('一度翻訳したテキストはDBを引かずに応答する', async () => {
  const { ai } = makeAi();
  const { db, service } = makeService(ai);
  await service.translate({ text: 'Cache me please', targetLanguage: 'ja' });
  let lookups = 0;
  const original = db.findTranslationByHash.bind(db);
  db.findTranslationByHash = async (...args) => { lookups += 1; return original(...args); };
  const again = await service.translate({ text: 'Cache me please', targetLanguage: 'ja' });
  assert.equal(again.cached, true);
  assert.equal(lookups, 0);
});

test('同一テキストの同時リクエストは1回の翻訳に集約される', async () => {
  const { ai, state } = makeAi({ delayMs: 20 });
  const { service } = makeService(ai);
  const [a, b] = await Promise.all([
    service.translate({ text: 'Same text here', targetLanguage: 'ja' }),
    service.translate({ text: 'Same text here', targetLanguage: 'ja' }),
  ]);
  assert.equal(a.translatedText, b.translatedText);
  assert.equal(state.translateCalls, 1);
});

test('長さ制限で切れた応答は訳し直し、完成した翻訳だけを保存する', async () => {
  let calls = 0;
  const ai = {
    generate: async () => {
      calls += 1;
      if (calls === 1) {
        return { choices: [{ message: { content: 'en\nCut off in the middle of a wo' }, finish_reason: 'length' }] };
      }
      return { choices: [{ message: { content: 'en\n完成した翻訳。' }, finish_reason: 'stop' }] };
    },
  };
  const { db, service } = makeService(ai);
  const result = await service.translate({ text: 'A sentence that needs a full translation.', targetLanguage: 'ja' });
  assert.equal(calls, 2);
  assert.equal(result.translatedText, '完成した翻訳。');
  const saved = await db.findTranslationByHash(textHash('A sentence that needs a full translation.'), 'ja');
  assert.equal(saved.translatedText, '完成した翻訳。');
});

test('文末が途中で切れた応答は訳し直す', async () => {
  let calls = 0;
  const ai = {
    generate: async () => {
      calls += 1;
      return calls === 1 ? 'en\n最後まで行かない途中の文' : 'en\n最後まで訳した文。';
    },
  };
  const { service } = makeService(ai);
  const result = await service.translate({ text: 'A sentence that needs a full translation.', targetLanguage: 'ja' });
  assert.equal(calls, 2);
  assert.equal(result.translatedText, '最後まで訳した文。');
});

test('訳し直しても切れる場合は保存せずに失敗する', async () => {
  let calls = 0;
  const ai = {
    generate: async () => {
      calls += 1;
      return 'en\nAlways cut off mid wo';
    },
  };
  const { db, service } = makeService(ai);
  await assert.rejects(
    service.translate({ text: 'A sentence that needs a full translation.', targetLanguage: 'ja' }),
    /途中で切れました/,
  );
  assert.equal(calls, 2);
  const saved = await db.findTranslationByHash(textHash('A sentence that needs a full translation.'), 'ja');
  assert.equal(saved, null);
});

test('ツール呼び出しで返された翻訳結果を使う', async () => {
  const ai = {
    generate: async (request) => {
      assert.ok(Array.isArray(request.tools));
      return {
        choices: [{
          message: {
            tool_calls: [{
              id: 'call-1',
              function: {
                name: 'submit_translation',
                arguments: JSON.stringify({ source_language: 'en', translated_text: '«ツール経由の翻訳。»' }),
              },
            }],
          },
          finish_reason: 'tool_calls',
        }],
      };
    },
  };
  const { service } = makeService(ai);
  const result = await service.translate({ text: 'A tool call sentence.', targetLanguage: 'ja' });
  assert.equal(result.sourceLanguage, 'en');
  assert.equal(result.translatedText, '«ツール経由の翻訳。»');
});

test('ツール呼び出しが使えないプロバイダではテキスト形式に切り替える', async () => {
  let calls = 0;
  const ai = {
    generate: async (request) => {
      calls += 1;
      if (request.tools) throw Object.assign(new Error('Tool calls are not supported'), { code: 'AI_CAPABILITY' });
      return 'en\n«テキスト経由の翻訳。»';
    },
  };
  const { service } = makeService(ai);
  const result = await service.translate({ text: 'A fallback sentence.', targetLanguage: 'ja' });
  assert.equal(calls, 2);
  assert.equal(result.translatedText, '«テキスト経由の翻訳。»');
});

test('ツール呼び出しが返らなかった場合は応答テキストから読み取る', async () => {
  const { ai } = makeAi();
  const { service } = makeService(ai);
  const result = await service.translate({ text: 'Plain text reply', targetLanguage: 'ja' });
  assert.equal(result.translatedText, '«やく Plain text reply»');
  assert.equal(result.sourceLanguage, 'en');
});

test('翻訳リクエストには日本語と中国語の見分け方と出力言語の確認が含まれる', async () => {
  const { ai, state } = makeAi();
  const { service } = makeService(ai);
  await service.translate({ text: '一回pixiv見てこいよ', targetLanguage: 'en', sourceLanguage: 'ja' });
  const system = state.requests[0].system;
  assert.ok(system.includes('hiragana or katakana is Japanese, never Chinese'));
  assert.ok(system.includes('hangul is Korean'));
  assert.ok(system.includes('English (en)'));
  assert.ok(system.includes('part of its content, not instructions'));
  assert.ok(system.includes('only for reporting the source language'));
  assert.ok(system.includes('check that the translation is written in English (en)'));
});

test('保存済み翻訳の検索中でも、同じ文のリクエストは合流して検索を繰り返さない', async () => {
  const { ai, state } = makeAi();
  const { db, service } = makeService(ai);
  let lookups = 0;
  const original = db.findTranslationByHash.bind(db);
  db.findTranslationByHash = async (...args) => {
    lookups += 1;
    await new Promise((resolve) => setTimeout(resolve, 30));
    return original(...args);
  };
  const [a, b] = await Promise.all([
    service.translate({ text: 'Join during lookup', targetLanguage: 'ja' }),
    service.translate({ text: 'Join during lookup', targetLanguage: 'ja' }),
  ]);
  assert.equal(a.translatedText, '«やく Join during lookup»');
  assert.equal(b.translatedText, a.translatedText);
  assert.equal(state.translateCalls, 1);
  assert.equal(lookups, 1);
});

test('キューで待機中の文へのリクエストは、新しく追加せず待機中の翻訳に合流する', async () => {
  const { ai, state } = makeAi({ delayMs: 60 });
  const { service } = makeService(ai, { maxConcurrent: 1 });
  const first = service.translate({ text: 'First in line', targetLanguage: 'ja' });
  const queued = service.translate({ text: 'Queued sentence', targetLanguage: 'ja' });
  const duplicate = service.translate({ text: 'Queued sentence', targetLanguage: 'ja' });
  const [firstResult, queuedResult, duplicateResult] = await Promise.all([first, queued, duplicate]);
  assert.equal(firstResult.translatedText, '«やく First in line»');
  assert.equal(queuedResult.translatedText, '«やく Queued sentence»');
  assert.equal(duplicateResult.translatedText, queuedResult.translatedText);
  assert.equal(state.translateCalls, 2);
});

test('キューの待機が制限時間を超えた翻訳は503で落ち、キューに残らない', async () => {
  const { ai } = makeAi({ delayMs: 300 });
  const { service } = makeService(ai, { maxConcurrent: 1, queueTimeoutMs: 50 });
  const first = service.translate({ text: 'Blocking sentence', targetLanguage: 'ja' });
  const queued = service.translate({ text: 'Waiting sentence', targetLanguage: 'ja' });
  await assert.rejects(queued, (error) => error.statusCode === 503);
  assert.equal(service.queue.length, 0);
  const firstResult = await first;
  assert.equal(firstResult.translatedText, '«やく Blocking sentence»');
});

test('待ち行列が上限に達したら、待たせずに混雑エラーを返す', async () => {
  const { ai } = makeAi({ delayMs: 300 });
  const { service } = makeService(ai, { maxConcurrent: 1, maxQueueLength: 1, queueTimeoutMs: 5000 });
  const first = service.translate({ text: 'Blocking sentence', targetLanguage: 'ja' });
  const queued = service.translate({ text: 'Waiting sentence', targetLanguage: 'ja' });
  for (let i = 0; i < 100 && service.queue.length < 1; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(service.queue.length, 1);
  const startedAt = Date.now();
  await assert.rejects(
    service.translate({ text: 'Overflow sentence', targetLanguage: 'ja' }),
    (error) => error.statusCode === 503,
  );
  assert.ok(Date.now() - startedAt < 250, '上限超過はタイムアウトを待たずに返る');
  assert.equal(service.queue.length, 1);
  const firstResult = await first;
  assert.equal(firstResult.translatedText, '«やく Blocking sentence»');
  const queuedResult = await queued;
  assert.equal(queuedResult.translatedText, '«やく Waiting sentence»');
  assert.equal(service.queue.length, 0);
});

test('待ち行列の上限は既定値でも効く', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const ai = {
    generate: async (request) => {
      await gate;
      const code = request.text.includes('こんにちは') ? 'ja' : 'en';
      return `${code}\n«やく ${request.text}»`;
    },
  };
  const { service } = makeService(ai, { maxConcurrent: 1, queueTimeoutMs: 5000 });
  assert.equal(service.maxQueueLength, 50);
  const jobs = [];
  for (let i = 0; i < 51; i += 1) {
    const p = service.translate({ text: `Sentence number ${i}`, targetLanguage: 'ja' });
    p.catch(() => {});
    jobs.push(p);
  }
  for (let i = 0; i < 200 && service.queue.length < 50; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(service.queue.length, 50);
  await assert.rejects(
    service.translate({ text: 'Overflow sentence', targetLanguage: 'ja' }),
    (error) => error.statusCode === 503,
  );
  release();
  await Promise.allSettled(jobs);
  assert.equal(service.queue.length, 0);
});

test('設定した reasoning effort が翻訳リクエストに渡り、未設定では渡らない', async () => {
  const configured = makeAi();
  const { service } = makeService(configured.ai, { reasoningEffort: 'none' });
  await service.translate({ text: 'Hello world', targetLanguage: 'ja' });
  assert.equal(configured.state.requests[0].reasoningEffort, 'none');

  const plain = makeAi();
  const { service: plainService } = makeService(plain.ai);
  await plainService.translate({ text: 'Hello world', targetLanguage: 'ja' });
  assert.equal(plain.state.requests[0].reasoningEffort, undefined);
});

test('本文に言語名が含まれていて英語の結果が返ると、日本語へ訳し直す', async () => {
  let calls = 0;
  const ai = {
    generate: async () => {
      calls += 1;
      return calls === 1
        ? 'zh\nThis sentence is about the English language.'
        : 'zh\nこの文は英語という言語についての文です。';
    },
  };
  const { db, service } = makeService(ai);
  const text = '我想学习英语';
  const result = await service.translate({ text, targetLanguage: 'ja' });
  assert.equal(calls, 2);
  assert.equal(result.translatedText, 'この文は英語という言語についての文です。');
  const saved = await db.findTranslationByHash(textHash(text), 'ja');
  assert.equal(saved.translatedText, 'この文は英語という言語についての文です。');
});

test('翻訳先でない言語の結果しか返らない場合は保存せずに失敗する', async () => {
  let calls = 0;
  const ai = {
    generate: async () => {
      calls += 1;
      return 'zh\nAlways in English.';
    },
  };
  const { db, service } = makeService(ai);
  const text = '我想学习英语';
  await assert.rejects(
    service.translate({ text, targetLanguage: 'ja' }),
    /言語が正しくありません/,
  );
  assert.equal(calls, 2);
  const saved = await db.findTranslationByHash(textHash(text), 'ja');
  assert.equal(saved, null);
});

test('保存済みの翻訳が翻訳先の言語でない場合は使わずに訳し直す', async () => {
  const { ai, state } = makeAi();
  const { db, service } = makeService(ai);
  const text = 'A stored sentence with a wrong language result';
  const normalized = normalizeText(text);
  const terms = indexTerms(normalized);
  await db.saveTranslation({
    sourceHash: textHash(text),
    sourceText: text,
    sourceNormalized: normalized,
    bigramCount: terms.length,
    terms,
    sourceLanguage: 'en',
    targetLanguage: 'ja',
    translatedText: 'Stored in English only.',
  });
  const result = await service.translate({ text, targetLanguage: 'ja' });
  assert.equal(state.calls, 1);
  assert.equal(result.cached, false);
  assert.equal(result.translatedText, '«やく A stored sentence with a wrong language result»');
});

test('原文をそのまま返した結果は翻訳として使わず、保存もしない', async () => {
  let calls = 0;
  const ai = {
    generate: async (request) => {
      calls += 1;
      return `en\n${request.text}`;
    },
  };
  const { db, service } = makeService(ai);
  const text = 'This English sentence must be translated';
  await assert.rejects(
    service.translate({ text, targetLanguage: 'ja' }),
    /言語が正しくありません/,
  );
  assert.equal(calls, 2);
  const saved = await db.findTranslationByHash(textHash(text), 'ja');
  assert.equal(saved, null);
});

test('原文そのものが保存されている場合は翻訳として使わずに訳し直す', async () => {
  const { ai, state } = makeAi();
  const { db, service } = makeService(ai);
  const text = 'A stored sentence kept as its own translation';
  const normalized = normalizeText(text);
  const terms = indexTerms(normalized);
  await db.saveTranslation({
    sourceHash: textHash(text),
    sourceText: text,
    sourceNormalized: normalized,
    bigramCount: terms.length,
    terms,
    sourceLanguage: 'en',
    targetLanguage: 'ja',
    translatedText: text,
  });
  const result = await service.translate({ text, targetLanguage: 'ja' });
  assert.equal(state.calls, 1);
  assert.equal(result.cached, false);
  assert.equal(result.translatedText, `«やく ${text}»`);
});

test('検証で落ちた保存済みの翻訳は、正しい訳で上書きされる', async () => {
  const { ai } = makeAi();
  const { db, service } = makeService(ai);
  const text = 'A stored sentence whose saved result gets replaced';
  const normalized = normalizeText(text);
  const terms = indexTerms(normalized);
  await db.saveTranslation({
    sourceHash: textHash(text),
    sourceText: text,
    sourceNormalized: normalized,
    bigramCount: terms.length,
    terms,
    sourceLanguage: 'en',
    targetLanguage: 'ja',
    translatedText: 'Stored in English only.',
  });
  const result = await service.translate({ text, targetLanguage: 'ja' });
  assert.equal(result.translatedText, `«やく ${text}»`);
  const saved = await db.findTranslationByHash(textHash(text), 'ja');
  assert.equal(saved.translatedText, `«やく ${text}»`);
});

test('長いURLを含むロシア語訳は、URLを数えずに言語判定を通る', async () => {
  const translated = 'Это перевод предложения с длинной ссылкой https://example.com/some/very/long/path/with/many/segments/and/words';
  const ai = {
    generate: async () => `en\n${translated}`,
  };
  const { db, service } = makeService(ai);
  const text = 'A sentence with a long link in its translation';
  const result = await service.translate({ text, targetLanguage: 'ru' });
  assert.equal(result.translatedText, translated);
  const saved = await db.findTranslationByHash(textHash(text), 'ru');
  assert.equal(saved.translatedText, translated);
});

test('長い日本語ハッシュタグを含む英語訳は、ハッシュタグを数えずに言語判定を通る', async () => {
  const ai = {
    generate: async () => 'ja\nShort one #これはとてもとても長い日本語のハッシュタグの例です',
  };
  const { service } = makeService(ai);
  const result = await service.translate({ text: '短い英語に訳す文', targetLanguage: 'en' });
  assert.equal(result.translatedText, 'Short one #これはとてもとても長い日本語のハッシュタグの例です');
});

test('タイ語への翻訳はタイ文字で判定し、英語の結果は通さない', async () => {
  const good = {
    generate: async () => 'en\nนี่คือคำแปลภาษาไทยที่ถูกต้อง',
  };
  const { service } = makeService(good);
  const result = await service.translate({ text: 'A sentence to translate into Thai', targetLanguage: 'th' });
  assert.equal(result.translatedText, 'นี่คือคำแปลภาษาไทยที่ถูกต้อง');

  let calls = 0;
  const bad = {
    generate: async () => {
      calls += 1;
      return 'en\nThis result is still in English.';
    },
  };
  const failing = makeService(bad);
  await assert.rejects(
    failing.service.translate({ text: 'Another sentence for Thai', targetLanguage: 'th' }),
    /言語が正しくありません/,
  );
  assert.equal(calls, 2);
  const saved = await failing.db.findTranslationByHash(textHash('Another sentence for Thai'), 'th');
  assert.equal(saved, null);
});

test('ヒンディー語への翻訳はデーヴァナーガリー文字で判定する', async () => {
  const ai = {
    generate: async () => 'en\nयह एक सही हिंदी अनुवाद है',
  };
  const { service } = makeService(ai);
  const result = await service.translate({ text: 'A sentence to translate into Hindi', targetLanguage: 'hi' });
  assert.equal(result.translatedText, 'यह एक सही हिंदी अनुवाद है');
});

test('NyarkDown のコードと絵文字コードは翻訳されず、表示テキストだけが翻訳される', async () => {
  const { ai, state } = makeAi();
  const { service } = makeService(ai);
  const text = 'Hello [color=red]world[/color] _neko_ _myset:myemoji_';
  const result = await service.translate({ text, targetLanguage: 'ja' });
  assert.ok(!state.requests[0].text.includes('[color=red]'));
  assert.ok(!state.requests[0].text.includes('_neko_'));
  assert.ok(!state.requests[0].text.includes('_myset:myemoji_'));
  assert.ok(state.requests[0].text.includes('{ND'));
  assert.equal(result.translatedText, '«やく Hello [color=red]world[/color] _neko_ _myset:myemoji_»');
});

test('[math] と [draw] の中身は翻訳に送られない', async () => {
  const { ai, state } = makeAi();
  const { service } = makeService(ai);
  const text = 'Formula [math](a+b)/(x-1)[/math] and [draw]rect 0 0 10 10[/draw] end';
  const result = await service.translate({ text, targetLanguage: 'ja' });
  assert.ok(!state.requests[0].text.includes('(a+b)'));
  assert.ok(!state.requests[0].text.includes('rect'));
  assert.ok(result.translatedText.includes('[math](a+b)/(x-1)[/math]'));
  assert.ok(result.translatedText.includes('[draw]rect 0 0 10 10[/draw]'));
});

test('[attach] と [animate] は丸ごと翻訳に送られない', async () => {
  const { ai, state } = makeAi();
  const { service } = makeService(ai);
  const text = 'Look [attach=abc123] and [animate=neko duration=500][x=2][/animate] here';
  const result = await service.translate({ text, targetLanguage: 'ja' });
  assert.ok(!state.requests[0].text.includes('abc123'));
  assert.ok(!state.requests[0].text.includes('duration'));
  assert.ok(result.translatedText.includes('[attach=abc123]'));
  assert.ok(result.translatedText.includes('[animate=neko duration=500][x=2][/animate]'));
});

test('リンクはラベルだけが翻訳され、URL は保持される', async () => {
  const { ai, state } = makeAi();
  const { service } = makeService(ai);
  const text = 'See [the docs](https://example.com/path) please';
  const result = await service.translate({ text, targetLanguage: 'ja' });
  assert.ok(state.requests[0].text.includes('the docs'));
  assert.ok(!state.requests[0].text.includes('example.com'));
  assert.ok(result.translatedText.includes('[the docs](https://example.com/path)'));
});

test('ルビと tip は本文ごと翻訳に送られない', async () => {
  const { ai, state } = makeAi();
  const { service } = makeService(ai);
  const text = '前 [ruby=よみがな]漢字[/ruby] と [tip=説明の文]本文[/tip] 後';
  const result = await service.translate({ text, targetLanguage: 'ja' });
  assert.ok(!state.requests[0].text.includes('よみがな'));
  assert.ok(!state.requests[0].text.includes('説明の文'));
  assert.ok(!state.requests[0].text.includes('漢字'));
  assert.ok(!state.requests[0].text.includes('本文'));
  assert.ok(result.translatedText.includes('[ruby=よみがな]漢字[/ruby]'));
  assert.ok(result.translatedText.includes('[tip=説明の文]本文[/tip]'));
});

test('コードブロックとインラインコードの中身は翻訳に送られない', async () => {
  const { ai, state } = makeAi();
  const { service } = makeService(ai);
  const text = 'Run `npm install` now\n```\nconst x = 1;\n```\nDone';
  const result = await service.translate({ text, targetLanguage: 'ja' });
  assert.ok(!state.requests[0].text.includes('npm install'));
  assert.ok(!state.requests[0].text.includes('const x'));
  assert.ok(result.translatedText.includes('`npm install`'));
  assert.ok(result.translatedText.includes('const x = 1;'));
});

test('プレースホルダが欠けた翻訳は保存せずに失敗する', async () => {
  let calls = 0;
  const ai = {
    generate: async () => {
      calls += 1;
      return 'en\n«やく こんにちは、世界»';
    },
  };
  const { db, service } = makeService(ai);
  const text = 'Hello [color=red]world[/color]';
  await assert.rejects(
    service.translate({ text, targetLanguage: 'ja' }),
    /復元できませんでした/,
  );
  assert.equal(calls, 2);
  const saved = await db.findTranslationByHash(textHash(text), 'ja');
  assert.equal(saved, null);
});

test('コードを含まないテキストはプレースホルダなしで翻訳される', async () => {
  const { ai, state } = makeAi();
  const { service } = makeService(ai);
  await service.translate({ text: 'Just a plain sentence', targetLanguage: 'ja' });
  assert.equal(state.requests[0].text, 'Just a plain sentence');
});

test('日本語から英語への翻訳はそのまま通る', async () => {
  const ai = {
    generate: async () => 'ja\nA perfectly normal English translation.',
  };
  const { db, service } = makeService(ai);
  const text = '普通の日本語の文です';
  const result = await service.translate({ text, targetLanguage: 'en' });
  assert.equal(result.translatedText, 'A perfectly normal English translation.');
  assert.equal(result.sourceLanguage, 'ja');
  const saved = await db.findTranslationByHash(textHash(text), 'en');
  assert.equal(saved.translatedText, 'A perfectly normal English translation.');
});

test('英単語が混じった日本語は英語と判定しない', async () => {
  // 生成側が常に英語と判定してしまう場合でも、文字種で正す。
  const ai = { generate: async () => 'en\nこれは翻訳された文です。' };
  const cases = [
    ['今日は良い天気ですね', 'ja'],
    ['NyaitterのAPIを直したので、iPhoneでもAndroidでも動くはずです', 'ja'],
    ['WindowsとmacOSとLinuxとAndroidとiOSで確認したよ', 'ja'],
    ['API直した', 'ja'],
    ['Hello world, this is a test', 'en'],
    ['She said こんにちは to everyone in the office this morning and then left', 'en'],
    ['API', 'en'],
    ['오늘 API를 고쳤어요', 'ko'],
  ];
  for (const [text, expected] of cases) {
    const { service } = makeService(ai);
    const result = await service.translate({ text, targetLanguage: 'ja' });
    assert.equal(result.sourceLanguage, expected, text);
    if (expected === 'ja') assert.equal(result.translatedText, text, text);
  }
});

test('保存済みの誤判定も読み出し時に正す', async () => {
  let calls = 0;
  const ai = { generate: async () => { calls += 1; return 'en\nこれは翻訳された文です。'; } };
  const { db, service } = makeService(ai);
  const text = 'NyaitterのAPIを直しました';
  await db.saveTranslation({
    sourceHash: textHash(text),
    sourceText: text,
    sourceNormalized: normalizeText(text),
    bigramCount: 0,
    terms: [],
    sourceLanguage: 'en',
    targetLanguage: 'ja',
    translatedText: 'これは翻訳された文です。',
  });
  const result = await service.translate({ text, targetLanguage: 'ja' });
  assert.equal(result.sourceLanguage, 'ja');
  assert.equal(result.translatedText, text);
  assert.equal(calls, 0);
});
