'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { startScheduledPostPublisher } = require('./ScheduledPostPublisher');

test('予約投稿を公開すると作成日時は予約日時になる', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'scheduler' });
  const scheduledAt = '2030-05-01T12:00:00.000Z';
  const post = await db.createPost({ userId: author.id, content: 'scheduled body', scheduledAt });
  assert.equal(post.scheduledAt, scheduledAt);
  assert.notEqual(post.createdAt, scheduledAt);

  const published = await db.publishScheduledPost(post.id, '2030-05-01T12:05:00.000Z');
  assert.ok(published);
  assert.equal(published.scheduledAt, null);
  assert.equal(published.createdAt, scheduledAt);
});

test('公開された予約投稿はタイムラインで作成日時の位置に入る', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'scheduler4' });
  const first = await db.createPost({ userId: author.id, content: 'first body' });
  const scheduled = await db.createPost({
    userId: author.id,
    content: 'scheduled body',
    scheduledAt: '2020-01-01T00:00:00.000Z',
  });
  const latest = await db.createPost({ userId: author.id, content: 'latest body' });

  const published = await db.publishScheduledPost(scheduled.id, '2020-01-02T00:00:00.000Z');
  assert.ok(published);
  assert.deepEqual(db.postIdsNewest.map(Number), [Number(latest.id), Number(first.id), Number(scheduled.id)]);

  const page1 = await db.getTimelinePostIds({ tab: 'all', limit: 1 });
  assert.deepEqual(page1.ids.map(Number), [Number(latest.id)]);
  const page2 = await db.getTimelinePostIds({ tab: 'all', limit: 2, cursor: page1.next_cursor });
  assert.deepEqual(page2.ids.map(Number), [Number(first.id), Number(scheduled.id)]);
});

test('予約時刻が来ていない投稿は公開されない', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'scheduler2' });
  const post = await db.createPost({
    userId: author.id,
    content: 'future body',
    scheduledAt: '2030-05-01T12:00:00.000Z',
  });
  const published = await db.publishScheduledPost(post.id, '2030-05-01T11:00:00.000Z');
  assert.equal(published, null);
});

test('発行スイープで公開された投稿も作成日時が予約日時になる', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'scheduler3' });
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({ userId: author.id, content: 'due body', scheduledAt });
  const publisher = startScheduledPostPublisher(db, undefined, { autoStart: false, logger: { warn() {}, error() {} } });
  await publisher.run();
  publisher.stop();
  const stored = db.posts.get(Number(post.id));
  assert.equal(stored.scheduledAt, null);
  assert.equal(stored.createdAt, scheduledAt);
});
