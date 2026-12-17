'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { sendRequestError } = require('./system');

test('本文解析エラーのログに本文、メッセージ、スタックを含めない', (t) => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
  const warn = t.mock.method(console, 'warn', () => {});
  const unexpected = t.mock.method(console, 'error', () => {});
  const error = Object.assign(new SyntaxError('fixture parser message'), {
    status: 400, body: 'fixture request body', type: 'entity.parse.failed',
  });
  let status;
  let response;
  sendRequestError(error, { id: 'fixture-request-id' }, {
    status(value) { status = value; return this; },
    json(value) { response = value; },
  }, () => assert.fail('response not sent'));

  assert.equal(status, 400);
  assert.deepEqual(response, {
    error: 'SyntaxError',
    message: 'An unexpected error occurred',
    requestId: 'fixture-request-id',
  });
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [['[server] Request body rejected:', 400]]);
  assert.equal(unexpected.mock.callCount(), 0);
});
