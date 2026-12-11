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

        // 投票者はページ単位で取得し、全員分を一度に抱えない。
        const PAGE_SIZE = 500;
        let voters;
        try {
          voters = typeof dbAdapter.getPollVoters === 'function'
            ? await dbAdapter.getPollVoters(pollId, { limit: PAGE_SIZE, offset: 0 })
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

        // 通知文は保存されるため、投票タイトルは埋め込まない。
        let offset = 0;
        let firstPage = true;
        let previousFirstVoter;
        for (;;) {
          const page = Array.isArray(voters) ? voters : [];
          // 取得先がページ指定を受け付けないと、同じ投票者が繰り返し返る。
          // 先頭が前ページと重なったら通知済みとして打ち切る。
          if (page.length > 0 && page[0] === previousFirstVoter) break;
          previousFirstVoter = page[0];
          const notifications = [
            ...(firstPage ? [{
              userId: authorId,
              type: 'poll_ended',
              fromUserId: authorId,
              target: { kind: 'post', id: postId },
              message: '投票が終了しました。結果を確認しましょう！',
            }] : []),
            ...page
              .filter((vId) => Number(vId) !== authorId)
              .map((voterId) => ({
                userId: voterId,
                type: 'poll_ended',
                fromUserId: authorId,
                target: { kind: 'post', id: postId },
                message: 'あなたが投票した投票が終了しました。結果を確認しましょう！',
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
          firstPage = false;
          // ページ指定どおりの件数で返ったときだけ次ページがある。
          // 多く返った場合は全件取得として扱い、繰り返し取得しない。
          if (page.length !== PAGE_SIZE) break;
          offset += page.length;
          try {
            voters = await dbAdapter.getPollVoters(pollId, { limit: PAGE_SIZE, offset });
          } catch (votersErr) {
            logger.warn?.(`[polls] getPollVoters failed for poll #${pollId}:`, votersErr.message);
            break;
          }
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
