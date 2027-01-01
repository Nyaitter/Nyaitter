'use strict';

const { emptyDraftRecord, draftAttachmentKeys, isDraftAttachmentKey } = require('../../utils/postDrafts');

function installMemory(Adapter) {
  Adapter.prototype.getPostDrafts = async function(viewerId, postingUserId) {
    return structuredClone(this.postDrafts.get(viewerId + ':' + postingUserId)?.record ?? emptyDraftRecord());
  };
  Adapter.prototype.compareAndSetPostDrafts = async function(viewerId, postingUserId, baseRevision, state) {
    const key = viewerId + ':' + postingUserId;
    const existing = this.postDrafts.get(key)?.record ?? emptyDraftRecord();
    if (existing.revision !== baseRevision) return { applied: false, ...structuredClone(existing) };
    if (!this.users.has(viewerId) || !this.users.has(postingUserId)) {
      throw Object.assign(new Error('Account unavailable'), { statusCode: 403 });
    }
    this.attachmentCleanup.check({ attachments: draftAttachmentKeys(state).map(key => ({ key })) });
    const record = { revision: baseRevision + 1, state: structuredClone(state) };
    this.postDrafts.set(key, { viewerId, postingUserId, record });
    return { applied: true, ...structuredClone(record) };
  };
  Adapter.prototype.hasPostDraftAttachmentKeysSync = function(keys) {
    const wanted = new Set(keys);
    for (const { record } of this.postDrafts.values()) {
      if (draftAttachmentKeys(record.state).some(key => wanted.has(key))) return true;
    }
    return false;
  };
  Adapter.prototype.hasPostDraftAttachmentKeys = async function(keys) {
    return this.hasPostDraftAttachmentKeysSync(keys);
  };
  Adapter.prototype.claimPostDraftAttachmentDeletion = async function(keys) {
    keys = [...new Set(keys.filter(isDraftAttachmentKey))];
    const states = this.attachmentCleanup.states;
    if (this.hasPostDraftAttachmentKeysSync(keys) || keys.some(key =>
      ['writing', 'removing'].includes(states.get(key)))) return null;
    for (const key of keys) states.set(key, 'removing');
    return keys;
  };
  Adapter.prototype.finishPostDraftAttachmentDeletion = async function(claim, succeeded) {
    for (const key of claim) {
      if (this.attachmentCleanup.states.get(key) === 'removing') {
        this.attachmentCleanup.states.set(key, succeeded ? 'removed' : 'retry');
      }
    }
  };
}

module.exports = { installMemory };
