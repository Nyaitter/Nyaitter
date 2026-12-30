const { isUserId, parseUserId } = require('../utils/userIds');
const express = require('express');
const { optionalAuth, requireAuth, requireAuthAllowFrozen } = require('../middleware/auth');
const { requireSignedInForBrowsing } = require('../middleware/guestBrowsing');
const crypto = require('crypto');
const config = require('../config');
const {
	serializeUser,
	serializeUserBrief,
	attachGroupBadgesToUsers,
	invalidateUserBriefCache,
	serializePublicProfile,
	serializePostsByIds,
	serializePostsBatch,
	hydratePostIds,
} = require('../utils/serialize');
const { viewerKeyForRequest } = require('../utils/clientIp');
const timelineCacheManager = require('../utils/TimelineCacheManager');
const { getPublicUrl, getFrontendUrl, getShareUrl, isShareRequest, getUserNyaitterId, normalizeHandleId, validateHandleId, resolveUserIdValue } = require('../utils/nyaitterAddress');
const { isCrawler, generateUserHtml } = require('../services/OgpService');
const {
	createPostVisibilityContext,
	extendPostVisibilityContext,
	canViewPost,
	filterViewablePosts,
	getFollowRelationshipSnapshot,
	MAX_NG_WORDS,
} = require('../utils/postVisibility');
const { hasBlockRelationship } = require('../utils/blockRelationship');
const { normalizeBlockList } = require('../utils/blockList');
const { MAX_SCAN } = require('../utils/boundedUniqueList');
const { listOwnedImposters, listAccessibleImposters, getImposterMetadata, toImposterSettings, isImposterRequest } = require('../services/ImposterService');
const { assertAuthenticatedUserAccess } = require('../services/auth/PostAsUserService');
const SessionManager = require('../services/auth/SessionManager');
const {
	createNotificationIfAllowed,
} = require('../services/NotificationDeliveryService');
const { getRecommendedUsers } = require('../services/UserRecommendationService');
const { getPresenceForUsers, normalizePresenceStatus } = require('../services/PresenceService');
const { resolveAttachmentOwnerIds, isAttachmentKeyOwnedBy } = require('../utils/attachmentOwnership');

const api = require("../utils/ApiRegistry");
const router = api.createRouter({
	tag: "users",
	basePath: "/users",
	description: "ユーザー・プロフィール・フォロー API",
});
const { createRateLimiter } = require('../middleware/rateLimit');
const profileUpdateLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const followLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const blockLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const muteLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const { createKeyedLock } = require('../utils/keyedLock');
const { runUserSettingsSerialized } = require('../utils/userSettingsLock');
const { encodeSignedCursor, decodeSignedCursor } = require('../utils/signedCursor');
const { followSearchTerms, decodeFollowSearchCursor } = require('../adapters/database/followPage');
const { encodePostCursor } = require('../utils/postCursor');
// HandleIDの重複確認から保存までをHandleID単位で直列化し、同時設定で重複しないようにする。
const runHandleIdUpdateSerialized = createKeyedLock();
// ブロック一覧はユーザー行にまとめて保存されるため総量に上限を置き、
// 確認から保存までをユーザー単位で直列化して同時更新で超えないようにする。
const MAX_BLOCKED_USERS = 10000;
const runBlockUpdateSerialized = createKeyedLock();
// ミュート一覧も総量に上限を置き、確認から保存までをユーザー単位で直列化する。
const MAX_MUTED_USERS = 10000;
// 一括取得は他の一括系と同じく1回あたりの件数に上限を持つ。
const MAX_BULK_USER_IDS = 1000;
const runMuteUpdateSerialized = createKeyedLock();
const accountOperationLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const searchLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const adminActionLimiter = createRateLimiter(config.rateLimit.reportAction);
const accountDeletionConfirmations = new Map();
const reputation = require('../services/ReputationService');
const trustFactors = require('../services/TrustFactorService');
const { containsProtectedStatus } = require('../utils/protectedStatus');
const { actualRanks, displayRanks, displayOptions, validateDisplaySettings, ownDisplaySettings } = require('../utils/rankDisplay');
const { validateDisplayGroupBadges } = require('../utils/groupBadgeDisplay');
const { isBadgeGroup, validateBadgeSelection, mergeBadgeSelection } = require('../utils/accountBadges');
const { attachContributorBadges, BADGE_ID: CONTRIBUTOR_ID } = require('../services/ContributorBadgeService');
const { normalizeGroupId } = require('../services/GroupService');
const { hasAppScope } = require('../utils/appScope');
const { searchProfileReactionPosts } = require('../services/OrderedPostSearch');

router.get({path:'/me/status',summary:'自分の利用状態',auth:'required'},requireAuthAllowFrozen,async(req,res)=>{
	try {
		const db = getDbAdapter(req);
		const knownUser = req.user?.visibilityUser;
		const [status, user, reputationBlock] = await Promise.all([
			reputation.getStatus(db, req.user.id),
			knownUser && Number(knownUser.id) === Number(req.user.id) ? knownUser : db.getUserById(req.user.id),
			trustFactors.getStatusReputation(db, req.user.id).catch(() => null),
		]);
		const actual = { trust: status.trust.rank };
		const payload = { ...status, estimated_age: user?.age_estimate ?? null, display_ranks: displayRanks(actual, user?.settings?.display_ranks), display_rank_options: displayOptions(actual), display_settings: ownDisplaySettings(user?.settings, actual) };
		if (reputationBlock) payload.reputation = reputationBlock;
		res.set('Cache-Control','no-store');
		return res.json(payload);
	}
	catch(error) { console.error('[users] status:',error.message); return res.status(503).json({error:'利用状態を取得できませんでした'}); }
});

router.get({path:'/me/reputation/summary',summary:'信頼とリスクの内訳',auth:'required'},requireAuthAllowFrozen,async(req,res)=>{
	try {
		const db = getDbAdapter(req);
		const summary = await trustFactors.getSummary(db, req.user.id);
		const etag = `W/"v2-${summary.version}"`;
		res.set('Cache-Control','private, no-store');
		res.set('ETag', etag);
		if (req.headers['if-none-match'] === etag) return res.status(304).end();
		return res.json(summary);
	} catch (error) {
		console.error('[users] reputation summary:', error.message);
		return res.status(500).json({ error: '内訳を取得できませんでした' });
	}
});

router.get({path:'/me/reputation/factors',summary:'信頼とリスクに影響している要素',auth:'required'},requireAuthAllowFrozen,async(req,res)=>{
	try {
		const db = getDbAdapter(req);
		const page = await trustFactors.getFactorsPage(db, req.user.id, req.query || {});
		res.set('Cache-Control', 'private, no-store');
		return res.json(page);
	} catch (error) {
		if (error.statusCode === 400) return res.status(400).json({ error: error.message });
		console.error('[users] reputation factors:', error.message);
		return res.status(500).json({ error: '内訳を取得できませんでした' });
	}
});

router.get({
	path: '/me/mutes',
	summary: 'ミュート中ユーザーの一覧取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);
	try {
		const muteIds = await db.getMuteIds(req.user.id);
		const users = muteIds.length > 0 ? await db.getUsersByIds(muteIds) : [];
		const usersById = new Map((users || []).filter(Boolean).map((user) => [Number(user.id), user]));
		const slice = muteIds.map((id) => usersById.get(Number(id))).filter(Boolean);
		await attachGroupBadgesToUsers(db, slice);
		res.json({
			mutes: slice.map((user) => serializeUserCard(user, getPublicUrl(req), { db })),
		});
	} catch (err) {
		console.error('[users] mutes error:', err);
		res.status(500).json({ error: 'ミュート一覧の取得に失敗しました' });
	}
});

router.get({
	path: '/me/blocks',
	summary: 'ブロック中ユーザーの一覧取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);
	try {
		const current = await db.getUserById(req.user.id);
		const blockIds = normalizeBlockList(current?.block, req.user.id);
		const users = blockIds.length > 0 ? await db.getUsersByIds(blockIds) : [];
		const usersById = new Map((users || []).filter(Boolean).map((user) => [Number(user.id), user]));
		const slice = blockIds.map((id) => usersById.get(Number(id))).filter(Boolean);
		await attachGroupBadgesToUsers(db, slice);
		res.json({
			blocks: slice.map((user) => serializeUserCard(user, getPublicUrl(req), { db })),
		});
	} catch (err) {
		console.error('[users] blocks error:', err);
		res.status(500).json({ error: 'ブロック一覧の取得に失敗しました' });
	}
});

router.post({path:'/:userId/trust-moderation',summary:'管理者による利用制限の指定・取消',auth:'admin'},requireAuth,adminActionLimiter,async(req,res)=>{
	if (!req.user.admin) return res.status(403).json({error:'管理者権限が必要です'});
	const id=await resolveUserIdValue(getDbAdapter(req), req.params.userId); const reason=String(req.body?.reason || '').trim();
	if (!Number.isSafeInteger(id) || id<=0 || typeof req.body?.banned!=='boolean' || reason.length<10) return res.status(400).json({error:'対象と判断理由を指定してください'});
	try {
		if (id===Number(req.user.id)) return res.status(403).json({error:'自分自身の利用制限は変更できません'});
	const db=getDbAdapter(req); const target=await db.getUserById(id); if (!target) return res.status(404).json({error:'User not found'});
	if (target.admin===true) return res.status(403).json({error:'他の管理者の利用制限は変更できません'});
		await require('../services/ModLogService').operation(db, 'admin', req.user.id, req.body.banned ? 'trust_ban' : 'trust_unban', 'user', id, async () => {
			await db.replaceReputationEvents(`manual-ban:${id}`,req.body.banned?[reputation.event('ban',id,'ban',1,0,undefined,{adminId:req.user.id,reason})]:[]);
			await trustFactors.shadowManualBan(db, id, req.body.banned, { adminId: req.user.id, reason });
			return true;
		}, 'failure');
		return res.json({success:true});
	} catch(error) { return res.status(500).json({error:'利用制限を更新できませんでした'}); }
});

router.post({path:'/:userId/note-outcome-retract',summary:'管理者による削除済みノート実績の取消',auth:'admin'},requireAuth,adminActionLimiter,async(req,res)=>{
	if (!req.user.admin) return res.status(403).json({error:'管理者権限が必要です'});
	const userId=await resolveUserIdValue(getDbAdapter(req), req.params.userId);const noteId=Number(req.body?.noteId);const reason=String(req.body?.reason || '').trim();
	if (![userId,noteId].every(id=>Number.isSafeInteger(id)&&id>0) || reason.length<10) return res.status(400).json({error:'対象と取消理由を指定してください'});
	try {
		const db=getDbAdapter(req);if (await db.getNote(noteId)) return res.status(409).json({error:'残っているノートは再判定または管理者削除を利用してください'});
		const scope=`note:${noteId}`;const evidence=await db.getReputationEvidence(userId,scope);
		if (!evidence.some(e=>e.scope===scope)) return res.status(404).json({error:'対象実績が見つかりません'});
		await require('../services/ModLogService').operation(db, 'admin', req.user.id, 'note_outcome_retract', 'note', noteId, async () => {
			await db.replaceReputationEvents(scope,[]);
			await db.replaceReputationEvents(`note-retraction:${noteId}`,[reputation.event('audit',userId,'trust',0,0,undefined,{adminId:req.user.id,reason})]);
			await trustFactors.shadowNoteRetraction(db, { noteId, userId, reason });
			return true;
		}, 'failure');
		return res.json({success:true});
	} catch(error) { return res.status(500).json({error:'ノート実績を取り消せませんでした'}); }
});
const ACCOUNT_CONFIRMATION_TTL_MS = 5 * 60 * 1000;
const MAX_ACCOUNT_CONFIRMATIONS = 1000;

function requireInteractiveSession(req, res, next) {
	if (req.user?.tokenType !== 'session' || !req.user?.sessionTokenHash) {
		return res.status(403).json({ error: 'ログイン済み端末のセッションが必要です。' });
	}
	return next();
}

function getAccountConfirmationKey(token) {
	return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function discardExpiredAccountConfirmations(now = Date.now()) {
	for (const [key, value] of accountDeletionConfirmations) {
		if (!value || value.expiresAt <= now) accountDeletionConfirmations.delete(key);
	}
	while (accountDeletionConfirmations.size > MAX_ACCOUNT_CONFIRMATIONS) {
		const oldestKey = accountDeletionConfirmations.keys().next().value;
		if (oldestKey === undefined) break;
		accountDeletionConfirmations.delete(oldestKey);
	}
}

const accountConfirmationPruner = setInterval(discardExpiredAccountConfirmations, 60000);
accountConfirmationPruner.unref();

async function deleteStoredAccountAttachments(storage, keys) {
	if (!storage || !Array.isArray(keys) || keys.length === 0) return;
	try {
		if (typeof storage.deleteMany === 'function') await storage.deleteMany(keys);
		else if (typeof storage.delete === 'function') await Promise.all(keys.map((key) => storage.delete(key)));
	} catch (error) {
		console.warn('[users] account attachment deletion failed:', error.message);
	}
}

async function deleteOwnedImposterAccounts(req, db, storage, parentId) {
	const imposters = await listOwnedImposters(db, parentId);
	for (const imposter of imposters) {
		const started = await db.beginAccountOperation(imposter.id, 'deleting');
		if (!started) throw new Error(`Imposter account operation could not be started: ${imposter.id}`);
		try {
			req.app.locals.realtime?.closeUser?.(imposter.id, 1012, 'Parent account deletion');
			const attachmentKeys = db.attachmentCleanup ? [] : await db.getAccountAttachmentKeys(imposter.id);
			await db.invalidateAllSessions(imposter.id);
			SessionManager.notifySessionsInvalidated();
			const deleted = await db.deleteAccount(imposter.id);
			if (!deleted) throw new Error(`Imposter account deletion did not complete: ${imposter.id}`);
			invalidateUserBriefCache(imposter.id);
			timelineCacheManager.clear();
			await deleteStoredAccountAttachments(storage, attachmentKeys);
		} catch (error) {
			await db.finishAccountOperation(imposter.id, 'deleting').catch(() => {});
			throw error;
		}
	}
}

// フォロー・ブロック・公開範囲の変更で、見られなくなったポストの購読を外す。
function revalidateAuthorPostSubscriptions(req, authorIds) {
	const realtime = req.app?.locals?.realtime;
	if (!realtime || typeof realtime.revalidateAuthorPostSubscriptions !== 'function') return;
	const db = getDbAdapter(req);
	for (const authorId of new Set(authorIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))) {
		Promise.resolve(realtime.revalidateAuthorPostSubscriptions(authorId, db)).catch(() => {});
	}
}

function getDbAdapter(req) {
	return req.app.locals.dbAdapter;
}

function getStorageAdapter(req) {
	return req.app.locals.storageAdapter;
}


function describeUnusableProfileChar(ch) {
	const code = ch.codePointAt(0);
	if (code < 0x20 || code === 0x7f) {
		return `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
	}
	return ch;
}

function collectProfileTextErrors(value, label, range, { allowLineBreaks = false } = {}) {
	if (value === undefined) return [];
	if (typeof value !== 'string') return [`${label}の形式が正しくありません`];
	const errors = [];
	if (range?.max != null && value.length > range.max) {
		errors.push(`${label}が長すぎます(${range.max}<${value.length})`);
	}
	if (range?.min != null && value.length < range.min) {
		errors.push(`${label}が短すぎます(${range.min}文字以上)`);
	}
	const chars = [...value];
	const badIndex = chars.findIndex((ch) => {
		const code = ch.codePointAt(0);
		if (code === 0x7f) return true;
		if (code < 0x20) return !(allowLineBreaks && (ch === '\n' || ch === '\t'));
		return false;
	});
	if (badIndex !== -1) {
		const shown = describeUnusableProfileChar(chars[badIndex]);
		const before = chars.slice(Math.max(0, badIndex - 6), badIndex).join('');
		const after = chars.slice(badIndex + 1, badIndex + 7).join('');
		const head = badIndex - 6 > 0 ? '…' : '';
		const tail = badIndex + 7 < chars.length ? '…' : '';
		errors.push(`${label}に使えない文字があります: ${shown} ${head}${before}>>${shown}<<${after}${tail}`);
	}
	return errors;
}

const {
	isAllowedDesignatedImageUrl: isAllowedIconRedirectUrl,
	isAcceptableDesignatedImageValue: isAcceptableProfileImageValue,
	normalizeDesignatedImageValue: normalizeProfileImageValue,
} = require('../utils/designatedImage');

// ownerIds は単一のユーザー ID でも、ストレージプールの所有者 ID 配列でもよい。
function isOwnedIconKey(key, ownerIds) {
	try {
		return isAttachmentKeyOwnedBy(key, ownerIds);
	} catch (_) {
		return false;
	}
}

// Icons are displayed at <= ~170 CSS px everywhere in the UI, but users can
// upload multi-megapixel originals. Serve a variant capped at 512px (enough
// for high-DPR profile headers) generated on demand and cached in memory;
// the stored original is never modified. Animated GIFs and SVGs pass
// through untouched so animation/vectors keep working exactly as before.
const ICON_MAX_DIMENSION = config.limits.iconMaxDimension;
const ICON_CACHE_LIMIT = 24 * 1024 * 1024;
const ICON_CACHE_MAX_ENTRIES = 512;
const STORED_ICON_CACHE_TTL_MS = 60 * 60 * 1000;
const iconVariantCache = new Map();
const pendingIconLoads = new Map();
let iconVariantCacheBytes = 0;

function iconCacheGet(key) {
	const entry = iconVariantCache.get(key);
	if (entry) {
		iconVariantCache.delete(key);
		iconVariantCache.set(key, entry);
	}
	return entry;
}

function iconCacheSet(key, entry) {
	const existing = iconVariantCache.get(key);
	if (existing) iconVariantCacheBytes -= existing.buffer.length;
	iconVariantCache.set(key, entry);
	iconVariantCacheBytes += entry.buffer.length;
	while (iconVariantCache.size > 1 && (iconVariantCacheBytes > ICON_CACHE_LIMIT || iconVariantCache.size > ICON_CACHE_MAX_ENTRIES)) {
		const oldestKey = iconVariantCache.keys().next().value;
		const oldest = iconVariantCache.get(oldestKey);
		iconVariantCache.delete(oldestKey);
		if (oldest) iconVariantCacheBytes -= oldest.buffer.length;
	}
}

const { runImageGeneration } = require('../utils/imageGenerationGate');

async function buildIconVariant(buffer, contentType) {
	return runImageGeneration(async () => {
	const sharp = require('sharp');
	const metadata = await sharp(buffer, { limitInputPixels: 40_000_000 }).metadata();
	const width = metadata.width || 0;
	const height = metadata.height || 0;
	if (!width || !height) return null;
	if (width <= ICON_MAX_DIMENSION && height <= ICON_MAX_DIMENSION) return null;
	if ((metadata.pages || 1) > 1) return null; // animated: keep original
	let pipeline = sharp(buffer, { limitInputPixels: 40_000_000 }).resize({
		width: ICON_MAX_DIMENSION,
		height: ICON_MAX_DIMENSION,
		fit: 'inside',
		withoutEnlargement: true,
	});
	if (contentType === 'image/jpeg') pipeline = pipeline.jpeg({ quality: 85 });
	else if (contentType === 'image/webp') pipeline = pipeline.webp({ quality: 85 });
	else if (contentType === 'image/avif') pipeline = pipeline.avif({ quality: 70 });
	else if (contentType === 'image/png') pipeline = pipeline.png();
	else return null;
	const resized = await pipeline.toBuffer();
	return resized.length < buffer.length ? resized : null;
	});
}

async function sendStoredIcon(req, res, fileId) {
	const sendEntry = (entry) => {
		if (!config.server.guestBrowsingDisabled) res.setHeader('Cache-Control', 'public, max-age=21600, stale-while-revalidate=86400');
		res.setHeader('Content-Type', entry.contentType);
		res.setHeader('X-Content-Type-Options', 'nosniff');
		res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
		res.setHeader('ETag', entry.etag);
		if (req.headers['if-none-match'] === entry.etag) {
			res.status(304).end();
		} else {
			res.send(entry.buffer);
		}
		return true;
	};

	// 保存キーはアップロードごとに一意なので、キー単位でキャッシュすれば
	// ストレージ読み直しなしで配信できる。
	const cachedEntry = iconCacheGet(fileId);
	if (cachedEntry && cachedEntry.expiresAt > Date.now()) return sendEntry(cachedEntry);

	// 同じアイコンへの同時ミスはストレージ読み込みと縮小を1回に集約する。
	const pending = pendingIconLoads.get(fileId);
	if (pending) {
		const entry = await pending;
		return entry ? sendEntry(entry) : false;
	}
	const loadPromise = loadStoredIconEntry(req, fileId);
	if (pendingIconLoads.size < ICON_CACHE_MAX_ENTRIES) pendingIconLoads.set(fileId, loadPromise);
	try {
		const entry = await loadPromise;
		return entry ? sendEntry(entry) : false;
	} finally {
		if (pendingIconLoads.get(fileId) === loadPromise) pendingIconLoads.delete(fileId);
	}
}

async function loadStoredIconEntry(req, fileId) {
	const storage = getStorageAdapter(req);
	if (!storage || typeof storage.read !== 'function') return null;
	try {
		const file = await storage.read(fileId);
		const contentType = String(file?.contentType || '').split(';', 1)[0].trim().toLowerCase();
		const buffer = Buffer.isBuffer(file?.buffer) ? file.buffer : Buffer.from(file?.buffer || '');
		if (!contentType.startsWith('image/') || buffer.length === 0) return null;
		let outgoing = buffer;
		if (contentType !== 'image/gif' && contentType !== 'image/svg+xml') {
			try {
				const variant = await buildIconVariant(buffer, contentType);
				if (variant) outgoing = variant;
			} catch (error) {
				console.warn('[users/icon] resize failed, serving original:', error.message);
			}
		}
		const entry = {
			buffer: outgoing,
			contentType,
			etag: `"icon-${require('crypto').createHash('sha256').update(outgoing).digest('hex').slice(0, 24)}"`,
			expiresAt: Date.now() + STORED_ICON_CACHE_TTL_MS,
		};
		iconCacheSet(fileId, entry);
		return entry;
	} catch (error) {
		console.warn('[users/icon] stored icon read failed:', error.message);
		return null;
	}
}

function serializeUserCard(user, publicUrl, { includeSearchExclusion = false, followsViewer = null, db = null } = {}) {
	return {
		...serializeUserBrief(user, publicUrl, { includeSearchExclusion, db }),
		me: user.me || user.bio || '',
		header_image: user.header_image || null,
		created_at: user.created_at || user.createdAt || null,
		...(followsViewer !== null ? { follows_viewer: followsViewer } : {}),
	};
}

async function viewerFollowerIdSet(db, viewerId, users) {
	if (viewerId == null || !Array.isArray(users) || users.length === 0) return null;
	const { followerIds } = await getFollowRelationshipSnapshot(db, viewerId, users.map((u) => u.id));
	return followerIds;
}

function isProfileSectionVisible(user, viewerId, section, viewerUser = null) {
	if (viewerId != null && Number(viewerId) === Number(user?.id)) return true;
	if (viewerId != null && user) {
		const userBlocksViewer = normalizeBlockList(user.block, user.id).includes(Number(viewerId));
		const viewerBlocksUser = viewerUser ? normalizeBlockList(viewerUser.block, viewerUser.id).includes(Number(user.id)) : false;
		if (userBlocksViewer || viewerBlocksUser) return false;
	}
	const settings = user?.settings || {};
	const settingBySection = {
		likes: 'show_like',
		stars: 'show_star',
		following: 'show_follow',
		followers: 'show_follower',
	};
	const setting = settingBySection[section];
	return setting === 'show_follower' ? settings[setting] !== false : Boolean(settings[setting]);
}

function sendPrivateProfileSection(res, section) {
	return res.status(403).json({
		error: 'このプロフィール項目は非公開です',
		visibility: 'private',
		section,
	});
}

// 鍵アカウントの関係一覧はフォロワーと本人のみ。鍵が show_* より優先する。
async function isLockedRelationshipListVisible(db, target, viewerId) {
	if (viewerId != null && Number(viewerId) === Number(target?.id)) return true;
	if (!target?.settings?.lock) return true;
	if (viewerId == null) return false;
	const { followingIds } = await getFollowRelationshipSnapshot(db, viewerId, [target.id]);
	return followingIds.has(Number(target.id));
}

// 既定アイコンはクライアント側の素材のため、API の相対パスではなく
// フロントの公開 URL で返す。API の配信元には置いていない。
function redirectToDefaultIcon(req, res) {
	return res.redirect(302, `${getFrontendUrl(req)}/emoji/neko.svg`);
}

async function handleUserIcon(req, res) {
	const db = getDbAdapter(req);
	const userId = await resolveUserIdValue(db, req.params.userId);
	if (!isUserId(userId)) {
		return redirectToDefaultIcon(req, res);
	}

	try {
		const user = await db.getUserById(userId);

		if (user && user.icon_data && user.icon_data.trim() !== '') {
			const iconData = user.icon_data.trim();
			// インポスターのプロフィール画像は親アカウントのフォルダにあることがある。
			// 保存先がプロフィール主のストレージプールに属する場合だけ配信する。
			const iconOwnerIds = await resolveAttachmentOwnerIds(db, userId, { user });

			// R2/D1・ローカルストレージに保存されたアイコンはキーだけをDBへ保存する。
			// キーを相対リダイレクトすると現在の /server/api/users/... 配下として解決されるため、
			// 配信も公開URLへのリダイレクトも、本人（プール）のファイルの場合だけ行う。
			if (!/^(?:https?:)?\/\//i.test(iconData) && !iconData.startsWith('/')) {
				if (!isOwnedIconKey(iconData, iconOwnerIds)) {
					return redirectToDefaultIcon(req, res);
				}
				if (await sendStoredIcon(req, res, iconData)) return;
				const storage = getStorageAdapter(req);
				if (storage && typeof storage.getPublicUrl === 'function') {
					try {
						const publicUrl = await storage.getPublicUrl(iconData);
						if (typeof publicUrl === 'string' && publicUrl && isAllowedIconRedirectUrl(publicUrl)) {
							return res.redirect(302, publicUrl);
						}
					} catch (error) {
						console.warn('[users/icon] stored icon URL resolution failed:', error.message);
					}
				}

				// ユーザーファイルの公開URLを設定していない場合でも、Push通知が
				// このAPIを読み込めるよう、保存済み画像を直接返す。
				if (await sendStoredIcon(req, res, iconData)) return;
				return redirectToDefaultIcon(req, res);
			}

			// 相対パスは自分のユーザーファイルへのものだけをリダイレクトする。
			if (iconData.startsWith('/')) {
				let owned = false;
				if (iconData.startsWith('/user_files/')) {
					try {
						owned = isOwnedIconKey(decodeURIComponent(iconData.slice('/user_files/'.length)), iconOwnerIds);
					} catch (_) {
						owned = false;
					}
				}
				if (owned) return res.redirect(302, iconData);
				return redirectToDefaultIcon(req, res);
			}

			// 許可済みScratch CDNのURLだけをリダイレクトする。
			// それ以外はフォールバック画像へ倒す。
			if (isAllowedIconRedirectUrl(iconData)) {
				return res.redirect(302, iconData);
			}
			return redirectToDefaultIcon(req, res);
		}
	} catch (err) {
		console.error('[users] icon route error:', err);
	}

	return redirectToDefaultIcon(req, res);
}

async function getAllActiveUserGroups(db, userId) {
	const groups = [];
	const limit = 200;
	for (let offset = 0; ; offset += limit) {
		const page = await db.getUserGroups(userId, { status: 'active', limit, offset });
		groups.push(...page);
		if (page.length < limit) return groups;
	}
}

// 本人向けバッジは選別なしの全所属が前提のため、バッジ項目だけの専用取得を使う。
async function fetchSelfBadgeGroups(db, userId) {
	if (typeof db.getSelfGroupBadges === 'function') {
		try {
			return await db.getSelfGroupBadges(userId);
		} catch (_) {
			// バッジ専用取得が使えない場合は、所属グループの全件取得へ後退する。
		}
	}
	return getAllActiveUserGroups(db, userId);
}

async function getAllMutualUserGroups(db, userId, viewerId) {
	const groups = [];
	const limit = 200;
	for (let offset = 0; ; offset += limit) {
		const page = await db.getMutualUserGroups(userId, viewerId, { limit, offset });
		groups.push(...page);
		if (page.length < limit) return groups;
	}
}

const PROFILE_GROUPS_PAGE_SIZE = 30;

function mapProfileGroup(group) {
	return {
		id: String(group.id),
		name: group.name || '',
		description: group.description || '',
		icon_data: group.iconData ?? group.icon_data ?? null,
		header_image: group.headerImage ?? group.header_image ?? null,
		visibility: group.visibility || 'open',
		member_count: Math.max(0, Number(group.memberCount ?? group.member_count) || 0),
		has_posts: Boolean(group.hasPosts ?? group.has_posts),
	};
}

async function fetchProfileGroupsPage(db, userId, viewerId, { limit, offset, groupId = null, hasPosts = false }) {
	if (viewerId == null || (viewerId !== userId && (userId <= 0 || viewerId <= 0))) return { groups: [], total: 0 };
	if (hasPosts || groupId != null) {
		const page = await db.getFilteredProfileGroups(userId, viewerId, { limit, offset, groupId, hasPosts });
		return { groups: page.groups.map(mapProfileGroup), total: page.total };
	}
	const isSelf = Number(viewerId) === Number(userId);
	const countFn = isSelf ? db.countUserGroups : db.countMutualUserGroups;
	if (typeof countFn === 'function') {
		const [page, total] = await Promise.all([
			isSelf
				? db.getUserGroups(userId, { status: 'active', limit, offset })
				: db.getMutualUserGroups(userId, viewerId, { limit, offset }),
			isSelf ? countFn.call(db, userId, { status: 'active' }) : countFn.call(db, userId, viewerId),
		]);
		return { groups: page.map(mapProfileGroup), total: Number(total) || 0 };
	}
	const all = isSelf
		? await getAllActiveUserGroups(db, userId)
		: await getAllMutualUserGroups(db, userId, viewerId);
	return { groups: all.slice(offset, offset + limit).map(mapProfileGroup), total: all.length };
}

router.get({
	path: '/:userId/icon',
	summary: 'ユーザーアバターアイコン画像の取得',
	auth: 'none',
}, handleUserIcon);

router.get({
	path: '/search',
	summary: 'ユーザー検索',
	auth: 'optional',
}, optionalAuth, searchLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const query = typeof req.query.q === 'string' ? req.query.q : '';
	const requestedLimit = parseInt(req.query.limit, 10);
	const pageSize = config.limits.userSearchPageSize;
	const minimum = pageSize.min === null ? 1 : pageSize.min;
	const maximum = pageSize.max;
	let limit = Number.isInteger(requestedLimit) && requestedLimit > 0
		? requestedLimit
		: config.limits.userSearchDefaultLimit;
	limit = Math.max(limit, minimum);
	if (maximum !== null) limit = Math.min(limit, maximum);
	const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor.trim() : null;
	const offset = !rawCursor ? Math.max(parseInt(req.query.offset, 10) || 0, 0) : 0;

	if (query.trim().length === 0) {
		return res.json({ users: [], offset: 0, has_more: false, next_cursor: null });
	}

	try {
		const result = await db.searchUsers(query, limit, offset, {
			cursor: rawCursor,
			withNextCursor: true,
			excludeSearchExcluded: !req.user?.admin,
		});
		const users = Array.isArray(result) ? result : (result?.users || []);
		const hasMore = Array.isArray(result) ? users.length > limit : !!result?.has_more;
		const nextCursor = result?.next_cursor || null;
		const slice = Array.isArray(result) ? users.slice(0, limit) : users;
		const [, followerIds] = await Promise.all([
			attachGroupBadgesToUsers(db, slice),
			viewerFollowerIdSet(db, req.user?.id ?? null, slice),
		]);
		res.json({
			users: slice.map((user) => serializeUserCard(user, getPublicUrl(req), {
				db,
				includeSearchExclusion: Boolean(req.user?.admin),
				followsViewer: followerIds ? followerIds.has(Number(user.id)) : null,
			})),
			offset,
			has_more: hasMore,
			next_cursor: nextCursor,
		});
	} catch (err) {
		console.error('[users] search error:', err);
		if (err.statusCode === 400) return res.status(400).json({ error: err.message });
		res.status(500).json({ error: 'ユーザー検索に失敗しました' });
	}
});

router.get({
	path: '/recommended',
	summary: 'おすすめユーザー一覧の取得',
	auth: 'optional',
}, optionalAuth, searchLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const viewerId = req.user ? req.user.id : null;
	res.setHeader('Cache-Control', 'private, no-store');

	try {
		const selected = await getRecommendedUsers(db, viewerId, 3);
		await attachGroupBadgesToUsers(db, selected);
		res.json({ users: selected.map((user) => serializeUserCard(user, getPublicUrl(req), {
			db,
			includeSearchExclusion: Boolean(req.user?.admin),
		})) });
	} catch (err) {
		console.error('[users] recommended error:', err);
		res.status(500).json({ error: 'おすすめユーザー取得に失敗しました' });
	}
});

router.get({
	path: '/logs',
	summary: 'ログイン履歴・アクセスログの取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);

	if (!req.user.admin) {
		return res.status(403).json({ error: 'Admin access required' });
	}

	const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
	const offset = parseInt(req.query.offset, 10) || 0;

	try {
		const logs = await db.getLogs(limit, offset);
		res.json({ logs });
	} catch (err) {
		console.error('[users] logs error:', err);
		res.status(500).json({ error: 'ログ取得に失敗しました' });
	}
});


router.get({
	path: '/:userId',
	summary: 'ユーザープロフィール詳細の取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const rawParam = String(req.params.userId || '').trim();
	let userId = parseUserId(rawParam);
	let userByHandle = null;

	if (userId === null) {
		if (!rawParam || /^-?\d+$/.test(rawParam)) {
			return res.status(400).json({ error: 'Invalid user id' });
		}
		// ハンドルで引いた行はそのままプロフィールの対象行なので、IDで引き直さない。
		userByHandle = await db.getUserByHandleId(rawParam.replace(/^@/, ''));
		if (!userByHandle) {
			return res.status(404).json({ error: 'User not found' });
		}
		userId = userByHandle.id;
	}

	try {
		const user = userByHandle || await db.getUserById(userId);
		if (!user) {
			return res.status(404).json({ error: 'User not found' });
		}

		const apiPrefix = config.server.apiEndpoint || '/server';
		const isApiRequest =
			(apiPrefix !== '/' && req.originalUrl.startsWith(apiPrefix)) ||
			req.originalUrl.startsWith('/api/') ||
			req.originalUrl.startsWith('/server/') ||
			Boolean(req.headers.authorization) ||
			Boolean(req.headers['x-api-key']) ||
			(req.headers.accept && req.headers.accept.includes('application/json'));

		if (!isApiRequest && isShareRequest(req)) {
			if (isCrawler(req.headers['user-agent'] || '')) {
				if (!user.freeze && !user.shadow) {
					const html = generateUserHtml({
						user,
						publicUrl: getPublicUrl(req),
						frontendUrl: getFrontendUrl(req),
						shareUrl: `${getShareUrl(req).replace(/\/+$/, '')}/users/${encodeURIComponent(user.handle_id || user.id)}`,
					});
					res.setHeader('Content-Type', 'text/html; charset=utf-8');
					return res.send(html);
				}
			} else if (req.accepts(['html', 'json']) === 'html') {
				return res.redirect(302, `${getFrontendUrl(req)}/#profile/${user.id}`);
			}
		}

		const viewerId = req.user ? req.user.id : null;
		// 連携アプリでは、関係情報は users:read、所属グループは groups:read の
		// 承認がある場合だけ本人として扱う。管理者向けの項目はセッションだけに出す。
		const relationshipViewerId = hasAppScope(req.user, ['users:read', 'read:users'])
			? viewerId
			: null;
		const groupsViewerId = hasAppScope(req.user, ['groups:read', 'read:groups'])
			? viewerId
			: null;
		const viewerUser = relationshipViewerId == null
			? null
			: (req.user?.tokenType === 'session'
				? (req.user?.visibilityUser || req.user)
				: { ...(req.user?.visibilityUser || {}), id: req.user.id, admin: false });
		let groups = [];
		let groupsTotal = 0;

		// グループ一覧とプロフィール本体は独立しているため重ねる。
		// 本人のバッジ取得も Promise のまま渡し、本体の統計取得と重ねる。
		const profilePromise = (async () => {
			const targetGroups = groupsViewerId != null && groupsViewerId === userId
				? fetchSelfBadgeGroups(db, userId)
				: null;
			return serializePublicProfile(
				db,
				user,
				relationshipViewerId,
				getPublicUrl(req),
				viewerUser,
				targetGroups,
				req.user?.tokenType !== 'app',
			);
		})();
		profilePromise.catch(() => {});
		if (groupsViewerId != null) {
			const page = await fetchProfileGroupsPage(db, userId, groupsViewerId, { limit: PROFILE_GROUPS_PAGE_SIZE, offset: 0 });
			groups = page.groups;
			groupsTotal = page.total;
		}
		const profile = await profilePromise;
		res.json({ user: { ...profile, groups, groups_total: groupsTotal, groups_has_more: groups.length < groupsTotal } });
	} catch (err) {
		console.error('[users] profile error:', err);
		res.status(500).json({ error: 'プロフィール取得に失敗しました' });
	}
});

router.get({
	path: '/:userId/groups',
	summary: 'プロフィールの所属グループ一覧の取得（has_posts=1: 投稿あり、group_id: UUID完全一致）',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const rawParam = String(req.params.userId || '').trim();
	let userId = parseUserId(rawParam);
	let userExists = false;

	if (userId === null) {
		if (!rawParam || /^-?\d+$/.test(rawParam)) {
			return res.status(400).json({ error: 'Invalid user id' });
		}
		// ハンドルで引けた時点で存在は確定するので、IDで引き直さない。
		const byHandle = await db.getUserByHandleId(rawParam.replace(/^@/, ''));
		if (!byHandle) {
			return res.status(404).json({ error: 'User not found' });
		}
		userId = byHandle.id;
		userExists = true;
	}

	try {
		if (!userExists && !await db.getUserById(userId)) {
			return res.status(404).json({ error: 'User not found' });
		}
		const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || PROFILE_GROUPS_PAGE_SIZE, 100));
		const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
		const viewerId = hasAppScope(req.user, ['groups:read', 'read:groups']) ? req.user?.id : null;
		const hasPosts = req.query.has_posts === '1';
		const groupId = req.query.group_id == null ? null : normalizeGroupId(req.query.group_id);
		if ((req.query.has_posts != null && !hasPosts) ||
			(req.query.group_id != null && (typeof req.query.group_id !== 'string' || !groupId))) {
			return res.status(400).json({ error: 'Invalid group filter' });
		}
		const page = await fetchProfileGroupsPage(db, userId, viewerId, { limit, offset, hasPosts, groupId });
		res.json({
			groups: page.groups,
			total: page.total,
			limit,
			offset,
			has_more: offset + page.groups.length < page.total,
		});
	} catch (err) {
		console.error('[users] profile groups error:', err);
		res.status(500).json({ error: 'グループ一覧の取得に失敗しました' });
	}
});

router.get({
	path: '/',
	summary: '複数ユーザーIDの一括プロフィール取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const ids = [...new Set((typeof req.query.ids === 'string' ? req.query.ids : '')
		.split(',')
		.map((id) => parseInt(id, 10))
		.filter((id) => Number.isInteger(id) && id >= 0))];
	if (ids.length > MAX_BULK_USER_IDS) {
		return res.status(400).json({ error: `ids は最大${MAX_BULK_USER_IDS}件までです` });
	}

	if (ids.length === 0) {
		return res.json({ users: [] });
	}

	try {
		const users = await db.getUsersByIds(ids);
		// 関係フラグは users:read の範囲。profile:read だけの連携アプリへは出さない。
		const includeRelationship = hasAppScope(req.user, ['users:read', 'read:users']);
		const [, followerIds] = await Promise.all([
			attachGroupBadgesToUsers(db, users),
			includeRelationship ? viewerFollowerIdSet(db, req.user?.id ?? null, users) : null,
		]);
		res.json({ users: users.map((user) => serializeUserCard(user, getPublicUrl(req), {
			db,
			includeSearchExclusion: Boolean(req.user?.admin),
			followsViewer: includeRelationship && followerIds ? followerIds.has(Number(user.id)) : null,
		})) });

	} catch (err) {
		console.error('[users] batch error:', err);
		res.status(500).json({ error: 'ユーザー取得に失敗しました' });
	}
});

router.post({
	path: '/presence',
	summary: '複数ユーザーのアクティブステータス取得',
	auth: 'optional',
}, requireSignedInForBrowsing, optionalAuth, async (req, res) => {
	try {
		const db = getDbAdapter(req);
		const userIds = Array.isArray(req.body?.user_ids) ? req.body.user_ids : [];
		if (userIds.length > MAX_BULK_USER_IDS) {
			return res.status(400).json({ error: `user_ids は最大${MAX_BULK_USER_IDS}件までです` });
		}
		const presence = await getPresenceForUsers(
			db,
			req.app?.locals?.realtime || null,
			userIds,
			req.user?.id ?? null,
		);
		res.json({ presence });
	} catch (err) {
		console.error('[users] presence error:', err);
		res.status(500).json({ error: 'アクティブステータスの取得に失敗しました' });
	}
});

router.get({
	path: '/:userId/counts',
	summary: 'ユーザーのカウント情報取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = await resolveUserIdValue(db, req.params.userId);

	if (!isUserId(userId)) {
		return res.status(400).json({ error: 'Invalid user id' });
	}

	try {
		if (req.user?.id && await hasBlockRelationship(db, req.user.id, userId)) {
			return res.json({
				post_count: 0,
				media_count: 0,
				follower_count: 0,
				following_count: 0,
			});
		}
		const target = await db.getUserById(userId);
		if (!await isLockedRelationshipListVisible(db, target, req.user?.id ?? null)) {
			return res.json({
				post_count: 0,
				media_count: 0,
				follower_count: 0,
				following_count: 0,
			});
		}
		if (typeof db.getPublicProfileStats === 'function') {
			const stats = await db.getPublicProfileStats(userId);
			return res.json({
				post_count: Number(stats.postCount ?? stats.post_count ?? 0),
				media_count: Number(stats.mediaCount ?? stats.media_count ?? 0),
				follower_count: Number(stats.followerCount ?? stats.follower_count ?? 0),
				following_count: Number(stats.followingCount ?? stats.following_count ?? 0),
			});
		}

		const [post_count, media_count, follower_count, following_count] =
			await Promise.all([
				db.getPostCount ? db.getPostCount(userId) : 0,
				db.getMediaCount ? db.getMediaCount(userId) : 0,
				db.getFollowerCount ? db.getFollowerCount(userId) : 0,
				db.getFollowingCount ? db.getFollowingCount(userId) : 0,
			]);

		res.json({
			post_count,
			media_count,
			follower_count,
			following_count,
		});
	} catch (err) {
		console.error('[users] counts error:', err);
		res.status(500).json({ error: 'カウント取得に失敗しました' });
	}
});

const MEDIA_CURSOR_PREFIX = 'umed1.';
const MEDIA_MAX_WINDOWS = 20;

function encodeMediaCursor(state) {
	return encodeSignedCursor(MEDIA_CURSOR_PREFIX, state);
}

function decodeMediaCursor(rawCursor) {
	const parsed = decodeSignedCursor(MEDIA_CURSOR_PREFIX, rawCursor);
	if (!parsed) return null;
	return {
		cursor: typeof parsed.c === 'string' && parsed.c ? parsed.c : null,
		offset: Math.max(0, Number(parsed.o) || 0),
		returned: Math.max(0, Number(parsed.n) || 0),
	};
}

async function visibleMediaItems(db, mediaItems, viewerId, visibilityContext = null, knownViewer = null) {
	const mediaPostIds = [...new Set(mediaItems.map((item) => Number(item.post_id)).filter(Number.isInteger))];
	const mediaPosts = typeof db.getPostsByIds === 'function'
		? await db.getPostsByIds(mediaPostIds)
		: [];
	const context = visibilityContext
		? await extendPostVisibilityContext(db, visibilityContext, mediaPosts, viewerId, null, knownViewer)
		: await createPostVisibilityContext(db, mediaPosts, viewerId, null, knownViewer);
	const viewablePostIds = new Set((await filterViewablePosts(db, mediaPosts, viewerId, context))
		.filter((post) => !(post.scheduledAt ?? post.scheduled_at))
		.map((post) => Number(post.id)));
	return {
		items: mediaItems.filter((item) => viewablePostIds.has(Number(item.post_id))),
		visibilityContext: context,
	};
}

router.get({
	path: '/:userId/media',
	summary: 'ユーザーの投稿メディア一覧取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = await resolveUserIdValue(db, req.params.userId);
	const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 15, 1), 50);
	const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor.trim() : null;
	const offset = !rawCursor ? (parseInt(req.query.offset, 10) || 0) : 0;
	const type = req.query.type;
	if (type && !['image', 'video'].includes(type)) {
		return res.status(400).json({ error: 'Invalid type parameter' });
	}

	if (!isUserId(userId)) {
		return res.status(400).json({ error: 'Invalid user id' });
	}

	try {
		if (req.user?.id && await hasBlockRelationship(db, req.user.id, userId)) {
			return res.json({ media_items: [], next_cursor: null });
		}
		// offset は表示可能な項目を基準に数える。ソースの窓を順に辿り、
		// 表示可能なものだけを数えてページを組み立てる。再開位置は
		// 窓の開始位置と、その窓で返却済みの表示可能件数をトークンで保持する。
		const resumed = decodeMediaCursor(rawCursor);
		let windowCursor = resumed ? resumed.cursor : (rawCursor || null);
		let windowOffset = resumed ? resumed.offset : 0;
		let skipInWindow = resumed ? resumed.returned : 0;
		let skipRemaining = (resumed || rawCursor) ? 0 : offset;
		const windowSize = Math.max(1, Math.min(limit * 2, 100));
		const pageItems = [];
		let nextCursor = null;
		let visibilityContext = null;
		for (let windowIndex = 0; windowIndex < MEDIA_MAX_WINDOWS; windowIndex += 1) {
			const isLastWindow = windowIndex === MEDIA_MAX_WINDOWS - 1;
			const windowStart = { cursor: windowCursor, offset: windowOffset };
			const mediaResult = await db.getMediaPosts(userId, windowSize, windowOffset, type, { cursor: windowCursor, withNextCursor: true, viewerId: req.user?.id || null });
			const mediaItems = Array.isArray(mediaResult) ? mediaResult : (mediaResult?.media_items || []);
			const adapterNextCursor = mediaResult?.next_cursor || mediaItems?.next_cursor || null;
			const visible = await visibleMediaItems(
				db,
				mediaItems,
				req.user?.id || null,
				visibilityContext,
				req.user?.visibilityUser || null,
			);
			visibilityContext = visible.visibilityContext;
			const visibleItems = visible.items;
			const remaining = visibleItems.slice(skipInWindow);
			let consumedInWindow = skipInWindow;
			let idx = 0;
			while (idx < remaining.length && skipRemaining > 0) {
				skipRemaining -= 1;
				idx += 1;
				consumedInWindow += 1;
			}
			while (idx < remaining.length && pageItems.length < limit) {
				pageItems.push(remaining[idx]);
				idx += 1;
				consumedInWindow += 1;
			}
			const nextWindow = adapterNextCursor
				? { cursor: adapterNextCursor, offset: 0 }
				: (!windowCursor && mediaItems.length >= windowSize
					? { cursor: null, offset: windowOffset + mediaItems.length }
					: null);
			const sourceHasMore = mediaResult?.has_more != null
				? Boolean(mediaResult.has_more)
				: Boolean(nextWindow);
			if (pageItems.length >= limit) {
				if (idx < remaining.length) {
					nextCursor = encodeMediaCursor({ c: windowStart.cursor, o: windowStart.offset, n: consumedInWindow });
				} else if (sourceHasMore && nextWindow) {
					if (isLastWindow) {
						nextCursor = encodeMediaCursor({ c: nextWindow.cursor, o: nextWindow.offset, n: 0 });
					} else {
						// ページは埋まったが、続きがあるか次の窓で先読みする。
						windowCursor = nextWindow.cursor;
						windowOffset = nextWindow.offset;
						skipInWindow = 0;
						continue;
					}
				} else if (sourceHasMore) {
					nextCursor = encodeMediaCursor({ c: windowStart.cursor, o: windowStart.offset, n: consumedInWindow });
				}
				break;
			}
			if (!sourceHasMore) break;
			if (!nextWindow) {
				nextCursor = encodeMediaCursor({ c: windowStart.cursor, o: windowStart.offset, n: consumedInWindow });
				break;
			}
			if (isLastWindow) {
				nextCursor = encodeMediaCursor({ c: nextWindow.cursor, o: nextWindow.offset, n: 0 });
				break;
			}
			windowCursor = nextWindow.cursor;
			windowOffset = nextWindow.offset;
			skipInWindow = 0;
		}
		res.json({
			media_items: pageItems,
			next_cursor: nextCursor,
		});
	} catch (err) {
		console.error('[users] media error:', err);
		res.status(500).json({ error: 'メディア取得に失敗しました' });
	}
});

router.get({
	path: '/:userId/scheduled',
	summary: '本人の予約済み投稿一覧取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = await resolveUserIdValue(db, req.params.userId);
	const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
	const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);

	if (!Number.isInteger(userId) || userId < 0) {
		return res.status(400).json({ error: 'Invalid user id' });
	}
	if (Number(req.user?.id) !== userId) {
		return res.status(403).json({ error: '予約済み投稿は本人のみ閲覧できます' });
	}

	try {
		if (typeof db.getScheduledPostsByUser !== 'function') {
			return res.json({ posts: [], has_more: false });
		}
		const now = new Date().toISOString();
		const scheduled = await db.getScheduledPostsByUser(userId, now, { limit: limit + 1, offset });
		const hasMore = scheduled.length > limit;
		const page = scheduled.slice(0, limit);
		const posts = await serializePostsByIds(
			db,
			page.map((post) => Number(post.id)),
			req.user.id,
			getPublicUrl(req),
			req.user?.visibilityUser || null,
			null,
			{ viewerKey: viewerKeyForRequest(req, req.user.id) },
		);
		res.json({ posts, has_more: hasMore });
	} catch (err) {
		console.error('[users] scheduled error:', err);
		res.status(500).json({ error: '予約済み投稿の取得に失敗しました' });
	}
});

router.get({
	path: '/:userId/is-lock',
	summary: 'ユーザーの鍵垢状態確認',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = await resolveUserIdValue(db, req.params.userId);

	if (!isUserId(userId)) {
		return res.status(400).json({ error: 'Invalid user id' });
	}

	try {
		const user = await db.getUserById(userId);
		if (!user) {
			return res.status(404).json({ error: 'User not found' });
		}
		res.json({ lock: !!(user.settings && user.settings.lock) });
	} catch (err) {
		console.error('[users] is-lock error:', err);
		res.status(500).json({ error: '取得に失敗しました' });
	}
});

router.get({
	path: '/:userId/status',
	summary: 'ユーザー関係状態の取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = await resolveUserIdValue(db, req.params.userId);

	if (!req.user.admin) {
		return res.status(403).json({ error: 'Admin access required' });
	}

	if (!Number.isInteger(userId) || userId < 0) {
		return res.status(400).json({ error: 'Invalid user id' });
	}

	try {
		const status = await db.getUserStatus(userId);
		if (!status) {
			return res.status(404).json({ error: 'User not found' });
		}
		res.json({ status });
	} catch (err) {
		console.error('[users] status error:', err);
		res.status(500).json({ error: 'ステータス取得に失敗しました' });
	}
});

router.put({
	path: '/:userId/status',
	summary: 'ユーザー関係状態の更新',
	auth: 'required',
}, requireAuth, adminActionLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = await resolveUserIdValue(db, req.params.userId);

	if (!req.user.admin) {
		return res.status(403).json({ error: 'Admin access required' });
	}

	if (!Number.isInteger(userId) || userId < 0) {
		return res.status(400).json({ error: 'Invalid user id' });
	}

	try {
		const { shadow } = req.body || {};
		// shadow が真偽値で指定されていない場合は書き込まない（未指定を解除と解釈しない）。
		if (typeof shadow !== 'boolean') {
			return res.status(400).json({ error: 'shadow には真偽値を指定してください' });
		}
		if (Number(userId) === Number(req.user.id)) {
			return res.status(403).json({ error: '自分自身の利用制限は変更できません' });
		}
		const target = await db.getUserById(userId);
		if (target?.admin === true) {
			return res.status(403).json({ error: '他の管理者の利用制限は変更できません' });
		}
		const status = await require('../services/ModLogService').operation(db, 'admin', req.user.id, shadow ? 'search_exclude' : 'search_include', 'user', userId, () => db.setUserStatus(userId, { shadow }), 'failure');
		if (!status) {
			return res.status(404).json({ error: 'User not found' });
		}
		invalidateUserBriefCache(userId);
		timelineCacheManager.updatePostAuthor(userId, { shadow });
		timelineCacheManager.invalidateAuthorEntries(userId);

		res.json({ success: true, status });
	} catch (err) {
		console.error('[users] set status error:', err);
		res.status(500).json({ error: 'ステータス更新に失敗しました' });
	}
});

router.post({
	path: '/:userId/follow',
	summary: 'ユーザーのフォロー/フォロー解除',
	auth: 'required',
}, requireAuth, followLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const followerId = req.user.id;
	const followingId = await resolveUserIdValue(getDbAdapter(req), req.params.userId);

	if (!Number.isInteger(followingId) || followingId <= 0) {
		return res.status(400).json({ error: 'Invalid user id' });
	}
	if (followingId === Number(followerId)) {
		return res.status(400).json({ error: '自分自身をフォローすることはできません。' });
	}

	try {
		const queue = req.app.locals.postActionQueue;
		const follows = queue && typeof db.getFollowIds === 'function'
			? await db.getFollowIds(followerId)
			: null;
		const currentlyFollowing = follows
			? follows.some((id) => Number(id) === followingId)
			: (typeof db.isFollowing === 'function'
				? Boolean(await db.isFollowing(followerId, followingId))
				: false);
		// 新規フォローだけ実在とブロック関係を確認する。削除済み相手や
		// ブロック後に残った関係の解除は、掃除のため妨げない。
		if (!currentlyFollowing) {
			const target = await db.getUserById(followingId);
			if (!target) {
				return res.status(404).json({ error: 'User not found' });
			}
			if (await hasBlockRelationship(db, followerId, followingId)) {
				return res.status(403).json({ error: 'ブロック関係にあるユーザーをフォローすることはできません。' });
			}
		}
		if (queue && follows) {
			const actionId = queue.enqueue('follow', async () => {
				await assertAuthenticatedUserAccess(req, db, ['write']);
				// 実行時にフォロー関係が変わっていたら、作る方向だけ再判定する。
				// 外す方向は掃除のため妨げない。
				const followingNow = typeof db.isFollowing === 'function'
					? Boolean(await db.isFollowing(followerId, followingId))
					: currentlyFollowing;
				if (!followingNow) {
					const target = await db.getUserById(followingId);
					if (!target) return null;
					if (await hasBlockRelationship(db, followerId, followingId)) return null;
				}
				const result = await db.toggleFollow(followerId, followingId);
				timelineCacheManager.invalidateRelationshipEntries(followerId, followingId);
				revalidateAuthorPostSubscriptions(req, [followerId, followingId]);
				if (result.following) {
					await createNotificationIfAllowed(db, {
						userId: followingId,
						type: 'follow',
						fromUserId: followerId,
						target: { kind: 'user', id: followingId },
					});
				}
			});
			const updatedFollows = new Set(follows.map(Number));
			if (currentlyFollowing) updatedFollows.delete(followingId);
			else updatedFollows.add(followingId);
			return res.status(202).json({ success: true, queued: true, action_id: actionId, following: !currentlyFollowing, updated_follows: [...updatedFollows] });
		}
		const result = await db.toggleFollow(followerId, followingId);
		timelineCacheManager.invalidateRelationshipEntries(followerId, followingId);
		revalidateAuthorPostSubscriptions(req, [followerId, followingId]);

			if (result.following) {
				await createNotificationIfAllowed(db, {
					userId: followingId,
					type: 'follow',
					fromUserId: followerId,
					target: { kind: 'user', id: followingId },
				});
			}

		const updatedFollows = await db.getFollowIds(followerId);

		res.json({
			success: true,
			following: result.following,
			updated_follows: updatedFollows,
		});
	} catch (err) {
		if (err && (err.statusCode === 503 || (Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 500))) {
			return res.status(err.statusCode).json({ error: err.message });
		}
		console.error('[users] follow error:', err);
		res.status(500).json({
			error: 'フォロー処理に失敗しました',
		});
	}
});

router.post({
	path: '/:userId/block',
	summary: 'ユーザーのブロック/ブロック解除（切り替え）',
	auth: 'required',
}, requireAuth, blockLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;
	const targetUserId = await resolveUserIdValue(getDbAdapter(req), req.params.userId);

	if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
		return res.status(400).json({ error: 'Invalid user id' });
	}
	if (userId === targetUserId) {
		return res.status(400).json({ error: '自分自身をブロックすることはできません。' });
	}

	try {
		await runBlockUpdateSerialized(String(userId), async () => {
			const current = await db.getUserById(userId);
			const currentBlock = normalizeBlockList(current?.block, userId);
			if (!currentBlock.includes(targetUserId) && currentBlock.length >= MAX_BLOCKED_USERS) {
				return res.status(400).json({ error: 'ブロックできる人数の上限に達しています。' });
			}
			const result = await db.toggleBlock(userId, targetUserId);
			invalidateUserBriefCache(userId);
			invalidateUserBriefCache(targetUserId);
			timelineCacheManager.invalidateRelationshipEntries(userId, targetUserId);
			revalidateAuthorPostSubscriptions(req, [userId, targetUserId]);
			return res.json({
				success: true,
				blocked: result.blocked,
				block: result.block,
				user_id: targetUserId,
			});
		});
	} catch (err) {
		if (err && Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 500) {
			return res.status(err.statusCode).json({ error: err.message });
		}
		console.error('[users] block error:', err);
		res.status(500).json({
			error: 'ブロック処理に失敗しました',
		});
	}
});

router.post({
	path: '/:userId/mute',
	summary: 'ユーザーのミュート/ミュート解除（切り替え）',
	auth: 'required',
}, requireAuth, muteLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;
	const targetUserId = await resolveUserIdValue(getDbAdapter(req), req.params.userId);

	if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
		return res.status(400).json({ error: 'Invalid user id' });
	}
	if (userId === targetUserId) {
		return res.status(400).json({ error: '自分自身をミュートすることはできません。' });
	}
	const targetUser = await db.getUserById(targetUserId).catch(() => null);
	if (!targetUser) {
		return res.status(404).json({ error: 'User not found' });
	}

	try {
		await runMuteUpdateSerialized(String(userId), async () => {
			const currentMute = await db.getMuteIds(userId);
			if (!currentMute.includes(targetUserId) && currentMute.length >= MAX_MUTED_USERS) {
				return res.status(400).json({ error: 'ミュートできる人数の上限に達しています。' });
			}
			const result = await db.toggleMute(userId, targetUserId);
			timelineCacheManager.invalidateRelationshipEntries(userId, targetUserId);
			return res.json({
				success: true,
				muted: result.muted,
				mute: result.mute,
				user_id: targetUserId,
			});
		});
	} catch (err) {
		if (err && Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 500) {
			return res.status(err.statusCode).json({ error: err.message });
		}
		console.error('[users] mute error:', err);
		res.status(500).json({
			error: 'ミュート処理に失敗しました',
		});
	}
});

router.get({
	path: '/:userId/:section(likes|stars)',
	summary: 'ユーザーがいいね/スターした投稿一覧取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	if (req.query.q != null && typeof req.query.q !== 'string') {
		res.set('Cache-Control', 'private, no-store');
		return res.status(400).json({ error: 'Invalid search query' });
	}
	const query = req.query.q?.trim() || '';
	if (query) {
		res.set('Cache-Control', 'private, no-store');
		let passed = false;
		await searchLimiter(req, res, () => { passed = true; });
		if (!passed) return;
	}
	const db = getDbAdapter(req);
	const userId = await resolveUserIdValue(db, req.params.userId);
	const section = req.params.section;
	const limit = Math.min(parseInt(req.query.limit, 10) || 30, 100);
	const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
	if (!isUserId(userId)) return res.status(400).json({ error: 'Invalid user id' });

	try {
		const user = await db.getUserById(userId);
		if (!user) return res.status(404).json({ error: 'User not found' });
		// 非公開設定の項目は、連携アプリが著者本人として扱われても users:read なしでは出さない。
		if (req.user?.tokenType === 'app'
			&& !isProfileSectionVisible(user, null, section)
			&& !hasAppScope(req.user, ['users:read', 'read:users'])) {
			return sendPrivateProfileSection(res, section);
		}
		if (!isProfileSectionVisible(user, req.user?.id ?? null, section, req.user?.visibilityUser || req.user)) return sendPrivateProfileSection(res, section);
		if (!await isLockedRelationshipListVisible(db, user, req.user?.id ?? null)) return sendPrivateProfileSection(res, section);
		if (query) {
			if (!Number.isSafeInteger(offset) || limit < 1 || (req.query.cursor != null && typeof req.query.cursor !== 'string')) {
				return res.status(400).json({ error: 'Invalid profile search page' });
			}
			if (typeof db.orderedSearchWindow !== 'function') {
				return res.status(503).json({ error: '現在この検索条件を利用できません' });
			}
			const viewerId = req.user?.id ?? null;
			const knownViewer = req.user?.visibilityUser || null;
			const result = await searchProfileReactionPosts(db, {
				ownerId: userId, section, viewerId, knownViewer, query, limit, offset,
				cursor: req.query.cursor || null,
			});
			const posts = await serializePostsBatch(
				db, result.posts, viewerId, getPublicUrl(req), knownViewer, result.visibilityContext,
				{ viewerKey: viewerKeyForRequest(req, viewerId) },
			);
			return res.json({ posts, has_more: result.has_more, next_cursor: result.next_cursor });
		}
		// offset は表示可能な投稿を基準に数える。ソースをチャンクで辿り、
		// 表示可能なものだけを数えてページを組み立てる。
		const fetchIds = section === 'likes'
			? (options) => db.getLikeIds(userId, options)
			: (options) => db.getStarIds(userId, options);
		const CHUNK_SIZE = 100;
		const MAX_SCAN = 5000;
		const collected = [];
		const seenIds = new Set();
		let hasMore = false;
		let skipRemaining = offset;
		let scanned = 0;
		let sourceOffset = 0;
		let sourceList = null;
		let sourceDone = false;
		const visibilityContextOut = { context: null };
		while (collected.length <= limit && !sourceDone) {
			if (scanned >= MAX_SCAN) {
				// 走査上限では、残りがあるものとして返す（前進保証）。
				hasMore = true;
				break;
			}
			// 必要な表示可能件数だけを取る。余分に取ると捨てる分の
			// シリアライズまで走る。
			const want = Math.min(CHUNK_SIZE, MAX_SCAN - scanned, skipRemaining + limit + 1 - collected.length);
			let chunkIds;
			if (sourceList) {
				chunkIds = sourceList.slice(sourceOffset, sourceOffset + want);
				sourceOffset += chunkIds.length;
				if (sourceOffset >= sourceList.length) sourceDone = true;
			} else {
				const fetched = await fetchIds({ limit: want, offset: sourceOffset, viewerId: req.user?.id || null });
				const fetchedIds = Array.isArray(fetched) ? fetched : [];
				if (fetchedIds.length > want) {
					// ページ取得に対応しないアダプタは全件を返すため、受け取った一覧をソースとして辿る。
					sourceList = fetchedIds;
					chunkIds = sourceList.slice(sourceOffset, sourceOffset + want);
					sourceOffset += chunkIds.length;
					if (sourceOffset >= sourceList.length) sourceDone = true;
				} else {
					chunkIds = fetchedIds;
					sourceOffset += fetchedIds.length;
					if (fetchedIds.length < want) sourceDone = true;
				}
			}
			const freshIds = chunkIds.filter((id) => {
				const key = Number(id);
				if (seenIds.has(key)) return false;
				seenIds.add(key);
				return true;
			});
			if (freshIds.length === 0) break;
			scanned += freshIds.length;
			const serialized = await serializePostsByIds(
				db,
				freshIds,
				req.user?.id ?? null,
				getPublicUrl(req),
				req.user?.visibilityUser || null,
				visibilityContextOut.context,
				{ visibilityContextOut, viewerKey: viewerKeyForRequest(req, req.user?.id ?? null) },
			);
			for (const post of serialized) {
				if (skipRemaining > 0) {
					skipRemaining -= 1;
					continue;
				}
				collected.push(post);
				if (collected.length > limit) break;
			}
		}
		if (collected.length > limit) hasMore = true;
		res.json({
			posts: collected.slice(0, limit),
			has_more: hasMore,
		});
	} catch (err) {
		if (query && err.statusCode === 400) return res.status(400).json({ error: err.message });
		if (query && err.statusCode === 503) return res.status(503).json({ error: '現在この検索条件を利用できません' });
		console.error(`[users] ${section} error:`, err);
		res.status(500).json({ error: 'プロフィール投稿の取得に失敗しました' });
	}
});

for (const [section, method, label] of [
	['followers', 'getFollowers', 'フォロワー'],
	['following', 'getFollowing', 'フォロー中'],
	['friends', 'getFriends', 'フレンド'],
]) {
	router.get({
		path: `/:userId/${section}`,
		summary: `ユーザーの${label}一覧取得`,
		auth: 'optional',
	}, optionalAuth, async (req, res) => {
		const db = getDbAdapter(req);
		try {
			if (req.query.q != null) res.set('Cache-Control', 'private, no-store');
			const terms = followSearchTerms(req.query.q);
			const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
			const cursor = typeof req.query.cursor === 'string' ? req.query.cursor.trim() : null;
			const offset = !cursor ? (parseInt(req.query.offset, 10) || 0) : 0;
			if (terms.length) {
				let passed = false;
				await searchLimiter(req, res, () => { passed = true; });
				if (!passed) return;
				if (limit < 1 || !Number.isSafeInteger(offset) || offset < 0
					|| (req.query.cursor != null && !decodeFollowSearchCursor(cursor))) {
					return res.status(400).json({ error: 'Invalid profile search page' });
				}
			}
			const userId = await resolveUserIdValue(db, req.params.userId);
			if (!isUserId(userId)) return res.status(400).json({ error: 'Invalid user id' });
			const target = await db.getUserById(userId);
			if (!target) return res.status(404).json({ error: 'User not found' });
			const viewerId = req.user?.id ?? null;
			const viewer = req.user?.visibilityUser || req.user;
			const sections = section === 'friends' ? ['following', 'followers'] : [section];
			if (terms.length && req.user?.tokenType === 'app' && !hasAppScope(req.user, ['users:read', 'read:users'])
				&& (target.settings?.lock || !sections.every(key => isProfileSectionVisible(target, null, key)))) {
				return sendPrivateProfileSection(res, section);
			}
			if (!sections.every(key => isProfileSectionVisible(target, viewerId, key, viewer))
				|| !await isLockedRelationshipListVisible(db, target, viewerId)) return sendPrivateProfileSection(res, section);
			const result = await db[method](userId, limit, offset, { cursor, withNextCursor: true, ...(terms.length && { terms }) });
			if (terms.length && result?.search_applied !== true) return res.status(503).json({ error: '現在この検索条件を利用できません' });
			const users = Array.isArray(result) ? result : (result?.users || []);
			const hasMore = Array.isArray(result) ? users.length > limit : !!result?.has_more;
			const slice = Array.isArray(result) ? users.slice(0, limit) : users;
			const [, followerIds] = await Promise.all([
				attachGroupBadgesToUsers(db, slice),
				viewerFollowerIdSet(db, viewerId, slice),
			]);
			res.json({
				[section]: slice.map(u => serializeUserCard(u, null, {
					db, followsViewer: followerIds ? followerIds.has(Number(u.id)) : null,
				})),
				has_more: hasMore,
				next_cursor: result?.next_cursor || null,
				...(terms.length && { search_applied: true }),
			});
		} catch (err) {
			if (err.statusCode === 400) return res.status(400).json({ error: err.message });
			if (err.statusCode === 503) return res.status(503).json({ error: '現在この検索条件を利用できません' });
			console.error(`[users] ${section} error:`, err);
			res.status(500).json({ error: `${label}取得に失敗しました` });
		}
	});
}

router.get({
	path: '/:userId/posts',
	summary: 'ユーザーの投稿一覧取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = await resolveUserIdValue(db, req.params.userId);
	const limit = Math.min(parseInt(req.query.limit, 10) || 30, 100);
	const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor.trim() : null;
	const offset = !rawCursor ? (parseInt(req.query.offset, 10) || 0) : 0;
	const mode = req.query.mode || 'all';

	if (!isUserId(userId)) {
		return res.status(400).json({ error: 'Invalid user id' });
	}

	try {
		const currentUserId = req.user ? req.user.id : null;
		const knownViewer = req.user?.visibilityUser || null;
		const subType = mode === 'posts' ? 'posts_only' : mode === 'replies' ? 'replies_only' : 'all';
		// 候補IDをカーソルで辿り、可視性で落ちる分を差し引いてページを埋める。
		// offset 指定は従来どおり表示可能な投稿の件数で数える。
		// 走査量には上限を置き、上限では残りがあるものとして返す（前進保証）。
		const MAX_SCAN = 5000;
		const WINDOW_LIMIT = 100;
		const collected = [];
		let scannedRaw = 0;
		let exhausted = false;
		let scanCapped = false;
		let skipRemaining = offset;
		let nextWindowLimit = Math.min(WINDOW_LIMIT, Math.max(1, limit + 1 + Math.max(0, skipRemaining)));
		let windowCursor = rawCursor;
		let windowOffset = 0;
		let windowBeforeId = null;
		let lastWindowCursor = null;
		const visibilityContextOut = { context: null };
		while (collected.length < limit + 1 && !exhausted) {
			if (scannedRaw >= MAX_SCAN) {
				scanCapped = true;
				break;
			}
			const windowLimit = Math.min(nextWindowLimit, MAX_SCAN - scannedRaw);
			nextWindowLimit = Math.min(WINDOW_LIMIT, windowLimit * 2);
			const result = await db.getProfilePostIds({
				userId,
				subType,
				order: 'latest',
				limit: windowLimit,
				offset: windowOffset,
				beforeId: windowBeforeId,
				cursor: windowCursor,
				viewerId: req.user?.id || null,
			});
			const ids = Array.isArray(result?.ids)
				? result.ids.map(Number).filter(Number.isInteger)
				: [];
			scannedRaw += ids.length;
			if (ids.length === 0) {
				exhausted = true;
				break;
			}
			// 可視性で落ちる投稿の分まで直列化しないよう、窓の投稿を先に可視性で絞る。
			// 直列化と同じ判定を使うため、返す投稿は変わらない。
			const orderedWindowPosts = await hydratePostIds(db, ids, result.posts);
			visibilityContextOut.context = visibilityContextOut.context
				? await extendPostVisibilityContext(db, visibilityContextOut.context, orderedWindowPosts, currentUserId, null, knownViewer)
				: await createPostVisibilityContext(db, orderedWindowPosts, currentUserId, null, knownViewer);
			const viewableWindowPosts = await filterViewablePosts(db, orderedWindowPosts, currentUserId, visibilityContextOut.context);
			const serialized = viewableWindowPosts.length > 0
				? await serializePostsBatch(
					db,
					viewableWindowPosts,
					currentUserId,
					getPublicUrl(req),
					knownViewer,
					visibilityContextOut.context,
					{ visibilityContextOut, viewerKey: viewerKeyForRequest(req, currentUserId) },
				)
				: [];
			for (const post of serialized) {
				if (post.scheduledAt ?? post.scheduled_at) continue;
				if (skipRemaining > 0) {
					skipRemaining -= 1;
					continue;
				}
				collected.push(post);
				if (collected.length >= limit + 1) break;
			}
			if (!result.has_more) {
				exhausted = true;
				break;
			}
			lastWindowCursor = typeof result.next_cursor === 'string' ? result.next_cursor : null;
			if (lastWindowCursor) {
				windowCursor = lastWindowCursor;
				windowOffset = 0;
				windowBeforeId = null;
			} else if (Number.isInteger(result.next_cursor)) {
				windowCursor = null;
				windowOffset = 0;
				windowBeforeId = result.next_cursor;
			} else if (result.use_offset_pagination) {
				windowCursor = null;
				windowBeforeId = null;
				windowOffset += ids.length;
			} else {
				exhausted = true;
				break;
			}
		}
		const slice = collected.slice(0, limit);
		const has_more = collected.length > limit || scanCapped;
		// 再開位置は返した末尾の投稿に置く。窓の途中で止まった場合も、
		// 返していない表示可能分が次ページに現れる。
		let nextCursor = null;
		if (has_more) {
			const lastReturned = slice[slice.length - 1];
			nextCursor = (lastReturned ? encodePostCursor(lastReturned) : null)
				|| lastWindowCursor;
		}
		res.json({
			posts: slice,
			has_more,
			next_cursor: nextCursor,
		});
	} catch (err) {
		console.error('[users] posts error:', err);
		res.status(500).json({ error: 'ポスト取得に失敗しました' });
	}
});

router.get({
	path: '/:userId/pin',
	summary: 'ユーザーの固定投稿一覧取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = await resolveUserIdValue(db, req.params.userId);

	if (!isUserId(userId)) {
		return res.status(400).json({ error: 'Invalid user id' });
	}

	try {
		if (req.user?.id && await hasBlockRelationship(db, req.user.id, userId)) {
			return res.json({ pin_id: null });
		}
		const pinId = await db.getPinnedPostId(userId);
		if (pinId == null) return res.json({ pin_id: null });
		const post = await db.getPostById(pinId);
		const canView = post && await canViewPost(db, post, req.user?.id ?? null, null, null, req.user?.visibilityUser || null);
		res.json({ pin_id: canView ? pinId : null });
	} catch (err) {
		console.error('[users] pin error:', err);
		res.status(500).json({ error: 'ピン留め取得に失敗しました' });
	}
});

router.post({
	path: '/me/account/delete/prepare',
	summary: 'アカウント削除の確認トークン発行',
	auth: 'session',
}, requireAuthAllowFrozen, requireInteractiveSession, accountOperationLimiter, (req, res) => {
	// インポスターの削除は親アカウントだけが行える。切替済みセッションは
	// 共同運用者と区別できないため、ここからは削除させない。
	if (isImposterRequest(req)) return res.status(403).json({ error: 'インポスターアカウントは親アカウントから削除してください。' });
	if (req.user.accountOperation) return res.status(409).json({ error: '別のアカウント処理が進行中です。' });
	discardExpiredAccountConfirmations();
	const confirmationToken = crypto.randomBytes(32).toString('base64url');
	accountDeletionConfirmations.set(getAccountConfirmationKey(confirmationToken), {
		userId: req.user.id,
		sessionTokenHash: req.user.sessionTokenHash,
		expiresAt: Date.now() + ACCOUNT_CONFIRMATION_TTL_MS,
	});
	return res.json({ confirmation_token: confirmationToken, expires_in_seconds: ACCOUNT_CONFIRMATION_TTL_MS / 1000 });
});

router.delete({
	path: '/me/account',
	summary: 'アカウントの完全削除',
	auth: 'session',
}, requireAuthAllowFrozen, requireInteractiveSession, accountOperationLimiter, async (req, res) => {
	if (isImposterRequest(req)) return res.status(403).json({ error: 'インポスターアカウントは親アカウントから削除してください。' });
	const confirmationToken = String(req.body?.confirmation_token || '');
	const key = getAccountConfirmationKey(confirmationToken);
	const confirmation = accountDeletionConfirmations.get(key);
	accountDeletionConfirmations.delete(key);
	if (!confirmation || confirmation.expiresAt <= Date.now() || confirmation.userId !== req.user.id || confirmation.sessionTokenHash !== req.user.sessionTokenHash) {
		return res.status(400).json({ error: 'アカウント削除の確認が無効または期限切れです。' });
	}

	const db = getDbAdapter(req);
	const storage = getStorageAdapter(req);
	let started = null;
	try {
		started = await db.beginAccountOperation(req.user.id, 'deleting');
		if (!started) return res.status(409).json({ error: 'アカウント削除を開始できません。' });
		req.app.locals.realtime?.closeUser?.(req.user.id, 1012, 'Account deletion');
		await deleteOwnedImposterAccounts(req, db, storage, req.user.id);
		// 共同運用メンバーとして参加しているインポスターからは外し、
		// 切り替え済みセッションも残さない。
		for (const imposter of await listAccessibleImposters(db, req.user.id)) {
			const listed = getImposterMetadata(imposter);
			if (!listed || listed.parent_id === Number(req.user.id)) continue;
			if (!listed.members.some((entry) => entry.user_id === Number(req.user.id))) continue;
			await runUserSettingsSerialized(String(imposter.id), async () => {
				const fresh = await db.getUserById(imposter.id);
				const metadata = getImposterMetadata(fresh);
				if (!metadata || !metadata.members.some((entry) => entry.user_id === Number(req.user.id))) return;
				await db.updateUserProfile(imposter.id, {
					settings: {
						...(fresh.settings || {}),
						imposter: toImposterSettings(
							metadata.parent_id,
							metadata.members.filter((entry) => entry.user_id !== Number(req.user.id)),
						),
					},
				});
			});
			req.app.locals.realtime?.closeUser?.(imposter.id, 1012, 'Imposter member account deletion');
			await db.invalidateAllSessions(imposter.id);
			SessionManager.notifySessionsInvalidated();
		}
		const attachmentKeys = db.attachmentCleanup ? [] : await db.getAccountAttachmentKeys(req.user.id);
		await db.invalidateAllSessions(req.user.id);
		SessionManager.notifySessionsInvalidated();
		const deleted = await db.deleteAccount(req.user.id);
		if (!deleted) throw new Error('Account deletion did not complete');
		invalidateUserBriefCache(req.user.id);
		timelineCacheManager.clear();
		await deleteStoredAccountAttachments(storage, attachmentKeys);
		res.clearCookie('nyaitter_session');
		res.clearCookie('nyaitter_accounts');
		return res.json({ success: true });
	} catch (error) {
		console.error('[users] account deletion failed:', error);
		if (started) await db.finishAccountOperation(req.user.id, 'deleting').catch(() => {});
		return res.status(500).json({ error: 'アカウント削除に失敗しました。' });
	}
});

router.put({
	path: '/me',
	summary: '自分のプロフィールの更新',
	auth: 'required',
}, requireAuth, profileUpdateLimiter, (req, res) => {
	const run = () => (req.body?.block !== undefined
		? runBlockUpdateSerialized(String(req.user.id), () => updateOwnProfile(req, res))
		: updateOwnProfile(req, res));
	const handleKey = req.body?.handle_id !== undefined ? normalizeHandleId(req.body.handle_id) : null;
	// 設定の読み取りから書き戻しまでをユーザー単位で直列化し、インポスター
	// 共同運用者の操作と同時に走っても除去済みメンバーが復活しないようにする。
	const runSettings = () => (handleKey !== null
		? runHandleIdUpdateSerialized(handleKey.toLowerCase(), run)
		: run());
	return runUserSettingsSerialized(String(req.user.id), runSettings);
});

async function updateOwnProfile(req, res) {
	const db = getDbAdapter(req);
	const userId = req.user.id;
	const { name, me, bio, header_image, icon_data, handle_id, settings, block } =
		req.body;
	if (containsProtectedStatus(req.body)) return res.status(400).json({error:'利用状態はプロフィール設定から変更できません'});
	const errors = [...new Set([
		...collectProfileTextErrors(name, '名前', config.limits.userNameLength),
		...collectProfileTextErrors(me, '自己紹介', config.limits.profileBioLength, { allowLineBreaks: true }),
		...collectProfileTextErrors(bio, '自己紹介', config.limits.profileBioLength, { allowLineBreaks: true }),
	])];

	// 画像の差し替え時だけ検証する。保存済みの値はそのまま引き継げる。
	if (icon_data !== undefined || header_image !== undefined) {
		const currentForImages = await db.getUserById(userId);
		const ownerIdsForImages = await resolveAttachmentOwnerIds(db, userId, { user: currentForImages });
		if (icon_data !== undefined
			&& ((icon_data !== null && typeof icon_data !== 'string')
				|| (normalizeProfileImageValue(icon_data) !== normalizeProfileImageValue(currentForImages?.icon_data)
					&& !isAcceptableProfileImageValue(icon_data, ownerIdsForImages)))) {
			errors.push('アイコンに指定できないファイルです');
		}
		if (header_image !== undefined
			&& ((header_image !== null && typeof header_image !== 'string')
				|| (normalizeProfileImageValue(header_image) !== normalizeProfileImageValue(currentForImages?.header_image)
					&& !isAcceptableProfileImageValue(header_image, ownerIdsForImages)))) {
			errors.push('ヘッダー画像に指定できないファイルです');
		}
	}

	let nextHandleId;
	if (handle_id !== undefined) {
		nextHandleId = normalizeHandleId(handle_id);
		const handleError = validateHandleId(handle_id);
		if (handleError) {
			errors.push(handleError);
		} else if (nextHandleId !== null) {
			const existing = await db.getUserByHandleId(nextHandleId);
			if (existing && Number(existing.id) !== Number(userId)) {
				errors.push('このHandleIDは既に使われています');
			}
		}
	}

	let nextSettings = settings;
	let previousLock = false;
	if (settings !== undefined) {
		const [current, profile] = await Promise.all([db.getUserById(userId), db.getReputationProfile(userId)]);
		previousLock = Boolean(current?.settings?.lock);
		const displayError = validateDisplaySettings(settings, actualRanks(profile));
		if (displayError) errors.push(displayError);
		const settingsObject = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {};
		if (settingsObject.presence_text !== undefined) {
			errors.push(...collectProfileTextErrors(settingsObject.presence_text, 'ステータステキスト', config.limits.presenceTextLength));
		}
		if (settingsObject.presence_status !== undefined && normalizePresenceStatus(settingsObject.presence_status) !== settingsObject.presence_status) {
			errors.push('アクティブステータスの設定が不正です');
		}
		if (settingsObject.ng_words !== undefined) {
			const rawNgWords = Array.isArray(settingsObject.ng_words)
				? settingsObject.ng_words
				: (typeof settingsObject.ng_words === 'string'
					? settingsObject.ng_words.split(/[\n,]+/)
					: null);
			if (!rawNgWords || rawNgWords.some((word) => typeof word !== 'string')) {
				errors.push('NGワードの指定が正しくありません');
			} else if (new Set(rawNgWords.map((word) => word.trim().toLowerCase()).filter(Boolean)).size > MAX_NG_WORDS) {
				errors.push(`NGワードは最大${MAX_NG_WORDS}件までです`);
			}
		}
		if (settingsObject.display_badges === undefined && settingsObject.display_group_badges !== undefined) {
			const badgeError = validateDisplayGroupBadges(settingsObject.display_group_badges);
			if (badgeError) errors.push(badgeError);
		}
		nextSettings = { ...current?.settings, ...settingsObject };
		const selected = settingsObject.display_badges;
		const legacyChange = selected === undefined && settingsObject.display_group_badges !== undefined
			&& Array.isArray(current?.settings?.display_badges);
		if (selected !== undefined || legacyChange) {
			const needGroups = legacyChange || (Array.isArray(selected) && selected.some(id => typeof id === 'string' && id.startsWith('role:group:')));
			const groups = needGroups ? (await fetchSelfBadgeGroups(db, userId)).filter(isBadgeGroup) : [];
			if (Array.isArray(selected) && selected.includes(CONTRIBUTOR_ID)) {
				await attachContributorBadges(db, [current], config);
			}
			const error = legacyChange ? null : validateBadgeSelection(selected, current, groups, db);
			if (error) errors.push(error);
			else if (!errors.length) mergeBadgeSelection(nextSettings, settingsObject, groups);
		}
		if (settingsObject.display_ranks !== undefined) nextSettings.display_ranks = { ...current?.settings?.display_ranks, ...settingsObject.display_ranks };
		// imposter はインポスター管理経路だけで書き換える。プロフィール更新では
		// 自己申告も消去もできないよう、保存済みの値を常に引き継ぐ。
		if (current?.settings?.imposter !== undefined) nextSettings.imposter = current.settings.imposter;
		else delete nextSettings.imposter;
		// 不明なログインの拒否はログイン安全の設定なので、対話セッション以外では書き換えない。
		if (req.user?.tokenType !== 'session') {
			if (current?.settings?.reject_unknown_login !== undefined) nextSettings.reject_unknown_login = current.settings.reject_unknown_login;
			else delete nextSettings.reject_unknown_login;
		}
		// マージで未知キーを積み重ねて保存量を際限なく増やせないよう、
		// 設定全体の大きさに上限を置く。上限を超えた保存済み設定は、
		// 増やさない更新だけを通す。
		const nextSettingsBytes = Buffer.byteLength(JSON.stringify(nextSettings));
		const currentSettingsBytes = Buffer.byteLength(JSON.stringify(current?.settings || {}));
		if (nextSettingsBytes > config.limits.userSettingsBytes && nextSettingsBytes > currentSettingsBytes) {
			errors.push('設定が大きすぎます');
		}
	}
	let nextBlock;
	if (block !== undefined) {
		if (!Array.isArray(block) || block.length > MAX_SCAN) {
			errors.push('ブロック一覧の指定が正しくありません');
		} else {
			nextBlock = normalizeBlockList(block, userId);
			if (nextBlock.length > MAX_BLOCKED_USERS) {
				const current = await db.getUserById(userId);
				const currentLength = normalizeBlockList(current?.block, userId).length;
				// 上限を超えた保存済み一覧は、増やさない更新だけを通す。
				if (nextBlock.length > currentLength) {
					errors.push('ブロックできる人数の上限に達しています。');
				}
			}
		}
	}
	if (errors.length > 0) return res.status(400).json({ error: errors[0], errors });

	let previousBlock = null;
	if (block !== undefined) {
		const current = await db.getUserById(userId);
		previousBlock = normalizeBlockList(current?.block, userId);
	}

	try {
		const updated = await db.updateUserProfile(userId, {
			name,
			me,
			bio,
			header_image: header_image === undefined ? undefined : normalizeProfileImageValue(header_image),
			icon_data: icon_data === undefined ? undefined : normalizeProfileImageValue(icon_data),
			handle_id: nextHandleId,
			settings: nextSettings,
			block: nextBlock,
		});
		if (!updated) {
			return res.status(404).json({ error: 'User not found' });
		}
		invalidateUserBriefCache(userId);
		if (previousBlock) {
			const nextBlock = normalizeBlockList(updated.block, userId);
			const changedTargetIds = [
				...previousBlock.filter((id) => !nextBlock.includes(id)),
				...nextBlock.filter((id) => !previousBlock.includes(id)),
			];
			for (const targetId of changedTargetIds) {
				timelineCacheManager.invalidateRelationshipEntries(userId, targetId);
			}
			if (changedTargetIds.length > 0) {
				revalidateAuthorPostSubscriptions(req, [userId, ...changedTargetIds]);
			}
		}
		if (settings !== undefined && Boolean(updated.settings?.lock) && !previousLock) {
			timelineCacheManager.invalidateAuthorEntries(userId);
			revalidateAuthorPostSubscriptions(req, [userId]);
		}
		timelineCacheManager.updatePostAuthor(userId, {
			name: updated.name,
			me: updated.me || updated.bio || '',
			bio: updated.bio || updated.me || '',
			icon_data: updated.icon_data,
			header_image: updated.header_image,
			...(settings !== undefined ? { settings: updated.settings, reward_badges: updated.reward_badges } : {}),
		});
		res.json({
			user: await serializeUser(db, updated, userId, getPublicUrl(req)),
		});
	} catch (err) {
		console.error('[users] update profile error:', err);
		res.status(500).json({ error: 'プロフィール更新に失敗しました' });
	}
}

router.put({
	path: '/:userId',
	summary: 'ユーザープロフィールの更新',
	auth: 'required',
}, requireAuth, adminActionLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = await resolveUserIdValue(db, req.params.userId);

	if (!req.user.admin) {
		return res.status(403).json({ error: 'Admin access required' });
	}

	if (!Number.isInteger(userId) || userId < 0) {
		return res.status(400).json({ error: 'Invalid user id' });
	}

	const { verify, freeze, admin } = req.body || {};
	const actions = [
		...(verify !== undefined ? [verify ? 'verify_user' : 'unverify_user'] : []),
		...(freeze !== undefined ? [freeze ? 'freeze' : 'unfreeze'] : []),
		...(admin !== undefined ? [admin ? 'grant_admin' : 'revoke_admin'] : []),
	];
	const modLog = require('../services/ModLogService');

	try {
		// 利用制限の変更は trust-moderation と同じく、自分自身と他の管理者を対象にできない。
		if (freeze !== undefined || admin !== undefined) {
			if (Number(userId) === Number(req.user.id)) {
				return res.status(403).json({ error: '自分自身の利用制限は変更できません' });
			}
			const target = await db.getUserById(userId);
			if (target?.admin === true) {
				return res.status(403).json({ error: '他の管理者の利用制限は変更できません' });
			}
		}
		let updated;
		try {
			updated = await db.updateUserProfile(userId, { verify, freeze, admin });
		} catch (error) {
			for (const action of actions) await modLog.record(db, 'admin', req.user.id, action, 'user', userId, 'failure');
			throw error;
		}
		for (const action of actions) await modLog.record(db, 'admin', req.user.id, action, 'user', userId, updated ? 'success' : 'failure');
		if (!updated) {
			return res.status(404).json({ error: 'User not found' });
		}
		if (freeze) {
			req.app.locals.realtime?.closeUser?.(userId, 1012, 'Account frozen');
		}
		invalidateUserBriefCache(userId);
		timelineCacheManager.updatePostAuthor(userId, {
			verify: updated.verify,
			admin: updated.admin,
		});

		res.json({
			user: await serializeUser(db, updated, req.user.id, getPublicUrl(req), {
				includeSearchExclusion: true,
			}),
		});
	} catch (err) {
		console.error('[users] admin update error:', err);
		res.status(500).json({ error: 'ユーザー更新に失敗しました' });
	}
});

module.exports = router;
