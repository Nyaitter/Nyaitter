const {
	hasBlockRelationship,
	findBlockedTargetIds,
	normalizeUserId,
} = require('../utils/blockRelationship');
const { serializeNotification, serializeNotifications } = require('../utils/serialize');
const { isMuting, findMuterIds } = require('../utils/muteRelationship');

const BATCH_CONCURRENCY = 8;

async function mapWithConcurrency(items, limit, fn) {
	const results = new Array(items.length);
	let nextIndex = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (nextIndex < items.length) {
			const index = nextIndex;
			nextIndex += 1;
			results[index] = await fn(items[index], index);
		}
	});
	await Promise.all(workers);
	return results;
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
	const recipientId = normalizeUserId(notificationData?.userId);
	const senderId = normalizeUserId(notificationData?.fromUserId);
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
	for (let index = 0; index < validEntries.length; index += 1) {
		const structured = structuredList[index];
		const recipientId = validEntries[index].recipientId;
		if (!structured || recipientId == null) continue;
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
	const senderCache = new Map();
	const getSender = (senderId) => {
		if (!senderCache.has(senderId)) senderCache.set(senderId, db.getUserById(senderId));
		return senderCache.get(senderId);
	};

	// ブロック判定は送信者ごとにまとめ、対象ユーザー群を1回で取得する。
	const eligibleIndexes = new Set(items.map((_, index) => index));
	if (!bypassBlockCheck) {
		const indexesBySender = new Map();
		items.forEach((notificationData, index) => {
			const recipientId = normalizeUserId(notificationData?.userId);
			const senderId = normalizeUserId(notificationData?.fromUserId);
			if (recipientId == null || senderId == null || recipientId === senderId) return;
			if (!indexesBySender.has(senderId)) indexesBySender.set(senderId, []);
			indexesBySender.get(senderId).push(index);
		});
		for (const [senderId, indexes] of indexesBySender) {
			const recipientIds = indexes.map((index) => normalizeUserId(items[index]?.userId));
			const [blockedIds, muterIds, sender] = await Promise.all([
				findBlockedTargetIds(db, senderId, recipientIds),
				findMuterIds(db, senderId, recipientIds).catch(() => new Set()),
				getSender(senderId),
			]);
			const shadowBlocked = sender?.shadow
				? await mapWithConcurrency(indexes, concurrency, async (index) => (
					(await db.isFollowing(normalizeUserId(items[index]?.userId), senderId)) ? null : index
				))
				: [];
			for (const index of indexes) {
				const recipientId = normalizeUserId(items[index]?.userId);
				if (blockedIds.has(recipientId) || muterIds.has(recipientId)) eligibleIndexes.delete(index);
			}
			for (const index of shadowBlocked) {
				if (index != null) eligibleIndexes.delete(index);
			}
		}
	}

	const created = await mapWithConcurrency(items, concurrency, async (notificationData, index) => {
		if (!eligibleIndexes.has(index)) return null;
		const recipientId = normalizeUserId(notificationData?.userId);
		try {
			const notification = await db.createNotification(notificationData);
			return { recipientId, notification };
		} catch (error) {
			console.warn('[notifications] notification creation failed:', error.message);
			return null;
		}
	});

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
