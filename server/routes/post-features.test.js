'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { normalizeAlt, validatePostOptions } = require('../utils/postOptions');
const { canViewPost } = require('../utils/postVisibility');
const { authorizeAttachmentAccess } = require('../utils/attachmentAccess');
const config = require('../config');

async function setup(t) {
  const db = new InMemoryAdapter();
  const app = express();
  const jobs = new Map();
  const sessions = new SessionManager({ dbAdapter: db });
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.postActionQueue = {
    enqueue(_type, execute) {
      const id = String(jobs.size + 1);
      const job = Promise.resolve().then(execute);
      job.catch(() => {});
      jobs.set(id, job);
      return id;
    },
  };
  app.use('/posts', require('./posts'));
  app.use('/users', require('./users'));
  app.use('/oembed', require('./oembed'));
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });

  async function user(name) {
    const account = await db.createUser({ name, admin: true });
    return { ...account, token: (await sessions.createSession(account.id, {})).token };
  }
  async function request(path, viewer, body, method = body ? 'POST' : 'GET') {
    return fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(viewer ? { authorization: `Bearer ${viewer.token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body && JSON.stringify(body),
    });
  }
  async function create(viewer, body) {
    const response = await request('/posts', viewer, body);
    assert.equal(response.status, 202, await response.clone().text());
    return jobs.get((await response.json()).action_id);
  }
  return { db, user, request, create };
}

test('公開範囲と代替テキストの入力境界を検証する', () => {
  assert.equal(validatePostOptions({}).visibility, 'public');
  for (const visibility of [null, 'friends', 1, 'PUBLIC']) {
    assert.throws(() => validatePostOptions({ visibility }), { statusCode: 400 });
  }
  assert.throws(() => validatePostOptions({ isArticle: 'true' }), { statusCode: 400 });
  assert.throws(() => validatePostOptions({ isArticle: true, articleTitle: '題'.repeat(201) }), { statusCode: 400 });
  assert.equal(normalizeAlt(undefined), undefined);
  assert.equal(normalizeAlt('<b>山</b>\u0000\u0085写真'), '山  写真');
  assert.equal(normalizeAlt('🐈'.repeat(1000)), '🐈'.repeat(1000));
  assert.throws(() => normalizeAlt('🐈'.repeat(1001)), { statusCode: 400 });
  assert.throws(() => normalizeAlt({ text: '山' }), { statusCode: 400 });
});

test('公開範囲を詳細・一覧・検索・埋め込み・参照に適用し、フォロー解除後も漏らさない', async (t) => {
  const { db, user, request, create } = await setup(t);
  const author = await user('投稿者');
  const follower = await user('フォロワー');
  const mutual = await user('相互');
  const outsider = await user('その他');
  await db.toggleFollow(follower.id, author.id);
  await db.toggleFollow(mutual.id, author.id);
  await db.toggleFollow(author.id, mutual.id);

  const posts = [];
  for (const visibility of ['public', 'followers', 'mutual', 'private']) {
    posts.push(await create(author, { visibility, content: `aquarium ${visibility} #secret${visibility}` }));
  }
  for (const [viewer, expected] of [[null, 1], [outsider, 1], [follower, 2], [mutual, 3], [author, 4]]) {
    for (const [i, post] of posts.entries()) {
      const response = await request(`/posts/${post.id}`, viewer);
      assert.equal(response.status, i < expected ? 200 : 404);
      if (i < expected) assert.equal((await response.json()).post.visibility, post.visibility);
    }
    for (const path of ['/posts?tab=all', '/posts/page?mode=search&q=aquarium&order=latest', `/users/${author.id}/posts`]) {
      const response = await request(path, viewer);
      assert.equal(response.status, 200, path);
      const { posts: listed } = await response.json();
      assert.deepEqual(listed.map(({ id }) => id).sort(), posts.slice(0, expected).map(({ id }) => id).sort(), path);
    }
  }

  const root = posts[1];
  const reply = await create(follower, { content: 'restricted reply', reply_to: root.id });
  const quote = await create(follower, { content: 'restricted quote', repost_to: root.id });
  const repost = await request(`/posts/${root.id}/repost`, mutual, {});
  assert.equal(repost.status, 201, await repost.clone().text());
  const repostId = (await repost.json()).post.id;
  for (const path of [`/posts/${reply.id}`, `/posts/${quote.id}`, `/posts/${repostId}`, `/posts/${root.id}/thread`, `/posts/${root.id}/quotes`, `/oembed?url=https://example.test/posts/${root.id}`]) {
    assert.equal((await request(path, outsider)).status, 404, path);
  }
  for (const relation of [{ reply_to: root.id }, { repost_to: root.id }]) {
    await assert.rejects(create(outsider, { content: 'cannot reference', ...relation }), /Post not found/);
  }
  assert.deepEqual(await db.searchHashtags('secretprivate'), []);
  assert.equal((await request(`/posts/${quote.id}`, follower)).status, 200);
  assert.ok((await (await request('/posts/page?mode=timeline&tab=all', follower)).json()).posts.some(({ id }) => id === root.id));
  await db.toggleFollow(follower.id, author.id);
  assert.equal((await request(`/posts/${quote.id}`, follower)).status, 404);
  assert.ok(!(await (await request('/posts/page?mode=timeline&tab=all', follower)).json()).posts.some(({ id }) => id === root.id));
});

test('記事の上限・一覧プレビュー・詳細全文と添付の代替テキスト編集を往復する', async (t) => {
  const { db, user, request, create } = await setup(t);
  const author = await user('記事の投稿者');
  const outsider = await user('読者');
  const key = `attachments/${author.id}/photo.png`;
  const content = '猫'.repeat(20_000);
  const attachment = { id: 'photo', key, type: 'image' };
  assert.equal((await request('/posts', author, { content: '猫'.repeat(config.limits.postContentLength.max + 1) })).status, 400);
  assert.equal((await request('/posts', author, { isArticle: true, content: content + '猫' })).status, 400);
  assert.equal((await request('/posts', author, { content: '画像', attachments: [{ ...attachment, alt: '猫'.repeat(1001) }] })).status, 400);
  const post = await create(author, {
    content, isArticle: true, articleTitle: '<b>猫</b>', visibility: 'private',
    attachments: [{ ...attachment, alt: '<em>ねこ</em>\u0000写真' }],
  });

  const detail = (await (await request(`/posts/${post.id}`, author)).json()).post;
  assert.equal(detail.content, content);
  assert.equal(detail.articleTitle, '猫');
  assert.equal(detail.attachments[0].alt, 'ねこ 写真');
  const listed = (await (await request(`/users/${author.id}/posts`, author)).json()).posts[0];
  assert.equal(listed.content, '猫'.repeat(300) + '…');
  assert.equal(listed.articlePreview, listed.content);
  assert.equal(listed.view_content, listed.content);
  assert.equal(await canViewPost(db, post, outsider.id), false);
  assert.equal((await authorizeAttachmentAccess(db, key, outsider)).allowed, false);

  const edit = async (attachments) => request(`/posts/${post.id}`, author, {
    content, attachments, wait_for_save: true,
  }, 'PUT');
  for (const [attachments, alt] of [[[{ ...attachment, alt: '新しい説明' }], '新しい説明'], [[attachment], '新しい説明'], [[{ ...attachment, alt: '' }], '']]) {
    const response = await edit(attachments);
    assert.equal(response.status, 200, await response.clone().text());
    const { post: saved } = await response.json();
    assert.equal(saved.attachments[0].alt, alt);
    assert.equal(saved.visibility, 'private');
    assert.equal(saved.articleTitle, '猫');
  }
  const denied = await request(`/posts/${post.id}`, outsider, { content: '変更', attachments: [], wait_for_save: true }, 'PUT');
  assert.equal(denied.status, 404);
  const legacy = await create(author, { content: '従来の投稿', attachments: [attachment] });
  assert.equal(legacy.visibility, 'public');
  assert.equal(Object.hasOwn(legacy.attachments[0], 'alt'), false);
});
