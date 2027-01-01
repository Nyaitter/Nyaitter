'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const { emptyState } = require('../../utils/postDrafts');

const port = Number(process.env.NYAITTER_TEST_PG_PORT);
const pgliteModule = process.env.NYAITTER_TEST_PGLITE_MODULE;

async function setup(t) {
  const adapter = new PostgresAdapter({});
  const { Client, Pool } = require('pg');
  const root = 'postgres://test@127.0.0.1:' + port + '/';
  const admin = new Client({ connectionString: root + 'postgres' });
  await admin.connect();
  const name = 'post_drafts_' + randomBytes(8).toString('hex');
  await admin.query('CREATE DATABASE ' + name);
  adapter.pool = new Pool({ connectionString: root + name });
  t.after(async () => {
    await adapter.pool.end();
    try { await admin.query('DROP DATABASE ' + name); } finally { await admin.end(); }
  });
  return { adapter, exec: sql => adapter.pool.query(sql) };
}

test('PostgreSQL draft CAS and real attachment lifecycle migration preserve shared references', { skip: !port && !pgliteModule }, async t => {
  let adapter, exec;
  if (port) {
    ({ adapter, exec } = await setup(t));
  } else {
    const { PGlite } = require(pgliteModule);
    const pg = new PGlite();
    adapter = new PostgresAdapter({});
    const connection = { query: (sql, args = []) => pg.query(sql, args), release() {} };
    adapter.pool = { ...connection, connect: async () => connection };
    exec = sql => pg.exec(sql);
    t.after(() => pg.close());
  }
  await exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, icon_data TEXT, header_image TEXT, account_operation TEXT);
    CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id INTEGER, attachments JSONB);
    CREATE TABLE group_dm_messages (sender_id INTEGER, body JSONB);
    CREATE TABLE group_dms (icon_data TEXT);
    CREATE TABLE groups (icon_data TEXT, header_image TEXT);
    CREATE TABLE spaces (icon_data TEXT, header_image TEXT);
    CREATE TABLE hub_emoji_sets (data JSONB);
    CREATE TABLE moderation_reports (target_snapshot JSONB);
    INSERT INTO users (id) VALUES (1), (2), (3);
  `);
  for (const migration of ['105_attachment_lifecycle.sql', '139_post_drafts.sql']) {
    await exec(readFileSync(path.join(__dirname, '../../migrations', migration), 'utf8'));
  }
  const query = (sql, args) => adapter.pool.query(sql, args);
  const createState = (content, file = null) => ({
    ...emptyState(), full: { content, polls: [], files: file ? [{ id: 'f', key: file, name: 'fixture', type: 'text/plain', mask: false }] : [] },
  });
  assert.deepEqual(await adapter.getPostDrafts(1, 2), { revision: 0, state: emptyState() });
  const results = await Promise.all(['a', 'b', 'c'].map(content => adapter.compareAndSetPostDrafts(1, 2, 0, createState(content))));
  assert.equal(results.filter(result => result.applied).length, 1);
  const winner = results.find(result => result.applied);
  assert.equal(results.every(result => result.state.full.content === winner.state.full.content), true);
  assert.deepEqual(await adapter.getPostDrafts(3, 2), { revision: 0, state: emptyState() });

  const key = 'attachments/2/shared.txt';
  const state = createState('reference', key);
  assert.deepEqual(await adapter.compareAndSetPostDrafts(1, 2, 1, state), { applied: true, revision: 2, state });
  assert.equal(await adapter.hasPostDraftAttachmentKeys([key]), true);
  assert.equal((await query('SELECT ny_asset_referenced($1) AS used', [key])).rows[0].used, true);
  await query('INSERT INTO posts VALUES (1, 2, $1::jsonb)', [JSON.stringify([{ key }])]);
  const removePost = `BEGIN; SET LOCAL nyaitter.track_removal = 'on'; DELETE FROM posts WHERE id=1; COMMIT;`;
  await exec(removePost);
  assert.equal((await query("SELECT state FROM attachment_cleanup WHERE fingerprint = sha256(convert_to($1, 'UTF8'))", [key])).rows[0].state, 'pending');
  // The sweep's existing row-locked recheck now sees even a draft-only reference.
  assert.equal((await query('SELECT ny_asset_referenced($1) AS used', [key])).rows[0].used, true);
  await query("UPDATE attachment_cleanup SET state='held',storage_key=NULL WHERE fingerprint = sha256(convert_to($1, 'UTF8'))", [key]);
  assert.deepEqual(await adapter.compareAndSetPostDrafts(1, 2, 2, emptyState()), { applied: true, revision: 3, state: emptyState() });
  assert.equal((await query('SELECT ny_asset_referenced($1) AS used', [key])).rows[0].used, false);
  assert.equal((await query("SELECT state FROM attachment_cleanup WHERE fingerprint = sha256(convert_to($1, 'UTF8'))", [key])).rows[0].state, 'pending');
  await query("UPDATE attachment_cleanup SET state='removed',storage_key=NULL WHERE fingerprint = sha256(convert_to($1, 'UTF8'))", [key]);
  await assert.rejects(adapter.compareAndSetPostDrafts(1, 2, 3, state), { code: '23503' });
  assert.deepEqual(await adapter.getPostDrafts(1, 2), { revision: 3, state: emptyState() });

  const manualKey = 'attachments/2/manual-delete.txt';
  const manualState = createState('manual', manualKey);
  assert.equal((await adapter.compareAndSetPostDrafts(1, 2, 3, manualState)).applied, true);
  assert.equal(await adapter.claimPostDraftAttachmentDeletion([manualKey]), null);
  await assert.rejects(adapter.attachmentCleanup.write(manualKey, async () => assert.fail('used draft file must not be overwritten')), { statusCode: 409 });
  assert.equal((await adapter.compareAndSetPostDrafts(1, 2, 4, emptyState())).applied, true);
  const claim = await adapter.claimPostDraftAttachmentDeletion([manualKey]);
  assert.equal(claim.length, 1);
  await assert.rejects(adapter.compareAndSetPostDrafts(1, 2, 5, manualState), { code: '23503' });
  await assert.rejects(adapter.attachmentCleanup.write(manualKey, async () => assert.fail('deleting file must not be overwritten')), { statusCode: 409 });
  await adapter.finishPostDraftAttachmentDeletion(claim, true);
  await assert.rejects(adapter.compareAndSetPostDrafts(1, 2, 5, manualState), { code: '23503' });
  assert.equal(await adapter.attachmentCleanup.write(manualKey, async () => 'new upload'), 'new upload');
  assert.equal((await adapter.compareAndSetPostDrafts(1, 2, 5, manualState)).applied, true);

  const owned = 'attachments/2/owner-draft.txt';
  assert.equal((await adapter.compareAndSetPostDrafts(1, 2, 6, createState('owned', owned))).applied, true);
  await exec("BEGIN; SET LOCAL nyaitter.track_removal = 'on'; UPDATE users SET account_operation='deleting' WHERE id=2; DELETE FROM users WHERE id=2; COMMIT;");
  assert.deepEqual(await adapter.getPostDrafts(1, 2), { revision: 0, state: emptyState() });
  assert.equal((await query("SELECT state FROM attachment_cleanup WHERE fingerprint = sha256(convert_to($1, 'UTF8'))", [owned])).rows[0].state, 'pending');
});
