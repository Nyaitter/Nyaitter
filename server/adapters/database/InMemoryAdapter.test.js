'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('./InMemoryAdapter');

test('アカウントの添付キーは新しい添付でも古い添付でも集まる', async () => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'owner' });
  await db.createPost({
    userId: user.id,
    content: 'new',
    attachments: [{ id: 'fkxECsSAZAQ', key: `attachments/${user.id}/new.webp`, type: 'image' }],
  });
  await db.createPost({
    userId: user.id,
    content: 'old',
    attachments: [{ id: `attachments/${user.id}/old.webp`, type: 'image' }],
  });
  const keys = await db.getAccountAttachmentKeys(user.id);
  assert.deepEqual(
    [...keys].sort(),
    [`attachments/${user.id}/new.webp`, `attachments/${user.id}/old.webp`].sort(),
  );
});
