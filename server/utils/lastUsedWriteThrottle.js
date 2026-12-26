'use strict';

// 最終利用時刻は表示用の記録なので、認証のたびに書き込まない。
// 記録が新しい間は書かず、古い記録への書き込みも短時間に繰り返さない。
const LAST_USED_WRITE_INTERVAL_MS = 5 * 60 * 1000;
const MAX_TRACKED_KEYS = 10000;
const lastWriteAttemptByKey = new Map();

function claimLastUsedWrite(key, lastUsedAt) {
  const now = Date.now();
  const recordedAt = lastUsedAt ? new Date(lastUsedAt).getTime() : NaN;
  if (Number.isFinite(recordedAt) && now - recordedAt < LAST_USED_WRITE_INTERVAL_MS) {
    return false;
  }
  const previousAttempt = lastWriteAttemptByKey.get(key);
  if (previousAttempt != null && now - previousAttempt < LAST_USED_WRITE_INTERVAL_MS) {
    return false;
  }
  lastWriteAttemptByKey.delete(key);
  lastWriteAttemptByKey.set(key, now);
  while (lastWriteAttemptByKey.size > MAX_TRACKED_KEYS) {
    lastWriteAttemptByKey.delete(lastWriteAttemptByKey.keys().next().value);
  }
  return true;
}

module.exports = { claimLastUsedWrite, LAST_USED_WRITE_INTERVAL_MS };
