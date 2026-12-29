'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  AiService,
  resolveReasoningEffort,
  isValidReasoningEffort,
  modelOmitsReasoningEffort,
  isReasoningEffortError,
  parseToolCalls,
  parseRetryAfterMs,
  rateLimitDelayMs,
} = require('./AiService');

test('resolveReasoningEffort accepts only exact API values', () => {
  assert.equal(resolveReasoningEffort(''), null);
  assert.equal(resolveReasoningEffort(undefined), null);
  assert.equal(resolveReasoningEffort('none'), 'none');
  assert.equal(resolveReasoningEffort('medium'), 'medium');
  assert.equal(resolveReasoningEffort('xhigh'), 'xhigh');
  // No normalization: near-miss spellings are invalid, never rewritten.
  assert.equal(resolveReasoningEffort('middle'), null);
  assert.equal(resolveReasoningEffort('Medium'), null);
  assert.equal(resolveReasoningEffort(' LOW '), null);
  assert.equal(resolveReasoningEffort('default'), null);
  assert.equal(resolveReasoningEffort('bogus'), null);
  assert.equal(isValidReasoningEffort(''), true);
  assert.equal(isValidReasoningEffort('medium'), true);
  assert.equal(isValidReasoningEffort('middle'), false);
  assert.equal(isValidReasoningEffort('Medium'), false);
  assert.equal(isValidReasoningEffort('bogus'), false);
});

test('modelOmitsReasoningEffort only skips non-reasoning families', () => {
  assert.equal(modelOmitsReasoningEffort('gpt-4o'), true);
  assert.equal(modelOmitsReasoningEffort('gpt-4o-mini'), true);
  assert.equal(modelOmitsReasoningEffort('gpt-3.5-turbo'), true);
  assert.equal(modelOmitsReasoningEffort('chatgpt-4o-latest'), true);
  assert.equal(modelOmitsReasoningEffort('o3'), false);
  assert.equal(modelOmitsReasoningEffort('gpt-5'), false);
  assert.equal(modelOmitsReasoningEffort('future-model-1'), false);
});

test('isReasoningEffortError matches only effort rejections', () => {
  assert.equal(isReasoningEffortError({ statusCode: 400, param: 'reasoning_effort', code: 'unsupported_value' }), true);
  assert.equal(isReasoningEffortError({ statusCode: 400, param: '', code: 'invalid reasoning_effort value' }), true);
  assert.equal(isReasoningEffortError({ statusCode: 400, param: 'reasoning', code: '' }), true);
  assert.equal(isReasoningEffortError({ statusCode: 400, param: '', code: '', detailMessage: 'reasoning is not supported for this model' }), true);
  assert.equal(isReasoningEffortError({ statusCode: 400, param: 'max_completion_tokens', code: 'unsupported_value' }), false);
  assert.equal(isReasoningEffortError({ statusCode: 400, param: '', code: '', detailMessage: 'context length exceeded' }), false);
  assert.equal(isReasoningEffortError({ statusCode: 429, param: 'reasoning_effort', code: '' }), false);
  assert.equal(isReasoningEffortError(new Error('boom')), false);
});

async function withFakeOpenAi(run, onChat, providerExtra = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push({ url: req.url, body: body ? JSON.parse(body) : null });
      res.setHeader('content-type', 'application/json');
      if (req.url.endsWith('/models')) {
        res.end(JSON.stringify({ data: [{ id: 'gpt-5' }, { id: 'o3' }, { id: 'gpt-4o' }] }));
      } else {
        const reply = onChat ? onChat(requests[requests.length - 1].body) : null;
        if (reply) {
          res.statusCode = reply.status;
          for (const [name, value] of Object.entries(reply.headers || {})) res.setHeader(name, value);
          res.end(JSON.stringify(reply.payload));
        } else {
          res.end(JSON.stringify({ choices: [{ message: { content: '<safe>' } }] }));
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aisvc-test-'));
  try {
    const service = new AiService({
      providers: [{ id: 'fake', type: 'openai', url: `http://127.0.0.1:${server.address().port}/v1`, apikey: 'test-key', ...providerExtra }],
      modelDbPath: path.join(dir, 'models.json'),
      workDir: dir,
    });
    await run(service, requests);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('translation retries without tools only for an explicit tools capability rejection', async () => {
  const InMemoryAdapter = require('../../adapters/database/InMemoryAdapter');
  const { TranslationService } = require('../TranslationService');
  for (const [status, code, param, recover] of [
    [400, 'unsupported_parameter', 'tools', true],
    [422, 'unsupported_parameter', 'tools', true],
    [401, 'unsupported_parameter', 'tools', false],
    [400, 'invalid_function_parameters', 'tools', false],
    [400, 'unsupported_parameter', 'max_tokens', false],
  ]) {
    await withFakeOpenAi(async (ai, requests) => {
      const translation = new TranslationService({
        dbAdapter: new InMemoryAdapter(), aiService: ai,
        translationConfig: { provider: 'fake', model: 'gpt-5' },
      });
      const attempt = translation.translate({ text: 'Hello there.', targetLanguage: 'ja' });
      if (recover) assert.equal((await attempt).translatedText, 'こんにちは。');
      else await assert.rejects(attempt, (e) => e.statusCode === status);
      const chats = requests.filter(({ url }) => url.endsWith('/chat/completions'));
      assert.deepEqual(chats.map(({ body }) => Boolean(body.tools)), recover ? [true, false] : [true]);
      assert.ok(chats.every(({ body }) => body.model === 'gpt-5'));
    }, (body) => body.tools
      ? { status, payload: { error: { code, param } } }
      : { status: 200, payload: { choices: [{ message: { content: 'en\nこんにちは。' }, finish_reason: 'stop' }] } });
  }
});

test('generate sends reasoning_effort for OpenAI chat completions', async () => {
  await withFakeOpenAi(async (service, requests) => {
    await service.generate({ provider: 'fake', model: 'gpt-5', text: 'hi', reasoningEffort: 'medium' });
    const chat = requests.find((r) => r.url.endsWith('/chat/completions'));
    assert.ok(chat, 'chat completion request captured');
    assert.equal(chat.body.reasoning_effort, 'medium');
  });
});

test('generate does not send non-exact effort spellings', async () => {
  await withFakeOpenAi(async (service, requests) => {
    await service.generate({ provider: 'fake', model: 'gpt-5', text: 'hi', reasoningEffort: 'middle' });
    const chat = requests.find((r) => r.url.endsWith('/chat/completions'));
    assert.ok(chat);
    assert.ok(!('reasoning_effort' in chat.body));
  });
});

test('generate omits reasoning_effort by default (current behavior preserved)', async () => {
  await withFakeOpenAi(async (service, requests) => {
    await service.generate({ provider: 'fake', model: 'gpt-5', text: 'hi' });
    const chat = requests.find((r) => r.url.endsWith('/chat/completions'));
    assert.ok(chat);
    assert.ok(!('reasoning_effort' in chat.body));
  });
});

test('generate passes efforts through as-is and skips non-reasoning models', async () => {
  await withFakeOpenAi(async (service, requests) => {
    await service.generate({ provider: 'fake', model: 'o3', text: 'hi', reasoningEffort: 'none' });
    await service.generate({ provider: 'fake', model: 'gpt-4o', text: 'hi', reasoningEffort: 'high' });
    const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chats.length, 2);
    // No per-model remapping: the configured value reaches the API unchanged.
    assert.equal(chats[0].body.reasoning_effort, 'none');
    assert.ok(!('reasoning_effort' in chats[1].body));
  });
});

test('generate retries once without reasoning_effort when the API rejects the value', async () => {
  const effortError = {
    status: 400,
    payload: { error: { code: 'unsupported_value', param: 'reasoning_effort', message: "Unsupported value: 'reasoning_effort' does not support 'none' with this model." } },
  };
  await withFakeOpenAi(async (service, requests) => {
    const result = await service.generate({ provider: 'fake', model: 'o3', text: 'hi', reasoningEffort: 'none' });
    assert.ok(result.choices);
    const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chats.length, 2);
    assert.equal(chats[0].body.reasoning_effort, 'none');
    assert.ok(!('reasoning_effort' in chats[1].body));
  }, (body) => ('reasoning_effort' in body ? effortError : null));
});

test('generate retries without reasoning_effort when the rejection names the reasoning param', async () => {
  const effortError = {
    status: 400,
    payload: { error: { code: 'invalid_request_error', param: 'reasoning', message: 'reasoning is not supported with tools' } },
  };
  await withFakeOpenAi(async (service, requests) => {
    const result = await service.generate({ provider: 'fake', model: 'o3', text: 'hi', reasoningEffort: 'none' });
    assert.ok(result.choices);
    const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chats.length, 2);
    assert.equal(chats[0].body.reasoning_effort, 'none');
    assert.ok(!('reasoning_effort' in chats[1].body));
  }, (body) => ('reasoning_effort' in body ? effortError : null));
});

test('parseToolCalls reads OpenAI and Gemini tool calls', () => {
  assert.deepEqual(parseToolCalls({
    choices: [{ message: { tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_post', arguments: '{"post_id": 42}' } }] } }],
  }), [{ id: 'call_1', name: 'get_post', args: { post_id: 42 } }]);
  assert.deepEqual(parseToolCalls({
    candidates: [{ content: { parts: [{ functionCall: { name: 'apply_cushion', args: {} } }, { text: 'ok' }] } }],
  }), [{ id: null, name: 'apply_cushion', args: {} }]);
  assert.deepEqual(parseToolCalls({ choices: [{ message: { content: '<safe>' } }] }), []);
  assert.deepEqual(parseToolCalls(null), []);
});

test('parseToolCalls reads tool calls serialized as JSON in the content', () => {
  assert.deepEqual(parseToolCalls({
    choices: [{ message: { content: '[{"name":"submit_decoration","parameters":{"decorated_text":"**文**"}}]' } }],
  }), [{ id: null, name: 'submit_decoration', args: { decorated_text: '**文**' } }]);
  assert.deepEqual(parseToolCalls({
    choices: [{ message: { content: '{"name":"get_post","arguments":"{\\"post_id\\":3}"}' } }],
  }), [{ id: null, name: 'get_post', args: { post_id: 3 } }]);
  assert.deepEqual(parseToolCalls({
    choices: [{ message: { content: '```json\n[{"type":"function","function":{"name":"get_post","arguments":{"post_id":5}}}]\n```' } }],
  }), [{ id: null, name: 'get_post', args: { post_id: 5 } }]);
  // ツール呼び出しの形をしていない JSON や、思考文はツール呼び出しにしない。
  assert.deepEqual(parseToolCalls({ choices: [{ message: { content: '{"name":"ただの文"}' } }] }), []);
  assert.deepEqual(parseToolCalls({ choices: [{ message: { content: 'We need to plan the decorations first.' } }] }), []);
});

test('generate sends tools and tool turns for OpenAI chat completions', async () => {
  const toolReply = {
    status: 200,
    payload: {
      choices: [{ message: { tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'set_author_age', arguments: '{"band":"18-24"}' } }] } }],
    },
  };
  await withFakeOpenAi(async (service, requests) => {
    const response = await service.generate({
      provider: 'fake',
      model: 'gpt-5',
      system: 'sys',
      tools: [{ name: 'set_author_age', description: '年齢帯', parameters: { type: 'object', properties: { band: { type: 'string' } } } }],
      turns: [
        { role: 'user', text: '判定してください' },
        { role: 'assistant', toolCalls: [{ id: 'call_1', name: 'get_post', args: { post_id: 7 } }] },
        { role: 'tool', results: [{ id: 'call_1', name: 'get_post', result: { post: { id: 7 } } }] },
      ],
    });
    assert.deepEqual(parseToolCalls(response), [{ id: 'call_9', name: 'set_author_age', args: { band: '18-24' } }]);
    const chat = requests.find((r) => r.url.endsWith('/chat/completions'));
    assert.ok(chat, 'chat completion request captured');
    assert.equal(chat.body.tools[0].type, 'function');
    assert.equal(chat.body.tools[0].function.name, 'set_author_age');
    const assistant = chat.body.messages.find((message) => message.role === 'assistant');
    assert.equal(assistant.tool_calls[0].function.name, 'get_post');
    assert.equal(assistant.tool_calls[0].function.arguments, '{"post_id":7}');
    const toolMessage = chat.body.messages.find((message) => message.role === 'tool');
    assert.equal(toolMessage.tool_call_id, 'call_1');
    assert.deepEqual(JSON.parse(toolMessage.content), { post: { id: 7 } });
  }, () => toolReply);
});

test('generate forces the chosen tool when toolChoice is set', async () => {
  await withFakeOpenAi(async (service, requests) => {
    await service.generate({
      provider: 'fake',
      model: 'gpt-5',
      text: 'hi',
      tools: [{ name: 'submit_decoration', description: 'Report the decorated text.', parameters: { type: 'object', properties: { decorated_text: { type: 'string' } } } }],
      toolChoice: 'submit_decoration',
    });
    const chat = requests.find((r) => r.url.endsWith('/chat/completions'));
    assert.ok(chat, 'chat completion request captured');
    assert.deepEqual(chat.body.tool_choice, { type: 'function', function: { name: 'submit_decoration' } });
  });
});

const toolCallReply = {
  status: 200,
  payload: {
    choices: [{ message: { tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'submit_translation', arguments: '{"source_language":"en","translated_text":"こんにちは"}' } }] } }],
  },
};
const translationTools = [{ name: 'submit_translation', description: 'Report the translation.', parameters: { type: 'object', properties: { translated_text: { type: 'string' } } } }];

test('generate sends tool_choice required from the start when the provider declares toolcall required', async () => {
  await withFakeOpenAi(async (service, requests) => {
    const response = await service.generate({
      provider: 'fake', model: 'gpt-5', text: 'hello',
      tools: translationTools, toolChoice: 'submit_translation',
    });
    assert.equal(parseToolCalls(response).length, 1);
    const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chats.length, 1);
    assert.equal(chats[0].body.tool_choice, 'required');
  }, (body) => (body.tool_choice === 'required' ? toolCallReply : { status: 400, payload: { message: 'Invalid JSON' } }), { toolcall: 'required' });
});

test('generate adds tool_choice required when a required provider gets tools without a choice', async () => {
  await withFakeOpenAi(async (service, requests) => {
    const response = await service.generate({ provider: 'fake', model: 'gpt-5', text: 'hello', tools: translationTools });
    assert.equal(parseToolCalls(response).length, 1);
    const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chats.length, 1);
    assert.equal(chats[0].body.tool_choice, 'required');
  }, (body) => (body.tool_choice === 'required' ? toolCallReply : null), { toolcall: 'required' });
});

test('generate does not force a tool call on a continuation request even for required providers', async () => {
  await withFakeOpenAi(async (service, requests) => {
    const response = await service.generate({
      provider: 'fake', model: 'gpt-5',
      tools: translationTools,
      turns: [
        { role: 'user', text: '判定してください' },
        { role: 'assistant', toolCalls: [{ id: 'call_1', name: 'submit_translation', args: { translated_text: 'x' } }] },
        { role: 'tool', results: [{ id: 'call_1', name: 'submit_translation', result: { ok: true } }] },
      ],
    });
    assert.equal(response.choices[0].message.content, '<safe>');
    const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chats.length, 1);
    assert.ok(!('tool_choice' in chats[0].body));
  }, null, { toolcall: 'required' });
});

test('generate forces required on the first request of a tool conversation for required providers', async () => {
  await withFakeOpenAi(async (service, requests) => {
    const response = await service.generate({
      provider: 'fake', model: 'gpt-5',
      tools: translationTools,
      turns: [{ role: 'user', text: '判定してください' }],
    });
    assert.equal(parseToolCalls(response).length, 1);
    const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chats.length, 1);
    assert.equal(chats[0].body.tool_choice, 'required');
  }, (body) => (body.tool_choice === 'required' ? toolCallReply : null), { toolcall: 'required' });
});

test('generate falls back to required once when the named tool_choice form is rejected', async () => {
  await withFakeOpenAi(async (service, requests) => {
    const response = await service.generate({
      provider: 'fake', model: 'gpt-5', text: 'hi',
      tools: translationTools, toolChoice: 'submit_translation',
    });
    assert.equal(parseToolCalls(response).length, 1);
    const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chats.length, 2);
    assert.deepEqual(chats[0].body.tool_choice, { type: 'function', function: { name: 'submit_translation' } });
    assert.equal(chats[1].body.tool_choice, 'required');
  }, (body) => (body.tool_choice === 'required' ? toolCallReply : { status: 400, payload: { message: 'Invalid JSON' } }));
});

test('generate retries with required when tools were given but not called', async () => {
  await withFakeOpenAi(async (service, requests) => {
    const response = await service.generate({ provider: 'fake', model: 'gpt-5', text: 'hello', tools: translationTools });
    assert.equal(parseToolCalls(response).length, 1);
    const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chats.length, 2);
    assert.ok(!('tool_choice' in chats[0].body));
    assert.equal(chats[1].body.tool_choice, 'required');
  }, (body) => (body.tool_choice === 'required' ? toolCallReply : null));
});

test('generate returns the text response when the required retry still makes no tool call', async () => {
  await withFakeOpenAi(async (service, requests) => {
    const response = await service.generate({ provider: 'fake', model: 'gpt-5', text: 'hello', tools: translationTools });
    assert.equal(response.choices[0].message.content, '<safe>');
    const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chats.length, 2);
  });
});

test('request errors keep a top-level message as the detail', async () => {
  await withFakeOpenAi(async (service) => {
    await assert.rejects(
      service.generate({ provider: 'fake', model: 'gpt-5', text: 'hi' }),
      (error) => error.statusCode === 400 && error.detailMessage === 'plain failure',
    );
  }, () => ({ status: 400, payload: { message: 'plain failure' } }));
});

test('normalizeProviders validates the toolcall declaration', () => {
  const { normalizeProviders } = require('../../utils/aiSettings');
  assert.equal(normalizeProviders([{ type: 'openai' }])[0].toolcall, 'auto');
  assert.equal(normalizeProviders([{ type: 'openai', toolcall: 'required' }])[0].toolcall, 'required');
  assert.throws(() => normalizeProviders([{ type: 'openai', toolcall: 'always' }]), /toolcall must be auto or required/);
});

test('generate does not retry unrelated API errors', async () => {
  const otherError = {
    status: 400,
    payload: { error: { code: 'unsupported_value', param: 'max_completion_tokens', message: 'Unsupported parameter.' } },
  };
  await withFakeOpenAi(async (service, requests) => {
    await assert.rejects(service.generate({ provider: 'fake', model: 'o3', text: 'hi', reasoningEffort: 'none' }));
    const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chats.length, 1);
  }, () => otherError);
});

test('generate pins an explicit model and does not walk other models', async () => {
  const serverError = {
    status: 500,
    payload: { error: { code: 'internal', message: 'boom' } },
  };
  await withFakeOpenAi(async (service, requests) => {
    await assert.rejects(service.generate({ provider: 'fake', model: 'o3', text: 'hi' }));
    const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chats.length, 1);
    assert.equal(chats[0].body.model, 'o3');
  }, () => serverError);
});

test('generate retries the same model after a 429 instead of walking models', async () => {
  const rateLimited = {
    status: 429,
    headers: { 'retry-after': '0' },
    payload: { error: { code: 'rate_limit', message: 'slow down' } },
  };
  let calls = 0;
  await withFakeOpenAi(async (service, requests) => {
    const result = await service.generate({ provider: 'fake', model: 'gpt-5', text: 'hi' });
    assert.ok(result.choices);
    const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chats.length, 2);
    assert.ok(chats.every((chat) => chat.body.model === 'gpt-5'));
  }, () => (++calls === 1 ? rateLimited : null));
});

test('generate gives up on a 429 when the backoff would pass the routing deadline', async () => {
  const rateLimited = {
    status: 429,
    payload: { error: { code: 'rate_limit', message: 'slow down' } },
  };
  await withFakeOpenAi(async (service, requests) => {
    await assert.rejects(
      service.generate({ provider: 'fake', model: 'gpt-5', text: 'hi', routingTimeoutMs: 50 }),
      (error) => error.statusCode === 429,
    );
    const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
    assert.equal(chats.length, 1);
  }, () => rateLimited);
});

test('parseRetryAfterMs and rateLimitDelayMs follow Retry-After, else backoff', () => {
  assert.equal(parseRetryAfterMs('2'), 2000);
  assert.equal(parseRetryAfterMs('0'), 0);
  assert.equal(parseRetryAfterMs(''), null);
  assert.equal(parseRetryAfterMs('not-a-date'), null);
  const future = parseRetryAfterMs(new Date(Date.now() + 5000).toUTCString());
  assert.ok(future > 3000 && future <= 5000);
  assert.equal(rateLimitDelayMs({ retryAfterMs: 5000 }, 1), 5000);
  assert.equal(rateLimitDelayMs({ retryAfterMs: 120000 }, 1), 30000);
  assert.equal(rateLimitDelayMs({}, 1), 1000);
  assert.equal(rateLimitDelayMs({}, 2), 2000);
  assert.equal(rateLimitDelayMs({}, 3), 4000);
  assert.equal(rateLimitDelayMs({}, 10), 30000);
});

test('singleAttempt pins the provider and model without discovery or a retry', async () => {
  await withFakeOpenAi(async (service, requests) => {
    await assert.rejects(service.generate({
      singleAttempt: true, provider: 'fake', model: 'gpt-5', text: '[]',
      system: 'classify', maxOutputTokens: 1024, reasoningEffort: 'medium', timeoutMs: 500,
    }), { statusCode: 429 });
    assert.deepEqual(requests.map(request => request.url), ['/v1/chat/completions']);
    assert.equal(requests[0].body.model, 'gpt-5');
    assert.equal(requests[0].body.max_tokens, 1024);
    assert.deepEqual(requests[0].body.messages[0], { role: 'system', content: 'classify' });
  }, () => ({ status: 429, payload: {} }));
});

test('AutoMod selects one registered Sarashina model and rejects ambiguous providers', () => {
  const { resolveAutoModProvider } = require('../../utils/aiSettings');
  const other = { id: 'other', type: 'openai', url: 'https://other.test', defmodel: 'another-model' };
  const sarashina = { id: 'Japanese', type: 'openai', url: 'https://models.test', defmodel: 'sarashina3-nano' };
  const choices = [other, sarashina];
  const expected = { provider: 'Japanese', model: 'sarashina3-nano' };
  assert.deepEqual(resolveAutoModProvider(choices, 'auto', 'another-model'), expected);
  assert.deepEqual(resolveAutoModProvider(choices, 'japanese', 'sarashina3-nano'), expected);
  assert.equal(resolveAutoModProvider(choices, 'other', ''), null);
  assert.equal(resolveAutoModProvider(choices, 'auto', 'sarashina-unregistered'), null);
  assert.equal(resolveAutoModProvider([...choices, { ...sarashina, id: 'second' }], 'auto', ''), null);
});
