const api = require('../utils/ApiRegistry');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { isAttachmentKeyOwnedBy, resolveAttachmentOwnerIds } = require('../utils/attachmentOwnership');
const hub = require('../services/HubService');
const { collectUnique } = require('../utils/boundedUniqueList');
const crypto = require('crypto');

const router = api.createRouter({
	tag: 'hub',
	basePath: '/hub',
	description: 'NyaitterHub API',
});

const { createKeyedLock } = require('../utils/keyedLock');
// 同一IDの同時作成で片方が競合エラーにならないよう、ID単位で直列化する。
const runEmojiSetCreateSerialized = createKeyedLock();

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
const MAX_LOOKUP_IDS = 1000;

// 実内容の先頭バイトから画像形式を判定する。どの形式でもなければ null。
function detectEmojiImageContentType(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
	if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
	if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
	if (buffer.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
	if (buffer.length >= 12
		&& buffer.subarray(0, 4).toString('ascii') === 'RIFF'
		&& buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
	const head = buffer.subarray(0, 1024).toString('utf8').toLowerCase();
	if (head.includes('<svg')) return 'image/svg+xml';
	return null;
}

function cleanText(value, maxLength) {
	return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function parsePage(req) {
	return {
		limit: Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 200),
		offset: Math.max(parseInt(req.query.offset, 10) || 0, 0),
	};
}

async function ownerName(req) {
	const known = req.user?.visibilityUser;
	if (known && Number(known.id) === Number(req.user.id)) return known.name || '';
	const user = await req.app.locals.dbAdapter.getUserById(req.user.id);
	return user?.name || '';
}

function parseSetFields(req, body, existing, ownerIds = null) {
	const name = cleanText(body.name, 50);
	if (!name) return { status: 400, error: '名前を入力してください' };
	if (!Array.isArray(body.emojis) || body.emojis.length === 0 || body.emojis.length > 100) {
		return { status: 400, error: '絵文字を1つ以上選んでください' };
	}
	const existingById = existing
		? new Map((existing.emojis || []).map((emoji) => [emoji.id, emoji]))
		: null;
	const seen = new Set();
	const emojis = [];
	for (const entry of body.emojis) {
		const emojiId = cleanText(entry?.id, 40);
		if (!EMOJI_ID_PATTERN.test(emojiId)) {
			return { status: 400, error: '絵文字IDは半角英数字とハイフン、アンダースコアで40文字以内にしてください' };
		}
		if (seen.has(emojiId)) {
			return { status: 400, error: '絵文字IDが重複しています' };
		}
		seen.add(emojiId);
		const emojiName = cleanText(entry?.name, 50) || emojiId;
		const key = typeof entry?.key === 'string' ? entry.key : '';
		if (!key && existingById) {
			const kept = existingById.get(emojiId);
			if (!kept) return { status: 400, error: '新しい絵文字には画像が必要です' };
			emojis.push({ id: emojiId, name: emojiName, key: kept.key, format: kept.format });
			continue;
		}
		let owned = false;
		try {
			owned = isAttachmentKeyOwnedBy(key, ownerIds || [req.user.id]);
		} catch (_) {
			return { status: 400, error: 'ファイルの指定が正しくありません' };
		}
		if (!owned) {
			return { status: 403, error: '自分のファイルだけを登録できます' };
		}
		const format = String(entry?.format || '').toLowerCase();
		if (!hub.EMOJI_FORMAT_CONTENT_TYPES[format]) {
			return { status: 400, error: '対応していない画像形式です' };
		}
		emojis.push({ id: emojiId, name: emojiName, key, format });
	}
	return { name, emojis };
}

function parseThemeFields(body) {
	const name = cleanText(body.name, 50);
	if (!name) return { status: 400, error: '名前を入力してください' };
	const colors = {};
	for (const key of THEME_COLOR_KEYS) {
		const value = typeof body.colors?.[key] === 'string' ? body.colors[key] : '';
		colors[key] = HEX_COLOR_PATTERN.test(value) ? value.toLowerCase() : THEME_COLOR_DEFAULTS[key];
	}
	return { name, colors };
}

router.get({
	path: '/emoji-sets',
	summary: 'CustomEmojiセット一覧の取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const { items, hasMore } = await hub.listEmojiSets(req.app.locals.dbAdapter, {
		sort: req.query.sort,
		query: cleanText(req.query.q, 100),
		viewerId: req.user?.id,
		...parsePage(req),
	});
	res.json({ sets: items, has_more: hasMore });
});

router.get({
	path: '/me/emoji',
	summary: '自分のCustomEmojiセット一覧の取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const { items, hasMore } = await hub.listEmojiSets(req.app.locals.dbAdapter, {
		sort: req.query.sort,
		query: cleanText(req.query.q, 100),
		viewerId: req.user.id,
		ownerId: req.user.id,
		...parsePage(req),
	});
	res.json({ sets: items, has_more: hasMore });
});

router.get({
	path: '/me/emoji/liked',
	summary: 'いいねしたCustomEmojiセット一覧の取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const { items, hasMore } = await hub.listEmojiSets(req.app.locals.dbAdapter, {
		sort: req.query.sort,
		query: cleanText(req.query.q, 100),
		viewerId: req.user.id,
		likedById: req.user.id,
		...parsePage(req),
	});
	res.json({ sets: items, has_more: hasMore });
});

router.get({
	path: '/me/pocket',
	summary: 'Pocketの絵文字セットID一覧の取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const setIds = await hub.getPocketSetIds(req.app.locals.dbAdapter, req.user.id);
	res.json({ set_ids: setIds });
});

router.post({
	path: '/me/pocket',
	summary: 'Pocketへの絵文字セットの追加',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const setIds = await hub.addPocketSets(req.app.locals.dbAdapter, req.user.id, req.body?.set_ids);
	if (!setIds) {
		return res.status(400).json({ error: `Pocket は最大${hub.MAX_POCKET_SETS}件までです` });
	}
	res.json({ set_ids: setIds });
});

router.delete({
	path: '/me/pocket/:setId',
	summary: 'Pocketからの絵文字セットの削除',
	auth: 'required',
}, requireAuth, async (req, res) => {
	if (!hub.SET_ID_PATTERN.test(req.params.setId)) {
		return res.status(400).json({ error: 'セットIDの指定が正しくありません' });
	}
	const setIds = await hub.removePocketSet(req.app.locals.dbAdapter, req.user.id, req.params.setId);
	res.json({ set_ids: setIds });
});

router.get({
	path: '/me/pocket/emoji',
	summary: 'Pocketの絵文字セット一覧の取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const { items, hasMore } = await hub.listPocketEmojiSets(req.app.locals.dbAdapter, req.user.id, {
		sort: req.query.sort,
		query: cleanText(req.query.q, 100),
		...parsePage(req),
	});
	res.json({ sets: items, has_more: hasMore });
});

router.post({
	path: '/emoji-sets/lookup',
	summary: 'CustomEmojiセットのID指定取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
	const ids = collectUnique(
		rawIds,
		(id) => (typeof id === 'string' && hub.SET_ID_PATTERN.test(id) ? id : null),
		MAX_LOOKUP_IDS,
	);
	if (!ids) {
		return res.status(400).json({ error: `ids は最大${MAX_LOOKUP_IDS}件までです` });
	}
	// 要求された ID は全件処理する。1回あたりの取得件数だけを区切る。
	// 区切りごとの取得は独立しているため並行に進め、応答の並びは指定順に保つ。
	const offsets = [];
	for (let offset = 0; offset < ids.length; offset += 200) offsets.push(offset);
	const chunks = await Promise.all(offsets.map((offset) => hub.getEmojiSetsByIds(
		req.app.locals.dbAdapter, ids.slice(offset, offset + 200), req.user?.id,
	)));
	res.json({ sets: chunks.flat() });
});

router.get({
	path: '/emoji-sets/:setId',
	summary: 'CustomEmojiセットの取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = req.app.locals.dbAdapter;
	const set = await hub.getEmojiSet(db, req.params.setId);
	if (!set) return res.status(404).json({ error: 'セットが見つかりません' });
	if (!await hub.isHubRecordVisibleToViewer(db, set, req.user?.id)) {
		return res.status(404).json({ error: 'セットが見つかりません' });
	}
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
	const outcome = await runEmojiSetCreateSerialized(id, async () => {
		if (await hub.getEmojiSet(db, id)) {
			return { conflict: true };
		}
		const parsed = parseSetFields(req, body, null, await resolveAttachmentOwnerIds(db, req.user.id));
		if (parsed.error) return { status: parsed.status, error: parsed.error };
		const record = await hub.createEmojiSet(db, {
			id,
			name: parsed.name,
			summary: cleanText(body.summary, 200),
			ownerId: req.user.id,
			ownerName: await ownerName(req),
			creditSuffix: cleanText(body.creditSuffix, 100),
			createdAt: Date.now(),
			likedBy: [],
			emojis: parsed.emojis,
		});
		return { record };
	});
	if (outcome.conflict) {
		return res.status(409).json({ error: 'このセットIDは既に使われています' });
	}
	if (outcome.error) return res.status(outcome.status).json({ error: outcome.error });
	if (!outcome.record) {
		return res.status(409).json({ error: `絵文字セットは最大${hub.MAX_HUB_ITEMS_PER_USER}件まで作成できます` });
	}
	res.status(201).json({ set: hub.publicEmojiSet(outcome.record, req.user.id) });
});

router.put({
	path: '/emoji-sets/:setId',
	summary: 'CustomEmojiセットの更新',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = req.app.locals.dbAdapter;
	const existing = await hub.getEmojiSet(db, req.params.setId);
	if (!existing) return res.status(404).json({ error: 'セットが見つかりません' });
	if (existing.ownerId !== req.user.id) {
		return res.status(403).json({ error: '自分のセットだけを編集できます' });
	}
	const body = req.body || {};
	const parsed = parseSetFields(req, body, existing, await resolveAttachmentOwnerIds(db, req.user.id));
	if (parsed.error) return res.status(parsed.status).json({ error: parsed.error });
	const record = await hub.updateEmojiSet(db, {
		...existing,
		name: parsed.name,
		summary: cleanText(body.summary, 200),
		creditSuffix: cleanText(body.creditSuffix, 100),
		emojis: parsed.emojis,
	});
	if (!record) return res.status(404).json({ error: 'セットが見つかりません' });
	res.json({ set: hub.publicEmojiSet(record, req.user.id) });
});

router.delete({
	path: '/emoji-sets/:setId',
	summary: 'CustomEmojiセットの削除',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = req.app.locals.dbAdapter;
	const existing = await hub.getEmojiSet(db, req.params.setId);
	if (!existing) return res.status(404).json({ error: 'セットが見つかりません' });
	if (existing.ownerId !== req.user.id) {
		return res.status(403).json({ error: '自分のセットだけを削除できます' });
	}
	await hub.deleteEmojiSet(db, req.params.setId);
	res.json({ ok: true });
});

router.post({
	path: '/emoji-sets/:setId/like',
	summary: 'CustomEmojiセットのいいね切り替え',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = req.app.locals.dbAdapter;
	const existing = await hub.getEmojiSet(db, req.params.setId);
	if (!existing) return res.status(404).json({ error: 'セットが見つかりません' });
	if (!await hub.isHubRecordVisibleToViewer(db, existing, req.user.id)) {
		return res.status(404).json({ error: 'セットが見つかりません' });
	}
	const set = await hub.toggleEmojiSetLike(db, req.params.setId, req.user.id);
	if (!set) return res.status(404).json({ error: 'セットが見つかりません' });
	res.json({ set: hub.publicEmojiSet(set, req.user.id) });
});

router.get({
	path: '/emoji-file/:setId/:emojiId',
	summary: 'CustomEmoji画像の取得',
	auth: 'none',
}, async (req, res) => {
	const db = req.app.locals.dbAdapter;
	const found = await hub.findEmoji(db, req.params.setId, req.params.emojiId);
	if (!found) return res.status(404).json({ error: '絵文字が見つかりません' });
	if (!await hub.isHubRecordVisibleToViewer(db, found.set, null)) {
		return res.status(404).json({ error: '絵文字が見つかりません' });
	}
	const storage = req.app.locals.storageAdapter;
	if (!storage || typeof storage.read !== 'function') {
		return res.status(501).json({ error: 'Storage adapter not available' });
	}
	try {
		const file = await storage.read(found.emoji.key);
		if (!file?.buffer) return res.status(404).json({ error: '絵文字が見つかりません' });
		let contentType = hub.EMOJI_FORMAT_CONTENT_TYPES[found.emoji.format] || 'application/octet-stream';
		// 配信形式は申告でなく実内容で決める。画像でない内容は画像として配信しない。
		if (contentType.startsWith('image/')) {
			contentType = detectEmojiImageContentType(file.buffer) || 'application/octet-stream';
		}
		res.set({
			'Content-Type': contentType,
			'Cache-Control': 'public, max-age=604800, immutable',
			'X-Content-Type-Options': 'nosniff',
			// 直接開かれても文書として実行されないよう、user_files 配信と同じ
			// サンドボックスを付ける（SVG 内スクリプトの実行経路を断つ）。
			'Content-Security-Policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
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
	const { items, hasMore } = await hub.listThemes(req.app.locals.dbAdapter, {
		sort: req.query.sort,
		query: cleanText(req.query.q, 100),
		viewerId: req.user?.id,
		...parsePage(req),
	});
	res.json({ themes: items, has_more: hasMore });
});

router.get({
	path: '/themes/:themeId',
	summary: 'テーマの取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const db = req.app.locals.dbAdapter;
	const theme = await hub.getTheme(db, req.params.themeId);
	if (!theme) return res.status(404).json({ error: 'テーマが見つかりません' });
	if (!await hub.isHubRecordVisibleToViewer(db, theme, req.user?.id)) {
		return res.status(404).json({ error: 'テーマが見つかりません' });
	}
	res.json({ theme: hub.publicTheme(theme, req.user?.id) });
});

router.get({
	path: '/me/theme',
	summary: '自分のテーマ一覧の取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const { items, hasMore } = await hub.listThemes(req.app.locals.dbAdapter, {
		sort: req.query.sort,
		query: cleanText(req.query.q, 100),
		viewerId: req.user.id,
		ownerId: req.user.id,
		...parsePage(req),
	});
	res.json({ themes: items, has_more: hasMore });
});

router.get({
	path: '/me/theme/liked',
	summary: 'いいねしたテーマ一覧の取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const { items, hasMore } = await hub.listThemes(req.app.locals.dbAdapter, {
		sort: req.query.sort,
		query: cleanText(req.query.q, 100),
		viewerId: req.user.id,
		likedById: req.user.id,
		...parsePage(req),
	});
	res.json({ themes: items, has_more: hasMore });
});

router.post({
	path: '/themes',
	summary: 'テーマの作成',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const body = req.body || {};
	const parsed = parseThemeFields(body);
	if (parsed.error) return res.status(parsed.status).json({ error: parsed.error });
	const record = await hub.createTheme(req.app.locals.dbAdapter, {
		id: `t${crypto.randomBytes(12).toString('base64url')}`,
		name: parsed.name,
		summary: cleanText(body.summary, 200),
		ownerId: req.user.id,
		ownerName: await ownerName(req),
		creditSuffix: cleanText(body.creditSuffix, 100),
		createdAt: Date.now(),
		likedBy: [],
		colors: parsed.colors,
	});
	if (!record) {
		return res.status(409).json({ error: `テーマは最大${hub.MAX_HUB_ITEMS_PER_USER}件まで作成できます` });
	}
	res.status(201).json({ theme: hub.publicTheme(record, req.user.id) });
});

router.put({
	path: '/themes/:themeId',
	summary: 'テーマの更新',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = req.app.locals.dbAdapter;
	const existing = await hub.getTheme(db, req.params.themeId);
	if (!existing) return res.status(404).json({ error: 'テーマが見つかりません' });
	if (existing.ownerId !== req.user.id) {
		return res.status(403).json({ error: '自分のテーマだけを編集できます' });
	}
	const body = req.body || {};
	const parsed = parseThemeFields(body);
	if (parsed.error) return res.status(parsed.status).json({ error: parsed.error });
	const record = await hub.updateTheme(db, {
		...existing,
		name: parsed.name,
		summary: cleanText(body.summary, 200),
		creditSuffix: cleanText(body.creditSuffix, 100),
		colors: parsed.colors,
	});
	if (!record) return res.status(404).json({ error: 'テーマが見つかりません' });
	res.json({ theme: hub.publicTheme(record, req.user.id) });
});

router.delete({
	path: '/themes/:themeId',
	summary: 'テーマの削除',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = req.app.locals.dbAdapter;
	const existing = await hub.getTheme(db, req.params.themeId);
	if (!existing) return res.status(404).json({ error: 'テーマが見つかりません' });
	if (existing.ownerId !== req.user.id) {
		return res.status(403).json({ error: '自分のテーマだけを削除できます' });
	}
	await hub.deleteTheme(db, req.params.themeId);
	res.json({ ok: true });
});

router.post({
	path: '/themes/:themeId/like',
	summary: 'テーマのいいね切り替え',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const db = req.app.locals.dbAdapter;
	const existing = await hub.getTheme(db, req.params.themeId);
	if (!existing) return res.status(404).json({ error: 'テーマが見つかりません' });
	if (!await hub.isHubRecordVisibleToViewer(db, existing, req.user.id)) {
		return res.status(404).json({ error: 'テーマが見つかりません' });
	}
	const theme = await hub.toggleThemeLike(db, req.params.themeId, req.user.id);
	if (!theme) return res.status(404).json({ error: 'テーマが見つかりません' });
	res.json({ theme: hub.publicTheme(theme, req.user.id) });
});

module.exports = router;
