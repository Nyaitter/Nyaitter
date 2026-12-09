'use strict';

const { createNotificationsIfAllowed } = require('./NotificationDeliveryService');

function startPollExpirationScheduler(
  dbAdapter,
  { intervalMs = 60 * 1000, logger = console, autoStart = true } = {},
) {
  let running = false;

  const run = async () => {
    if (running || !dbAdapter || typeof dbAdapter.getExpiredUnnotifiedPolls !== 'function') return;
    running = true;
    try {
      const expiredPolls = await dbAdapter.getExpiredUnnotifiedPolls();
      if (!Array.isArray(expiredPolls) || expiredPolls.length === 0) return;

      for (const poll of expiredPolls) {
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
          continue;
        }

        // 通知送信より先にフラグをセット。失敗した場合はこの投票をスキップして再送を防ぐ
        try {
          await dbAdapter.markPollClosedNotified(pollId);
        } catch (markErr) {
          logger.warn?.(`[polls] markPollClosedNotified failed for poll #${pollId}, skipping:`, markErr.message);
          continue;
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
      }
    } catch (error) {
      logger.error?.('[polls] Poll expiration sweep failed:', error.message);
    } finally {
      running = false;
    }
  };

  if (autoStart) void run();
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref?.();

  return {
    run,
    stop: () => clearInterval(timer),
  };
}

module.exports = { startPollExpirationScheduler };
