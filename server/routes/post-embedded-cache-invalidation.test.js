'use strict';

// ポストに埋め込まれる投票集計・コミュニティノートの変更で、タイムライン
// キャッシュに残った古い表示が返り続けないことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const timelineCacheManager = require('../utils/TimelineCacheManager');
const postsRouter = require('./posts');
const pollsRouter = require('./polls');
const notesRouter = require('./notes');

async function startApp(db) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/posts', postsRouter);
  app.use('/polls', pollsRouter);
  app.use(notesRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

function headersFor(session) {
  return { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
}

async function fetchTimelinePost(base, headers, postId) {
  const res = await fetch(`${base}/posts/page?mode=timeline&tab=following`, { headers });
  const body = await res.json();
  return (body.posts || []).find((post) => Number(post.id) === Number(postId)) || null;
}

test('投票後にタイムラインキャッシュの投票集計が更新される', async (t) => {
  const db = new InMemoryAdapter();
  // InMemory の getPostById は数値IDのみ受けるため、本番と同じく数値へ寄せる。
  const origGetPostById = db.getPostById.bind(db);
  db.getPostById = (id) => origGetPostById(Number(id));
  const author = await db.createUser({ name: 'author' });
  const voter = await db.createUser({ name: 'voter' });
  await db.toggleFollow(voter.id, author.id);
  const session = await new SessionManager({ dbAdapter: db }).createSession(voter.id, {});
  const post = await db.createPost({ userId: author.id, content: 'poll post' });
  const poll = await db.createPoll({ postId: post.id, userId: author.id, title: 'Q', options: ['A', 'B'] });
  await db.updatePost(post.id, { attachments: [{ id: 'att1', type: 'poll', poll_id: poll.id }] });

  const { server, base } = await startApp(db);
  t.after(() => server.close());
  const headers = headersFor(session);

  timelineCacheManager.clear();
  const before = await fetchTimelinePost(base, headers, post.id);
  assert.equal(before.attachments[0].poll.total_votes, 0);

  const voteRes = await fetch(`${base}/polls/${poll.id}/vote`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ option_ids: [1] }),
  });
  assert.equal(voteRes.status, 200);

  const after = await fetchTimelinePost(base, headers, post.id);
  assert.equal(after.attachments[0].poll.total_votes, 1);
  assert.equal(after.attachments[0].poll.has_voted, true);
});

test('ノート作成後にタイムラインキャッシュへノートが反映される', async (t) => {
  const db = new InMemoryAdapter();
  const origGetPostById = db.getPostById.bind(db);
  db.getPostById = (id) => origGetPostById(Number(id));
  const author = await db.createUser({ name: 'author' });
  const writer = await db.createUser({ name: 'writer' });
  await db.toggleFollow(writer.id, author.id);
  const session = await new SessionManager({ dbAdapter: db }).createSession(writer.id, {});
  const post = await db.createPost({ userId: author.id, content: 'target post' });

  const { server, base } = await startApp(db);
  t.after(() => server.close());
  const headers = headersFor(session);

  timelineCacheManager.clear();
  const before = await fetchTimelinePost(base, headers, post.id);
  assert.deepEqual(before.community_notes, []);

  const createRes = await fetch(`${base}/posts/${post.id}/notes`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ content: 'note text', sources: [] }),
  });
  assert.equal(createRes.status, 201);

  const after = await fetchTimelinePost(base, headers, post.id);
  assert.equal(after.community_notes.length, 1);
  assert.equal(after.community_notes[0].content, 'note text');
});
