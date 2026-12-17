'use strict';

function githubPrimary(user, actor) {
  return user?.auth_provider === 'github'
    && String(user.external_id ?? '') === String(actor);
}

function githubLoginAssociation(profile, user, actor) {
  return profile?.githubLogin === true || githubPrimary(user, actor);
}

function githubApplicationAssociation(profile) {
  // 旧版のリンクはバッジ用として引き継ぐ。新規ログイン専用リンクとは区別する。
  return profile?.githubApplication !== false;
}

module.exports = { githubPrimary, githubLoginAssociation, githubApplicationAssociation };
