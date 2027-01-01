'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const D1Adapter = require('./d1/D1Adapter');
const { emptyState } = require('../../utils/postDrafts');

test('D1 worker stores revision CAS atomically, scopes pairs and finds all draft attachment slots', async () => {
  const sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys = ON; CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1),(2),(3);');
  sql.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0083_post_drafts.sql'), 'utf8'));
  const binding = {
    prepare(statement) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first() { return sql.prepare(statement).get(...args) ?? null; },
        async all() { return { results: sql.prepare(statement).all(...args) }; },
        async run() { return { meta: { changes: sql.prepare(statement).run(...args).changes } }; },
      };
    },
  };
  const worker = (await import(pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')))).default;
  const adapter = new D1Adapter({ workerUrl: 'https://d1-proxy.test', authToken: 'fixture' });
  adapter.fetchImpl = (url, init) => worker.fetch(new Request(url, init), { DB: binding, AUTH_TOKEN: 'fixture' });
  const draft = name => ({ ...emptyState(), quick: { content: name, files: [], polls: [] } });
  assert.deepEqual(await adapter.getPostDrafts(1, 2), { revision: 0, state: emptyState() });
  const results = await Promise.all(['a', 'b', 'c'].map(name => adapter.compareAndSetPostDrafts(1, 2, 0, draft(name))));
  assert.equal(results.filter(r => r.applied).length, 1);
  assert.equal(results.filter(r => !r.applied).length, 2);
  const winner = results.find(r => r.applied);
  for (const result of results) assert.deepEqual(result.state, winner.state);
  assert.deepEqual(await adapter.getPostDrafts(3, 2), { revision: 0, state: emptyState() });
  const files = ['full', 'quick', 'manual'].map(id => ({ id, key: 'attachments/2/' + id + '.txt', name: id, type: 'text/plain', mask: false }));
  const state = {
    full: { content: '', files: [files[0]], polls: [] },
    quick: { content: '', files: [files[1]], polls: [] },
    manual: [{ id: 'saved', savedAt: 1, content: '', files: [files[2]], polls: [] }],
  };
  assert.deepEqual(await adapter.compareAndSetPostDrafts(1, 2, 1, state), { applied: true, revision: 2, state });
  for (const { key } of files) assert.equal(await adapter.hasPostDraftAttachmentKeys([key]), true, key);
  assert.equal(await adapter.hasPostDraftAttachmentKeys(['attachments/2/absent.txt']), false);
  assert.equal(await adapter.hasPostDraftAttachmentKeys(['attachments/2/legacy/nested.txt']), false);
  const key = files[0].key;
  assert.equal(await adapter.claimPostDraftAttachmentDeletion([key]), null);
  await assert.rejects(adapter.withPostDraftAttachmentWrite(key, async () => assert.fail('must not overwrite active draft')), { statusCode: 409 });
  assert.equal((await adapter.compareAndSetPostDrafts(1, 2, 2, emptyState())).applied, true);
  const claim = await adapter.claimPostDraftAttachmentDeletion([key]);
  assert.ok(claim?.token);
  await assert.rejects(adapter.compareAndSetPostDrafts(1, 2, 3, state), { statusCode: 409 });
  await assert.rejects(adapter.withPostDraftAttachmentWrite(key, async () => {}), { statusCode: 409 });
  await adapter.finishPostDraftAttachmentDeletion(claim, true);
  await assert.rejects(adapter.compareAndSetPostDrafts(1, 2, 3, state), { statusCode: 409 });
  // Stale writes still return the newer server state, even if the stale input contains a removed key.
  assert.deepEqual(await adapter.compareAndSetPostDrafts(1, 2, 0, state), { applied: false, revision: 3, state: emptyState() });
  let unblock;
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  const writing = adapter.withPostDraftAttachmentWrite(key, async () => {
    started();
    await new Promise(resolve => { unblock = resolve; });
    return 'uploaded';
  });
  await entered;
  await assert.rejects(adapter.compareAndSetPostDrafts(1, 2, 3, state), { statusCode: 409 });
  unblock();
  assert.equal(await writing, 'uploaded');
  assert.equal((await adapter.compareAndSetPostDrafts(1, 2, 3, state)).applied, true);
  sql.exec('DELETE FROM users WHERE id = 2');
  assert.equal(await adapter.hasPostDraftAttachmentKeys(files.map(f => f.key)), false);
  assert.deepEqual(await adapter.getPostDrafts(1, 2), { revision: 0, state: emptyState() });
  sql.close();
});
