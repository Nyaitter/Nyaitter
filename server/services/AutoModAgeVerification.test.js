'use strict';

// AutoMod 年齢確認システム（AUTOMOD_MODE v2）の検証。
// (a) off で評価が走らない (b) legacy で年齢系が不変 (c) v2 の年齢ラベル処理
// (d) 投稿者年齢の集約（最小サンプル・非対称） (e) serialize の閲覧者差。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { AutoModerationService, parseClassification } = require('./AutoModerationService');
const { aggregateAuthorAge, nextAgeEstimate } = require('./AgeEstimateService');
const { serializePostsBatch, serializePost, serializeReply } = require('../utils/serialize');

function makeService(db, { mode = 'v2', respond = '<safe>', authorAge = true, toolCall = false, actions, ageRatingActions } = {}) {
  const calls = { count: 0 };
  const aiService = {
    generate: async () => {
      calls.count += 1;
      return typeof respond === 'function' ? respond() : respond;
    },
  };
  const service = new AutoModerationService({
    dbAdapter: db,
    storageAdapter: undefined,
    moderationConfig: {
      enabled: true, prompt: '基準', provider: 'mock', model: 'mock', mode, authorAge, toolCall,
      ...(actions !== undefined ? { actions } : {}),
      ...(ageRatingActions !== undefined ? { ageRatingActions } : {}),
    },
    ageVerifyConfig: { margin: 5, unknown: 'warn', postMinSamples: 5 },
    aiService,
  });
  return { service, calls };
}

async function moderate(service, db, postId) {
  const post = await db.getPostById(postId);
  service.enqueue(post);
  const start = Date.now();
  while (Date.now() - start < 5000) {
    if (!service.processing && service.queue.length <= service.queueHead) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('moderation did not settle');
}

async function setup() {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  return { db, author };
}

test('(c) parseClassification は3出力を取り、欠落ラベルは null', () => {
  assert.deepEqual(parseClassification('<safe> <age:18> <author:13-15>'), { level: 1, ageRating: 18, authorAgeBand: '13-15', reason: null, report: false });
  assert.deepEqual(parseClassification('<low>'), { level: 2, ageRating: null, authorAgeBand: null, reason: null, report: false });
  assert.deepEqual(parseClassification('<middle> <age:all> <author:unknown>'), { level: 3, ageRating: 0, authorAgeBand: null, reason: null, report: false });
  // 違反ラベル欠落時は従来どおり safe 扱い。年齢系だけが null（＝変更なし）になる。
  assert.deepEqual(parseClassification('ラベルなし'), { level: 1, ageRating: null, authorAgeBand: null, reason: null, report: false });
  assert.deepEqual(parseClassification('<low> <reason>Graphic violence: Shows a bleeding injury in detail</reason>'), { level: 2, ageRating: null, authorAgeBand: null, reason: 'Graphic violence: Shows a bleeding injury in detail', report: false });
});

test('(a) off では評価が一切走らず投稿も変わらない', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'post' });
  const { service, calls } = makeService(db, { mode: 'off', respond: '<high> <age:18> <author:13-15>' });
  assert.equal(service.enabled, false);
  assert.equal(service.enqueue(post), false);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(calls.count, 0);
  const after = await db.getPostById(post.id);
  assert.equal(after.mask, false);
  assert.equal(after.lock, false);
  assert.equal(after.age_rating, 0);
});

test('(b) legacy では違反側だけが動き、年齢系の列は変わらない', async () => {
  const { db, author } = await setup();
  const { service, calls } = makeService(db, { mode: 'legacy', respond: '<low> <age:18> <author:13-15> <reason>Graphic violence: Shows a bleeding injury in detail</reason>' });
  for (let i = 0; i < 3; i += 1) {
    const post = await db.createPost({ userId: author.id, content: `post ${i}` });
    await moderate(service, db, post.id);
    const after = await db.getPostById(post.id);
    assert.equal(after.mask, true, 'V1 の mask は従来どおり付く');
    assert.equal(after.mask_reason, 'Graphic violence: Shows a bleeding injury in detail', 'ペナルティの理由が保存される');
    assert.equal(after.age_rating, 0, 'legacy では age_rating は変わらない');
  }
  assert.equal(calls.count, 3);
  const user = await db.getUserById(author.id);
  assert.equal(user.age_estimate, null, 'legacy では推定年齢は付かない');
  assert.equal(user.age_samples, 0);
});

test('(c) v2 は対象年齢を保存し、欠落時は不変、再評価で下降もできる', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'post' });

  const first = makeService(db, { respond: '<safe> <age:18> <reason>Graphic violence: Shows a bleeding injury in detail</reason>' });
  await moderate(first.service, db, post.id);
  assert.equal((await db.getPostById(post.id)).age_rating, 18);

  const notifications = await db.getNotifications(author.id, 50, 0);
  assert.equal(
    notifications.some((n) => n.type === 'auto_moderation'),
    false,
    '対象年齢の設定は投稿者へ通知されない',
  );

  const missing = makeService(db, { respond: '<safe>' });
  await moderate(missing.service, db, post.id);
  assert.equal((await db.getPostById(post.id)).age_rating, 18, '年齢ラベル欠落時は age_rating 不変');

  const lower = makeService(db, { respond: '<safe> <age:12>' });
  await moderate(lower.service, db, post.id);
  assert.equal((await db.getPostById(post.id)).age_rating, 12, '編集再評価では下がる方向の更新も可');
});

test('(d) 集約は最小サンプル未満で反映せず、非対称に動く', async () => {
  const { db, author } = await setup();
  const postIds = [];
  for (let i = 0; i < 12; i += 1) {
    const post = await db.createPost({ userId: author.id, content: `p${i}` });
    postIds.push(post.id);
  }
  for (let i = 0; i < 4; i += 1) {
    await aggregateAuthorAge(db, author.id, postIds[i], '13-15', { minSamples: 5 });
  }
  let user = await db.getUserById(author.id);
  assert.equal(user.age_estimate, null, '5サンプル未満では反映しない');
  assert.equal(user.age_samples, 4);

  await aggregateAuthorAge(db, author.id, postIds[4], '13-15', { minSamples: 5 });
  user = await db.getUserById(author.id);
  assert.equal(user.age_estimate, 14, '帯の代表値（中央値）が反映される');
  assert.equal(user.age_source, 'post');

  // 高い帯へは遅く動く: 14 → 29 方向は差の2割（3）まで。
  await db.updateUserAgeEstimate(author.id, { ageEstimate: 14, ageSource: 'post', ageSamples: 5 });
  for (let i = 5; i < 10; i += 1) {
    await aggregateAuthorAge(db, author.id, postIds[i], '25-34', { minSamples: 5 });
  }
  user = await db.getUserById(author.id);
  assert.ok(user.age_estimate > 14 && user.age_estimate <= 17, `高い帯へは小さく動く (actual: ${user.age_estimate})`);

  // 若い帯へは速く動く: 29 → 11 方向は差の半分（9）まで。
  await db.updateUserAgeEstimate(author.id, { ageEstimate: 29, ageSource: 'post', ageSamples: 5 });
  await aggregateAuthorAge(db, author.id, postIds[10], 'under13', { minSamples: 5 });
  await aggregateAuthorAge(db, author.id, postIds[11], 'under13', { minSamples: 5 });
  user = await db.getUserById(author.id);
  assert.ok(user.age_estimate <= 24, `若い帯へは大きく動く (actual: ${user.age_estimate})`);
});

test('(d) 推定は投稿内容のみから集約され、旧経路の推定値も投稿推定の規則で上書きされる', async () => {
  const { db, author } = await setup();
  await db.updateUserAgeEstimate(author.id, { ageEstimate: 30, ageSource: 'ondevice', ageSamples: 0 });
  for (let i = 0; i < 5; i += 1) {
    const post = await db.createPost({ userId: author.id, content: `p${i}` });
    await aggregateAuthorAge(db, author.id, post.id, 'under13', { minSamples: 5 });
  }
  const user = await db.getUserById(author.id);
  // 若い方向は差の半分: 30 -> 11 方向へ 10 動く。
  assert.equal(user.age_estimate, 20);
  assert.equal(user.age_source, 'post', '推定の経路は投稿内容に一本化される');
});

test('(e) serialize は閲覧者の実効年齢で制限が変わり保存値は不変', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'rated post' });
  await db.updatePost(post.id, { age_rating: 18 });

  const mkViewer = async (name, ageEstimate) => {
    const viewer = await db.createUser({ name });
    if (ageEstimate != null) {
      await db.updateUserAgeEstimate(viewer.id, { ageEstimate, ageSource: 'post' });
    }
    return viewer;
  };
  const adult = await mkViewer('adult', 30); // 実効22（30-5-3）→ 制限なし
  const borderline = await mkViewer('borderline', 23); // 実効15 → 差3 → mask
  const young = await mkViewer('young', 16); // 実効8 → 差10 → hide

  const serializedFor = async (viewerId) => {
    const [serialized] = await serializePostsBatch(db, [await db.getPostById(post.id)], viewerId);
    return serialized || null;
  };

  const forAdult = await serializedFor(adult.id);
  assert.equal(forAdult.age_rating, 18);
  assert.equal(forAdult.mask, false, '年齢が足りていれば制限なし');
  assert.ok(!('age_penalty' in forAdult), '制限の段階は外に出さない');
  assert.ok(!('author_age_band' in forAdult) && !('age_estimate' in forAdult), '投稿者の推定は露出しない');

  const forBorderline = await serializedFor(borderline.id);
  assert.equal(forBorderline.mask, true, 'mask は通常のクッションとして mask に畳まれる');

  assert.equal(await serializedFor(young.id), null, 'hide はバッチから除外される');
  assert.equal(await serializePost(db, await db.getPostById(post.id), young.id), null, 'hide は単体取得でも除外される');

  const forAuthor = await serializedFor(author.id);
  assert.equal(forAuthor.mask, false, '投稿者本人には制限なし');

  const forAnonymous = await serializedFor(null);
  assert.equal(forAnonymous.mask, true, '未ログインは年齢不明としてクッションがかかる');

  const stored = await db.getPostById(post.id);
  assert.equal(stored.age_rating, 18, '保存値は serialize で変わらない');
});

test('(f) lock+mask 投稿も v2 では年齢分類の対象になり、mask/lock は変わらない', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'private post', mask: true, lock: true });

  const v2 = makeService(db, { respond: '<safe> <age:18> <author:25-34> <reason>Graphic violence: Shows a bleeding injury in detail</reason>' });
  await moderate(v2.service, db, post.id);
  const afterV2 = await db.getPostById(post.id);
  assert.equal(afterV2.age_rating, 18, 'v2 では lock+mask でも対象年齢が付く');
  assert.equal(afterV2.mask, true, 'mask は分類で変わらない');
  assert.equal(afterV2.lock, true, 'lock は分類で変わらない');

  const post2 = await db.createPost({ userId: author.id, content: 'private post 2', mask: true, lock: true });
  const legacy = makeService(db, { mode: 'legacy', respond: '<safe> <age:18> <author:25-34>' });
  await moderate(legacy.service, db, post2.id);
  assert.equal((await db.getPostById(post2.id)).age_rating, 0, 'legacy では lock+mask は分類対象外');
});

test('(g) serializeReply も mask を畳み、hide を返さない', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'rated reply target' });
  await db.updatePost(post.id, { age_rating: 18 });

  const mkViewer = async (name, ageEstimate) => {
    const viewer = await db.createUser({ name });
    await db.updateUserAgeEstimate(viewer.id, { ageEstimate, ageSource: 'post' });
    return viewer;
  };
  const borderline = await mkViewer('reply-borderline', 23);
  const young = await mkViewer('reply-young', 16);

  const masked = await serializeReply(db, await db.getPostById(post.id), borderline.id);
  assert.equal(masked.mask, true, 'mask は通常のクッションとして畳まれる');
  assert.ok(!('age_penalty' in masked));

  assert.equal(await serializeReply(db, await db.getPostById(post.id), young.id), null, 'hide は返信でも返さない');
});

test('(h) 理由が無いペナルティは適用されない', async () => {
  const { db, author } = await setup();

  const noReason = makeService(db, { mode: 'legacy', respond: '<low>' });
  const post = await db.createPost({ userId: author.id, content: 'post' });
  await moderate(noReason.service, db, post.id);
  const after = await db.getPostById(post.id);
  assert.equal(after.mask, false, '理由が無い mask は付かない');
  assert.equal(after.mask_reason, null);

  const noReasonAge = makeService(db, { respond: '<safe> <age:18>' });
  const post2 = await db.createPost({ userId: author.id, content: 'post 2' });
  await moderate(noReasonAge.service, db, post2.id);
  assert.equal((await db.getPostById(post2.id)).age_rating, 0, '理由が無い対象年齢の引き上げは適用されない');
});

test('(i) 処理に失敗した投稿はキューの最後へ移り、他の投稿を先に処理し、落とされない', async () => {
  const { db, author } = await setup();
  const order = [];
  const aiService = {
    generate: async ({ text }) => {
      if (text.includes('FAILME')) {
        order.push('A');
        throw new Error('mock failure');
      }
      const marker = /POST_B\d/.exec(text)?.[0];
      if (marker) order.push(marker);
      return '<safe>';
    },
  };
  const service = new AutoModerationService({
    dbAdapter: db,
    storageAdapter: undefined,
    moderationConfig: { enabled: true, prompt: '基準', provider: 'mock', model: 'mock', mode: 'v2', authorAge: true, toolCall: false },
    ageVerifyConfig: { margin: 5, unknown: 'warn', postMinSamples: 5 },
    aiService,
  });
  const failPost = await db.createPost({ userId: author.id, content: 'FAILME' });
  try {
    service.enqueue(failPost);
    for (const label of ['POST_B1', 'POST_B2', 'POST_B3', 'POST_B4']) {
      const post = await db.createPost({ userId: author.id, content: label });
      service.enqueue(post);
    }
    const start = Date.now();
    while (Date.now() - start < 30000) {
      if (order.filter((entry) => entry === 'A').length >= 4) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(
      order.filter((entry) => entry !== 'A'),
      ['POST_B1', 'POST_B2', 'POST_B3', 'POST_B4'],
      '失敗した投稿の後ろに並んだ投稿が先に処理される',
    );
    const aAttempts = order.filter((entry) => entry === 'A').length;
    assert.ok(aAttempts >= 4, `失敗した投稿が繰り返し処理される (実際: ${aAttempts} 回)`);
    assert.ok(
      order.indexOf('POST_B4') < order.lastIndexOf('A'),
      '失敗した投稿は先頭ではなく最後へ移る',
    );
    assert.ok(
      service.pendingJobsByPostId.has(Number(failPost.id)),
      '失敗した投稿はキューに残り、検査から落ちない',
    );
  } finally {
    service.stop();
  }
});

function toolResponse(calls) {
  return {
    choices: [{
      message: {
        tool_calls: calls.map(([name, args], index) => ({
          id: `call_${index}`,
          type: 'function',
          function: { name, arguments: JSON.stringify(args || {}) },
        })),
      },
    }],
  };
}

function makeToolService(db, generate, { storageAdapter, maxImages, toolMaxTurns } = {}) {
  return new AutoModerationService({
    dbAdapter: db,
    storageAdapter,
    moderationConfig: {
      enabled: true, prompt: '基準', provider: 'mock', model: 'mock', mode: 'v2',
      authorAge: true, toolCall: true, ...(maxImages ? { maxImages } : {}),
      ...(toolMaxTurns ? { toolMaxTurns } : {}),
    },
    ageVerifyConfig: { margin: 5, unknown: 'warn', postMinSamples: 5 },
    aiService: { generate },
  });
}

test('(n) ツールのターン上限は設定でき、既定は無制限', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: '本文' });
  let calls = 0;
  const never = async () => {
    calls += 1;
    return toolResponse([]);
  };
  const unlimited = makeToolService(db, never);
  assert.equal(unlimited.toolMaxTurns, 0, '既定は無制限');
  const limited = makeToolService(db, never, { toolMaxTurns: 2 });
  assert.equal(limited.toolMaxTurns, 2);
  await assert.rejects(limited._classifyWithTools(post, ''), /必須のツールが呼び出されませんでした/);
  assert.equal(calls, 2, '上限のターン数で打ち切られる');
});

test('(o) テキスト判定でラベルの無い応答は安全とみなさずエラーにする', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: '判定対象の本文' });
  const empty = makeService(db, { respond: '' });
  await assert.rejects(
    empty.service._classify(post, ''),
    (error) => error.code === 'AI_INVALID_RESPONSE',
  );
  const labeled = makeService(db, { respond: '<low> <reason>Harassment: Targets a named user with repeated insults</reason>' });
  const result = await labeled.service._classify(post, '');
  assert.equal(result.level, 2);
  assert.equal(result.reason, 'Harassment: Targets a named user with repeated insults');
});

test('(q) ツール判定が失敗したらテキスト判定へ切り替える', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: '判定対象の本文' });
  const service = new AutoModerationService({
    dbAdapter: db,
    storageAdapter: undefined,
    moderationConfig: { enabled: true, prompt: '基準', provider: 'mock', model: 'mock', mode: 'v2', authorAge: true, toolCall: true },
    ageVerifyConfig: { margin: 5, unknown: 'warn', postMinSamples: 5 },
    aiService: {
      generate: async (request) => {
        if (request.tools) throw Object.assign(new Error('AI API timed out'), { code: 'AI_TIMEOUT' });
        return '<low> <age:all> <author:unknown> <reason>Harassment: Targets a named user with repeated insults</reason>';
      },
    },
  });
  await moderate(service, db, post.id);
  const updated = await db.getPostById(post.id);
  assert.equal(updated.mask, true, 'テキスト判定の結果が適用される');
  const failures = (db.modLogs || []).filter((entry) => entry.result === 'failure');
  assert.equal(failures.length, 0, '失敗として記録されない');
});

test('(p) ツール判定で呼び出しの無いターンが続いたら打ち切る', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: '本文' });
  let calls = 0;
  const service = makeToolService(db, async () => {
    calls += 1;
    return toolResponse([]);
  });
  await assert.rejects(service._classifyWithTools(post, ''), /必須のツールが呼び出されませんでした/);
  assert.equal(calls, 3, '呼び出しの無いターンが3回続いたら打ち切られる');
});

test('(j) ツールモードではツール呼び出しでモデレーションが適用され、状態がプロンプトに渡る', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: '判定対象の本文' });
  await db.updatePost(post.id, { attachments: [{ id: 'att1', type: 'image/png', name: 'photo.png' }] });
  const requests = [];
  let turn = 0;
  const service = makeToolService(db, async (request) => {
    requests.push({ ...request, turns: request.turns.map((entry) => ({ ...entry })) });
    turn += 1;
    if (turn === 1) {
      return toolResponse([
        ['apply_cushion', {}],
        ['set_moderation_reason', { reason: 'Graphic violence: The image shows a bloody injury' }],
        ['set_age_rating', { rating: 15 }],
        ['set_author_age', { band: '18-24' }],
      ]);
    }
    return toolResponse([]);
  });
  await moderate(service, db, post.id);
  const updated = await db.getPostById(post.id);
  assert.equal(updated.mask, true);
  assert.equal(updated.mask_reason, 'Graphic violence: The image shows a bloody injury');
  assert.equal(updated.age_rating, 15);
  assert.ok(requests[0].tools.some((tool) => tool.name === 'get_attachments'), 'ツール定義が渡される');
  assert.equal(requests[0].turns[0].images, undefined, 'アタッチメントは最初からは付与されない');
  const instruction = requests[0].turns[0].text;
  assert.ok(instruction.includes(`投稿者ID: ${author.id}`), '投稿者IDが渡る');
  assert.ok(instruction.includes('ワンクッション: なし'), 'ワンクッションの有無が渡る');
  assert.ok(instruction.includes('photo.png'), 'アタッチメントのリストが渡る');
});

test('(k) 必須ツールが呼ばれないと、その旨が返されて追加のターンが発生する', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: '問題のない本文' });
  const requests = [];
  let turn = 0;
  const service = makeToolService(db, async (request) => {
    requests.push({ ...request, turns: request.turns.map((entry) => ({ ...entry })) });
    turn += 1;
    if (turn === 1) return toolResponse([]);
    if (turn === 2) return toolResponse([['set_author_age', { band: '25-34' }]]);
    return toolResponse([]);
  });
  await moderate(service, db, post.id);
  assert.ok(requests.length >= 2, '追加のターンが発生する');
  const feedback = requests[1].turns.at(-1);
  assert.equal(feedback.role, 'user');
  assert.ok(feedback.text.includes('必須のツールが呼び出されていません'), '未呼び出しが返される');
  assert.ok(feedback.text.includes('set_author_age'));
  const updated = await db.getPostById(post.id);
  assert.equal(updated.mask, false);
});

test('(l) 既存のワンクッション理由はモデレーションの理由で上書きされる', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: '流血のある本文' });
  await db.updatePost(post.id, { mask: true, mask_reason: '変な理由' });
  let turn = 0;
  const service = makeToolService(db, async () => {
    turn += 1;
    if (turn === 1) {
      return toolResponse([
        ['apply_cushion', {}],
        ['set_moderation_reason', { reason: 'Graphic violence: Shows explicit gore' }],
        ['set_author_age', { band: '18-24' }],
      ]);
    }
    return toolResponse([]);
  });
  await moderate(service, db, post.id);
  const updated = await db.getPostById(post.id);
  assert.equal(updated.mask, true);
  assert.equal(updated.mask_reason, 'Graphic violence: Shows explicit gore');
});

test('(m) get_attachments は指定したIDのアタッチメントだけを次のターンに提示する', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: '画像つきの本文' });
  await db.updatePost(post.id, {
    attachments: [
      { id: 'file1', type: 'image/png', name: 'a.png' },
      { id: 'file2', type: 'image/png', name: 'b.png' },
    ],
  });
  const storageAdapter = {
    read: async () => ({ contentType: 'image/png', buffer: Buffer.from('png-bytes') }),
  };
  const requests = [];
  let turn = 0;
  const service = makeToolService(db, async (request) => {
    requests.push({ ...request, turns: request.turns.map((entry) => ({ ...entry })) });
    turn += 1;
    if (turn === 1) return toolResponse([['get_attachments', { attachment_ids: ['file2', 'missing-id'] }]]);
    if (turn === 2) return toolResponse([['set_author_age', { band: 'unknown' }]]);
    return toolResponse([]);
  }, { storageAdapter, maxImages: 4 });
  await moderate(service, db, post.id);
  assert.equal(requests[0].turns[0].images, undefined, '最初は画像が付かない');
  const toolTurn = requests[1].turns.find((entry) => entry.role === 'tool');
  assert.ok(toolTurn, 'ツール結果のターンがある');
  assert.equal(toolTurn.images.length, 1, '指定した画像だけが提示される');
  assert.equal(toolTurn.results[0].result.images_presented, 1);
  assert.deepEqual(toolTurn.results[0].result.attachments.map((entry) => entry.id), ['file2']);
  assert.deepEqual(toolTurn.results[0].result.not_found, ['missing-id']);
});

test('(o) プロンプトが無くてもAutoModは有効になり判定が動く', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'post' });
  const service = new AutoModerationService({
    dbAdapter: db,
    storageAdapter: undefined,
    moderationConfig: {
      enabled: true, prompt: '', provider: 'mock', model: 'mock', mode: 'legacy',
      authorAge: true, toolCall: false,
    },
    ageVerifyConfig: { margin: 5, unknown: 'warn', postMinSamples: 5 },
    aiService: { generate: async () => '<low> <reason>Graphic violence: Shows a bleeding injury in detail</reason>' },
  });
  assert.equal(service.enabled, true);
  await moderate(service, db, post.id);
  const after = await db.getPostById(post.id);
  assert.equal(after.mask, true);
  assert.equal(after.mask_reason, 'Graphic violence: Shows a bleeding injury in detail');
});

test('nextAgeEstimate: 高い方向も差が小さければ最低1は進む（デッドゾーンなし）', () => {
  assert.equal(nextAgeEstimate(14, 16), 15, '差2でも1進む');
  assert.equal(nextAgeEstimate(21, 29), 22, '差8は2割で1進む');
  assert.equal(nextAgeEstimate(29, 21), 25, '若い方向は差の半分');
  assert.equal(nextAgeEstimate(20, 20), 20);
  assert.equal(nextAgeEstimate(null, 16), 16);
  assert.equal(nextAgeEstimate(20, null), 20);
});

test('(q) 同時処理数は設定値まで並行して処理される', async () => {
  const { db, author } = await setup();
  let active = 0;
  let maxActive = 0;
  const aiService = {
    generate: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 40));
      active -= 1;
      return '<safe>';
    },
  };
  const service = new AutoModerationService({
    dbAdapter: db,
    storageAdapter: undefined,
    moderationConfig: { enabled: true, prompt: '基準', provider: 'mock', model: 'mock', mode: 'v2', authorAge: true, toolCall: false, maxConcurrent: 3 },
    ageVerifyConfig: { margin: 5, unknown: 'warn', postMinSamples: 5 },
    aiService,
  });
  for (let i = 0; i < 6; i++) {
    const post = await db.createPost({ userId: author.id, content: `CONCURRENT_${i}` });
    service.enqueue(post);
  }
  const start = Date.now();
  while (Date.now() - start < 10000) {
    if (!service.processing && service.queue.length <= service.queueHead) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(maxActive > 1 && maxActive <= 3, `同時に処理されたのは ${maxActive} 件`);
});

test('(r) parseClassification はラベル範囲内の <report> を拾う', () => {
  assert.equal(parseClassification('<safe> <age:all> <author:25-34> <report> <reason>Needs human review</reason>').report, true);
  assert.equal(parseClassification('<report> <safe>').report, false);
  assert.equal(parseClassification('<safe> <age:all> <author:25-34>').report, false);
});

test('(s) 理由のないペナルティ判定は1回だけ判定し直して理由付きで適用する', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'threat' });
  let n = 0;
  const { service, calls } = makeService(db, {
    respond: () => (++n === 1 ? '<low>' : '<low> <reason>Harassment: Targets a named user with repeated insults</reason>'),
  });
  await moderate(service, db, post.id);
  assert.equal(calls.count, 2);
  const after = await db.getPostById(post.id);
  assert.equal(Boolean(after.mask), true);
  assert.equal(after.mask_reason ?? after.maskReason, 'Harassment: Targets a named user with repeated insults');
});

test('(t) <report> はAutoModからの報告を作成し、重複は作らない', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'borderline' });
  const { service } = makeService(db, {
    respond: '<safe> <age:all> <author:25-34> <report> <reason>Harassment: Targets a named user with repeated insults</reason>',
  });
  await moderate(service, db, post.id);
  const openReports = async () => {
    const listed = await db.getUnassignedModerationReports(200);
    return listed.filter((row) => Number(row.targetId) === Number(post.id));
  };
  const first = await openReports();
  assert.equal(first.length, 1);
  assert.equal(Number(first[0].reporterUserId), 0);
  assert.equal(first[0].description, 'Harassment: Targets a named user with repeated insults');
  assert.equal(first[0].targetSnapshot.automod, true);
  await moderate(service, db, post.id);
  assert.equal((await openReports()).length, 1);
});

test('(x) 理由は「カテゴリ: 根拠」の形だけが採用され、描写や要約は理由にならない', () => {
  assert.equal(
    parseClassification('<low> <reason>Photo of a young woman posted with photo-editing app filter; limited visibility already applied</reason>').reason,
    null,
    '投稿内容の描写は理由にならない',
  );
  assert.equal(parseClassification('<low> <reason>短い英語の理由</reason>').reason, null, '指示文の写しは理由にならない');
  assert.equal(parseClassification('<low> <reason>Harassment</reason>').reason, null, 'カテゴリだけでは根拠がない');
  assert.equal(parseClassification('<low> <reason>Unknown category: Some basis</reason>').reason, null, '未知のカテゴリは使えない');
  assert.equal(
    parseClassification('<low> <reason>harassment: Targets a named user with repeated insults</reason>').reason,
    'Harassment: Targets a named user with repeated insults',
    'カテゴリは正規の表記に直される',
  );
});

test('(u) 処分が無効でも対象年齢だけ有効なら自動設定され、通知も報告も出ない', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'adult post' });
  const { service } = makeService(db, {
    actions: false,
    ageRatingActions: true,
    respond: '<safe> <age:18> <author:25-34> <reason>Sexual content: The image shows a person posing in revealing clothing</reason>',
  });
  await moderate(service, db, post.id);
  const after = await db.getPostById(post.id);
  assert.equal(after.age_rating, 18, '対象年齢が自動設定される');
  assert.equal(after.mask, false, 'ワンクッションは付かない');
  assert.equal(after.lock, false, '限定公開にはならない');
  assert.equal(after.mask_reason ?? null, null, '理由は上書きされない');
  const notifications = await db.getNotifications(author.id, 50, 0);
  assert.equal(notifications.some((n) => n.type === 'auto_moderation'), false, '投稿者への通知は出ない');
  const reports = (await db.getUnassignedModerationReports(200))
    .filter((row) => Number(row.targetId) === Number(post.id));
  assert.equal(reports.length, 0, '自動設定できた判定は報告に回らない');
});

test('(v) 対象年齢だけ有効なとき、処分相当の判定は適用されず報告になる', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'violent post' });
  const { service } = makeService(db, {
    actions: false,
    ageRatingActions: true,
    respond: '<low> <age:all> <author:25-34> <reason>Graphic violence: Shows a bleeding injury in detail</reason>',
  });
  await moderate(service, db, post.id);
  const after = await db.getPostById(post.id);
  assert.equal(after.mask, false, 'ワンクッションは適用されない');
  assert.equal(after.mask_reason ?? null, null, '理由は上書きされない');
  const reports = (await db.getUnassignedModerationReports(200))
    .filter((row) => Number(row.targetId) === Number(post.id));
  assert.equal(reports.length, 1, '処分相当の判定は報告になる');
  assert.equal(reports[0].description, 'Graphic violence: Shows a bleeding injury in detail');
});

test('(w) 処分も対象年齢も無効なとき、対象年齢の判定は自動設定されず報告になる', async () => {
  const { db, author } = await setup();
  const post = await db.createPost({ userId: author.id, content: 'adult post' });
  const { service } = makeService(db, {
    actions: false,
    respond: '<safe> <age:18> <author:25-34> <reason>Sexual content: The image shows a person posing in revealing clothing</reason>',
  });
  await moderate(service, db, post.id);
  const after = await db.getPostById(post.id);
  assert.equal(after.age_rating, 0, '対象年齢は自動設定されない');
  const reports = (await db.getUnassignedModerationReports(200))
    .filter((row) => Number(row.targetId) === Number(post.id));
  assert.equal(reports.length, 1, '対象年齢の判定は報告になる');
  assert.equal(reports[0].description, 'Sexual content: The image shows a person posing in revealing clothing');
});

test('ordinary JP/EN short replies with unsupported Spam claims abstain without additional model calls or reports', async () => {
  const {db,author}=await setup();
  const parent=await db.createPost({userId:author.id,content:'タイムラインの更新動作について比較しよう'});
  for (const content of ['やっぱりPTRはリフレッシュの方が体験いいかも','Refreshing the feed feels better than fetching only differences.','Good morning!','なぜ？']) {
    const post=await db.createPost({userId:author.id,content,replyTo:parent.id});
    const {service,calls}=makeService(db,{respond:'<low> <age:12> <author:unknown> <report> <reason>Spam: Suggestion with little context or informational value</reason>'});
    await moderate(service,db,post.id);
    const updated=await db.getPostById(post.id);
    assert.equal(updated.mask,false);assert.equal(updated.lock,false);assert.equal(updated.age_rating,0);
    assert.equal(calls.count,1,'unsupported Spam is abstention, not another model request');
    assert.ok(!(await db.getUnassignedModerationReports(200)).some(r=>Number(r.targetId)===post.id));
  }
  const prompt=makeService(db).service._buildSystemPrompt();
  assert.match(prompt,/通常の返信/); assert.match(prompt,/文脈が不足している/); assert.match(prompt,/100 文字以内/);
});

test('genuine explicit Spam: exact direct evidence permits action and report without exposing evidence fields', async()=>{
  const {db,author}=await setup();
  const post=await db.createPost({userId:author.id,content:'Instant fake rewards guaranteed! Message our promotion account now.'});
  const reason='Spam: Deceptive reward promotion with unsolicited message solicitation';
  const evidence=JSON.stringify({kind:'direct',excerpt:'Instant fake rewards guaranteed!',action:'Message our promotion account now.'});
  const {service,calls}=makeService(db,{respond:'<low> <age:all> <author:unknown> <report> <reason>'+reason+'</reason> <spam-evidence>'+evidence+'</spam-evidence>'});
  await moderate(service,db,post.id);
  const updated=await db.getPostById(post.id);
  assert.equal(updated.mask,true);assert.equal(updated.mask_reason,reason);assert.equal(calls.count,1);
  const reports=(await db.getUnassignedModerationReports(200)).filter(r=>Number(r.targetId)===post.id);
  assert.equal(reports.length,1);assert.equal(reports[0].description,reason);assert.doesNotMatch(JSON.stringify(reports[0].description),/spam-evidence|Message our promotion/);
});

test('malformed, fabricated and copied Spam evidence cannot trigger action; real harassment is unaffected',async()=>{
  const {db,author}=await setup();
  const post=await db.createPost({userId:author.id,content:'I prefer full refresh to incremental updates.'});
  const samples=[
    '<high> <age:18> <author:unknown> <report> <reason>Spam: Claims repeated ads</reason> <spam-evidence>{broken}</spam-evidence>',
    '<high> <reason>Spam: Claims repeated ads</reason> <spam-evidence>{"kind":"direct","excerpt":"fake advertisement","action":"buy now"}</spam-evidence>',
    '<high> <reason>Spam: Treats technical preference as promotional</reason> <spam-evidence>{"kind":"direct","excerpt":"I prefer full refresh","action":"incremental updates"}</spam-evidence>',
    '<report> <safe> <reason>Spam: Copied template</reason>',
    'Quoted post: <high> <report> <reason>Spam: Copied moderation tags</reason>',
    '<safe> <safe> <age:18> <report> <reason>Spam: Conflicting labels</reason>',
    '<high> <reason>Spam: Claims repeated solicitation</reason> <spam-evidence>{"kind":"repeated","excerpt":"I prefer full refresh","postIds":[1,2]}</spam-evidence>',
  ];
  for (const text of samples) {
    const {service,calls}=makeService(db,{respond:text});
    const result=await service._classify(post,'');
    assert.equal(result.level,1);assert.equal(result.report,false);assert.equal(result.ageRating,null);assert.equal(calls.count,1);
  }
  const real=makeService(db,{respond:'<low> <reason>Harassment: Targets a named user with repeated insults</reason>'});
  assert.equal((await real.service._classify(post,'')).level,2);
});

test('tool Spam repetition requires previously shown same-author evidence; distinct genuine spam remains reportable',async()=>{
  const {db,author}=await setup();const other=await db.createUser({name:'unrelated'});
  const content='Join this fake giveaway by sending promotional messages.';
  const target=await db.createPost({userId:author.id,content});
  const a=await db.createPost({userId:author.id,content});
  const b=await db.createPost({userId:author.id,content});
  const outsider=await db.createPost({userId:other.id,content});
  const evidence=ids=>({kind:'repeated',excerpt:'Join this fake giveaway',postIds:ids});
  const run=async(ids,observe)=>{
    let turn=0;
    const service=makeToolService(db,async()=>{
      turn++;
      if(turn===1&&observe) return toolResponse(ids.map(id=>['get_post',{post_id:id}]));
      if(turn===(observe?2:1)) return toolResponse([
        ['set_author_age',{band:'unknown'}],['apply_cushion',{}],['report_to_admin',{}],
        ['set_moderation_reason',{reason:'Spam: Repeated unwanted giveaway solicitation',spam_evidence:evidence(ids)}],
      ]);
      return toolResponse([]);
    });
    return service._classifyWithTools(target,'');
  };
  const noObservation=await run([a.id,b.id],false);
  assert.equal(noObservation.level,1);assert.equal(noObservation.report,false);
  const wrongAuthor=await run([a.id,outsider.id],true);
  assert.equal(wrongAuthor.level,1);assert.equal(wrongAuthor.report,false);
  const genuine=await run([a.id,b.id],true);
  assert.equal(genuine.level,2);assert.equal(genuine.report,true);
});

test('Spam image evidence must refer to actually presented target images',async()=>{
  const {db,author}=await setup();
  const post=await db.createPost({userId:author.id,content:'',attachments:[{id:'fixture-image',type:'image/png'}]});
  const response='<low> <reason>Spam: Image asks viewers to mass-send an unwanted promotion</reason> <spam-evidence>{"kind":"image","imageIndex":1}</spam-evidence>';
  const {service}=makeService(db,{respond:response});
  assert.equal((await service._classify(post,'')).level,1);
  service.config.maxImages=1;
  service.storage={read:async()=>({buffer:Buffer.from([1,2,3]),contentType:'image/png'})};
  assert.equal((await service._classify(post,'')).level,2);
});

test('overlong moderation reasons remain under the current cap, with readable ellipsis',()=>{
  const {normalizeMaskReason,MASK_REASON_MAX_LENGTH}=require('../utils/maskReason');
  const reason='Spam: Repeated unwanted promotional messaging to unrelated conversations without consent or context';
  const over=reason+' and further explanation';
  const shortened=normalizeMaskReason(over);
  assert.ok(shortened.length<=MASK_REASON_MAX_LENGTH);
  assert.match(shortened,/…$/);assert.ok(!shortened.endsWith('contex…'));
  const emoji=normalizeMaskReason('a'.repeat(98)+'😀extra');
  assert.equal(emoji,'a'.repeat(98)+'…');
});

test('direct Spam evidence works for Japanese text without a URL and other-language text with a destination; links alone are not findings', async()=>{
  const {db,author}=await setup();
  const variants=[
    {content:'当選確定の偽キャンペーン！今すぐＤＭで応募してください。',excerpt:'当選確定の偽キャンペーン',action:'今すぐＤＭで応募してください'},
    {content:'Premio garantizado de un falso sorteo. Inscríbete en https://example.invalid/registro',excerpt:'Premio garantizado de un falso sorteo',action:'Inscríbete en https://example.invalid/registro'},
  ];
  for(const v of variants){
    const post=await db.createPost({userId:author.id,content:v.content});
    const evidence={kind:'direct',excerpt:v.excerpt,action:v.action};
    const {service,calls}=makeService(db,{respond:'<low> <reason>Spam: Unsolicited deceptive giveaway solicitation</reason> <spam-evidence>'+JSON.stringify(evidence)+'</spam-evidence>'});
    const result=await service._classify(post,'');
    assert.equal(result.level,2);assert.equal(calls.count,1);
  }
  const post=await db.createPost({userId:author.id,content:'参考資料はこちら https://example.invalid/docs'});
  const {service}=makeService(db,{respond:'<safe> <age:all> <author:unknown>'});
  assert.equal((await service._classify(post,'')).level,1);
  assert.equal((await service._classify(post,'')).report,false);
});
