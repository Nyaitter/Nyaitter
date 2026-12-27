'use strict';

const api = require('../utils/ApiRegistry');
const {
	generateOembedJson,
	generateGroupOembedJson,
	generateStageOembedJson,
	generateUserOembedJson,
	generateListOembedJson,
} = require('../services/OgpService');
const { getPublicUrl, getShareUrl } = require('../utils/nyaitterAddress');
const {
	parseEmbedTarget, parseEntityPath, getPublicGroup, getPublicStage,
	getPublicPostEmbed, getPublicUserEmbed, getPublicList,
} = require('../services/EmbedService');
const { requireSignedInForBrowsing } = require('../middleware/guestBrowsing');

const router = api.createRouter({
	tag: 'oembed',
	basePath: '/oembed',
	description: 'oEmbed 埋め込み API',
});

function sendEmbed(res, data) {
	const json = JSON.stringify(data).replace(/[<>&]/g, char => `\\u00${char.charCodeAt(0).toString(16)}`);
	return res.type('application/json').send(json);
}

router.get({
	path: '/',
	summary: '共有 URL からの oEmbed 埋め込みメタデータ取得',
	auth: 'none',
}, requireSignedInForBrowsing, async (req, res) => {
	res.set('Cache-Control', 'private, no-store');
	const rawUrl = req.query.url;
	if (!rawUrl || typeof rawUrl !== 'string') {
		return res.status(400).json({ error: 'url query parameter is required' });
	}

	const parsed = URL.parse(rawUrl);
	if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
		return res.status(400).json({ error: 'Invalid url' });
	}

	try {
		const db = req.app.locals.dbAdapter;
		const publicUrl = getPublicUrl();
		const hashPath = parsed.hash.replace(/^#\/?/, '/');
		const profilePath = hashPath.replace(/^\/profile(?=\/)/i, '/users');
		const entity = parseEmbedTarget(rawUrl)
			|| parseEntityPath(parsed.pathname.replace(/^\/(?:page|share)(?=\/)/i, ''), { suffix: true })
			|| parseEntityPath(profilePath);
		if (entity) {
			if (entity.kind === 'group') {
				const group = await getPublicGroup(db, entity.id);
				if (!group) return res.status(404).json({ error: 'Group not found' });
				return sendEmbed(res, generateGroupOembedJson({
					group,
					publicUrl,
					groupUrl: `${publicUrl}/#group/${encodeURIComponent(String(group.id ?? entity.id))}`,
				}));
			}
			if (entity.kind === 'user') {
				const user = await getPublicUserEmbed(db, entity);
				if (!user) return res.status(404).json({ error: 'User not found' });
				return sendEmbed(res, generateUserOembedJson({
					user, publicUrl,
					userUrl: `${publicUrl}/#profile/${encodeURIComponent(user.id)}`,
				}));
			}
			if (entity.kind === 'list') {
				const result = await getPublicList(db, entity.id);
				if (!result) return res.status(404).json({ error: 'List not found' });
				return sendEmbed(res, generateListOembedJson({
					...result, publicUrl,
					listUrl: `${getShareUrl()}/share/lists/${encodeURIComponent(result.list.id)}`,
				}));
			}
			const result = await getPublicStage(db, entity.id);
			if (!result) return res.status(404).json({ error: 'Stage not found' });
			return sendEmbed(res, generateStageOembedJson({
				stage: result.stage,
				host: result.host,
				publicUrl,
				stageUrl: `${publicUrl}/#stage/${encodeURIComponent(String(result.stage.id ?? entity.id))}`,
			}));
		}

		let postId = null;
		const pathMatch = parsed.pathname.match(/\/(?:posts?|api\/posts)\/(\d+)/i);
		if (pathMatch) {
			postId = Number(pathMatch[1]);
		} else if (parsed.searchParams.has('post')) {
			postId = Number(parsed.searchParams.get('post'));
		} else if (parsed.searchParams.has('post_id')) {
			postId = Number(parsed.searchParams.get('post_id'));
		} else if (parsed.hash) {
			const hashMatch = parsed.hash.match(/#\/?posts?\/(\d+)/i);
			if (hashMatch) postId = Number(hashMatch[1]);
		}

		if (!Number.isSafeInteger(postId) || postId <= 0) {
			return res.status(404).json({ error: 'Post not found from URL' });
		}

		const result = await getPublicPostEmbed(db, postId);
		if (!result) return res.status(404).json({ error: 'Post not found' });

		return sendEmbed(res, generateOembedJson({
			...result,
			publicUrl,
			postUrl: `${publicUrl}/posts/${result.post.id}`,
		}));
	} catch (err) {
		console.error('[oembed] error:', err);
		res.status(500).json({ error: 'Failed to generate oEmbed response' });
	}
});

module.exports = router;
