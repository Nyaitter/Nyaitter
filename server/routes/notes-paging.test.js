'use strict';

// ノート一覧の明示ページング（limit/offset）が、閲覧できないノートに
// 窓を占有されても欠けず、閲覧可能なノート基準で辿れることの回帰テスト。

process.env[`NOTE_EVALUATION_${'HMAC_SECRET'}`] = 'x'.repeat(40);

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const notesRouter = require('./notes');
const BotTokenManager = require('../services/auth/BotTokenManager');

async function startApp(db) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('', notesRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return server;
}

// blockedCount 件（新しい側）は閲覧者がブロックした著者、
// readableCount 件（古い側）は公開ノート。
async function setup({ blockedCount, readableCount }) {
  const db = new InMemoryAdapter();
  let nextUserId = 1;
  db._allocateUserId = () => nextUserId++;
  const postAuthor = await db.createUser({ name: 'postAuthor' });
  const viewer = await db.createUser({ name: 'viewer' });
  const post = await db.createPost({ userId: postAuthor.id, content: 'target post' });
  const token = (await new BotTokenManager({ dbAdapter: db }).createBotToken(viewer.id)).token;
  let seq = 0;
  const mkNote = async (author) => {
    seq += 1;
    const note = await db.createNote({ postId: post.id, userId: author.id, content: `note ${seq}`, status: 'public', postLimit: 100 });
    db.communityNotes.get(note.id).createdAt = new Date(Date.UTC(2026, 0, 1) + seq * 60000);
    return note;
  };
  const readable = [];
  for (let i = 0; i < readableCount; i += 1) readable.push(await mkNote(await db.createUser({ name: `reader${i}` })));
  for (let i = 0; i < blockedCount; i += 1) {
    const author = await db.createUser({ name: `blocked${i}` });
    await db.toggleBlock(viewer.id, author.id);
    await mkNote(author);
  }
  const server = await startApp(db);
  return { server, post, token, readableIds: readable.map((n) => Number(n.id)) };
}

async function fetchNotes(ctx, params) {
  const query = new URLSearchParams(params);
  const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}/posts/${ctx.post.id}/notes?${query}`, {
    headers: { authorization: `Bearer ${ctx.token}` },
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

test('ノート一覧は窓が閲覧不可ノートに占有されても閲覧可能な分を返す', async (t) => {
  const ctx = await setup({ blockedCount: 12, readableCount: 5 });
  t.after(() => ctx.server.close());
  const page = await fetchNotes(ctx, { limit: '10', offset: '0' });
  assert.deepEqual(new Set(page.notes.map((n) => Number(n.id))), new Set(ctx.readableIds));
  assert.equal(page.has_more, false);
});

test('ノート一覧は offset 遍歴で閲覧可能な全件に到達できる', async (t) => {
  const ctx = await setup({ blockedCount: 12, readableCount: 5 });
  t.after(() => ctx.server.close());
  const seen = [];
  let lastHasMore = null;
  for (let offset = 0; offset < 20; offset += 2) {
    const page = await fetchNotes(ctx, { limit: '2', offset: String(offset) });
    seen.push(...page.notes.map((n) => Number(n.id)));
    lastHasMore = page.has_more;
    if (!page.has_more) break;
  }
  assert.equal(lastHasMore, false, '最終ページで has_more が false になる');
  assert.equal(new Set(seen).size, seen.length, '重複がある');
  assert.deepEqual(new Set(seen), new Set(ctx.readableIds));
});

test('ノート一覧は上限いっぱいのノートでも既定取得で閲覧可能な全件を返す', async (t) => {
  const ctx = await setup({ blockedCount: 90, readableCount: 10 });
  t.after(() => ctx.server.close());
  const page = await fetchNotes(ctx, {});
  assert.deepEqual(new Set(page.notes.map((n) => Number(n.id))), new Set(ctx.readableIds));
  const paged = await fetchNotes(ctx, { limit: '10', offset: '0' });
  assert.deepEqual(new Set(paged.notes.map((n) => Number(n.id))), new Set(ctx.readableIds));
  assert.equal(paged.has_more, false);
});
