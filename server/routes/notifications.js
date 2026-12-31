const api = require('../utils/ApiRegistry');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { createRateLimiter } = require('../middleware/rateLimit');
const config = require('../config');
const { NOTIFICATION_TYPES, normalizeTarget, groupNotifications } = require('../utils/notification');
const { checkOwnTenureNotification } = require('../utils/rewardBadgeNotification');
const {
	serializeNotification,
	serializeNotifications,
} = require('../utils/serialize');
const { extractNumericHashtagUserIds } = require('../utils/mentionText');
const { canViewPost } = require('../utils/postVisibility');
const {
	createNotificationIfAllowed,
} = require('../services/NotificationDeliveryService');
const { encodeOpaqueCursor, decodeOpaqueCursor } = require('../utils/signedCursor');

const NOTIFICATION_CURSOR_PREFIX = 'notif1.';

const router = api.createRouter({
	tag: 'notifications',
	basePath: '/notifications',
	description: '通知 API',
});

const notificationLimiter = createRateLimiter(config.rateLimit.notification);

// サーバー側イベントで自動生成される通知タイプ。クライアントからは作成できない。
const SERVER_GENERATED_TYPES = new Set(['post', 'like', 'star', 'follow', 'repost', 'reply', 'login_approval', 'group_invite', 'group_join_request', 'group_announcement', 'dm_call', 'group_call', 'stage_invite', 'badge_earned']);

async function validateClientNotification(db, senderId, recipientId, type, target) {
	if (SERVER_GENERATED_TYPES.has(type)) {
		return { error: 'この通知タイプは送信できません。' };
	}

	// DM の受諾済みメンバー。窓メタにも accepted が入る。
	function acceptedDmMemberIds(dm) {
		const raw = dm?.accepted
			?? (dm?.unread && Object.prototype.hasOwnProperty.call(dm.unread, '_accepted') ? dm.unread._accepted : undefined)
			?? dm?.member;
		if (!Array.isArray(raw)) return [];
		return raw
			.map((member) => (member && typeof member === 'object' ? (member.id ?? member.user_id ?? member.userId) : member))
			.map(Number)
			.filter((id) => Number.isInteger(id) && id >= 0);
	}

	function dmHistoryHas(dm, content) {
		return (dm?.post || []).some((message) => message?.type === 'system'
			&& String(message.content || '') === content);
	}
	if (!target || !['post', 'dm'].includes(target.kind)) {
		return { error: 'この通知タイプには投稿またはDMの対象が必要です。' };
	}

	if (type === 'mention' || type === 'repost') {
		if (target.kind !== 'post') {
			return { error: '投稿通知の対象は投稿を指定してください。' };
		}
		const post = await db.getPostById(target.id);
		if (!post || Number(post.userId) !== Number(senderId)) {
			return { error: '対象の投稿が見つからないか、自分の投稿ではありません。' };
		}
		if (!await canViewPost(db, post, recipientId)) {
			return { error: '対象の投稿が見つからないか、自分の投稿ではありません。' };
		}
		if (type === 'repost') {
			const reposted = typeof db.hasRepostedPost === 'function'
				? await db.hasRepostedPost(senderId, target.id)
				: (db.getReposts ? await db.getReposts(senderId) : []).some((row) => {
					const ref = Number(row.repostOf ?? row.repost_to ?? row.repostTo ?? row.post_id ?? row.postId);
					return ref === Number(target.id);
				});
			if (!reposted) {
				return { error: 'この投稿をリポストした実績がありません。' };
			}
			return null;
		}
		if (type === 'mention') {
			// 投稿時の自動通知と同じ数値列全体を比較する（部分一致させない）。
			const hasAtMention = [...String(post.content || '').matchAll(/@(\d+)/g)]
				.some((match) => Number(match[1]) === Number(recipientId));
			const recipientForHandle = !hasAtMention && typeof db.getUserById === 'function'
				? await db.getUserById(recipientId)
				: null;
			const hasHandleMention = Boolean(recipientForHandle?.handle_id) && [...String(post.content || '').matchAll(/@([A-Za-z0-9._~!$()*,-]{1,32})/g)]
				.some((match) => match[1].toLowerCase() === String(recipientForHandle.handle_id).toLowerCase());
			if (hasHandleMention) return null;
			const hasHashtagMention = !hasAtMention && extractNumericHashtagUserIds(post.content).includes(Number(recipientId))
				&& recipientForHandle;
			if (!hasAtMention && !hasHashtagMention) {
				return { error: '投稿本文にメンションが含まれていません。' };
			}
		}
		return null;
	}

	if (target.kind !== 'dm') {
		return { error: 'この通知タイプにはDMの対象が必要です。' };
	}
	// 検証に要るのはメンバーとホストだけなので、窓メタが使える場合は全履歴を読まない。
	const dm = typeof db.getGroupDmWindowMeta === 'function'
		? (await db.getGroupDmWindowMeta(target.id)) || await db.getGroupDm(target.id)
		: await db.getGroupDm(target.id);
	if (!dm) {
		return { error: 'DMが見つかりません。' };
	}
	const members = (dm.member || []).map(Number);
	const isMember = (id) => members.includes(Number(id));

	if (type === 'dm_invite') {
		if (Number(dm.host_id) !== Number(senderId)) {
			return { error: 'DM招待通知はホストのみ送信できます。' };
		}
		if (!isMember(recipientId) || acceptedDmMemberIds(dm).includes(Number(recipientId))) {
			return { error: 'DM招待通知は招待待ちのメンバーにのみ送信できます。' };
		}
		return null;
	}
	if (type === 'dm_removed') {
		if (Number(dm.host_id) !== Number(senderId) || isMember(recipientId)) {
			return { error: 'DM退会通知はホストが退会メンバーにのみ送信できます。' };
		}
		const history = typeof db.getGroupDm === 'function' ? await db.getGroupDm(target.id) : null;
		const joined = dmHistoryHas(history, `@${recipientId}が参加しました`);
		const left = dmHistoryHas(history, `@${recipientId}が退出しました`);
		const kicked = (history?.post || []).some((message) => message?.type === 'system'
			&& String(message.content || '').endsWith(`が@${recipientId}を退出させました`));
		if (!joined && !left && !kicked) {
			return { error: 'DM退会通知は参加したことのあるメンバーにのみ送信できます。' };
		}
		return null;
	}
	if (type === 'dm_host_transfer') {
		if (Number(dm.host_id) !== Number(recipientId) || !isMember(senderId)) {
			return { error: '権限譲渡通知は新しいホストにのみ送信できます。' };
		}
		const history = typeof db.getGroupDm === 'function' ? await db.getGroupDm(target.id) : null;
		if (!dmHistoryHas(history, `@${senderId}がホスト権限を@${recipientId}に委譲しました`)) {
			return { error: '権限譲渡の記録がありません。' };
		}
		return null;
	}

	return { error: 'この通知タイプは送信できません。' };
}

function getDbAdapter(req) {
	return req.app.locals.dbAdapter;
}

async function publishNotificationUnreadCount(req, userId, knownUnreadCount = null) {
	const realtime = req.app.locals.realtime;
	if (!realtime) return;
	try {
		await realtime.publishNotificationUnreadCount(userId, getDbAdapter(req), knownUnreadCount);
	} catch (error) {
		console.warn('[notifications] unread realtime delivery failed:', error.message);
	}
}

router.post({
	path: '/',
	summary: '通知の新規作成・送信',
	auth: 'required',
}, requireAuth, notificationLimiter, async (req, res) => {
	const db = getDbAdapter(req);
	const senderId = req.user.id;

	const { recipient_id, type, target } = req.body || {};
	const recipientId = parseInt(recipient_id, 10);

	if (!Number.isInteger(recipientId) || recipientId <= 0) {
		return res.status(400).json({ error: 'recipient_id must be a positive integer' });
	}
	if (!NOTIFICATION_TYPES.has(type)) {
		return res.status(400).json({ error: `Invalid notification type: ${type}` });
	}

	if (type === 'badge_earned') return res.status(403).json({ error: 'この通知タイプは送信できません。' });
	const normalizedTarget = normalizeTarget(target);
	if (!(req.user.admin && type === 'admin_notice')) {
		const validation = await validateClientNotification(db, senderId, recipientId, type, normalizedTarget);
		if (validation?.error) {
			return res.status(403).json({ error: validation.error });
		}
	}

	try {
		const notification = await createNotificationIfAllowed(db, {
			userId: recipientId,
			type,
			fromUserId: senderId,
			target: normalizedTarget,
		});
		if (!notification) {
			return res.json({ success: true, notification: null });
		}
		res.json({ success: true, notification: await serializeNotification(db, notification) });
	} catch (err) {
		console.error('[notifications] create error:', err);
		res.status(500).json({ error: '通知の作成に失敗しました' });
	}
});

router.get({
	path: '/',
	summary: '通知一覧の取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;
	const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 50, 100));
	const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor.trim() : null;
	const offset = !rawCursor ? (parseInt(req.query.offset, 10) || 0) : 0;
	const rawSince = req.query.since ? new Date(req.query.since) : null;
	const since = rawSince && !Number.isNaN(rawSince.getTime()) ? rawSince : null;
	let cursor = null;
	if (rawCursor) {
		const decoded = decodeOpaqueCursor(NOTIFICATION_CURSOR_PREFIX, rawCursor);
		const cursorId = Number(decoded?.i);
		const cursorCreatedAt = decoded?.c ? new Date(decoded.c) : null;
		if (!decoded || !Number.isInteger(cursorId) || cursorId <= 0
			|| !cursorCreatedAt || Number.isNaN(cursorCreatedAt.getTime())) {
			return res.status(400).json({ error: 'Invalid cursor' });
		}
		if (!db.supportsNotificationCursor) {
			return res.status(400).json({ error: 'カーソルによる取得はこのデータベース構成では利用できません' });
		}
		cursor = { createdAt: cursorCreatedAt.toISOString(), id: cursorId };
	}

	const filters = {};
	if (req.query.types != null && String(req.query.types).trim() !== '') {
		const types = [...new Set(String(req.query.types).split(',').map((type) => type.trim()).filter(Boolean))];
		const invalidType = types.find((type) => !NOTIFICATION_TYPES.has(type));
		if (!types.length || invalidType) {
			return res.status(400).json({ error: `Invalid notification type: ${invalidType ?? ''}` });
		}
		filters.types = types;
	}
	if (req.query.from_user_ids != null && String(req.query.from_user_ids).trim() !== '') {
		const fromUserIds = [...new Set(String(req.query.from_user_ids).split(',').map((id) => Number(id.trim())))];
		if (!fromUserIds.length || fromUserIds.length > 1000 || fromUserIds.some((id) => !Number.isInteger(id) || id <= 0)) {
			return res.status(400).json({ error: 'Invalid from_user_ids' });
		}
		filters.fromUserIds = fromUserIds;
	}
	if (cursor) filters.cursor = cursor;
	if (since) filters.since = since.toISOString();

	try {
		if (req.user.tokenType === 'session' && !cursor && offset === 0) {
			await checkOwnTenureNotification(db, req.user.visibilityUser)
				.catch(err => console.error('[notifications] badge check failed:', err.message));
		}
		// 番兵を1件多く取り、続きの有無と次ページのカーソルを返す。
		// offset 経路の初回からカーソルが取れるため、続きはカーソルで辿れる。
		const rawNotifications = await db.getNotifications(userId, limit + 1, offset, filters);
		const hasMore = rawNotifications.length > limit;
		let notifications = rawNotifications.slice(0, limit);

		// since に対応していない取得元があっても、ここで同じ境界で絞る。
		if (since) {
			notifications = notifications.filter(n => new Date(n.created_at || n.createdAt) > since);
		}

		const allRead = !hasMore && offset === 0 && Object.keys(filters).length === 0
			&& rawNotifications.every((notification) => notification.read === true);
		const [serializedNotifications, unreadCount] = await Promise.all([
			serializeNotifications(
				db, req.query.grouped === 'true' ? groupNotifications(notifications, userId) : notifications,
				null, { viewerId: userId, knownViewer: req.user.visibilityUser },
			),
			allRead ? 0 : db.getUnreadNotificationCount(userId),
		]);

		// 再開位置は返した末尾の通知に置く。since で末尾が落ちた場合は
		// 取得済みの末尾を置き、次ページで since の境界を越えて終わる。
		const cursorSource = notifications.length > 0
			? notifications[notifications.length - 1]
			: (hasMore ? rawNotifications[rawNotifications.length - 1] : null);
		let nextCursor = null;
		if (hasMore && cursorSource) {
			const cursorCreatedAt = new Date(cursorSource.created_at || cursorSource.createdAt);
			if (!Number.isNaN(cursorCreatedAt.getTime()) && Number.isInteger(Number(cursorSource.id))) {
				nextCursor = encodeOpaqueCursor(NOTIFICATION_CURSOR_PREFIX, {
					c: cursorCreatedAt.toISOString(),
					i: Number(cursorSource.id),
				});
			}
		}
		res.json({
			notifications: serializedNotifications.filter(Boolean),
			notification_unread_count: unreadCount,
			has_more: hasMore,
			next_cursor: nextCursor,
		});
	} catch (err) {
		console.error('[notifications] list error:', err);
		res.status(500).json({ error: '通知の取得に失敗しました' });
	}
});

router.get({
	path: '/unread',
	summary: '未読通知件数の取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;

	try {
		const count = await db.getUnreadNotificationCount(userId);
		res.json({ unread_count: count });
	} catch (err) {
		console.error('[notifications] unread error:', err);
		res.status(500).json({ error: '未読数の取得に失敗しました' });
	}
});

router.put({
	path: '/:id/read',
	summary: '個別通知の既読化',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const notificationId = parseInt(req.params.id, 10);
	const userId = req.user.id;

	if (!Number.isInteger(notificationId)) {
		return res.status(400).json({ error: 'Invalid notification id' });
	}

	try {
		const notification = await db.getNotificationById
			? await db.getNotificationById(notificationId)
			: null;
		if (!notification) return res.status(404).json({ error: 'Notification not found' });
		if (Number(notification.userId ?? notification.user_id) !== Number(userId)) {
			return res.status(404).json({ error: 'Notification not found' });
		}
		await db.markNotificationAsRead(notificationId);
		const unreadCount = await db.getUnreadNotificationCount(userId);
		await publishNotificationUnreadCount(req, userId, unreadCount);
		res.json({ success: true, notification_unread_count: unreadCount });
	} catch (err) {
		console.error('[notifications] mark read error:', err);
		res.status(500).json({ error: '既読処理に失敗しました' });
	}
});

router.put({
	path: '/:id/clicked',
	summary: '個別通知のクリック済みマーク',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const notificationId = parseInt(req.params.id, 10);
	const userId = req.user.id;

	if (!Number.isInteger(notificationId)) {
		return res.status(400).json({ error: 'Invalid notification id' });
	}

	try {
		const notification = await db.getNotificationById
			? await db.getNotificationById(notificationId)
			: null;
		if (!notification) return res.status(404).json({ error: 'Notification not found' });
		if (Number(notification.userId ?? notification.user_id) !== Number(userId)) {
			return res.status(404).json({ error: 'Notification not found' });
		}
		await db.markNotificationAsReadAndClicked(notificationId);
		const unreadCount = await db.getUnreadNotificationCount(userId);
		await publishNotificationUnreadCount(req, userId, unreadCount);
		res.json({ success: true, read: true, clicked: true, notification_unread_count: unreadCount });
	} catch (err) {
		console.error('[notifications] mark clicked error:', err);
		res.status(500).json({ error: 'クリック状態の更新に失敗しました' });
	}
});

router.delete({
	path: '/:id',
	summary: '個別通知の削除',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const notificationId = parseInt(req.params.id, 10);
	const userId = req.user.id;

	if (!Number.isInteger(notificationId)) {
		return res.status(400).json({ error: 'Invalid notification id' });
	}

	try {
		const notification = await db.getNotificationById
			? await db.getNotificationById(notificationId)
			: null;
		if (!notification) {
			return res.status(404).json({ error: 'Notification not found' });
		}
		if (Number(notification.userId ?? notification.user_id) !== Number(userId)) {
			return res.status(404).json({ error: 'Notification not found' });
		}
		await db.deleteNotification(notificationId);
		await publishNotificationUnreadCount(req, userId);
		res.json({ success: true });
	} catch (err) {
		console.error('[notifications] delete error:', err);
		res.status(500).json({ error: '通知の削除に失敗しました' });
	}
});

router.put({
	path: '/read-group',
	summary: 'グループ内の通知を既読にする',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;
	const ids = req.body?.notification_ids;
	if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100
		|| ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
		return res.status(400).json({ error: 'Invalid notification_ids' });
	}
	try {
		await db.markNotificationsAsReadByIds(userId, [...new Set(ids)]);
		const unreadCount = await db.getUnreadNotificationCount(userId);
		await publishNotificationUnreadCount(req, userId, unreadCount);
		res.json({ success: true, notification_unread_count: unreadCount });
	} catch (err) {
		console.error('[notifications] mark group read error:', err);
		res.status(500).json({ error: '既読処理に失敗しました' });
	}
});

router.put({
	path: '/read-by-post',
	summary: 'ポストに紐づく通知の既読化',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;
	const postId = parseInt(req.body?.post_id, 10);

	if (!Number.isInteger(postId) || postId <= 0) {
		return res.status(400).json({ error: 'Invalid post_id' });
	}

	try {
		if (typeof db.markNotificationsAsReadByPostId === 'function') {
			await db.markNotificationsAsReadByPostId(userId, postId);
		}
		const unreadCount = await db.getUnreadNotificationCount(userId);
		await publishNotificationUnreadCount(req, userId, unreadCount);
		res.json({ success: true, notification_unread_count: unreadCount });
	} catch (err) {
		console.error('[notifications] mark read by post error:', err);
		res.status(500).json({ error: '既読処理に失敗しました' });
	}
});

router.put({
	path: '/read-all',
	summary: 'すべての通知の一括既読化',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;

	try {
		await db.markAllNotificationsAsRead(userId);
		const unreadCount = await db.getUnreadNotificationCount(userId);
		await publishNotificationUnreadCount(req, userId, unreadCount);
		res.json({ success: true, notification_unread_count: unreadCount });
	} catch (err) {
		console.error('[notifications] mark all read error:', err);
		res.status(500).json({ error: '未読数のリセットに失敗しました' });
	}
});

router.put({
	path: '/click-all',
	summary: 'すべての通知の一括クリック済み化',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = getDbAdapter(req);
	const userId = req.user.id;

	try {
		await db.markAllNotificationsAsClicked(userId);
		const unreadCount = await db.getUnreadNotificationCount(userId);
		await publishNotificationUnreadCount(req, userId, unreadCount);
		res.json({ success: true, notification_unread_count: unreadCount });
	} catch (err) {
		console.error('[notifications] mark all clicked error:', err);
		res.status(500).json({ error: '一括クリック済み処理に失敗しました' });
	}
});

module.exports = router;
