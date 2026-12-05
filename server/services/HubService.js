const SET_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
const EMOJI_FORMAT_CONTENT_TYPES = {
	svg: 'image/svg+xml',
	webp: 'image/webp',
	png: 'image/png',
	gif: 'image/gif',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
};

function recommendedScore(item) {
	const ageMs = Date.now() - Number(item.createdAt || 0);
	const recencyBonus = ageMs < 7 * 24 * 60 * 60 * 1000 ? 3 : ageMs < 30 * 24 * 60 * 60 * 1000 ? 1 : 0;
	return (Array.isArray(item.likedBy) ? item.likedBy.length : 0) + recencyBonus;
}

function sortItems(items, sort) {
	const list = [...items];
	if (sort === 'popular') {
		list.sort((a, b) => (b.likedBy?.length || 0) - (a.likedBy?.length || 0) || b.createdAt - a.createdAt);
	} else if (sort === 'latest') {
		list.sort((a, b) => b.createdAt - a.createdAt);
	} else {
		list.sort((a, b) => recommendedScore(b) - recommendedScore(a) || b.createdAt - a.createdAt);
	}
	return list;
}

function matchesQuery(item, query) {
	if (!query) return true;
	const needle = String(query).toLowerCase();
	return [item.name, item.summary, item.ownerName]
		.some((value) => String(value || '').toLowerCase().includes(needle));
}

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

async function listEmojiSets(db, { sort, query, viewerId, ownerId, likedById } = {}) {
	const sets = await db.getHubEmojiSets();
	return sortItems(sets.filter((set) => matchesQuery(set, query)
		&& (ownerId == null || set.ownerId === ownerId)
		&& (likedById == null || (set.likedBy || []).includes(likedById))), sort)
		.map((set) => publicEmojiSet(set, viewerId));
}

async function getEmojiSetsByIds(db, ids, viewerId) {
	const sets = [];
	for (const id of ids) {
		const set = await db.getHubEmojiSet(id);
		if (set) sets.push(publicEmojiSet(set, viewerId));
	}
	return sets;
}

async function getEmojiSet(db, setId) {
	return db.getHubEmojiSet(setId);
}

async function createEmojiSet(db, record) {
	await db.createHubEmojiSet(record);
	return record;
}

async function updateEmojiSet(db, record) {
	await db.updateHubEmojiSet(record);
	return record;
}

async function deleteEmojiSet(db, setId) {
	await db.deleteHubEmojiSet(setId);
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

async function listThemes(db, { sort, query, viewerId, ownerId, likedById } = {}) {
	const themes = await db.getHubThemes();
	return sortItems(themes.filter((theme) => matchesQuery(theme, query)
		&& (ownerId == null || theme.ownerId === ownerId)
		&& (likedById == null || (theme.likedBy || []).includes(likedById))), sort)
		.map((theme) => publicTheme(theme, viewerId));
}

async function getTheme(db, themeId) {
	return db.getHubTheme(themeId);
}

async function createTheme(db, record) {
	await db.createHubTheme(record);
	return record;
}

async function updateTheme(db, record) {
	await db.updateHubTheme(record);
	return record;
}

async function deleteTheme(db, themeId) {
	await db.deleteHubTheme(themeId);
}

module.exports = {
	SET_ID_PATTERN,
	EMOJI_FORMAT_CONTENT_TYPES,
	listEmojiSets,
	getEmojiSetsByIds,
	getEmojiSet,
	createEmojiSet,
	updateEmojiSet,
	deleteEmojiSet,
	findEmoji,
	listThemes,
	getTheme,
	createTheme,
	updateTheme,
	deleteTheme,
	toggleEmojiSetLike: (db, setId, userId) => toggleLike(
		(id) => db.getHubEmojiSet(id),
		(record) => db.updateHubEmojiSet(record),
		setId,
		userId,
	),
	toggleThemeLike: (db, themeId, userId) => toggleLike(
		(id) => db.getHubTheme(id),
		(record) => db.updateHubTheme(record),
		themeId,
		userId,
	),
	publicEmojiSet,
	publicTheme,
};
