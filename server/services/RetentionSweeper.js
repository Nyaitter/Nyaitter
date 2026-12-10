'use strict';

// 保持期間を過ぎた一過性の記録を定期的に削除する。
const MOD_LOG_RETRY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MOD_LOG_SUCCESS_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
const NOTIFICATION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const TRANSLATION_TERMS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// 処理済みの投稿イベントは読み返す経路がなく、履歴としてだけ残る。
const POST_EVENTS_COMPLETED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const POST_EVENTS_FAILED_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
// デバイスログイン要求は有効期限が短く、期限から30日を過ぎた行は参照されない。
const DEVICE_LOGIN_REQUESTS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// アカウント復旧の終端行は監査として成功モデレーションログと同じ180日だけ残す。
const ACCOUNT_RECOVERY_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
// ログインログは通知と同じ90日で十分。
const LOGS_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
// 翻訳本体は再生成できるキャッシュで、用語が30日で切れる以上は本体も有限にする。
const TRANSLATIONS_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
// グループDM送信の冪等記録は再送の重複判定だけに使うため、30日で十分。
const GROUP_DM_SEND_REQUESTS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// 応答済みのグループ招待と参加申請は履歴として180日だけ残す。保留中は消さない。
const GROUP_HISTORY_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

function startRetentionSweeper(
  dbAdapter,
  { intervalMs = 24 * 60 * 60 * 1000, batchSize = 1000, logger = console, autoStart = true, initialDelayMs = 0 } = {},
) {
  let running = false;

  const run = async () => {
    if (running || !dbAdapter || typeof dbAdapter.deleteExpiredRetentionRows !== 'function') return;
    running = true;
    try {
      const now = Date.now();
      const deleted = await dbAdapter.deleteExpiredRetentionRows({
        modLogRetryBefore: new Date(now - MOD_LOG_RETRY_RETENTION_MS).toISOString(),
        modLogSuccessBefore: new Date(now - MOD_LOG_SUCCESS_RETENTION_MS).toISOString(),
        notificationsBefore: new Date(now - NOTIFICATION_RETENTION_MS).toISOString(),
        translationTermsBefore: new Date(now - TRANSLATION_TERMS_RETENTION_MS).toISOString(),
        postEventsCompletedBefore: new Date(now - POST_EVENTS_COMPLETED_RETENTION_MS).toISOString(),
        postEventsFailedBefore: new Date(now - POST_EVENTS_FAILED_RETENTION_MS).toISOString(),
        deviceLoginBefore: new Date(now - DEVICE_LOGIN_REQUESTS_RETENTION_MS).toISOString(),
        accountRecoveryBefore: new Date(now - ACCOUNT_RECOVERY_RETENTION_MS).toISOString(),
        logsBefore: new Date(now - LOGS_RETENTION_MS).toISOString(),
        translationsBefore: new Date(now - TRANSLATIONS_RETENTION_MS).toISOString(),
        groupDmSendRequestsBefore: new Date(now - GROUP_DM_SEND_REQUESTS_RETENTION_MS).toISOString(),
        groupHistoryBefore: new Date(now - GROUP_HISTORY_RETENTION_MS).toISOString(),
        expiredBefore: new Date(now).toISOString(),
        batchSize,
      });
      const total = Object.values(deleted || {}).reduce((sum, count) => sum + (Number(count) || 0), 0);
      if (total > 0) {
        logger.log?.(`[retention] deleted ${total} expired row(s)`);
      }
      // 直近90日のいいね総数カウンタから、期限を過ぎた日分を差し引く。
      if (typeof dbAdapter.expireLikeTotals === 'function') {
        await dbAdapter.expireLikeTotals();
      }
    } catch (error) {
      logger.error?.('[retention] sweep failed:', error.message);
    } finally {
      running = false;
    }
  };

  // 滞留量に比例して重くなるため、初回だけ起動直後の混雑を避けて遅らせる。
  let initialTimer = null;
  if (autoStart) {
    if (initialDelayMs > 0) {
      initialTimer = setTimeout(() => void run(), initialDelayMs);
      initialTimer.unref?.();
    } else {
      void run();
    }
  }
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref?.();

  return {
    run,
    stop: () => {
      if (initialTimer) clearTimeout(initialTimer);
      clearInterval(timer);
    },
  };
}

module.exports = { startRetentionSweeper };
