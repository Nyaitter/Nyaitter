'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readResponseJson, readResponseText } = require('./boundedResponse');

test('上限内の外部応答はそのまま読める', async () => {
  assert.deepEqual(await readResponseJson(new Response('{"ok":true}'), 1024), { ok: true });
  assert.equal(await readResponseText(new Response('hello'), 1024), 'hello');
});

test('上限を超える外部応答は読み取りを打ち切る', async () => {
  await assert.rejects(readResponseText(new Response('x'.repeat(4096)), 1024), /too large/);
  const streamed = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('x'.repeat(2048)));
      controller.enqueue(new TextEncoder().encode('y'.repeat(2048)));
      controller.close();
    },
  }));
  await assert.rejects(readResponseText(streamed, 1024), /too large/);
});
