'use strict';

const MAX_STATE_BYTES = 1024 * 1024;
const MAX_MANUAL_DRAFTS = 200;

function emptyState() { return { full: null, quick: null, manual: [] }; }
function emptyDraftRecord() { return { revision: 0, state: emptyState() }; }
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function validShape(value, required, optional = []) {
  return isRecord(value) && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}
function string(value, max, nonempty = false) {
  return typeof value === 'string' && value.length <= max && (!nonempty || value.length > 0);
}
function safeId(value) { return string(value, 128, true) && !/[\u0000-\u001f\u007f]/.test(value); }
function dateOrNull(value) {
  return value === null || (string(value, 40, true) && /^\d{4}-\d{2}-\d{2}T/.test(value)
    && Number.isFinite(Date.parse(value)));
}
function validRevision(value) {
  return Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER;
}
function validUserId(value) {
  return Number.isInteger(value) && value > 0 && value <= 2147483647;
}
function isDraftAttachmentKey(value) {
  return typeof value === 'string' && /^attachments\/[1-9]\d*\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}
function validAttachmentKey(value, postingUserId) {
  return validUserId(postingUserId) && isDraftAttachmentKey(value)
    && value.startsWith('attachments/' + postingUserId + '/');
}
function validFile(file, postingUserId) {
  return validShape(file, ['id', 'key', 'name', 'type', 'mask'], ['width', 'height'])
    && safeId(file.id) && validAttachmentKey(file.key, postingUserId)
    && string(file.name, 1024, true) && string(file.type, 255)
    && !/[\u0000-\u001f\u007f]/.test(file.type)
    && typeof file.mask === 'boolean'
    && ['width', 'height'].every(key => !Object.hasOwn(file, key)
      || (Number.isSafeInteger(file[key]) && file[key] > 0 && file[key] <= 2147483647));
}
function validPoll(poll, maxOptions) {
  return validShape(poll, ['id', 'title', 'options', 'allow_multiple', 'allow_other', 'show_results_before_voting', 'expires_at'])
    && safeId(poll.id) && string(poll.title, 4096)
    && Array.isArray(poll.options) && poll.options.length >= 2 && poll.options.length <= maxOptions
    && poll.options.every(option => string(option, 4096))
    && ['allow_multiple', 'allow_other', 'show_results_before_voting'].every(key => typeof poll[key] === 'boolean')
    && dateOrNull(poll.expires_at);
}
function validSettings(settings) {
  return validShape(settings, ['lock', 'mask', 'maskReason', 'announcement', 'group', 'replyControl', 'scheduledAt'])
    && ['lock', 'mask', 'announcement'].every(key => typeof settings[key] === 'boolean')
    && string(settings.maskReason, 8192)
    && (settings.group === null || (validShape(settings.group, ['id', 'name'])
      && typeof settings.group.id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(settings.group.id)
      && string(settings.group.name, 100, true)))
    && ['everyone', 'following', 'mentioned'].includes(settings.replyControl)
    && dateOrNull(settings.scheduledAt);
}
function validDraft(draft, postingUserId, limits, manual) {
  return validShape(draft, ['content', 'files', 'polls', ...(manual ? ['id', 'savedAt'] : [])],
    [...(manual ? [] : ['id', 'savedAt']), 'settings'])
    && string(draft.content, 65536)
    && (!Object.hasOwn(draft, 'id') || safeId(draft.id))
    && (!Object.hasOwn(draft, 'savedAt') || (Number.isSafeInteger(draft.savedAt) && draft.savedAt >= 0))
    && (!Object.hasOwn(draft, 'settings') || validSettings(draft.settings))
    && Array.isArray(draft.files) && Array.isArray(draft.polls)
    && draft.files.length + draft.polls.length <= limits.postAttachmentsPerPost
    && draft.files.every(file => validFile(file, postingUserId))
    && draft.polls.every(poll => validPoll(poll, limits.pollMaxOptions))
    && new Set([...draft.files, ...draft.polls].map(item => item.id)).size === draft.files.length + draft.polls.length;
}

function validateDraftState(state, postingUserId, limits = { postAttachmentsPerPost: 50, pollMaxOptions: 50 }) {
  if (!validShape(state, ['full', 'quick', 'manual']) || !Array.isArray(state.manual)
    || state.manual.length > MAX_MANUAL_DRAFTS) return false;
  if (![state.full, state.quick].every(draft => draft === null || validDraft(draft, postingUserId, limits, false))
    || !state.manual.every(draft => validDraft(draft, postingUserId, limits, true))
    || new Set(state.manual.map(draft => draft.id)).size !== state.manual.length) return false;
  return new TextEncoder().encode(JSON.stringify(state)).byteLength <= MAX_STATE_BYTES;
}
function draftAttachmentKeys(state) {
  return [...new Set([state?.full, state?.quick, ...(state?.manual || [])]
    .flatMap(draft => (draft?.files || []).map(file => file.key)))];
}

module.exports = {
  emptyState, emptyDraftRecord, validRevision, validUserId, isDraftAttachmentKey, validAttachmentKey, validateDraftState, draftAttachmentKeys,
};
