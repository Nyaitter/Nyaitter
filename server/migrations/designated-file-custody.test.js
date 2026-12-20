'use strict';

const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const { authorizeAttachmentAccess } = require('../utils/attachmentAccess');
const config = require('../config');

// Optional isolated Postgres engine (PGlite); never reads a deployment URL.
const engine = process.env.NYAITTER_TEST_PGLITE_MODULE;
test('future group/DM image custody is atomic, survives succession, and ends on replacement', { skip: !engine }, async (t) => {
  const { PGlite } = require(engine);
  const pool = new PGlite();
  await pool.waitReady;
  t.after(() => pool.close());
  const sql = name => readFile(path.join(__dirname, name), 'utf8');
  const previousCleanup = await sql('105_attachment_lifecycle.sql');
  const assetFunction = previousCleanup.slice(previousCleanup.indexOf('CREATE OR REPLACE FUNCTION ny_asset_key'), previousCleanup.indexOf('CREATE OR REPLACE FUNCTION ny_attachment_keys'));
  await pool.exec(`
    CREATE TABLE groups (id uuid PRIMARY KEY, owner_id int NOT NULL, visibility text NOT NULL,
      icon_data text, header_image text, deleted_at timestamptz);
    CREATE TABLE group_dms (id text PRIMARY KEY, host_id int NOT NULL, member int[] NOT NULL,
      unread jsonb NOT NULL, icon_data text);
    INSERT INTO groups VALUES ('00000000-0000-0000-0000-000000000001', 1, 'private',
      'attachments/1/group.png', 'attachments/9/not-owned.png', NULL);
    INSERT INTO group_dms VALUES ('dm', 1, ARRAY[1,2,3], '{"_accepted":[1,2]}', 'attachments/1/dm.png');
  `);
  await pool.exec(assetFunction);
  await pool.exec(await sql('114_designated_file_custody.sql'));

  const group = 'attachments/1/group.png';
  const dm = 'attachments/1/dm.png';
  const adapter = Object.create(PostgresAdapter.prototype);
  adapter.pool = pool;
  adapter.findAttachmentReferences = async () => ({ posts: [], groups: [], groupDms: [] });
  adapter.getUserById = async () => null;
  adapter.getGroupMembership = async () => null;
  adapter.getGroupInvites = async () => [];
  adapter.findBlockedTargetIds = async () => [];
  adapter.findMutedTargetIds = async () => [];
  adapter.getDmKeyProofState = async () => ({ configured: true, version: 1, proved_version: 1 });
  const viewer = id => ({ id, tokenType: 'session', sessionTokenHash: 'synthetic' });
  const previous = config.dm.e2eEnabled;
  config.dm.e2eEnabled = true;
  t.after(() => { config.dm.e2eEnabled = previous; });

  assert.equal(await adapter.hasDesignatedImageCustody([group, dm]), false);
  await pool.exec("BEGIN; UPDATE groups SET owner_id = 2; UPDATE group_dms SET host_id = 2; ROLLBACK;");
  assert.equal(await adapter.hasDesignatedImageCustody([group, dm]), false);

  await pool.exec(`UPDATE groups SET owner_id = 2;
    UPDATE group_dms SET host_id = 2, member = ARRAY[2,3], unread = '{"_accepted":[2]}';`);
  assert.equal(await adapter.hasDesignatedImageCustody([group, dm]), true);
  assert.equal(await adapter.hasDesignatedImageCustody(['attachments/9/not-owned.png']), false);
  assert.deepEqual((await adapter.findDesignatedImageCustody(group)).groups.map(g => g.ownerId), [2]);
  assert.deepEqual((await adapter.findDesignatedImageCustody(dm)).groupDms[0].accepted, [2]);
  for (const key of [group, dm]) {
    assert.equal((await authorizeAttachmentAccess(adapter, key, viewer(2))).allowed, true);
    assert.equal((await authorizeAttachmentAccess(adapter, key, viewer(1))).allowed, false);
    assert.equal((await authorizeAttachmentAccess(adapter, key, viewer(3))).allowed, false);
    assert.equal((await authorizeAttachmentAccess(adapter, key, null)).allowed, false);
  }
  await pool.exec(`UPDATE groups SET owner_id = 3;
    UPDATE group_dms SET host_id = 3, member = ARRAY[3], unread = '{"_accepted":[3]}';`);
  assert.deepEqual((await adapter.findDesignatedImageCustody(group)).groups.map(g => g.ownerId), [3]);
  assert.deepEqual((await adapter.findDesignatedImageCustody(dm)).groupDms[0].authorIds, [3]);
  await pool.exec("UPDATE groups SET icon_data = 'attachments/3/next.png'; UPDATE group_dms SET icon_data = NULL;");
  assert.equal(await adapter.hasDesignatedImageCustody([group, dm]), false);
});
