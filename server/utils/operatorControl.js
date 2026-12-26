'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { writeSnapshot, readSnapshot } = require('../services/DataMigrationService');
const modLog = require('../services/ModLogService');
const { operatorRewardBadge } = require('../services/OperatorRewardBadges');
const { invalidateUserBriefCache } = require('./serialize');
const timelineCacheManager = require('./TimelineCacheManager');

const MAX_COMMAND_BYTES = 8 * 1024;

function getOperatorSocketPath() {
  if (process.env.NYAITTER_OPERATOR_SOCKET) {
    return process.env.NYAITTER_OPERATOR_SOCKET;
  }

  if (process.platform === 'win32') {
    return '\\\\.\\pipe\\nyaitter-operator';
  }

  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return path.join(os.tmpdir(), `nyaitter-operator-${uid}`, 'operator.sock');
}

// ソケット置き場は所有者だけが入れるディレクトリにする。
async function ensureOperatorSocketDir(socketPath) {
  if (process.platform === 'win32') return;
  const dir = path.dirname(path.resolve(socketPath));
  const usingDefault = !process.env.NYAITTER_OPERATOR_SOCKET;
  try {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const stat = await fs.promises.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Operator socket directory is not a directory');
  }
  if (usingDefault) {
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw new Error('Operator socket directory is owned by another user');
    }
    await fs.promises.chmod(dir, 0o700);
  }
}

function operatorDataDir() {
  return path.resolve(process.env.NYAITTER_OPERATOR_DATA_DIR
    || path.join(__dirname, '..', 'data', 'operator'));
}

// export と import は専用ディレクトリの中だけを扱う。
async function resolveOperatorDataPath(filePath, { mustExist = false } = {}) {
  const base = operatorDataDir();
  await fs.promises.mkdir(base, { recursive: true, mode: 0o700 });
  const baseReal = await fs.promises.realpath(base);
  const target = path.resolve(baseReal, String(filePath || ''));
  if (target === baseReal || !target.startsWith(`${baseReal}${path.sep}`)) {
    return null;
  }
  const relativeParts = path.relative(baseReal, target).split(path.sep);
  let current = baseReal;
  for (const part of relativeParts.slice(0, -1)) {
    current = path.join(current, part);
    try {
      const stat = await fs.promises.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await fs.promises.mkdir(current, { mode: 0o700 });
    }
  }
  try {
    const stat = await fs.promises.lstat(target);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
  } catch (error) {
    if (error.code !== 'ENOENT' || mustExist) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  return target;
}

function parseUserId(value) {
  const normalized = String(value ?? '').replace(/^#/, '');
  if (!/^\d+$/.test(normalized)) return null;
  const userId = Number(normalized);
  if (!Number.isSafeInteger(userId) || userId < 0) return null;
  return userId;
}

function writeResponse(socket, payload) {
  socket.end(`${JSON.stringify(payload)}\n`);
}

function createCommandHandler({ dbAdapter, shutdown, getStatus, managers = {}, signupInvites }) {
  return async (command) => {
    if (!command || typeof command !== 'object' || Array.isArray(command)) {
      return { ok: false, error: 'Invalid operator command' };
    }

    // ── ステータス ──────────────────────────────────────────────────────────
    if (command.action === 'status' || command.action === 'get-server-status') {
      return { ok: true, status: { ...getStatus(), modLog: modLog.health() } };
    }

    // ── ユーザー / 管理者 ──────────────────────────────────────────────────
    if (command.action === 'get-admins') {
      try {
        const admins = typeof dbAdapter.getUsersByFlag === 'function'
          ? await dbAdapter.getUsersByFlag('admin')
          : [];
        return { ok: true, admins };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    if (command.action === 'list-operator-users') {
      if (!['admin', 'verify'].includes(command.field)) return { ok: false, error: 'Invalid field' };
      const users = typeof dbAdapter.getUsersByFlag === 'function'
        ? await dbAdapter.getUsersByFlag(command.field)
        : [];
      return { ok: true, users: users.map((user) => ({
        id: Number(user.id), name: user.name, scid: user.scid,
        ...(command.field === 'admin' ? { requests: user.admin_request_excluded ? '対象外' : '対象' } : {}),
      })) };
    }

    if (command.action === 'set-admin-request-exclusion') {
      const userId = parseUserId(command.userId);
      if (userId == null || typeof command.excluded !== 'boolean') {
        return { ok: false, error: 'Invalid userId or excluded value' };
      }
      const updated = await modLog.operation(dbAdapter, 'operator', null, command.excluded ? 'exclude_admin_requests' : 'include_admin_requests', 'user', userId, () => dbAdapter.setAdminRequestExcluded(userId, command.excluded), 'failure');
      if (!updated) return { ok: false, error: `Admin #${userId} was not found` };
      return { ok: true, user: { id: Number(updated.id), excluded: Boolean(updated.admin_request_excluded) } };
    }

    if (command.action === 'create-signup-invite') {
      const { issueSignupInvite } = require('../services/auth/SignupInviteIssuance');
      try {
        return { ok: true, ...await issueSignupInvite(dbAdapter, signupInvites, null) };
      } catch (error) {
        return { ok: false, error: error?.code === 'invite_issuance_disabled'
          ? error.code : 'invite_issuance_unavailable' };
      }
    }

    if (command.action === 'reward-badge') {
      const result = await operatorRewardBadge(dbAdapter, command);
      if (result.ok && result.changed && result.applied) {
        invalidateUserBriefCache(result.userId);
        timelineCacheManager.invalidateAuthorEntries(result.userId);
      }
      return result;
    }

    if (command.action === 'set-verify') {
      const userId = parseUserId(command.userId);
      if (userId == null || typeof command.verify !== 'boolean') {
        return { ok: false, error: 'set-verify requires a valid userId and boolean verify value' };
      }
      let existing;
      try { existing = await dbAdapter.getUserById(userId); } catch (error) {
        await modLog.record(dbAdapter, 'operator', null, command.verify ? 'verify_user' : 'unverify_user', 'user', userId, 'failure');
        throw error;
      }
      if (!existing) {
        await modLog.record(dbAdapter, 'operator', null, command.verify ? 'verify_user' : 'unverify_user', 'user', userId, 'failure');
        return { ok: false, error: `User #${userId} was not found` };
      }
      const updated = await modLog.operation(dbAdapter, 'operator', null, command.verify ? 'verify_user' : 'unverify_user', 'user', userId, () => dbAdapter.updateUserProfile(userId, { verify: command.verify }), 'failure');
      if (!updated) return { ok: false, error: `Unable to update user #${userId}` };
      invalidateUserBriefCache(userId);
      timelineCacheManager.updatePostAuthor(userId, { verify: updated.verify === true });
      return { ok: true, user: { id: Number(updated.id), verify: updated.verify === true } };
    }

    if (command.action === 'search-users') {
      try {
        const q = String(command.query || '').trim();
        const limit = Number(command.limit) || 20;
        let users = [];

        const numId = Number(q.replace(/^#/, ''));
        if (Number.isInteger(numId) && numId > 0) {
          const user = await dbAdapter.getUserById(numId);
          if (user) users = [user];
        } else if (typeof dbAdapter.getUserByScid === 'function') {
          const user = await dbAdapter.getUserByScid(q);
          if (user) users = [user];
        }

        if (users.length === 0 && typeof dbAdapter.searchUsers === 'function') {
          users = await dbAdapter.searchUsers({ query: q, limit });
        }

        return { ok: true, users };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    if (command.action === 'get-user') {
      try {
        const userId = parseUserId(command.userId);
        if (userId == null) return { ok: false, error: 'Invalid userId' };
        const user = await dbAdapter.getUserById(userId);
        return { ok: true, user: user || null };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    if (command.action === 'set-admin') {
      const userId = parseUserId(command.userId);
      if (userId == null || typeof command.admin !== 'boolean') {
        return { ok: false, error: 'set-admin requires a valid userId and boolean admin value' };
      }
      let existing;
      try { existing = await dbAdapter.getUserById(userId); } catch (error) {
        await modLog.record(dbAdapter, 'operator', null, command.admin ? 'grant_admin' : 'revoke_admin', 'user', userId, 'failure');
        throw error;
      }
      if (!existing) {
        await modLog.record(dbAdapter, 'operator', null, command.admin ? 'grant_admin' : 'revoke_admin', 'user', userId, 'failure');
        return { ok: false, error: `User #${userId} was not found` };
      }

      const updated = await modLog.operation(dbAdapter, 'operator', null, command.admin ? 'grant_admin' : 'revoke_admin', 'user', userId, () => dbAdapter.updateUserProfile(userId, { admin: command.admin }), 'failure');
      if (!updated) return { ok: false, error: `Unable to update user #${userId}` };
      invalidateUserBriefCache(userId);
      timelineCacheManager.updatePostAuthor(userId, { admin: updated.admin === true });
      return {
        ok: true,
        user: {
          id: Number(updated.id),
          admin: updated.admin === true,
        },
      };
    }

    if (command.action === 'get-trust-rank') {
      const userId = parseUserId(command.userId);
      if (userId == null) {
        return { ok: false, error: 'get-trust-rank requires a valid userId' };
      }
      const existing = await dbAdapter.getUserById(userId);
      if (!existing) return { ok: false, error: `User #${userId} was not found` };
      const { getTrustRank } = require('../services/ReputationService');
      const result = await getTrustRank(dbAdapter, userId);
      return { ok: true, user: { id: userId, rank: result.rank, score: result.score } };
    }

    if (command.action === 'set-trust-rank') {
      const userId = parseUserId(command.userId);
      if (userId == null || typeof command.rank !== 'string' || !command.rank) {
        return { ok: false, error: 'set-trust-rank requires a valid userId and rank' };
      }
      let existing;
      try { existing = await dbAdapter.getUserById(userId); } catch (error) {
        await modLog.record(dbAdapter, 'operator', null, 'set_trust_rank', 'user', userId, 'failure');
        throw error;
      }
      if (!existing) {
        await modLog.record(dbAdapter, 'operator', null, 'set_trust_rank', 'user', userId, 'failure');
        return { ok: false, error: `User #${userId} was not found` };
      }
      const { setTrustRank } = require('../services/ReputationService');
      try {
        const result = await modLog.operation(dbAdapter, 'operator', null, 'set_trust_rank', 'user', userId, () => setTrustRank(dbAdapter, userId, command.rank, command.position), 'failure');
        return {
          ok: true,
          user: {
            id: userId,
            rank: result.rank,
            score: result.score,
            previousRank: result.previousRank,
            previousScore: result.previousScore,
            changed: result.changed,
          },
        };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    }

    // ── セキュリティ ───────────────────────────────────────────────────────
    if (command.action === 'get-security-events') {
      if (!managers.securityManager) return { ok: false, error: 'SecurityManager not available' };
      try {
        const result = managers.securityManager.getSecurityEvents(command.filters || {});
        return { ok: true, ...result };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    if (command.action === 'get-access-logs') {
      if (!managers.securityManager) return { ok: false, error: 'SecurityManager not available' };
      try {
        const logs = managers.securityManager.getRecentAccessLogs(command.filters || {});
        return { ok: true, logs: Array.isArray(logs) ? logs : logs?.logs || [] };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    // ── 通知 / 承認 ────────────────────────────────────────────────────────
    if (command.action === 'get-notifications') {
      if (!managers.notificationManager) return { ok: false, error: 'NotificationManager not available' };
      try {
        const notifications = managers.notificationManager.getNotifications(command.limit || 50);
        return { ok: true, notifications };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    if (command.action === 'get-approvals') {
      if (!managers.approvalManager) return { ok: false, error: 'ApprovalManager not available' };
      try {
        const requests = managers.approvalManager.getPendingRequests
          ? managers.approvalManager.getPendingRequests()
          : [];
        return { ok: true, requests };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    if (command.action === 'approve-request') {
      if (!managers.approvalManager) return { ok: false, error: 'ApprovalManager not available' };
      try {
        const result = managers.approvalManager.approveRequest(command.requestId, command.user);
        return { ok: true, ...result };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    if (command.action === 'deny-request') {
      if (!managers.approvalManager) return { ok: false, error: 'ApprovalManager not available' };
      try {
        const result = managers.approvalManager.denyRequest(command.requestId, command.user);
        return { ok: true, ...result };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    // ── 監査ログ ───────────────────────────────────────────────────────────
    if (command.action === 'search-mod-logs') {
      try {
        const filters = require('../adapters/database/modLogs').normalizeFilters(command.filters || {});
        return { ok: true, ...await dbAdapter.searchModLogs(filters) };
      } catch (err) {
        return { ok: false, error: err instanceof TypeError || err instanceof RangeError ? 'Invalid mod log filters' : 'Mod log search failed' };
      }
    }

    if (command.action === 'get-audit-logs') {
      if (!managers.adminAuditFn) return { ok: false, error: 'Audit log provider not available' };
      try {
        const logs = managers.adminAuditFn();
        return { ok: true, logs };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    // ── 通知 ───────────────────────────────────────────────────────────────
    if (command.action === 'push-admin-notification') {
      if (!managers.pushNotificationService) return { ok: false, error: 'Push service not available' };
      const notification = command.notification || {};
      try {
        const admins = typeof dbAdapter.getUsersByFlag === 'function'
          ? await dbAdapter.getUsersByFlag('admin')
          : [];
        await Promise.all(admins.map((user) => managers.pushNotificationService.sendNotificationToUser(
          user.id,
          notification,
        )));
        return { ok: true, count: admins.length };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }

    // ── データ操作 ─────────────────────────────────────────────────────────
    if (command.action === 'export-data') {
      const filePath = typeof command.filePath === 'string' ? command.filePath : '';
      if (!filePath) return { ok: false, error: 'export-data requires filePath' };
      const targetPath = await resolveOperatorDataPath(filePath);
      if (!targetPath) return { ok: false, error: 'export-data filePath is outside the operator data directory' };
      const snapshot = await dbAdapter.exportDataSnapshot();
      const savedPath = await writeSnapshot(targetPath, snapshot);
      return { ok: true, filePath: savedPath };
    }

    if (command.action === 'import-data') {
      const filePath = typeof command.filePath === 'string' ? command.filePath : '';
      if (!filePath || command.replace !== true) {
        return { ok: false, error: 'import-data requires filePath and replace=true' };
      }
      const targetPath = await resolveOperatorDataPath(filePath, { mustExist: true });
      if (!targetPath) return { ok: false, error: 'import-data filePath is outside the operator data directory' };
      const snapshot = await readSnapshot(targetPath);
      const counts = await dbAdapter.importDataSnapshot(snapshot, { replace: true });
      return { ok: true, counts };
    }

    if (command.action === 'shutdown') {
      setImmediate(() => shutdown('operator-cli'));
      return { ok: true, stopping: true };
    }

    return { ok: false, error: `Unsupported operator action: ${String(command.action)}` };
  };
}

async function removeStaleSocket(socketPath) {
  if (process.platform === 'win32') {
    return;
  }

  if (!fs.existsSync(socketPath)) return;
  const existing = await fs.promises.lstat(socketPath);
  if (!existing.isSocket()) {
    throw new Error('Operator socket path is occupied by a non-socket file');
  }
  if (typeof process.getuid === 'function' && existing.uid !== process.getuid()) {
    throw new Error('Operator socket is owned by another user');
  }
  const state = await new Promise((resolve, reject) => {
    const probe = net.createConnection(socketPath);
    probe.once('connect', () => {
      probe.end(`${JSON.stringify({ action: 'status' })}\n`);
      probe.resume();
      resolve('active');
    });
    probe.once('end', () => probe.destroy());
    probe.once('error', error => {
      if (error.code === 'ENOENT') resolve('missing');
      else if (error.code === 'ECONNREFUSED') resolve('stale');
      else reject(error);
    });
    probe.setTimeout(1000, () => {
      probe.destroy();
      reject(new Error('Operator socket did not respond'));
    });
  });
  if (state === 'active') {
    const error = new Error('Operator socket is already in use; set NYAITTER_OPERATOR_SOCKET for another server');
    error.code = 'EADDRINUSE';
    throw error;
  }
  if (state === 'missing') return;
  try {
    await fs.promises.unlink(socketPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function startOperatorControlServer({ dbAdapter, shutdown, getStatus, managers = {}, signupInvites }) {
  const socketPath = getOperatorSocketPath();
  await ensureOperatorSocketDir(socketPath);
  await removeStaleSocket(socketPath);
  const handleCommand = createCommandHandler({ dbAdapter, shutdown, getStatus, managers, signupInvites });

  // クライアントは要求送信後に書込み側だけを閉じる。非同期操作の完了応答を返すため半閉接続を許可する。
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    socket.setEncoding('utf8');
    let input = '';
    let completed = false;

    const fail = (error) => {
      if (completed) return;
      completed = true;
      writeResponse(socket, { ok: false, error });
    };

    socket.on('data', (chunk) => {
      if (completed) return;
      input += chunk;
      if (Buffer.byteLength(input, 'utf8') > MAX_COMMAND_BYTES) {
        fail('Operator command is too large');
        return;
      }
      const newline = input.indexOf('\n');
      if (newline < 0) return;
      completed = true;
      let command;
      try {
        command = JSON.parse(input.slice(0, newline));
      } catch (_) {
        writeResponse(socket, { ok: false, error: 'Operator command must be JSON' });
        return;
      }
      Promise.resolve(handleCommand(command))
        .then((response) => writeResponse(socket, response))
        .catch((error) => {
          console.error('[operator-control] Command failed:', error);
          writeResponse(socket, { ok: false, error: 'Operator command failed' });
        });
    });

    socket.on('error', () => {});
  });

  const previousUmask = process.platform === 'win32' ? null : process.umask(0o077);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ path: socketPath, readableAll: false, writableAll: false }, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } finally {
    if (previousUmask !== null) process.umask(previousUmask);
  }

  if (process.platform !== 'win32') {
    await fs.promises.chmod(socketPath, 0o600);
  }

  return {
    socketPath,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
      await removeStaleSocket(socketPath);
    },
  };
}

function requestOperatorCommand(command, { timeoutMs = 3000, socketPath = getOperatorSocketPath() } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let response = '';
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error('Operator command timed out'));
    }, timeoutMs);

    const finish = (callback) => (value) => {
      clearTimeout(timeout);
      callback(value);
    };

    socket.setEncoding('utf8');
    socket.once('error', finish(reject));
    socket.on('data', (chunk) => { response += chunk; });
    socket.once('end', finish(() => {
      try {
        const payload = JSON.parse(response.trim());
        resolve(payload);
      } catch (_) {
        reject(new Error('Invalid response from operator control socket'));
      }
    }));
    socket.once('connect', () => socket.end(`${JSON.stringify(command)}\n`));
  });
}

module.exports = {
  createCommandHandler,
  getOperatorSocketPath,
  resolveOperatorDataPath,
  parseUserId,
  requestOperatorCommand,
  startOperatorControlServer,
};
