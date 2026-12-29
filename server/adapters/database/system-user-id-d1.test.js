'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const D1Adapter = require('./d1/D1Adapter');

test('D1 system account migration, attribution and ordinary account separation', async t => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const dir = path.resolve(__dirname,'../../../workers/d1-proxy/migrations');
  for (const file of fs.readdirSync(dir).filter(file => /^\d+.*\.sql$/.test(file)).sort()) sqlite.exec(fs.readFileSync(path.join(dir,file),'utf8'));
  const DB = {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async run() {
          const info = sqlite.prepare(sql).run(...args);
          return { meta:{changes:info.changes,last_row_id:Number(info.lastInsertRowid)} };
        },
        async all() { return {results:sqlite.prepare(sql).all(...args)}; },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
      };
    },
    async batch(statements) { const results=[]; for(const s of statements)results.push(await s.run());return results; },
  };
  const worker = (await import(pathToFileURL(path.resolve(dir,'../src/index.js')).href)).default;
  const env = { DB, AUTH_TOKEN:'test-token' };
  const adapter = new D1Adapter({workerUrl:'https://d1-proxy.test',authToken:'test-token'});
  adapter.fetchImpl = (url,init) => worker.fetch(new Request(url,init),env);
  for(const query of ["DELETE FROM users WHERE id=-1","UPDATE users SET id=2 WHERE id=-1","UPDATE users SET auth_provider=NULL WHERE id=-1","INSERT INTO users(id,name,handle) VALUES(-2,'bad','#-2')"]) assert.throws(()=>sqlite.exec(query));
  const user = await adapter.getUserById(-1);
  assert.equal(user.name,'Unknown_User');
  assert.equal(await adapter.getUserById(-2),null);
  assert.deepEqual((await adapter.getUsersByIds([-1,-2])).map(u=>u.id),[-1]);
  assert.deepEqual((await adapter.getPostAuthorsByIds([-1])).map(u=>u.id),[-1]);
  sqlite.exec("INSERT INTO posts(user_id,content) VALUES(-1,'History')");
  assert.deepEqual(JSON.parse(sqlite.prepare('SELECT reward_badges FROM users WHERE id=-1').get().reward_badges),[]);
  const result=await adapter.getProfilePostIds({userId:-1});
  assert.equal(result.ids.length,1);
  assert.equal((await adapter.getPublicProfileStats(-1)).postCount,1);
  await assert.rejects(adapter.createSession(-1));
  await assert.rejects(adapter.deleteAccount(-1));
});
