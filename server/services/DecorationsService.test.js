'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DecorationsService } = require('./DecorationsService');

function makeAi({ delayMs = 0, fail = false, fenced = false } = {}) {
  const state = { calls: 0, active: 0, maxActive: 0, requests: [] };
  const ai = {
    generate: async (request) => {
      state.calls += 1;
      state.requests.push(request);
      state.active += 1;
      state.maxActive = Math.max(state.maxActive, state.active);
      try {
        if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (fail) throw new Error('provider unavailable');
        const decorated = `**${request.text}**`;
        return fenced ? `\`\`\`\n${decorated}\n\`\`\`` : decorated;
      } finally {
        state.active -= 1;
      }
    },
  };
  return { ai, state };
}

function makeService(ai, config = {}) {
  return new DecorationsService({
    aiService: ai,
    decorationsConfig: { maxConcurrent: 2, queueTimeoutMs: 1000, maxTextLength: 100, maxListLength: 5, ...config },
  });
}

const LIST = [{ name: '太字', format: '**文**' }, { name: '色', format: '[color=色]文[/color]' }];

test('装飾して返し、指示には渡された装飾だけが載る', async () => {
  const { ai, state } = makeAi();
  const service = makeService(ai);
  const result = await service.decorate({ text: '大事な文', direction: '読みやすく', decorations: LIST });
  assert.equal(result.text, '**大事な文**');
  assert.equal(state.calls, 1);
  const system = state.requests[0].system;
  assert.ok(system.includes('Direction: 読みやすく'));
  assert.ok(system.includes('- 太字: **文**'));
  assert.ok(system.includes('- 色: [color=色]文[/color]'));
  assert.equal(state.requests[0].text, '大事な文');
});

test('コードフェンスで包まれた応答はフェンスを取り除く', async () => {
  const { ai } = makeAi({ fenced: true });
  const service = makeService(ai);
  const result = await service.decorate({ text: '文', direction: '読みやすく', decorations: LIST });
  assert.equal(result.text, '**文**');
});

test('入力の検証で弾く', async () => {
  const { ai } = makeAi();
  const service = makeService(ai);
  await assert.rejects(service.decorate({ text: '', direction: '読みやすく', decorations: LIST }), (e) => e.status === 400);
  await assert.rejects(service.decorate({ text: 'あ'.repeat(101), direction: '読みやすく', decorations: LIST }), (e) => e.status === 400);
  await assert.rejects(service.decorate({ text: '文', direction: '', decorations: LIST }), (e) => e.status === 400);
  await assert.rejects(service.decorate({ text: '文', direction: '読みやすく', decorations: [] }), (e) => e.status === 400);
  await assert.rejects(service.decorate({ text: '文', direction: '読みやすく', decorations: [{ name: 'x' }] }), (e) => e.status === 400);
});

test('同時処理数の上限を守る', async () => {
  const { ai, state } = makeAi({ delayMs: 60 });
  const service = makeService(ai);
  const results = await Promise.all([
    service.decorate({ text: '文1', direction: '読みやすく', decorations: LIST }),
    service.decorate({ text: '文2', direction: '読みやすく', decorations: LIST }),
    service.decorate({ text: '文3', direction: '読みやすく', decorations: LIST }),
    service.decorate({ text: '文4', direction: '読みやすく', decorations: LIST }),
  ]);
  assert.equal(results.length, 4);
  assert.ok(state.maxActive <= 2, `maxActive=${state.maxActive}`);
});

test('待ちが長すぎる場合は打ち切る', async () => {
  const { ai } = makeAi({ delayMs: 300 });
  const service = makeService(ai, { maxConcurrent: 1, queueTimeoutMs: 50 });
  const first = service.decorate({ text: '文1', direction: '読みやすく', decorations: LIST });
  await assert.rejects(
    service.decorate({ text: '文2', direction: '読みやすく', decorations: LIST }),
    (e) => e.status === 503,
  );
  await first;
});

test('同じ入力はキャッシュから返し、生成は1回だけ', async () => {
  const { ai, state } = makeAi();
  const service = makeService(ai);
  const input = { text: '大事な文', direction: '読みやすく', decorations: LIST };
  const first = await service.decorate(input);
  const second = await service.decorate(input);
  assert.equal(first.text, '**大事な文**');
  assert.equal(second.text, first.text);
  assert.equal(state.calls, 1);
});

test('処理中の同じ入力は1回の生成を共有する', async () => {
  const { ai, state } = makeAi({ delayMs: 60 });
  const service = makeService(ai);
  const input = { text: '大事な文', direction: '読みやすく', decorations: LIST };
  const [a, b] = await Promise.all([service.decorate(input), service.decorate(input)]);
  assert.equal(a.text, b.text);
  assert.equal(state.calls, 1);
});

test('プロバイダの失敗は 502 で返す', async () => {
  const { ai } = makeAi({ fail: true });
  const service = makeService(ai);
  await assert.rejects(
    service.decorate({ text: '文', direction: '読みやすく', decorations: LIST }),
    (e) => e.status === 502,
  );
});
