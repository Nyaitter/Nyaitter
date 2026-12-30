'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

function d1Binding(sqlite) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async run() {
          const info = sqlite.prepare(sql).run(...args);
          return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
        },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
      };
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
}

test('D1: published reply counters through scheduled cancellation, publication and cascading account deletion', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const migrations = path.join(__dirname, '../../../workers/d1-proxy/migrations');
  const files = fs.readdirSync(migrations).filter(f => f.endsWith('.sql')).sort();
  for (const file of files.filter(f => !f.startsWith('0082_'))) {
    db.exec(fs.readFileSync(path.join(migrations, file), 'utf8'));
  }
  db.exec('PRAGMA foreign_keys=ON;');
  db.exec("INSERT INTO users(id,name,handle,auth_provider) VALUES(1,'parent','0001','local'),(2,'actor','0002','local'),(3,'other','0003','local'),(4,'delete','0004','local')");
  db.exec("INSERT INTO posts(id,user_id,content,reply_count) VALUES(1,1,'historical count',9)");
  for (const file of files.filter(f => f.startsWith('0082_'))) {
    db.exec(fs.readFileSync(path.join(migrations, file), 'utf8'));
  }
  assert.equal(db.prepare('SELECT reply_count AS n FROM posts WHERE id=1').get().n, 9, 'migration only changes future operations');
  const worker = (await import(pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href)).default;
  const env = { DB: d1Binding(db), AUTH_TOKEN: 'test-token' };
  async function call(method, requestPath, body) {
    const response = await worker.fetch(new Request(`https://d1-proxy.test${requestPath}`, {
      method,
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }), env, {});
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify({requestPath, result}));
    return result;
  }
  async function create(body) { return (await call('POST', '/posts', body)).id; }
  const parent = await create({userId:1, content:'root'});
  async function check(expected) {
    const row = db.prepare('SELECT reply_count AS n FROM posts WHERE id=?').get(parent);
    assert.equal(row.n, expected, 'stored counter');
    assert.equal((await call('GET',`/posts/${parent}/replies/count`)).count, expected);
    const metrics = await call('POST','/posts/metrics/batch',{ids:[parent],currentUserId:2});
    assert.equal(metrics[0].reply_count,expected);
    const detail = await call('GET',`/posts/${parent}`);
    assert.equal(detail.replyCount ?? detail.reply_count,expected);
  }
  const live = await create({userId:2, replyTo:parent, content:'live'});
  const other = await create({userId:3, replyTo:parent, content:'another'});
  const scheduledAt = '2099-01-01T00:00:00.000Z';
  const future = await create({userId:2, replyTo:parent, content:'future', scheduledAt});
  const cancelled = await create({userId:2, replyTo:parent, content:'cancel', scheduledAt});
  const adminCancelled = await create({userId:3, replyTo:parent, content:'admin', scheduledAt});
  await check(2);
  await call('POST', `/posts/${parent}/audit-counters`, {});
  await check(2);
  assert.equal((await call('POST',`/posts/${other}/delete`,{userId:2})).success,false);
  await check(2);
  assert.equal((await call('POST',`/posts/${cancelled}/delete`,{userId:2})).success,true);
  assert.equal((await call('POST',`/posts/${cancelled}/delete`,{userId:2})).success,false);
  await check(2);
  await call('POST',`/posts/${adminCancelled}/admin-delete`,{});
  await call('POST',`/posts/${adminCancelled}/admin-delete`,{});
  await check(2);
  assert.equal(await call('POST',`/posts/${future}/publish-scheduled`,{now:'2000-01-01T00:00:00.000Z'}),null);
  await check(2);
  assert.ok(await call('POST',`/posts/${future}/publish-scheduled`,{now:scheduledAt}));
  assert.equal(await call('POST',`/posts/${future}/publish-scheduled`,{now:scheduledAt}),null);
  await check(3);
  await call('POST',`/posts/${future}/admin-delete`,{});
  await check(2);
  for (let i=0;i<3;i++) {
    const race = await create({userId:2, replyTo:parent, content:'race', scheduledAt});
    const operations = [()=>call('POST',`/posts/${race}/publish-scheduled`,{now:scheduledAt}),
      ()=>call('POST',`/posts/${race}/delete`,{userId:2})];
    if (i%2) operations.reverse();
    await Promise.all(operations.map(op=>op()));
    await check(2);
  }
  await create({userId:4, replyTo:parent, content:'account live'});
  await create({userId:4, replyTo:parent, content:'account future',scheduledAt});
  await check(3);
  assert.equal((await call('POST','/users/4/account/delete',{})).success,false);
  assert.ok(await call('POST','/users/4/account-operation/begin',{operation:'deleting'}));
  assert.equal((await call('POST','/users/4/account/delete',{})).success,true);
  await check(2);
  await call('POST',`/posts/${live}/delete`,{userId:2});
  await check(1);
  await call('POST',`/posts/${other}/admin-delete`,{});
  await check(0);
});
