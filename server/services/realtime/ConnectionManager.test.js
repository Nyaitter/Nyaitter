'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const ConnectionManager = require('./ConnectionManager');

function fakeSocket() {
  return {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    send(message) { this.sent.push(message); },
    terminate() {},
  };
}

test('broadcastToSpace はメンバーが200人を超えても全員へ配信する', async () => {
  const manager = new ConnectionManager();
  const memberCount = 250;
  const members = Array.from({ length: memberCount }, (_, i) => ({ userId: i + 1 }));
  const sockets = new Map();
  for (const member of members) {
    const socket = fakeSocket();
    sockets.set(member.userId, socket);
    manager.register(member.userId, socket);
  }
  const dbAdapter = {
    async listSpaceMembers(spaceId, { limit = 100, offset = 0 } = {}) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 200));
      return members.slice(offset, offset + safeLimit);
    },
  };
  const delivered = await manager.broadcastToSpace('space-1', dbAdapter, { type: 'space_member_left' });
  assert.equal(delivered, memberCount);
  for (const member of members) {
    assert.equal(sockets.get(member.userId).sent.length, 1);
  }
});

test('unregister は残っている接続のスペース購読を消さず、最後の切断で消す', () => {
  const manager = new ConnectionManager();
  const socketA = fakeSocket();
  const socketB = fakeSocket();
  manager.register(7, socketA);
  manager.register(7, socketB);
  manager.subscribeToSpace(7, 'space-1');

  manager.unregister(7, socketA);
  assert.deepEqual([...(manager.spaceSubscriptionsByUser.get(7) || [])], ['space-1']);

  manager.unregister(7, socketB);
  assert.equal(manager.spaceSubscriptionsByUser.has(7), false);
});

test('unregister で空になったボイスロスターはエントリごと消える', () => {
  const manager = new ConnectionManager();
  const socket = fakeSocket();
  manager.register(7, socket);
  manager.joinSpaceVoice(7, 'space-1', 'ch-1', socket);
  assert.equal(manager.spaceVoiceRosters.has('space-1:ch-1'), true);
  manager.unregister(7, socket);
  assert.equal(manager.spaceVoiceRosters.has('space-1:ch-1'), false);
});
