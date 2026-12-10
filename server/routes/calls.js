'use strict';

const api = require('../utils/ApiRegistry');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { createSpaceWithDefaults, normalizeSpaceId, countNonEndedStagesByOwner } = require('../services/SpaceService');
const { authorizeRoom, stagePayload, fail } = require('../services/CallService');
const { createNotificationsIfAllowed } = require('../services/NotificationDeliveryService');
const { findBlockedTargetIds } = require('../utils/blockRelationship');
const { createGuestCallSession, revokeGuestCallSession, SESSION_TTL_MS } = require('../services/GuestCallSessionService');
const config = require('../config');
const { publicDisplayRanks } = require('../utils/rankDisplay');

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
async function notifyStageInvites(database, userIds, fromUserId, stageId) {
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

router.get({ path: '/stages', auth: 'optional', summary: '参加可能なステージを検索' }, optionalAuth, wrap(async (req, res) => {
    const query = String(req.query.query || '').trim().slice(0, 200).toLowerCase();
    const offset = Math.max(0, Math.floor(Number(req.query.offset) || 0));
    // 公開分と本人の非公開分・所属グループ限定分をそれぞれページングし、権限のない部屋は取得しない。
    const groupIds = req.user
        ? (typeof db(req).getUserGroupIds === 'function'
            ? (await db(req).getUserGroupIds(req.user.id, { status: 'active' })).map(String).filter(Boolean)
            : (await db(req).getUserGroups(req.user.id, { status: 'active', limit: 100 })).map(group => String(group.id ?? group.groupId)).filter(Boolean))
        : [];
    const [publicSpaces, mine, groupSpaces] = await Promise.all([
        db(req).listSpaces({ query, limit: 101, offset }),
        req.user ? db(req).listUserSpaces(req.user.id, { limit: 101, offset }) : Promise.resolve([]),
        groupIds.length ? db(req).listSpaces({ query, groupIds, limit: 101, offset }) : Promise.resolve([]),
    ]);
    // 101件目は次ページの有無の判定専用で、表示には混ぜない。
    const hasMore = publicSpaces.length > 100 || mine.length > 100 || groupSpaces.length > 100;
    const spaces = [...new Map([...publicSpaces.slice(0, 100), ...mine.slice(0, 100), ...groupSpaces.slice(0, 100)].map(s => [s.id, s])).values()];
    const spacesById = new Map(spaces.map(s => [String(s.id), s]));
    // 所有者とのブロック関係は一覧分をまとめて1回で引く。
    const blockedOwnerIds = req.user
        ? await findBlockedTargetIds(db(req), req.user.id, spaces.map(s => s.ownerId ?? s.owner_id))
        : null;
    const joinedIds = new Set(mine.slice(0, 100).map(space => String(space.id)));
    const stages = [];
    for (const space of spaces) {
        const stage = stagePayload(space);
        if (!stage || stage.status === 'ended' || (query && !`${stage.name} ${stage.description}`.toLowerCase().includes(query))) continue;
        stage.joined = joinedIds.has(String(stage.id));
        stage.participant_count = req.app.locals.calls?.rooms.get(`stage:${stage.id}`)?.size || 0;
        if (!req.user) {
            if (stage.visibility === 'public') stages.push(stage);
            continue;
        }
        try { await authorizeRoom(db(req), 'stage', stage.id, req.user.id, { prefetchedSpace: spacesById.get(String(stage.id)) || null, prefetchedBlockedIds: blockedOwnerIds }); stages.push(stage); }
        catch (error) { if (error.statusCode !== 403) throw error; }
    }
    res.json({ stages, has_more: hasMore });
}));

router.post({ path: '/stages', auth: 'required', summary: 'ステージを開始・予約' }, requireAuth, wrap(async (req, res) => {
    const v = req.body || {};
    if (await countNonEndedStagesByOwner(db(req), req.user.id) >= (config.limits?.spaceMaxCreatedPerUser ?? 20)) fail(403, '作成できるステージ数の上限に達しました。');
    const scheduled = v.scheduled_at ? new Date(v.scheduled_at) : null;
    if (scheduled && (Number.isNaN(scheduled.getTime()) || scheduled.getTime() <= Date.now())) fail(400, '予約日時は未来の日時にしてください。');
    const inviteIds = ids(v.invite_ids || []);
    const speakers = ids(v.speaker_ids || []);
    const description = String(v.description || '').trim();
    if (description.length > config.limits.callDescriptionLength) fail(400, `説明は${config.limits.callDescriptionLength}文字以内にしてください。`);
    const visibility = String(v.visibility || 'public').trim().toLowerCase();
    let groupId = null;
    if (visibility === 'group') {
        groupId = String(v.group_id ?? v.groupId ?? '').trim();
        const group = groupId ? await db(req).getGroupById(groupId) : null;
        if (!group) fail(400, '対象のグループが見つかりません。');
        const membership = await db(req).getGroupMembership(group.id ?? group.groupId ?? groupId, req.user.id);
        if (membership?.status !== 'active') fail(403, 'このグループのメンバーのみ作成できます。');
    }
    await assertUsersExist(db(req), [...inviteIds, ...speakers]);
    const space = await createSpaceWithDefaults(db(req), { ownerId: req.user.id, name: v.name, description, visibility, groupId });
    for (const uid of [...new Set([...inviteIds, ...speakers])]) {
        if (uid !== req.user.id) await db(req).createSpaceMember({ spaceId: space.id, userId: uid, role: 'member' });
    }
    const settings = { version: 1, scheduled_at: scheduled?.toISOString() || null, status: scheduled ? 'scheduled' : 'live', speaker_ids: speakers, allow_guest_join: v.allow_guest_join === true };
    const updated = await db(req).updateSpace(space.id, { stage_settings: JSON.stringify(settings) });
    await notifyStageInvites(db(req), [...inviteIds, ...speakers], req.user.id, space.id);
    res.status(201).json({ stage: stagePayload(updated) });
}));

router.get({ path: '/stages/:id', auth: 'optional', summary: 'ステージの参加情報' }, optionalAuth, wrap(async (req, res) => {
    if (!normalizeSpaceId(req.params.id)) fail(404, 'ステージが見つかりません。');
    let info;
    if (req.user) info = await authorizeRoom(db(req), 'stage', req.params.id, req.user.id);
    else {
        const stage = stagePayload(await db(req).getSpaceById(req.params.id));
        if (!stage || stage.visibility !== 'public') fail(403, 'このステージはゲスト参加できません。');
        info = { id: stage.id, stage, role: 'audience' };
    }
    const host = await db(req).getUserById(info.stage.owner_id);
    const participants = await req.app.locals.calls.roster(req.app.locals.calls.rooms.get(`stage:${info.id}`) || new Map(), [host]);
    res.json({ stage: info.stage, role: info.role, guest: !req.user, host: { id: info.stage.owner_id, name: host?.name || 'ホスト', display_ranks: publicDisplayRanks(host) }, participants, ...rtcPolicy(), ice_servers: ice() });
}));

router.post({ path: '/stages/:id/guest-session', auth: 'optional', summary: 'ゲスト通話セッションを作成' }, optionalAuth, wrap(async (req, res) => {
    if (req.user) fail(400, 'ログイン中のユーザーはゲスト参加を使えません。');
    if (!require('../utils/featureAccess').hasFeatureAccess(config.reputation, 'Neutral', ['write', 'call'])) fail(403, '現在のアカウント状態ではこの機能を利用できません');
    if (!normalizeSpaceId(req.params.id)) fail(404, 'ステージが見つかりません。');
    const stage = stagePayload(await db(req).getSpaceById(req.params.id));
    if (!stage || stage.visibility !== 'public' || !stage.allow_guest_join || stage.status === 'ended') fail(403, 'このステージはゲスト参加できません。');
    revokeGuestCallSession(guestCookie(req));
    const guest = createGuestCallSession(stage.id);
    const secure = req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
    res.set('Cache-Control', 'no-store');
    res.cookie('nyaitter_stage_guest', guest.token, { httpOnly: true, sameSite: 'strict', secure, path: guestCookiePath, maxAge: SESSION_TTL_MS });
    res.json({ guest_id: guest.guestId });
}));

router.delete({ path: '/stages/guest-session', auth: 'optional', summary: 'ゲスト通話セッションを終了' }, optionalAuth, async (req, res) => {
    revokeGuestCallSession(guestCookie(req));
    res.clearCookie('nyaitter_stage_guest', { httpOnly: true, sameSite: 'strict', path: guestCookiePath });
    res.json({ ok: true });
});

router.patch({ path: '/stages/:id', auth: 'required', summary: 'ステージの開始・終了・スピーカー招待' }, requireAuth, wrap(async (req, res) => {
    if (!normalizeSpaceId(req.params.id)) fail(404, 'ステージが見つかりません。');
    const newInviteIds = [];
    const updated = await req.app.locals.calls.updateStage(req.params.id, async (space, settings) => {
        if (Number(space.ownerId ?? space.owner_id) !== Number(req.user.id)) fail(403, 'ホストのみ操作できます。');
        if (req.body.status !== undefined) {
            if (!['live', 'ended'].includes(req.body.status) || (settings.status === 'ended' && req.body.status !== 'ended')) fail(400, 'ステージの状態を変更できません。');
            if (req.body.status === 'ended' && settings.status !== 'ended') {
                settings.ended_at = new Date().toISOString();
                settings.end_reason = 'host';
                settings.host_absent_since = null;
                settings.host_absence_deadline = null;
            }
            settings.status = req.body.status;
        }
        if (req.body.speaker_ids !== undefined) settings.speaker_ids = ids(req.body.speaker_ids);
        if (req.body.allow_guest_join !== undefined) {
            if (typeof req.body.allow_guest_join !== 'boolean') fail(400, 'ゲスト参加の設定が正しくありません。');
            settings.allow_guest_join = req.body.allow_guest_join;
        }
        const invited = ids(req.body.invite_ids || []);
        await assertUsersExist(db(req), [...(settings.speaker_ids || []), ...invited]);
        for (const uid of [...new Set([...(settings.speaker_ids || []), ...invited])]) {
            if (uid !== req.user.id) {
                const isNewInvite = invited.includes(uid) && !await db(req).getSpaceMember(req.params.id, uid);
                await db(req).createSpaceMember({ spaceId: req.params.id, userId: uid, role: 'member' });
                if (isNewInvite) newInviteIds.push(uid);
            }
        }
        return settings;
    });
    await notifyStageInvites(db(req), newInviteIds, req.user.id, req.params.id);
    res.json({ stage: stagePayload(updated) });
}));

router.get({ path: '/dm/:id', auth: 'required', summary: 'DM通話の参加情報' }, requireAuth, wrap(async (req, res) => {
    const info = await authorizeRoom(db(req), 'dm', req.params.id, req.user.id);
    const accepted = info.dm.accepted ?? info.dm.unread?._accepted ?? info.dm.member;
    const memberIds = info.dm.member.map(Number).filter(id => accepted.map(Number).includes(id));
    const users = await db(req).getUsersByIds(memberIds);
    const usersById = new Map(users.filter(Boolean).map(user => [Number(user.id), user]));
    const participants = await req.app.locals.calls.roster(req.app.locals.calls.rooms.get(`dm:${info.id}`) || new Map(), users);
    const members = memberIds.map(id => {
        const user = usersById.get(id);
        return { id, name: user?.name || '参加者', display_ranks: publicDisplayRanks(user) };
    });
    res.json({ title: info.dm.title || members.filter(user => user.id !== req.user.id).map(user => user.name).join('、') || '通話', members, participants, active: participants.length > 0, ...rtcPolicy(), ice_servers: ice() });
}));

module.exports = router;
