const crypto = require('crypto');
const config = require('../config');
const { readResponseJson, readResponseText } = require('./boundedResponse');

const scratchConfig = config.auth?.methods?.scratch || {};
const TARGET_PROJECT_ID = process.env.SCRATCH_PROJECT_ID || scratchConfig.verificationProjectId || '';
const PROJECT_OWNER_USERNAME = process.env.SCRATCH_PROJECT_OWNER || scratchConfig.verificationProjectOwner || '';

// メモリ上に保存する一時的なコード
// (username -> { code, expiresAt, sessionTokenHash, lastSentAt })
const pendingCodes = new Map();
const MAX_PENDING_CODES = Math.max(
  1,
  Number(config.auth?.maxPendingVerificationCodes) || 1000,
);

function discardExpiredCodes(now = Date.now()) {
  for (const [username, value] of pendingCodes) {
    if (!value || value.expiresAt <= now) pendingCodes.delete(username);
  }
}

function makeRoomForPendingCode() {
  discardExpiredCodes();
  while (pendingCodes.size >= MAX_PENDING_CODES) {
    const oldestUsername = pendingCodes.keys().next().value;
    if (oldestUsername === undefined) break;
    pendingCodes.delete(oldestUsername);
  }
}

// Clear expired entries even when no later verification request arrives.
const pendingCodeCleanupTimer = setInterval(discardExpiredCodes, 60 * 1000);
pendingCodeCleanupTimer.unref();

function matchesSecret(expectedValue, actualValue) {
  const expected = Buffer.from(String(expectedValue || ''), 'utf8');
  const actual = Buffer.from(String(actualValue || ''), 'utf8');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

/**
 * 検証コードを生成する。コードは入力された Scratch ユーザー名に紐付ける。
 * @param {string} username - Scratchユーザー名
 * @returns {{ code: string, sessionToken: string, expiresAt: number }}
 */
function generateVerificationCode(username) {
  const code = crypto.randomBytes(config.auth?.verificationCodeBytes || 4).toString('hex').toUpperCase();
  const msPerMinute = 1000 * 60;
  const expiryMins = config.auth?.verificationCodeExpiryMinutes || 10;
  const expiresAt = Date.now() + msPerMinute * expiryMins;

  const normalizedUsername = String(username || '').trim().toLowerCase();
  const now = Date.now();
  const existing = pendingCodes.get(normalizedUsername);
  if (existing && existing.expiresAt > now && existing.lastSentAt && now - existing.lastSentAt < 60000) {
    const remainingSeconds = Math.ceil((60000 - (now - existing.lastSentAt)) / 1000);
    const err = new Error(`認証コードを再送信するには、あと${remainingSeconds}秒お待ちください。`);
    err.status = 429;
    err.code = 'rate_limit_exceeded';
    throw err;
  }
  if (pendingCodes.has(normalizedUsername)) discardExpiredCodes();
  else makeRoomForPendingCode();
  const sessionToken = crypto.randomBytes(32).toString('base64url');
  pendingCodes.set(normalizedUsername, {
    code,
    expiresAt,
    sessionTokenHash: crypto.createHash('sha256').update(sessionToken).digest('hex'),
    lastSentAt: now,
  });

  return { code, sessionToken, expiresAt };
}

/**
 * HTMLエンティティデコード & タグ除去ヘルパー
 */
function decodeHtmlEntities(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

/**
 * タイムアウト付き fetch ヘルパー
 */
async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  // 本文の読み取りまで含めて打ち切るため、タイマーは消さない。
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  timeoutId.unref?.();
  return fetch(url, { ...options, signal: controller.signal });
}

/**
 * 入力されたユーザーが投稿した検証コードを Scratch のコメントから探す。
 * @param {string} username Scratchユーザー名
 * @param {string} code 検証コード
 * @returns {Promise<boolean>}
 */
async function verifyScratchComment(username, code) {
  if (!username || !code) return false;

  const targetUser = username.trim().toLowerCase();
  const targetCode = code.trim().toUpperCase();

  try {
    const projectCommentsUrl = `https://api.scratch.mit.edu/users/${PROJECT_OWNER_USERNAME}/projects/${TARGET_PROJECT_ID}/comments?limit=40&offset=0`;
    const res = await fetchWithTimeout(projectCommentsUrl);

    if (res.ok) {
      const comments = await readResponseJson(res, 1024 * 1024);
      if (Array.isArray(comments)) {
        const found = comments.some(c => {
          const author = (c.author?.username || '').trim().toLowerCase();
          const content = (c.content || '').trim().toUpperCase();
          return author === targetUser && content.includes(targetCode);
        });

        if (found) {
          console.log(`[scratchVerifier] コード検証成功 (Project REST API): user=${username}`);
          return true;
        }
      }
    }
  } catch (err) {
    console.warn('[scratchVerifier] Project REST API fetch warning:', err.message);
  }

  try {
    const profileCommentsUrl = `https://scratch.mit.edu/site-api/comments/user/${encodeURIComponent(username)}/?cache=${Date.now()}`;
    const res = await fetchWithTimeout(profileCommentsUrl);

    if (res.ok) {
      const html = await readResponseText(res, 2 * 1024 * 1024);
      const commentRegex = /<a[^>]*data-comment-user="([^"]+)"[^>]*>[\s\S]*?<div class="content">([\s\S]*?)<\/div>/gmi;
      let match;

      while ((match = commentRegex.exec(html)) !== null) {
        const commentUser = (match[1] || '').trim().toLowerCase();
        const rawContent = match[2] || '';
        const decodedContent = decodeHtmlEntities(rawContent).toUpperCase();

        if (commentUser === targetUser && decodedContent.includes(targetCode)) {
          console.log(`[scratchVerifier] コード検証成功 (Profile Site API): user=${username}`);
          return true;
        }
      }
    }
  } catch (err) {
    console.warn('[scratchVerifier] Profile Site API fetch warning:', err.message);
  }

  try {
    const siteProjectCommentsUrl = `https://scratch.mit.edu/site-api/comments/project/${TARGET_PROJECT_ID}/?cache=${Date.now()}`;
    const res = await fetchWithTimeout(siteProjectCommentsUrl);

    if (res.ok) {
      const html = await readResponseText(res, 2 * 1024 * 1024);
      const commentRegex = /<a[^>]*data-comment-user="([^"]+)"[^>]*>[\s\S]*?<div class="content">([\s\S]*?)<\/div>/gmi;
      let match;

      while ((match = commentRegex.exec(html)) !== null) {
        const commentUser = (match[1] || '').trim().toLowerCase();
        const rawContent = match[2] || '';
        const decodedContent = decodeHtmlEntities(rawContent).toUpperCase();

        if (commentUser === targetUser && decodedContent.includes(targetCode)) {
          console.log(`[scratchVerifier] コード検証成功 (Project Site API): user=${username}`);
          return true;
        }
      }
    }
  } catch (err) {
    console.warn('[scratchVerifier] Project Site API fetch warning:', err.message);
  }

  console.warn(`[scratchVerifier] コードが見つかりませんでした: user=${username}, code=${code}`);
  return false;
}

/**
 * 発行済みコードの有効期限と一致を確認する。ここではコードを消費しない。
 */
function checkVerificationCode(username, code, sessionToken) {
  const normalizedUsername = String(username || '').trim().toLowerCase();
  const record = pendingCodes.get(normalizedUsername);
  if (!record) {
    return { success: false, reason: 'コードが見つかりません。再度「コードを取得」してください。' };
  }
  if (record.expiresAt < Date.now()) {
    pendingCodes.delete(normalizedUsername);
    return { success: false, reason: 'コードの有効期限が切れています。再度コードを取得してください。' };
  }
  const sessionTokenHash = crypto.createHash('sha256').update(String(sessionToken || '')).digest('hex');
  if (!sessionToken || !matchesSecret(record.sessionTokenHash, sessionTokenHash)) {
    return { success: false, reason: '認証セッションが無効です。最初からやり直してください。' };
  }

  const cleanInputCode = String(code || '').trim().toUpperCase();
  if (!matchesSecret(record.code.toUpperCase(), cleanInputCode)) {
    return { success: false, reason: '入力されたコードが一致しません。' };
  }

  return { success: true, code: cleanInputCode };
}

/**
 * Scratch上のコメントを確認する。確認失敗時も、コードは有効期限まで保持する。
 */
async function verifyPendingCode(username, code, sessionToken) {
  const codeResult = checkVerificationCode(username, code, sessionToken);
  if (!codeResult.success) return codeResult;

  const isVerified = await verifyScratchComment(username, codeResult.code);
  if (!isVerified) {
    return {
      success: false,
      reason: 'Scratchの指定プロジェクトまたはプロフィールコメントにコードが見つかりませんでした。コメントした直後の場合は数秒置いて再度お試しください。'
    };
  }

  return { success: true };
}

/**
 * 認証完了後にだけコードを消費する。別のリクエストで先に消費・更新された場合も防ぐ。
 */
function consumeVerificationCode(username, code, sessionToken) {
  const codeResult = checkVerificationCode(username, code, sessionToken);
  if (!codeResult.success) return codeResult;

  pendingCodes.delete(String(username || '').trim().toLowerCase());
  return { success: true };
}

async function checkAndConsumeCode(username, code, sessionToken) {
  const verification = await verifyPendingCode(username, code, sessionToken);
  if (!verification.success) return verification;
  const consumption = consumeVerificationCode(username, code, sessionToken);
  if (!consumption.success) return consumption;
  return { success: true };
}

module.exports = {
  generateVerificationCode,
  checkVerificationCode,
  verifyPendingCode,
  consumeVerificationCode,
  checkAndConsumeCode,
  verifyScratchComment,
};
