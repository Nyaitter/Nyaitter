'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DecorationsService } = require('./DecorationsService');

const MONOLOGUE = 'We need to apply decorations to the user\'s text. The text is short, so we should plan which decorations to use for each part before writing the result.';

function toolResponse(text, { fenced = false } = {}) {
  const decorated = fenced ? `\`\`\`\n**${text}**\n\`\`\`` : `**${text}**`;
  return {
    choices: [{
      finish_reason: 'stop',
      message: {
        content: MONOLOGUE,
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: { name: 'submit_decoration', arguments: JSON.stringify({ decorated_text: decorated }) },
        }],
      },
    }],
  };
}

function makeAi({ delayMs = 0, fail = false, fenced = false, capability = false, contentOnly = false } = {}) {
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
        if (request.tools) {
          if (capability) throw Object.assign(new Error('Tool calls are not supported by this AI provider'), { code: 'AI_CAPABILITY' });
          if (contentOnly) return { choices: [{ finish_reason: 'stop', message: { content: MONOLOGUE } }] };
          return toolResponse(request.text, { fenced });
        }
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
  const request = state.requests[0];
  const system = request.system;
  assert.ok(system.includes('Direction: 読みやすく'));
  assert.ok(system.includes('- 太字: **文**'));
  assert.ok(system.includes('- 色: [color=色]文[/color]'));
  assert.equal(request.text, '大事な文');
  assert.equal(request.tools[0].name, 'submit_decoration');
  assert.equal(request.toolChoice, 'submit_decoration');
});

test('本文に思考が入って返っても、結果はツール呼び出しの装飾文だけになる', async () => {
  const { ai } = makeAi();
  const service = makeService(ai);
  const result = await service.decorate({ text: '大事な文', direction: '目を引く', decorations: LIST });
  assert.equal(result.text, '**大事な文**');
  assert.ok(!result.text.includes('We need'));
});

test('ツール呼び出しが返らない場合は本文を結果として採用しない', async () => {
  const { ai, state } = makeAi({ contentOnly: true });
  const service = makeService(ai);
  await assert.rejects(
    service.decorate({ text: '文', direction: '読みやすく', decorations: LIST }),
    (e) => e.status === 502,
  );
  assert.equal(state.calls, 2);
});

test('ツール非対応のプロバイダではテキスト形式で受け取る', async () => {
  const { ai, state } = makeAi({ capability: true });
  const service = makeService(ai);
  const result = await service.decorate({ text: '大事な文', direction: '読みやすく', decorations: LIST });
  assert.equal(result.text, '**大事な文**');
  assert.equal(state.calls, 2);
  assert.ok(!state.requests[1].tools);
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

test('待ち行列が上限に達したら、待たせずに混雑エラーを返す', async () => {
  const { ai } = makeAi({ delayMs: 300 });
  const service = makeService(ai, { maxConcurrent: 1, maxQueueLength: 1, queueTimeoutMs: 5000 });
  const first = service.decorate({ text: '文1', direction: '読みやすく', decorations: LIST });
  const second = service.decorate({ text: '文2', direction: '読みやすく', decorations: LIST });
  const startedAt = Date.now();
  await assert.rejects(
    service.decorate({ text: '文3', direction: '読みやすく', decorations: LIST }),
    (e) => e.status === 503,
  );
  assert.ok(Date.now() - startedAt < 250, '上限超過はタイムアウトを待たずに返る');
  assert.equal(service.queue.length, 1);
  await first;
  await second;
  assert.equal(service.queue.length, 0);
});

test('待ち行列の上限は既定値でも効く', async () => {
  const { ai } = makeAi({ delayMs: 50 });
  const service = new DecorationsService({
    aiService: ai,
    decorationsConfig: { maxConcurrent: 1, queueTimeoutMs: 5000, maxTextLength: 100, maxListLength: 5 },
  });
  assert.equal(service.maxQueueLength, 50);
  const jobs = [];
  for (let i = 0; i < 51; i += 1) {
    const p = service.decorate({ text: `文${i}`, direction: '読みやすく', decorations: LIST });
    p.catch(() => {});
    jobs.push(p);
  }
  assert.equal(service.queue.length, 50);
  await assert.rejects(
    service.decorate({ text: 'あふれた文', direction: '読みやすく', decorations: LIST }),
    (e) => e.status === 503,
  );
  await Promise.allSettled(jobs);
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

function toolResponseRaw(decorated) {
  return {
    choices: [{
      finish_reason: 'stop',
      message: {
        content: MONOLOGUE,
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: { name: 'submit_decoration', arguments: JSON.stringify({ decorated_text: decorated }) },
        }],
      },
    }],
  };
}

function makeScriptedAi(outputs) {
  const state = { calls: 0, requests: [] };
  const ai = {
    generate: async (request) => {
      state.calls += 1;
      state.requests.push(request);
      return toolResponseRaw(outputs[Math.min(state.calls - 1, outputs.length - 1)]);
    },
  };
  return { ai, state };
}

const BROKEN = '[sparkle]大事[/sparkle]な[grad=red orange yellow]文[/grad]と[bg=lightblue]色[/bg]、[animate=pulse]要点[/animate]';
const FIXED = '[color=red]大事[/color]な[grad=red orange]文[/grad]と[bg=white]色[/bg]、[weight=1.5]要点[/weight]';

test('無効な ND は問題点を伝えて再提出させ、直った本文を返す', async () => {
  const { ai, state } = makeScriptedAi([BROKEN, FIXED]);
  const service = makeService(ai);
  const result = await service.decorate({ text: '大事な文と色、要点', direction: '目を引く', decorations: LIST });
  assert.equal(result.text, FIXED);
  assert.equal(state.calls, 2);
  const revision = state.requests[1];
  assert.equal(revision.text, BROKEN);
  assert.ok(revision.system.includes('[sparkle]'));
  assert.ok(revision.system.includes('[grad=red orange yellow]'));
  assert.ok(revision.system.includes('[bg=lightblue]'));
  assert.ok(revision.system.includes('[animate=pulse]'));
});

test('再提出でも直らなければ、最後の本文をそのまま返す', async () => {
  const { ai, state } = makeScriptedAi([BROKEN]);
  const service = makeService(ai);
  const result = await service.decorate({ text: '大事な文と色、要点', direction: '目を引く', decorations: LIST });
  assert.equal(result.text, BROKEN);
  assert.equal(state.calls, 3);
});

test('装飾が付いていない提出は、付いていないことを伝えて再提出させる', async () => {
  const { ai, state } = makeScriptedAi(['大事な文', '**大事な文**']);
  const service = makeService(ai);
  const result = await service.decorate({ text: '大事な文', direction: '読みやすく', decorations: LIST });
  assert.equal(result.text, '**大事な文**');
  assert.equal(state.calls, 2);
  const revision = state.requests[1];
  assert.equal(revision.text, '大事な文');
  assert.ok(revision.system.includes('no decoration added'));
});

test('再提出しても装飾が付かなければ、最後の本文をそのまま返す', async () => {
  const { ai, state } = makeScriptedAi(['大事な文']);
  const service = makeService(ai);
  const result = await service.decorate({ text: '大事な文', direction: '読みやすく', decorations: LIST });
  assert.equal(result.text, '大事な文');
  assert.equal(state.calls, 3);
});

test('本文が変わらなかった結果はキャッシュせず、次回は作り直す', async () => {
  const { ai, state } = makeScriptedAi(['大事な文']);
  const service = makeService(ai);
  const input = { text: '大事な文', direction: '読みやすく', decorations: LIST };
  await service.decorate(input);
  await service.decorate(input);
  assert.equal(state.calls, 6);
});

test('定義済みオブジェクトへの animate は問題にしない', async () => {
  const animated = '[object=hero]**文**[/object][animate=hero]光る[/animate]';
  const { ai, state } = makeScriptedAi([animated]);
  const service = makeService(ai);
  const result = await service.decorate({ text: '文', direction: '目を引く', decorations: LIST });
  assert.equal(result.text, animated);
  assert.equal(state.calls, 1);
});
