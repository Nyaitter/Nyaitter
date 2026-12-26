'use strict';

const { trustRank } = require('./reputationPolicy');
const { reputation: policy } = require('../config');
const trustOrder = ['Trusted', 'Reliable', 'Credible', 'Neutral', 'Nuisance'];
const attachedRanks = new WeakMap();

function actualRanks(profile) {
  return { trust: trustRank(profile, policy) };
}

function displayOptions(actual) {
  const index = trustOrder.indexOf(actual.trust);
  return {
    trust: index >= 0 ? trustOrder.slice(index + 1) : [],
  };
}

function displayRanks(actual, overrides = {}) {
  const options = displayOptions(actual);
  return Object.fromEntries(Object.entries(actual).map(([key, rank]) => [key, options[key].includes(overrides?.[key]) ? overrides[key] : rank]));
}

function validateDisplaySettings(settings, actual) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return '設定はオブジェクトで指定してください';
  if (Object.hasOwn(settings, 'show_ranks') && typeof settings.show_ranks !== 'boolean') return 'ランク表示の設定は真偽値で指定してください';
  if (!Object.hasOwn(settings, 'display_ranks')) return null;
  const overrides = settings.display_ranks;
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return '表示ランクの指定が正しくありません';
  const options = displayOptions(actual);
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(options, key) || (value !== null && !options[key].includes(value))) return '表示ランクは現在より低いランクを指定してください';
  }
  return null;
}

function ownDisplaySettings(settings = {}, actual = null) {
  const overrides = settings.display_ranks;
  const options = actual ? displayOptions(actual) : { trust: trustOrder };
  return {
    ...(Object.hasOwn(settings, 'show_ranks') ? { show_ranks: settings.show_ranks === true } : {}),
    display_ranks: Object.fromEntries(Object.entries(options).map(([key, ranks]) => [key, ranks.includes(overrides?.[key]) ? overrides[key] : null])),
  };
}

async function attachDisplayRanks(db, users) {
  const records = (users || []).filter(user => user && Number.isSafeInteger(Number(user.id)) && Number(user.id) > 0);
  const ids = [...new Set(records.map(user => Number(user.id)))];
  if (!ids.length) return users;
  // 呼び出し側が DB から取得した行は settings を持つ。その場合は利用者の再取得を省き、プロフィールだけを取得する。
  if (typeof db.getReputationProfiles === 'function' && records.every(user => Object.hasOwn(user, 'settings'))) {
    const profiles = await db.getReputationProfiles(ids);
    for (const user of records) {
      const actual = actualRanks(profiles[Number(user.id)] || {});
      attachedRanks.set(user, { actual, display: displayRanks(actual, user.settings?.display_ranks) });
    }
    return users;
  }
  const context = await db.getReputationDisplayContext(ids);
  const currentUsers = new Map(context.users.filter(Boolean).map(user => [Number(user.id), user]));
  for (const user of records) {
    const current = currentUsers.get(Number(user.id));
    if (!current) { attachedRanks.delete(user); continue; }
    const actual = actualRanks(context.profiles[Number(user.id)] || {});
    attachedRanks.set(user, { actual, display: displayRanks(actual, current.settings?.display_ranks) });
  }
  return users;
}

function publicDisplayRanks(user) {
  return attachedRanks.get(user)?.display || null;
}

function ownDisplaySettingsForUser(user) {
  return ownDisplaySettings(user.settings, attachedRanks.get(user)?.actual);
}

module.exports = { ownDisplaySettingsForUser, actualRanks, displayRanks, displayOptions, validateDisplaySettings, ownDisplaySettings, attachDisplayRanks, publicDisplayRanks };
