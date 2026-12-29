const { isOrdinaryUserId } = require('../utils/userIds');
const { mapWithConcurrency } = require('../utils/boundedAsync');
const {
	hasBlockRelationship,
	findBlockedTargetIds,
	normalizeUserId,
} = require('../utils/blockRelationship');
const { serializeNotification, serializeNotifications } = require('../utils/serialize');
const { isMuting, findMuterIds } = require('../utils/muteRelationship');

const BATCH_CONCURRENCY = 8;

// 切替や招待の繰り返しで同じ知らせを量産できる種類は、同じ相手からの
// 同じ内容を短い間隔では一度だけ届ける。操作自体は従来どおり行われる。
// クライアントが直接作成できる種類（mention／dm_invite／dm_removed／
// dm_host_transfer）も同じ抑制に入れる。
const REPEAT_SUPPRESSED_TYPES = new Set([
	'follow',
	'like',
	'group_invite',
	'group_join_request',
	'mention',
	'dm_invite',
	'dm_removed',
	'dm_host_transfer',
]);
const REPEAT_SUPPRESSION_WINDOW_MS = 10 * 60 * 1000;
const MAX_REPEAT_SUPPRESSION_KEYS = 10000;
const recentRepeatNotifications = new Map();

function claimRepeatNotification(notificationData) {
	const type = String(notificationData?.type || '');
	if (!REPEAT_SUPPRESSED_TYPES.has(type)) return null;
	const recipientId = normalizeUserId(notificationData?.userId);
	const senderId = normalizeUserId(notificationData?.fromUserId);
	if (recipientId == null || senderId == null || recipientId === senderId) return null;
	const target = notificationData?.target
		? `${notificationData.target.kind || ''}:${notificationData.target.id ?? notificationData.target.value ?? ''}`
		: '';
	const key = `${recipientId}|${type}|${senderId}|${target}|${notificationData?.message || ''}`;
	const now = Date.now();
	const previous = recentRepeatNotifications.get(key);
	if (previous && now - previous.at < REPEAT_SUPPRESSION_WINDOW_MS) return false;
	const claim = { key, at: now };
	recentRepeatNotifications.delete(key);
	recentRepeatNotifications.set(key, claim);
	if (recentRepeatNotifications.size > MAX_REPEAT_SUPPRESSION_KEYS) {
		for (const [candidate, { at }] of recentRepeatNotifications) {
			if (recentRepeatNotifications.size <= MAX_REPEAT_SUPPRESSION_KEYS) break;
			if (now - at >= REPEAT_SUPPRESSION_WINDOW_MS) recentRepeatNotifications.delete(candidate);
		}
		while (recentRepeatNotifications.size > MAX_REPEAT_SUPPRESSION_KEYS) {
			recentRepeatNotifications.delete(recentRepeatNotifications.keys().next().value);
		}
	}
	return claim;
}

function releaseRepeatNotification(claim) {
	if (claim && recentRepeatNotifications.get(claim.key) === claim) {
		recentRepeatNotifications.delete(claim.key);
	}
}

// 通知の配信先（リアルタイム接続・Web Push）は起動時に一度だけ設定する。
// これにより通知の作成箇所は配信を意識せず、作成だけを行えばよい。
let deliveryContext = null;

function configureNotificationDelivery({ realtime = null, pushService = null } = {}) {
	deliveryContext = { realtime, pushService };
}

/**
 * 作成済みの通知をリアルタイム配信し、Web Push を送る。
 * createNotificationIfAllowed から自動で呼ばれるため、通常は直接呼ぶ必要はない。
 */
async function publishNotification(db, userId, notification) {
	if (!notification || !deliveryContext) return;
	const recipientId = normalizeUserId(userId ?? notification.userId);
	if (recipientId == null) return;

	let structured;
	try {
		structured = await serializeNotification(db, notification);
	} catch (error) {
		console.warn('[notifications] notification serialization failed:', error.message);
		return;
	}
	if (!structured) return;

	const { realtime, pushService } = deliveryContext;
	if (realtime?.publishNewNotification) {
		try {
			await realtime.publishNewNotification(recipientId, structured, db);
		} catch (error) {
			console.warn('[notifications] realtime delivery failed:', error.message);
		}
	}
	if (pushService?.enabled) {
		void pushService.sendNotificationToUser(recipientId, structured)
			.catch((error) => console.warn('[notifications] push delivery failed:', error.message));
	}
}

/**
 * 送信者と通知先の間にブロック関係がなく、通知先が送信者をミュートしておらず、
 * 検索除外中の送信者を通知先がフォローしている場合に限り通知を作成し、そのまま配信する。
 * fromUserId を持たないシステム通知は従来どおり作成する。
 * bypassBlockCheck は運営からの通知など、ブロック関係に関わらず必ず届ける場合に使う。
 */
async function createNotificationIfAllowed(db, notificationData, { bypassBlockCheck = false } = {}) {
	if (!isOrdinaryUserId(notificationData?.userId)) return null;
	const claim = claimRepeatNotification(notificationData);
	if (claim === false) return null;
	const recipientId = normalizeUserId(notificationData?.userId);
	const senderId = normalizeUserId(notificationData?.fromUserId);
	try {
		if (!bypassBlockCheck && recipientId != null && senderId != null && recipientId !== senderId) {
			const [blocked, muted, sender] = await Promise.all([
				hasBlockRelationship(db, recipientId, senderId),
				isMuting(db, recipientId, senderId).catch(() => false),
				db.getUserById(senderId),
			]);
			if (blocked || muted) {
				return null;
			}

			if (sender?.shadow && !(await db.isFollowing(recipientId, senderId))) {
				return null;
			}
		}
	} catch (error) {
		releaseRepeatNotification(claim);
		throw error;
	}
	const notification = await db.createNotification(notificationData);
	await publishNotification(db, recipientId, notification);
	return notification;
}

/**
 * 作成済みの通知群をまとめてシリアライズして配信する。
 * 送信者ユーザーと対象ポストはバッチ全体で1回だけ読み込む。
 */
async function publishNotifications(db, entries, { fromUsers = null, targetPosts = null } = {}) {
	if (!deliveryContext || !Array.isArray(entries) || entries.length === 0) return;
	const validEntries = entries.filter((entry) => entry?.notification);
	if (validEntries.length === 0) return;
	const notifications = validEntries.map((entry) => entry.notification);

	let structuredList;
	try {
		structuredList = await serializeNotifications(db, notifications, null, { fromUsers, targetPosts });
	} catch (error) {
		console.warn('[notifications] notification serialization failed:', error.message);
		return;
	}

	const { realtime, pushService } = deliveryContext;
	// 未読数は宛先ごとに1往復ずつ取らず、対応するアダプタでは1回でまとめて取る。
	// 対応しないアダプタでは従来どおり宛先ごとの取得に後退する。
	const recipientIds = validEntries.map((entry) => entry.recipientId).filter((id) => id != null);
	const unreadCounts = typeof db?.getUnreadNotificationCounts === 'function'
		? await db.getUnreadNotificationCounts(recipientIds).catch(() => null)
		: null;
	// 宛先ごとに逐次 await すると未読数 COUNT が宛先数に比例する。
	// 宛先が違えば配信順は問わないため、並行度を付けて配信する。
	await mapWithConcurrency(validEntries, BATCH_CONCURRENCY, async (entry, index) => {
		const structured = structuredList[index];
		const recipientId = entry.recipientId;
		if (!structured || recipientId == null) return;
		if (realtime?.publishNewNotification) {
			try {
				const knownUnreadCount = unreadCounts instanceof Map && unreadCounts.has(Number(recipientId))
					? unreadCounts.get(Number(recipientId))
					: undefined;
				await realtime.publishNewNotification(recipientId, structured, db, knownUnreadCount);
			} catch (error) {
				console.warn('[notifications] realtime delivery failed:', error.message);
			}
		}
		if (pushService?.enabled) {
			void pushService.sendNotificationToUser(recipientId, structured)
				.catch((error) => console.warn('[notifications] push delivery failed:', error.message));
		}
	});
}

/**
 * createNotificationIfAllowed のバッチ版。ブロック判定と作成は上限付きの
 * 並行度で行い、配信のシリアライズはバッチ全体で1回にまとめる。
 * 戻り値は入力と同じ並びで、作成されなかった通知は null。
 */
async function createNotificationsIfAllowed(db, notificationDataList, {
	bypassBlockCheck = false,
	concurrency = BATCH_CONCURRENCY,
	fromUsers = null,
	targetPosts = null,
} = {}) {
	const items = Array.isArray(notificationDataList) ? notificationDataList : [];
	if (items.length === 0) return [];
	const pending = new Map();
	items.forEach((item, index) => {
		if (!isOrdinaryUserId(item?.userId)) return;
		const claim = claimRepeatNotification(item);
		if (claim !== false) pending.set(index, claim);
	});
	if (pending.size === 0) return new Array(items.length).fill(null);
	if (!bypassBlockCheck) {
		const indexesBySender = new Map();
		for (const index of pending.keys()) {
			const notificationData = items[index];
			const recipientId = normalizeUserId(notificationData?.userId);
			const senderId = normalizeUserId(notificationData?.fromUserId);
			if (recipientId == null || senderId == null || recipientId === senderId) continue;
			if (!indexesBySender.has(senderId)) indexesBySender.set(senderId, []);
			indexesBySender.get(senderId).push(index);
		}
		try {
			for (const [senderId, indexes] of indexesBySender) {
				const recipientIds = indexes.map((index) => normalizeUserId(items[index]?.userId));
				const [blockedIds, muterIds, sender] = await Promise.all([
					findBlockedTargetIds(db, senderId, recipientIds),
					findMuterIds(db, senderId, recipientIds).catch(() => new Set()),
					db.getUserById(senderId),
				]);
				const shadowBlocked = sender?.shadow
					? await mapWithConcurrency(indexes, concurrency, async (index) => (
						(await db.isFollowing(normalizeUserId(items[index]?.userId), senderId)) ? null : index
					))
					: [];
				for (const [position, index] of indexes.entries()) {
					const recipientId = recipientIds[position];
					if (blockedIds.has(recipientId) || muterIds.has(recipientId)) pending.delete(index);
				}
				for (const index of shadowBlocked) {
					if (index != null) pending.delete(index);
				}
			}
		} catch (error) {
			// 確認済みの配信拒否は pending から除いてある。保存前の失敗分だけ抑制を解除する。
			for (const claim of pending.values()) releaseRepeatNotification(claim);
			throw error;
		}
	}

	let created;
	if (typeof db?.createNotifications === 'function') {
		const pendingIndexes = [...pending.keys()];
		const pendingItems = pendingIndexes.map((index) => items[index]);
		let batchResults = null;
		try {
			batchResults = await db.createNotifications(pendingItems);
		} catch (error) {
			console.warn('[notifications] notification batch creation failed:', error.message);
		}
		const byIndex = new Map();
		pendingIndexes.forEach((index, position) => {
			const notification = Array.isArray(batchResults) ? batchResults[position] : null;
			byIndex.set(index, notification
				? { recipientId: normalizeUserId(items[index]?.userId), notification }
				: null);
		});
		created = items.map((_, index) => (pending.has(index) ? (byIndex.get(index) || null) : null));
	} else {
		created = await mapWithConcurrency(items, concurrency, async (notificationData, index) => {
			if (!pending.has(index)) return null;
			const recipientId = normalizeUserId(notificationData?.userId);
			try {
				const notification = await db.createNotification(notificationData);
				return { recipientId, notification };
			} catch (error) {
				console.warn('[notifications] notification creation failed:', error.message);
				return null;
			}
		});
	}

	await publishNotifications(db, created.filter(Boolean), { fromUsers, targetPosts });
	return created.map((entry) => entry?.notification || null);
}

module.exports = {
	createNotificationIfAllowed,
	createNotificationsIfAllowed,
	publishNotification,
	publishNotifications,
	configureNotificationDelivery,
};
