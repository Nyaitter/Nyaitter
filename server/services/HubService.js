const { createKeyedLock } = require('../utils/keyedLock');
const { findBlockedTargetIds } = require('../utils/blockRelationship');

// 凍結・検索除外の作者、閲覧者とブロック関係にある作者の記録は、
// 作者本人以外には見せない。
async function filterVisibleHubRecords(db, records, viewerId) {
	const list = (records || []).filter(Boolean);
	if (list.length === 0) return [];
	const viewer = viewerId != null ? Number(viewerId) : null;
	const ownerIds = [...new Set(list.map((record) => Number(record.ownerId))
		.filter((id) => Number.isSafeInteger(id) && id > 0))];
	const others = ownerIds.filter((id) => id !== viewer);
	let ownersById = new Map();
	if (others.length > 0) {
		const users = typeof db.getUsersByIds === 'function'
			? await db.getUsersByIds(others).catch(() => [])
			: await Promise.all(others.map((id) => db.getUserById(id).catch(() => null)));
		ownersById = new Map((users || []).filter(Boolean).map((user) => [Number(user.id), user]));
	}
	let blockedIds = new Set();
	if (viewer != null && others.length > 0) {
		blockedIds = await findBlockedTargetIds(db, viewer, others).catch(() => new Set());
	}
	return list.filter((record) => {
		const ownerId = Number(record.ownerId);
		if (viewer != null && ownerId === viewer) return true;
		const owner = ownersById.get(ownerId);
		if (!owner) return true;
		if (owner.freeze || owner.shadow) return false;
		if (blockedIds.has(ownerId)) return false;
		return true;
	});
}

async function isHubRecordVisibleToViewer(db, record, viewerId) {
	if (!record) return false;
	return (await filterVisibleHubRecords(db, [record], viewerId)).length > 0;
}

// 記録全体の読み替えで更新するため、いいね・編集・削除を対象単位で
// 直列化し、同時操作で片方の変更が消えないようにする。
const runHubItemSerialized = createKeyedLock();

const SET_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
const EMOJI_FORMAT_CONTENT_TYPES = {
	svg: 'image/svg+xml',
	webp: 'image/webp',
	png: 'image/png',
	gif: 'image/gif',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
};

function publicEmojiSet(set, viewerId) {
	return {
		id: set.id,
		name: set.name,
		summary: set.summary,
		owner: { id: set.ownerId, name: set.ownerName },
		creditSuffix: set.creditSuffix || '',
		createdAt: set.createdAt,
		likes: Array.isArray(set.likedBy) ? set.likedBy.length : 0,
		liked: Number.isInteger(viewerId) ? (set.likedBy || []).includes(viewerId) : false,
		emojis: (set.emojis || []).map((emoji) => ({
			id: emoji.id,
			name: emoji.name || emoji.id,
			format: emoji.format,
		})),
	};
}

function publicTheme(theme, viewerId) {
	return {
		id: theme.id,
		name: theme.name,
		summary: theme.summary,
		owner: { id: theme.ownerId, name: theme.ownerName },
		creditSuffix: theme.creditSuffix || '',
		createdAt: theme.createdAt,
		likes: Array.isArray(theme.likedBy) ? theme.likedBy.length : 0,
		liked: Number.isInteger(viewerId) ? (theme.likedBy || []).includes(viewerId) : false,
		colors: theme.colors,
	};
}

async function listEmojiSets(db, { sort, query, viewerId, ownerId, likedById, limit, offset } = {}) {
	const { items, hasMore } = await db.getHubEmojiSets({ ownerId, likedById, query, sort, limit, offset });
	const visible = await filterVisibleHubRecords(db, items, viewerId);
	return { items: visible.map((set) => publicEmojiSet(set, viewerId)), hasMore };
}

async function getEmojiSetsByIds(db, ids, viewerId) {
	const chunks = [];
	for (let offset = 0; offset < ids.length; offset += 200) {
		const chunk = ids.slice(offset, offset + 200);
		chunks.push(typeof db.getHubEmojiSetsByIds === 'function'
			? db.getHubEmojiSetsByIds(chunk)
			: Promise.all(chunk.map((id) => db.getHubEmojiSet(id))));
	}
	const records = (await Promise.all(chunks)).flat();
	const byId = new Map(records.filter(Boolean).map((set) => [set.id, set]));
	const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
	const visible = await filterVisibleHubRecords(db, ordered, viewerId);
	return visible.map((set) => publicEmojiSet(set, viewerId));
}

async function getEmojiSet(db, setId) {
	return db.getHubEmojiSet(setId);
}

// 作成総量の上限。確認は上限位置の1件だけを引いて行い、
// 確認から作成までを所有者単位で直列化して同時作成で超えないようにする。
const MAX_HUB_ITEMS_PER_USER = 200;
const runHubCreateSerialized = createKeyedLock();

async function hasReachedOwnerLimit(db, list, ownerId) {
	const { items } = await list(db, {
		ownerId,
		limit: 1,
		offset: MAX_HUB_ITEMS_PER_USER - 1,
	});
	return items.length > 0;
}

async function createEmojiSet(db, record) {
	return runHubCreateSerialized(`emoji-set:${record.ownerId}`, async () => {
		if (await hasReachedOwnerLimit(db, listEmojiSets, record.ownerId)) return null;
		await db.createHubEmojiSet(record);
		return record;
	});
}

async function updateHubItem(db, kind, record) {
	return runHubItemSerialized(`${kind}:${record.id}`, async () => {
		const current = kind === 'emoji-set'
			? await db.getHubEmojiSet(record.id)
			: await db.getHubTheme(record.id);
		if (!current) return null;
		// いいねと所有情報は編集対象ではないため、読み直した現在の値を保つ。
		const merged = {
			...record,
			ownerId: current.ownerId,
			ownerName: current.ownerName,
			createdAt: current.createdAt,
			likedBy: current.likedBy,
		};
		const updated = kind === 'emoji-set'
			? await db.updateHubEmojiSet(merged)
			: await db.updateHubTheme(merged);
		return updated ? merged : null;
	});
}

async function updateEmojiSet(db, record) {
	return updateHubItem(db, 'emoji-set', record);
}

async function deleteEmojiSet(db, setId) {
	return runHubItemSerialized(`emoji-set:${setId}`, () => db.deleteHubEmojiSet(setId));
}

async function findEmoji(db, setId, emojiId) {
	const set = await db.getHubEmojiSet(setId);
	if (!set) return null;
	const emoji = (set.emojis || []).find((entry) => entry.id === emojiId);
	return emoji ? { set, emoji } : null;
}

async function toggleLike(getOne, update, id, userId) {
	const item = await getOne(id);
	if (!item) return null;
	if (!Array.isArray(item.likedBy)) item.likedBy = [];
	const index = item.likedBy.indexOf(userId);
	if (index >= 0) item.likedBy.splice(index, 1);
	else item.likedBy.push(userId);
	await update(item);
	return item;
}

async function listThemes(db, { sort, query, viewerId, ownerId, likedById, limit, offset } = {}) {
	const { items, hasMore } = await db.getHubThemes({ ownerId, likedById, query, sort, limit, offset });
	const visible = await filterVisibleHubRecords(db, items, viewerId);
	return { items: visible.map((theme) => publicTheme(theme, viewerId)), hasMore };
}

async function getTheme(db, themeId) {
	return db.getHubTheme(themeId);
}

async function createTheme(db, record) {
	return runHubCreateSerialized(`theme:${record.ownerId}`, async () => {
		if (await hasReachedOwnerLimit(db, listThemes, record.ownerId)) return null;
		await db.createHubTheme(record);
		return record;
	});
}

async function updateTheme(db, record) {
	return updateHubItem(db, 'theme', record);
}

async function deleteTheme(db, themeId) {
	return runHubItemSerialized(`theme:${themeId}`, () => db.deleteHubTheme(themeId));
}

const MAX_POCKET_ADD_IDS = 1000;
const MAX_POCKET_SETS = 1000;
const runPocketAddSerialized = createKeyedLock();

const { collectUnique } = require('../utils/boundedUniqueList');

function normalizePocketSetIds(ids) {
	return collectUnique(
		Array.isArray(ids) ? ids : [],
		(id) => (typeof id === 'string' && SET_ID_PATTERN.test(id) ? id : null),
		MAX_POCKET_ADD_IDS,
	);
}

async function getPocketSetIds(db, userId) {
	return db.getHubPocketSetIds(userId);
}

async function addPocketSets(db, userId, ids) {
	const setIds = normalizePocketSetIds(ids);
	if (!setIds) return null;
	// 1回分の上限だけでは繰り返し追加で総量が際限なく増えるため、
	// ユーザー単位で直列化して総量の上限も確認する。
	return runPocketAddSerialized(String(userId), async () => {
		const current = await db.getHubPocketSetIds(userId);
		const union = new Set([...current, ...setIds]);
		if (union.size > MAX_POCKET_SETS) return null;
		return db.addHubPocketSets(userId, setIds);
	});
}

async function removePocketSet(db, userId, setId) {
	return runPocketAddSerialized(String(userId), () => db.removeHubPocketSet(userId, setId));
}

async function listPocketEmojiSets(db, userId, { sort, query, limit, offset } = {}) {
	const { items, hasMore } = await db.getHubPocketEmojiSets(userId, { sort, query, limit, offset });
	return { items: items.map((set) => publicEmojiSet(set, userId)), hasMore };
}

module.exports = {
	MAX_POCKET_ADD_IDS,
	MAX_POCKET_SETS,
	MAX_HUB_ITEMS_PER_USER,
	getPocketSetIds,
	addPocketSets,
	removePocketSet,
	listPocketEmojiSets,
	SET_ID_PATTERN,
	EMOJI_FORMAT_CONTENT_TYPES,
	listEmojiSets,
	getEmojiSetsByIds,
	getEmojiSet,
	filterVisibleHubRecords,
	isHubRecordVisibleToViewer,
	createEmojiSet,
	updateEmojiSet,
	deleteEmojiSet,
	findEmoji,
	listThemes,
	getTheme,
	createTheme,
	updateTheme,
	deleteTheme,
	toggleEmojiSetLike: (db, setId, userId) => runHubItemSerialized(`emoji-set:${setId}`, () => toggleLike(
		(id) => db.getHubEmojiSet(id),
		(record) => db.updateHubEmojiSet(record),
		setId,
		userId,
	)),
	toggleThemeLike: (db, themeId, userId) => runHubItemSerialized(`theme:${themeId}`, () => toggleLike(
		(id) => db.getHubTheme(id),
		(record) => db.updateHubTheme(record),
		themeId,
		userId,
	)),
	publicEmojiSet,
	publicTheme,
};
