'use strict';

// テスト用の remembered cookie 署名鍵。PostActionProcessor の読み込み前に置く。
process.env.MULTI_ACCOUNT_COOKIE_SECRET = process.env.MULTI_ACCOUNT_COOKIE_SECRET || 'perf96-test-secret';

// 引用・リポストの通知仕様の回帰テスト。
// 仕様: 引用（repost_to + 本文あり）には通知自体が存在しない。
// 純粋なリポスト（repost_to + 本文なし）では、従来どおり元投稿の作者へ
// repost 通知が1件作られる。

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('./auth/SessionManager');
const { processCreatePostAction, processEditPostAction, processDeletePostAction } = require('./PostActionProcessor');

function makeContext(db, userId, cookie = '') {
  return {
    db,
    storage: undefined,
    realtime: undefined,
    autoModerationService: undefined,
    authRequest: { user: { id: userId }, headers: { cookie } },
  };
}

function rememberedCookie(token, userId) {
  const payload = Buffer.from(JSON.stringify([{ token, userId: Number(userId) }]), 'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', process.env.MULTI_ACCOUNT_COOKIE_SECRET)
    .update(payload).digest('base64url');
  return `nyaitter_accounts=${payload}.${signature}`;
}

// 通知は投稿処理の末尾で非同期に発火するため、着弾を待ってから一覧を返す。
async function settleNotifications(db, userId, expectedCount, timeoutMs = 3000) {
  const start = Date.now();
  for (;;) {
    const list = (await db.getNotifications(userId, 50, 0)).filter(n => n.type !== 'badge_earned');
    if (list.length >= expectedCount) return list;
    if (Date.now() - start > timeoutMs) return list;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function setup() {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const actor = await db.createUser({ name: 'actor' });
  const original = await db.createPost({ userId: author.id, content: 'original post' });
  return { db, author, actor, original };
}

test('引用ポストでは元投稿の作者へ通知が作られない', async () => {
  const { db, author, actor, original } = await setup();
  const quote = await processCreatePostAction(makeContext(db, actor.id), {
    content: 'quote comment',
    repostTo: original.id,
  });
  assert.equal(Number(quote.repostTo ?? quote.repost_to), Number(original.id));
  assert.ok(quote.content, '引用ポストの本文が保存されていること');
  await settleNotifications(db, author.id, 1, 500);
  const notifications = (await db.getNotifications(author.id, 50, 0)).filter(n => n.type !== 'badge_earned');
  assert.equal(notifications.length, 0, '引用では通知が作られないこと');
});

test('純粋なリポストでは元投稿の作者へ repost 通知が1件作られる', async () => {
  const { db, author, actor, original } = await setup();
  const repost = await processCreatePostAction(makeContext(db, actor.id), {
    content: '',
    repostTo: original.id,
  });
  assert.equal(Number(repost.repostTo ?? repost.repost_to), Number(original.id));
  const notifications = await settleNotifications(db, author.id, 1);
  assert.equal(notifications.length, 1, 'リポスト通知が1件作られること');
  assert.equal(notifications[0].type, 'repost');
  assert.equal(Number(notifications[0].fromUserId), Number(actor.id));
});

test('旧形式の添付（保存先キーを id として送る）は短い id と key に分け直して投稿できる', async () => {
  const { db, actor } = await setup();
  const key = `attachments/${actor.id}/d570eb45ab937bddc5b11fd51c63cbb8--n-SU1HXzAzNTMucG5n.webp`;
  const post = await processCreatePostAction(makeContext(db, actor.id), {
    content: '画像つき投稿',
    attachments: [{ type: 'image', id: key, name: 'IMG_0353.png' }],
  });
  assert.ok(post.id, '投稿が作られること');
  const stored = await db.getPostById(post.id);
  assert.equal(stored.attachments.length, 1);
  assert.equal(stored.attachments[0].key, key);
  assert.match(stored.attachments[0].id, /^[A-Za-z0-9_-]{1,32}$/);
  assert.notEqual(stored.attachments[0].id, key);
});

test('旧形式の添付を本文に挿入している場合は参照先も新しい id に書き換わる', async () => {
  const { db, actor } = await setup();
  const key = `attachments/${actor.id}/d570eb45ab937bddc5b11fd51c63cbb8--n-SU1HXzAzNTMucG5n.webp`;
  const post = await processCreatePostAction(makeContext(db, actor.id), {
    content: `見て [attach=${key}]`,
    attachments: [{ type: 'image', id: key, name: 'IMG_0353.png' }],
  });
  const stored = await db.getPostById(post.id);
  const newId = stored.attachments[0].id;
  assert.ok(stored.content.includes(`[attach=${newId}]`), '本文の参照が新しい id になっていること');
  assert.ok(!stored.content.includes(key), '本文に古いキーの参照が残っていないこと');
});

test('他人の保存先キーを id として送る投稿は従来どおり拒否される', async () => {
  const { db, author, actor } = await setup();
  const foreignKey = `attachments/${author.id}/d570eb45ab937bddc5b11fd51c63cbb8--n-SU1HXzAzNTMucG5n.webp`;
  await assert.rejects(
    () => processCreatePostAction(makeContext(db, actor.id), {
      content: '他人のキー',
      attachments: [{ type: 'image', id: foreignKey, name: 'x.png' }],
    }),
    /Invalid attachment id/,
  );
});

test('編集で外れた添付は他投稿の参照が無くなったときだけ実体を消す', async () => {
  const { db, actor } = await setup();
  const keyA = `attachments/${actor.id}/d570eb45ab937bddc5b11fd51c63cbb8--n-SU1HXzAzNTMucG5n.webp`;
  const keyB = `attachments/${actor.id}/e670eb45ab937bddc5b11fd51c63cbb8--n-SU1HXzAzNTQucG5n.webp`;
  const deleted = [];
  const ctx = {
    ...makeContext(db, actor.id),
    storage: { deleteMany: async (keys) => { deleted.push(...keys); } },
  };
  const post1 = await processCreatePostAction(ctx, {
    content: 'post1',
    attachments: [
      { type: 'image', id: keyA, name: 'a.png' },
      { type: 'image', id: keyB, name: 'b.png' },
    ],
  });
  const post2 = await processCreatePostAction(ctx, {
    content: 'post2',
    attachments: [{ type: 'image', id: keyB, name: 'b.png' }],
  });
  const stored1 = await db.getPostById(post1.id);
  const attachmentA = stored1.attachments.find((attachment) => attachment.key === keyA);

  // post1 から B を外す。post2 が B を参照しているので実体は消えない。
  await processEditPostAction(ctx, {
    postId: post1.id, userId: actor.id, content: 'post1 edited', attachments: [attachmentA],
  });
  assert.deepEqual(deleted, [], '他投稿が参照するキーは消えない');

  // post2 からも B を外す。参照が無くなるので実体が消える。
  await processEditPostAction(ctx, {
    postId: post2.id, userId: actor.id, content: 'post2 edited', attachments: [],
  });
  assert.deepEqual(deleted, [keyB], '参照が無くなったキーだけ実体が消える');
});

test('ハンドルメンションは重複して書いても宛先ごとに通知1件だけが作られる', async () => {
  const { db, actor } = await setup();
  const targetA = await db.createUser({ name: 'targetA' });
  await db.updateUserProfile(targetA.id, { handle_id: 'target_a' });
  const targetB = await db.createUser({ name: 'targetB' });
  await db.updateUserProfile(targetB.id, { handle_id: 'target_b' });

  const post = await processCreatePostAction(makeContext(db, actor.id), {
    content: '@target_a @target_a @target_b @target_a',
  });
  assert.ok(post.id, '投稿が作られること');

  const notificationsA = await settleNotifications(db, targetA.id, 1);
  const mentionsA = notificationsA.filter((n) => n.type === 'mention');
  assert.equal(mentionsA.length, 1, '同じハンドルを繰り返しても通知は1件だけ');
  assert.equal(Number(mentionsA[0].fromUserId), Number(actor.id));

  const notificationsB = await settleNotifications(db, targetB.id, 1);
  const mentionsB = notificationsB.filter((n) => n.type === 'mention');
  assert.equal(mentionsB.length, 1);
  assert.equal(Number(mentionsB[0].fromUserId), Number(actor.id));
});

test('他アカウントのセッションで作る予約投稿には委譲元が保存される', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author-delegate' });
  const delegator = await db.createUser({ name: 'delegator-create' });
  const sessions = new SessionManager({ dbAdapter: db });
  const session = await sessions.createSession(author.id, {});
  const cookie = rememberedCookie(session.token, author.id);
  const scheduledAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

  const scheduled = await processCreatePostAction(makeContext(db, delegator.id, cookie), {
    content: 'delegated scheduled', postAsUserId: author.id, scheduledAt,
  });
  const stored = await db.getPostById(scheduled.id);
  assert.deepEqual(stored.scheduledOrigin, {
    byUserId: Number(delegator.id),
    kind: 'remembered',
    sessionHash: SessionManager.hashToken(session.token),
  });

  const immediate = await processCreatePostAction(makeContext(db, delegator.id, cookie), {
    content: 'delegated immediate', postAsUserId: author.id,
  });
  const immediateStored = await db.getPostById(immediate.id);
  assert.equal(immediateStored.scheduledOrigin ?? null, null);
});

test('連携アプリ経由で他アカウントとして作る予約投稿は両方の委譲元が保存される', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author-app-delegate' });
  const delegator = await db.createUser({ name: 'delegator-app' });
  const sessions = new SessionManager({ dbAdapter: db });
  const session = await sessions.createSession(author.id, {});
  const cookie = rememberedCookie(session.token, author.id);
  const scheduledAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

  const context = makeContext(db, delegator.id, cookie);
  context.authRequest.user = {
    ...context.authRequest.user,
    tokenType: 'app',
    appId: 'app-96',
    appTokenHash: 'hash-96',
  };
  const scheduled = await processCreatePostAction(context, {
    content: 'app delegated scheduled', postAsUserId: author.id, scheduledAt,
  });
  const stored = await db.getPostById(scheduled.id);
  assert.deepEqual(stored.scheduledOrigin, {
    kind: 'app',
    appId: 'app-96',
    appTokenHash: 'hash-96',
    postAsUser: {
      byUserId: Number(delegator.id),
      kind: 'remembered',
      sessionHash: SessionManager.hashToken(session.token),
    },
  });
});

test('委譲者はまだ公開されていない予約投稿を取り消せる', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author-cancel' });
  const delegator = await db.createUser({ name: 'delegator-cancel' });
  const stranger = await db.createUser({ name: 'stranger-cancel' });
  const sessions = new SessionManager({ dbAdapter: db });
  const session = await sessions.createSession(author.id, {});
  const cookie = rememberedCookie(session.token, author.id);
  const scheduledAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

  const scheduled = await processCreatePostAction(makeContext(db, delegator.id, cookie), {
    content: 'to cancel', postAsUserId: author.id, scheduledAt,
  });
  await assert.rejects(
    () => processDeletePostAction(makeContext(db, stranger.id), { postId: scheduled.id, userId: stranger.id }),
    /権限|削除/,
  );
  await processDeletePostAction(makeContext(db, delegator.id, cookie), {
    postId: scheduled.id, userId: delegator.id,
  });
  assert.equal(await db.getPostById(scheduled.id), null);

  const published = await processCreatePostAction(makeContext(db, delegator.id, cookie), {
    content: 'published one', postAsUserId: author.id,
  });
  await assert.rejects(
    () => processDeletePostAction(makeContext(db, delegator.id, cookie), { postId: published.id, userId: delegator.id }),
    /権限|削除/,
  );
  assert.ok(await db.getPostById(published.id));
});

test('数値メンションの一括取得が失敗しても、単件確認できた宛先へは通知する', async () => {
  const { db, author, actor } = await setup();
  const unknownId = 30000;
  const getBatch = db.getUsersByIds.bind(db);
  const getOne = db.getUserById.bind(db);
  const checked = new Set();
  db.getUsersByIds = async (ids) => {
    if (ids.includes(unknownId)) throw new Error('unavailable');
    return getBatch(ids);
  };
  db.getUserById = async (id, options) => {
    checked.add(Number(id));
    if (Number(id) === unknownId) throw new Error('unavailable');
    return getOne(id, options);
  };

  await processCreatePostAction(makeContext(db, actor.id), {
    content: `@${author.id} @${unknownId}`,
  });
  assert.ok(checked.has(author.id));
  assert.ok(checked.has(unknownId));
  const notifications = await settleNotifications(db, author.id, 1);
  assert.equal(notifications.filter(({ type }) => type === 'mention').length, 1);
});

test('数値メンションとタグの宛先は一括確認し、添付なしでは所有者一覧を取り直さない', async (t) => {
  const { db, author, actor } = await setup();
  const tagged = await db.createUser({ name: 'tagged' });
  const reads = t.mock.method(db, 'getUsersByIds');
  const poolReads = t.mock.method(db, 'getImpostersByParentId');
  const context = makeContext(db, actor.id);
  const post = await processCreatePostAction(context, {
    content: `@${author.id} #${author.id} #${tagged.id}`,
  });
  assert.deepEqual(reads.mock.calls.map(({ arguments: [ids] }) => ids), [[author.id, tagged.id]]);
  assert.equal(poolReads.mock.callCount(), 1);
  for (const user of [author, tagged]) {
    const notifications = await settleNotifications(db, user.id, 1);
    assert.equal(notifications.filter(({ type }) => type === 'mention').length, 1);
  }
  await processEditPostAction(context, { postId: post.id, userId: actor.id, content: 'edited', attachments: [] });
  assert.equal(poolReads.mock.callCount(), 1);
});
