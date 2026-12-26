'use strict';

const api = require('../utils/ApiRegistry');
const config = require('../config');
const { requireAuth } = require('../middleware/auth');
const { isImposterRequest } = require('../services/ImposterService');
const {
  signupInviteIssuanceError,
  issueSignupInvite,
} = require('../services/auth/SignupInviteIssuance');

const issueErrors = {
  invite_issue_forbidden: '招待コードを発行する権限がありません。',
  invite_issuance_disabled: '招待制が無効です。',
  invite_issue_limit: '24時間の招待コード発行上限に達しました。',
  invite_issuance_unavailable: '招待コードを発行できませんでした。',
};

function sendIssueError(res, status, code, extra) {
  return res.status(status).json({ code, error: issueErrors[code], ...extra });
}

const router = api.createRouter({
  tag: 'auth',
  basePath: '/signup-invites',
  description: '登録用の招待コード API',
});

router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

function requireIssuerSession(req, res, next) {
  if (req.user?.tokenType !== 'session' || !req.user.sessionTokenHash
      || isImposterRequest(req) || req.get('x-as-user-id') !== undefined) {
    return sendIssueError(res, 403, 'invite_issue_forbidden');
  }
  return next();
}

function canIssue(user) {
  const account = user?.visibilityUser;
  return Number.isSafeInteger(user?.id) && user.id >= 0
    && (account?.admin === true || account?.verify === true);
}

router.get({
  path: '/',
  summary: '自分が招待コードを発行できるか確認',
  auth: 'session',
}, requireAuth, requireIssuerSession, (req, res) => {
  const unavailable = signupInviteIssuanceError(req.app.locals.dbAdapter, config.auth.signupInvites);
  return res.json({ canIssue: !unavailable && canIssue(req.user) });
});

router.post({
  path: '/',
  summary: '登録用の招待コードを発行',
  auth: 'session',
  responses: {
    201: { description: '招待コードと有効期限' },
    403: { description: '発行権限がない、または招待制が無効' },
    429: { description: '発行上限に達した' },
    503: { description: '招待コードの発行は現在利用できない' },
  },
}, requireAuth, requireIssuerSession, async (req, res) => {
  if (!canIssue(req.user)) return sendIssueError(res, 403, 'invite_issue_forbidden');
  try {
    const result = await issueSignupInvite(req.app.locals.dbAdapter, config.auth.signupInvites, req.user.id);
    return res.status(201).json(result);
  } catch (error) {
    const code = error?.code;
    if (code === 'invite_issue_limit') {
      const retryAfterSeconds = error.retryAfterSeconds;
      if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
        const seconds = Math.ceil(retryAfterSeconds);
        res.set('Retry-After', String(seconds));
        return sendIssueError(res, 429, code, { retryAfterSeconds: seconds });
      }
      return sendIssueError(res, 429, code);
    }
    if (code === 'invite_issue_forbidden' || code === 'invite_issuance_disabled') {
      return sendIssueError(res, 403, code);
    }
    return sendIssueError(res, 503, 'invite_issuance_unavailable');
  }
});

module.exports = router;
