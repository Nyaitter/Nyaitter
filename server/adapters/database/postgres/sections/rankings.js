'use strict';

const RANKING_ELIGIBLE_USER_SQL = "u.id > 0 AND (u.shadow IS NULL OR u.shadow = false) AND (COALESCE(u.freeze, '') = '') AND (u.auth_provider IS NULL OR u.auth_provider <> 'imposter')";

const methods = {
	// ランキングの集計は対象利用者ごとに索引の範囲だけを数える。
	// 全件を集計してから利用者一覧と結合する形より、集計の並行化と
	// 結合の分だけ軽く、対象外の利用者は数えずに済む。
	_rankingCountSql(type, userIdSql) {
		const countByType = {
			followers: `SELECT COUNT(*)::int AS cnt FROM follows WHERE following_id = ${userIdSql}`,
			posts: `SELECT COUNT(*)::int AS cnt FROM posts WHERE user_id = ${userIdSql}`,
			likes: `SELECT COALESCE(SUM(like_count), 0)::int AS cnt FROM posts WHERE user_id = ${userIdSql}`,
			stars: `SELECT COALESCE(SUM(star_count), 0)::int AS cnt FROM posts WHERE user_id = ${userIdSql}`,
		};
		return countByType[type] || null;
	},

	async refreshDailyRanking(day,asOf,cutoff) {
		const client=await this.pool.connect();
		try {
			await client.query('BEGIN');
			const claim=await client.query('SELECT pg_try_advisory_xact_lock(1314473050,113) AS held');
			if (!claim.rows[0].held) { await client.query('ROLLBACK'); return false; }
			const ranking=require('../../dailyRankingSql');
			const buildId=ranking.RATE_BUILD_PREFIX+require('node:crypto').randomUUID();
			const inserted=await client.query('INSERT INTO daily_ranking_days(day,as_of,build_id) VALUES ($1,$2,$3) ON CONFLICT(day) DO NOTHING',[day,asOf,buildId]);
			if (inserted.rowCount) {
				await client.query("SET LOCAL statement_timeout TO '90s'");
				await client.query('SET LOCAL enable_nestloop = off');
				// work_mem is per sort/hash operation, not a whole-query limit.
				// The snapshot now uses one global sort per board and spillable
				// visibility anti joins. On a small server, prefer the measured
				// 8MB memory budget over less temporary I/O at 16MB, and avoid
				// multiplying this allocation across parallel workers.
				await client.query("SET LOCAL work_mem = '8MB'");
				await client.query('SET LOCAL max_parallel_workers_per_gather = 0');
				await client.query(ranking.snapshotSql(true),[day,buildId]);
				await client.query('DELETE FROM daily_ranking_days WHERE day < $1',[cutoff]);
			}
			await client.query('COMMIT');
			return true;
		} catch(err) {
			await client.query('ROLLBACK').catch(()=>{});
			throw err;
		} finally { client.release(); }
	},

	async readDailyRanking(scope,metric,id) {
		return (await this.pool.query(require('../../dailyRankingSql').readSql(true,scope),[metric,id])).rows;
	},

	async getDailyRankingVersion() {
		const {rows:[head]}=await this.pool.query('SELECT day,build_id FROM daily_ranking_days ORDER BY day DESC LIMIT 1');
		return head ? `${head.day}/${head.build_id}` : null;
	},

	async getDailyRankingMedalists() {
		return (await this.pool.query(require('../../dailyRankingSql').podiumSql(true))).rows;
	},

	async getRanking(type, limit = 50) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const metricField = { followers: 'follower_count', posts: 'post_count', likes: 'like_count', stars: 'star_count' }[type];
		if (!metricField) throw new Error('Invalid ranking type');
		const { rows } = await this.pool.query(
			`WITH top AS (
				SELECT u.id AS user_id, pu.cnt AS cnt
				FROM users u
				JOIN LATERAL (${this._rankingCountSql(type, 'u.id')}) pu ON TRUE
				WHERE ${RANKING_ELIGIBLE_USER_SQL}
				ORDER BY cnt DESC, u.id ASC
				LIMIT $1
			)
			SELECT t.user_id, u.name, u.scid, u.handle_id, u.icon_data, t.cnt AS ${metricField}
			FROM top t
			JOIN users u ON u.id = t.user_id
			ORDER BY t.cnt DESC, t.user_id ASC`,
			[safeLimit],
		);
		return rows.map((r) => ({
			user_id: Number(r.user_id),
			name: r.name,
			scid: r.scid || null,
			handle_id: r.handle_id || null,
			icon_data: r.icon_data || null,
			[metricField]: Number(r[metricField]),
		}));
	},

	async getUserRanking(type, userId) {
		const metricField = { followers: 'follower_count', posts: 'post_count', likes: 'like_count', stars: 'star_count' }[type];
		if (!metricField) throw new Error('Invalid ranking type');
		const { rows } = await this.pool.query(
			`WITH scored AS (
				SELECT u.id, pu.cnt AS cnt
				FROM users u
				JOIN LATERAL (${this._rankingCountSql(type, 'u.id')}) pu ON TRUE
				WHERE ${RANKING_ELIGIBLE_USER_SQL}
			)
			SELECT cnt,
				(SELECT COUNT(*)::int FROM scored s
				 WHERE s.cnt > scored.cnt OR (s.cnt = scored.cnt AND s.id < scored.id)) + 1 AS rank
			FROM scored WHERE id = $1`,
			[Number(userId)],
		);
		if (!rows[0]) {
			// ランキング対象外のユーザーでも、自分の件数だけは返す。
			const own = await this.pool.query(
				this._rankingCountSql(type, '$1'),
				[Number(userId)],
			);
			return { rank: null, [metricField]: Number(own.rows[0]?.cnt || 0) };
		}
		return { rank: Number(rows[0].rank), [metricField]: Number(rows[0].cnt) };
	},

	async getUserRankings(userId) {
		// 投稿数・いいね・スターを同じ索引走査で数え、4つの順位を一度に比較する。
		const { rows: [row] } = await this.pool.query(
			`WITH target AS (
				SELECT $1::int AS id,
					EXISTS (SELECT 1 FROM users u WHERE u.id = $1 AND ${RANKING_ELIGIBLE_USER_SQL}) AS ranked
			)
			SELECT mine_f.follower_count, mine_p.post_count, mine_p.like_count, mine_p.star_count,
				ranks.follower_rank, ranks.post_rank, ranks.like_rank, ranks.star_rank
			FROM target
			CROSS JOIN LATERAL (
				SELECT COUNT(*)::int AS follower_count FROM follows WHERE following_id = target.id
			) mine_f
			CROSS JOIN LATERAL (
				SELECT COUNT(*)::int AS post_count, COALESCE(SUM(like_count), 0)::int AS like_count,
					COALESCE(SUM(star_count), 0)::int AS star_count
				FROM posts WHERE user_id = target.id
			) mine_p
			LEFT JOIN LATERAL (
				SELECT
					COUNT(*) FILTER (WHERE f.follower_count > mine_f.follower_count
						OR (f.follower_count = mine_f.follower_count AND u.id < target.id))::int + 1 AS follower_rank,
					COUNT(*) FILTER (WHERE p.post_count > mine_p.post_count
						OR (p.post_count = mine_p.post_count AND u.id < target.id))::int + 1 AS post_rank,
					COUNT(*) FILTER (WHERE p.like_count > mine_p.like_count
						OR (p.like_count = mine_p.like_count AND u.id < target.id))::int + 1 AS like_rank,
					COUNT(*) FILTER (WHERE p.star_count > mine_p.star_count
						OR (p.star_count = mine_p.star_count AND u.id < target.id))::int + 1 AS star_rank
				FROM users u
				CROSS JOIN LATERAL (
					SELECT COUNT(*)::int AS follower_count FROM follows WHERE following_id = u.id
				) f
				CROSS JOIN LATERAL (
					SELECT COUNT(*)::int AS post_count, COALESCE(SUM(like_count), 0)::int AS like_count,
						COALESCE(SUM(star_count), 0)::int AS star_count
					FROM posts WHERE user_id = u.id
				) p
				WHERE target.ranked AND u.id <> target.id AND ${RANKING_ELIGIBLE_USER_SQL}
			) ranks ON target.ranked`,
			[Number(userId)],
		);
		return {
			followers: { rank: row.follower_rank, follower_count: row.follower_count },
			posts: { rank: row.post_rank, post_count: row.post_count },
			likes: { rank: row.like_rank, like_count: row.like_count },
			stars: { rank: row.star_rank, star_count: row.star_count },
		};
	},
};

module.exports = { methods };
