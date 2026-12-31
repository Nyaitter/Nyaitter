'use strict';

const crypto = require('crypto');
const { attachDisplayRanks, publicDisplayRanks } = require('../utils/rankDisplay');
const { hasBlockedDmMember } = require('./DmVisibilityService');
const { hasBlockRelationship, findBlockedTargetIds } = require('../utils/blockRelationship');
const { normalizeBlockList } = require('../utils/blockList');
const { normalizeSpaceId, isActiveGroupMember } = require('./SpaceService');
const { createNotificationsIfAllowed } = require('./NotificationDeliveryService');
const { deliverDmEvent } = require('../utils/dmDelivery');
const { createKeyedLock } = require('../utils/keyedLock');
const { banGuestCallClient } = require('./GuestCallSessionService');

const STAGE_RECOVERY_RETRY_MS = 30000;
const STAGE_RECOVERY_DEFER_MS = 60 * 60 * 1000;
const DM_CALL_ANNOUNCE_INTERVAL_MS = 60 * 1000;
const DM_CALL_ANNOUNCE_USER_INTERVAL_MS = 10 * 1000;
const DM_CALL_RING_MS = 30000;
const STAGE_CHAT_MIN_INTERVAL_MS = 250;
const STAGE_REACTIONS = new Set(['👏', '❤️', '😂', '😮', '🔥', '🎉']);
const ROSTER_PUBLISH_MIN_INTERVAL_MS = 200;

function fail(statusCode, message) {
    throw Object.assign(new Error(message), { statusCode });
}

function stageSettings(space) {
    if (!space?.stage_settings) return null;
    let value;
    try { value = typeof space.stage_settings === 'string' ? JSON.parse(space.stage_settings) : space.stage_settings; }
    catch { return null; }
    return value?.version === 1 ? value : null;
}

function stagePayload(space) {
    const settings = stageSettings(space);
    if (!settings) return null;
    // 追放・モデレーションは内部の保存だけで、参加者への表示には出さない。
    const { banned_user_ids, banned_guest_keys, moderated_users, ...publicSettings } = settings;
    const rawOwnerId = space.ownerId ?? space.owner_id;
    const guestHostId = space.guestHostId ?? space.guest_host_id ?? null;
    return {
        id: String(space.id), name: space.name, description: space.description,
        owner_id: rawOwnerId === null || rawOwnerId === undefined ? null : Number(rawOwnerId),
        guest_host: Boolean(guestHostId),
        visibility: space.visibility,
        group_id: space.groupId ?? space.group_id ?? null,
        ...publicSettings,
        capabilities: { handQueue: settings.allow_hand_raise !== false, reactions: settings.allow_reactions !== false },
        // 過去に混じった null 等の汚染値は表示に出さない。
        speaker_ids: normalizeSpeakerIds(publicSettings.speaker_ids),
    };
}

// ステージのホストを指す識別子。ログイン済みのオーナーは数値 ID、
// ゲストのホストは作成時に発行した guest: 識別子を使う。
function stageHostId(space) {
    const guestHostId = space?.guestHostId ?? space?.guest_host_id ?? null;
    return guestHostId || (space?.ownerId ?? space?.owner_id ?? null);
}

// speaker_ids は正の整数のユーザーIDだけを保つ。ゲスト鍵や null・
// NaN が混じると JSON 化で null になり、役割判定を汚染するため落とす。
function normalizeSpeakerIds(value) {
    return [...new Set((Array.isArray(value) ? value : []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
}

// 追放・モデレーションは stage_settings に保存し、再起動や別プロセスでも効く。
// ステージ終了時に消える。kick の文言「ステージ終了まで再参加できません」と同じ範囲。
function stageBannedUserIds(settings) {
    return Array.isArray(settings?.banned_user_ids)
        ? [...new Set(settings.banned_user_ids.map(Number).filter(Number.isInteger))] : [];
}
function stageBannedGuestKeys(settings) {
    return Array.isArray(settings?.banned_guest_keys)
        ? [...new Set(settings.banned_guest_keys.map(String).filter(Boolean))] : [];
}
function stageModeratedUsers(settings) {
    const value = settings?.moderated_users;
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function persistedModerationFor(settings, userId) {
    const entry = stageModeratedUsers(settings)[String(userId)];
    if (!entry || typeof entry !== 'object') return null;
    return {
        forceMuted: entry.muted === true,
        forceCameraOff: entry.camera_off === true,
        chatDisabled: entry.chat_disabled === true,
    };
}
// 呼び出し側がステージロックを握っている前提で設定だけを書き換える。
async function updateStageSettings(db, id, mutate) {
    const space = await db.getSpaceById(id);
    const settings = stageSettings(space);
    if (!settings) return null;
    const next = JSON.parse(JSON.stringify(settings));
    mutate(next);
    if (JSON.stringify(next) === JSON.stringify(settings)) return space;
    return db.updateSpace(id, { stage_settings: JSON.stringify(next) });
}

// prefetchedGroupIds / prefetchedJoinedSpaceIds は「所属している」ことの
// 確定情報だけを渡す。集合に無い場合は従来どおり DB で確認する。
async function authorizeRoom(db, kind, id, userId, { joining = false, guestStageId = null, guestBanKey = null, guestRole = 'audience', prefetchedSpace = null, prefetchedBlockedIds = null, prefetchedGroupIds = null, prefetchedJoinedSpaceIds = null, prefetchedDm = undefined, prefetchedBlockedMember = null } = {}) {
    if (!id || String(id).length > 128) fail(400, '通話IDが正しくありません。');
    if (kind === 'stage') {
        if (!normalizeSpaceId(id)) fail(404, 'ステージが見つかりません。');
        const space = prefetchedSpace && String(prefetchedSpace.id) === String(id)
            ? prefetchedSpace
            : await db.getSpaceById(id);
        const stage = stagePayload(space);
        if (!stage) fail(404, 'ステージが見つかりません。');
        const isGuest = typeof userId === 'string' && userId.startsWith('guest:');
        const numericUserId = isGuest ? null : Number(userId);
        const guestHostId = space.guestHostId ?? space.guest_host_id ?? null;
        const isGuestHost = isGuest && guestHostId !== null && String(guestHostId) === String(userId)
            && guestRole === 'host' && guestStageId === String(id);
        if (isGuest) {
            if (!isGuestHost) {
                if (stage.visibility !== 'public' || !stage.allow_guest_join || guestStageId !== String(id)) fail(403, 'ゲスト参加は許可されていません。');
                if (guestBanKey && stageBannedGuestKeys(stageSettings(space)).includes(guestBanKey)) fail(403, 'このステージのセッションから追放されています。');
                if (guestRole === 'host' || (guestHostId !== null && String(guestHostId) === String(userId))) fail(403, 'ゲスト参加は許可されていません。');
            }
        } else {
            // グループ限定ステージはホストも現行のグループ所属が要る。
            // 禁止・脱退したホストのホスト権限はここで落とす。
            if (stage.visibility === 'group') {
                const allowed = prefetchedGroupIds?.has(String(stage.group_id))
                    || await isActiveGroupMember(db, stage.group_id, numericUserId);
                if (!allowed) fail(403, '参加権限がありません。');
            } else if (stage.visibility !== 'public' && stage.owner_id !== numericUserId) {
                const allowed = prefetchedJoinedSpaceIds?.has(String(id)) || Boolean(await db.getSpaceMember(id, numericUserId));
                if (!allowed) fail(403, '参加権限がありません。');
            }
            if (stage.owner_id !== null && stage.owner_id !== numericUserId) {
                const blocked = prefetchedBlockedIds
                    ? prefetchedBlockedIds.has(stage.owner_id)
                    : await hasBlockRelationship(db, numericUserId, stage.owner_id);
                if (blocked) fail(403, '参加できません。');
            }
        }
        if (joining && stage.status === 'ended') fail(409, 'このステージは終了しました。');
        return { kind, id, title: stage.name, owner_id: stage.owner_id, host_id: guestHostId || stage.owner_id,
            role: isGuestHost ? 'host' : isGuest ? 'audience' : stage.owner_id === numericUserId ? 'host' : (stage.speaker_ids || []).map(Number).includes(numericUserId) ? 'speaker' : 'audience', guest: isGuest, guestHost: isGuestHost, stage, settings: stageSettings(space) };
    }
    if (kind === 'dm') {
        const dm = prefetchedDm !== undefined
            ? prefetchedDm
            : typeof db.getGroupDmWindowMeta === 'function'
                ? await db.getGroupDmWindowMeta(id, { forCall: true })
                : await db.getGroupDm(id);
        if (!dm || !dm.member?.map(Number).includes(userId)) fail(403, 'このメッセージの通話には参加できません。');
        const accepted = dm.accepted ?? dm.unread?._accepted ?? dm.member;
        if (!accepted.map(Number).includes(userId)) fail(403, 'メッセージへの招待を承諾してから通話してください。');
        const blockedMember = prefetchedBlockedMember !== null
            ? prefetchedBlockedMember
            : await hasBlockedDmMember(db, userId, dm.member);
        if (blockedMember) fail(403, 'ブロック関係のあるメッセージでは通話できません。');
        return { kind, id, title: dm.title || 'メッセージの通話', role: 'member', dm };
    }
    fail(400, '通話の種類が正しくありません。');
}

class CallService {
    constructor(realtime, getDb, { now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, recover = true } = {}) {
        this.realtime = realtime;
        this.getDb = getDb;
        this.rooms = new Map();
        this.rateWindows = new WeakMap();
        this.rosterPublications = new WeakMap();
        this.rosterCoalesce = new WeakMap();
        this.queues = new WeakMap();
        this._runJoinSerialized = createKeyedLock({ maxWaitersPerKey: 512 });
        this._runStageSerialized = createKeyedLock({ maxWaitersPerKey: 512 });
        this.stageAbsenceTimers = new Map();
        this.stageHostAbsentSince = new Map();
        this.stageRecoveryFailures = new Map();
        this.now = now;
        this.setTimer = setTimer;
        this.clearTimer = clearTimer;
        this.disposed = false;
        // DM 通話ごとの「通知した相手」と「参加した相手」。通話終了時の不在着信の判定に使う。
        this.dmCallSessions = new Map();
        this.dmCallAnnouncements = new Map();
        if (recover) this.scheduleStageRecovery(0);
        // 直近のチャットメッセージID -> 送信者。削除権限の検証にだけ使う。
        this.chatMessages = new Map();
    }

    withStageLock(id, action) {
        return this._runStageSerialized(String(id), action);
    }

    clearStageAbsence(id) {
        const timer = this.stageAbsenceTimers.get(String(id));
        if (timer) this.clearTimer(timer.handle);
        this.stageAbsenceTimers.delete(String(id));
    }

    hasStageHost(id, ownerId) {
        return [...(this.rooms.get(`stage:${id}`)?.values() || [])].some(entry =>
            (ownerId === undefined || String(entry.user_id) === String(ownerId)) && entry.role === 'host'
            && !entry.watching && entry.socket.readyState === 1);
    }

    scheduleStageAbsence(id, deadline, delay = deadline - this.now()) {
        id = String(id);
        if (this.disposed || this.stageAbsenceTimers.get(id)?.deadline === deadline) return;
        this.clearStageAbsence(id);
        const timer = { deadline, handle: null };
        this.stageAbsenceTimers.set(id, timer);
        const run = async () => {
            try {
                await this.withStageLock(id, async () => {
                    if (this.disposed || this.stageAbsenceTimers.get(id) !== timer) return;
                    const space = await this.getDb().getSpaceById(id);
                    const settings = stageSettings(space);
                    if (!settings || settings.status === 'ended') {
                        await this.refreshStageUnlocked(id, space);
                        return;
                    }
                    if (settings.status !== 'live' || !settings.host_joined_at) {
                        this.clearStageAbsence(id);
                        return;
                    }
                    if (this.hasStageHost(id, stageHostId(space))) {
                        await this.syncStagePresence(id, space);
                        return;
                    }
                    const persistedDeadline = Date.parse(settings.host_absence_deadline);
                    if (persistedDeadline !== deadline) {
                        this.clearStageAbsence(id);
                        await this.syncStagePresence(id, space);
                        return;
                    }
                    if (this.now() < deadline) {
                        timer.handle = this.setTimer(run, deadline - this.now());
                        timer.handle?.unref?.();
                        return;
                    }
                    const updated = await this.getDb().updateSpace(id, { stage_settings: JSON.stringify({
                        ...settings, status: 'ended', ended_at: new Date(this.now()).toISOString(),
                        end_reason: 'host_absent', host_absent_since: null, host_absence_deadline: null,
                        banned_user_ids: [], banned_guest_keys: [], moderated_users: {},
                    }) });
                    await this.refreshStageUnlocked(id, updated);
                });
            } catch (error) {
                console.error('[calls] stage absence check failed:', error);
                if (!this.disposed && this.stageAbsenceTimers.get(id) === timer) {
                    timer.handle = this.setTimer(run, 30000);
                    timer.handle?.unref?.();
                }
            }
        };
        timer.handle = this.setTimer(run, Math.max(0, delay));
        timer.handle?.unref?.();
    }

    async syncStagePresence(id, space, absentAt = this.now()) {
        const settings = stageSettings(space);
        if (!settings || settings.status !== 'live') {
            this.clearStageAbsence(id);
            this.stageHostAbsentSince.delete(String(id));
            return;
        }
        const next = { ...settings };
        if (this.hasStageHost(id, stageHostId(space))) {
            this.stageHostAbsentSince.delete(String(id));
            next.host_joined_at ||= new Date(this.now()).toISOString();
            next.host_absent_since = null;
            next.host_absence_deadline = null;
        } else if (settings.host_joined_at) {
            const since = this.stageHostAbsentSince.get(String(id)) ?? absentAt;
            if (!Number.isFinite(Date.parse(settings.host_absence_deadline)) || since < Date.parse(settings.host_absent_since)) {
                next.host_absent_since = new Date(since).toISOString();
                next.host_absence_deadline = new Date(since + 10 * 60 * 1000).toISOString();
            }
        } else {
            this.stageHostAbsentSince.delete(String(id));
        }
        if (JSON.stringify(next) !== JSON.stringify(settings)) {
            await this.getDb().updateSpace(id, { stage_settings: JSON.stringify(next) });
        }
        const deadline = Date.parse(next.host_absence_deadline);
        if (next.host_joined_at && Number.isFinite(deadline)) this.scheduleStageAbsence(id, deadline);
        else this.clearStageAbsence(id);
    }

    stageConnectionRemoved(key) {
        if (!key.startsWith('stage:') || this.disposed) return;
        const id = key.slice(6);
        if (this.hasStageHost(id)) return;
        const absentAt = this.now();
        if (!this.stageHostAbsentSince.has(id)) this.stageHostAbsentSince.set(id, absentAt);
        const reconcile = () => this.withStageLock(id, async () => {
            await this.syncStagePresence(id, await this.getDb().getSpaceById(id), absentAt);
        }).catch(error => {
            console.error('[calls] stage presence update failed:', error);
            if (!this.disposed) {
                this.clearStageAbsence(id);
                const timer = { handle: null };
                timer.handle = this.setTimer(() => {
                    if (this.stageAbsenceTimers.get(id) === timer) return reconcile();
                }, 30000);
                timer.handle?.unref?.();
                this.stageAbsenceTimers.set(id, timer);
            }
        });
        void reconcile();
    }

    scheduleStageRecovery(delay) {
        this.stageRecoveryTimer = this.setTimer(async () => {
            if (this.disposed) return;
            const db = this.getDb();
            if (!db) { this.scheduleStageRecovery(1000); return; }
            let retrySoon = false;
            let nextDeferredAt = Infinity;
            try {
                for (let offset = 0; !this.disposed; offset += 100) {
                    const spaces = await db.listSpaces({ includePrivate: true, limit: 100, offset });
                    for (const space of spaces) {
                        if (!stageSettings(space)?.host_joined_at) continue;
                        // 1件の失敗で残りのステージの復旧を止めない。繰り返し失敗する
                        // ステージは間隔を空けて再試行し、その間も後続は処理する。
                        const failure = this.stageRecoveryFailures.get(String(space.id));
                        if (failure && failure.retryAfter > this.now()) {
                            nextDeferredAt = Math.min(nextDeferredAt, failure.retryAfter);
                            continue;
                        }
                        try {
                            await this.withStageLock(space.id, async () => {
                                await this.syncStagePresence(space.id, await db.getSpaceById(space.id));
                            });
                            this.stageRecoveryFailures.delete(String(space.id));
                        } catch (error) {
                            console.error(`[calls] stage presence recovery failed for space ${space.id}:`, error);
                            const count = (failure?.count || 0) + 1;
                            const retryAfter = count >= 2 ? this.now() + STAGE_RECOVERY_DEFER_MS : 0;
                            this.stageRecoveryFailures.set(String(space.id), { count, retryAfter });
                            if (retryAfter) nextDeferredAt = Math.min(nextDeferredAt, retryAfter);
                            else retrySoon = true;
                        }
                    }
                    if (spaces.length < 100) break;
                }
            } catch (error) {
                console.error('[calls] stage presence recovery failed:', error);
                if (!this.disposed) this.scheduleStageRecovery(STAGE_RECOVERY_RETRY_MS);
                return;
            }
            if (this.disposed) return;
            if (retrySoon) this.scheduleStageRecovery(STAGE_RECOVERY_RETRY_MS);
            else if (Number.isFinite(nextDeferredAt)) {
                this.scheduleStageRecovery(Math.max(0, nextDeferredAt - this.now()));
            }
        }, delay);
        this.stageRecoveryTimer?.unref?.();
    }

    dispose() {
        this.disposed = true;
        this.clearTimer(this.stageRecoveryTimer);
        for (const id of this.stageAbsenceTimers.keys()) this.clearStageAbsence(id);
        this.stageHostAbsentSince.clear();
        this.stageRecoveryFailures.clear();
    }

    async updateStage(id, update) {
        return this.withStageLock(id, async () => {
            const space = await this.getDb().getSpaceById(id);
            const settings = stageSettings(space);
            if (!settings) fail(404, 'ステージが見つかりません。');
            const next = await update(space, { ...settings });
            const updated = JSON.stringify(next) === JSON.stringify(settings) ? space
                : await this.getDb().updateSpace(id, { stage_settings: JSON.stringify(next) });
            await this.refreshStageUnlocked(id, updated);
            return updated;
        });
    }

    rememberChatMessage(key, id, userId) {
        this.chatMessages.set(id, { key, userId, at: Date.now() });
        if (this.chatMessages.size <= 2000) return;
        const cutoff = Date.now() - 30 * 60 * 1000;
        for (const [messageId, info] of this.chatMessages) {
            if (info.at < cutoff) this.chatMessages.delete(messageId);
        }
        while (this.chatMessages.size > 2000) {
            const oldest = this.chatMessages.keys().next().value;
            if (oldest === undefined) break;
            this.chatMessages.delete(oldest);
        }
    }

    send(socket, event) {
        if (socket.readyState === 1 && socket.bufferedAmount < 1024 * 1024) socket.send(JSON.stringify(event));
    }

    async roster(room = new Map()) {
        const records = [...room.values()].map(entry => ({ id: entry.guest ? null : entry.user_id, entry }));
        await attachDisplayRanks(this.getDb(), records);
        return this.serializeRoster(room, records, record => record);
    }

    async roomDetails(key, userIds) {
        const room = this.rooms.get(key) || new Map();
        const records = [...room.values()].map(entry => ({ id: entry.guest ? null : Number(entry.user_id), entry }));
        const ids = new Set(userIds);
        for (const { id } of records) {
            if (Number.isSafeInteger(id) && id > 0) ids.add(id);
        }
        const db = this.getDb();
        const users = ids.size ? (await db.getUsersByIds([...ids])).filter(Boolean) : [];
        const usersById = new Map(users.map(user => [Number(user.id), user]));
        await attachDisplayRanks(db, users);
        const participants = this.serializeRoster(room, records, record => usersById.get(record.id));
        return { usersById, participants };
    }

    serializeRoster(room, records, rankRecord) {
        return records.filter(record => room.get(record.entry.user_id) === record.entry).map(record => {
            const { user_id, name, handle, nyaitterId, handleId, guest, role, muted, camera, screenStreamId, screenTrackId, screenLabel, chatDisabled, forceMuted, forceCameraOff, forcePinned } = record.entry;
            return {
                user_id, name, handle, nyaitter_id: nyaitterId || null, handle_id: handleId || null, guest: Boolean(guest), role,
                display_ranks: publicDisplayRanks(rankRecord(record)),
                muted: Boolean(muted || forceMuted), camera: Boolean(camera && !forceCameraOff),
                chat_disabled: Boolean(chatDisabled), force_muted: Boolean(forceMuted),
                force_camera_off: Boolean(forceCameraOff), force_pinned: Boolean(forcePinned),
                screen_stream_id: screenStreamId || null, screen_track_id: screenTrackId || null, screen_label: screenLabel || null,
            };
        });
    }

    publish(key, event) {
        const room = this.rooms.get(key);
        if (!room || room.size === 0) return;
        const serialized = JSON.stringify({ ...event, room: key });
        for (const entry of room.values()) {
            if (entry.socket.readyState === 1 && entry.socket.bufferedAmount < 1024 * 1024) entry.socket.send(serialized);
        }
    }

    // 状態変更による名簿の再計算と全員への配信は、連打で繰り返されないよう
    // 間隔を空けてまとめる。参加と退出の配信は従来どおり即時に行う。
    async publishRoster(key, { coalesce = false } = {}) {
        const room = this.rooms.get(key);
        if (!room) return;
        if (coalesce) {
            const now = this.now();
            let state = this.rosterCoalesce.get(room);
            if (!state) this.rosterCoalesce.set(room, state = { at: 0, timer: null });
            if (now - state.at < ROSTER_PUBLISH_MIN_INTERVAL_MS) {
                if (!state.timer) {
                    state.timer = setTimeout(() => {
                        state.timer = null;
                        state.at = this.now();
                        void this.publishRoster(key).catch(error => console.error('[calls] roster update failed:', error));
                    }, ROSTER_PUBLISH_MIN_INTERVAL_MS - (now - state.at));
                    state.timer.unref?.();
                }
                return;
            }
            state.at = now;
        }
        const publication = {};
        this.rosterPublications.set(room, publication);
        const roster = await this.roster(room);
        if (this.rooms.get(key) === room && this.rosterPublications.get(room) === publication) {
            this.publish(key, { type: 'call:roster', roster });
        }
    }

    // 通話開始の知らせは会話ごとと発信者ごとに間隔を空ける。参加と退出の
    // 繰り返しで履歴と通知が量産されないようにする。
    _shouldAnnounceDmCall(dmId, userId) {
        const now = this.now();
        const dmKey = `dm:${dmId}`;
        const userKey = `user:${userId}`;
        if (now - (this.dmCallAnnouncements.get(dmKey) || 0) < DM_CALL_ANNOUNCE_INTERVAL_MS) return false;
        if (now - (this.dmCallAnnouncements.get(userKey) || 0) < DM_CALL_ANNOUNCE_USER_INTERVAL_MS) return false;
        for (const key of [dmKey, userKey]) {
            this.dmCallAnnouncements.delete(key);
            this.dmCallAnnouncements.set(key, now);
        }
        if (this.dmCallAnnouncements.size > 10000) {
            for (const [key, at] of this.dmCallAnnouncements) {
                if (now - at >= DM_CALL_ANNOUNCE_INTERVAL_MS) this.dmCallAnnouncements.delete(key);
            }
            while (this.dmCallAnnouncements.size > 10000) {
                this.dmCallAnnouncements.delete(this.dmCallAnnouncements.keys().next().value);
            }
        }
        return true;
    }

    disconnect(socket) {
        for (const [key, room] of this.rooms) {
            let removed = false;
            let hostRemoved = false;
            for (const [id, entry] of room) if (entry.socket === socket) {
                room.delete(id); removed = true; hostRemoved ||= entry.role === 'host';
            }
            if (!room.size) { this.rooms.delete(key); this.finalizeDmCall(key); }
            else if (removed) void this.publishRoster(key).catch(error => console.error('[calls] roster update failed:', error));
            if (hostRemoved) this.stageConnectionRemoved(key);
        }
    }

    closeInvite(session, uid) {
        if (!session?.invites.has(uid)) return;
        const notificationId = session.invites.get(uid);
        session.invites.delete(uid);
        this.realtime?.sendToUser?.(uid, {
            type: 'call:invite-closed', id: session.dmId, notification_id: notificationId,
        });
    }

    // DM 通話が終わったとき、通知したのに最後まで参加しなかったメンバーがいれば
    // 不在着信として会話に残す。
    finalizeDmCall(key) {
        const session = this.dmCallSessions.get(key);
        if (!session) return;
        this.dmCallSessions.delete(key);
        for (const uid of session.invites.keys()) this.closeInvite(session, uid);
        const missed = [...session.notified].filter(uid => !session.joined.has(uid) && !session.declined.has(uid));
        if (!missed.length) return;
        void (async () => {
            try {
                const db = this.getDb();
                const msg = { id: crypto.randomUUID(), type: 'system', userid: session.callerId,
                    content: '不在着信がありました。', created_at: new Date().toISOString() };
                const appended = await db.appendToGroupDm(session.dmId, msg, session.callerId);
                const members = (appended?.member?.length ? appended.member : [...session.notified, session.callerId]).map(Number);
                await deliverDmEvent(db, this.realtime, members, {
                    type: 'dm_message',
                    dm_id: String(session.dmId),
                    message: msg,
                    ...(session.sender ? { sender: session.sender } : {}),
                }, msg);
                await Promise.all(members.map((uid) => this.realtime.publishDmUnreadCount(uid, db)));
            } catch (error) {
                console.warn('[calls] missed call record failed:', error.message);
            }
        })();
    }

    disconnectRoom(key, socket) {
        const room = this.rooms.get(key);
        if (!room) return false;
        let removed = false;
        let hostRemoved = false;
        for (const [id, entry] of room) {
            if (entry.socket === socket) {
                room.delete(id);
                removed = true;
                hostRemoved ||= entry.role === 'host';
            }
        }
        if (!room.size) { this.rooms.delete(key); this.finalizeDmCall(key); }
        else if (removed) void this.publishRoster(key).catch(error => console.error('[calls] roster update failed:', error));
        if (hostRemoved) this.stageConnectionRemoved(key);
        return removed;
    }

    resolveRoomKey(message) {
        if (typeof message?.room === 'string' && message.room) return message.room;
        if (typeof message?.kind !== 'string' || !message.kind) return null;
        if (message.id === undefined || message.id === null || message.id === '') return null;
        return `${message.kind}:${String(message.id)}`;
    }

    refreshStage(id) {
        return this.withStageLock(id, () => this.refreshStageUnlocked(id));
    }

    async stageIdsForGroup(groupId) {
        const ids = [];
        for (const key of this.rooms.keys()) {
            if (!key.startsWith('stage:')) continue;
            const id = key.slice(6);
            const space = await this.getDb().getSpaceById(id).catch(() => null);
            if (String(space?.groupId ?? space?.group_id ?? '') === String(groupId)) ids.push(id);
        }
        return ids;
    }

    async refreshStagesForGroup(groupId, knownIds = null) {
        const ids = knownIds || await this.stageIdsForGroup(groupId);
        await Promise.all(ids.map((id) => this.refreshStage(id).catch(() => {})));
    }

    async removeGroupStageSpeakers(groupId, userIds) {
        const targets = [...new Set((userIds || []).map(Number)
            .filter((id) => Number.isSafeInteger(id) && id > 0))];
        if (targets.length === 0) return;
        const db = this.getDb();
        for (let offset = 0; ; offset += 100) {
            const spaces = await db.listSpaces({ groupIds: [groupId], includePrivate: true, limit: 100, offset });
            if (!spaces || spaces.length === 0) break;
            for (const space of spaces) {
                await this.updateStage(space.id, (stageSpace, settings) => {
                    settings.speaker_ids = (settings.speaker_ids || []).map(Number)
                        .filter((uid) => Number.isSafeInteger(uid) && uid > 0 && !targets.includes(uid));
                    return settings;
                }).catch(() => {});
            }
            if (spaces.length < 100) break;
        }
    }

    async refreshStageUnlocked(id, space = undefined) {
        const key = `stage:${id}`;
        if (space === undefined) space = await this.getDb().getSpaceById(id);
        const stage = stagePayload(space);
        if (!stage || stage.status === 'ended') {
            this.clearStageAbsence(id);
            this.stageHostAbsentSince.delete(String(id));
            this.publish(key, { type: 'call:ended', message: stage ? 'このステージは終了しました。' : 'ステージが削除されました。' });
            this.rooms.delete(key);
            for (const [messageId, info] of this.chatMessages) if (info.key === key) this.chatMessages.delete(messageId);
            return;
        }
        await this.syncStagePresence(id, space);
        const room = this.rooms.get(key);
        if (!room) return;
        // スペース本体と所有者とのブロック関係は参加者全員で共通なので1回だけ引く。
        // 参加者ごとの判定は並行に行い、部屋への反映は従来の順序で行う。
        const db = this.getDb();
        const entries = [...room.entries()];
        const blockedParticipantIds = stage.owner_id !== null && stage.owner_id !== undefined
            ? await findBlockedTargetIds(
                db, stage.owner_id, entries.map(([uid]) => uid).filter((uid) => typeof uid === 'number'),
            ).catch(() => null)
            : null;
        const results = await Promise.all(entries.map(async ([uid, entry]) => {
            try {
                const info = await authorizeRoom(db, 'stage', id, uid, {
                    joining: true,
                    guestStageId: entry.guestStageId,
                    guestBanKey: entry.guestBanKey || null,
                    guestRole: entry.guestHost ? 'host' : 'audience',
                    prefetchedSpace: space,
                    prefetchedBlockedIds: blockedParticipantIds
                        ? (blockedParticipantIds.has(Number(uid)) ? new Set([stage.owner_id]) : new Set())
                        : null,
                });
                // 別プロセスで追放された参加者も、次回の再検証で退出させる。
                if (typeof uid === 'number' && stageBannedUserIds(stageSettings(space)).includes(uid)) {
                    fail(403, 'このステージのセッションから追放されています。');
                }
                return { uid, entry, info };
            } catch (error) {
                return { uid, entry, error };
            }
        }));
        let stageStatus = null;
        for (const { uid, entry, info, error } of results) {
            if (room.get(uid) !== entry) continue;
            try {
                if (error) throw error;
                stageStatus = info.stage.status;
                if (info.role === 'audience' && entry.screenStreamId) {
                    entry.screenStreamId = null;
                    entry.screenTrackId = null;
                    entry.screenLabel = null;
                    this.publish(key, { type: 'call:screen', user_id: uid, active: false });
                }
                if (entry.role !== info.role) {
                    entry.role = info.role;
                    entry.raisedAt = null;
                    entry.muted = true;
                    entry.camera = false;
                }
            } catch (error) {
                if (!error.statusCode) throw error;
                this.send(entry.socket, { type: 'call:ended', room: key, message: error.message });
                room.delete(uid);
            }
        }
        if (!room.size) this.rooms.delete(key);
        else {
            await this.publishRoster(key);
            if (stageStatus) this.publish(key, { type: 'call:stage', status: stageStatus });
        }
    }

    async refreshDm(id) {
        const key = `dm:${id}`;
        const room = this.rooms.get(key);
        if (!room) return;
        // 会話本体とメンバーのブロック関係は参加者全員で共通なので1回だけ引く。
        const db = this.getDb();
        const dm = typeof db.getGroupDmWindowMeta === 'function'
            ? await db.getGroupDmWindowMeta(String(id), { forCall: true })
            : await db.getGroupDm(String(id));
        let blockedByUserId = null;
        if (dm?.member?.length && typeof db.getUsersByIds === 'function') {
            try {
                const memberIds = [...new Set(dm.member.map(Number).filter(Number.isInteger))];
                const users = await db.getUsersByIds(memberIds);
                const usersById = new Map((users || []).filter(Boolean).map((user) => [Number(user.id), user]));
                if (memberIds.every((memberId) => usersById.has(memberId))) {
                    const blockSets = new Map(memberIds.map((memberId) => [
                        memberId,
                        new Set(normalizeBlockList(usersById.get(memberId)?.block, memberId)),
                    ]));
                    blockedByUserId = new Map(memberIds.map((memberId) => [
                        memberId,
                        memberIds.some((otherId) => otherId !== memberId
                            && (blockSets.get(memberId).has(otherId) || blockSets.get(otherId).has(memberId))),
                    ]));
                }
            } catch (_) {
                blockedByUserId = null;
            }
        }
        const entries = [...room.entries()];
        const results = await Promise.all(entries.map(async ([uid, entry]) => {
            try {
                await authorizeRoom(db, 'dm', String(id), uid, {
                    prefetchedDm: dm,
                    prefetchedBlockedMember: blockedByUserId ? Boolean(blockedByUserId.get(Number(uid))) : null,
                });
                return { uid, entry };
            } catch (error) {
                return { uid, entry, error };
            }
        }));
        for (const { uid, entry, error } of results) {
            if (!error || room.get(uid) !== entry) continue;
            if (!error.statusCode) throw error;
            this.send(entry.socket, { type: 'call:ended', room: key, message: 'メッセージの参加権限が変更されたため通話から退出しました。' });
            room.delete(uid);
        }
        if (!room.size) { this.rooms.delete(key); this.finalizeDmCall(key); }
        else await this.publishRoster(key);
    }

    handle(socket, userId, message, guestStageId = null, guestBanKey = null, guestRole = 'audience') {
        if (!message?.type?.startsWith('call:')) return Promise.resolve();
        let rate = this.rateWindows.get(socket);
        if (!rate || Date.now() - rate.at > 10000) this.rateWindows.set(socket, rate = { at: Date.now(), count: 0 });
        if (++rate.count > 1000) { socket.close(1008, 'Too many call messages'); return Promise.resolve(); }
        const previous = this.queues.get(socket) || Promise.resolve();
        const next = previous.then(async () => {
            if (socket.readyState !== 1) return;
            const stageKey = message.type === 'call:leave' ? this.resolveRoomKey(message)
                : message.kind === 'stage' ? `stage:${message.id}` : null;
            if (stageKey?.startsWith('stage:')) {
                if (message.type === 'call:signal') return this.process(socket, userId, message, guestStageId, guestBanKey, guestRole);
                return this.withStageLock(stageKey.slice(6), () => this.process(socket, userId, message, guestStageId, guestBanKey, guestRole));
            }
            if (!['call:join', 'call:watch', 'call:decline'].includes(message.type)) return this.process(socket, userId, message, guestStageId, guestBanKey, guestRole);
            const key = `${message.kind}:${message.id}`;
            await this._runJoinSerialized(key, () => this.process(socket, userId, message, guestStageId, guestBanKey, guestRole));
        }).catch(error => {
            this.send(socket, { type: 'call:error', room: this.resolveRoomKey(message), request_id: message.request_id, message: error.statusCode ? error.message : '通話の処理に失敗しました。' });
            if (!error.statusCode) console.error('[calls]', error);
        });
        this.queues.set(socket, next);
        void next.finally(() => { if (this.queues.get(socket) === next) this.queues.delete(socket); });
        return next;
    }

    async process(socket, userId, message, guestStageId = null, guestBanKey = null, guestRole = 'audience') {
        if (message.type === 'call:leave') {
            const leaveKey = this.resolveRoomKey(message);
            if (!leaveKey) this.disconnect(socket);
            else this.disconnectRoom(leaveKey, socket);
            return;
        }
        const kind = message.kind;
        const id = String(message.id || '');
        if (id.length > 100) fail(400, '通話IDが正しくありません。');
        const key = `${kind}:${id}`;
        const db = this.getDb();
        const info = await authorizeRoom(db, kind, id, userId, { joining: true, guestStageId, guestBanKey, guestRole });
        if (kind === 'stage' && !info.guest && stageBannedUserIds(info.settings).includes(Number(userId))) fail(403, 'このステージのセッションから追放されています。');
        if (socket.readyState !== 1) return;
        if (message.type === 'call:decline' && kind === 'dm') {
            const session = this.dmCallSessions.get(key);
            const uid = Number(userId);
            if (!session?.invites.has(uid) || session.joined.has(uid)) return;
            if (message.notification_id != null && String(message.notification_id) !== String(session.invites.get(uid))) return;
            session.declined.add(uid);
            this.closeInvite(session, uid);
            const caller = this.rooms.get(key)?.get(session.callerId);
            if (caller) this.send(caller.socket, { type: 'call:declined', room: key, from: uid });
            return;
        }
        if (message.type === 'call:watch' && info.stage?.status === 'live') message.type = 'call:join';
        if (message.type === 'call:watch') {
            if (kind !== 'stage' || info.role !== 'audience' || info.stage.status !== 'scheduled') fail(409, 'このステージは待機できません。');
            const room = this.rooms.get(key) || new Map();
            const existing = room.get(userId);
            if (existing && existing.socket !== socket) fail(409, '別のタブでこのステージを開いています。');
            if (!existing) {
                const user = info.guest ? null : await db.getUserById(userId);
                if (socket.readyState !== 1) return;
                room.set(userId, { socket, user_id: userId, name: info.guest ? 'ゲスト' : user?.name || `ユーザー ${userId}`, guest: info.guest, guestStageId, guestBanKey, guestHost: Boolean(info.guestHost), role: 'audience', muted: true, camera: false, watching: true });
            }
            this.rooms.set(key, room);
            this.send(socket, { type: 'call:watching', room: key });
            // 待機済みの接続からの再送は名簿を再配信しない。
            if (!existing || !existing.watching) await this.publishRoster(key);
            return;
        }
        if (message.type === 'call:join') {
            const currentRoom = this.rooms.get(key);
            const existing = currentRoom?.get(userId);
            if (existing?.socket === socket) {
                const user = info.guest ? null : await db.getUserById(userId);
                // 待機からの移行など、参加行が作り直されていない再参加では
                // 保存済みのモデレーションを参加行へ戻す。
                if (kind === 'stage' && !info.guest) {
                    const persisted = persistedModerationFor(info.settings, userId);
                    if (persisted) {
                        existing.forceMuted = persisted.forceMuted;
                        existing.forceCameraOff = persisted.forceCameraOff;
                        existing.chatDisabled = persisted.chatDisabled;
                    }
                }
                const next = {
                    role: info.role,
                    guestHost: Boolean(info.guestHost),
                    muted: info.role === 'audience' || existing.forceMuted || message.muted !== false,
                    camera: info.role !== 'audience' && !existing.forceCameraOff && Boolean(message.camera),
                    watching: false,
                    name: user?.name || existing.name || (info.guest ? 'ゲスト' : `ユーザー ${userId}`),
                    handle: user?.scid || user?.username || existing.handle || (info.guest ? 'ゲスト' : `ユーザー ${userId}`),
                    nyaitterId: user?.nyaitter_id || user?.nyaitterId || existing.nyaitterId || user?.id || null,
                    handleId: user?.handle_id || existing.handleId || null,
                };
                // 状態が変わらない再参加は、参加者全員への名簿配信とステージの
                // 状態同期を繰り返さない。本人への参加応答は従来どおり返す。
                const changed = Object.keys(next).some((field) => (field === 'watching' ? Boolean(existing[field]) : existing[field]) !== next[field]);
                Object.assign(existing, next);
                if (kind === 'stage' && changed) await this.syncStagePresence(id, await db.getSpaceById(id));
                if (socket.readyState !== 1) return;
                const roster = await this.roster(currentRoom);
                if (this.rooms.get(key) !== currentRoom || currentRoom.get(userId) !== existing) return;
                this.dmCallSessions.get(key)?.joined.add(Number(userId));
                this.send(socket, { type: 'call:joined', room: key, role: existing.role, ringing: false, owner_id: info.host_id ?? info.owner_id, roster, request_id: message.request_id });
                if (changed) await this.publishRoster(key, { coalesce: true });
                return;
            }
            if (existing) fail(409, '別のタブでこの通話に参加しています。');
            this.disconnectRoom(key, socket);
            const user = info.guest ? null : await db.getUserById(userId);
            if (socket.readyState !== 1) return;
            const first = !this.rooms.get(key)?.size;
            if (kind === 'dm' && message.require_active === true && (first || (message.notification_id != null
                && String(this.dmCallSessions.get(key)?.invites.get(Number(userId))) !== String(message.notification_id)))) {
                fail(409, '通話は終了しました。');
            }
            let announcement = null;
            if (first && kind === 'dm' && this._shouldAnnounceDmCall(id, userId)) {
                const msg = { id: crypto.randomUUID(), type: 'system', userid: userId,
                    content: '通話を開始しました。メッセージ右上の通話ボタンから参加できます。', created_at: new Date().toISOString() };
                await db.appendToGroupDm(id, msg, userId);
                const accepted = info.dm.accepted ?? info.dm.unread?._accepted ?? info.dm.member;
                const callType = info.dm.member.length > 2 ? 'group_call' : 'dm_call';
                await attachDisplayRanks(db, [user]);
                const sender = { id: userId, name: user?.name || '', display_ranks: publicDisplayRanks(user) };
                const acceptedIds = accepted.map(Number);
                await deliverDmEvent(db, this.realtime, acceptedIds, {
                    type: 'dm_message',
                    dm_id: String(id),
                    message: msg,
                    sender,
                }, msg);
                await Promise.all(acceptedIds.map((uid) => this.realtime.publishDmUnreadCount(uid, db)));
                announcement = {
                    sender, callType,
                    recipients: [...new Set(acceptedIds)].filter(uid => uid !== Number(userId)),
                };
            }
            const confirmed = await authorizeRoom(db, kind, id, userId, { joining: true, guestStageId, guestBanKey, guestRole });
            info.role = confirmed.role;
            if (socket.readyState !== 1) return;
            if (kind === 'dm' && message.require_active === true && this.rooms.get(key) !== currentRoom) fail(409, '通話は終了しました。');
            if (!this.rooms.has(key)) this.rooms.set(key, new Map());
            const room = this.rooms.get(key);
            const persisted = kind === 'stage' && !info.guest
                ? persistedModerationFor(confirmed.settings, userId) : null;
            room.set(userId, { socket, user_id: userId, name: user?.name || (info.guest ? 'ゲスト' : `ユーザー ${userId}`), guest: info.guest, guestStageId, guestBanKey, guestHost: Boolean(info.guestHost),
                handle: user?.scid || user?.username || user?.name || (info.guest ? 'ゲスト' : `ユーザー ${userId}`), nyaitterId: user?.nyaitter_id || user?.nyaitterId || user?.id || null, handleId: user?.handle_id || null, role: info.role,
                muted: info.role === 'audience' || Boolean(persisted?.forceMuted) || message.muted !== false,
                camera: info.role !== 'audience' && !persisted?.forceCameraOff && Boolean(message.camera), transcriptionEnabled: false,
                chatDisabled: Boolean(persisted?.chatDisabled), forceMuted: Boolean(persisted?.forceMuted), forceCameraOff: Boolean(persisted?.forceCameraOff) });
            // 先に部屋を登録し、着信直後の参加確認でも通話中と分かるようにする。
            if (announcement) {
                const { sender, callType, recipients } = announcement;
                const session = {
                    dmId: id, callerId: userId, sender,
                    notified: new Set(), invites: new Map(), declined: new Set(), joined: new Set([Number(userId)]),
                };
                this.dmCallSessions.set(key, session);
                try {
                    const created = await createNotificationsIfAllowed(db, recipients.map(uid => ({
                        userId: uid, type: callType, fromUserId: userId, target: { kind: 'dm', id },
                    })));
                    created.forEach((notice, index) => {
                        if (!notice) return;
                        const uid = recipients[index];
                        session.notified.add(uid);
                        session.invites.set(uid, notice.id);
                        if (this.dmCallSessions.get(key) !== session) this.closeInvite(session, uid);
                    });
                } catch (error) {
                    console.warn('[calls] call notification delivery failed:', error.message);
                }
            }
            if (kind === 'stage') {
                try { await this.syncStagePresence(id, await db.getSpaceById(id)); }
                catch (error) { this.disconnectRoom(key, socket); throw error; }
            }
            if (socket.readyState !== 1) return;
            const roster = await this.roster(room);
            if (this.rooms.get(key) !== room || room.get(userId)?.socket !== socket) return;
            const session = this.dmCallSessions.get(key);
            session?.joined.add(Number(userId));
            this.closeInvite(session, Number(userId));
            this.send(socket, { type: 'call:joined', room: key, role: info.role, ...(kind === 'dm' ? { ringing: Boolean(announcement) } : {}), owner_id: info.host_id ?? info.owner_id, roster, request_id: message.request_id });
            if (kind === 'stage' && info.role === 'host') {
                const queue = [...room.values()].filter(member => member.raisedAt != null && member.role === 'audience')
                    .map(member => ({ user_id: member.user_id, name: member.name, raisedAt: member.raisedAt }));
                this.send(socket, { type: 'call:hand-queue', room: key, queue });
            }
            await this.publishRoster(key);
            return;
        }
        // 呼び出しを拒否したことを発信者へ伝える。参加前の相手でも届くよう、
        // 参加者チェックより前で扱う（権限は上の authorizeRoom で確認済み）。
        if (message.type === 'call:decline') {
            if (kind !== 'dm') fail(400, '操作が正しくありません。');
            const currentRoom = this.rooms.get(key);
            if (!currentRoom || currentRoom.size === 0) return;
            if (currentRoom.has(userId)) return;
            this.publish(key, { type: 'call:declined', from: Number(userId) });
            return;
        }
        const room = this.rooms.get(key);
        const entry = room?.get(userId);
        if (!entry || entry.socket !== socket) fail(403, '通話に参加してください。');
        if (entry.role !== info.role) { await this.refreshStageUnlocked(id); fail(409, '発言権が変更されました。'); }
        // DM 通話で独立した一時チャットに書き込むと通常のメッセージに届かない。
        // 旧クライアントにも成功を返さず、通常のメッセージの操作へ案内する。
        // ステージのコメント・その管理と、両通話の文字起こしは従来どおり。
        if (kind === 'dm' && ['call:chat', 'call:chat-delete', 'call:chat-clear'].includes(message.type)) {
            fail(409, 'DM通話のチャットはメッセージに統合されました。クライアントを更新し、通常のメッセージを使用してください。');
        }
        if (message.type === 'call:ring') {
            if (kind !== 'dm') fail(400, '操作が正しくありません。');
            const accepted = (info.dm.accepted ?? info.dm.unread?._accepted ?? info.dm.member).map(Number);
            const targets = accepted.filter(uid => uid !== Number(userId) && !room.has(uid) && !room.has(String(uid)));
            if (targets.length === 0) return;
            if (this.realtime && typeof this.realtime.sendToUsers === 'function') {
                const title = info.dm.title || '';
                this.realtime.sendToUsers(targets, {
                    type: 'call:ring', room: key, kind: 'dm', id,
                    from: Number(userId), from_name: entry.name || '', title,
                    ring_ms: DM_CALL_RING_MS,
                });
            }
            return;
        }
        if (message.type === 'call:signal') {
            const target = room.get(message.to) || room.get(Number(message.to));
            if (!target || target.user_id === userId) return;
            if (kind === 'stage' && String(userId) !== String(info.host_id) && String(target.user_id) !== String(info.host_id)) fail(403, 'ステージの接続先が正しくありません。');
            const data = message.data;
            if (!data || typeof data !== 'object') fail(400, 'シグナルが正しくありません。');
            if (data.reset === true) {
                const now = this.now();
                entry.mediaResets ??= new WeakMap();
                const last = entry.mediaResets.get(target);
                if (last != null && now - last < 3000) return;
                entry.mediaResets.set(target, now);
                this.send(target.socket, { type: 'call:signal', room: key, from: userId, data: { reset: true } });
                return;
            }
            if (data.description) {
                const { type, sdp } = data.description;
                if (!['offer', 'answer'].includes(type) || typeof sdp !== 'string' || sdp.length > 50000) fail(400, 'SDPが正しくありません。');
                if (info.role === 'audience') {
                    const sections = sdp.split(/\r?\nm=/).slice(1);
                    const mediaSections = sections.filter(section => /^(audio|video) /.test(section));
                    const sendsMedia = mediaSections.length === 0 || mediaSections.some((section) => {
                        const directions = [...section.matchAll(/(?:^|\r?\n)a=(sendrecv|sendonly|recvonly|inactive)(?:\r?\n|$)/g)]
                            .map(match => match[1]);
                        return directions.length === 0
                            || directions.some(direction => direction === 'sendrecv' || direction === 'sendonly');
                    });
                    if (sendsMedia) fail(403, '視聴者は音声・映像を送信できません。');
                }
            } else if (!data.candidate || typeof data.candidate.candidate !== 'string' || data.candidate.candidate.length > 4000) fail(400, 'ICEが正しくありません。');
            this.send(target.socket, { type: 'call:signal', room: key, from: userId, data });
        } else if (message.type === 'call:hand') {
            if (kind !== 'stage' || info.role !== 'audience' || entry.guest || entry.watching) fail(403, '挙手できません。');
            const raised = message.raised === true;
            if (raised && info.settings.allow_hand_raise === false) fail(403, '挙手できません。');
            if (raised === (entry.raisedAt != null)) return;
            entry.raisedAt = raised ? this.now() : null;
            const hand = { type: 'call:hand', room: key, user_id: userId, name: entry.name, raised, at: entry.raisedAt };
            this.send(socket, hand);
            const host = room.get(info.owner_id);
            if (host) this.send(host.socket, hand);
        } else if (message.type === 'call:reaction') {
            if (kind !== 'stage' || entry.guest || entry.chatDisabled || entry.watching) fail(403, 'リアクションできません。');
            if (info.settings.allow_reactions === false) fail(403, 'リアクションできません。');
            if (!STAGE_REACTIONS.has(message.emoji)) fail(400, 'リアクションが正しくありません。');
            const now = this.now();
            if (entry.lastReactionAt != null && now - entry.lastReactionAt < STAGE_CHAT_MIN_INTERVAL_MS) return;
            entry.lastReactionAt = now;
            this.publish(key, { type: 'call:reaction', user_id: userId, emoji: message.emoji });
        } else if (message.type === 'call:state') {
            const muted = info.role === 'audience' || entry.forceMuted || Boolean(message.muted);
            const camera = info.role !== 'audience' && !entry.forceCameraOff && Boolean(message.camera);
            const transcriptionEnabled = message.transcription_enabled !== undefined
                ? Boolean(message.transcription_enabled)
                : entry.transcriptionEnabled;
            // 状態が変わらない通知は配信しない。同じ内容の連投で参加者全員への
            // 名簿配信と DB 参照が繰り返されるのを防ぐ。
            if (muted === entry.muted && camera === entry.camera && transcriptionEnabled === entry.transcriptionEnabled) return;
            entry.muted = muted;
            entry.camera = camera;
            entry.transcriptionEnabled = transcriptionEnabled;
            await this.publishRoster(key, { coalesce: true });
        } else if (message.type === 'call:moderate') {
            if (kind !== 'stage' || info.role !== 'host') fail(403, 'ホストのみ操作できます。');
            const targetId = String(message.target || '');
            const action = String(message.action || '');
            if (!['mute', 'camera', 'chat', 'kick', 'pin', 'promote', 'demote', 'reject-hand'].includes(action)) fail(400, '操作が正しくありません。');
            const target = [...room.values()].find(candidate => String(candidate.user_id) === targetId);
            if (!target) fail(404, '対象ユーザーが見つかりません。');
            if (target === entry && action !== 'pin') fail(404, '対象ユーザーが見つかりません。');
            if (target.role === 'host' && action !== 'pin') fail(404, '対象ユーザーが見つかりません。');
            if (action === 'reject-hand') {
                if (target.raisedAt == null) return;
                target.raisedAt = null;
                const rejected = { type: 'call:hand-reject', room: key, user_id: target.user_id };
                this.send(target.socket, rejected);
                this.send(socket, rejected);
                return;
            }
            if (action === 'kick') {
                const guestBanKey = target.guest ? banGuestCallClient(id, target.user_id) : false;
                await updateStageSettings(db, id, (settings) => {
                    if (!target.guest) {
                        settings.banned_user_ids = [...new Set([...stageBannedUserIds(settings), Number(target.user_id)])];
                    }
                    if (guestBanKey) {
                        settings.banned_guest_keys = [...new Set([...stageBannedGuestKeys(settings), guestBanKey])];
                    }
                    settings.speaker_ids = normalizeSpeakerIds(settings.speaker_ids)
                        .filter((uid) => String(uid) !== targetId);
                    delete stageModeratedUsers(settings)[String(target.user_id)];
                });
                this.send(target.socket, { type: 'call:kicked', room: key, message: 'ホストによりこのステージのセッションから退出させられました。ステージ終了まで再参加できません。' });
                room.delete(target.user_id);
                // ゲストのソケットは通話専用のため、蹴ったあとは閉じる。
                if (target.guest) target.socket.close?.();
                if (room.size) await this.publishRoster(key);
                else this.rooms.delete(key);
                return;
            }
            if (action === 'mute') {
                target.forceMuted = !target.forceMuted;
                if (target.forceMuted) target.muted = true;
            }
            if (action === 'camera') {
                target.forceCameraOff = !target.forceCameraOff;
                if (target.forceCameraOff) target.camera = false;
            }
            if (action === 'chat') target.chatDisabled = !target.chatDisabled;
            if (['mute', 'camera', 'chat'].includes(action) && !target.guest) {
                await updateStageSettings(db, id, (settings) => {
                    const moderated = stageModeratedUsers(settings);
                    const entry = {
                        muted: Boolean(target.forceMuted),
                        camera_off: Boolean(target.forceCameraOff),
                        chat_disabled: Boolean(target.chatDisabled),
                    };
                    if (!entry.muted && !entry.camera_off && !entry.chat_disabled) {
                        delete moderated[String(target.user_id)];
                    } else {
                        settings.moderated_users = { ...moderated, [String(target.user_id)]: entry };
                    }
                });
            }
            if (action === 'pin') { target.forcePinned = !target.forcePinned; }
            if (action === 'promote') {
                if (target.guest) fail(404, '対象ユーザーが見つかりません。');
                if (target.role !== 'audience') fail(400, 'リスナーのみ昇格できます。');
                const speakerIds = await stageSpeakerIds(this.getDb(), id);
                await updateStageSpeakers(this.getDb(), id, [...new Set([...speakerIds, target.user_id])]);
                target.raisedAt = null;
                target.role = 'speaker'; target.muted = true; target.camera = false;
                target.forceMuted = false; target.forceCameraOff = false;
                // 昇格で解いたミュート・カメラオフは、再参加時の再適用からも外す。
                await updateStageSettings(db, id, (settings) => {
                    const moderated = stageModeratedUsers(settings);
                    const entry = moderated[String(target.user_id)];
                    if (!entry || typeof entry !== 'object') return;
                    entry.muted = false;
                    entry.camera_off = false;
                    if (!entry.muted && !entry.camera_off && !entry.chat_disabled) {
                        delete moderated[String(target.user_id)];
                    }
                });
            }
            if (action === 'demote') {
                if (target.guest) fail(404, '対象ユーザーが見つかりません。');
                if (target.role !== 'speaker') fail(400, 'スピーカーのみ降格できます。');
                const speakerIds = await stageSpeakerIds(this.getDb(), id);
                await updateStageSpeakers(this.getDb(), id, speakerIds.filter(uid => String(uid) !== String(target.user_id)));
                target.role = 'audience'; target.muted = true; target.camera = false;
                target.screenStreamId = null; target.screenTrackId = null; target.screenLabel = null;
                this.publish(key, { type: 'call:screen', user_id: target.user_id, active: false });
            }
            this.send(target.socket, {
                type: 'call:moderated',
                room: key,
                action,
                value: action === 'mute' ? target.forceMuted
                    : action === 'camera' ? target.forceCameraOff
                        : action === 'chat' ? target.chatDisabled
                            : action === 'pin' ? target.forcePinned : undefined,
            });
            await this.publishRoster(key);
        } else if (message.type === 'call:screen') {
            if (info.role === 'audience') fail(403, '画面共有には発言権が必要です。');
            let nextScreen;
            if (message.active) {
                const streamId = String(message.stream_id || '');
                const trackId = String(message.track_id || '');
                if (!streamId || streamId.length > 200 || !trackId || trackId.length > 200) fail(400, '画面共有を確認できません。');
                nextScreen = {
                    screenStreamId: streamId,
                    screenTrackId: trackId,
                    screenLabel: `@${String(entry.handle).replace(/^@/, '')}のスクリーン`,
                };
            } else {
                nextScreen = { screenStreamId: null, screenTrackId: null, screenLabel: null };
            }
            // 共有状態が変わらない再送は参加者全員へ再配信しない。
            if (entry.screenStreamId === nextScreen.screenStreamId
                && entry.screenTrackId === nextScreen.screenTrackId
                && entry.screenLabel === nextScreen.screenLabel) return;
            Object.assign(entry, nextScreen);
            this.publish(key, { type: 'call:screen', user_id: userId, active: Boolean(message.active), stream_id: entry.screenStreamId, track_id: entry.screenTrackId, label: entry.screenLabel });
        } else if (message.type === 'call:chat' || message.type === 'call:transcript') {
            if (entry.guest && entry.role !== 'host') fail(403, 'ゲストはコメントできません。');
            if (message.type === 'call:chat' && entry.chatDisabled) fail(403, 'ホストによりチャットが無効になっています。');
            if (message.type === 'call:chat') {
                const now = this.now();
                if (now - (entry.lastChatAt || 0) < STAGE_CHAT_MIN_INTERVAL_MS) fail(429, '少し待ってから送信してください。');
                entry.lastChatAt = now;
            }
            if (message.type === 'call:transcript' && info.role === 'audience') fail(403, '発言権がありません。');
            if (message.type === 'call:transcript' && entry.muted) fail(403, 'マイクが無効なため文字起こしを受け付けません。');
            const text = String(message.text || '').trim();
            if (!text || text.length > 2000) fail(400, '2000文字以内で入力してください。');
            const messageId = crypto.randomUUID();
            const sender = { id: entry.guest ? null : userId };
            await attachDisplayRanks(db, [sender]);
            if (room.get(userId) !== entry || socket.readyState !== 1) return;
            const event = { type: message.type, id: messageId, user_id: userId, name: entry.name, handle: entry.handle, nyaitter_id: entry.nyaitterId, handle_id: entry.handleId || null, guest: Boolean(entry.guest), display_ranks: publicDisplayRanks(sender), text, at: new Date().toISOString() };
            if (message.type === 'call:transcript') {
                for (const recipient of room.values()) if (recipient.transcriptionEnabled) this.send(recipient.socket, { ...event, room: key });
            } else {
                this.rememberChatMessage(key, messageId, userId);
                this.publish(key, event);
            }
        } else if (message.type === 'call:chat-delete') {
            const messageId = String(message.message_id || '');
            if (!messageId || messageId.length > 128) fail(400, 'メッセージIDが正しくありません。');
            const stored = this.chatMessages.get(messageId);
            if (!stored || stored.key !== key) fail(404, 'メッセージが見つかりません。');
            if (entry.role !== 'host' && String(stored.userId) !== String(userId)) fail(403, 'このメッセージは削除できません。');
            this.chatMessages.delete(messageId);
            this.publish(key, { type: 'call:chat-delete', id: messageId });
        } else if (message.type === 'call:chat-clear') {
            if (entry.role !== 'host') fail(403, 'チャットを消去できるのはホストだけです。');
            for (const [messageId, info] of this.chatMessages) {
                if (info.key === key) this.chatMessages.delete(messageId);
            }
            this.publish(key, { type: 'call:chat-clear' });
        }
    }
}


async function stageSpeakerIds(db, id) {
    const space = await db.getSpaceById(id);
    const settings = stageSettings(space);
    return normalizeSpeakerIds(settings?.speaker_ids);
}
async function updateStageSpeakers(db, id, speakerIds) {
    const space = await db.getSpaceById(id);
    const settings = stageSettings(space);
    if (!settings) return;
    settings.speaker_ids = normalizeSpeakerIds(speakerIds);
    await db.updateSpace(id, { stage_settings: JSON.stringify(settings) });
}

module.exports = { CallService, authorizeRoom, stagePayload, stageSettings, fail };
