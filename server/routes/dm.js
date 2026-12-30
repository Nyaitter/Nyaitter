const api = require('../utils/ApiRegistry');
const crypto = require('crypto');
const { requireAuth } = require('../middleware/auth');
const { hasBlockRelationship, findBlockedTargetIds, hasBlockBetween, fetchBlockUsers } = require('../utils/blockRelationship');
const { findMutedTargetIds, findMuterIds } = require('../utils/muteRelationship');
const { normalizeBlockList } = require('../utils/blockList');
const { buildMemberRanker } = require('../services/UserRecommendationService');
const { getVisibleDmUnreadCount } = require('../services/DmVisibilityService');
const { resolveUserIdValue } = require('../utils/nyaitterAddress');
const config = require('../config');
const { MAX_SCAN } = require('../utils/boundedUniqueList');
const { publicDisplayRanks } = require('../utils/rankDisplay');
const { attachGroupBadgesToUsers, serializeUserBrief } = require('../utils/serialize');
const { isWithinRange, describeIntegerRange } = require('../utils/settingFormats');
const { countEffectiveCharacters, exceedsUnclosedAnimateLowerBound } = require('../utils/nyarkdown');
const { decodeBase64File, cleanAttachmentName, normalizeAttachmentType } = require('../utils/attachments');
const { normalizeContentType } = require('../adapters/storage/safeStoragePath');
const { resolveAttachmentOwnerIds, isAttachmentKeyOwnedBy } = require('../utils/attachmentOwnership');
const { isAcceptableDesignatedImageValue } = require('../utils/designatedImage');
const { isDmKeyProved, dmKeyProofSubject: principalDmKeyProofSubject, hasDmKeyAccess } = require('../utils/dmKeyProof');
const { createDmSessionEventSender, deliverDmEvent } = require('../utils/dmDelivery');
const { normalizeReactionEmoji, normalizeDmReactions, normalizeDmReaction } = require('../utils/dmReactions');
const { createNotificationIfAllowed } = require('../services/NotificationDeliveryService');

const router = api.createRouter({
	tag: 'dm',
	basePath: '/dm',
	description: 'ダイレクトメッセージAPI',
});

const { createRateLimiter } = require('../middleware/rateLimit');
// 送信だけでなく、会話の作成と会話鍵の保存も同じ枠で数える。
// どちらも繰り返すと相手の画面と保存量を際限なく増やせるため。
const dmSendLimiter = createRateLimiter(config.rateLimit.dmSend);
const dmTypingLimiter = createRateLimiter({ category: 'dmTyping', max: 75, windowMs: 60000 });
const dmReactionLimiter = createRateLimiter({ category: 'dmReaction', max: 120, windowMs: 60000 });
const dmAcceptLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const dmDeclineLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const dmLeaveLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const { createKeyedLock } = require('../utils/keyedLock');
const runDmCreateSerialized = createKeyedLock();
const runDmReactionSerialized = createKeyedLock();
const runDmKeyProveSerialized = createKeyedLock();
// 鍵素材の保存は、再認証の期限確認から消費までをユーザー単位で直列化する。
// 直列化しないと、1回の再認証で並行リセットが複数通る。
const runDmKeyMaterialSerialized = createKeyedLock();

function getDbAdapter(req) {
	const { dbAdapter, storageAdapter } = req.app.locals;
	dbAdapter.attachmentCleanup?.useStorage?.(storageAdapter);
	return dbAdapter;
}

// 鍵素材と一覧プレビューはHTTPキャッシュに残さない
function dmNoStore(req, res, next) {
	res.set('Cache-Control', 'no-store, private');
	return next();
}

function requireInteractiveSession(req, res, next) {
	if (req.user?.tokenType !== 'session') {
		return res.status(403).json({ error: 'この操作にはログイン済み端末のセッションが必要です。' });
	}
	return next();
}

// 証明状態・失敗回数・ロックを分ける主体キー。セッションはトークンの
// ハッシュ、BotはトークンIDのハッシュで、生のトークンは使わない。
function dmKeyProofSubject(req) {
	return principalDmKeyProofSubject(req.user);
}

// 鍵の取得と証明は対話セッションとBotトークンに限る。
function requireSessionOrBot(req, res, next) {
	if (!dmKeyProofSubject(req)) {
		return res.status(403).json({ error: 'この操作にはログイン済み端末のセッションが必要です。' });
	}
	return next();
}

const DM_KEY_CODE_MAX_FAILURES = 10;
const DM_KEY_CODE_ACCOUNT_MAX_FAILURES = 30;
const DM_KEY_CODE_ACCOUNT_LOCK_KEY = '';
const DM_KEY_CHALLENGE_TTL_MS = 5 * 60 * 1000;

function isBase64UrlValue(value, minLength, maxLength) {
	return typeof value === 'string'
		&& value.length >= minLength
		&& value.length <= maxLength
		&& /^[A-Za-z0-9_-]+$/.test(value);
}

function parseDmKeyMaterial(body, { requirePublicKey = false } = {}) {
	const material = {
		publicKey: body?.public_key ?? null,
		wrappedPrivateKey: body?.wrapped_private_key,
		salt: body?.salt,
		challenge: body?.challenge,
		kdfParams: body?.kdf_params,
	};
	if (requirePublicKey || material.publicKey !== null) {
		if (typeof material.publicKey !== 'string'
			|| material.publicKey.length < config.limits.dmE2ePublicKeyLength.min
			|| material.publicKey.length > config.limits.dmE2ePublicKeyLength.max) {
			return null;
		}
	}
	if (!isBase64UrlValue(material.wrappedPrivateKey, 40, 4096)) return null;
	if (!isBase64UrlValue(material.salt, 16, 128)) return null;
	if (!isBase64UrlValue(material.challenge, 40, 512)) return null;
	if (!material.kdfParams || typeof material.kdfParams !== 'object'
		|| material.kdfParams.algorithm !== 'PBKDF2-HMAC-SHA256'
		|| !Number.isInteger(material.kdfParams.iterations)
		|| material.kdfParams.iterations < 1000000
		|| material.kdfParams.iterations > 8000000) {
		return null;
	}
	material.kdfParams = {
		algorithm: 'PBKDF2-HMAC-SHA256',
		iterations: material.kdfParams.iterations,
	};
	return material;
}

async function dmKeyLockState(db, userId, sessionHash) {
	const [session, account] = await Promise.all([
		db.getDmUnlockState(userId, sessionHash),
		db.getDmUnlockState(userId, DM_KEY_CODE_ACCOUNT_LOCK_KEY),
	]);
	return {
		session,
		account,
		locked: session?.locked === true || account?.locked === true,
	};
}

// 実際にキーコードを証明したかどうか。鍵素材と会話鍵はこちらで判定する。
async function dmKeyActuallyProved(db, req, knownMaterial = null) {
	const subject = dmKeyProofSubject(req);
	if (!subject) return false;
	return isDmKeyProved(db, req.user.id, subject, knownMaterial);
}

// メッセージAPIのゲート。対話セッションは未設定でも通さない。
// Botと連携アプリは未設定のアカウントだけ通し、設定済みなら証明が要る。
async function dmKeyProved(db, req, knownMaterial = null) {
	return hasDmKeyAccess(db, req.user, knownMaterial);
}

function dmKeyAnswerHash(answer) {
	return crypto.createHash('sha256')
		.update(Buffer.from(answer, 'base64url'))
		.digest('base64url');
}

function dmKeyHashEquals(expected, actual) {
	if (typeof expected !== 'string' || typeof actual !== 'string') return false;
	const expectedBuffer = Buffer.from(expected);
	const actualBuffer = Buffer.from(actual);
	return expectedBuffer.length === actualBuffer.length
		&& crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

// 正解の差し替えが期限切れなら、前の正解に戻す
async function dmKeyMaterialWithRotation(db, userId) {
	const material = await db.getDmKeyMaterial(userId);
	if (material && !material.verifier && material.prev_verifier
		&& material.rotation_expires_at
		&& new Date(material.rotation_expires_at).getTime() <= Date.now()) {
		await db.updateDmKeyChallenge(userId, {
			verifier: material.prev_verifier,
			prevVerifier: null,
			rotationExpiresAt: null,
		});
		material.verifier = material.prev_verifier;
		material.prev_verifier = null;
		material.rotation_expires_at = null;
	}
	return material;
}

// 発行済みの正解を取り出す
async function consumeDmKeyAnswer(db, req) {
	const subject = dmKeyProofSubject(req);
	const state = await db.getDmUnlockState(req.user.id, subject);
	if (!state?.pending_verifier || !state.pending_expires_at
		|| new Date(state.pending_expires_at).getTime() <= Date.now()) {
		return null;
	}
	await db.setDmPendingVerifier(req.user.id, subject, null, null);
	return state.pending_verifier;
}

// actual が真のときは免除せず、実際の証明を必須にする。
function dmKeyProofGate(actual) {
	return async (req, res, next) => {
		try {
			const db = getDbAdapter(req);
			const proved = actual
				? await dmKeyActuallyProved(db, req)
				: await dmKeyProved(db, req);
			if (proved) return next();
			return res.status(403).json({
				error: 'キーコードの入力が必要です',
				code: 'dm-key-proof-required',
			});
		} catch (err) {
			console.error('[dm] key proof check error:', err);
			return res.status(500).json({ error: 'キーコードの状態を取得できませんでした' });
		}
	};
}

const requireDmKeyProof = dmKeyProofGate(false);
const requireDmKeyProofStrict = dmKeyProofGate(true);

function requireDmE2e(req, res, next) {
	if (!config.dm.e2eEnabled) {
		return res.status(410).json({ error: 'DM E2E encryption is temporarily disabled' });
	}
	return next();
}

function lengthError(label, range) {
	return `${label} must be ${describeIntegerRange(range)} characters`;
}

function canonicalDmValue(value) {
	if (Array.isArray(value)) return value.map(canonicalDmValue);
	if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalDmValue(value[key])]));
	return value;
}

async function publishDmMessage(req, userIds, dmId, message, sender = null, acceptedIds = null, requestId = null) {
	const realtime = req.app.locals.realtime;
	if (!realtime) return;

	const db = getDbAdapter(req);
	// 招待の受諾前はメッセージを届けない。
	let acceptedSet = Array.isArray(acceptedIds) ? new Set(acceptedIds.map(Number)) : null;
	if (!acceptedSet) {
		const meta = await getDmMeta(db, dmId).catch(() => null);
		acceptedSet = new Set(meta ? getAcceptedDmMemberIds(meta) : []);
	}
	const senderId = Number(message?.userid);
	let blockedUserIds = new Set();
	const recipientIds = new Set((userIds || []).map(Number));
	if (Number.isInteger(senderId) && senderId >= 0) {
		const memberIds = [senderId, ...recipientIds];
		let usersById = null;
		try {
			const users = db.getUsersByIds
				? await db.getUsersByIds(memberIds)
				: await Promise.all(memberIds.map((id) => db.getUserById(id)));
			usersById = new Map((users || []).filter(Boolean).map((user) => [Number(user.id), user]));
		} catch (_) {
			// 会話相手の取得に失敗しても、DM 配信自体は継続する。
		}
		blockedUserIds = await getBlockedDmMemberIds(db, senderId, [...recipientIds], usersById);
	}
	// 送信者をミュートしている相手へはリアルタイム配信も push も届けない。
	let muterIds = new Set();
	if (Number.isInteger(senderId) && senderId >= 0) {
		muterIds = await findMuterIds(db, senderId, [...recipientIds]).catch(() => new Set());
	}
	const deliverableIds = [...new Set((userIds || []).map(Number))]
		.filter((userId) => Number.isInteger(userId) && userId >= 0 && acceptedSet.has(userId) && !blockedUserIds.has(userId) && !muterIds.has(userId));
	try {
		const event = {
			type: 'dm_message',
			dm_id: String(dmId),
			message,
			...(sender ? { sender } : {}),
		};
		if (requestId && deliverableIds.includes(senderId)) {
			await deliverDmEvent(db, realtime, [senderId], { ...event, message: { ...message, request_id: requestId } }, message);
		}
		await deliverDmEvent(db, realtime, requestId ? deliverableIds.filter(id => id !== senderId) : deliverableIds, event, message);
	} catch (error) {
		console.warn('[dm] message realtime delivery failed:', error.message);
	}

	const pushService = req.app.locals.pushNotificationService;
	if (pushService?.enabled && message?.type !== 'system') {
		for (const userId of new Set((userIds || []).map(Number))) {
			if (!Number.isInteger(userId) || userId < 0) continue;
			if (!acceptedSet.has(userId)) continue;
			if (userId === senderId) continue;
			if (blockedUserIds.has(userId)) continue;
			if (muterIds.has(userId)) continue;
			// 本人の端末が接続中のときだけプッシュを省く。連携アプリや Bot の接続では省かない。
			if (typeof realtime.hasActiveSessionConnection === 'function'
				? realtime.hasActiveSessionConnection(userId)
				: realtime.hasActiveConnection?.(userId)) continue;
			void pushService.sendDmMessageToUser(userId, { dmId, sender, message })
				.catch((error) => console.warn('[dm] message push delivery failed:', error.message));
		}
	}
}

function dmReactionUserIds(messages) {
	return [...new Set(messages.flatMap(message => (message?.reactions || []).flatMap(entry => entry.users)))];
}

async function hiddenDmUsers(db, viewerId, ids) {
	const [blocked, muted] = await Promise.all([
		getBlockedDmMemberIds(db, viewerId, ids), findMutedTargetIds(db, viewerId, ids),
	]);
	return new Set([...blocked, ...muted]);
}

async function hiddenDmReactionUsers(db, viewerId, messages, audience) {
	const ids = dmReactionUserIds(messages);
	if (ids.length === 0) return new Set();
	const member = new Set(audience.map(Number));
	const hidden = await hiddenDmUsers(db, viewerId, ids.filter(id => member.has(id)));
	for (const id of ids) if (!member.has(id)) hidden.add(id);
	return hidden;
}

function visibleDmReactions(message, hidden) {
	return (message?.reactions || []).map(({ emoji, users }) => ({ emoji, users: users.filter(id => !hidden.has(id)) }))
		.filter(entry => entry.users.length > 0);
}

async function publishDmMessageMutation(req, dmId, actorId, audience, event, message = null) {
	const realtime = req.app.locals.realtime;
	if (!realtime) return;
	const db = getDbAdapter(req);
	const senderId = Number(message?.userid ?? actorId);
	const reactionUsers = dmReactionUserIds([message]);
	const currentAudience = new Set(audience);
	const hiddenCandidates = [actorId, senderId, ...reactionUsers.filter(id => currentAudience.has(id))];
	for (let offset = 0; offset < audience.length; offset += 8) {
		await Promise.all(audience.slice(offset, offset + 8).map(async viewerId => {
			const hidden = await hiddenDmUsers(db, viewerId, hiddenCandidates);
			if (hidden.has(actorId) || hidden.has(senderId)) return;
			for (const id of reactionUsers) if (!currentAudience.has(id)) hidden.add(id);
			const reactions = visibleDmReactions(message, hidden);
			const edited = event.type === 'dm_message_edited';
			const update = edited ? { message: { ...message, ...(message?.reactions ? { reactions } : {}) } }
				: event.type === 'dm_message_reaction' ? { reactions } : {};
			await deliverDmEvent(db, realtime, [viewerId], { ...event, ...update, dm_id: String(dmId) }, edited ? message : null);
		}));
	}
}

async function publishDmUnreadCounts(req, userIds, dmId = null) {
	const realtime = req.app.locals.realtime;
	if (!realtime) return;

	await Promise.all([...new Set((userIds || []).map(Number))].map(async (userId) => {
		if (!Number.isInteger(userId) || userId < 0) return;
		try {
			await realtime.publishDmUnreadCount(userId, getDbAdapter(req), dmId);
		} catch (error) {
			console.warn('[dm] unread realtime delivery failed:', error.message);
		}
	}));
}

async function publishDmReadEvent(req, userIds, dmId, readerId) {
	const realtime = req.app.locals.realtime;
	if (!realtime) return;

	const recipientIds = [...new Set((userIds || []).map(Number))]
		.filter((userId) => Number.isInteger(userId) && userId >= 0);
	if (typeof realtime.sendToUsers === 'function') {
		try {
			realtime.sendToUsers(recipientIds, {
				type: 'dm_read',
				dm_id: String(dmId),
				reader_id: Number(readerId),
			});
		} catch (error) {
			console.warn('[dm] read realtime delivery failed:', error.message);
		}
		return;
	}
	for (const userId of recipientIds) {
		try {
			if (typeof realtime.publishDmRead === 'function') {
				realtime.publishDmRead(userId, dmId, readerId);
			} else if (typeof realtime.sendToUser === 'function') {
				realtime.sendToUser(userId, {
					type: 'dm_read',
					dm_id: String(dmId),
					reader_id: Number(readerId),
				});
			}
		} catch (error) {
			console.warn('[dm] read realtime delivery failed:', error.message);
		}
	}
}

async function publishDmReaction(req, dm, dmId, messageId, reactions, { emoji, userId, action } = {}) {
	const realtime = req.app.locals.realtime;
	if (!realtime) return;

	const recipientIds = [...new Set(getAcceptedDmMemberIds(dm).map(Number))]
		.filter((id) => Number.isInteger(id) && id >= 0);
	const payload = normalizeDmReactions(reactions);
	for (const targetId of recipientIds) {
		try {
			if (typeof realtime.publishDmReaction === 'function') {
				realtime.publishDmReaction(targetId, dmId, messageId, payload, { emoji, user_id: userId, action });
			} else if (typeof realtime.sendToUser === 'function') {
				realtime.sendToUser(targetId, {
					type: 'dm_message_reaction',
					dm_id: String(dmId),
					message_id: String(messageId),
					reactions: payload,
					emoji,
					user_id: Number(userId),
					action,
				});
			}
		} catch (error) {
			console.warn('[dm] reaction realtime delivery failed:', error.message);
		}
	}
}

function serializeDmMember(user) {
	return {
		id: user.id,
		name: user.name || '',
		scid: user.scid || null,
		icon_data: user.icon_data || null,
		display_ranks: publicDisplayRanks(user),
		badges: serializeUserBrief(user).badges,
	};
}

async function appendSystemEvent(req, dmId, actorId, content, { full = true } = {}) {
	const db = getDbAdapter(req);
	const message = { id: crypto.randomUUID(), type: 'system', userid: Number(actorId), content, created_at: new Date().toISOString() };
	const appended = await db.appendToGroupDm(dmId, message, Number(actorId));
	if (!appended) throw new Error('DM system event could not be saved');
	const actor = await db.getUserById(actorId);
	await attachGroupBadgesToUsers(db, [actor]);
	await publishDmMessage(req, appended.member || [], dmId, message, actor ? serializeDmMember(actor) : null, getAcceptedDmMemberIds(appended));
	await publishDmUnreadCounts(req, appended.member || [], dmId);
	if (!full) return appended;
	// 応答の組み立てに全履歴を使う呼び出し側向けに、最新の全件を返す。
	const fullDm = await db.getGroupDm(dmId).catch(() => null);
	return fullDm || appended;
}

function invitationEvent(actorId, invitedIds) {
	return `@${actorId}が@${invitedIds[0]}${invitedIds.length > 1 ? `、ほか${invitedIds.length - 1}人のユーザー` : ''}を招待しました`;
}

// メンバー・未読・状態版だけが要る経路向けの軽量取得。窓メタが無いアダプタでは従来どおり全件を返す。
async function getDmMeta(db, dmId) {
	if (typeof db.getGroupDmWindowMeta === 'function') {
		const meta = await db.getGroupDmWindowMeta(dmId);
		if (meta) return meta;
	}
	const dm = await db.getGroupDm(dmId);
	return dm ? structuredClone(dm) : null;
}

function dmState(dm) {
	return {
		state_version: String(dm.state_version ?? 0),
		host_id: Number(dm.host_id),
		member: (dm.member || []).map(Number),
		accepted: (Array.isArray(dm.accepted) ? dm.accepted : (Array.isArray(dm.unread?._accepted) ? dm.unread._accepted : dm.member || [])).map(Number),
	};
}

async function buildDmPayload(db, dms, userId, { includePosts = true, messageLimit = null, messageBefore = null, hideLatestContent = false } = {}) {
	const memberIds = [...new Set((dms || []).flatMap((dm) => dm.member || []))];
	const rankMembersPromise = buildMemberRanker(db, userId, memberIds).catch(() => null);
	let users = [];
	let usersFetchSucceeded = true;
	if (memberIds.length > 0) {
		try {
			users = db.getUsersByIds
				? await db.getUsersByIds(memberIds)
				: await Promise.all(memberIds.map((id) => db.getUserById(id)));
		} catch (_) {
			users = [];
			usersFetchSucceeded = false;
		}
	}
	await attachGroupBadgesToUsers(db, users);
	const usersById = usersFetchSucceeded
		? new Map((users || []).filter(Boolean).map((user) => [Number(user.id), user]))
		: null;
	const rankMembers = await rankMembersPromise;
	// 未読著者は退出済みの送信者も含む。ミュート判定の対象は
	// メンバー・未読著者・一覧に出るメッセージの著者の和集合とし、
	// 一覧全体で一度だけ取る。DM ごとの呼び出しはしない。
	let unreadAuthorsByDm = new Map();
	if (!includePosts && typeof db.getGroupDmVisibilityDataForUser === 'function'
		&& (dms || []).some((dm) => Number(dm.unread?.[userId] ?? dm.unread?.[String(userId)] ?? dm.unread_count ?? 0) > 0)) {
		try {
			const pageIds = new Set(dms.map((dm) => String(dm.id)));
			const visibility = await db.getGroupDmVisibilityDataForUser(userId, [...pageIds]);
			unreadAuthorsByDm = new Map((visibility || [])
				.filter((entry) => pageIds.has(String(entry.id)))
				.map((entry) => [String(entry.id), entry.unread_author_ids || []]));
		} catch (_) {
			// 未読著者が取れない場合は従来の判定で返す。
		}
	}
	const mutedMemberIds = includePosts
		? new Set()
		: await findMutedTargetIds(db, userId, [...new Set([
			...memberIds,
			...[...unreadAuthorsByDm.values()].flat(),
			...(dms || []).flatMap((dm) => (dm.post || []).map((message) => message?.userid)),
		])]).catch(() => new Set());
	const visibleDms = includePosts
		? (dms || [])
		: (dms || []).filter((dm) => {
			const others = (dm.member || []).map(Number).filter((id) => id !== Number(userId));
			return others.length === 0 || others.some((id) => !mutedMemberIds.has(id));
		});
	// 一覧では全 DM のメンバー・送信者・閲覧者をまとめて取得し、
	// ブロック判定を DM ごとに問い合わせない。
	let dmBlockUsersById = null;
	if (!includePosts) {
		const blockTargetIds = [...new Set([
			Number(userId),
			...memberIds.map(Number),
			...[...unreadAuthorsByDm.values()].flat().map(Number),
			...(dms || []).flatMap((dm) => (dm.post || []).map((message) => Number(message?.userid))),
		].filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (blockTargetIds.length > 0) {
			dmBlockUsersById = await fetchBlockUsers(db, blockTargetIds).catch(() => null);
		}
	}
	const blockedIdsFromContext = (targetIds) => {
		if (!dmBlockUsersById) return null;
		const blocked = new Set();
		for (const targetId of new Set((targetIds || []).map(Number))) {
			if (!Number.isSafeInteger(targetId) || targetId === Number(userId)) continue;
			if (hasBlockBetween(dmBlockUsersById, Number(userId), targetId)) blocked.add(targetId);
		}
		return blocked;
	};
	const records = await Promise.all(
		visibleDms.map(async (dm) => {
			let source = dm;
			let blockedMemberIds = null;
			if (!includePosts && typeof db.getGroupDm === 'function') {
				// 一覧では post が最新1件に切り詰められる場合があるため、ブロック関係が
				// ある会話だけ全履歴を取得し、表示可能な件数を正確に数える。
				const authorIds = [...(dm.post || []).map((message) => Number(message?.userid)), ...(unreadAuthorsByDm.get(String(dm.id)) || []).map(Number)].filter(Number.isInteger);
				const targetIds = [...(dm.member || []), ...authorIds];
				const blocked = blockedIdsFromContext(targetIds)
					?? await getBlockedDmMemberIds(db, userId, targetIds, usersById);
				if (blocked.size > 0) {
					try {
						const full = await db.getGroupDm(dm.id);
						if (full) source = full;
					} catch (_) {
						// 全履歴が取れない場合は切り詰められたまま返す。
					}
				}
				// 全履歴へ差し替えた場合は著者が増えるため判定し直す。
				if (source === dm) blockedMemberIds = blocked;
			}
			return serializeGroupDm(db, source, userId, {
				unreadAuthorIds: unreadAuthorsByDm.get(String(dm.id)) || [],
				includePosts,
				hideLatestContent,
				messageLimit,
				messageBefore,
				usersById,
				blockedMemberIds,
				// 全履歴へ差し替えた場合は著者が増えるため、一覧全体の
				// 集合では足りず、DM ごとの判定に任せる。詳細表示では
				// 一覧全体の集合を取らないため、そちらも DM ごとの判定にする。
				mutedMemberIds: !includePosts && source === dm ? mutedMemberIds : null,
				iconMemberIds: rankMembers
					? rankMembers((source.member || []).filter((id) => Number(id) !== Number(userId)), 3)
					: undefined,
			});
		}),
	);
	return {
		dm: records,
		members: (users || []).filter(Boolean).map(serializeDmMember),
		unread_total: records.reduce((sum, dm) => sum + Number(dm.unread_count || 0), 0),
	};
}

// ownerIds は単一のユーザー ID でも、ストレージプールの所有者 ID 配列でもよい。
function isOwnedDmAttachmentKey(key, ownerIds) {
	try {
		return isAttachmentKeyOwnedBy(key, ownerIds);
	} catch (_) {
		return false;
	}
}

function validatedDmAttachments(message, userId) {
	if (message.attachments === undefined) return undefined;
	if (!Array.isArray(message.attachments)) {
		throw new Error('attachments must be an array');
	}
	if (message.attachments.length > config.limits.dmAttachmentsPerMessage) {
		throw new Error('Too many attachments');
	}
	const normalized = [];
	for (const attachment of message.attachments) {
		if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) {
			throw new Error('Invalid attachment');
		}
		if (attachment.data !== undefined) {
			// 暗号化添付は .nye コンテナへの参照だけを受け付ける。
			if (attachment.e2e !== undefined) {
				throw new Error('Invalid encrypted attachment');
			}
			if (attachment.key !== undefined
				&& (typeof attachment.key !== 'string' || !isOwnedDmAttachmentKey(attachment.key, userId))) {
				throw new Error('Attachment does not belong to the current user');
			}
			// 投稿と同じ検証を通す。本文データは保存前にストレージへ移すため、
			// ここでは必要な項目だけにそろえる。
			decodeBase64File(attachment.data);
			normalized.push({
				data: attachment.data,
				fileName: cleanAttachmentName(attachment.fileName || attachment.name),
				contentType: normalizeContentType(attachment.contentType),
			});
			continue;
		}
		// DM では保存先キーが id に入る形と key に入る形の両方がある。
		// どちらでも参照先は送信者自身のファイルでなければならない（投稿と同じ規則）。
		const reference = typeof attachment.key === 'string' && attachment.key
			? attachment.key
			: (typeof attachment.id === 'string' ? attachment.id : null);
		if (!reference || !isOwnedDmAttachmentKey(reference, userId)) {
			throw new Error('Attachment does not belong to the current user');
		}
		if (attachment.e2e !== undefined) {
			// 暗号化添付は .nye コンテナへの参照と鍵の版だけを持つ。
			// 元のファイル名などの平文メタデータは保存しない。
			const e2e = attachment.e2e;
			if (!e2e || typeof e2e !== 'object' || Array.isArray(e2e)
				|| e2e.v !== 1
				|| !Number.isInteger(e2e.kv) || e2e.kv < 1
				|| !reference.toLowerCase().endsWith('.nye')) {
				throw new Error('Invalid encrypted attachment');
			}
			normalized.push({ id: reference, e2e: { v: 1, kv: e2e.kv } });
			continue;
		}
		// 受け取ったオブジェクトはそのまま保存せず、表示に使う項目だけを残す。
		normalized.push({
			id: typeof attachment.id === 'string' && attachment.id.length <= 512 ? attachment.id : reference,
			...(typeof attachment.key === 'string' && attachment.key ? { key: attachment.key } : {}),
			name: cleanAttachmentName(attachment.name || attachment.fileName),
			type: normalizeAttachmentType(attachment.type, attachment.contentType),
		});
	}
	return normalized;
}

// 本文データ付きの添付はメッセージへ埋め込まず、投稿と同じくストレージへ
// 保存して参照だけを残す。保存量の上限も通常のアップロードと同じ経路で効く。
async function resolveDmAttachmentData(attachments, userId, storage) {
	if (!attachments || !attachments.some((attachment) => attachment.data !== undefined)) {
		return attachments;
	}
	if (!storage || typeof storage.upload !== 'function') {
		throw new Error('Invalid attachment or unavailable storage adapter');
	}
	const resolved = [];
	const uploadedKeys = [];
	try {
		for (const attachment of attachments) {
			if (attachment.data === undefined) {
				resolved.push(attachment);
				continue;
			}
			const uploaded = await storage.upload({
				file: decodeBase64File(attachment.data),
				fileName: attachment.fileName,
				contentType: attachment.contentType,
				folder: `attachments/${userId}`,
			});
			uploadedKeys.push(uploaded.id);
			resolved.push({
				id: uploaded.id,
				name: cleanAttachmentName(attachment.fileName),
				type: normalizeAttachmentType(null, attachment.contentType),
			});
		}
	} catch (error) {
		if (uploadedKeys.length > 0) {
			try {
				if (typeof storage.deleteMany === 'function') await storage.deleteMany(uploadedKeys);
				else if (typeof storage.delete === 'function') await Promise.all(uploadedKeys.map((key) => storage.delete(key)));
			} catch (_) {}
		}
		throw error;
	}
	return resolved;
}

function validatedDmE2eEnvelope(e2e) {
	if (!config.dm.e2eEnabled) {
		throw new Error('DM E2E encryption is temporarily disabled');
	}
	if (!e2e || typeof e2e !== 'object' || Array.isArray(e2e) || e2e.v !== 2) {
		throw new Error('Unsupported E2E format');
	}
	if (!Number.isInteger(e2e.kv) || e2e.kv < 1) {
		throw new Error('Invalid E2E key version');
	}
	if (!isBase64UrlValue(e2e.iv, 8, 64)) {
		throw new Error('Invalid E2E iv');
	}
	if (typeof e2e.data !== 'string' || e2e.data.length === 0
		|| !isWithinRange(e2e.data.length, config.limits.dmE2eCiphertextLength)) {
		throw new Error(lengthError('E2E ciphertext', config.limits.dmE2eCiphertextLength));
	}
	return { v: 2, kv: e2e.kv, iv: e2e.iv, data: e2e.data };
}

async function normalizeClientMessage(message, userId, storage, ownerIds = null) {
	if (!message || typeof message !== 'object') {
		throw new Error('message is required');
	}
	if (message.type === 'system') {
		throw new Error('System messages cannot be sent by users');
	}
	const attachments = validatedDmAttachments(message, ownerIds || [userId]);
	if (message.reply_to !== undefined && (typeof message.reply_to !== 'string' || !message.reply_to.trim() || message.reply_to.length > config.limits.dmReplyToLength || message.reply_to !== message.reply_to.trim())) {
		throw new Error('Invalid reply_to');
	}

	const content = String(message.content || '').trim();

	// E2E暗号化メッセージ
	if (message.e2e && typeof message.e2e === 'object') {
		if (content) {
			throw new Error('E2E messages must not contain plaintext content');
		}
		const e2e = validatedDmE2eEnvelope(message.e2e);
		// 暗号化メッセージの添付も同じ会話鍵で暗号化されたものだけを受け付ける。
		for (const attachment of attachments || []) {
			if (!attachment.e2e || attachment.e2e.kv !== e2e.kv) {
				throw new Error('E2E message attachments must be encrypted with the same conversation key');
			}
		}
		return {
			id: crypto.randomUUID(),
			created_at: new Date().toISOString(),
			type: 'user',
			userid: userId,
			content: '',
			e2e,
			reactions: [],
			...(message.reply_to !== undefined ? { reply_to: message.reply_to } : {}),
			...(attachments !== undefined ? { attachments } : {}),
		};
	}

	if ((attachments || []).some((attachment) => attachment.e2e)) {
		throw new Error('Encrypted attachments require an E2E message');
	}
	if (content && exceedsUnclosedAnimateLowerBound(content, config.limits.dmContentLength)) {
		throw new Error(lengthError('DM content', config.limits.dmContentLength));
	}
	if (content && !isWithinRange(countEffectiveCharacters(content), config.limits.dmContentLength)) {
		throw new Error(lengthError('DM content', config.limits.dmContentLength));
	}
	if (!content && (!attachments || attachments.length === 0)) {
		throw new Error('Message content or attachments are required');
	}

	const resolvedAttachments = await resolveDmAttachmentData(attachments, userId, storage);
	return {
		id: crypto.randomUUID(),
		created_at: new Date().toISOString(),
		type: 'user',
		userid: userId,
		content,
		reactions: [],
		...(message.reply_to !== undefined ? { reply_to: message.reply_to } : {}),
		...(resolvedAttachments !== undefined ? { attachments: resolvedAttachments } : {}),
	};
}

function messageTimestampValue(message) {
	return message?.created_at || message?.createdAt || message?.time || null;
}

function computeSerializedReadCount(dm, message, index, totalRawCount) {
	if (message.read_count !== undefined) {
		return typeof message.read_count === 'number' ? message.read_count : 0;
	}
	const unreadMap = dm.unread || {};
	const senderId = Number(message.userid);
	const recipients = (dm.member || []).map(Number).filter((id) => id !== senderId);
	let readers = 0;
	for (const recipientId of recipients) {
		const unreadForRecipient = Number(unreadMap[recipientId] ?? unreadMap[String(recipientId)] ?? 0);
		const unreadStartIndex = Math.max(0, totalRawCount - unreadForRecipient);
		if (index < unreadStartIndex) {
			readers += 1;
		}
	}
	return readers;
}

// 保存済みメッセージと GET 応答の post 要素は、read_count の補完と時刻の
// 表現（created_at / createdAt / time）だけが異なる。比較はその2点だけを
// 応答時の値にそろえ、それ以外の項目は本文の型を含めて厳密に比べる。
function serializedMessageShape(message, derivedReadCount) {
	const { time: _time, createdAt: _createdAt, read_count: readCount, created_at: _createdAtField, reactions: _reactions, ...rest } = message || {};
	const effectiveReadCount = readCount !== undefined
		? (typeof readCount === 'number' ? readCount : 0)
		: (derivedReadCount ?? null);
	return canonicalDmValue({
		...rest,
		created_at: messageTimestampValue(message),
		read_count: effectiveReadCount,
	});
}

function hasExtraTimestampTampering(requested, original) {
	for (const key of ['time', 'createdAt']) {
		if (Object.prototype.hasOwnProperty.call(requested || {}, key) && requested[key] !== (original || {})[key]) {
			return true;
		}
	}
	return false;
}

function hasMessageHistoryChanged(requested, original, derivedReadCount) {
	if (hasExtraTimestampTampering(requested, original)) {
		return true;
	}
	if (JSON.stringify(serializedMessageShape(requested, derivedReadCount)) !== JSON.stringify(serializedMessageShape(original, derivedReadCount))) {
		return true;
	}
	// 保存時に前後の空白は取り除かれるため、空白だけの変更は改変とみなす。
	const trimmed = typeof requested.content === 'string' ? requested.content.trim() : '';
	return trimmed !== '' && trimmed !== String(original.content ?? '');
}

function hasHistoryEditBeyondDeletion(requested, original, removedIds, derivedReadCount) {
	if (hasExtraTimestampTampering(requested, original)) return true;
	const req = serializedMessageShape(requested, derivedReadCount);
	const orig = serializedMessageShape(original, derivedReadCount);
	if (req.reply_to !== orig.reply_to && !(req.reply_to === undefined && removedIds.has(orig.reply_to))) return true;
	delete req.reply_to;
	delete orig.reply_to;
	if (JSON.stringify(req) !== JSON.stringify(orig)) return true;
	const trimmed = typeof requested.content === 'string' ? requested.content.trim() : '';
	return trimmed !== '' && trimmed !== String(original.content ?? '');
}

async function validateMessageHistoryUpdate(existingMessages, requestedMessages, userId, readCountById = null, storage = null, ownerIds = null) {
	if (!Array.isArray(requestedMessages)) {
		throw new Error('post must be an array');
	}

	const existingById = new Map(existingMessages.map((message) => [message.id, message]));
	const requestedIds = new Set();
	for (const message of requestedMessages) {
		if (!message || typeof message.id !== 'string' || requestedIds.has(message.id)) {
			throw new Error('Invalid message history');
		}
		requestedIds.add(message.id);
	}
	const removedIds = new Set();
	for (const original of existingMessages) {
		if (requestedIds.has(original.id)) continue;
		if (original.userid !== userId || original.type !== 'user') {
			throw new Error('You can only delete your own messages');
		}
		removedIds.add(original.id);
	}

	const ownEdits = [];
	for (const [index, message] of requestedMessages.entries()) {
		const original = existingById.get(message.id);
		if (!original) {
			throw new Error('New messages must use the send endpoint');
		}
		if (original.userid !== userId) {
			if (hasMessageHistoryChanged(message, original, readCountById?.get(original.id))) {
				throw new Error('You can only edit your own messages');
			}
			requestedMessages[index] = original;
			continue;
		}
		if (message.userid !== userId) {
			throw new Error('You can only edit your own messages');
		}
		// システムメッセージは本人の発言ではないため、変更せずに残すことだけ認める。
		if (original.type !== 'user') {
			if (hasMessageHistoryChanged(message, original, readCountById?.get(original.id))) throw new Error('You can only edit your own messages');
			requestedMessages[index] = original;
			continue;
		}
		if (message.type !== 'user') {
			throw new Error('You can only edit your own messages');
		}
		// 暗号化メッセージの編集は単一編集（PATCH）だけ認める。履歴更新での暗号文の差し替えは認めない。
		if ((original.e2e !== undefined || message.e2e !== undefined)
			&& JSON.stringify(canonicalDmValue(message.e2e ?? null)) !== JSON.stringify(canonicalDmValue(original.e2e ?? null))) {
			throw new Error('E2E messages cannot be edited');
		}
		if (message.reply_to !== original.reply_to && !(message.reply_to === undefined && removedIds.has(original.reply_to))) throw new Error('Reply reference cannot be edited');
		if (!original.e2e && message.content !== undefined && typeof message.content !== 'string') {
			throw new Error('Invalid message content');
		}
		const attachments = validatedDmAttachments(message, ownerIds || [userId]);
		if (original.e2e) {
			for (const attachment of attachments || []) {
				if (!attachment.e2e || attachment.e2e.kv !== original.e2e.kv) {
					throw new Error('E2E message attachments must be encrypted with the same conversation key');
				}
			}
		} else if ((attachments || []).some((attachment) => attachment.e2e)) {
			throw new Error('Encrypted attachments require an E2E message');
		}
		const content = String(message.content || '').trim();
		if (content && !message.e2e && exceedsUnclosedAnimateLowerBound(content, config.limits.dmContentLength)) {
			throw new Error(lengthError('DM content', config.limits.dmContentLength));
		}
		if (content && !message.e2e && !isWithinRange(countEffectiveCharacters(content), config.limits.dmContentLength)) {
			throw new Error(lengthError('DM content', config.limits.dmContentLength));
		}
		ownEdits.push({ index, original, message, attachments, content });
	}

	// 自分の行も受け取ったオブジェクトでは保存しない。保存済みの行へ
	// 本文と添付だけを差し替え、時刻や余分な項目の書き換えを残さない。
	for (const { index, original, message, attachments, content } of ownEdits) {
		const resolvedAttachments = attachments === undefined
			? undefined
			: await resolveDmAttachmentData(attachments, userId, storage);
		requestedMessages[index] = {
			...original,
			content: original.e2e || message.content === undefined ? original.content : content,
			...(resolvedAttachments !== undefined ? { attachments: resolvedAttachments } : {}),
		};
		if (message.reply_to === undefined && removedIds.has(original.reply_to)) {
			delete requestedMessages[index].reply_to;
		}
	}

	if (removedIds.size === 0) return removedIds;

	// 削除したメッセージを返信先にしている自分のメッセージは、参照先の表示だけ外す
	// (残したままだと存在しないIDを指してしまう)。
	const requestedPatched = requestedMessages.map((message) => {
		if (!removedIds.has(message.reply_to)) return message;
		// 相手の行は一切変更しない（自分の削除で他人の発言を書き換えない）。
		if (Number(message.userid) !== Number(userId)) return message;
		const { reply_to: _replyTo, ...rest } = message;
		return rest;
	});
	requestedMessages.splice(0, requestedMessages.length, ...requestedPatched);
	return removedIds;
}

async function findDirectDmBetweenUsers(db, userId, otherUserId) {
	const memberIds = Array.from(new Set([Number(userId), Number(otherUserId)]));
	if (memberIds.length === 0 || memberIds.some((id) => !Number.isInteger(id) || id < 0)) {
		return null;
	}
	if (typeof db.findGroupDmByMembers === 'function') {
		return db.findGroupDmByMembers(memberIds);
	}
	// findGroupDmByMembers を持たないアダプタでは一覧から完全一致を探す。
	const dms = await db.getGroupDmsForUser(Number(userId));
	const normalizedMemberIds = [...memberIds].sort((a, b) => a - b);
	return (dms || []).find((dm) => {
		if (!Array.isArray(dm?.member)) return false;
		const members = dm.member.map(Number).sort((a, b) => a - b);
		return members.length === normalizedMemberIds.length
			&& members.every((id, index) => id === normalizedMemberIds[index]);
	}) || null;
}

async function getBlockedDmMemberIds(db, userId, memberIds, usersById = null) {
	// 直接のブロック一覧だけではインポスター人格のブロックを見落とすため、
	// 人格展開を行う findBlockedTargetIds へ統一する。
	return findBlockedTargetIds(db, userId, memberIds);
}

async function hasBlockedDmMemberPair(db, memberIds) {
	const uniqueMemberIds = [...new Set((memberIds || []).map(Number))];
	for (let index = 0; index < uniqueMemberIds.length; index += 1) {
		for (let otherIndex = index + 1; otherIndex < uniqueMemberIds.length; otherIndex += 1) {
			if (await hasBlockRelationship(db, uniqueMemberIds[index], uniqueMemberIds[otherIndex])) {
				return true;
			}
		}
	}
	return false;
}

function normalizeDmMemberIds(value) {
	let parsed = value;
	if (typeof parsed === 'string') {
		try {
			parsed = JSON.parse(parsed);
		} catch (_) {
			parsed = [];
		}
	}
	if (!Array.isArray(parsed)) return [];
	return parsed
		.map((member) => member && typeof member === 'object' ? (member.id ?? member.user_id ?? member.userId) : member)
		.map(Number)
		.filter((id) => Number.isInteger(id) && id >= 0);
}

function getAcceptedDmMemberIds(dm) {
	if (dm?.accepted !== undefined && dm?.accepted !== null) {
		return normalizeDmMemberIds(dm.accepted);
	}
	if (dm?.unread && Object.prototype.hasOwnProperty.call(dm.unread, '_accepted')) {
		return normalizeDmMemberIds(dm.unread._accepted);
	}
	return normalizeDmMemberIds(dm?.member);
}

async function serializeGroupDm(db, dm, userId, { includePosts = true, usersById = null, blockedMemberIds: providedBlockedMemberIds = null, mutedMemberIds: providedMutedMemberIds = null, iconMemberIds = undefined, messageLimit = null, messageBefore = null, hideLatestContent = false, unreadAuthorIds = [] } = {}) {
	const rawMessages = dm.post ? dm.post.slice() : [];
	// 退出済みの送信者も履歴には残る。現在のメンバーだけで判定すると再び見えてしまう。
	const authorIds = [...rawMessages.map((message) => Number(message?.userid)), ...(unreadAuthorIds || []).map(Number)].filter(Number.isInteger);
	const blockedMemberIds = providedBlockedMemberIds
		? new Set([...providedBlockedMemberIds].map(Number))
		: await getBlockedDmMemberIds(db, userId, [...(dm.member || []), ...authorIds], usersById);
	// ミュートした相手のメッセージも表示しない。未読数と件数の扱いはブロックと同じ。
	// 一覧全体の集合が渡された場合は、この DM の対象だけに絞って使う。
	// 他の DM の分まで混ぜると件数・未読数の扱いが変わるため、絞り込みが要る。
	const muteTargets = [...(dm.member || []), ...authorIds].map(Number);
	const mutedIds = providedMutedMemberIds
		? new Set(muteTargets.filter((id) => providedMutedMemberIds.has(id)))
		: await findMutedTargetIds(db, userId, muteTargets).catch(() => new Set());
	for (const mutedId of mutedIds) {
		blockedMemberIds.add(mutedId);
	}
	const totalRawCount = rawMessages.length;
	const rawMessageIds = new Set(rawMessages.map((message) => message?.id));
	const acceptedList = getAcceptedDmMemberIds(dm);
	const isPending = !acceptedList.includes(Number(userId));
	const hiddenReactions = includePosts && !isPending ? await hiddenDmReactionUsers(db, userId, rawMessages, acceptedList) : new Set();

	const messages = rawMessages
		.map((message, index) => ({ message, index }))
		.filter(({ message }) => !blockedMemberIds.has(Number(message?.userid)))
		.map(({ message, index }) => {
			const { time, createdAt, ...rest } = message || {};
			const serialized = {
				...rest,
				...(message?.reactions ? { reactions: visibleDmReactions(message, hiddenReactions) } : {}),
				created_at: message?.created_at || createdAt || time || null,
				read_count: computeSerializedReadCount(dm, message || {}, index, totalRawCount),
			};
			// 削除済みメッセージへの返信参照は、存在しないIDを指すため応答から外す。
			if (serialized.reply_to !== undefined && !rawMessageIds.has(serialized.reply_to)) {
				delete serialized.reply_to;
			}
			return serialized;
		});
	const latestMessage = messages.length > 0 ? messages[messages.length - 1] : null;
	let windowedMessages = messages;
	let hasMoreMessages = false;
	if (includePosts && messageLimit != null) {
		let eligible = messages;
		if (messageBefore != null && messageBefore !== '') {
			const beforeIndex = eligible.findIndex((m) => String(m.id) === String(messageBefore));
			if (beforeIndex >= 0) eligible = eligible.slice(0, beforeIndex);
		}
		const safeLimit = Math.min(Math.max(Number(messageLimit) || 30, 1), 100);
		hasMoreMessages = eligible.length > safeLimit;
		windowedMessages = eligible.slice(-safeLimit);
	}
	const unreadCount = Number(
		dm.unread?.[userId] ?? dm.unread?.[String(userId)] ?? dm.unread_count ?? 0,
	);
	// 一覧取得では dm.post が最新1件のみの正規化済み DM が返るため、
	// 会話全体の件数は dm.message_count を優先し、無ければ従来どおり件数でフォールバックする。
	// (InMemory / D1 アダプタは message_count を返さない可能性がある)
	const rawMessageCount = Number(dm.message_count);
	// ブロック相手のメッセージが含まれる場合は全件数を返すと非表示分が推測できるため、表示可能な件数だけを返す。
	const messageCount = blockedMemberIds.size > 0
		? messages.length
		: (dm.message_count !== undefined
			&& dm.message_count !== null
			&& Number.isFinite(rawMessageCount))
			? rawMessageCount
			: messages.length;

	return {
		id: dm.id,
		title: dm.title || '',
		icon_data: dm.icon_data || null,
		...(iconMemberIds === undefined ? {} : { icon_member_ids: iconMemberIds }),
		member: dm.member.slice(),
		is_accepted: !isPending,
		is_pending: isPending,
		...(!isPending && { typing_preview: config.dm.e2eEnabled ? 'encrypted' : 'plaintext' }),
		host_id: dm.host_id,
		...(dm.state_version == null ? {} : { state_version: String(dm.state_version) }),
		created_at: dm.created_at || dm.createdAt || dm.time || null,
		// 招待の受諾前は履歴も最新メッセージも返さない。
		post: includePosts && !isPending ? windowedMessages : [],
		...(includePosts && messageLimit != null ? { has_more_messages: isPending ? false : hasMoreMessages } : {}),
		message_count: isPending ? 0 : messageCount,
		latest_message: includePosts || isPending ? null : (latestMessage ? {
			id: latestMessage.id,
			created_at: latestMessage.created_at,
			type: latestMessage.type,
			userid: latestMessage.userid || null,
			// 証明済みセッションには封筒を渡し、クライアントが復号してプレビューに出す。
			// 未証明セッションには封筒も本文も出さない。
			e2e: latestMessage.e2e
				? (hideLatestContent || typeof latestMessage.e2e !== 'object'
					? true
					: {
						v: latestMessage.e2e.v,
						kv: latestMessage.e2e.kv,
						iv: latestMessage.e2e.iv,
						data: latestMessage.e2e.data,
					})
				: false,
			content: latestMessage.e2e || hideLatestContent
				? ''
				: String(latestMessage.content || '').slice(0, 200),
		} : null),
		// ブロックした相手の未読数から、メッセージの存在を推測できないようにする。
		unread_count: blockedMemberIds.size > 0 || isPending ? 0 : unreadCount,
	};
}

// 会話の窓だけを取得して serializeGroupDm(includePosts=true, messageLimit 指定時)と
// 同じ応答を作る。アダプタが窓取得に対応していない場合は呼び出し側が従来経路を使う。
async function serializeGroupDmWindow(db, meta, userId, { messageLimit = null, messageBefore = null, usersById = null, iconMemberIds = undefined } = {}) {
	const safeLimit = Math.min(Math.max(Number(messageLimit) || 30, 1), 100);
	const totalRawCount = Number(meta.total_count) || 0;

	const blockedMemberIds = new Set(
		[...(await getBlockedDmMemberIds(db, userId, meta.member || [], usersById))].map(Number),
	);
	// ミュートした相手のメッセージも表示しない。メンバーでない著者は著者一覧と突き合わせる。
	const mutedIds = new Set(
		(typeof db.getMuteIds === 'function' ? await db.getMuteIds(userId).catch(() => []) : [])
			.map(Number).filter(Number.isInteger),
	);
	for (const memberId of meta.member || []) {
		if (mutedIds.has(Number(memberId))) blockedMemberIds.add(Number(memberId));
	}
	// メンバーでない著者とのブロック関係は、閲覧者とブロック関係にあるユーザー全体
	// （閲覧者のブロック一覧と、閲覧者をブロックしているユーザー）との積集合で決まる。
	const candidateIds = new Set();
	let blockersKnown = true;
	let viewerUser = usersById instanceof Map ? usersById.get(Number(userId)) : null;
	if (!viewerUser && typeof db.getUserById === 'function') {
		try { viewerUser = await db.getUserById(userId); } catch (_) { viewerUser = null; }
	}
	if (viewerUser) {
		for (const id of normalizeBlockList(viewerUser.block, userId)) candidateIds.add(id);
	}
	if (typeof db.getBlockerUserIds === 'function') {
		try {
			for (const id of await db.getBlockerUserIds(userId)) candidateIds.add(Number(id));
		} catch (_) {
			// ブロック側一覧が取れない場合は候補を絞れないため、
			// 候補なしとはせず全著者で個別確認する従来経路へ戻る。
			blockersKnown = false;
			candidateIds.clear();
			const authorIds = await db.getGroupDmAuthorIds(meta.id);
			for (const value of authorIds || []) {
				const id = Number(value);
				if (Number.isInteger(id)) candidateIds.add(id);
			}
		}
	}
	candidateIds.delete(Number(userId));
	for (const memberId of meta.member || []) candidateIds.delete(Number(memberId));
	// 候補著者の発言件数だけをアダプタ側で数え、全履歴の著者ID列は読まない。
	const fetchAuthorCounts = async (authorIds, start = null, end = null) => {
		const counts = new Map();
		const ids = [...new Set((authorIds || []).map(Number).filter(Number.isInteger))];
		for (let offset = 0; offset < ids.length; offset += 500) {
			const chunk = await db.getGroupDmAuthorCounts(meta.id, ids.slice(offset, offset + 500), start, end);
			for (const [authorId, count] of chunk || []) {
				counts.set(Number(authorId), (counts.get(Number(authorId)) || 0) + (Number(count) || 0));
			}
		}
		return counts;
	};
	const useAuthorCounts = blockersKnown && typeof db.getGroupDmAuthorCounts === 'function';
	let authorCounts = null;
	let allAuthorIds = null;
	const fetchAllAuthorIds = async () => {
		if (allAuthorIds === null) {
			allAuthorIds = await db.getGroupDmAuthorIds(meta.id);
			for (const authorId of allAuthorIds || []) {
				if (mutedIds.has(Number(authorId))) blockedMemberIds.add(Number(authorId));
			}
		}
		return allAuthorIds;
	};
	if (useAuthorCounts) {
		if (mutedIds.size > 0 || candidateIds.size > 0 || blockedMemberIds.size > 0) {
			authorCounts = await fetchAuthorCounts([
				...(meta.member || []), ...mutedIds, ...candidateIds,
			]);
			for (const authorId of authorCounts.keys()) {
				if (mutedIds.has(authorId)) blockedMemberIds.add(authorId);
			}
		}
		if (candidateIds.size > 0) {
			const targetIds = [...candidateIds].filter((id) => authorCounts?.has(id));
			for (const candidateId of await findBlockedTargetIds(db, userId, targetIds)) {
				blockedMemberIds.add(candidateId);
			}
		}
	} else {
		if (mutedIds.size > 0) await fetchAllAuthorIds();
		if (candidateIds.size > 0) {
			const authorIds = await fetchAllAuthorIds();
			const authorSet = new Set((authorIds || []).map((value) => Number(value)).filter(Number.isInteger));
			const targetIds = [...candidateIds].filter((id) => authorSet.has(id));
			for (const candidateId of await findBlockedTargetIds(db, userId, targetIds)) {
				blockedMemberIds.add(candidateId);
			}
		}
	}
	const blocked = blockedMemberIds;

	// before は表示可能なメッセージの中で探す。対象がブロック著者の発言なら切り捨てない。
	let cutoff = totalRawCount;
	if (messageBefore != null && messageBefore !== '') {
		const beforeIndex = await db.getGroupDmMessageIndex(meta.id, messageBefore);
		if (beforeIndex >= 0) {
			const [target] = await db.getGroupDmMessageSlice(meta.id, beforeIndex, beforeIndex);
			if (target && !blocked.has(Number(target?.userid))) {
				cutoff = beforeIndex;
			}
		}
	}

	let visibleTotal;
	let eligibleVisibleTotal;
	if (blocked.size === 0) {
		visibleTotal = totalRawCount;
		eligibleVisibleTotal = cutoff;
	} else if (useAuthorCounts) {
		// 表示可能件数は候補著者の件数からブロック著者の分を引いて求める。
		const sumCounts = (counts) => [...blocked].reduce(
			(sum, authorId) => sum + (counts?.get(authorId) || 0), 0,
		);
		visibleTotal = totalRawCount - sumCounts(authorCounts);
		eligibleVisibleTotal = cutoff === totalRawCount
			? visibleTotal
			: cutoff - sumCounts(await fetchAuthorCounts([...blocked], 0, cutoff - 1));
	} else {
		const countBlocked = (values) => (values || []).reduce(
			(sum, value) => sum + (blocked.has(Number(value)) ? 1 : 0), 0,
		);
		visibleTotal = totalRawCount - countBlocked(await fetchAllAuthorIds());
		eligibleVisibleTotal = cutoff === totalRawCount
			? visibleTotal
			: cutoff - countBlocked(await db.getGroupDmAuthorIds(meta.id, 0, cutoff - 1));
	}

	let windowed = [];
	if (cutoff > 0) {
		let span = safeLimit;
		for (;;) {
			const start = Math.max(0, cutoff - span);
			const slice = await db.getGroupDmMessageSlice(meta.id, start, cutoff - 1);
			const visible = [];
			(slice || []).forEach((message, offset) => {
				if (!blocked.has(Number(message?.userid))) {
					visible.push({ message, rawIndex: start + offset });
				}
			});
			windowed = visible.slice(-safeLimit);
			if (visible.length >= safeLimit || start === 0) break;
			span *= 4;
		}
	}

	const sliceIds = new Set(windowed.map(({ message }) => message?.id));
	const externalReplyIds = [...new Set(
		windowed.map(({ message }) => message?.reply_to).filter((value) => value !== undefined && !sliceIds.has(value)),
	)];
	const existingIds = new Set(sliceIds);
	if (externalReplyIds.length > 0) {
		const found = await db.getGroupDmExistingMessageIds(meta.id, externalReplyIds);
		for (const id of found || []) existingIds.add(id);
	}

	const acceptedList = getAcceptedDmMemberIds(meta);
	const isPending = !acceptedList.includes(Number(userId));
	const hiddenReactions = isPending ? new Set() : await hiddenDmReactionUsers(db, userId, windowed.map(({ message }) => message), acceptedList);
	const messages = windowed.map(({ message, rawIndex }) => {
		const { time, createdAt, ...rest } = message || {};
		const serialized = {
			...rest,
			...(message?.reactions ? { reactions: visibleDmReactions(message, hiddenReactions) } : {}),
			created_at: message?.created_at || createdAt || time || null,
			read_count: computeSerializedReadCount(meta, message || {}, rawIndex, totalRawCount),
		};
		if (serialized.reply_to !== undefined && !existingIds.has(serialized.reply_to)) {
			delete serialized.reply_to;
		}
		return serialized;
	});

	const unreadCount = Number(
		meta.unread?.[userId] ?? meta.unread?.[String(userId)] ?? meta.unread_count ?? 0,
	);
	const rawMessageCount = Number(meta.message_count);
	const messageCount = blocked.size > 0
		? visibleTotal
		: (meta.message_count !== undefined && meta.message_count !== null && Number.isFinite(rawMessageCount))
			? rawMessageCount
			: visibleTotal;

	return {
		id: meta.id,
		title: meta.title || '',
		icon_data: meta.icon_data || null,
		...(iconMemberIds === undefined ? {} : { icon_member_ids: iconMemberIds }),
		member: meta.member.slice(),
		is_accepted: !isPending,
		is_pending: isPending,
		...(!isPending && { typing_preview: config.dm.e2eEnabled ? 'encrypted' : 'plaintext' }),
		host_id: meta.host_id,
		...(meta.state_version == null ? {} : { state_version: String(meta.state_version) }),
		created_at: meta.created_at || meta.createdAt || meta.time || null,
		post: isPending ? [] : messages,
		has_more_messages: isPending ? false : eligibleVisibleTotal > safeLimit,
		message_count: isPending ? 0 : messageCount,
		latest_message: null,
		unread_count: blocked.size > 0 || isPending ? 0 : unreadCount,
	};
}

async function buildDmWindowPayload(db, meta, userId, { messageLimit = null, messageBefore = null } = {}) {
	const memberIds = [...new Set(meta.member || [])];
	const rankMembersPromise = buildMemberRanker(db, userId, memberIds).catch(() => null);
	let users = [];
	let usersFetchSucceeded = true;
	if (memberIds.length > 0) {
		try {
			users = db.getUsersByIds
				? await db.getUsersByIds(memberIds)
				: await Promise.all(memberIds.map((id) => db.getUserById(id)));
		} catch (_) {
			users = [];
			usersFetchSucceeded = false;
		}
	}
	await attachGroupBadgesToUsers(db, users);
	const usersById = usersFetchSucceeded
		? new Map((users || []).filter(Boolean).map((user) => [Number(user.id), user]))
		: null;
	const rankMembers = await rankMembersPromise;
	const record = await serializeGroupDmWindow(db, meta, userId, {
		messageLimit,
		messageBefore,
		usersById,
		iconMemberIds: rankMembers
			? rankMembers((meta.member || []).filter((id) => Number(id) !== Number(userId)), 3)
			: undefined,
	});
	return {
		dm: [record],
		members: (users || []).filter(Boolean).map(serializeDmMember),
		unread_total: Number(record.unread_count || 0),
	};
}

function handleDmReaction(add) {
	return async (req, res) => {
		const db = getDbAdapter(req);
		const { dmId, messageId } = req.params;
		const userId = Number(req.user.id);
		const rawReaction = req.body?.reaction ?? req.body?.emoji ?? req.query?.reaction ?? req.query?.emoji;
		const reaction = normalizeDmReaction(rawReaction);
		if (!reaction) return res.status(400).json({ error: 'Invalid reaction' });
		if (typeof messageId !== 'string' || !messageId || messageId.length > 128) {
			return res.status(400).json({ error: 'Invalid message id' });
		}
		if (typeof db.getGroupDmReactionTarget !== 'function' || typeof db.setGroupDmReaction !== 'function') {
			return res.status(500).json({ error: 'リアクションの更新に失敗しました' });
		}
		try {
			return await runDmReactionSerialized(JSON.stringify([dmId, messageId]), async () => {
				const target = await db.getGroupDmReactionTarget(dmId, messageId, userId);
				if (!target) {
					// 対象が無いときだけ所属を確認し、非メンバーには従来どおり 403 を返す。
					const dm = await getDmMeta(db, dmId);
					if (dm && (!dm.member.map(Number).includes(userId) || !getAcceptedDmMemberIds(dm).includes(userId))) {
						return res.status(403).json({ error: 'Forbidden' });
					}
					return res.status(404).json({ error: 'Message not found' });
				}
				const senderId = Number(target.message.userid);
				const [blocked, muted] = await Promise.all([
					getBlockedDmMemberIds(db, userId, [...target.member, senderId]), findMutedTargetIds(db, userId, [senderId]),
				]);
				if (blocked.has(senderId) || muted.has(senderId)) return res.status(404).json({ error: 'Message not found' });
				if (add && blocked.size) return res.status(403).json({ error: 'ブロック関係のあるメンバーがいます' });
				const { member, audience } = target;
				const result = await db.setGroupDmReaction(dmId, messageId, userId, reaction, add, { senderId, member, audience });
				if (!result || result.error === 'not_found') return res.status(404).json({ error: 'Message not found' });
				if (result.error === 'conflict') return res.status(409).json({ error: 'DM changed; reload and retry' });
				if (result.error === 'limit') return res.status(409).json({ error: 'Too many reactions' });
				if (result.error) return res.status(500).json({ error: 'リアクションの更新に失敗しました' });
				if (!result.message) throw new Error('Missing updated DM message');
				const version = result.message.reaction_version || 0;
				if (result.changed) {
					try {
						await publishDmMessageMutation(req, dmId, userId, result.audience, {
							type: 'dm_message_reaction', message_id: String(messageId), reaction_version: version,
						}, result.message);
					} catch (error) {
						console.warn('[dm] reaction realtime delivery failed:', error.message);
					}
					const realtime = req.app.locals.realtime;
					if (realtime && typeof realtime.publishDmReaction === 'function'
						&& typeof realtime.sendToUsers !== 'function' && typeof realtime.sendToUser !== 'function') {
						const reactions = normalizeDmReactions(result.message.reactions);
						for (const targetId of result.audience || []) {
							try {
								realtime.publishDmReaction(targetId, dmId, messageId, reactions, {
									emoji: reaction, user_id: userId, action: add ? 'add' : 'remove',
								});
							} catch (error) {
								console.warn('[dm] reaction realtime delivery failed:', error.message);
							}
						}
					}
				}
				const hidden = await hiddenDmReactionUsers(db, userId, [result.message], result.audience);
				return res.json({
					success: true,
					message_id: String(messageId),
					reactions: visibleDmReactions(result.message, hidden),
					reaction_version: version,
				});
			});
		} catch (error) {
			if (error.code === 'KEYED_LOCK_BUSY' || error?.statusCode === 503) {
				return res.status(503).json({ error: '混み合っています。しばらく待ってから再度お試しください。' });
			}
			console.error('[dm] reaction error:', error);
			return res.status(500).json({ error: 'リアクションの更新に失敗しました' });
		}
	};
}

router.get({
	path: '/',
	summary: 'DMグループ一覧の取得',
	auth: 'required',
}, requireAuth, dmNoStore, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;
	const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
	const offset = parseInt(req.query.offset, 10) || 0;

	try {
		const dms = await db.getGroupDmsForUser(userId, { limit, offset });
		const proved = await dmKeyProved(db, req);
		const payload = await buildDmPayload(db, dms, userId, { includePosts: false, hideLatestContent: !proved });
		res.json(payload);
	} catch (err) {
		console.error('[dm] list error:', err);
		res.status(500).json({ error: 'DMの取得に失敗しました' });
	}
});

router.get({
	path: '/unread',
	summary: 'DM全体の未読件数取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;

	try {
		const count = await getVisibleDmUnreadCount(db, userId);
		res.json({ unread_count: count });
	} catch (err) {
		console.error('[dm] unread error:', err);
		res.status(500).json({ error: '未読数の取得に失敗しました' });
	}
});

router.get({
	path: '/unread-counts',
	summary: 'DMグループごとの未読件数マップ取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;

	try {
		if (typeof db.getGroupDmUnreadCounts !== 'function') throw new Error('getGroupDmUnreadCounts unavailable');
		// 未読件数と可視性データは独立しているため重ねる。
		const [counts, visibility] = await Promise.all([
			db.getGroupDmUnreadCounts(userId),
			typeof db.getGroupDmVisibilityDataForUser === 'function'
				? db.getGroupDmVisibilityDataForUser(userId)
				: [],
		]);
		const visibilityById = new Map((visibility || []).map((dm) => [String(dm.id), dm]));
		const unreadByDm = {};
		let unreadTotal = 0;
		const blockCheckEntries = [];
		for (const row of counts || []) {
			const dmId = row.dm_id ?? row.dmId ?? row.id;
			let count = Number(row.unread_count ?? row.unreadCount ?? 0) || 0;
			if (count > 0) {
				const vis = visibilityById.get(String(dmId));
				const accepted = vis ? (Array.isArray(vis.accepted) ? vis.accepted.map(Number) : (vis.member || []).map(Number)) : null;
				if (!vis || (accepted && !accepted.includes(Number(userId)))) {
					count = 0;
				} else {
					blockCheckEntries.push({ dmId, memberIds: [...(vis.member || []), ...(vis.unread_author_ids || [])] });
				}
			}
			unreadByDm[dmId] = count;
			unreadTotal += count;
		}
		if (blockCheckEntries.length > 0) {
			// ブロック関係は閲覧者と相手の組で決まるため、全DM分をまとめて1回で判定する。
			const allMemberIds = [...new Set(blockCheckEntries.flatMap((entry) => entry.memberIds))];
			const blockedMemberIds = await getBlockedDmMemberIds(db, userId, allMemberIds).catch(() => new Set());
			for (const mutedId of await findMutedTargetIds(db, userId, allMemberIds).catch(() => new Set())) {
				blockedMemberIds.add(mutedId);
			}
			for (const entry of blockCheckEntries) {
				if (entry.memberIds.some((memberId) => blockedMemberIds.has(Number(memberId)))) {
					unreadTotal -= unreadByDm[entry.dmId];
					unreadByDm[entry.dmId] = 0;
				}
			}
		}
		res.json({
			unread_total: unreadTotal,
			unread_by_dm: unreadByDm,
		});
	} catch (err) {
		console.error('[dm] unread-counts error:', err);
		res.status(500).json({ error: '未読サマリーの取得に失敗しました' });
	}
});

router.get({
	path: '/find',
	summary: '指定ユーザーとの1対1 DMグループの検索',
	auth: 'required',
}, requireAuth, requireDmKeyProof, async (req, res) => {
	const db = getDbAdapter(req);
	const currentUserId = Number(req.user.id);
	const otherUserId = Number(req.query.user_id);

	if (!Number.isInteger(otherUserId) || otherUserId < 0) {
		return res.status(400).json({ error: '有効なuser_idを指定してください' });
	}

	try {
		const directDm = await findDirectDmBetweenUsers(db, currentUserId, otherUserId);
		if (!directDm) {
			return res.json({ dm: null });
		}
		res.json({ dm: await serializeGroupDm(db, directDm, currentUserId) });
	} catch (err) {
		console.error('[dm] find direct dm error:', err);
		res.status(500).json({ error: 'DMの検索に失敗しました' });
	}
});

router.get({
	path: '/keys',
	summary: 'DMメンバーのE2E公開鍵一覧取得',
	auth: 'required',
}, requireAuth, dmNoStore, requireDmE2e, async (req, res) => {
	const db = getDbAdapter(req);

	try {
		const rawIds = [...new Set(String(req.query.user_ids || '')
			.split(',')
			.map((s) => parseInt(s.trim(), 10))
			.filter((n) => Number.isInteger(n) && n >= 0))];
		if (rawIds.length > 1000) {
			return res.status(400).json({ error: 'user_ids is too many' });
		}
		if (rawIds.length === 0) {
			return res.json({ keys: {} });
		}
		const rows = await db.getDmPublicKeys(rawIds);
		const keys = {};
		for (const row of rows) {
			keys[String(row.user_id)] = row.public_key;
		}
		res.json({ keys });
	} catch (err) {
		console.error('[dm] keys error:', err);
		res.status(500).json({ error: '公開鍵の取得に失敗しました' });
	}
});

router.post({
	path: '/keys',
	summary: '自分のE2E暗号化公開鍵の登録・更新',
	auth: 'required',
}, requireAuth, dmNoStore, requireInteractiveSession, requireDmKeyProof, requireDmE2e, async (req, res) => {
	const db = getDbAdapter(req);
	const { public_key } = req.body || {};

	if (typeof public_key !== 'string' || public_key.length < config.limits.dmE2ePublicKeyLength.min || public_key.length > config.limits.dmE2ePublicKeyLength.max) {
		return res.status(400).json({ error: 'public_key is required' });
	}

	try {
		await db.setDmPublicKey(req.user.id, public_key);
		res.json({ success: true });
	} catch (err) {
		console.error('[dm] set keys error:', err);
		res.status(500).json({ error: '公開鍵の登録に失敗しました' });
	}
});

router.get({
	path: '/keys/material',
	summary: '自分の包んだ秘密鍵の取得',
	auth: 'required',
}, requireAuth, dmNoStore, requireSessionOrBot, requireDmE2e, async (req, res) => {
	const db = getDbAdapter(req);
	try {
		const material = await db.getDmKeyMaterial(req.user.id);
		const configured = Boolean(material?.wrapped_private_key);
		const proved = configured
			? await dmKeyActuallyProved(db, req, material)
			: false;
		const locked = configured
			? (await dmKeyLockState(db, req.user.id, dmKeyProofSubject(req))).locked
			: false;
		res.json({
			user_id: req.user.id,
			configured,
			proved,
			locked,
			public_key: configured ? material.public_key : null,
			wrapped_private_key: proved ? material.wrapped_private_key : null,
			salt: proved ? material.salt : null,
			kdf_params: proved ? material.kdf_params : null,
			version: configured ? Number(material.version || 0) : 0,
		});
	} catch (err) {
		console.error('[dm] key material error:', err);
		res.status(500).json({ error: 'キーコードの状態を取得できませんでした' });
	}
});

router.post({
	path: '/keys/challenge/answer',
	summary: 'キーコード設定用チャレンジの正解の発行',
	auth: 'required',
}, requireAuth, dmNoStore, requireInteractiveSession, requireDmE2e, async (req, res) => {
	const db = getDbAdapter(req);
	try {
		const answer = crypto.randomBytes(32).toString('base64url');
		await db.setDmPendingVerifier(
			req.user.id,
			req.user.sessionTokenHash,
			dmKeyAnswerHash(answer),
			new Date(Date.now() + DM_KEY_CHALLENGE_TTL_MS).toISOString(),
		);
		res.json({ answer });
	} catch (err) {
		console.error('[dm] key answer error:', err);
		res.status(500).json({ error: 'キーコードを確認できませんでした' });
	}
});

router.get({
	path: '/keys/challenge',
	summary: 'キーコード証明用チャレンジの取得',
	auth: 'required',
}, requireAuth, dmNoStore, requireSessionOrBot, requireDmE2e, async (req, res) => {
	const db = getDbAdapter(req);
	try {
		const material = await dmKeyMaterialWithRotation(db, req.user.id);
		if (!material?.wrapped_private_key) {
			return res.status(404).json({ error: 'キーコードが設定されていません', configured: false });
		}
		const lock = await dmKeyLockState(db, req.user.id, dmKeyProofSubject(req));
		if (lock.locked) {
			return res.status(403).json({ error: 'キーコードの入力がロックされています', locked: true });
		}
		if (!material.verifier) {
			return res.status(409).json({ error: 'キーコードを確認できませんでした', code: 'challenge-rotated' });
		}
		res.json({
			challenge: material.challenge,
			salt: material.salt,
			kdf_params: material.kdf_params,
			version: Number(material.version || 0),
		});
	} catch (err) {
		console.error('[dm] key challenge error:', err);
		res.status(500).json({ error: 'キーコードを確認できませんでした' });
	}
});

async function handleDmKeyProve(req, res) {
	const db = getDbAdapter(req);
	const subject = dmKeyProofSubject(req);
	const answer = req.body?.answer;
	if (!isBase64UrlValue(answer, 32, 128)) {
		return res.status(400).json({ error: 'answer is required' });
	}
	try {
		const material = await dmKeyMaterialWithRotation(db, req.user.id);
		if (!material?.wrapped_private_key) {
			return res.status(404).json({ error: 'キーコードが設定されていません', configured: false });
		}
		const lock = await dmKeyLockState(db, req.user.id, subject);
		if (lock.locked) {
			return res.status(403).json({ error: 'キーコードの入力がロックされています', locked: true });
		}
		const answerHash = dmKeyAnswerHash(answer);
		if (!material.verifier || dmKeyHashEquals(material.prev_verifier, answerHash)) {
			return res.status(409).json({ error: 'キーコードを確認できませんでした', code: 'challenge-rotated' });
		}
		if (!dmKeyHashEquals(material.verifier, answerHash)) {
			const [session, account] = await Promise.all([
				db.recordDmUnlockFailure(req.user.id, subject, DM_KEY_CODE_MAX_FAILURES),
				db.recordDmUnlockFailure(req.user.id, DM_KEY_CODE_ACCOUNT_LOCK_KEY, DM_KEY_CODE_ACCOUNT_MAX_FAILURES),
			]);
			return res.status(403).json({
				error: 'キーコードが違います',
				locked: session.locked === true || account.locked === true,
			});
		}
		// 使った正解は捨て、新しい正解を発行する。暗号文の差し替えで完了する
		const nextAnswer = crypto.randomBytes(32).toString('base64url');
		await db.updateDmKeyChallenge(req.user.id, {
			verifier: null,
			prevVerifier: material.verifier,
			rotationExpiresAt: new Date(Date.now() + DM_KEY_CHALLENGE_TTL_MS).toISOString(),
		});
		await db.setDmPendingVerifier(
			req.user.id,
			subject,
			dmKeyAnswerHash(nextAnswer),
			new Date(Date.now() + DM_KEY_CHALLENGE_TTL_MS).toISOString(),
		);
		await db.markDmProved(req.user.id, subject, Number(material.version || 0));
		await db.clearDmUnlockFailures(req.user.id, subject);
		await db.clearDmUnlockFailures(req.user.id, DM_KEY_CODE_ACCOUNT_LOCK_KEY);
		res.json({ success: true, version: Number(material.version || 0), answer: nextAnswer });
	} catch (err) {
		console.error('[dm] key prove error:', err);
		res.status(500).json({ error: 'キーコードを確認できませんでした' });
	}
}

router.post({
	path: '/keys/prove',
	summary: 'キーコードの証明',
	auth: 'required',
}, requireAuth, dmNoStore, requireSessionOrBot, requireDmE2e, async (req, res) => {
	// 失敗回数と正解の差し替えが競合しないよう、証明はユーザー単位で直列化する。
	await runDmKeyProveSerialized(String(req.user.id), () => handleDmKeyProve(req, res));
});

router.post({
	path: '/keys/challenge',
	summary: 'キーコード証明用チャレンジの差し替え',
	auth: 'required',
}, requireAuth, dmNoStore, requireSessionOrBot, requireDmKeyProofStrict, requireDmE2e, async (req, res) => {
	const db = getDbAdapter(req);
	const challenge = req.body?.challenge;
	if (!isBase64UrlValue(challenge, 40, 512)) {
		return res.status(400).json({ error: 'challenge is required' });
	}
	try {
		const verifier = await consumeDmKeyAnswer(db, req);
		if (!verifier) {
			return res.status(409).json({ error: 'キーコードを確認できませんでした', code: 'challenge-rotated' });
		}
		await db.updateDmKeyChallenge(req.user.id, {
			challenge,
			verifier,
			prevVerifier: null,
			rotationExpiresAt: null,
		});
		res.json({ success: true });
	} catch (err) {
		console.error('[dm] key challenge rotate error:', err);
		res.status(500).json({ error: 'キーコードを確認できませんでした' });
	}
});

const DM_KEY_SAVE_FAILURES = {
	setup: { log: '[dm] key setup error:', message: 'キーコードを設定できませんでした' },
	change: { log: '[dm] key change error:', message: 'キーコードを変更できませんでした' },
	reset: { log: '[dm] key reset error:', message: 'キーコードをリセットできませんでした' },
};

// 設定・変更・リセットで共通の鍵素材の保存
async function saveDmKeyMaterial(req, res, mode) {
	const db = getDbAdapter(req);
	const material = parseDmKeyMaterial(req.body, { requirePublicKey: mode !== 'change' });
	if (!material) return res.status(400).json({ error: 'key material is required' });
	try {
		const existing = mode === 'reset' ? null : await db.getDmKeyMaterial(req.user.id);
		if (mode === 'setup' && existing?.wrapped_private_key) {
			return res.status(409).json({ error: 'キーコードは設定済みです' });
		}
		if (mode === 'change' && !existing?.wrapped_private_key) {
			return res.status(404).json({ error: 'キーコードが設定されていません', configured: false });
		}
		const verifier = await consumeDmKeyAnswer(db, req);
		if (!verifier) return res.status(400).json({ error: 'challenge answer is required' });
		const version = await db.setDmKeyMaterial(req.user.id, {
			...material,
			...(mode === 'change' ? { publicKey: existing.public_key } : {}),
			verifier,
		});
		await db.clearDmUnlockFailures(req.user.id);
		await db.markDmProved(req.user.id, req.user.sessionTokenHash, version);
		if (mode !== 'change') {
			await createNotificationIfAllowed(db, {
				userId: req.user.id,
				type: mode === 'setup' ? 'dm_key_code_setup' : 'dm_key_code_reset',
				fromUserId: null,
				target: { kind: 'route', value: '#dm' },
			});
		}
		res.json({ success: true, version });
	} catch (err) {
		console.error(DM_KEY_SAVE_FAILURES[mode].log, err);
		res.status(500).json({ error: DM_KEY_SAVE_FAILURES[mode].message });
	}
}

router.post({
	path: '/keys/setup',
	summary: 'キーコードの初回設定',
	auth: 'required',
}, requireAuth, dmNoStore, requireInteractiveSession, requireDmE2e, async (req, res) => runDmKeyMaterialSerialized(String(req.user.id), () => saveDmKeyMaterial(req, res, 'setup')));

router.post({
	path: '/keys/change',
	summary: 'キーコードの変更',
	auth: 'required',
}, requireAuth, dmNoStore, requireInteractiveSession, requireDmKeyProof, requireDmE2e, async (req, res) => runDmKeyMaterialSerialized(String(req.user.id), () => saveDmKeyMaterial(req, res, 'change')));

router.post({
	path: '/keys/reset',
	summary: 'キーコードと鍵のリセット',
	auth: 'required',
}, requireAuth, dmNoStore, requireInteractiveSession, requireDmE2e, async (req, res) => runDmKeyMaterialSerialized(String(req.user.id), () => saveDmKeyMaterial(req, res, 'reset')));

async function loadDmForConversationKeys(req, res) {
	const db = getDbAdapter(req);
	// 参加判定はメタ取得で済ませる
	const dm = await getDmMeta(db, req.params.dmId).catch(() => null);
	if (!dm) {
		res.status(404).json({ error: 'DMが見つかりません' });
		return null;
	}
	const memberIds = (dm.member || []).map(Number);
	if (!memberIds.includes(Number(req.user.id))
		|| !getAcceptedDmMemberIds(dm).includes(Number(req.user.id))) {
		res.status(404).json({ error: 'DMが見つかりません' });
		return null;
	}
	return { db, dm, memberIds };
}

router.get({
	path: '/:dmId/keys',
	summary: '会話鍵の状態取得',
	auth: 'required',
}, requireAuth, requireSessionOrBot, requireDmKeyProofStrict, requireDmE2e, async (req, res) => {
	try {
		const loaded = await loadDmForConversationKeys(req, res);
		if (!loaded) return;
		const state = await loaded.db.getDmConversationKeyState(req.params.dmId, req.user.id);
		res.json(state);
	} catch (err) {
		console.error('[dm] conversation keys error:', err);
		res.status(500).json({ error: '会話鍵を取得できませんでした' });
	}
});

router.get({
	path: '/:dmId/keys/:version',
	summary: '指定した版の会話鍵の取得',
	auth: 'required',
}, requireAuth, requireSessionOrBot, requireDmKeyProofStrict, requireDmE2e, async (req, res) => {
	const version = Number(req.params.version);
	if (!Number.isInteger(version) || version < 1) {
		return res.status(400).json({ error: 'version is required' });
	}
	try {
		const loaded = await loadDmForConversationKeys(req, res);
		if (!loaded) return;
		const key = await loaded.db.getDmConversationKey(req.params.dmId, version, req.user.id);
		if (!key) return res.status(404).json({ error: '会話鍵が見つかりません' });
		res.json(key);
	} catch (err) {
		console.error('[dm] conversation key error:', err);
		res.status(500).json({ error: '会話鍵を取得できませんでした' });
	}
});

router.post({
	path: '/:dmId/keys',
	summary: '会話鍵の保存',
	auth: 'required',
}, requireAuth, requireSessionOrBot, requireDmKeyProofStrict, requireDmE2e, dmSendLimiter, async (req, res) => {
	const version = Number(req.body?.version);
	const entries = req.body?.entries;
	if (!Number.isInteger(version) || version < 1
		|| !Array.isArray(entries) || entries.length === 0 || entries.length > 1000) {
		return res.status(400).json({ error: 'version and entries are required' });
	}
	try {
		const loaded = await loadDmForConversationKeys(req, res);
		if (!loaded) return;
		const { db, memberIds } = loaded;
		const parsedEntries = [];
		const seenUserIds = new Set();
		for (const entry of entries) {
			const userId = Number(entry?.user_id);
			if (!Number.isInteger(userId) || !memberIds.includes(userId) || seenUserIds.has(userId)) {
				return res.status(400).json({ error: 'Invalid conversation key entry' });
			}
			if (!isBase64UrlValue(entry.wrapped_key, 40, 512)
				|| typeof entry.wrapper_public_key !== 'string'
				|| entry.wrapper_public_key.length < config.limits.dmE2ePublicKeyLength.min
				|| entry.wrapper_public_key.length > config.limits.dmE2ePublicKeyLength.max
				|| typeof entry.recipient_public_key !== 'string'
				|| entry.recipient_public_key.length < config.limits.dmE2ePublicKeyLength.min
				|| entry.recipient_public_key.length > config.limits.dmE2ePublicKeyLength.max) {
				return res.status(400).json({ error: 'Invalid conversation key entry' });
			}
			seenUserIds.add(userId);
			parsedEntries.push({
				userId,
				wrappedKey: entry.wrapped_key,
				wrapperPublicKey: entry.wrapper_public_key,
				recipientPublicKey: entry.recipient_public_key,
			});
		}
		// 新しい版を部分的な集合で先取りされると正規の更新ができなくなるため、
		// 新規作成する版は承認済みの全員分が揃っていないと受け付けない。
		// 既存の版へ後から加入者の分を追加する場合は、部分的な集合でよい。
		const state = await db.getDmConversationKeyCurrent(req.params.dmId);
		if (version === state.current_version + 1) {
			const acceptedIds = getAcceptedDmMemberIds(loaded.dm);
			if (acceptedIds.some((userId) => !seenUserIds.has(userId))) {
				return res.status(400).json({ error: 'Invalid conversation key entry' });
			}
		}
		// 受信者の公開鍵は登録済みのものと一致する分だけ受け付ける。
		const publicKeyRows = await db.getDmPublicKeys(parsedEntries.map((entry) => entry.userId));
		const registeredKeys = new Map((publicKeyRows || [])
			.filter((row) => row.public_key)
			.map((row) => [Number(row.user_id), row.public_key]));
		if (parsedEntries.some((entry) => registeredKeys.get(entry.userId) !== entry.recipientPublicKey)) {
			return res.status(400).json({ error: 'Invalid conversation key entry' });
		}
		if (version > state.current_version + 1) {
			return res.status(400).json({ error: 'Invalid conversation key version' });
		}
		const created = await db.setDmConversationKeys(req.params.dmId, version, parsedEntries, {
			createVersion: version === state.current_version + 1,
			createdBy: req.user.id,
		});
		const nextState = await db.getDmConversationKeyCurrent(req.params.dmId);
		res.json({ created, current_version: nextState.current_version });
	} catch (err) {
		console.error('[dm] conversation keys save error:', err);
		res.status(500).json({ error: '会話鍵を保存できませんでした' });
	}
});

router.post({
	path: '/',
	summary: '新規DMグループの作成',
	auth: 'required',
}, requireAuth, requireDmKeyProof, dmSendLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;
	const { member, title } = req.body || {};

	try {
		if (!Array.isArray(member) || member.length === 0) {
			return res.status(400).json({ error: 'member is required' });
		}
		if (member.length > config.limits.dmMaxMembers + 1) {
			return res.status(400).json({ error: `DMのメンバーは${config.limits.dmMaxMembers}人までです` });
		}
		if (typeof title === 'string' && title.trim().length > config.limits.dmTitleLength) {
			return res.status(400).json({ error: `DMの名前は${config.limits.dmTitleLength}文字までです` });
		}

		// 表記の違う同じ相手が重複して入らないよう、解決後に重複を除く。
		const memberIds = Array.from(new Set(
			await Promise.all(Array.from(new Set(member)).map((value) => resolveUserIdValue(db, value))),
		));
		if (memberIds.some((id) => !Number.isInteger(id) || id < 0)) {
			return res.status(400).json({ error: 'Invalid member ids' });
		}
		if (!memberIds.includes(userId)) {
			memberIds.unshift(userId);
		}
		if (memberIds.length > config.limits.dmMaxMembers) {
			return res.status(400).json({ error: `DMのメンバーは${config.limits.dmMaxMembers}人までです` });
		}

		const membersToValidate = memberIds.filter((id) => id !== userId);
		const fetchedTargets = db.getUsersByIds
			? await db.getUsersByIds(membersToValidate)
			: await Promise.all(membersToValidate.map((id) => db.getUserById(id)));
		const targetsById = new Map((fetchedTargets || []).filter(Boolean).map((user) => [Number(user.id), user]));
		const targetUsers = [];
		for (const memberId of membersToValidate) {
			const user = targetsById.get(Number(memberId));
			if (!user) {
				return res
					.status(404)
					.json({ error: `User ${memberId} not found` });
			}
			const invitationPolicy = user.settings?.dm_invitation || user.settings?.dm_permission || 'require_approval';
			if (invitationPolicy === 'deny' || invitationPolicy === 'reject') {
				return res.status(403).json({
					error: `${user.name || 'ユーザー'}はDMの招待を受け付けていません`,
				});
			}
			targetUsers.push(user);
		}
		if (await hasBlockedDmMemberPair(db, memberIds)) {
			return res.status(403).json({
				error: 'ブロック関係のユーザーとDMを作成できません',
			});
		}

		const acceptedMembers = [userId];
		const followResults = await Promise.all(targetUsers.map(async (targetUser) => {
			const invitationPolicy = targetUser.settings?.dm_invitation || targetUser.settings?.dm_permission || 'require_approval';
			if (invitationPolicy === 'always' || invitationPolicy === 'allow') return true;
			return typeof db.isFollowing === 'function'
				? Boolean(await db.isFollowing(targetUser.id, userId))
				: false;
		}));
		targetUsers.forEach((targetUser, index) => {
			if (followResults[index]) acceptedMembers.push(targetUser.id);
		});

		// 同じメンバー集合の同時作成で会話が二重にできないよう、既存確認と作成を直列化する。
		const found = await runDmCreateSerialized([...memberIds].sort((a, b) => a - b).join(','), async () => {
			const existing = await db.findGroupDmByMembers(memberIds);
			if (existing) return { dm: existing, created: false };
			const createdDm = await db.createGroupDm({
				hostId: userId,
				member: memberIds,
				accepted: acceptedMembers,
				title: typeof title === 'string' ? title.trim() : '',
			});
			return { dm: createdDm, created: true };
		});
		if (!found.created) {
			return res.json({
				dm: await serializeGroupDm(db, found.dm, userId),
				created: false,
			});
		}
		let dm = found.dm;
		dm = await appendSystemEvent(req, dm.id, userId, `@${userId}が参加しました`);
		const invitedIds = memberIds.filter(id => Number(id) !== Number(userId));
		if (invitedIds.length) dm = await appendSystemEvent(req, dm.id, userId, invitationEvent(userId, invitedIds));
		for (const id of acceptedMembers.filter(id => Number(id) !== Number(userId))) {
			dm = await appendSystemEvent(req, dm.id, id, `@${id}が参加しました`);
		}

		res.status(201).json({ dm: await serializeGroupDm(db, dm, userId), created: true });
	} catch (err) {
		console.error('[dm] create error:', err);
		res.status(500).json({ error: 'DM 作成に失敗しました' });
	}
});

function dmTypingMode(settings) {
	const mode = settings?.dm_realtime_send;
	return mode === undefined ? 'content' : ['content', 'typing'].includes(mode) ? mode : 'none';
}

// Ephemeral typing: no history entry, cache, notification, push, or outbox.
router.post({
	path: '/:dmId/typing',
	summary: 'DMの入力中状態を一時配信',
	auth: 'required',
}, requireAuth, requireInteractiveSession, requireDmKeyProof, dmTypingLimiter, dmNoStore, async (req, res) => {
	const { active, stream_id: streamId, seq } = req.body || {};
	if (typeof active !== 'boolean' || typeof streamId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(streamId)
		|| !Number.isSafeInteger(seq) || seq < 1) {
		return res.status(400).json({ error: 'Invalid typing update' });
	}
	const userId = Number(req.user.id);
	const mode = dmTypingMode(req.user.visibilityUser?.settings);
	if (active && mode === 'none') return res.status(204).end();

	const db = getDbAdapter(req);
	const realtime = req.app.locals.realtime;
	try {
		const dm = await getDmMeta(db, req.params.dmId);
		const members = new Set(normalizeDmMemberIds(dm?.member));
		const accepted = [...new Set(getAcceptedDmMemberIds(dm))].filter(id => members.has(id));
		if (!members.has(userId) || !accepted.includes(userId)) return res.status(403).json({ error: 'Forbidden' });
		if (dm.maximum_protection_enabled === true || !realtime?.getSessionKeys || !realtime?.sendToUserSessions) {
			return res.status(204).end();
		}
		const sessions = new Map();
		for (const recipient of accepted) {
			if (recipient === userId) continue;
			const keys = realtime.getSessionKeys(recipient).filter(key => typeof key === 'string' && /^[A-Za-z0-9_-]{43}$/i.test(key));
			if (keys.length) sessions.set(recipient, keys);
		}
		const recipients = [...sessions.keys()];
		if (!recipients.length) return res.status(204).end();
		const [blocked, muted, muters] = await Promise.all([
			getBlockedDmMemberIds(db, userId, recipients),
			findMutedTargetIds(db, userId, recipients),
			findMuterIds(db, userId, recipients),
		]);
		const event = {
			type: 'dm_typing', dm_id: String(dm.id ?? req.params.dmId), user_id: userId,
			active, stream_id: streamId, seq, expires_at: Date.now() + 4000,
		};
		if (active && mode === 'content') {
			if (config.dm.e2eEnabled && req.body?.e2e != null) {
				try {
					const sealed = validatedDmE2eEnvelope(req.body.e2e);
					if (sealed.data.length <= 1536) {
						const state = await db.getDmConversationKeyCurrent(req.params.dmId);
						const keyed = new Set((state?.member_ids || []).map(Number));
						if (sealed.kv === state?.current_version && keyed.size === members.size
							&& [...members].every(id => keyed.has(id))) event.e2e = sealed;
					}
				} catch (_) { /* Only send the typing status when the encrypted preview cannot be accepted. */ }
			} else if (!config.dm.e2eEnabled && typeof req.body?.preview === 'string' && req.body.preview.length <= 480) {
				event.preview = req.body.preview;
			}
		}
		const send = createDmSessionEventSender(realtime, event);
		await Promise.all(recipients.filter(id => !blocked.has(id) && !muted.has(id) && !muters.has(id)).map(async (id) => {
			const eligible = await Promise.all(sessions.get(id).map(async (key) =>
				!config.dm.e2eEnabled || await isDmKeyProved(db, id, key) ? key : null));
			const allowed = new Set(eligible.filter(Boolean));
			if (allowed.size) send(id, allowed);
		}));
		return res.status(204).end();
	} catch (_) {
		// Never place drafts into error or access logs.
		return res.status(503).json({ error: 'Typing delivery unavailable' });
	}
});

router.get({
	path: '/:dmId',
	summary: 'DMグループの詳細とメッセージ一覧の取得',
	auth: 'required',
}, requireAuth, requireDmKeyProof, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;
	const dmId = req.params.dmId;

	try {
		const messageLimit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
		const messageBefore = req.query.before ?? null;
		if (typeof db.getGroupDmWindowMeta === 'function') {
			let meta = await db.getGroupDmWindowMeta(dmId);
			if (!meta) {
				return res.status(404).json({ error: 'DM not found' });
			}
			if (!meta.member.includes(userId)) {
				return res.status(403).json({ error: 'Forbidden' });
			}
			if (req.query.mark_read === '1' && getAcceptedDmMemberIds(meta).includes(Number(userId))) {
				const unreadBefore = Number(meta.unread?.[userId] || 0);
				// 未読が無い場合は既読化で状態版を進めない（連打による他メンバーの更新妨害を防ぐ）。
				if (unreadBefore > 0) {
					await db.markGroupDmRead(dmId, userId);
					await publishDmUnreadCounts(req, [userId], dmId);
					const otherMembers = (meta.member || []).filter((id) => Number(id) !== Number(userId));
					await publishDmReadEvent(req, otherMembers, dmId, userId);
					meta = await db.getGroupDmWindowMeta(dmId) || meta;
				}
			}
			return res.json(await buildDmWindowPayload(db, meta, userId, { messageLimit, messageBefore }));
		}
		const dm = await db.getGroupDm(dmId);
		if (!dm) {
			return res.status(404).json({ error: 'DM not found' });
		}
		if (!dm.member.includes(userId)) {
			return res.status(403).json({ error: 'Forbidden' });
		}
				if (req.query.mark_read === '1' && getAcceptedDmMemberIds(dm).includes(Number(userId))) {
					const unreadBefore = Number(dm.unread?.[userId] || 0);
					// 未読が無い場合は既読化で状態版を進めない（連打による他メンバーの更新妨害を防ぐ）。
					if (unreadBefore > 0) {
						await db.markGroupDmRead(dmId, userId);
						await publishDmUnreadCounts(req, [userId], dmId);
						const otherMembers = (dm.member || []).filter((id) => Number(id) !== Number(userId));
						await publishDmReadEvent(req, otherMembers, dmId, userId);
					}
					const refreshed = await db.getGroupDm(dmId);
				return res.json(await buildDmPayload(db, [refreshed || dm], userId, { messageLimit, messageBefore }));
				}
		res.json(await buildDmPayload(db, [dm], userId, { messageLimit, messageBefore }));
	} catch (err) {
		console.error('[dm] get error:', err);
		res.status(500).json({ error: 'DM 取得に失敗しました' });
	}
});

router.put({
	path: '/:dmId',
	summary: 'DMグループの設定・メンバー更新',
	auth: 'required',
}, requireAuth, requireDmKeyProof, dmSendLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;
	const dmId = req.params.dmId;
	const body = req.body || {};

	try {
		const dm = body.post !== undefined
			? structuredClone(await db.getGroupDm(dmId))
			: await getDmMeta(db, dmId);
		if (!dm) {
			return res.status(404).json({ error: 'DM not found' });
		}
		if (!dm.member.includes(userId)) {
			return res.status(403).json({ error: 'Forbidden' });
		}

		const updates = {};
		const expectedState = dmState(dm);
		const historyWithoutVersion = body.post !== undefined && body.state_version === undefined;
		if (body.state_version !== undefined) {
			if (typeof body.state_version !== 'string' || !/^(0|[1-9]\d{0,14})$/.test(body.state_version)) {
				return res.status(400).json({ error: 'Invalid state_version' });
			}
			if (dm.state_version == null) return res.status(503).json({ error: 'DM version checking is unavailable' });
			if (body.state_version !== expectedState.state_version) return res.status(409).json({ error: 'DM changed; reload and retry' });
		}
		const expectedPost = body.post !== undefined ? structuredClone(dm.post || []) : undefined;
		const previousMemberIds = [...dm.member];
		const previousHostId = dm.host_id;
		const previousTitle = dm.title || '';
		const previousIconData = dm.icon_data || null;
		const isHost = dm.host_id === userId;

			if (body.post !== undefined) {
			if (!getAcceptedDmMemberIds(dm).includes(Number(userId))) return res.status(403).json({ error: 'DM invitation must be accepted' });
			// 検証関数は受信配列をその場で正規化するため、破壊を局所化する。
			const requestedPost = structuredClone(body.post);
			const blocked = await getBlockedDmMemberIds(db, userId, expectedPost.map((message) => Number(message?.userid)).filter(Number.isInteger));
			try {
				const visiblePost = expectedPost.filter((message) => !blocked.has(Number(message?.userid)));
				const readCountById = new Map(expectedPost.map((message, index) => [message.id, computeSerializedReadCount(dm, message, index, expectedPost.length)]));
				const removedIds = await validateMessageHistoryUpdate(visiblePost, requestedPost, userId, readCountById, req.app.locals.storageAdapter, await resolveAttachmentOwnerIds(db, userId));
				if (historyWithoutVersion) {
					const visibleById = new Map(visiblePost.map((message) => [message.id, message]));
					const edited = requestedPost.some((message) => {
						const original = visibleById.get(message.id);
						return original && Number(original.userid) === Number(userId) && original.type === 'user' && hasHistoryEditBeyondDeletion(message, original, removedIds, readCountById.get(original.id));
					});
					if (edited) return res.status(400).json({ error: 'state_version is required for message edits' });
				}
				// 見えない行はクライアントから受け取らず、保存済みの値と順序を保つ。
				const requestedById = new Map(requestedPost.map((message) => [message.id, message]));
				const expectedVisibleOrder = visiblePost.filter((message) => requestedById.has(message.id)).map((message) => message.id);
				if (expectedVisibleOrder.some((id, index) => requestedPost[index]?.id !== id)) throw new Error('Message order cannot be changed');
				if (historyWithoutVersion) {
					// 世代なし経路では送信オブジェクトを保存せず、サーバー側の最新行から削除分だけを除く。
					updates.post = expectedPost.flatMap((message) => {
						if (blocked.has(Number(message?.userid))) return [message];
						if (!requestedById.has(message.id)) return [];
						if (Number(message.userid) === Number(userId) && removedIds.has(message.reply_to)) {
							const { reply_to: _replyTo, ...rest } = message;
							return [rest];
						}
						return [message];
					});
				} else {
					updates.post = expectedPost.flatMap((message) => blocked.has(Number(message?.userid)) ? [message] : (requestedById.has(message.id) ? [requestedById.get(message.id)] : []));
				}
			} catch (error) {
				const status = error.message && error.message.startsWith('You can only') ? 403 : 400;
				return res.status(status).json({ error: error.message || 'Invalid message update' });
			}
		}

		if (body.title !== undefined || body.member !== undefined || body.host_id !== undefined || body.icon_data !== undefined) {
			if (!isHost) {
				return res.status(403).json({ error: 'Host only' });
			}
			if (body.title !== undefined) {
				updates.title =
					typeof body.title === 'string' ? body.title.trim() : '';
				if (updates.title.length > config.limits.dmTitleLength && updates.title !== previousTitle) {
					return res.status(400).json({ error: `DMの名前は${config.limits.dmTitleLength}文字までです` });
				}
			}
			if (body.icon_data !== undefined) {
				if (body.icon_data !== null && typeof body.icon_data !== 'string') {
					return res.status(400).json({ error: 'Invalid icon' });
				}
				const iconData = typeof body.icon_data === 'string' ? body.icon_data.trim() : '';
				const nextIconData = iconData === '' ? null : iconData;
				// アイコンの差し替え時だけ検証する。保存済みの値はそのまま引き継げる。
				if (nextIconData !== previousIconData && !isAcceptableDesignatedImageValue(nextIconData, userId)) {
					return res.status(400).json({ error: 'Invalid icon' });
				}
				updates.icon_data = nextIconData;
			}
			if (body.member !== undefined) {
				if (!Array.isArray(body.member) || body.member.length > MAX_SCAN) {
					return res.status(400).json({ error: 'Invalid member ids' });
				}
				if (body.member.some((value) => !((typeof value === 'number' && Number.isInteger(value))
					|| (typeof value === 'string' && /^\d+$/.test(value.trim()))))) {
					return res.status(400).json({ error: 'Invalid member ids' });
				}
				const memberIds = Array.from(new Set(body.member.map(Number)));
				if (memberIds.some((id) => id < 0)) {
					return res.status(400).json({ error: 'Invalid member ids' });
				}
				if (memberIds.length > config.limits.dmMaxMembers && memberIds.length > previousMemberIds.length) {
					return res.status(400).json({ error: `DMのメンバーは${config.limits.dmMaxMembers}人までです` });
				}
				if (!memberIds.includes(userId)) {
					return res.status(400).json({ error: 'Host must stay a member' });
				}
				if (await hasBlockedDmMemberPair(db, memberIds)) {
					return res.status(403).json({
						error: 'ブロック関係のユーザーをDMに招待できません',
					});
				}

				const currentAccepted = (Array.isArray(dm.accepted)
					? dm.accepted.slice()
					: (Array.isArray(dm.unread?._accepted) ? dm.unread._accepted.slice() : (dm.member || []).slice()))
					.filter((id) => dm.member.includes(Number(id)) && memberIds.includes(Number(id)));
				const newlyAddedMemberIds = memberIds.filter((id) => !dm.member.includes(id));
				const fetchedNewMembers = db.getUsersByIds
					? await db.getUsersByIds(newlyAddedMemberIds)
					: await Promise.all(newlyAddedMemberIds.map((id) => db.getUserById(id)));
				const newMembersById = new Map((fetchedNewMembers || []).filter(Boolean).map((user) => [Number(user.id), user]));
				const newMemberFollowResults = new Map();
				for (const newMemberId of newlyAddedMemberIds) {
					const user = newMembersById.get(Number(newMemberId));
					if (!user) {
						return res.status(404).json({ error: `User ${newMemberId} not found` });
					}
					const invitationPolicy = user.settings?.dm_invitation || user.settings?.dm_permission || 'require_approval';
					if (invitationPolicy === 'deny' || invitationPolicy === 'reject') {
						return res.status(403).json({
							error: `${user.name || 'ユーザー'}はDMの招待を受け付けていません`,
						});
					}
				}
				await Promise.all(newlyAddedMemberIds.map(async (newMemberId) => {
					const user = newMembersById.get(Number(newMemberId));
					const invitationPolicy = user.settings?.dm_invitation || user.settings?.dm_permission || 'require_approval';
					if (invitationPolicy === 'always' || invitationPolicy === 'allow') {
						newMemberFollowResults.set(newMemberId, true);
					} else {
						newMemberFollowResults.set(newMemberId, typeof db.isFollowing === 'function'
							? Boolean(await db.isFollowing(newMemberId, userId))
							: false);
					}
				}));
				for (const newMemberId of newlyAddedMemberIds) {
					if (newMemberFollowResults.get(newMemberId) && !currentAccepted.includes(newMemberId)) {
						currentAccepted.push(newMemberId);
					}
				}

				updates.member = memberIds;
				updates.accepted = currentAccepted;
			}
			// ホストの委譲は所有権の移転なので、対話セッション以外では書き換えない。
			if (body.host_id !== undefined && req.user?.tokenType === 'session') {
				const newHostId = Number(body.host_id);
				const finalMemberIds = updates.member || dm.member.map(Number);
				const finalAcceptedIds = updates.accepted || getAcceptedDmMemberIds(dm);
				if (!finalMemberIds.includes(newHostId) || !finalAcceptedIds.includes(newHostId)) {
					return res.status(400).json({ error: 'New host must be an accepted member' });
				}
				updates.host_id = newHostId;
			}
		}

		if (Object.keys(updates).length === 0) {
			const full = body.post !== undefined ? dm : (await db.getGroupDm(dmId)) || dm;
			return res.json({
				dm: await serializeGroupDm(db, full, userId),
			});
		}

			let updated = await db.updateGroupDm(dmId, updates, expectedPost, expectedState, body.post !== undefined);
			if (!updated) return res.status(409).json({ error: 'DM changed; reload and retry' });
            await req.app.locals.calls?.refreshDm(dmId);
			const newlyInvited = (updates.member || []).filter(id => !previousMemberIds.includes(id));
			// システムイベントの追記ごとに全履歴は読まず、応答用に最後に1回だけ読み直す。
			let appendedEvent = false;
			const appendEvent = async (actorId, content) => {
				updated = await appendSystemEvent(req, dmId, actorId, content, { full: false });
				appendedEvent = true;
			};
			if (newlyInvited.length) await appendEvent(userId, invitationEvent(userId, newlyInvited));
			for (const id of newlyInvited.filter(id => getAcceptedDmMemberIds(updated).includes(id))) {
				await appendEvent(id, `@${id}が参加しました`);
			}
			if (updates.host_id !== undefined && Number(updates.host_id) !== Number(previousHostId)) {
				await appendEvent(userId, `@${userId}がホスト権限を@${updates.host_id}に委譲しました`);
			}
			if (updates.title !== undefined && updates.title !== previousTitle) {
				await appendEvent(userId, `@${userId}がグループ名を「${updates.title}」に変更しました`);
			}
			if (updates.icon_data !== undefined && updates.icon_data !== previousIconData) {
				await appendEvent(userId, `@${userId}がアイコンを${updates.icon_data ? '変更' : '削除'}しました`);
			}
			if (updates.member) {
				const removedMemberIds = previousMemberIds.filter((id) => !updates.member.map(Number).includes(Number(id)));
				for (const removedId of removedMemberIds) {
					await appendEvent(userId, `@${userId}が@${removedId}を退出させました`);
				}
			}
			if (appendedEvent) {
				const full = await db.getGroupDm(dmId).catch(() => null);
				if (full) updated = full;
			}
			if (updates.member) {
				await publishDmUnreadCounts(req, [...previousMemberIds, ...updated.member], dmId);
			}
			res.json({
			dm: await serializeGroupDm(db, updated, userId),
		});
	} catch (err) {
		console.error('[dm] update error:', err);
		if (err.code === 'DM_GUARDED_UPDATE_UNAVAILABLE') return res.status(503).json({ error: 'DM version checking is unavailable' });
		res.status(500).json({ error: 'DM 更新に失敗しました' });
	}
});

router.delete({
	path: '/:dmId',
	summary: 'DMグループの削除',
	auth: 'required',
}, requireAuth, requireInteractiveSession, requireDmKeyProof, dmSendLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;
	const dmId = req.params.dmId;

	try {
		const dm = await getDmMeta(db, dmId);
		if (!dm) {
			return res.status(404).json({ error: 'DM not found' });
		}
		if (dm.host_id !== userId || !(dm.member || []).map(Number).includes(Number(userId))) {
			// メンバーである非ホストには従来どおりホスト権限エラーを返し、
			// 非メンバーには対象が無い場合と同じ応答で存在を推測させない。
			// 退出したホストはメンバーでないため、ここで解散できない。
			if ((dm.member || []).map(Number).includes(Number(userId))) {
				return res.status(403).json({ error: 'Host only' });
			}
			return res.status(404).json({ error: 'DM not found' });
		}

			if (!await db.deleteGroupDm(dmId, dmState(dm))) return res.status(409).json({ error: 'DM changed; reload and retry' });
            await req.app.locals.calls?.refreshDm(dmId);
			await publishDmUnreadCounts(req, dm.member, dmId);
			res.json({ success: true });
	} catch (err) {
		console.error('[dm] delete error:', err);
		res.status(500).json({ error: 'DM の解散に失敗しました' });
	}
});

router.delete({
	path: '/:dmId/messages/:messageId',
	summary: 'DMメッセージの削除',
	auth: 'required',
}, requireAuth, requireDmKeyProof, dmSendLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const { dmId, messageId } = req.params;
	const userId = Number(req.user.id);
	try {
		const publishDeletion = async (audience) => {
			try {
				await publishDmMessageMutation(req, dmId, userId, audience, { type: 'dm_message_deleted', message_id: String(messageId) });
			} catch (error) {
				console.warn('[dm] delete realtime delivery failed:', error.message);
			}
		};
		// 対象メッセージが無い場合は全履歴を読まずに返す。
		const meta = await getDmMeta(db, dmId);
		if (!meta) return res.status(404).json({ error: 'Message not found' });
		if (!meta.member.map(Number).includes(userId) || !getAcceptedDmMemberIds(meta).includes(userId)) return res.status(404).json({ error: 'Message not found' });
		if (meta.state_version == null) return res.status(503).json({ error: 'DM version checking is unavailable' });
		if (typeof db.getGroupDmMessageIndex === 'function'
			&& await db.getGroupDmMessageIndex(dmId, messageId) < 0) {
			return res.status(404).json({ error: 'Message not found' });
		}
		// 行単位の削除に対応するアダプタでは、全履歴の読み戻しと全置換を避ける。
		if (typeof db.deleteGroupDmMessage === 'function') {
			const result = await db.deleteGroupDmMessage(dmId, messageId, userId, dmState(meta));
			if (!result || result.error) {
				if (result?.error === 'conflict') return res.status(409).json({ error: 'DM changed; reload and retry' });
				return res.status(404).json({ error: 'Message not found' });
			}
			await publishDeletion(result.audience ?? getAcceptedDmMemberIds(meta).filter(id => meta.member.map(Number).includes(id)));
			return res.json({ success: true });
		}
		const dm = structuredClone(await db.getGroupDm(dmId));
		// 存在と所有の区別が付かないよう、この経路の失敗はすべて同じ応答にする。
		if (!dm) return res.status(404).json({ error: 'Message not found' });
		if (!dm.member.map(Number).includes(userId) || !getAcceptedDmMemberIds(dm).includes(userId)) return res.status(404).json({ error: 'Message not found' });
		if (dm.state_version == null) return res.status(503).json({ error: 'DM version checking is unavailable' });
		const original = dm.post || [];
		const matches = original.filter((message) => message.id === messageId);
		if (!matches.length) return res.status(404).json({ error: 'Message not found' });
		if (matches.length !== 1 || matches[0].type !== 'user' || Number(matches[0].userid) !== userId) return res.status(404).json({ error: 'Message not found' });
		const post = original.filter((message) => message.id !== messageId).map((message) => {
			if (message.type !== 'user' || Number(message.userid) !== userId || message.reply_to !== messageId) return message;
			const { reply_to: _replyTo, ...rest } = message;
			return rest;
		});
		const updated = await db.updateGroupDm(dmId, { post }, original, dmState(dm), true);
		if (!updated) return res.status(409).json({ error: 'DM changed; reload and retry' });
		await publishDeletion(getAcceptedDmMemberIds(updated).filter(id => updated.member.map(Number).includes(id)));
		return res.json({ success: true });
	} catch (error) {
		console.error('[dm] message delete error:', error);
		if (error.code === 'DM_GUARDED_UPDATE_UNAVAILABLE') return res.status(503).json({ error: 'DM version checking is unavailable' });
		return res.status(500).json({ error: 'メッセージ削除に失敗しました' });
	}
});

router.patch({
	path: '/:dmId/messages/:messageId',
	summary: 'DMメッセージの編集',
	auth: 'required',
}, requireAuth, requireDmKeyProof, dmSendLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const { dmId, messageId } = req.params;
	const userId = Number(req.user.id);
	const content = req.body?.content;
	// 暗号化メッセージの編集は新しい封筒で受け付ける。平文への格下げはしない。
	let e2e = null;
	if (req.body?.e2e !== undefined) {
		if (content !== undefined && content !== '') {
			return res.status(400).json({ error: 'E2E messages must not contain plaintext content' });
		}
		try {
			e2e = validatedDmE2eEnvelope(req.body.e2e);
		} catch (error) {
			return res.status(400).json({ error: error.message || 'Invalid E2E message' });
		}
	} else if (typeof content !== 'string' || !content.trim() || exceedsUnclosedAnimateLowerBound(content, config.limits.dmContentLength) || !isWithinRange(countEffectiveCharacters(content), config.limits.dmContentLength)) {
		return res.status(400).json({ error: lengthError('DM content', config.limits.dmContentLength) });
	}
	try {
		let dmForCheck = null;
		// 世代が渡された場合は履歴PUTと同様に照合する（アダプタ側の行ロック/CASと併せて競合を防ぐ）。
		if (req.body?.state_version !== undefined) {
			if (typeof req.body.state_version !== 'string' || !/^(0|[1-9]\d{0,14})$/.test(req.body.state_version)) {
				return res.status(400).json({ error: 'Invalid state_version' });
			}
			dmForCheck = await getDmMeta(db, dmId);
			if (!dmForCheck) return res.status(404).json({ error: 'Message or DM not found' });
			if (dmForCheck.state_version == null) return res.status(503).json({ error: 'DM version checking is unavailable' });
			if (String(dmForCheck.state_version) !== req.body.state_version) {
				return res.status(409).json({ error: 'DM changed; reload and retry' });
			}
		}
		if (e2e) {
			// 送信と同じく、現在の会話鍵で全メンバー宛てに暗号化されたものだけ受け付ける。
			dmForCheck = dmForCheck || await getDmMeta(db, dmId);
			if (!dmForCheck) return res.status(404).json({ error: 'Message or DM not found' });
			const keyState = await db.getDmConversationKeyCurrent(dmId);
			const keyMemberIds = new Set((keyState.member_ids || []).map(Number));
			if (e2e.kv !== keyState.current_version
				|| (dmForCheck.member || []).some((memberId) => !keyMemberIds.has(Number(memberId)))) {
				return res.status(400).json({ error: 'E2E message must use the current conversation key' });
			}
		}
		const result = await db.editGroupDmMessage(dmId, messageId, userId, e2e ? '' : content.trim(), e2e);
		if (!result || result.error) {
			if (result?.error === 'not_found') return res.status(404).json({ error: 'Message or DM not found' });
			if (result?.error === 'forbidden') return res.status(403).json({ error: 'Forbidden' });
			return res.status(500).json({ error: 'メッセージ編集に失敗しました' });
		}
		if (!result.message || !Array.isArray(result.member)) {
			return res.status(500).json({ error: 'メッセージ編集に失敗しました' });
		}
		try {
			await publishDmMessageMutation(req, dmId, userId, result.member.map(Number), { type: 'dm_message_edited' }, result.message);
		} catch (error) {
			console.warn('[dm] edit realtime delivery failed:', error.message);
		}
		const hidden = await hiddenDmReactionUsers(db, userId, [result.message], result.member);
		const edited = result.message.reactions ? { ...result.message, reactions: visibleDmReactions(result.message, hidden) } : result.message;
		return res.json({ success: true, message: edited });
	} catch (error) {
		console.error('[dm] edit error:', error);
		return res.status(500).json({ error: 'メッセージ編集に失敗しました' });
	}
});

router.post({
	path: '/:dmId/messages/:messageId/reactions',
	summary: 'DMメッセージのリアクション追加',
	auth: 'required',
}, requireAuth, requireDmKeyProof, dmReactionLimiter, async (req, res) => {
	return handleDmReaction(true)(req, res);
});

router.delete({
	path: '/:dmId/messages/:messageId/reactions',
	summary: 'DMメッセージのリアクション解除',
	auth: 'required',
}, requireAuth, requireDmKeyProof, dmReactionLimiter, async (req, res) => {
	return handleDmReaction(false)(req, res);
});

router.post({
	path: '/:dmId/messages',
	summary: 'DMメッセージの送信',
	auth: 'required',
}, requireAuth, requireDmKeyProof, dmSendLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;
	const dmId = req.params.dmId;
	const { message, request_id: requestId } = req.body || {};

	try {
		if (!message || typeof message !== 'object') {
			return res.status(400).json({ error: 'message is required' });
		}
		if (requestId !== undefined && (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId))) {
			return res.status(400).json({ error: 'request_id must be a UUID' });
		}
		if (requestId !== undefined && !db.supportsGroupDmSendIdempotency) {
			return res.status(503).json({ error: 'DM send idempotency is unavailable' });
		}

		// 送信の可否判定に全履歴は要らない。窓メタが使えるアダプタでは
		// メタと著者 ID だけで判定し、全履歴の取得と複製を避ける。
		const useWindowMeta = typeof db.getGroupDmWindowMeta === 'function'
			&& typeof db.getGroupDmAuthorIds === 'function'
			&& typeof db.getGroupDmMessageIndex === 'function'
			&& typeof db.getGroupDmMessageSlice === 'function';
		const dm = useWindowMeta
			? await db.getGroupDmWindowMeta(dmId)
			: structuredClone(await db.getGroupDm(dmId));
		if (!dm) {
			return res.status(404).json({ error: 'DM not found' });
		}
		if (!dm.member.includes(userId)) {
			return res.status(403).json({ error: 'Forbidden' });
		}
		if (!getAcceptedDmMemberIds(dm).includes(Number(userId))) {
			return res.status(403).json({ error: 'DM invitation must be accepted' });
		}
		if ((await getBlockedDmMemberIds(db, userId, dm.member || [])).size > 0) {
			return res.status(403).json({ error: 'ブロック関係のあるメンバーがいます' });
		}

		let msg;
		try {
			msg = await normalizeClientMessage(message, userId, req.app.locals.storageAdapter, await resolveAttachmentOwnerIds(db, userId));
		} catch (error) {
			return res.status(400).json({ error: error.message || 'Invalid message' });
		}

		if (!msg.e2e && config.dm.e2eEnabled) {
			// 全メンバーが公開鍵を持つ会話では平文を受け付けない
			const memberIds = [...new Set((dm.member || []).map(Number))];
			const keyRows = await db.getDmPublicKeys(memberIds);
			const keyedIds = new Set((keyRows || [])
				.filter((row) => row.public_key)
				.map((row) => Number(row.user_id)));
			if (memberIds.length > 0 && memberIds.every((memberId) => keyedIds.has(memberId))) {
				return res
					.status(400)
					.json({ error: 'dm-e2e-required' });
			}
		}

		if (msg.e2e) {
			const keyState = await db.getDmConversationKeyCurrent(dmId);
			const keyMemberIds = new Set((keyState.member_ids || []).map(Number));
			if (msg.e2e.kv !== keyState.current_version
				|| dm.member.some((memberId) => !keyMemberIds.has(Number(memberId)))) {
				return res
					.status(400)
					.json({ error: 'E2E message must use the current conversation key' });
			}
		}

		const sender = await db.getUserById(userId);
		await attachGroupBadgesToUsers(db, [sender]);
		// 返信先の判定に要るのはメンバーと返信先の著者だけ。全履歴の著者ID列は読まない。
		let replyTarget;
		if (msg.reply_to !== undefined) {
			if (useWindowMeta) {
				const targetIndex = await db.getGroupDmMessageIndex(dmId, msg.reply_to);
				replyTarget = targetIndex >= 0 ? (await db.getGroupDmMessageSlice(dmId, targetIndex, targetIndex))[0] : undefined;
			} else {
				replyTarget = (dm.post || []).find((item) => item.id === msg.reply_to);
			}
		}
		const blockedMemberIds = useWindowMeta
			? await getBlockedDmMemberIds(db, userId, [
				...(dm.member || []),
				...(replyTarget ? [Number(replyTarget.userid)] : []),
			])
			: await getBlockedDmMemberIds(db, userId, [
				...(dm.member || []),
				...(dm.post || []).map((item) => Number(item?.userid)).filter(Number.isInteger),
			]);
		if (msg.reply_to !== undefined) {
			const target = replyTarget;
			if (!target || target.type !== 'user' || target.deleted || target.deleted_at || blockedMemberIds.has(Number(target.userid))) {
				return res.status(400).json({ error: 'Reply target is unavailable' });
			}
		}
		const requestPayload = { content: msg.content, ...(msg.e2e ? { e2e: msg.e2e } : {}), ...(msg.attachments ? { attachments: msg.attachments } : {}), ...(msg.reply_to !== undefined ? { reply_to: msg.reply_to } : {}) };
		const requestHash = requestId === undefined ? undefined : crypto.createHash('sha256').update(JSON.stringify(canonicalDmValue(requestPayload))).digest('hex');
		const updated = await db.appendToGroupDm(dmId, msg, userId, { expectedState: dmState(dm), ...(requestId === undefined ? {} : { requestId: requestId.toLowerCase(), requestHash }) });
		if (!updated) return res.status(409).json({ error: 'DM changed; reload and retry' });
		if (updated.idempotencyConflict) return res.status(409).json({ error: 'request_id was already used for a different message' });
		// 送信応答の会話部分は、取得経路と同じ窓形（直近分＋has_more_messages）で返す。
		// 公式クライアントは送信応答の dm.post を読まず message だけを使うことを確認済み。
		const serializeSentDm = async () => {
			if (useWindowMeta) {
				const meta = await db.getGroupDmWindowMeta(dmId);
				if (meta) return serializeGroupDmWindow(db, meta, userId, { messageLimit: 30 });
			}
			// 窓メタが取れない場合だけ全履歴から判定し直す。絞った集合を渡すと隠し漏れる。
			return serializeGroupDm(db, updated, userId, useWindowMeta ? {} : { blockedMemberIds });
		};
		const senderMessage = (message) => requestId === undefined ? message : { ...message, request_id: requestId.toLowerCase() };
		if (updated.idempotencyReplay) return res.status(201).json({ dm: await serializeSentDm(), message: senderMessage(updated.idempotencyReplay) });
		try {
			await publishDmMessage(req, updated.member || dm.member || [], dmId, msg, sender ? serializeDmMember(sender) : null, getAcceptedDmMemberIds(updated), requestId?.toLowerCase());
			await publishDmUnreadCounts(
				req,
				(updated.member || []).filter((memberId) => Number(memberId) !== Number(userId)),
				dmId,
			);
		} catch (error) {
			console.warn('[dm] send realtime delivery failed:', error.message);
		}

		res.status(201).json({
			dm: await serializeSentDm(),
			message: senderMessage(msg),
		});
	} catch (err) {
		console.error('[dm] send error:', err);
		res.status(500).json({ error: 'メッセージ送信に失敗しました' });
	}
});

router.post({
	path: '/:dmId/accept',
	summary: 'DMグループ招待の受諾',
	auth: 'required',
}, requireAuth, requireDmKeyProof, dmAcceptLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const { dmId } = req.params;
	const userId = req.user.id;

	try {
		const dm = await getDmMeta(db, dmId);
		if (!dm) return res.status(404).json({ error: 'DM が見つかりません' });

		const accepted = getAcceptedDmMemberIds(dm);
		if (!dm.member.includes(Number(userId))) return res.status(403).json({ error: 'Forbidden' });
		const newlyJoined = !accepted.includes(Number(userId));
		if (newlyJoined && (await getBlockedDmMemberIds(db, userId, dm.member || [])).size > 0) {
			return res.status(403).json({ error: 'ブロック関係のあるメンバーがいます' });
		}
		if (newlyJoined) accepted.push(Number(userId));
		let updated = dm;
		if (newlyJoined) {
			updated = await db.updateGroupDm(dmId, { accepted }, undefined, dmState(dm));
			if (!updated) return res.status(409).json({ error: 'DM changed; reload and retry' });
			updated = await appendSystemEvent(req, dmId, userId, `@${userId}が参加しました`);
			await publishDmUnreadCounts(req, [userId], dmId);
		}
		res.json({ success: true, dm: await serializeGroupDm(db, updated || dm, userId) });
	} catch (err) {
		console.error('[dm] accept error:', err);
		res.status(500).json({ error: '招待の受諾に失敗しました' });
	}
});

router.post({
	path: '/:dmId/decline',
	summary: 'DMグループ招待の拒否',
	auth: 'required',
}, requireAuth, requireDmKeyProof, dmDeclineLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const { dmId } = req.params;
	const userId = req.user.id;

	try {
		const dm = await getDmMeta(db, dmId);
		if (!dm) return res.status(404).json({ error: 'DM が見つかりません' });

		if (!dm.member.includes(Number(userId))) return res.status(403).json({ error: 'Forbidden' });
		if (getAcceptedDmMemberIds(dm).includes(Number(userId))) {
			return res.status(400).json({ error: '招待待ちではありません' });
		}
		if (!await db.leaveGroupDm(dmId, userId, dmState(dm))) return res.status(409).json({ error: 'DM changed; reload and retry' });
		await req.app.locals.calls?.refreshDm(dmId);
		await publishDmUnreadCounts(req, [userId], dmId);
		res.json({ success: true });
	} catch (err) {
		console.error('[dm] decline error:', err);
		res.status(500).json({ error: '招待の拒否に失敗しました' });
	}
});

router.post({
	path: '/:dmId/read',
	summary: 'DMメッセージの既読マーク',
	auth: 'required',
}, requireAuth, requireDmKeyProof, async (req, res) => {
	const db = getDbAdapter(req);
	const { dmId } = req.params;
	const userId = req.user.id;

	try {
		const messageId = req.body?.message_id;
		if (messageId !== undefined) {
			if (typeof messageId !== 'string' || !messageId.trim() || messageId.length > config.limits.dmReplyToLength) {
				return res.status(400).json({ error: 'Invalid message_id' });
			}
			const target = await db.getGroupDmReadTarget(dmId, messageId, userId);
			const senderId = Number(target?.message.userid);
			if (!target || (target.message.type !== 'system' && (await hiddenDmUsers(db, userId, [senderId])).has(senderId))) return res.status(404).json({ error: 'Message not found' });
			const result = await db.markGroupDmRead(dmId, userId, { messageId, senderId });
			if (!result || result.error === 'not_found') return res.status(404).json({ error: 'Message not found' });
			if (result.error === 'conflict') return res.status(409).json({ error: 'DM changed; reload and retry' });
			if (result.changed) {
				try {
					await publishDmMessageMutation(req, dmId, Number(userId), target.audience.filter(id => id !== Number(userId)), {
						type: 'dm_read', reader_id: Number(userId), message_id: messageId,
					}, { userid: senderId });
				} catch (error) {
					console.warn('[dm] cursor realtime delivery failed:', error.message);
				}
				await publishDmUnreadCounts(req, [userId], dmId);
			}
			return res.json({ success: true, unread_count: result.unread_count });
		}
		const dm = await getDmMeta(db, dmId);
		if (!dm) return res.status(404).json({ error: 'DM が見つかりません' });
		if (!dm.member.includes(userId)) {
			return res.status(403).json({ error: 'Forbidden' });
		}
		if (!getAcceptedDmMemberIds(dm).includes(Number(userId))) {
			return res.status(403).json({ error: 'DM招待を承認してください' });
		}

		// 未読が無い場合は既読化で状態版を進めない（連打による他メンバーの更新妨害を防ぐ）。
		const unreadBefore = Number(dm.unread?.[userId] ?? dm.unread?.[String(userId)] ?? dm.unread_count ?? 0);
		if (unreadBefore <= 0) {
			return res.json({ success: true });
		}

		await db.markGroupDmRead(dmId, userId);
		const otherMembers = (dm.member || []).filter((id) => Number(id) !== Number(userId));
		await publishDmReadEvent(req, otherMembers, dmId, userId);
		await publishDmUnreadCounts(req, [userId], dmId);

		res.json({ success: true });
	} catch (err) {
		console.error('[dm] mark read error:', err);
		res.status(500).json({ error: '既読処理に失敗しました' });
	}
});

router.post({
	path: '/:dmId/leave',
	summary: 'DMグループからの脱退',
	auth: 'required',
}, requireAuth, requireDmKeyProof, dmLeaveLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;
	const dmId = req.params.dmId;

	try {
		const dm = await getDmMeta(db, dmId);
		if (!dm) {
			return res.status(404).json({ error: 'DM not found' });
		}
		if (!dm.member.includes(userId)) {
			return res.status(403).json({ error: 'Forbidden' });
		}

		if (!await db.leaveGroupDm(dmId, userId, dmState(dm))) return res.status(409).json({ error: 'DM changed; reload and retry' });
        await req.app.locals.calls?.refreshDm(dmId);
		// 最後の参加者の退出ではルーム自体が消えるため、退出イベントは残りにいる場合だけ追記する。
		// ホストの退出で承認済みメンバーが誰も残らず会話が消えた場合も同じく追記しない。
		if (dm.member.length > 1 && getAcceptedDmMemberIds(dm).some((id) => Number(id) !== Number(userId))) {
			await appendSystemEvent(req, dmId, userId, `@${userId}が退出しました`, { full: false });
		}
		await publishDmUnreadCounts(req, [userId], dmId);
		res.json({ success: true });
	} catch (err) {
		console.error('[dm] leave error:', err);
		res.status(500).json({ error: 'DM から退出できませんでした' });
	}
});

module.exports = router;
