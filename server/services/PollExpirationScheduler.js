'use strict';

const { createNotificationsIfAllowed } = require('./NotificationDeliveryService');

// 期限切れの投票が無い周期が続く間は間隔を伸ばし、処理したら基本間隔に戻す。失敗時も間隔を伸ばす。
function startPollExpirationScheduler(
  dbAdapter,
  {
    intervalMs = 60 * 1000,
    maxIntervalMs = 5 * 60 * 1000,
    logger = console,
    autoStart = true,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = {},
) {
  const baseIntervalMs = Math.max(1, Number(intervalMs) || 60 * 1000);
  const maxMs = Math.max(baseIntervalMs, Number(maxIntervalMs) || 5 * 60 * 1000);
  let currentIntervalMs = baseIntervalMs;
  let running = false;
  let stopped = false;
  let timer = null;

  const schedule = () => {
    if (stopped || !autoStart) return;
    if (timer) clearTimer(timer);
    timer = setTimer(() => void run(), currentIntervalMs);
    timer.unref?.();
  };

  const run = async () => {
    if (running || !dbAdapter || typeof dbAdapter.getExpiredUnnotifiedPolls !== 'function') return;
    running = true;
    let active = false;
    try {
      const expiredPolls = await dbAdapter.getExpiredUnnotifiedPolls();
      if (!Array.isArray(expiredPolls) || expiredPolls.length === 0) return;
      active = true;

      const processPoll = async (poll) => {
        const pollId = Number(poll.id);
        const postId = Number(poll.post_id);
        const authorId = Number(poll.user_id);
        const title = String(poll.title || '投票');

        // 1件の失敗で残りの投票を止めない。投票者取得まではフラグを立てないため、
        // そこで失敗した投票は次回のスイープで再び対象になる。
        let voters;
        try {
          voters = typeof dbAdapter.getPollVoters === 'function'
            ? await dbAdapter.getPollVoters(pollId)
            : [];
        } catch (votersErr) {
          logger.warn?.(`[polls] getPollVoters failed for poll #${pollId}, will retry next sweep:`, votersErr.message);
          return;
        }

        // 通知送信より先にフラグをセット。失敗した場合はこの投票をスキップして再送を防ぐ
        try {
          await dbAdapter.markPollClosedNotified(pollId);
        } catch (markErr) {
          logger.warn?.(`[polls] markPollClosedNotified failed for poll #${pollId}, skipping:`, markErr.message);
          return;
        }

        // 投稿者と対象ポストは投票ごとに1回だけ読み、通知作成と配信をまとめる。
        const [authorUser, targetPost] = await Promise.all([
          typeof dbAdapter.getUserById === 'function'
            ? dbAdapter.getUserById(authorId).catch(() => null)
            : null,
          typeof dbAdapter.getPostById === 'function'
            ? dbAdapter.getPostById(postId).catch(() => null)
            : null,
        ]);

        const recipientVoters = voters.filter((vId) => Number(vId) !== authorId);
        const notifications = [
          {
            userId: authorId,
            type: 'poll_ended',
            fromUserId: authorId,
            target: { kind: 'post', id: postId },
            message: `投票「${title}」が終了しました。結果を確認しましょう！`,
          },
          ...recipientVoters.map((voterId) => ({
            userId: voterId,
            type: 'poll_ended',
            fromUserId: authorId,
            target: { kind: 'post', id: postId },
            message: `あなたが投票した「${title}」の投票が終了しました。結果を確認しましょう！`,
          })),
        ];
        try {
          await createNotificationsIfAllowed(dbAdapter, notifications, {
            fromUsers: authorUser ? [authorUser] : [],
            targetPosts: targetPost ? [targetPost] : [],
          });
        } catch (err) {
          logger.warn?.('[polls] failed to notify poll recipients:', err.message);
        }
      };
      // 投票同士は独立しているため、同時実行数を絞って並行に処理する。
      // 1件の中の順序（投票者取得→フラグ→通知）は従来どおり保つ。
      let nextIndex = 0;
      const workers = Array.from(
        { length: Math.min(5, expiredPolls.length) },
        async () => {
          while (nextIndex < expiredPolls.length) {
            const poll = expiredPolls[nextIndex];
            nextIndex += 1;
            await processPoll(poll);
          }
        },
      );
      await Promise.all(workers);
    } catch (error) {
      logger.error?.('[polls] Poll expiration sweep failed:', error.message);
    } finally {
      running = false;
      currentIntervalMs = active
        ? baseIntervalMs
        : Math.min(maxMs, currentIntervalMs * 2);
      schedule();
    }
  };

  if (autoStart) void run();

  return {
    run,
    stop: () => {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
}

module.exports = { startPollExpirationScheduler };
