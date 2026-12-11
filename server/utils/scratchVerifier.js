const crypto = require('crypto');
const config = require('../config');
const { readResponseJson, readResponseText } = require('./boundedResponse');

const scratchConfig = config.auth?.methods?.scratch || {};
const TARGET_PROJECT_ID = process.env.SCRATCH_PROJECT_ID || scratchConfig.verificationProjectId || '';
const PROJECT_OWNER_USERNAME = process.env.SCRATCH_PROJECT_OWNER || scratchConfig.verificationProjectOwner || '';

// メモリ上に保存する一時的なコード
// (code -> { code, expiresAt, sessionTokenHash })
const pendingCodes = new Map();
const MAX_PENDING_CODES = Math.max(
  1,
  Number(config.auth?.maxPendingVerificationCodes) || 1000,
);

function discardExpiredCodes(now = Date.now()) {
  for (const [code, value] of pendingCodes) {
    if (!value || value.expiresAt <= now) pendingCodes.delete(code);
  }
}

function makeRoomForPendingCode() {
  discardExpiredCodes();
  while (pendingCodes.size >= MAX_PENDING_CODES) {
    const oldestCode = pendingCodes.keys().next().value;
    if (oldestCode === undefined) break;
    pendingCodes.delete(oldestCode);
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
 * 検証コードを生成する。コードは発行時に渡す一時セッションに紐付ける。
 * @returns {{ code: string, sessionToken: string, expiresAt: number }}
 */
function generateVerificationCode() {
  const code = crypto.randomBytes(config.auth?.verificationCodeBytes || 4).toString('hex').toUpperCase();
  const msPerMinute = 1000 * 60;
  const expiryMins = config.auth?.verificationCodeExpiryMinutes || 10;
  const expiresAt = Date.now() + msPerMinute * expiryMins;

  if (pendingCodes.has(code)) discardExpiredCodes();
  else makeRoomForPendingCode();
  const sessionToken = crypto.randomBytes(32).toString('base64url');
  pendingCodes.set(code, {
    code,
    expiresAt,
    sessionTokenHash: crypto.createHash('sha256').update(sessionToken).digest('hex'),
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
 * 認証用プロジェクトのコメントから検証コードを探し、投稿者を返す。
 * @param {string} code 検証コード
 * @returns {Promise<string|null>} コメント投稿者の Scratch ユーザー名
 */
async function findScratchCodeAuthor(code) {
  if (!code || !TARGET_PROJECT_ID) return null;

  const targetCode = code.trim().toUpperCase();

  try {
    const projectCommentsUrl = `https://api.scratch.mit.edu/users/${PROJECT_OWNER_USERNAME}/projects/${TARGET_PROJECT_ID}/comments?limit=40&offset=0`;
    const res = await fetchWithTimeout(projectCommentsUrl);

    if (res.ok) {
      const comments = await readResponseJson(res, 1024 * 1024);
      if (Array.isArray(comments)) {
        const found = comments.find(c => {
          const content = (c.content || '').trim().toUpperCase();
          return c.author?.username && content.includes(targetCode);
        });
        if (found) {
          console.log(`[scratchVerifier] コード検証成功 (Project REST API): user=${found.author.username}`);
          return String(found.author.username);
        }
      }
    }
  } catch (err) {
    console.warn('[scratchVerifier] Project REST API fetch warning:', err.message);
  }

  try {
    const siteProjectCommentsUrl = `https://scratch.mit.edu/site-api/comments/project/${TARGET_PROJECT_ID}/?cache=${Date.now()}`;
    const res = await fetchWithTimeout(siteProjectCommentsUrl);

    if (res.ok) {
      const html = await readResponseText(res, 2 * 1024 * 1024);
      const commentRegex = /<a[^>]*data-comment-user="([^"]+)"[^>]*>[\s\S]*?<div class="content">([\s\S]*?)<\/div>/gmi;
      let match;

      while ((match = commentRegex.exec(html)) !== null) {
        const commentUser = (match[1] || '').trim();
        const decodedContent = decodeHtmlEntities(match[2] || '').toUpperCase();

        if (commentUser && decodedContent.includes(targetCode)) {
          console.log(`[scratchVerifier] コード検証成功 (Project Site API): user=${commentUser}`);
          return commentUser;
        }
      }
    }
  } catch (err) {
    console.warn('[scratchVerifier] Project Site API fetch warning:', err.message);
  }

  console.warn(`[scratchVerifier] コードが見つかりませんでした: code=${code}`);
  return null;
}

/**
 * 発行済みコードの有効期限と一致を確認する。ここではコードを消費しない。
 */
function checkVerificationCode(code, sessionToken) {
  const cleanInputCode = String(code || '').trim().toUpperCase();
  const record = pendingCodes.get(cleanInputCode);
  if (!record) {
    return { success: false, reason: 'コードが見つかりません。再度「コードを取得」してください。' };
  }
  if (record.expiresAt < Date.now()) {
    pendingCodes.delete(cleanInputCode);
    return { success: false, reason: 'コードの有効期限が切れています。再度コードを取得してください。' };
  }
  const sessionTokenHash = crypto.createHash('sha256').update(String(sessionToken || '')).digest('hex');
  if (!sessionToken || !matchesSecret(record.sessionTokenHash, sessionTokenHash)) {
    return { success: false, reason: '認証セッションが無効です。最初からやり直してください。' };
  }

  if (!matchesSecret(record.code.toUpperCase(), cleanInputCode)) {
    return { success: false, reason: '入力されたコードが一致しません。' };
  }

  return { success: true, code: cleanInputCode };
}

/**
 * 認証用プロジェクトのコメントを確認し、投稿者を Scratch ユーザー名として返す。
 * 確認失敗時も、コードは有効期限まで保持する。
 */
async function verifyPendingCode(code, sessionToken) {
  const codeResult = checkVerificationCode(code, sessionToken);
  if (!codeResult.success) return codeResult;

  const username = await findScratchCodeAuthor(codeResult.code);
  if (!username) {
    return {
      success: false,
      reason: 'Scratchの指定プロジェクトのコメントにコードが見つかりませんでした。コメントした直後の場合は数秒置いて再度お試しください。'
    };
  }

  return { success: true, username };
}

/**
 * 認証完了後にだけコードを消費する。別のリクエストで先に消費・更新された場合も防ぐ。
 */
function consumeVerificationCode(code, sessionToken) {
  const codeResult = checkVerificationCode(code, sessionToken);
  if (!codeResult.success) return codeResult;

  pendingCodes.delete(codeResult.code);
  return { success: true };
}

async function checkAndConsumeCode(code, sessionToken) {
  const verification = await verifyPendingCode(code, sessionToken);
  if (!verification.success) return verification;
  const consumption = consumeVerificationCode(code, sessionToken);
  if (!consumption.success) return consumption;
  return { success: true, username: verification.username };
}

module.exports = {
  generateVerificationCode,
  checkVerificationCode,
  verifyPendingCode,
  consumeVerificationCode,
  checkAndConsumeCode,
  findScratchCodeAuthor,
};
