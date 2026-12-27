const {
  getVisibleDmUnreadCount,
} = require('../DmVisibilityService');
const InboxWakeups = require('./InboxWakeups');
const { buildAffinityProfile } = require('../../utils/recommendation');
const { hasRestrictedVisibility } = require('../../utils/postOptions');
const { canViewPost, canViewPostWithContext, createPostVisibilityContext, isPrivatePost } = require('../../utils/postVisibility');
const { findMuterIds } = require('../../utils/muteRelationship');
const { findBlockedTargetIds, hasBlockBetween } = require('../../utils/blockRelationship');
const { genreAffinityKeys } = require('../PostGenreService');
const { normalizeSpaceId } = require('../SpaceService');
const { normalizeGroupId } = require('../GroupService');

const FORYOU_RELEVANCE_TTL_MS = 60 * 1000;
const FORYOU_RELEVANCE_BATCH_SIZE = 8;
// 購読集合の上限。表示中ポストの購読（500件）と同じ水準で、
// 1接続・1ユーザーが積める購読先を区切る。
const MAX_TIMELINE_STREAMS_PER_SOCKET = 500;
const MAX_SPACE_SUBSCRIPTIONS_PER_USER = 500;

// 連携アプリの接続へ届けるイベントは、REST と同じスコープで区切る。
// 対応が分からないイベントはアプリ接続へ届けない。
const EVENT_SCOPES = [
  [/^dm_/, ['dm:read', 'read:dm']],
  [/^notification_/, ['notifications:read', 'read:notifications']],
  [/^connect[_:]/, ['connect:use']],
  [/^(space[_:]|call:)/, ['spaces:read', 'read:spaces', 'spaces:use', 'spaces:write', 'write:spaces']],
  [/^(timeline_|post_|poll_)/, ['posts:read', 'read:posts']],
];
const GROUP_STREAM_SCOPES = ['groups:read', 'read:groups'];

function requiredScopesForEvent(eventType) {
  if (typeof eventType !== 'string') return null;
  for (const [pattern, scopes] of EVENT_SCOPES) {
    if (pattern.test(eventType)) return scopes;
  }
  return null;
}

class ConnectionManager {
  constructor() {
    this.connectionsByUser = new Map();
    this.inboxWakeups = new InboxWakeups();
    // 生のセッショントークンを保持せず、Push購読に保存されている値と同じハッシュだけを紐付ける。
    this.sessionHashBySocket = new WeakMap();
    this.principalBySocket = new WeakMap(); // socket -> { tokenType, scopes, group }
    this.maxConnectionsPerUser = 20; // 認証単位あたりの最大WebSocket接続数
    this.maxSocketBufferSize = 1024 * 1024; // 1MB 送信バッファ上限
    this._heartbeatTimer = null;

    this.lastActivityByUser = new Map(); // userId -> 最終活動時刻（プレゼンス判定用）

    // スペースの購読状態（テキストチャット配信）とボイス在室状態（通話シグナリング）。
    // どちらもプロセスメモリ上の状態で、再起動で消える。
    this.spaceSubscriptionsByUser = new Map(); // userId -> Set<spaceId>
    this.spaceVoiceRosters = new Map(); // `${spaceId}:${channelId}` -> Map<userId, {socket, muted, deafened, joinedAt}>

    // NyaitterConnect の接続中ロスター。参加の記録は DB が持ち、ここは接続中かどうかだけを持つ。
    this.connectRosters = new Map(); // instanceId -> Map<userId, {socket, joinedAt}>

    // 切断時に参加中ロスターだけを辿るための、接続からロスターへの逆引き。
    this.voiceRosterKeysBySocket = new WeakMap(); // socket -> Set<`${spaceId}:${channelId}`>
    this.connectRosterKeysBySocket = new WeakMap(); // socket -> Set<instanceId>

    // リアルタイム反映の購読。どちらも接続単位で持ち、切断時に消える。
    this.userIdBySocket = new WeakMap(); // socket -> userId
    this.timelineStreamsBySocket = new WeakMap(); // socket -> Set<stream>
    this.socketsByTimelineStream = new Map(); // stream -> Set<socket>
    this.postSubscriptionsBySocket = new WeakMap(); // socket -> Set<postId>
    this.socketsByPostId = new Map(); // postId -> Set<socket>
    // 購読見直しの対象を絞るための、ポストの投稿者とグループの索引。
    // 取得済みのポストだけを持ち、購読が無くなったら一緒に消す。
    this.postMetaById = new Map(); // postId -> { authorId, groupId }

    // おすすめ合図の宛先絞り込みに使う、ユーザーの関心キーの短期キャッシュ。
    this.foryouRelevanceCache = new Map(); // userId -> { keys, blockedAuthorIds, expiresAt }
    this.foryouRelevancePending = new Map(); // userId -> Promise<entry>
  }

  register(userId, socket, sessionTokenHash = null, principal = null) {
    const normalizedUserId = Number(userId);
    if (!Number.isInteger(normalizedUserId) || normalizedUserId < 0 || !socket) {
      return;
    }

    socket.isAlive = true;
    if (typeof socket.on === 'function') {
      socket.on('pong', () => {
        socket.isAlive = true;
      });
    }

    const tokenType = ['session', 'bot', 'app'].includes(principal?.tokenType)
      ? principal.tokenType
      : 'session';
    const credentialKey = typeof sessionTokenHash === 'string' && sessionTokenHash
      ? sessionTokenHash
      : '';
    // 接続数の上限は認証の単位ごとに数える。連携アプリや Bot の接続で
    // 本人のセッション接続を追い出さない。
    const group = tokenType === 'session' ? 'session' : `${tokenType}:${credentialKey}`;
    this.principalBySocket.set(socket, {
      tokenType,
      scopes: new Set(Array.isArray(principal?.scopes) ? principal.scopes.filter((scope) => typeof scope === 'string') : []),
      group,
    });

    if (!this.connectionsByUser.has(normalizedUserId)) {
      this.connectionsByUser.set(normalizedUserId, new Set());
    }
    const userSockets = this.connectionsByUser.get(normalizedUserId);

    const groupSockets = [...userSockets].filter(
      (entry) => this.principalBySocket.get(entry)?.group === group,
    );
    if (groupSockets.length >= this.maxConnectionsPerUser) {
      const oldestSocket = groupSockets[0];
      userSockets.delete(oldestSocket);
      this.sessionHashBySocket.delete(oldestSocket);
      this.principalBySocket.delete(oldestSocket);
      try {
        oldestSocket.close(1008, 'Max concurrent connections exceeded');
      } catch (_) {
        // 既に切断済みのソケットは閉じられなくても問題ない。
      }
    }

    userSockets.add(socket);
    this.userIdBySocket.set(socket, normalizedUserId);
    if (credentialKey) {
      this.sessionHashBySocket.set(socket, credentialKey);
    }
    if (tokenType !== 'app') {
      this.lastActivityByUser.set(normalizedUserId, Date.now());
    }
  }

  // 連携アプリの接続は、承認されたスコープに対応するイベントだけ受け取る。
  _canReceiveEvent(socket, eventType, requiredScopes = undefined) {
    const principal = this.principalBySocket.get(socket);
    if (!principal || principal.tokenType !== 'app') return true;
    if (principal.scopes.has('*')) return true;
    const required = requiredScopes === undefined
      ? requiredScopesForEvent(eventType)
      : requiredScopes;
    return Array.isArray(required) && required.some((scope) => principal.scopes.has(scope));
  }

  recordActivity(userId, socket = null) {
    const normalizedUserId = Number(userId);
    if (!Number.isInteger(normalizedUserId) || normalizedUserId < 0) return;
    if (!this.connectionsByUser.has(normalizedUserId)) return;
    // 連携アプリの活動は本人のオンライン状態ではない。
    if (socket && this.principalBySocket.get(socket)?.tokenType === 'app') return;
    this.lastActivityByUser.set(normalizedUserId, Date.now());
  }

  // 接続中かつ活動が新しければ 'online'、接続中だが活動が古ければ 'afk'、未接続は 'offline'。
  getPresenceStates(userIds, afkThresholdMs) {
    const now = Date.now();
    const states = new Map();
    for (const userId of userIds || []) {
      const normalizedUserId = Number(userId);
      if (!Number.isInteger(normalizedUserId) || normalizedUserId < 0) continue;
      const sockets = this.connectionsByUser.get(normalizedUserId);
      let connected = false;
      if (sockets) {
        for (const socket of Array.from(sockets)) {
          if (!socket || socket.readyState !== 1) {
            this.unregister(normalizedUserId, socket);
            continue;
          }
          if (this.principalBySocket.get(socket)?.tokenType !== 'app') connected = true;
        }
      }
      if (!connected) {
        states.set(normalizedUserId, 'offline');
        continue;
      }
      const lastActivity = this.lastActivityByUser.get(normalizedUserId) || 0;
      states.set(normalizedUserId, now - lastActivity < afkThresholdMs ? 'online' : 'afk');
    }
    return states;
  }

  unregister(userId, socket) {
    const normalizedUserId = Number(userId);
    this.clearSocketSubscriptions(socket);
    const sockets = this.connectionsByUser.get(normalizedUserId);
    if (!sockets) return;

    sockets.delete(socket);
    this.sessionHashBySocket.delete(socket);
    this.principalBySocket.delete(socket);
    if (sockets.size === 0) {
      this.connectionsByUser.delete(normalizedUserId);
      this.lastActivityByUser.delete(normalizedUserId);
      // 購読はユーザー単位のため、最後の接続が切れたときだけ消す。
      // 残っている接続があるのに消すと、その接続への配信が止まってしまう。
      this.spaceSubscriptionsByUser.delete(normalizedUserId);
    }

    // 切断されたソケットがボイス在室状態に残っていたら、その場で在室解除して配信する。
    // 参加中ロスターは逆引きで辿り、全ロスターの走査はしない。
    const voiceKeys = this.voiceRosterKeysBySocket.get(socket);
    if (voiceKeys) {
      for (const key of [...voiceKeys]) {
        const roster = this.spaceVoiceRosters.get(key);
        const entry = roster?.get(normalizedUserId);
        if (entry && entry.socket === socket) {
          roster.delete(normalizedUserId);
          this._publishSpaceVoiceRoster(entry.spaceId, entry.channelId, roster);
          if (roster.size === 0) this.spaceVoiceRosters.delete(key);
        }
        voiceKeys.delete(key);
      }
    }
    const connectKeys = this.connectRosterKeysBySocket.get(socket);
    if (connectKeys) {
      for (const instanceId of [...connectKeys]) {
        const roster = this.connectRosters.get(instanceId);
        const entry = roster?.get(normalizedUserId);
        if (entry && entry.socket === socket) {
          roster.delete(normalizedUserId);
          if (roster.size === 0) this.connectRosters.delete(instanceId);
          else this._publishConnectRoster(instanceId, roster, { left_user_id: normalizedUserId });
        }
        connectKeys.delete(instanceId);
      }
    }
  }

  hasActiveSession(userId, sessionTokenHash) {
    const normalizedUserId = Number(userId);
    if (!Number.isInteger(normalizedUserId) || normalizedUserId < 0) return false;
    if (typeof sessionTokenHash !== 'string' || !sessionTokenHash) return false;

    const sockets = this.connectionsByUser.get(normalizedUserId);
    if (!sockets || sockets.size === 0) return false;

    for (const socket of Array.from(sockets)) {
      if (!socket || socket.readyState !== 1) {
        this.unregister(normalizedUserId, socket);
        continue;
      }
      if (this.sessionHashBySocket.get(socket) === sessionTokenHash) return true;
    }

    return false;
  }

  hasActiveConnection(userId) {
    const normalizedUserId = Number(userId);
    if (!Number.isInteger(normalizedUserId) || normalizedUserId < 0) return false;
    const sockets = this.connectionsByUser.get(normalizedUserId);
    if (!sockets || sockets.size === 0) return false;
    for (const socket of Array.from(sockets)) {
      if (socket && socket.readyState === 1) return true;
      this.unregister(normalizedUserId, socket);
    }
    return false;
  }

  // 本人の端末が接続中かどうか。連携アプリや Bot の接続は含めない。
  hasActiveSessionConnection(userId) {
    const normalizedUserId = Number(userId);
    if (!Number.isInteger(normalizedUserId) || normalizedUserId < 0) return false;
    const sockets = this.connectionsByUser.get(normalizedUserId);
    if (!sockets || sockets.size === 0) return false;
    for (const socket of Array.from(sockets)) {
      if (!socket || socket.readyState !== 1) {
        this.unregister(normalizedUserId, socket);
        continue;
      }
      if (this.principalBySocket.get(socket)?.tokenType === 'session') return true;
    }
    return false;
  }

  _sendSerializedToSocket(userId, socket, serialized, eventType = null, requiredScopes = undefined) {
    const normalizedUserId = Number(userId);
    if (!socket || socket.readyState !== 1) {
      this.unregister(normalizedUserId, socket);
      return false;
    }
    if (!this._canReceiveEvent(socket, eventType, requiredScopes)) return false;

    if (socket.bufferedAmount > this.maxSocketBufferSize) {
      console.warn(`[realtime] Client buffer exceeded (${socket.bufferedAmount} bytes), terminating stalled socket for user ${normalizedUserId}`);
      this.unregister(normalizedUserId, socket);
      try {
        socket.terminate();
      } catch (_) {
        // バッファ超過で強制終了するソケットは、既に破棄済みなら無視する。
      }
      return false;
    }

    try {
      socket.send(serialized);
      return true;
    } catch (error) {
      console.warn('[realtime] Event delivery failed:', error.message);
      this.unregister(normalizedUserId, socket);
      try {
        socket.terminate();
      } catch (_) {
        // Socket has already been torn down.
      }
      return false;
    }
  }

  _sendSerializedToUser(userId, serialized, eventType = null, requiredScopes = undefined) {
    const normalizedUserId = Number(userId);
    const sockets = this.connectionsByUser.get(normalizedUserId);
    if (!sockets || sockets.size === 0) return false;

    let delivered = false;
    for (const socket of Array.from(sockets)) {
      if (this._sendSerializedToSocket(normalizedUserId, socket, serialized, eventType, requiredScopes)) {
        delivered = true;
      }
    }

    return delivered;
  }

  sendToUser(userId, event) {
    let serialized;
    try {
      serialized = JSON.stringify(event);
    } catch (error) {
      console.warn('[realtime] Event serialization failed:', error.message);
      return false;
    }
    return this._sendSerializedToUser(userId, serialized, event?.type);
  }

  // 同一イベントを複数ユーザーへ送る。JSON化は一度だけ行う。
  sendToUsers(userIds, event) {
    let serialized;
    try {
      serialized = JSON.stringify(event);
    } catch (error) {
      console.warn('[realtime] Event serialization failed:', error.message);
      return 0;
    }
    let delivered = 0;
    for (const userId of userIds || []) {
      if (this._sendSerializedToUser(userId, serialized, event?.type)) delivered += 1;
    }
    return delivered;
  }

  // 接続中のセッションキー。対話セッションはトークンのハッシュ、
  // Bot・アプリ認証は種別付きのキー、記録が無い接続は null。
  getSessionKeys(userId) {
    const normalizedUserId = Number(userId);
    const sockets = this.connectionsByUser.get(normalizedUserId);
    if (!sockets || sockets.size === 0) return [];
    const keys = new Set();
    for (const socket of Array.from(sockets)) {
      if (!socket || socket.readyState !== 1) {
        this.unregister(normalizedUserId, socket);
        continue;
      }
      keys.add(this.sessionHashBySocket.get(socket) || null);
    }
    return [...keys];
  }

  // 指定したセッションキーの接続にだけ送る。
  sendToUserSessions(userId, sessionKeys, event) {
    const normalizedUserId = Number(userId);
    const sockets = this.connectionsByUser.get(normalizedUserId);
    if (!sockets || sockets.size === 0) return false;
    let serialized;
    try {
      serialized = JSON.stringify(event);
    } catch (error) {
      console.warn('[realtime] Event serialization failed:', error.message);
      return false;
    }
    let delivered = false;
    for (const socket of Array.from(sockets)) {
      const sessionKey = this.sessionHashBySocket.get(socket) || null;
      if (!sessionKeys.has(sessionKey)) continue;
      if (this._sendSerializedToSocket(normalizedUserId, socket, serialized, event?.type)) {
        delivered = true;
      }
    }
    return delivered;
  }

  // ==================== Spaces ====================
  subscribeToSpace(userId, spaceId) {
    const normalizedUserId = Number(userId);
    spaceId = normalizeSpaceId(spaceId);
    if (!Number.isInteger(normalizedUserId) || normalizedUserId < 0 || !spaceId) return;
    if (!this.spaceSubscriptionsByUser.has(normalizedUserId)) {
      this.spaceSubscriptionsByUser.set(normalizedUserId, new Set());
    }
    const subscribed = this.spaceSubscriptionsByUser.get(normalizedUserId);
    if (!subscribed.has(spaceId) && subscribed.size >= MAX_SPACE_SUBSCRIPTIONS_PER_USER) return;
    subscribed.add(spaceId);
  }

  unsubscribeFromSpace(userId, spaceId) {
    const normalizedUserId = Number(userId);
    const subscribed = this.spaceSubscriptionsByUser.get(normalizedUserId);
    if (!subscribed) return;
    if (spaceId == null) subscribed.clear();
    else subscribed.delete(String(spaceId));
    if (subscribed.size === 0) this.spaceSubscriptionsByUser.delete(normalizedUserId);
  }

  /** スペースに参加しているユーザー全員（接続中）にイベントを送る。 */
  async broadcastToSpace(spaceId, dbAdapter, event) {
    const targetSpaceId = String(spaceId);
    if (!dbAdapter || typeof dbAdapter.listSpaceMembers !== 'function') {
      return 0;
    }
    let recipients;
    try {
      const pageSize = 200;
      const seen = new Set();
      for (let offset = 0; ; offset += pageSize) {
        const members = await dbAdapter.listSpaceMembers(targetSpaceId, { limit: pageSize, offset });
        if (!Array.isArray(members) || members.length === 0) break;
        for (const member of members) {
          const userId = Number(member.userId ?? member.user_id);
          if (Number.isInteger(userId)) seen.add(userId);
        }
        if (members.length < pageSize) break;
      }
      recipients = [...seen];
    } catch (_) {
      return 0;
    }
    const connected = recipients.filter((userId) => this.hasActiveConnection(userId));
    return this.sendToUsers(connected, event);
  }

  /** ボイスチャンネル在室リストのスナップショット。 */
  getSpaceVoiceRoster(spaceId, channelId) {
    const roster = this.spaceVoiceRosters.get(`${spaceId}:${channelId}`);
    if (!roster) return [];
    return [...roster.entries()].map(([userId, entry]) => ({
      user_id: userId,
      muted: Boolean(entry.muted),
      deafened: Boolean(entry.deafened),
      joined_at: entry.joinedAt,
    }));
  }

  /** ボイスチャンネルに参加し、在室者リストを配信して既存在室者に知らせる。 */
  joinSpaceVoice(userId, spaceId, channelId, socket, { muted = false, deafened = false } = {}) {
    const normalizedUserId = Number(userId);
    spaceId = normalizeSpaceId(spaceId);
    channelId = normalizeSpaceId(channelId);
    if (!spaceId || !channelId) return [];
    const key = `${spaceId}:${channelId}`;
    if (!this.spaceVoiceRosters.has(key)) this.spaceVoiceRosters.set(key, new Map());
    const roster = this.spaceVoiceRosters.get(key);
    const existing = roster.get(normalizedUserId);
    // 同じ接続からの同じ状態での再参加は、在室者への再配信をしない。
    if (existing && existing.socket === socket
      && existing.muted === Boolean(muted) && existing.deafened === Boolean(deafened)) {
      return this.getSpaceVoiceRoster(spaceId, channelId);
    }
    roster.set(normalizedUserId, {
      socket, muted: Boolean(muted), deafened: Boolean(deafened),
      joinedAt: new Date().toISOString(), spaceId, channelId,
    });
    this._indexRosterSocket(this.voiceRosterKeysBySocket, socket, key);
    const rosterSnapshot = this.getSpaceVoiceRoster(spaceId, channelId);
    // 既存在室者に新規参加者を通知し、新規参加者には現状の在室リストを返す。
    this._publishToVoiceRoster(key, { type: 'space_voice_roster', space_id: String(spaceId), channel_id: String(channelId), roster: rosterSnapshot, joined_user_id: normalizedUserId });
    return rosterSnapshot;
  }

  leaveSpaceVoice(userId, spaceId, channelId) {
    const normalizedUserId = Number(userId);
    const key = `${spaceId}:${channelId}`;
    const roster = this.spaceVoiceRosters.get(key);
    if (!roster) return [];
    const leaving = roster.get(normalizedUserId);
    // 在室していないユーザーの退出は配信しない。退出の連投や未参加の退出で
    // 在室者全員への名簿配信が繰り返されるのを防ぐ。
    if (!leaving) return this.getSpaceVoiceRoster(spaceId, channelId);
    this._unindexRosterSocket(this.voiceRosterKeysBySocket, leaving.socket, key);
    roster.delete(normalizedUserId);
    const rosterSnapshot = this.getSpaceVoiceRoster(spaceId, channelId);
    if (roster.size === 0) {
      this.spaceVoiceRosters.delete(key);
      return rosterSnapshot;
    }
    this._publishToVoiceRoster(key, { type: 'space_voice_roster', space_id: String(spaceId), channel_id: String(channelId), roster: rosterSnapshot, left_user_id: normalizedUserId });
    return rosterSnapshot;
  }

  /** スペースの全ボイスチャンネルから対象ユーザーを退出させる。 */
  leaveAllSpaceVoice(userId, spaceId) {
    const prefix = `${spaceId}:`;
    for (const key of [...this.spaceVoiceRosters.keys()]) {
      if (!key.startsWith(prefix)) continue;
      const channelId = key.slice(prefix.length);
      if (this.spaceVoiceRosters.get(key)?.has(Number(userId))) {
        this.leaveSpaceVoice(userId, spaceId, channelId);
      }
    }
  }

  /** ミュート・スピーカーオフの状態を在室者全員に通知する。 */
  updateSpaceVoiceState(userId, spaceId, channelId, { muted, deafened }) {
    const normalizedUserId = Number(userId);
    const key = `${spaceId}:${channelId}`;
    const roster = this.spaceVoiceRosters.get(key);
    const entry = roster?.get(normalizedUserId);
    if (!entry) return null;
    const nextMuted = muted !== undefined ? Boolean(muted) : entry.muted;
    const nextDeafened = deafened !== undefined ? Boolean(deafened) : entry.deafened;
    // 状態が変わらない通知は配信しない。同じ内容の連投で在室者全員への
    // 名簿配信が繰り返されるのを防ぐ。
    if (nextMuted === entry.muted && nextDeafened === entry.deafened) {
      return { muted: entry.muted, deafened: entry.deafened };
    }
    entry.muted = nextMuted;
    entry.deafened = nextDeafened;
    this._publishToVoiceRoster(key, { type: 'space_voice_roster', space_id: String(spaceId), channel_id: String(channelId), roster: this.getSpaceVoiceRoster(spaceId, channelId) });
    return { muted: entry.muted, deafened: entry.deafened };
  }

  /** WebRTCシグナリング（offer/answer/ICE）を同じボイスチャンネル内の特定ユーザーへ中継する。 */
  relaySpaceSignal(fromUserId, spaceId, channelId, toUserId, data) {
    const normalizedFrom = Number(fromUserId);
    const normalizedTo = Number(toUserId);
    const roster = this.spaceVoiceRosters.get(`${spaceId}:${channelId}`);
    if (!roster) return false;
    const source = roster.get(normalizedFrom);
    if (!source) return false;
    // 同一チャンネルの在室者同士のみの中継。
    if (!roster.has(normalizedTo)) return false;
    return this.sendToUser(normalizedTo, {
      type: 'space_signal',
      space_id: String(spaceId),
      channel_id: String(channelId),
      from_user_id: normalizedFrom,
      data,
    });
  }

  // ==================== NyaitterConnect ====================
  /** インスタンスの接続中ロスターのスナップショット。 */
  getConnectRoster(instanceId) {
    const roster = this.connectRosters.get(String(instanceId));
    if (!roster) return [];
    return [...roster.entries()].map(([userId, entry]) => ({
      user_id: userId,
      joined_at: entry.joinedAt,
    }));
  }

  /** インスタンスへ接続し、ロスターを全員へ配信する。 */
  joinConnect(userId, instanceId, socket) {
    const normalizedUserId = Number(userId);
    const key = String(instanceId);
    if (!this.connectRosters.has(key)) this.connectRosters.set(key, new Map());
    const roster = this.connectRosters.get(key);
    const existing = roster.get(normalizedUserId);
    // 同じ接続からの再参加は、在室者への再配信をしない。
    if (existing && existing.socket === socket) return this.getConnectRoster(key);
    roster.set(normalizedUserId, { socket, joinedAt: new Date().toISOString() });
    this._indexRosterSocket(this.connectRosterKeysBySocket, socket, key);
    const snapshot = this.getConnectRoster(key);
    this._publishConnectRoster(key, roster, { joined_user_id: normalizedUserId });
    return snapshot;
  }

  leaveConnect(userId, instanceId) {
    const normalizedUserId = Number(userId);
    const key = String(instanceId);
    const roster = this.connectRosters.get(key);
    if (!roster || !roster.has(normalizedUserId)) return this.getConnectRoster(key);
    const leaving = roster.get(normalizedUserId);
    if (leaving) this._unindexRosterSocket(this.connectRosterKeysBySocket, leaving.socket, key);
    roster.delete(normalizedUserId);
    if (roster.size === 0) {
      this.connectRosters.delete(key);
      return [];
    }
    this._publishConnectRoster(key, roster, { left_user_id: normalizedUserId });
    return this.getConnectRoster(key);
  }

  /** インスタンス終了時にロスターを解散し、接続中の全員へ知らせる。 */
  closeConnectRoster(instanceId) {
    const key = String(instanceId);
    const roster = this.connectRosters.get(key);
    if (!roster) return;
    this.connectRosters.delete(key);
    this.sendToUsers([...roster.keys()], { type: 'connect_instance_ended', instance_id: key });
  }

  /** P2Pシグナリング（offer/answer/ICE）を同じインスタンス内の特定ユーザーへ中継する。内容は保持しない。 */
  relayConnectSignal(fromUserId, instanceId, toUserId, data) {
    const normalizedFrom = Number(fromUserId);
    const normalizedTo = Number(toUserId);
    const roster = this.connectRosters.get(String(instanceId));
    if (!roster) return false;
    if (!roster.has(normalizedFrom) || !roster.has(normalizedTo)) return false;
    return this.sendToUser(normalizedTo, {
      type: 'connect_signal',
      instance_id: String(instanceId),
      from_user_id: normalizedFrom,
      data,
    });
  }

  _publishConnectRoster(instanceId, roster, extra = {}) {
    const event = {
      type: 'connect_roster',
      instance_id: String(instanceId),
      roster: [...roster.entries()].map(([userId, entry]) => ({ user_id: userId, joined_at: entry.joinedAt })),
      ...extra,
    };
    this.sendToUsers([...roster.keys()], event);
  }

  _publishSpaceVoiceRoster(spaceId, channelId, roster) {
    this._publishToVoiceRoster(`${spaceId}:${channelId}`, {
      type: 'space_voice_roster',
      space_id: String(spaceId),
      channel_id: String(channelId),
      roster: [...roster.entries()].map(([userId, entry]) => ({ user_id: userId, muted: Boolean(entry.muted), deafened: Boolean(entry.deafened), joined_at: entry.joinedAt })),
    });
  }

  _publishToVoiceRoster(key, event) {
    const roster = this.spaceVoiceRosters.get(key);
    if (!roster) return;
    this.sendToUsers([...roster.keys()], event);
  }

  async publishNotificationUnreadCount(userId, dbAdapter, knownUnreadCount = null) {
    const unreadCount = Number.isFinite(knownUnreadCount)
      ? knownUnreadCount
      : await dbAdapter.getUnreadNotificationCount(userId);
    this.sendToUser(userId, {
      type: 'notification_unread_count',
      unread_count: unreadCount,
    });
    return unreadCount;
  }

  async publishNewNotification(userId, notification, dbAdapter, knownUnreadCount = null) {
    this.inboxWakeups.notify(userId, 'notifications');
    const unreadCount = Number.isFinite(knownUnreadCount)
      ? knownUnreadCount
      : await dbAdapter.getUnreadNotificationCount(userId);
    // notification_newに未読数を含める。クライアントは同イベントだけで
    // 通知一覧とバッジを更新できるため、同一値の二重配信を避ける。
    this.sendToUser(userId, {
      type: 'notification_new',
      notification,
      unread_count: unreadCount,
    });
    return unreadCount;
  }

  publishDmMessage(userId, dmId, message, sender = null) {
    return this.sendToUser(userId, {
      type: 'dm_message',
      dm_id: String(dmId),
      message,
      ...(sender ? { sender } : {}),
    });
  }

  publishDmRead(userId, dmId, readerId) {
    return this.sendToUser(userId, {
      type: 'dm_read',
      dm_id: String(dmId),
      reader_id: Number(readerId),
    });
  }

  publishDmReaction(userId, dmId, messageId, reactions, meta = {}) {
    return this.sendToUser(userId, {
      type: 'dm_message_reaction',
      dm_id: String(dmId),
      message_id: String(messageId),
      reactions: Array.isArray(reactions) ? reactions : [],
      ...(meta.emoji ? { emoji: meta.emoji } : {}),
      ...(meta.user_id != null ? { user_id: Number(meta.user_id) } : {}),
      ...(meta.action ? { action: meta.action } : {}),
    });
  }

  async publishDmUnreadCount(userId, dbAdapter, dmId = null) {
    if (dmId) this.inboxWakeups.notify(userId, 'dm', String(dmId));
    const unreadCount = await getVisibleDmUnreadCount(dbAdapter, userId);
    this.sendToUser(userId, {
      type: 'dm_unread_count',
      unread_count: unreadCount,
      ...(dmId ? { dm_id: String(dmId) } : {}),
    });
    return unreadCount;
  }

  // ==================== リアルタイム反映の購読 ====================
  // 配信は購読している接続にだけ行う。1回の配信コストは、その対象を
  // 実際に見ている接続数に比例し、接続総数には比例しない。

  subscribeTimeline(userId, socket, stream) {
    const normalizedUserId = Number(userId);
    if (!Number.isInteger(normalizedUserId) || normalizedUserId < 0 || !socket || !stream) return;
    if (stream !== 'following' && stream !== 'all' && stream !== 'foryou') {
      const groupId = typeof stream === 'string' && stream.startsWith('group:')
        ? normalizeGroupId(stream.slice('group:'.length))
        : null;
      if (!groupId) return;
      stream = `group:${groupId}`;
    }
    this.userIdBySocket.set(socket, normalizedUserId);
    if (!this.timelineStreamsBySocket.has(socket)) {
      this.timelineStreamsBySocket.set(socket, new Set());
    }
    const streams = this.timelineStreamsBySocket.get(socket);
    if (streams.has(stream)) return;
    if (streams.size >= MAX_TIMELINE_STREAMS_PER_SOCKET) return;
    streams.add(stream);
    if (!this.socketsByTimelineStream.has(stream)) {
      this.socketsByTimelineStream.set(stream, new Set());
    }
    this.socketsByTimelineStream.get(stream).add(socket);
  }

  unsubscribeTimeline(socket, stream = null) {
    const streams = this.timelineStreamsBySocket.get(socket);
    if (!streams) return;
    const targets = stream ? [stream] : [...streams];
    for (const target of targets) {
      streams.delete(target);
      const sockets = this.socketsByTimelineStream.get(target);
      if (sockets) {
        sockets.delete(socket);
        if (sockets.size === 0) this.socketsByTimelineStream.delete(target);
      }
    }
    if (streams.size === 0) this.timelineStreamsBySocket.delete(socket);
  }

  /** 表示中ポストの購読集合を丸ごと差し替える。 */
  setPostSubscriptions(userId, socket, postIds) {
    const normalizedUserId = Number(userId);
    if (!Number.isInteger(normalizedUserId) || normalizedUserId < 0 || !socket) return;
    this.userIdBySocket.set(socket, normalizedUserId);
    const next = new Set(
      (Array.isArray(postIds) ? postIds : [])
        .map(Number)
        .filter((postId) => Number.isInteger(postId) && postId > 0)
        .slice(0, 500),
    );
    const previous = this.postSubscriptionsBySocket.get(socket) || new Set();
    for (const postId of previous) {
      if (next.has(postId)) continue;
      const sockets = this.socketsByPostId.get(postId);
      if (sockets) {
        sockets.delete(socket);
        if (sockets.size === 0) {
          this.socketsByPostId.delete(postId);
          this.postMetaById.delete(postId);
        }
      }
    }
    for (const postId of next) {
      if (previous.has(postId)) continue;
      if (!this.socketsByPostId.has(postId)) this.socketsByPostId.set(postId, new Set());
      this.socketsByPostId.get(postId).add(socket);
    }
    if (next.size === 0) this.postSubscriptionsBySocket.delete(socket);
    else this.postSubscriptionsBySocket.set(socket, next);
  }

  _removePostSubscription(socket, postId) {
    const sockets = this.socketsByPostId.get(postId);
    if (sockets) {
      sockets.delete(socket);
      if (sockets.size === 0) {
        this.socketsByPostId.delete(postId);
        this.postMetaById.delete(postId);
      }
    }
    const postIds = this.postSubscriptionsBySocket.get(socket);
    if (postIds) {
      postIds.delete(postId);
      if (postIds.size === 0) this.postSubscriptionsBySocket.delete(socket);
    }
  }

  // 取得したポストの投稿者とグループを索引に残す。購読が無いポストは残さない。
  _recordPostMeta(post) {
    const postId = Number(post?.id);
    if (!Number.isInteger(postId) || postId < 1) return;
    if (!this.socketsByPostId.has(postId)) return;
    const authorId = Number(post?.userId ?? post?.user_id ?? post?.userid);
    const rawGroupId = post?.groupId ?? post?.group_id;
    this.postMetaById.set(postId, {
      authorId: Number.isInteger(authorId) ? authorId : null,
      hasVisibilityTargets: Boolean(post.visibilityTargets?.length),
      groupId: rawGroupId == null || rawGroupId === '' ? null : String(rawGroupId),
    });
  }

  // 索引で対象と分かった購読ポストと、索引が無い購読ポストだけを候補にする。
  // 最終判定は取得したポスト側で行うため、結果は全件取得のときと変わらない。
  _subscribedPostIdsMatching(predicate) {
    const postIds = [];
    for (const postId of this.socketsByPostId.keys()) {
      const meta = this.postMetaById.get(postId);
      if (!meta || predicate(meta)) postIds.push(postId);
    }
    return postIds;
  }

  /** 取得済みの投稿群について、各購読ソケットの可視性をまとめて見直す。 */
  async _revalidateFetchedPosts(entries, dbAdapter) {
    if (!dbAdapter) return 0;
    const targets = [];
    const posts = [];
    for (const { postId, post } of entries || []) {
      const normalizedPostId = Number(postId);
      if (!Number.isInteger(normalizedPostId) || normalizedPostId < 1) continue;
      const sockets = this.socketsByPostId.get(normalizedPostId);
      if (!sockets || sockets.size === 0) continue;
      if (post) {
        this._recordPostMeta(post);
        posts.push(post);
      }
      for (const socket of sockets) {
        const userId = this.userIdBySocket.get(socket);
        if (userId === undefined) continue;
        targets.push({ socket, userId, postId: normalizedPostId, post: post || null });
      }
    }
    if (targets.length === 0) return 0;
    // 閲覧者ごとに可視性コンテキストを1回だけ作り、全投稿で使い回す。
    const contexts = new Map();
    await Promise.all([...new Set(targets.map((target) => target.userId))].map(async (viewerId) => {
      try {
        contexts.set(viewerId, await createPostVisibilityContext(dbAdapter, posts, viewerId));
      } catch (_) {
        contexts.set(viewerId, null);
      }
    }));
    let removed = 0;
    for (const target of targets) {
      const context = contexts.get(target.userId);
      const viewable = target.post && context
        ? canViewPostWithContext(target.post, context)
        : false;
      if (viewable) continue;
      this._removePostSubscription(target.socket, target.postId);
      removed += 1;
    }
    return removed;
  }

  /** ポストの公開範囲が変わったときに、そのポストの購読を見直す。 */
  async revalidatePostSubscriptions(postId, dbAdapter, knownPost = null) {
    const normalizedPostId = Number(postId);
    if (!Number.isInteger(normalizedPostId) || normalizedPostId < 1 || !dbAdapter) return 0;
    const sockets = this.socketsByPostId.get(normalizedPostId);
    if (!sockets || sockets.size === 0) return 0;
    const fetched = knownPost == null
      ? await dbAdapter.getPostsByIds([normalizedPostId]).catch(() => [])
      : null;
    const post = knownPost ?? (Array.isArray(fetched) ? fetched[0] : null) ?? null;
    return this._revalidateFetchedPosts([{ postId: normalizedPostId, post: post || null }], dbAdapter);
  }

  /** そのグループのポストで、現在購読されているものを返す。 */
  async _getSubscribedGroupPosts(groupId, dbAdapter) {
    const normalizedGroupId = String(groupId ?? '').trim();
    if (!normalizedGroupId || !dbAdapter) return [];
    const subscribedPostIds = this._subscribedPostIdsMatching(
      (meta) => meta.groupId === normalizedGroupId,
    );
    if (subscribedPostIds.length === 0) return [];
    const posts = await dbAdapter.getPostsByIds(subscribedPostIds).catch(() => []);
    for (const post of Array.isArray(posts) ? posts : []) this._recordPostMeta(post);
    return (Array.isArray(posts) ? posts : [])
      .filter((post) => String(post?.groupId ?? post?.group_id ?? '') === normalizedGroupId);
  }

  /** そのグループのポストで、現在購読されているものの ID を返す。 */
  async getSubscribedGroupPostIds(groupId, dbAdapter) {
    const posts = await this._getSubscribedGroupPosts(groupId, dbAdapter);
    return posts
      .map((post) => Number(post.id))
      .filter((postId) => Number.isInteger(postId) && postId > 0);
  }

  /** グループの参加状態が変わったときに、そのグループのポストの購読を見直す。 */
  async revalidateGroupPostSubscriptions(groupId, dbAdapter, knownPostIds = null) {
    if (!dbAdapter) return 0;
    let entries;
    if (Array.isArray(knownPostIds)) {
      const posts = knownPostIds.length > 0
        ? await dbAdapter.getPostsByIds(knownPostIds).catch(() => [])
        : [];
      const byId = new Map((Array.isArray(posts) ? posts : [])
        .filter((post) => post?.id != null)
        .map((post) => [Number(post.id), post]));
      entries = knownPostIds.map((postId) => ({
        postId: Number(postId),
        post: byId.get(Number(postId)) || null,
      }));
    } else {
      entries = (await this._getSubscribedGroupPosts(groupId, dbAdapter))
        .map((post) => ({ postId: Number(post.id), post }));
    }
    return this._revalidateFetchedPosts(entries, dbAdapter);
  }

  /** グループの参加状態が変わったときに、そのグループのタイムライン購読を見直す。 */
  async revalidateGroupStreamSubscriptions(groupId, dbAdapter) {
    if (!dbAdapter || typeof dbAdapter.getGroupMembership !== 'function') return 0;
    const stream = `group:${String(groupId)}`;
    const sockets = this.socketsByTimelineStream.get(stream);
    if (!sockets || sockets.size === 0) return 0;
    const targets = Array.from(sockets)
      .map((socket) => ({ socket, userId: this.userIdBySocket.get(socket) }))
      .filter(({ userId }) => userId !== undefined);
    const active = await Promise.all(targets.map(({ userId }) =>
      dbAdapter.getGroupMembership(groupId, userId)
        .then((membership) => membership?.status === 'active')
        .catch(() => false),
    ));
    let removed = 0;
    targets.forEach(({ socket }, index) => {
      if (active[index]) return;
      this.unsubscribeTimeline(socket, stream);
      removed += 1;
    });
    return removed;
  }

  /** 投稿者の公開範囲が変わったときに、その投稿者のポストの購読を見直す。 */
  async revalidateAuthorPostSubscriptions(authorId, dbAdapter) {
    const normalizedAuthorId = Number(authorId);
    if (!Number.isInteger(normalizedAuthorId) || normalizedAuthorId < 1 || !dbAdapter) return 0;
    const subscribedPostIds = this._subscribedPostIdsMatching(
      (meta) => meta.hasVisibilityTargets || meta.authorId == null || meta.authorId === normalizedAuthorId,
    );
    if (subscribedPostIds.length === 0) return 0;
    const posts = await dbAdapter.getPostsByIds(subscribedPostIds).catch(() => []);
    const values = Array.isArray(posts) ? posts : [];
    // 対象外の投稿の索引も温めておく。後の見直しで DB へ要求しないため。
    for (const post of values) this._recordPostMeta(post);
    const entries = values
      .filter((post) => post.visibilityTargets?.length || Number(post?.userId ?? post?.user_id ?? post?.userid) === normalizedAuthorId)
      .map((post) => ({ postId: Number(post.id), post }));
    return this._revalidateFetchedPosts(entries, dbAdapter);
  }

  clearSocketSubscriptions(socket) {
    if (!socket) return;
    this.unsubscribeTimeline(socket);
    const postIds = this.postSubscriptionsBySocket.get(socket);
    if (postIds) {
      for (const postId of postIds) {
        const sockets = this.socketsByPostId.get(postId);
        if (sockets) {
          sockets.delete(socket);
          if (sockets.size === 0) {
            this.socketsByPostId.delete(postId);
            this.postMetaById.delete(postId);
          }
        }
      }
      this.postSubscriptionsBySocket.delete(socket);
    }
    this.userIdBySocket.delete(socket);
  }

  _sendToPostSubscribers(postId, event, excludedUserIds = null, viewerEvent = null) {
    const sockets = this.socketsByPostId.get(Number(postId));
    if (!sockets || sockets.size === 0) return 0;
    let serialized;
    let viewerSerialized;
    try {
      serialized = JSON.stringify(event);
      if (viewerEvent) viewerSerialized = JSON.stringify({ ...event, ...viewerEvent.fields });
    } catch (error) {
      console.warn('[realtime] Event serialization failed:', error.message);
      return 0;
    }
    let delivered = 0;
    for (const socket of Array.from(sockets)) {
      const userId = this.userIdBySocket.get(socket);
      if (userId === undefined) continue;
      if (excludedUserIds?.has(userId)) continue;
      const payload = viewerSerialized && Number(userId) === viewerEvent.userId ? viewerSerialized : serialized;
      if (this._sendSerializedToSocket(userId, socket, payload, event?.type)) delivered += 1;
    }
    return delivered;
  }

  /** カウントの変化を、そのポストを表示している接続にだけ届ける。 */
  publishPostMetrics(postId, metrics) {
    const normalizedPostId = Number(postId);
    if (!Number.isInteger(normalizedPostId) || normalizedPostId < 1 || !metrics) return 0;
    const payload = { type: 'post_metrics', post_id: normalizedPostId };
    for (const key of ['like_count', 'star_count', 'reply_count', 'repost_count']) {
      const value = Number(metrics[key]);
      if (Number.isFinite(value)) payload[key] = Math.max(0, Math.trunc(value));
    }
    const impression = Number(metrics.impression_count);
    if (Number.isFinite(impression)) {
      payload.impression_count = Math.round(Math.max(0, impression) * 100) / 100;
    }
    for (const key of ['impression_view_count', 'impression_reaction_count', 'impression_detail_count', 'impression_raw_count', 'quote_count']) {
      const value = Number(metrics[key]);
      if (Number.isFinite(value)) payload[key] = Math.max(0, Math.trunc(value));
    }
    if (Object.keys(payload).length <= 2) return 0;
    return this._sendToPostSubscribers(normalizedPostId, payload);
  }

  /** 編集の発生を、そのポストを表示している接続にだけ知らせる。 */
  publishPostUpdated(postId, echo = null) {
    const normalizedPostId = Number(postId);
    if (!Number.isInteger(normalizedPostId) || normalizedPostId < 1) return 0;
    const editorId = Number(echo?.userId);
    const viewerEvent = Number.isSafeInteger(editorId) && editorId > 0 && echo?.editRequestId
      ? { userId: editorId, fields: { edit_request_id: echo.editRequestId } }
      : null;
    return this._sendToPostSubscribers(normalizedPostId, {
      type: 'post_updated',
      post_id: normalizedPostId,
    }, null, viewerEvent);
  }

  /** 投票の更新を、そのポストを表示している接続にだけ知らせる。集計は閲覧者ごとに異なるため送らない。 */
  publishPollUpdated(postId, pollId) {
    const normalizedPostId = Number(postId);
    if (!Number.isInteger(normalizedPostId) || normalizedPostId < 1 || pollId == null || String(pollId) === '') return 0;
    return this._sendToPostSubscribers(normalizedPostId, {
      type: 'poll_updated',
      poll_id: String(pollId),
      post_id: normalizedPostId,
    });
  }

  async _visiblePostRecipients(dbAdapter, post, recipientIds) {
    if (!hasRestrictedVisibility(post)) return recipientIds;
    if (!dbAdapter) return [];
    const visible = await Promise.all(recipientIds.map((userId) =>
      canViewPost(dbAdapter, post, userId).catch(() => false)));
    return recipientIds.filter((_, index) => visible[index]);
  }

  /** 返信の発生を、親ポストを表示している接続にだけ知らせる。 */
  async publishPostReply(parentPostId, replyPost, dbAdapter = null) {
    const normalizedParentId = Number(parentPostId);
    const replyId = Number(replyPost?.id);
    const authorId = Number(replyPost?.userId ?? replyPost?.user_id ?? replyPost?.userid);
    if (!Number.isInteger(normalizedParentId) || normalizedParentId < 1) return 0;
    if (!Number.isInteger(replyId) || replyId < 1) return 0;
    // 親が見られなくなっていたら先に購読を見直す。鍵・グループの
    // 変更が返信の配信に反映される。
    if (dbAdapter) {
      try {
        await this.revalidatePostSubscriptions(normalizedParentId, dbAdapter);
      } catch (error) {
        console.warn('[realtime] post subscription revalidation failed:', error.message);
      }
    }
    const subscriberIds = this._postSubscriberUserIds(normalizedParentId);
    const excludedUserIds = await this._excludedRecipientIds(dbAdapter, authorId, subscriberIds);
    if (hasRestrictedVisibility(replyPost)) {
      const visible = new Set(await this._visiblePostRecipients(dbAdapter, replyPost, subscriberIds));
      for (const userId of subscriberIds) if (!visible.has(userId)) excludedUserIds.add(userId);
    }
    return this._sendToPostSubscribers(normalizedParentId, {
      type: 'post_reply',
      post_id: normalizedParentId,
      reply_id: replyId,
      ...(Number.isInteger(authorId) && authorId > 0 ? { author_id: authorId } : {}),
    }, excludedUserIds);
  }

  // 購読中の接続の利用者 ID を返す。
  _postSubscriberUserIds(postId) {
    const sockets = this.socketsByPostId.get(Number(postId));
    if (!sockets) return [];
    return [...new Set(
      [...sockets]
        .map((socket) => this.userIdBySocket.get(socket))
        .filter((userId) => Number.isInteger(userId)),
    )];
  }

  // 著者を遮断・ミュートしている相手を返す。取得できない場合は空にする。
  async _excludedRecipientIds(dbAdapter, authorId, recipientIds) {
    if (!dbAdapter || !Number.isInteger(authorId) || authorId < 1 || recipientIds.length === 0) {
      return new Set();
    }
    const [blockedIds, muterIds] = await Promise.all([
      findBlockedTargetIds(dbAdapter, authorId, recipientIds).catch(() => new Set()),
      findMuterIds(dbAdapter, authorId, recipientIds).catch(() => new Set()),
    ]);
    return new Set([...blockedIds, ...muterIds]);
  }

  _socketsSubscribedToStream(stream) {
    const sockets = this.socketsByTimelineStream.get(stream);
    return sockets ? [...sockets] : [];
  }

  _indexRosterSocket(index, socket, key) {
    if (!socket) return;
    let keys = index.get(socket);
    if (!keys) {
      keys = new Set();
      index.set(socket, keys);
    }
    keys.add(key);
  }

  _unindexRosterSocket(index, socket, key) {
    const keys = socket ? index.get(socket) : null;
    if (keys) keys.delete(key);
  }

  // 配信対象の接続をユーザーごとに引けるよう、ストリームの接続一覧を索引化する。
  _socketsByUserId(streamSockets) {
    const byUserId = new Map();
    for (const socket of streamSockets) {
      const userId = this.userIdBySocket.get(socket);
      if (!Number.isInteger(userId)) continue;
      const list = byUserId.get(userId);
      if (list) list.push(socket);
      else byUserId.set(userId, [socket]);
    }
    return byUserId;
  }

  // ブロック判定に必要なユーザー情報を一括取得する。
  async _loadBlockListUsersById(dbAdapter, userIds) {
    const users = typeof dbAdapter.getUsersBlockListsByIds === 'function'
      ? await dbAdapter.getUsersBlockListsByIds(userIds)
      : (typeof dbAdapter.getUsersByIds === 'function'
        ? await dbAdapter.getUsersByIds(userIds)
        : await Promise.all(userIds.map((userId) => dbAdapter.getUserById(userId))));
    return new Map(
      (users || [])
        .filter(Boolean)
        .map((user) => [Number(user.id), user]),
    );
  }

  _serializeTimelinePostEvent(fields) {
    try {
      // 同一イベントを全受信者へ送るため、JSON化は配信ごとに一度だけ行う。
      return JSON.stringify({ type: 'timeline_post', ...fields });
    } catch (error) {
      console.warn('[realtime] Timeline event serialization failed:', error.message);
      return null;
    }
  }

  _deliverTimelinePost(streamSockets, recipientIds, usersById, authorId, serializedEvent, muterIds = new Set()) {
    const socketsByUserId = this._socketsByUserId(streamSockets);
    let deliveredCount = 0;
    for (const recipientId of recipientIds) {
      const recipient = usersById.get(recipientId);
      if (!recipient) continue;
      // 人格を広げたブロック判定で、片方が他方を遮断していれば届けない。
      if (hasBlockBetween(usersById, authorId, recipientId)) {
        continue;
      }
      // 著者をミュートしている相手へは配信しない.
      if (muterIds.has(recipientId)) continue;
      for (const socket of socketsByUserId.get(recipientId) || []) {
        if (this._sendSerializedToSocket(recipientId, socket, serializedEvent, 'timeline_post')) {
          deliveredCount += 1;
        }
      }
    }
    return deliveredCount;
  }

  // 'following' ストリームの宛先。フォロー関係の取得に失敗したら null を返す。
  async _followingStreamRecipients(authorId, dbAdapter, streamSockets) {
    const connectedUserIds = [...new Set(
      streamSockets
        .map((socket) => this.userIdBySocket.get(socket))
        .filter((userId) => Number.isInteger(userId) && userId !== authorId),
    )];
    if (connectedUserIds.length === 0) return [];

    let recipientIds = [];
    try {
      if (typeof dbAdapter.getFollowRelationshipSnapshot === 'function') {
        const snapshot = await dbAdapter.getFollowRelationshipSnapshot(
          authorId,
          connectedUserIds,
        );
        recipientIds = Array.isArray(snapshot?.followerIds)
          ? snapshot.followerIds.map(Number).filter(Number.isInteger)
          : [];
      }
    } catch (error) {
      console.warn('[realtime] Failed to determine post recipients:', error.message);
      return null;
    }

    return [...new Set(recipientIds)].filter((recipientId) =>
      this.connectionsByUser.has(recipientId),
    );
  }

  // 非公開ポストかどうか。投稿自体の lock は投稿オブジェクトで判定し、
  // 著者設定の lock は usersById に settings が無ければ著者を取得して判定する。
  async _authorVisibility(dbAdapter, post, authorId, usersById = null) {
    if (!post || typeof post !== 'object') return { privatePost: false, shadow: false };
    if (post.lock || hasRestrictedVisibility(post)) return { privatePost: true, shadow: true };
    let author = usersById?.get(authorId) || null;
    if (!author || !Object.prototype.hasOwnProperty.call(author, 'settings')) {
      if (typeof dbAdapter?.getUserById !== 'function') {
        return { privatePost: false, shadow: false };
      }
      try {
        author = await dbAdapter.getUserById(authorId);
      } catch (error) {
        console.warn('[realtime] Failed to load post author visibility:', error.message);
        return { privatePost: true, shadow: true };
      }
    }
    return { privatePost: isPrivatePost(post, author), shadow: Boolean(author?.shadow) };
  }

  async _isPrivatePost(dbAdapter, post, authorId, usersById = null) {
    return (await this._authorVisibility(dbAdapter, post, authorId, usersById)).privatePost;
  }

  // 候補のうち著者と相互フォローの関係にあるユーザーだけを返す。
  async _mutualFollowerIds(authorId, dbAdapter, candidateIds) {
    try {
      if (typeof dbAdapter.getFollowRelationshipSnapshot === 'function') {
        const snapshot = await dbAdapter.getFollowRelationshipSnapshot(authorId, candidateIds);
        const followingIds = new Set((snapshot?.followingIds || []).map(Number).filter(Number.isInteger));
        const followerIds = new Set((snapshot?.followerIds || []).map(Number).filter(Number.isInteger));
        return candidateIds.filter((id) => followingIds.has(id) && followerIds.has(id));
      }
      if (typeof dbAdapter.getFollowIds === 'function') {
        const followingIds = new Set(
          (await dbAdapter.getFollowIds(authorId)).map(Number).filter(Number.isInteger),
        );
        return candidateIds.filter((id) => followingIds.has(id));
      }
    } catch (error) {
      console.warn('[realtime] Failed to determine mutual followers:', error.message);
    }
    return [];
  }

  _allStreamRecipients(authorId, streamSockets) {
    return [...new Set(
      streamSockets
        .map((socket) => this.userIdBySocket.get(socket))
        .filter((userId) => Number.isInteger(userId) && userId !== authorId),
    )];
  }

  async publishPostToFollowers(authorUserId, dbAdapter, post) {
    if (post && typeof post === 'object' && (post.replyTo != null || post.reply_to != null)) {
      return 0;
    }
    const postId = Number(post && typeof post === 'object' ? post.id : post);
    const authorId = Number(authorUserId);
    if (!Number.isInteger(authorId) || authorId < 0 || !Number.isInteger(postId) || postId < 1 || !dbAdapter) {
      return 0;
    }

    // フォローのタイムラインを開いている接続だけが配信対象。
    const streamSockets = this._socketsSubscribedToStream('following');
    const recipientIds = await this._followingStreamRecipients(authorId, dbAdapter, streamSockets);
    if (!recipientIds || recipientIds.length === 0) return 0;

    let usersById;
    try {
      usersById = await this._loadBlockListUsersById(dbAdapter, [authorId, ...recipientIds]);
    } catch (error) {
      console.warn('[realtime] Failed to load post recipient visibility:', error.message);
      return 0;
    }

    let targetIds = recipientIds;
    if (hasRestrictedVisibility(post)) {
      targetIds = await this._visiblePostRecipients(dbAdapter, post, recipientIds);
    } else if (await this._isPrivatePost(dbAdapter, post, authorId, usersById)) {
      targetIds = await this._mutualFollowerIds(authorId, dbAdapter, recipientIds);
      if (targetIds.length === 0) return 0;
    }

    const serializedEvent = this._serializeTimelinePostEvent({
      timeline: 'following',
      stream: 'following',
      author_id: authorId,
      post_id: Number(postId),
    });
    if (serializedEvent == null) return 0;

    const muterIds = await findMuterIds(dbAdapter, authorId, targetIds).catch(() => new Set());
    return this._deliverTimelinePost(streamSockets, targetIds, usersById, authorId, serializedEvent, muterIds);
  }

  /** 全体タイムラインを開いている接続へ、新規ポストの発生を知らせる。 */
  async publishPostToAllStream(authorUserId, dbAdapter, post) {
    if (post && typeof post === 'object' && (post.replyTo != null || post.reply_to != null)) {
      return 0;
    }
    const postId = Number(post && typeof post === 'object' ? post.id : post);
    const authorId = Number(authorUserId);
    if (!Number.isInteger(authorId) || authorId < 0 || !Number.isInteger(postId) || postId < 1 || !dbAdapter) {
      return 0;
    }

    const streamSockets = this._socketsSubscribedToStream('all');
    const recipientIds = this._allStreamRecipients(authorId, streamSockets);
    if (recipientIds.length === 0) return 0;

    let usersById;
    try {
      usersById = await this._loadBlockListUsersById(dbAdapter, [authorId, ...recipientIds]);
    } catch (error) {
      console.warn('[realtime] Failed to load post recipient visibility:', error.message);
      return 0;
    }

    const visibility = await this._authorVisibility(dbAdapter, post, authorId, usersById);
    if (visibility.privatePost || visibility.shadow) return 0;

    const serializedEvent = this._serializeTimelinePostEvent({
      timeline: 'all',
      stream: 'all',
      author_id: authorId,
      post_id: Number(postId),
    });
    if (serializedEvent == null) return 0;

    const muterIds = await findMuterIds(dbAdapter, authorId, recipientIds).catch(() => new Set());
    return this._deliverTimelinePost(streamSockets, recipientIds, usersById, authorId, serializedEvent, muterIds);
  }

  /**
   * 'following' と 'all' の両ストリームへまとめて配信する。
   * ブロック判定のユーザー取得は両ストリームの宛先を合わせて一度だけ行う。
   */
  async publishPostToTimelineStreams(authorUserId, dbAdapter, post) {
    if (post && typeof post === 'object' && (post.replyTo != null || post.reply_to != null)) {
      return 0;
    }
    const postId = Number(post && typeof post === 'object' ? post.id : post);
    const authorId = Number(authorUserId);
    if (!Number.isInteger(authorId) || authorId < 0 || !Number.isInteger(postId) || postId < 1 || !dbAdapter) {
      return 0;
    }

    const followingSockets = this._socketsSubscribedToStream('following');
    const followingRecipientIds = await this._followingStreamRecipients(authorId, dbAdapter, followingSockets);
    const allSockets = this._socketsSubscribedToStream('all');
    const allRecipientIds = this._allStreamRecipients(authorId, allSockets);
    const hasFollowing = Array.isArray(followingRecipientIds) && followingRecipientIds.length > 0;
    const hasAll = allRecipientIds.length > 0;
    if (!hasFollowing && !hasAll) return 0;

    let usersById;
    try {
      const userIds = [...new Set([
        authorId,
        ...(hasFollowing ? followingRecipientIds : []),
        ...allRecipientIds,
      ])];
      usersById = await this._loadBlockListUsersById(dbAdapter, userIds);
    } catch (error) {
      console.warn('[realtime] Failed to load post recipient visibility:', error.message);
      return 0;
    }

    const { privatePost, shadow } = await this._authorVisibility(dbAdapter, post, authorId, usersById);
    const muterIds = await findMuterIds(dbAdapter, authorId, [
      ...(hasFollowing ? followingRecipientIds : []),
      ...allRecipientIds,
    ]).catch(() => new Set());

    let deliveredCount = 0;
    if (hasFollowing) {
      const targetIds = hasRestrictedVisibility(post)
        ? await this._visiblePostRecipients(dbAdapter, post, followingRecipientIds)
        : privatePost
          ? await this._mutualFollowerIds(authorId, dbAdapter, followingRecipientIds)
          : followingRecipientIds;
      if (targetIds.length > 0) {
        const serializedEvent = this._serializeTimelinePostEvent({
          timeline: 'following',
          stream: 'following',
          author_id: authorId,
          post_id: Number(postId),
        });
        if (serializedEvent != null) {
          deliveredCount += this._deliverTimelinePost(followingSockets, targetIds, usersById, authorId, serializedEvent, muterIds);
        }
      }
    }
    if (hasAll && !privatePost && !shadow) {
      const serializedEvent = this._serializeTimelinePostEvent({
        timeline: 'all',
        stream: 'all',
        author_id: authorId,
        post_id: Number(postId),
      });
      if (serializedEvent != null) {
        deliveredCount += this._deliverTimelinePost(allSockets, allRecipientIds, usersById, authorId, serializedEvent, muterIds);
      }
    }
    return deliveredCount;
  }

  async _foryouRelevanceEntry(userId, dbAdapter, readProfile) {
    const now = Date.now();
    const cached = this.foryouRelevanceCache.get(userId);
    if (cached && cached.expiresAt > now) return cached;
    // 同じユーザーへの同時ミスはプロフィール取得を1回に集約する。
    const pending = this.foryouRelevancePending.get(userId);
    if (pending) return pending;
    const loadPromise = this._loadForyouRelevanceEntry(userId, dbAdapter, now, readProfile);
    this.foryouRelevancePending.set(userId, loadPromise);
    try {
      return await loadPromise;
    } finally {
      if (this.foryouRelevancePending.get(userId) === loadPromise) {
        this.foryouRelevancePending.delete(userId);
      }
    }
  }

  async _loadForyouRelevanceEntry(userId, dbAdapter, now, readProfile) {
    const entry = {
      keys: new Set(),
      blockedAuthorIds: new Set(),
      expiresAt: now + FORYOU_RELEVANCE_TTL_MS,
    };
    try {
      // 軽量プロファイルが無いアダプターでは全量プロファイルへ後退する。
      const profile = readProfile
        ? await readProfile(userId)
        : typeof dbAdapter.getForyouRelevanceProfile === 'function'
          ? await dbAdapter.getForyouRelevanceProfile(userId)
          : await dbAdapter.getUserRecommendationProfile(userId, { extendedCandidateIds: [] });
      for (const followedId of profile?.follows || []) {
        const normalized = Number(followedId);
        if (Number.isInteger(normalized) && normalized > 0) entry.keys.add(`author:${normalized}`);
      }
      for (const keyword of buildAffinityProfile(profile?.affinities, { limit: 25 }).keys()) {
        entry.keys.add(`tag:${keyword}`);
      }
      const genreRows = [...(profile?.genreAffinities || [])]
        .filter((row) => row && Number(row.score) > 0)
        .sort((a, b) => Number(b.score) - Number(a.score))
        .slice(0, 25);
      for (const row of genreRows) {
        const genre = String(row.genre || '').trim();
        if (genre) entry.keys.add(`genre:${genre}`);
      }
      for (const blockedId of profile?.blockedAuthors || []) {
        const normalized = Number(blockedId);
        if (Number.isInteger(normalized)) entry.blockedAuthorIds.add(normalized);
      }
    } catch (error) {
      console.warn('[realtime] Failed to load foryou relevance profile:', error.message);
    }
    if (this.foryouRelevanceCache.size > 5000) this.foryouRelevanceCache.clear();
    this.foryouRelevanceCache.set(userId, entry);
    return entry;
  }

  /**
   * おすすめを開いている接続のうち、新しいポストと関連のあるユーザーの
   * 接続へだけ、新着の合図を送る。本文も対象ポストも含めない。
   * 関連の判定はメモリ上のキー照合だけで、再計算は行わない。
   */
  async publishPostToForyouStream(authorUserId, dbAdapter, post) {
    if (post && typeof post === 'object' && (post.replyTo != null || post.reply_to != null)) {
      return 0;
    }
    const authorId = Number(authorUserId);
    if (!Number.isInteger(authorId) || authorId < 0) return 0;
    if (!dbAdapter
      || (typeof dbAdapter.getForyouRelevanceProfile !== 'function'
        && typeof dbAdapter.getUserRecommendationProfile !== 'function')) return 0;
    const streamSockets = this._socketsSubscribedToStream('foryou');
    if (streamSockets.length === 0) return 0;
    const candidateIds = [...new Set(
      streamSockets
        .map((socket) => this.userIdBySocket.get(socket))
        .filter((userId) => Number.isInteger(userId) && userId !== authorId),
    )];
    if (candidateIds.length === 0) return 0;
    const visibility = await this._authorVisibility(dbAdapter, post, authorId);
    if (visibility.privatePost || visibility.shadow) return 0;

    const postKeys = new Set([`author:${authorId}`]);
    for (const tag of Array.isArray(post?.tags) ? post.tags : []) {
      const normalized = String(tag || '').trim().toLowerCase();
      if (normalized) postKeys.add(`tag:${normalized}`);
    }
    for (const key of genreAffinityKeys(post?.genres)) {
      postKeys.add(`genre:${key}`);
    }

    const relevantIds = new Set();
    const markRelevant = async (userId, readProfile) => {
      const entry = await this._foryouRelevanceEntry(userId, dbAdapter, readProfile);
      if (entry.blockedAuthorIds.has(authorId)) return;
      for (const key of postKeys) {
        if (entry.keys.has(key)) {
          relevantIds.add(userId);
          return;
        }
      }
    };

    if (typeof dbAdapter.getForyouRelevanceProfiles === 'function') {
      const checks = [];
      for (let i = 0; i < candidateIds.length; i += FORYOU_RELEVANCE_BATCH_SIZE) {
        const misses = [];
        let batch;
        const readProfile = (id) => {
          misses.push(id);
          // 同一ターンのキャッシュミスだけ登録。キャッシュ済み・読み込み中は含めない。
          if (!batch) batch = Promise.resolve().then(() => dbAdapter.getForyouRelevanceProfiles(misses));
          return batch.then(
            (profiles) => profiles.get(id) ?? dbAdapter.getForyouRelevanceProfile(id),
            () => dbAdapter.getForyouRelevanceProfile(id),
          );
        };
        for (const id of candidateIds.slice(i, i + FORYOU_RELEVANCE_BATCH_SIZE)) {
          checks.push(markRelevant(id, readProfile));
        }
      }
      await Promise.all(checks);
    } else {
      await Promise.all(candidateIds.map((id) => markRelevant(id)));
    }
    if (relevantIds.size === 0) return 0;

    let serializedEvent;
    try {
      serializedEvent = JSON.stringify({
        type: 'timeline_new',
        stream: 'foryou',
        author_id: authorId,
      });
    } catch (error) {
      console.warn('[realtime] Timeline event serialization failed:', error.message);
      return 0;
    }

    let deliveredCount = 0;
    for (const socket of streamSockets) {
      const userId = this.userIdBySocket.get(socket);
      if (!relevantIds.has(userId)) continue;
      if (this._sendSerializedToSocket(userId, socket, serializedEvent, 'timeline_new')) {
        deliveredCount += 1;
      }
    }
    return deliveredCount;
  }

  /** グループのタイムラインを開いている接続へ、新規ポストの発生を知らせる。 */
  async publishPostToGroupStream(groupId, authorUserId, post, dbAdapter = null) {
    if (post && typeof post === 'object' && (post.replyTo != null || post.reply_to != null)) {
      return 0;
    }
    const postId = Number(post && typeof post === 'object' ? post.id : post);
    const authorId = Number(authorUserId);
    if (!Number.isInteger(authorId) || authorId < 0 || !Number.isInteger(postId) || postId < 1) {
      return 0;
    }
    const stream = `group:${String(groupId)}`;
    const streamSockets = this._socketsSubscribedToStream(stream);
    if (streamSockets.length === 0) return 0;

    const recipientIds = [...new Set(streamSockets
      .map((socket) => this.userIdBySocket.get(socket))
      .filter((userId) => Number.isInteger(userId)))];
    const excludedUserIds = await this._excludedRecipientIds(dbAdapter, authorId, recipientIds);
    if (hasRestrictedVisibility(post)) {
      const visible = new Set(await this._visiblePostRecipients(dbAdapter, post, recipientIds));
      for (const userId of recipientIds) if (!visible.has(userId)) excludedUserIds.add(userId);
    }

    let serializedEvent;
    try {
      serializedEvent = JSON.stringify({
        type: 'timeline_post',
        timeline: 'group',
        stream,
        group_id: String(groupId),
        author_id: authorId,
        post_id: Number(postId),
      });
    } catch (error) {
      console.warn('[realtime] Timeline event serialization failed:', error.message);
      return 0;
    }

    let deliveredCount = 0;
    for (const socket of streamSockets) {
      const userId = this.userIdBySocket.get(socket);
      if (!Number.isInteger(userId) || userId === authorId) continue;
      if (excludedUserIds.has(userId)) continue;
      if (this._sendSerializedToSocket(userId, socket, serializedEvent, 'timeline_post', GROUP_STREAM_SCOPES)) {
        deliveredCount += 1;
      }
    }
    return deliveredCount;
  }

  closeUser(userId, code = 1012, reason = 'Account maintenance') {
    const normalizedUserId = Number(userId);
    const sockets = this.connectionsByUser.get(normalizedUserId);
    if (!sockets) return 0;
    let closed = 0;
    for (const socket of sockets) {
      try {
        socket.close(code, reason);
        closed += 1;
      } catch (_) {
        // Socket may already be closed.
      }
      this.sessionHashBySocket.delete(socket);
      this.principalBySocket.delete(socket);
    }
    this.connectionsByUser.delete(normalizedUserId);
    return closed;
  }

  closeUserSession(userId, sessionTokenHash, code = 1012, reason = 'Session revoked') {
    const normalizedUserId = Number(userId);
    if (typeof sessionTokenHash !== 'string' || !sessionTokenHash) return 0;
    const sockets = this.connectionsByUser.get(normalizedUserId);
    if (!sockets) return 0;
    let closed = 0;
    for (const socket of Array.from(sockets)) {
      if (this.sessionHashBySocket.get(socket) !== sessionTokenHash) continue;
      try {
        socket.close(code, reason);
        closed += 1;
      } catch (_) {
        // Socket may already be closed.
      }
      this.sessionHashBySocket.delete(socket);
    }
    return closed;
  }

  startHeartbeat(intervalMs = 30000) {
    if (this._heartbeatTimer) return;
    this._heartbeatTimer = setInterval(() => {
      for (const [userId, sockets] of this.connectionsByUser.entries()) {
        for (const socket of Array.from(sockets)) {
          if (!socket || socket.readyState !== 1 || socket.isAlive === false) {
            this.unregister(userId, socket);
            try { socket.terminate(); } catch (_) {}
            continue;
          }
          socket.isAlive = false;
          try {
            socket.ping();
          } catch (_) {
            this.unregister(userId, socket);
            try { socket.terminate(); } catch (_) {}
          }
        }
      }
    }, intervalMs);
    this._heartbeatTimer.unref?.();
  }

  stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  closeAll(code = 1001, reason = 'Server shutting down') {
    this.inboxWakeups.closeAll();
    this.stopHeartbeat();
    for (const sockets of this.connectionsByUser.values()) {
      for (const socket of sockets) {
        try {
          socket.close(code, reason);
        } catch (_) {
          // Socket may have been closed concurrently.
        }
      }
    }
    this.connectionsByUser.clear();
  }
}

module.exports = ConnectionManager;
