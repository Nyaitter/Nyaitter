'use strict';

const SYSTEM_USER_IDS = Object.freeze({ UNKNOWN_USER: -1 });
const SYSTEM_USERS = Object.freeze({
  [SYSTEM_USER_IDS.UNKNOWN_USER]: Object.freeze({ id: SYSTEM_USER_IDS.UNKNOWN_USER, name: 'Unknown_User', handle_id: 'Unknown_User', handle: '#-1', auth_provider: 'system' }),
});

function isOrdinaryUserId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0;
}

function isSystemUserId(value) {
  return Object.hasOwn(SYSTEM_USERS, Number(value));
}

function isUserId(value) {
  return isOrdinaryUserId(value) || isSystemUserId(value);
}

function parseUserId(value) {
  const raw = String(value ?? '').trim();
  return /^-?\d+$/.test(raw) && isUserId(raw) ? Number(raw) : null;
}

function assertOrdinaryUserId(value) {
  if (!isOrdinaryUserId(value)) throw Object.assign(new Error('Invalid account ID'), {statusCode: 400});
  return Number(value);
}

function shouldImportUserRow(row) {
  if (isOrdinaryUserId(row?.id) && row.auth_provider !== 'system') return true;
  const expected = SYSTEM_USERS[Number(row?.id)];
  if (expected && row.name === expected.name && row.handle_id === expected.handle_id
      && row.auth_provider === expected.auth_provider && !row.admin && !row.verify
      && row.scid == null && row.external_id == null && row.uuid == null && row.nyaitter_address == null) return false;
  throw new Error('Invalid reserved account in user snapshot');
}

module.exports = { shouldImportUserRow, SYSTEM_USER_IDS, SYSTEM_USERS, isOrdinaryUserId, isSystemUserId, isUserId, parseUserId, assertOrdinaryUserId };
