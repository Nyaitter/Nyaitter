const api = require('../utils/ApiRegistry');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { isOwnedAttachmentKey } = require('../adapters/storage/safeStoragePath');
const hub = require('../services/HubService');

const router = api.createRouter({
	tag: 'hub',
	basePath: '/hub',
	description: 'NyaitterHub API',
});

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const THEME_COLOR_KEYS = [
	'primary_color',
	'primary_hover_color',
	'light_primary_color',
	'dark_light_primary_color',
	'light_background_color',
	'light_surface_color',
	'dark_background_color',
	'dark_surface_color',
];
const THEME_COLOR_DEFAULTS = {
	primary_color: '#ff9900',
	primary_hover_color: '#e88b00',
	light_primary_color: '#ffebcc',
	dark_light_primary_color: '#8f5600',
	light_background_color: '#f9f9f9',
	light_surface_color: '#ffffff',
	dark_background_color: '#18191d',
	dark_surface_color: '#1c1d21',
};
const EMOJI_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

function cleanText(value, maxLength) {
	return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

async function ownerName(req) {
	const user = await req.app.locals.dbAdapter.getUserById(req.user.id);
	return user?.name || '';
}

router.get({
	path: '/emoji-sets',
	summary: 'CustomEmojiセット一覧の取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const sets = await hub.listEmojiSets(req.app.locals.dbAdapter, {
		sort: req.query.sort,
		query: cleanText(req.query.q, 100),
		viewerId: req.user?.id,
	});
	res.json({ sets });
});

router.get({
	path: '/emoji-sets/:setId',
	summary: 'CustomEmojiセットの取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const set = await hub.getEmojiSet(req.app.locals.dbAdapter, req.params.setId);
	if (!set) return res.status(404).json({ error: 'セットが見つかりません' });
	res.json({ set: hub.publicEmojiSet(set, req.user?.id) });
});

router.post({
	path: '/emoji-sets',
	summary: 'CustomEmojiセットの作成',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = req.app.locals.dbAdapter;
	const body = req.body || {};
	const id = cleanText(body.id, 40);
	if (!hub.SET_ID_PATTERN.test(id)) {
		return res.status(400).json({ error: 'セットIDは半角英数字とハイフン、アンダースコアで40文字以内にしてください' });
	}
	if (await hub.getEmojiSet(db, id)) {
		return res.status(409).json({ error: 'このセットIDは既に使われています' });
	}
	const name = cleanText(body.name, 50);
	if (!name) return res.status(400).json({ error: '名前を入力してください' });
	if (!Array.isArray(body.emojis) || body.emojis.length === 0 || body.emojis.length > 100) {
		return res.status(400).json({ error: '絵文字を1つ以上選んでください' });
	}
	const seen = new Set();
	const emojis = [];
	for (const entry of body.emojis) {
		const emojiId = cleanText(entry?.id, 40);
		if (!EMOJI_ID_PATTERN.test(emojiId)) {
			return res.status(400).json({ error: '絵文字IDは半角英数字とハイフン、アンダースコアで40文字以内にしてください' });
		}
		if (seen.has(emojiId)) {
			return res.status(400).json({ error: '絵文字IDが重複しています' });
		}
		seen.add(emojiId);
		const key = typeof entry?.key === 'string' ? entry.key : '';
		if (!isOwnedAttachmentKey(key, req.user.id)) {
			return res.status(403).json({ error: '自分のファイルだけを登録できます' });
		}
		const format = String(entry?.format || '').toLowerCase();
		if (!hub.EMOJI_FORMAT_CONTENT_TYPES[format]) {
			return res.status(400).json({ error: '対応していない画像形式です' });
		}
		emojis.push({ id: emojiId, name: cleanText(entry?.name, 50) || emojiId, key, format });
	}
	const record = await hub.createEmojiSet(db, {
		id,
		name,
		summary: cleanText(body.summary, 200),
		ownerId: req.user.id,
		ownerName: await ownerName(req),
		creditSuffix: cleanText(body.creditSuffix, 100),
		createdAt: Date.now(),
		likedBy: [],
		emojis,
	});
	res.status(201).json({ set: hub.publicEmojiSet(record, req.user.id) });
});

router.post({
	path: '/emoji-sets/:setId/like',
	summary: 'CustomEmojiセットのいいね切り替え',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const set = await hub.toggleEmojiSetLike(req.app.locals.dbAdapter, req.params.setId, req.user.id);
	if (!set) return res.status(404).json({ error: 'セットが見つかりません' });
	res.json({ set: hub.publicEmojiSet(set, req.user.id) });
});

router.get({
	path: '/emoji-file/:setId/:emojiId',
	summary: 'CustomEmoji画像の取得',
	auth: 'none',
}, async (req, res) => {
	const found = await hub.findEmoji(req.app.locals.dbAdapter, req.params.setId, req.params.emojiId);
	if (!found) return res.status(404).json({ error: '絵文字が見つかりません' });
	const storage = req.app.locals.storageAdapter;
	if (!storage || typeof storage.read !== 'function') {
		return res.status(501).json({ error: 'Storage adapter not available' });
	}
	try {
		const file = await storage.read(found.emoji.key);
		if (!file?.buffer) return res.status(404).json({ error: '絵文字が見つかりません' });
		res.set({
			'Content-Type': hub.EMOJI_FORMAT_CONTENT_TYPES[found.emoji.format] || 'application/octet-stream',
			'Cache-Control': 'public, max-age=604800, immutable',
			'X-Content-Type-Options': 'nosniff',
		});
		return res.send(file.buffer);
	} catch (_) {
		return res.status(404).json({ error: '絵文字が見つかりません' });
	}
});

router.get({
	path: '/themes',
	summary: 'テーマ一覧の取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const themes = await hub.listThemes(req.app.locals.dbAdapter, {
		sort: req.query.sort,
		query: cleanText(req.query.q, 100),
		viewerId: req.user?.id,
	});
	res.json({ themes });
});

router.post({
	path: '/themes',
	summary: 'テーマの作成',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const body = req.body || {};
	const name = cleanText(body.name, 50);
	if (!name) return res.status(400).json({ error: '名前を入力してください' });
	const colors = {};
	for (const key of THEME_COLOR_KEYS) {
		const value = typeof body.colors?.[key] === 'string' ? body.colors[key] : '';
		colors[key] = HEX_COLOR_PATTERN.test(value) ? value.toLowerCase() : THEME_COLOR_DEFAULTS[key];
	}
	const record = await hub.createTheme(req.app.locals.dbAdapter, {
		id: `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
		name,
		summary: cleanText(body.summary, 200),
		ownerId: req.user.id,
		ownerName: await ownerName(req),
		creditSuffix: cleanText(body.creditSuffix, 100),
		createdAt: Date.now(),
		likedBy: [],
		colors,
	});
	res.status(201).json({ theme: hub.publicTheme(record, req.user.id) });
});

router.post({
	path: '/themes/:themeId/like',
	summary: 'テーマのいいね切り替え',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const theme = await hub.toggleThemeLike(req.app.locals.dbAdapter, req.params.themeId, req.user.id);
	if (!theme) return res.status(404).json({ error: 'テーマが見つかりません' });
	res.json({ theme: hub.publicTheme(theme, req.user.id) });
});

module.exports = router;
