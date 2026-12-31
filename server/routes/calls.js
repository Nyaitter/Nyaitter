'use strict';

const api = require('../utils/ApiRegistry');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { createSpaceWithDefaults, normalizeSpaceId, countNonEndedStagesByOwner, isActiveGroupMember, isBannedGroupMember } = require('../services/SpaceService');
const { listTimelineStages } = require('../services/TimelineStages');
const { authorizeRoom, stagePayload, stageSettings, fail } = require('../services/CallService');
const { createNotificationsIfAllowed } = require('../services/NotificationDeliveryService');
const { findBlockedTargetIds } = require('../utils/blockRelationship');
const { createGuestCallSession, revokeGuestCallSession, getGuestCallSession, guestClientBanKey, newGuestId, SESSION_TTL_MS } = require('../services/GuestCallSessionService');
const config = require('../config');
const { createRateLimiter, getClientIp } = require('../middleware/rateLimit');
const { getRequestProtocol } = require('../utils/nyaitterAddress');

// 未認証で作れるゲストセッションが保持枠を埋めないよう、接続元で区切る。
const guestSessionLimiter = createRateLimiter({
    category: 'authAttempt',
    keyGenerator: (req) => `ip:${getClientIp(req)}`,
    windowMs: config.rateLimit?.authAttempt?.windowMs,
    max: config.rateLimit?.authAttempt?.max || 10,
});
const stageCreateLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const stageUpdateLimiter = createRateLimiter(config.rateLimit.profileUpdate);
// 未ログインのゲストがステージを作るときだけ接続元で件数を区切る。
const guestStageCreateLimiter = (req, res, next) => (req.user ? next() : guestSessionLimiter(req, res, next));
const { publicDisplayRanks } = require('../utils/rankDisplay');

const { createKeyedLock } = require('../utils/keyedLock');
// 作成数確認から作成までをオーナー単位で直列化し、同時作成で上限を超えないようにする。
const runStageCreateSerialized = createKeyedLock();

const router = api.createRouter({ tag: 'calls', basePath: '/calls', description: 'ステージとDM通話' });
const db = req => req.app.locals.dbAdapter;
const wrap = fn => async (req, res) => {
    try { await fn(req, res); }
    catch (error) {
        if (!error.statusCode) console.error('[calls]', error);
        res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : '通話の処理に失敗しました。' });
    }
};
const ids = value => {
    if (!Array.isArray(value) || value.length > config.limits.callInviteMaxUsers || value.some(id => !Number.isSafeInteger(id) || id < 0)) fail(400, '招待ユーザーIDが正しくありません。');
    return [...new Set(value)];
};
const ice = () => Array.isArray(config.spaces?.iceServers) ? config.spaces.iceServers : [];
// TURN の資格情報は、ログイン済みか対象ステージのゲストセッションを持つ相手にだけ渡す。
const iceFor = (req, stageId) => {
    const guest = getGuestCallSession(guestCookie(req));
    if (req.user || (guest && guest.stageId === String(stageId))) return ice();
    return ice().map((entry) => ({ urls: entry.urls }));
};
// クライアント側 RTCPeerConnection に渡す推奨設定（後方互換: 追加フィールドのみ）。
const rtcPolicy = () => ({
    ice_transport_policy: config.spaces?.iceTransportPolicy || 'all',
    bundle_policy: config.spaces?.bundlePolicy || 'max-bundle',
    rtcp_mux_policy: config.spaces?.rtcpMuxPolicy || 'require',
});
async function assertUsersExist(database, userIds) {
    const unique = [...new Set(userIds)];
    if (!unique.length) return;
    const users = typeof database.getUsersByIds === 'function'
        ? await database.getUsersByIds(unique)
        : await Promise.all(unique.map((uid) => database.getUserById(uid)));
    const found = new Set((users || []).filter(Boolean).map((user) => Number(user.id)));
    if (unique.some((uid) => !found.has(Number(uid)))) fail(400, '招待先のユーザーが見つかりません。');
}
async function assertNoBannedGroupTargets(database, groupId, userIds) {
    if (!groupId || !userIds.length) return;
    const banned = await Promise.all(userIds.map((uid) => isBannedGroupMember(database, groupId, uid)));
    if (banned.some(Boolean)) fail(403, 'グループから禁止されたユーザーは招待できません。');
}
async function assertActiveGroupMembers(database, groupId, userIds) {
    if (!groupId || !userIds.length) return;
    const memberFlags = await Promise.all(userIds.map((uid) => isActiveGroupMember(database, groupId, uid)));
    if (memberFlags.some((flag) => !flag)) fail(403, 'グループのメンバーでないユーザーは招待できません。');
}
async function notifyStageInvites(database, userIds, fromUserId, stageId) {
    // ゲストのホストには通知の送り主となるアカウントが無いため届けない。
    if (!fromUserId) return;
    const targets = [...new Set(userIds)].filter((uid) => uid !== fromUserId);
    if (!targets.length) return;
    try {
        await createNotificationsIfAllowed(database, targets.map((uid) => ({
            userId: uid, type: 'stage_invite', fromUserId, target: { kind: 'stage', id: stageId },
        })));
    } catch (error) {
        console.warn('[calls] stage invite notification delivery failed:', error.message);
    }
}
const guestCookiePath = config.server.apiEndpoint === '/' ? '/' : config.server.apiEndpoint;
const guestCookie = req => String(req.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith('nyaitter_stage_guest='))?.slice('nyaitter_stage_guest='.length) || null;
const setGuestSessionCookie = (req, res, guest) => {
    const secure = getRequestProtocol(req) === 'https';
    res.set('Cache-Control', 'no-store');
    res.cookie('nyaitter_stage_guest', guest.token, { httpOnly: true, sameSite: 'strict', secure, path: guestCookiePath, maxAge: SESSION_TTL_MS });
};
// ゲストのホストとして、このステージの作成時に発行したセッションを持っているか。
const guestHostSessionFor = (req, stageId) => {
    if (req.user) return null;
    const guest = getGuestCallSession(guestCookie(req));
    if (!guest || guest.role !== 'host' || guest.stageId !== String(stageId)) return null;
    return guest;
};

router.get({ path: '/stages', auth: 'optional', summary: '参加可能なステージを検索' }, optionalAuth, wrap(async (req, res) => {
    const query = String(req.query.query || '').trim().slice(0, 200).toLowerCase();
    const offset = Math.max(0, Math.floor(Number(req.query.offset) || 0));
    // 公開分と本人の非公開分・所属グループ限定分をそれぞれページングし、権限のない部屋は取得しない。
    const groupIds = req.user
        ? (typeof db(req).getUserGroupIds === 'function'
            ? (await db(req).getUserGroupIds(req.user.id, { status: 'active' })).map(String).filter(Boolean)
            : (await db(req).getUserGroups(req.user.id, { status: 'active', limit: 100 })).map(group => String(group.id ?? group.groupId)).filter(Boolean))
        : [];
    // offset は表示可能なステージを基準に数える。公開分・本人の分・所属グループ分を
    // 窓ごとに辿り、表示可能なものだけを数えてページを組み立てる。
    const database = db(req);
    const PAGE_SIZE = 100;
    const MAX_SCAN = 2000;
    const sources = [
        { fetch: (sourceOffset) => database.listSpaces({ query, limit: 101, offset: sourceOffset }), buffer: [], nextOffset: 0, done: false, mine: false },
    ];
    if (req.user) {
        sources.push({ fetch: (sourceOffset) => database.listUserSpaces(req.user.id, { limit: 101, offset: sourceOffset }), buffer: [], nextOffset: 0, done: false, mine: true });
    }
    if (groupIds.length) {
        sources.push({ fetch: (sourceOffset) => database.listSpaces({ query, groupIds, limit: 101, offset: sourceOffset }), buffer: [], nextOffset: 0, done: false, mine: false });
    }
    const seenIds = new Set();
    const joinedIds = new Set();
    const checkedOwnerIds = new Set();
    const blockedOwnerIds = new Set();
    const stages = [];
    let skipRemaining = offset;
    let scanned = 0;
    let hasMore = false;
    let scanCapped = false;
    const prefetchedGroupIds = new Set(groupIds);
    outer:
    while (true) {
        // 取得元同士は独立しているため、窓の取得は並行に行う。
        await Promise.all(sources.map(async (source) => {
            if (source.buffer.length === 0 && !source.done) {
                const fetched = await source.fetch(source.nextOffset);
                const items = Array.isArray(fetched) ? fetched : [];
                source.nextOffset += items.length;
                if (items.length < 101) source.done = true;
                source.buffer = items;
                if (source.mine) {
                    for (const space of items) joinedIds.add(String(space.id));
                }
            }
        }));
        if (sources.every((source) => source.done && source.buffer.length === 0)) break;
        for (const source of sources) {
            const windowItems = source.buffer;
            source.buffer = [];
            const fresh = [];
            for (const space of windowItems) {
                const key = String(space.id);
                if (seenIds.has(key)) continue;
                seenIds.add(key);
                fresh.push(space);
            }
            if (fresh.length === 0) continue;
            if (req.user) {
                const ownerIds = [...new Set(fresh.map(space => Number(space.ownerId ?? space.owner_id)))]
                    .filter(id => !checkedOwnerIds.has(id));
                const blocked = await findBlockedTargetIds(database, req.user.id, ownerIds);
                for (const id of ownerIds) checkedOwnerIds.add(id);
                for (const id of blocked) blockedOwnerIds.add(id);
            }
            for (const space of fresh) {
                if (scanned >= MAX_SCAN) { scanCapped = true; break outer; }
                scanned += 1;
                const stage = stagePayload(space);
                if (!stage || stage.status === 'ended' || (query && !`${stage.name} ${stage.description}`.toLowerCase().includes(query))) continue;
                if (!req.user) {
                    if (stage.visibility !== 'public') continue;
                } else {
                    try { await authorizeRoom(database, 'stage', stage.id, req.user.id, { prefetchedSpace: space, prefetchedBlockedIds: blockedOwnerIds, prefetchedGroupIds, prefetchedJoinedSpaceIds: joinedIds }); }
                    catch (error) { if (error.statusCode !== 403) throw error; continue; }
                }
                if (skipRemaining > 0) { skipRemaining -= 1; continue; }
                stages.push(stage);
                if (stages.length > PAGE_SIZE) break outer;
            }
        }
    }
    if (stages.length > PAGE_SIZE || scanCapped) hasMore = true;
    const page = stages.slice(0, PAGE_SIZE);
    for (const stage of page) {
        stage.joined = joinedIds.has(String(stage.id));
        stage.participant_count = req.app.locals.calls?.rooms.get(`stage:${stage.id}`)?.size || 0;
    }
    res.json({ stages: page, has_more: hasMore });
}));

router.post({ path: '/stages', auth: 'optional', summary: 'ステージを開始・予約' }, optionalAuth, guestStageCreateLimiter, stageCreateLimiter, wrap(async (req, res) => {
    const v = req.body || {};
    const guestRequest = !req.user;
    if (guestRequest) {
        if (!require('../utils/featureAccess').hasFeatureAccess(config.reputation, 'Neutral', ['write', 'call'])) fail(403, '現在のアカウント状態ではこの機能を利用できません');
    }
    const requestedVisibility = String(v.visibility || 'public').trim().toLowerCase();
    if (guestRequest) {
        // ゲストのホストはゲストの参加を制限できない。公開・ゲスト参加可のまま作る。
        if (requestedVisibility !== 'public' || v.group_id || v.groupId) fail(403, 'ゲストは公開ステージのみ作成できます。');
        if (v.allow_guest_join === false) fail(403, 'ゲストはゲストの参加を制限できません。');
    }
    const serialKey = guestRequest ? `guest:${getClientIp(req)}` : String(req.user.id);
    let guestSession = null;
    const updated = await runStageCreateSerialized(serialKey, async () => {
        if (!guestRequest && await countNonEndedStagesByOwner(db(req), req.user.id) >= (config.limits?.spaceMaxCreatedPerUser ?? 20)) fail(403, '作成できるステージ数の上限に達しました。');
        const scheduled = v.scheduled_at ? new Date(v.scheduled_at) : null;
        if (scheduled && (Number.isNaN(scheduled.getTime()) || scheduled.getTime() <= Date.now())) fail(400, '予約日時は未来の日時にしてください。');
        const inviteIds = ids(v.invite_ids || []);
        const speakers = ids(v.speaker_ids || []);
        const description = String(v.description || '').trim();
        if (description.length > config.limits.callDescriptionLength) fail(400, `説明は${config.limits.callDescriptionLength}文字以内にしてください。`);
        const visibility = guestRequest ? 'public' : requestedVisibility;
        let groupId = null;
        if (visibility === 'group') {
            groupId = String(v.group_id ?? v.groupId ?? '').trim();
            const group = groupId ? await db(req).getGroupById(groupId) : null;
            if (!group) fail(400, '対象のグループが見つかりません。');
            if (!await isActiveGroupMember(db(req), group.id ?? group.groupId ?? groupId, req.user.id)) {
                fail(403, 'このグループのメンバーのみ作成できます。');
            }
        }
        await assertUsersExist(db(req), [...inviteIds, ...speakers]);
        if (!guestRequest && (await findBlockedTargetIds(db(req), req.user.id, [...inviteIds, ...speakers])).size > 0) {
            fail(403, 'ブロック関係のあるユーザーは招待できません。');
        }
        if (visibility === 'group') {
            await assertNoBannedGroupTargets(db(req), groupId, [...inviteIds, ...speakers]);
            await assertActiveGroupMembers(db(req), groupId, [...inviteIds, ...speakers]);
        }
        const memberCap = Number(config.limits?.spaceMaxMembers) || 1000;
        if ([...new Set([...inviteIds, ...speakers])].filter((uid) => uid !== req.user?.id).length > memberCap) {
            fail(409, '招待できる人数の上限に達しました。');
        }
        let space;
        if (guestRequest) {
            const guestId = newGuestId();
            space = await createSpaceWithDefaults(db(req), { ownerId: null, guestHostId: guestId, name: v.name, description, visibility: 'public', groupId: null });
            guestSession = createGuestCallSession(space.id, getClientIp(req), { role: 'host', guestId });
        } else {
            space = await createSpaceWithDefaults(db(req), { ownerId: req.user.id, name: v.name, description, visibility, groupId });
        }
        await Promise.all([...new Set([...inviteIds, ...speakers])]
            .filter((uid) => uid !== req.user?.id)
            .map((uid) => db(req).createSpaceMember({ spaceId: space.id, userId: uid, role: 'member' })));
        const settings = { version: 1, scheduled_at: scheduled?.toISOString() || null, status: scheduled ? 'scheduled' : 'live', speaker_ids: speakers, allow_guest_join: guestRequest ? true : v.allow_guest_join === true };
        const stage = await db(req).updateSpace(space.id, { stage_settings: JSON.stringify(settings) });
        await notifyStageInvites(db(req), [...inviteIds, ...speakers], req.user?.id, space.id);
        return stage;
    });
    if (guestSession) setGuestSessionCookie(req, res, guestSession);
    res.status(201).json({ stage: stagePayload(updated) });
}));

router.get({ path: '/stages/live', auth: 'required', summary: 'フォロー中の配信中ステージを取得' }, requireAuth, wrap(async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ stages: await listTimelineStages(db(req), req.app.locals.calls, req.user.id) });
}));

router.get({ path: '/stages/:id', auth: 'optional', summary: 'ステージの参加情報' }, optionalAuth, wrap(async (req, res) => {
    if (!normalizeSpaceId(req.params.id)) fail(404, 'ステージが見つかりません。');
    let info;
    let guestHost = null;
    if (req.user) info = await authorizeRoom(db(req), 'stage', req.params.id, req.user.id);
    else {
        const space = await db(req).getSpaceById(req.params.id);
        const stage = stagePayload(space);
        const guest = getGuestCallSession(guestCookie(req));
        const guestHostId = space ? (space.guestHostId ?? space.guest_host_id ?? null) : null;
        if (stage && guest && guest.role === 'host' && guest.stageId === String(stage.id) && guestHostId !== null && String(guestHostId) === String(guest.guestId)) {
            // ゲストのホストは作成時のセッションのまま、終了後も含めて自分のステージを見られる。
            guestHost = guest;
            info = { id: stage.id, stage, role: 'host' };
        } else {
            if (!stage || stage.visibility !== 'public' || !stage.allow_guest_join || stage.status === 'ended') fail(403, 'このステージはゲスト参加できません。');
            if ((stageSettings(space)?.banned_guest_keys || []).includes(guestClientBanKey(stage.id, getClientIp(req)))) {
                fail(403, 'このステージはゲスト参加できません。');
            }
            info = { id: stage.id, stage, role: 'audience' };
        }
    }
    // 退出中のホストはホスト扱いしない。猶予中の再参加は従来どおりホストに戻る。
    if (req.user && info.role === 'host' && info.stage.host_absent_since) info.role = 'audience';
    const { owner_id: ownerId } = info.stage;
    const { usersById, participants } = await req.app.locals.calls.roomDetails(`stage:${info.id}`, ownerId == null ? [] : [ownerId]);
    const host = usersById.get(ownerId);
    res.json({
        stage: info.stage, role: info.role, guest: !req.user, guest_host: Boolean(guestHost), guest_id: guestHost ? guestHost.guestId : null,
        host: { id: info.stage.owner_id, name: host?.name || (guestHost ? 'ゲスト' : 'ホスト'), display_ranks: publicDisplayRanks(host) },
        participants, ...rtcPolicy(), ice_servers: iceFor(req, info.id),
    });
}));

router.post({ path: '/stages/:id/guest-session', auth: 'optional', summary: 'ゲスト通話セッションを作成' }, optionalAuth, guestSessionLimiter, wrap(async (req, res) => {
    if (req.user) fail(400, 'ログイン中のユーザーはゲスト参加を使えません。');
    if (!require('../utils/featureAccess').hasFeatureAccess(config.reputation, 'Neutral', ['write', 'call'])) fail(403, '現在のアカウント状態ではこの機能を利用できません');
    if (!normalizeSpaceId(req.params.id)) fail(404, 'ステージが見つかりません。');
    const space = await db(req).getSpaceById(req.params.id);
    const stage = stagePayload(space);
    if (!stage || stage.visibility !== 'public' || !stage.allow_guest_join || stage.status === 'ended') fail(403, 'このステージはゲスト参加できません。');
    if ((stageSettings(space)?.banned_guest_keys || []).includes(guestClientBanKey(stage.id, getClientIp(req)))) {
        fail(403, 'このステージにはゲスト参加できません。');
    }
    const existing = getGuestCallSession(guestCookie(req));
    if (existing?.role === 'host' && existing.stageId === String(stage.id)) fail(400, 'このステージのホストとして参加しています。');
    revokeGuestCallSession(guestCookie(req));
    const guest = createGuestCallSession(stage.id, getClientIp(req));
    setGuestSessionCookie(req, res, guest);
    res.json({ guest_id: guest.guestId });
}));

router.delete({ path: '/stages/guest-session', auth: 'optional', summary: 'ゲスト通話セッションを終了' }, optionalAuth, async (req, res) => {
    revokeGuestCallSession(guestCookie(req));
    res.clearCookie('nyaitter_stage_guest', { httpOnly: true, sameSite: 'strict', path: guestCookiePath });
    res.json({ ok: true });
});

router.patch({ path: '/stages/:id', auth: 'optional', summary: 'ステージの開始・終了・スピーカー招待' }, optionalAuth, stageUpdateLimiter, wrap(async (req, res) => {
    if (!normalizeSpaceId(req.params.id)) fail(404, 'ステージが見つかりません。');
    const stageId = normalizeSpaceId(req.params.id);
    const guestHost = guestHostSessionFor(req, stageId);
    const newInviteIds = [];
    const updated = await req.app.locals.calls.updateStage(stageId, async (space, settings) => {
        const ownerId = space.ownerId ?? space.owner_id;
        const isOwner = Boolean(req.user) && ownerId !== null && ownerId !== undefined && Number(ownerId) === Number(req.user.id);
        const guestHostId = space.guestHostId ?? space.guest_host_id ?? null;
        const isGuestHost = !req.user && guestHost && guestHostId !== null && String(guestHostId) === String(guestHost.guestId);
        if (!isOwner && !isGuestHost) fail(403, 'ホストのみ操作できます。');
        if (isGuestHost) {
            // ゲストのホストはゲストの参加を制限できない。
            if (req.body.allow_guest_join !== undefined) fail(403, 'ゲストはゲストの参加を制限できません。');
        }
        // グループ限定ステージはホストも現行のグループ所属が要る。
        if (String(space.visibility || 'public') === 'group'
            && !await isActiveGroupMember(db(req), space.groupId ?? space.group_id, req.user.id)) {
            fail(403, '参加権限がありません。');
        }
        // 退出中のホストは操作できない。再参加すれば従来どおり操作できる。
        if (settings.host_absent_since) fail(403, 'ホストが退出中のため操作できません。');
        if (req.body.status !== undefined) {
            if (!['live', 'ended'].includes(req.body.status) || (settings.status === 'ended' && req.body.status !== 'ended')) fail(400, 'ステージの状態を変更できません。');
            if (req.body.status === 'ended' && settings.status !== 'ended') {
                settings.ended_at = new Date().toISOString();
                settings.end_reason = 'host';
                settings.host_absent_since = null;
                settings.host_absence_deadline = null;
                settings.banned_user_ids = [];
                settings.banned_guest_keys = [];
                settings.moderated_users = {};
            }
            settings.status = req.body.status;
        }
        // 終了済みステージは status ended の再指定以外は変更できない。
        if (settings.status === 'ended'
            && (req.body.speaker_ids !== undefined
                || (Array.isArray(req.body.invite_ids) && req.body.invite_ids.length > 0)
                || req.body.allow_guest_join !== undefined
                || req.body.allow_hand_raise !== undefined
                || req.body.allow_reactions !== undefined)) {
            fail(409, '終了したステージは変更できません。');
        }
        const previousSpeakerIds = new Set((settings.speaker_ids || []).map(Number));
        if (req.body.speaker_ids !== undefined) settings.speaker_ids = ids(req.body.speaker_ids);
        if (req.body.allow_guest_join !== undefined) {
            if (typeof req.body.allow_guest_join !== 'boolean') fail(400, 'ゲスト参加の設定が正しくありません。');
            settings.allow_guest_join = req.body.allow_guest_join;
        }
        for (const field of ['allow_hand_raise', 'allow_reactions']) {
            if (req.body[field] === undefined) continue;
            if (typeof req.body[field] !== 'boolean') fail(400, 'ステージの設定が正しくありません。');
            settings[field] = req.body[field];
        }
        const invited = ids(req.body.invite_ids || []);
        await assertUsersExist(db(req), [...(settings.speaker_ids || []), ...invited]);
        const newTargetIds = [...invited, ...(settings.speaker_ids || []).filter((uid) => !previousSpeakerIds.has(Number(uid)))];
        if (req.user && (await findBlockedTargetIds(db(req), req.user.id, newTargetIds)).size > 0) {
            fail(403, 'ブロック関係のあるユーザーは招待できません。');
        }
        if (String(space.visibility || 'public') === 'group') {
            await assertNoBannedGroupTargets(db(req), space.groupId ?? space.group_id, newTargetIds);
            await assertActiveGroupMembers(db(req), space.groupId ?? space.group_id, newTargetIds);
        }
        // 招待し直した相手のステージ追放は解く。ホストが明示で招き直す操作が解除の経路。
        if (newTargetIds.length > 0 && Array.isArray(settings.banned_user_ids) && settings.banned_user_ids.length > 0) {
            const lifted = new Set(newTargetIds.map(Number));
            settings.banned_user_ids = settings.banned_user_ids.map(Number).filter((uid) => !lifted.has(uid));
            if (settings.moderated_users) {
                for (const uid of lifted) delete settings.moderated_users[String(uid)];
            }
        }
        const targetIds = [...new Set([...(settings.speaker_ids || []), ...invited])]
            .filter((uid) => uid !== req.user?.id);
        const existingFlags = await Promise.all(targetIds.map(async (uid) => (
            Boolean(await db(req).getSpaceMember(req.params.id, uid))
        )));
        const newIds = targetIds.filter((uid, index) => !existingFlags[index]);
        if (newIds.length > 0) {
            const memberCap = Number(config.limits?.spaceMaxMembers) || 1000;
            if (newIds.length > memberCap) fail(409, '招待できる人数の上限に達しました。');
            const probe = await db(req).listSpaceMembers(req.params.id, {
                limit: 1,
                offset: memberCap - newIds.length,
            });
            if (probe.length > 0) fail(409, '招待できる人数の上限に達しました。');
        }
        const memberResults = await Promise.all(targetIds.map(async (uid, index) => {
            const isNewInvite = invited.includes(uid) && !existingFlags[index];
            await db(req).createSpaceMember({ spaceId: req.params.id, userId: uid, role: 'member' });
            return isNewInvite ? uid : null;
        }));
        newInviteIds.push(...memberResults.filter((uid) => uid !== null));
        return settings;
    });
    await notifyStageInvites(db(req), newInviteIds, req.user?.id, stageId);
    res.json({ stage: stagePayload(updated) });
}));

router.get({ path: '/dm/:id', auth: 'required', summary: 'DM通話の参加情報' }, requireAuth, wrap(async (req, res) => {
    const info = await authorizeRoom(db(req), 'dm', req.params.id, req.user.id);
    const accepted = new Set((info.dm.accepted ?? info.dm.unread?._accepted ?? info.dm.member).map(Number));
    const memberIds = info.dm.member.map(Number).filter(id => accepted.has(id));
    const { usersById, participants } = await req.app.locals.calls.roomDetails(`dm:${info.id}`, memberIds);
    const members = memberIds.map(id => {
        const user = usersById.get(id);
        return { id, name: user?.name || '参加者', display_ranks: publicDisplayRanks(user) };
    });
    res.json({ title: info.dm.title || members.filter(user => user.id !== req.user.id).map(user => user.name).join('、') || '通話', members, participants, active: participants.length > 0, ...rtcPolicy(), ice_servers: ice() });
}));

module.exports = router;
