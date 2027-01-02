'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const { normalizeDmReaction } = require('../../utils/dmReactions');

// Follow the existing isolated PG fixture convention; never touch a production DB.
const port = Number(process.env.NYAITTER_TEST_PG_PORT);
const pgliteModule = process.env.NYAITTER_TEST_PGLITE_MODULE;
async function setup(t) {
  const adapter = new PostgresAdapter({});
  if (port) {
    const { Client, Pool } = require('pg');
    const root = 'postgres://test@127.0.0.1:' + port + '/';
    const admin = new Client({ connectionString: root + 'postgres' });
    await admin.connect();
    const name = 'dm_reactions_' + randomBytes(8).toString('hex');
    await admin.query('CREATE DATABASE ' + name);
    adapter.pool = new Pool({ connectionString: root + name });
    t.after(async () => {
      await adapter.pool.end();
      try { await admin.query('DROP DATABASE ' + name); } finally { await admin.end(); }
    });
    return { adapter, exec: sql => adapter.pool.query(sql) };
  }
  const { PGlite } = require(pgliteModule);
  const pg = new PGlite();
  const connection = { query: (sql, args = []) => pg.query(sql, args), release() {} };
  adapter.pool = { ...connection, connect: async () => connection };
  t.after(() => pg.close());
  return { adapter, exec: sql => pg.exec(sql) };
}

for (const useTable of [true, false]) {
  test('PostgreSQL '+(useTable?'group_dm_messages':'legacy JSONB')+' persists custom emoji without touching content or audience', { skip: !port && !pgliteModule }, async t=>{
    const { adapter, exec } = await setup(t);
    await exec(`CREATE TABLE group_dms (
      id TEXT PRIMARY KEY, member INTEGER[], unread JSONB, post JSONB, latest_message JSONB, state_version BIGINT DEFAULT 0
    )`);
    if (useTable) await exec(`CREATE TABLE group_dm_messages (
      dm_id TEXT NOT NULL, seq INTEGER NOT NULL, message_id TEXT NOT NULL, body JSONB NOT NULL, PRIMARY KEY(dm_id,seq)
    )`);
    const query = (sql,args) => adapter.pool.query(sql,args);
    const original = {id:'m',type:'user',userid:1,content:'',e2e:{v:2,kv:1,iv:'x',data:'y'}};
    const other = {id:'other',type:'user',userid:2,content:'untouched'};
    await query('INSERT INTO group_dms (id,member,unread,post,latest_message) VALUES ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb)',
      ['d',[1,2,3],JSON.stringify({_accepted:[1,2]}),JSON.stringify([other,original]),JSON.stringify(original)]);
    if (useTable) await query('INSERT INTO group_dm_messages VALUES ($1,0,$2,$3::jsonb),($1,1,$4,$5::jsonb)',
      ['d','other',JSON.stringify(other),'m',JSON.stringify(original)]);
    const target = await adapter.getGroupDmReactionTarget('d','m',2);
    assert.deepEqual(target.message,original);
    assert.deepEqual(target.audience,[1,2]);
    assert.equal(await adapter.getGroupDmReactionTarget('d','m',3),null);
    const expected={senderId:1,member:target.member,audience:target.audience};
    const values=[`_${'s'.repeat(40)}:${'e'.repeat(40)}_`,'_veryx2-long-cat_','🫠','👩🏽‍💻','🇯🇵'];
    let revision=0;
    for (const value of values) {
      assert.equal(normalizeDmReaction(value),value);
      const result=await adapter.setGroupDmReaction('d','m',2,value,true,expected);
      assert.equal(result.changed,true);
      assert.equal(result.message.reaction_version,++revision);
      assert.deepEqual(result.message.e2e,original.e2e);
      assert.equal(result.message.content,original.content);
      assert.deepEqual(result.audience,[1,2]);
      const stored=useTable
        ? (await query('SELECT body FROM group_dm_messages WHERE dm_id=$1 AND message_id=$2',['d','m'])).rows[0].body
        : (await query('SELECT post -> 1 AS body FROM group_dms WHERE id=$1',['d'])).rows[0].body;
      assert.deepEqual(stored,result.message);
      assert.deepEqual((await query('SELECT latest_message FROM group_dms WHERE id=$1',['d'])).rows[0].latest_message,result.message);
    }
    assert.deepEqual((await adapter.getGroupDmReactionTarget('d','m',2)).message.reactions,
      values.map(emoji=>({emoji,users:[2]})));
    assert.equal((await adapter.setGroupDmReaction('d','m',3,'_good_',true,expected)).error,'not_found');
    assert.equal((await adapter.setGroupDmReaction('d','m',2,'_good_',true,{...expected,audience:[1,2,3]})).error,'conflict');
    assert.equal((await adapter.setGroupDmReaction('d','m',2,values[0],true,expected)).changed,false);
    const removed=await adapter.setGroupDmReaction('d','m',2,values[0],false,expected);
    assert.equal(removed.message.reaction_version,++revision);
    assert.deepEqual(removed.message.reactions,values.slice(1).map(emoji=>({emoji,users:[2]})));
    const unchanged=useTable
      ? (await query('SELECT body FROM group_dm_messages WHERE dm_id=$1 AND message_id=$2',['d','other'])).rows[0].body
      : (await query('SELECT post -> 0 AS body FROM group_dms WHERE id=$1',['d'])).rows[0].body;
    assert.deepEqual(unchanged,other);
    assert.deepEqual((await adapter.getGroupDmReactionTarget('d','m',2)).message,removed.message);
  });
}
