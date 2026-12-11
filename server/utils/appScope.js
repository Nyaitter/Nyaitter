'use strict';

// 連携アプリのトークンは、ユーザーが承認したスコープの範囲でのみ使える。
// セッションと Bot トークンにはスコープの制限をかけない。
function hasAppScope(user, scopes) {
  if (user?.tokenType !== 'app') return true;
  const granted = Array.isArray(user.scopes) ? user.scopes : [];
  return granted.includes('*') || scopes.some((scope) => granted.includes(scope));
}

function requireAppScope(...scopes) {
  return (req, res, next) => {
    if (hasAppScope(req.user, scopes)) return next();
    return res.status(403).json({
      error: 'Insufficient scope',
      message: 'このアプリには必要な権限が許可されていません。',
    });
  };
}

// 対応するスコープが定義されていない操作は、連携アプリでは使えない。
function denyAppToken(req, res, next) {
  if (req.user?.tokenType !== 'app') return next();
  return res.status(403).json({
    error: 'Insufficient scope',
    message: 'このアプリには必要な権限が許可されていません。',
  });
}

module.exports = { hasAppScope, requireAppScope, denyAppToken };
