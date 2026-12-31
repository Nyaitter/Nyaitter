'use strict';

const api = require('../utils/ApiRegistry');
const { requireAuth } = require('../middleware/auth');

const router = api.createRouter({
	tag: 'analytics',
	basePath: '/analytics',
	description: '自分の投稿のアナリティクス',
});

const DAY_MS = 86400000;
const PAGE_SIZE = 90;
const counters = Object.entries({
	impressions: 'impression_raw_count',
	likes: 'like_count',
	reposts: 'repost_count',
	replies: 'reply_count',
	bookmarks: 'star_count',
});

function emptyTotals() {
	return { posts: 0, impressions: 0, likes: 0, reposts: 0, replies: 0, bookmarks: 0, engagements: 0 };
}

function withRate(row) {
	return { ...row, engagement_rate: row.impressions ? row.engagements / row.impressions : 0 };
}

async function collect(db, userId, days, limit, now) {
	const today = Math.floor(now / DAY_MS) * DAY_MS;
	const start = today - (days - 1) * DAY_MS;
	const since = new Date(start).toISOString();
	const until = new Date(now).toISOString();
	const daily = Array.from({ length: days }, (_, i) => ({
		date: new Date(start + i * DAY_MS).toISOString().slice(0, 10),
		...emptyTotals(),
	}));
	const history = await db.getAccountFollowers(userId, since);
	const changes = new Map((history.changes || []).map(({ date, delta }) => [date, Number(delta)]));
	const totalFollowers = Number(history.total);
	let followers = totalFollowers;
	for (let i = daily.length - 1; i >= 0; i--) {
		const day = daily[i];
		const tracked = day.date >= history.start;
		const delta = changes.get(day.date) || 0;
		day.followers = tracked ? followers : null;
		day.follower_change = day.date > history.start ? delta : null;
		followers -= delta;
	}
	const totals = { ...emptyTotals(), followers: totalFollowers };
	const top = [];
	let afterId = 0;
	for (;;) {
		const page = await db.getAccountAnalyticsPosts(userId, since, until, afterId, PAGE_SIZE);
		for (const row of page) {
			const timestamp = new Date(row.created_at);
			const day = daily[Math.floor((timestamp.getTime() - start) / DAY_MS)];
			const post = { post_id: Number(row.id), created_at: timestamp.toISOString() };
			totals.posts++;
			day.posts++;
			for (const [key, column] of counters) {
				const count = Number(row[column]) || 0;
				post[key] = count;
				totals[key] += count;
				day[key] += count;
			}
			post.engagements = post.likes + post.reposts + post.replies + post.bookmarks;
			totals.engagements += post.engagements;
			day.engagements += post.engagements;
			top.push(post);
		}
		top.sort((a, b) => b.engagements - a.engagements || b.impressions - a.impressions
			|| b.created_at.localeCompare(a.created_at) || b.post_id - a.post_id);
		top.length = Math.min(top.length, limit);
		if (page.length < PAGE_SIZE) break;
		afterId = Number(page.at(-1).id);
	}
	return { days, since, until, totals: withRate(totals), daily: daily.map(withRate), top_posts: top.map(withRate) };
}

function analytics(postsOnly) {
	return async (req, res) => {
		res.set('Cache-Control', 'private, no-store');
		if (req.user.tokenType !== 'session') return res.status(403).json({ error: 'Session required' });
		const days = req.query.days ?? '28';
		const limit = postsOnly ? req.query.limit ?? '20' : '10';
		if (!['7', '28'].includes(days) || typeof limit !== 'string' || !/^(?:[1-9][0-9]?|100)$/.test(limit)) {
			return res.status(400).json({ error: 'Invalid analytics period or limit' });
		}
		const result = await collect(req.app.locals.dbAdapter, req.user.id, Number(days), Number(limit), Date.now());
		if (postsOnly) {
			return res.json({ days: result.days, since: result.since, until: result.until, posts: result.top_posts });
		}
		return res.json(result);
	};
}

router.get({ path: '/overview', summary: '自分の投稿の集計と日別推移', auth: 'session' }, requireAuth, analytics(false));
router.get({ path: '/posts', summary: '自分の上位投稿', auth: 'session' }, requireAuth, analytics(true));

module.exports = router;
