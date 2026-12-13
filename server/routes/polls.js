'use strict';

const api = require('../utils/ApiRegistry');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { canViewPost } = require('../utils/postVisibility');
const { collectUnique } = require('../utils/boundedUniqueList');
const config = require('../config');
const { createRateLimiter } = require('../middleware/rateLimit');

const pollVoteLimiter = createRateLimiter(config.rateLimit.postWrite);

const router = api.createRouter({
	tag: 'polls',
	basePath: '/polls',
	description: '投票 API',
});

function getDbAdapter(req) {
	return req.app.locals.dbAdapter;
}

// 投票は親ポストに属する。親ポストを見られない閲覧者には、投票の存在自体を
// 見せない（ポスト詳細と同じ 404 の扱いに揃える）。
async function loadViewablePoll(req, db, pollId) {
	const poll = await db.getPollById(pollId, req.user?.id || null);
	if (!poll) return null;
	const post = typeof db.getPostById === 'function'
		? await db.getPostById(poll.post_id)
		: null;
	if (!post) return null;
	const viewable = await canViewPost(db, post, req.user?.id || null, null, null, req.user?.visibilityUser || null);
	return viewable ? poll : null;
}

function safeParsePollId(id) {
	if (id == null) return null;
	const s = String(id).trim();
	return /^[A-Za-z0-9_-]+$/.test(s) ? s : null;
}

// 投票の取得
router.get({
	path: '/:pollId',
	summary: '投票データの取得',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const pollId = safeParsePollId(req.params.pollId);
	if (!pollId) {
		return res.status(400).json({ error: '無効な投票IDです' });
	}

	const db = getDbAdapter(req);
	try {
		const poll = await loadViewablePoll(req, db, pollId);
		if (!poll) {
			return res.status(404).json({ error: '投票が見つかりません' });
		}
		return res.json({ poll });
	} catch (error) {
		console.error('[polls] get error:', error.message);
		return res.status(500).json({ error: '投票の取得に失敗しました' });
	}
});

// 投票の実行
router.post({
	path: '/:pollId/vote',
	summary: '投票の実行',
	auth: 'required',
}, requireAuth, pollVoteLimiter, async (req, res) => {
	const pollId = safeParsePollId(req.params.pollId);
	if (!pollId) {
		return res.status(400).json({ error: '無効な投票IDです' });
	}

	const db = getDbAdapter(req);
	const body = req.body || {};
	const rawOptionIds = body.option_ids ?? body.optionIds;
	// 選択肢は作成時の上限と「その他」の1件までしか存在しないため、
	// それを超える指定は全件を走査する前に弾く。
	const optionIds = Array.isArray(rawOptionIds)
		? collectUnique(
			rawOptionIds,
			(value) => (Number.isInteger(Number(value)) ? Number(value) : null),
			config.limits.pollMaxOptions + 1,
		)
		: (Number.isInteger(Number(rawOptionIds)) ? [Number(rawOptionIds)] : []);
	if (!optionIds) {
		return res.status(400).json({ error: '投票の選択肢が多すぎます' });
	}

	const otherText = typeof body.other_text === 'string'
		? body.other_text
		: (typeof body.otherText === 'string' ? body.otherText : null);

	try {
		const existing = await loadViewablePoll(req, db, pollId);
		if (!existing) {
			return res.status(404).json({ error: '投票が見つかりません' });
		}
		const poll = await db.votePoll({
			pollId,
			userId: req.user.id,
			optionIds,
			otherText,
		});

		// 集計はシリアライズ済みポストに埋め込まれるため、対象ポストを含むキャッシュを破棄する。
		require('../utils/TimelineCacheManager').invalidatePostEntries(poll.post_id);

		// 集計は閲覧者ごとに異なるため、表示中の接続へ更新の発生だけを知らせる。
		try {
			req.app.locals.realtime?.publishPollUpdated?.(poll.post_id, poll.id);
		} catch (_) {
			// リアルタイム通知に失敗しても投票結果は返す。
		}

		return res.json({ poll });
	} catch (error) {
		if (Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode < 500) {
			return res.status(error.statusCode).json({ error: error.message || '投票に失敗しました' });
		}
		console.error('[polls] vote error:', error);
		return res.status(500).json({ error: '投票に失敗しました' });
	}
});

module.exports = router;
