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

test('revalidateGroupStreamSubscriptions は参加状態を失った接続のグループ購読だけを外す', async () => {
  const manager = new ConnectionManager();
  const activeSocket = fakeSocket();
  const bannedSocket = fakeSocket();
  const leftSocket = fakeSocket();
  manager.register(11, activeSocket);
  manager.register(12, bannedSocket);
  manager.register(13, leftSocket);
  manager.subscribeTimeline(11, activeSocket, 'group:g1');
  manager.subscribeTimeline(12, bannedSocket, 'group:g1');
  manager.subscribeTimeline(13, leftSocket, 'group:g1');
  const statuses = new Map([[11, 'active'], [12, 'banned'], [13, 'pending']]);
  const dbAdapter = {
    async getGroupMembership(groupId, userId) {
      assert.equal(groupId, 'g1');
      const status = statuses.get(userId);
      return status ? { status } : null;
    },
  };

  const removed = await manager.revalidateGroupStreamSubscriptions('g1', dbAdapter);
  assert.equal(removed, 2);

  const delivered = manager.publishPostToGroupStream('g1', 99, { id: 42 });
  assert.equal(delivered, 1);
  assert.equal(activeSocket.sent.length, 1);
  assert.equal(bannedSocket.sent.length, 0);
  assert.equal(leftSocket.sent.length, 0);
});

test('revalidateGroupStreamSubscriptions はグループが消えた場合に全員の購読を外す', async () => {
  const manager = new ConnectionManager();
  const socket = fakeSocket();
  manager.register(11, socket);
  manager.subscribeTimeline(11, socket, 'group:g1');
  const dbAdapter = { async getGroupMembership() { return null; } };

  const removed = await manager.revalidateGroupStreamSubscriptions('g1', dbAdapter);
  assert.equal(removed, 1);
  assert.equal(manager.publishPostToGroupStream('g1', 99, { id: 42 }), 0);
  assert.equal(socket.sent.length, 0);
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
