'use strict';

const { historyQuery, mapHistoryRows } = require('../../noteConsensusHistory');
const { parseJsonSafe, toIsoString } = require('./rowUtils');

const methods = {
	_normalizeCommunityNoteSources(sources) {
		if (!Array.isArray(sources)) throw new Error('sources must be an array');
		const out = [];
		const seen = new Set();
		for (const src of sources) {
			const url = String(src?.url || src || '').trim();
			const title = src?.title != null ? String(src.title).trim() : '';
			if (!url) continue;
			let parsed;
			try { parsed = new URL(url); } catch (_) { continue; }
			if (parsed.protocol !== 'https:') throw new Error('source URL must use https');
			if (seen.has(url)) continue;
			seen.add(url);
			out.push({ url, title });
		}
		return out;
	},

	async _getNoteRatingSummary(noteId, currentUserId = null) {
		const { rows } = await this.pool.query(
			'SELECT helpful, COUNT(*)::int AS cnt FROM note_ratings WHERE note_id = $1 GROUP BY helpful',
			[Number(noteId)],
		);
		let helpfulCount = 0;
		let total = 0;
		for (const r of rows) {
			const c = Number(r.cnt) || 0;
			total += c;
			if (r.helpful === true) helpfulCount += c;
		}
		let myRating = null;
		if (currentUserId != null) {
			const r2 = await this.pool.query('SELECT helpful FROM note_ratings WHERE note_id=$1 AND user_id=$2', [Number(noteId), Number(currentUserId)]);
			if (r2.rows[0]) myRating = Boolean(r2.rows[0].helpful);
		}
		return { helpfulCount, totalRatingCount: total, myRating };
	},

	async _reasonTagsForNotes(noteIds) {
		if (!noteIds || noteIds.length === 0) return [];
		const { rows } = await this.pool.query(
			'SELECT * FROM note_reason_tags WHERE note_id = ANY($1::int[])',
			[noteIds.map(Number)],
		);
		return rows;
	},

	async _formatNote(noteRow, ratings, reasonTagRows, currentUserId = null) {
		if (!noteRow) return null;
		let summary = ratings;
		if (!summary || typeof summary.helpfulCount === 'undefined') {
			summary = await this._getNoteRatingSummary(noteRow.id, currentUserId);
		}
		const sources = parseJsonSafe(noteRow.sources, []);
		const tags = (reasonTagRows || []).filter((t) => Number(t.note_id) === Number(noteRow.id)).map((t) => ({ side: t.side, code: t.code }));
		return {
			id: Number(noteRow.id),
			postId: Number(noteRow.post_id),
			distributionKey: noteRow.distribution_key || `${noteRow.post_id}:${noteRow.user_id}`,
			userId: Number(noteRow.user_id),
			content: String(noteRow.content || ''),
			sources: Array.isArray(sources) ? sources : [],
			status: String(noteRow.status || 'limited'),
			stage: Number(noteRow.stage ?? 1) || 1,
			publishedAt: toIsoString(noteRow.published_at),
			createdAt: toIsoString(noteRow.created_at),
			updatedAt: toIsoString(noteRow.updated_at),
			helpfulCount: Number(summary.helpfulCount || 0),
			totalRatingCount: Number(summary.totalRatingCount || 0),
			myRating: summary.myRating ?? null,
			reasons: tags,
		};
	},

	// 理由タグはノートごとに一度だけ振り分ける。ノートごとに全タグを
	// 走査すると、ノート数とタグ数の積に比例して重くなる。
	async _formatNotes(noteRows, byNote, reasonTagRows, currentUserId = null) {
		const tagsByNote = new Map();
		for (const tag of reasonTagRows || []) {
			const noteId = Number(tag.note_id);
			if (!tagsByNote.has(noteId)) tagsByNote.set(noteId, []);
			tagsByNote.get(noteId).push(tag);
		}
		return Promise.all(noteRows.map((row) => this._formatNote(
			row,
			byNote.get(Number(row.id)),
			tagsByNote.get(Number(row.id)) || [],
			currentUserId,
		)));
	},

	async _ensureReasonDef(code, side, label) {
		try {
			await this.pool.query(
				`INSERT INTO note_reason_tag_defs (code, side, label_ja) VALUES ($1,$2,$3) ON CONFLICT (code) DO NOTHING`,
				[String(code), String(side), String(label || code)],
			);
		} catch (_) {}
	},

	async createNote({ postId, userId, content, sources = [], reasons = [], status = 'limited', dailyLimit = null, postLimit = 20 } = {}) {
		if (dailyLimit !== null && (!Number.isInteger(dailyLimit) || dailyLimit < 1)) throw new Error('Invalid note daily limit');
		const normSources = this._normalizeCommunityNoteSources(sources);
		const pId = Number(postId);
		const uId = Number(userId);
		const now = new Date();
		let rows;
		try {
			({ rows } = await this._withTransaction(async client => {
				await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[uId]);
				await client.query('SELECT id FROM posts WHERE id=$1 FOR UPDATE',[pId]);
				const counts=await client.query(`SELECT (SELECT COUNT(*) FROM note_creation_claims WHERE user_id=$1 AND created_at >= $3) AS daily,(SELECT COUNT(*) FROM community_notes WHERE post_id=$2) AS total`,[uId,pId,new Date(`${now.toISOString().slice(0,10)}T00:00:00Z`)]);
				if (dailyLimit !== null && Number(counts.rows[0].daily)>=dailyLimit) throw Object.assign(new Error('本日のノート作成上限に達しました'),{code:'NOTE_DAILY_LIMIT',statusCode:429});
				if (Number(counts.rows[0].total)>=postLimit) throw Object.assign(new Error('この投稿のノート上限に達しました'),{code:'NOTE_POST_LIMIT',statusCode:429});
				await client.query('INSERT INTO note_creation_claims(post_id,user_id) VALUES($1,$2)',[pId,uId]);
				return client.query(`INSERT INTO community_notes (post_id,user_id,content,sources,status,created_at,updated_at,distribution_key) VALUES($1,$2,$3,$4::jsonb,$5,$6,$6,$7) RETURNING *`,[pId,uId,String(content||''),JSON.stringify(normSources),String(status||'limited'),now,`${pId}:${uId}`]);
			}));
		} catch (error) {
			// 一意制約違反は重複作成。制約名を含む生メッセージを外へ出さない。
			if (error && error.code === '23505') {
				throw Object.assign(new Error('同じ投稿には一度だけノートを作成できます'), { code: 'NOTE_ALREADY_EXISTS', statusCode: 409 });
			}
			throw error;
		}
		const row = rows[0];
		if (Array.isArray(reasons)) {
			for (const r of reasons) {
				const side = String(r?.side || '').trim();
				const code = String(r?.code || r || '').trim();
				if (!side || !code) continue;
				await this._ensureReasonDef(code, side, r?.label_ja || r?.label);
				try {
					await this.pool.query(
						`INSERT INTO note_reason_tags (note_id, side, code) VALUES ($1,$2,$3) ON CONFLICT (note_id, side, code) DO NOTHING`,
						[Number(row.id), side, code],
					);
				} catch (_) {}
			}
		}
		const summary = await this._getNoteRatingSummary(row.id, uId);
		const tags = await this._reasonTagsForNotes([Number(row.id)]);
		return this._formatNote(row, summary, tags, uId);
	},

	async getNote(noteId, currentUserId = null) {
		const nId = Number(noteId);
		if (!Number.isSafeInteger(nId) || nId <= 0) return null;
		const { rows } = await this.pool.query('SELECT * FROM community_notes WHERE id = $1', [nId]);
		if (!rows[0]) return null;
		const tags = await this._reasonTagsForNotes([nId]);
		const summary = await this._getNoteRatingSummary(nId, currentUserId);
		return this._formatNote(rows[0], summary, tags, currentUserId);
	},

	// 評価の集計は対象ノートの索引走査で引く。全評価の走査に化けると
	// ノート付き投稿の表示が評価総数に比例して重くなる。
	async _noteRatingAggregates(noteIds) {
		if (noteIds.length < 200) {
			const { rows } = await this.pool.query(
				'SELECT note_id, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE helpful)::int AS helpful FROM note_ratings WHERE note_id = ANY($1::int[]) GROUP BY note_id',
				[noteIds],
			);
			return rows;
		}
		return this._withTransaction(async (client) => {
			await client.query('SET LOCAL enable_seqscan = off');
			const { rows } = await client.query(
				'SELECT note_id, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE helpful)::int AS helpful FROM note_ratings WHERE note_id = ANY($1::int[]) GROUP BY note_id',
				[noteIds],
			);
			return rows;
		});
	},

	async listNotesByPost(postId, currentUserId = null, { limit = 100, offset = 0 } = {}) {
		const pId = Number(postId);
		const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 1000);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		const { rows: noteRows } = await this.pool.query(
			'SELECT * FROM community_notes WHERE post_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3',
			[pId, safeLimit, safeOffset],
		);
		if (noteRows.length === 0) return [];
		const noteIds = noteRows.map((r) => Number(r.id));
		const [tags, aggResult, myResult] = await Promise.all([
			this._reasonTagsForNotes(noteIds),
			this._noteRatingAggregates(noteIds).then((rows) => ({ rows })),
			currentUserId != null
				? this.pool.query(
					'SELECT note_id, helpful FROM note_ratings WHERE note_id = ANY($1::int[]) AND user_id = $2',
					[noteIds, Number(currentUserId)],
				)
				: Promise.resolve({ rows: [] }),
		]);
		const byNote = new Map();
		for (const id of noteIds) byNote.set(id, { helpfulCount: 0, totalRatingCount: 0, myRating: null });
		for (const rr of aggResult.rows) {
			const entry = byNote.get(Number(rr.note_id));
			if (!entry) continue;
			entry.totalRatingCount = Number(rr.total) || 0;
			entry.helpfulCount = Number(rr.helpful) || 0;
		}
		for (const rr of myResult.rows) {
			const entry = byNote.get(Number(rr.note_id));
			if (entry) entry.myRating = Boolean(rr.helpful);
		}
		return this._formatNotes(noteRows, byNote, tags, currentUserId);
	},

	async listNotesByPostIds(postIds, currentUserId = null) {
		const ids = [...new Set((postIds || []).map((id) => Number(id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
		const byPost = new Map();
		if (ids.length === 0) return byPost;
		// 一覧表示は投稿ごとに先頭100件まで使うため、取得も投稿ごとに絞る。
		const { rows: noteRows } = await this.pool.query(
			`SELECT * FROM (
				SELECT *, ROW_NUMBER() OVER (PARTITION BY post_id ORDER BY created_at DESC) AS rn
				FROM community_notes WHERE post_id = ANY($1::int[])
			) ranked WHERE rn <= $2 ORDER BY created_at DESC`,
			[ids, 100],
		);
		if (noteRows.length === 0) return byPost;
		const noteIds = noteRows.map((r) => Number(r.id));
		const [tags, aggResult, myResult] = await Promise.all([
			this._reasonTagsForNotes(noteIds),
			this._noteRatingAggregates(noteIds).then((rows) => ({ rows })),
			currentUserId != null
				? this.pool.query(
					'SELECT note_id, helpful FROM note_ratings WHERE note_id = ANY($1::int[]) AND user_id = $2',
					[noteIds, Number(currentUserId)],
				)
				: Promise.resolve({ rows: [] }),
		]);
		const aggRows = aggResult.rows;
		const byNote = new Map();
		for (const id of noteIds) byNote.set(id, { helpfulCount: 0, totalRatingCount: 0, myRating: null });
		for (const rr of aggRows) {
			const entry = byNote.get(Number(rr.note_id));
			if (!entry) continue;
			entry.totalRatingCount = Number(rr.total) || 0;
			entry.helpfulCount = Number(rr.helpful) || 0;
		}
		for (const rr of myResult.rows) {
			const entry = byNote.get(Number(rr.note_id));
			if (entry) entry.myRating = Boolean(rr.helpful);
		}
		const formatted = await this._formatNotes(noteRows, byNote, tags, currentUserId);
		for (let i = 0; i < noteRows.length; i += 1) {
			const pid = Number(noteRows[i].post_id);
			if (!byPost.has(pid)) byPost.set(pid, []);
			byPost.get(pid).push(formatted[i]);
		}
		return byPost;
	},

	async countNotesByUserSince(userId, since) {
		const uId = Number(userId);
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS cnt FROM community_notes WHERE user_id = $1 AND created_at >= $2',
			[uId, since instanceof Date ? since : new Date(since)],
		);
		return Number(rows[0]?.cnt || 0);
	},

	async rateNote({ noteId, userId, helpful, weight = 1, maxRatings = 200, relationManifest = null, expectedRatingVersion = null } = {}) {
		const nId = Number(noteId);
		const uId = Number(userId);
		const help = Boolean(helpful);
		await this._withTransaction(async client => {
			const noteRow=await client.query('SELECT n.id,n.user_id,p.user_id AS post_author_id,n.rating_version FROM community_notes n JOIN posts p ON p.id=n.post_id WHERE n.id=$1 FOR UPDATE OF n',[nId]);
			if (expectedRatingVersion!==null && Number(noteRow.rows[0]?.rating_version)!==expectedRatingVersion) { const error=new Error('投票状態が同時に変更されました');error.code='NOTE_VOTE_CONFLICT';throw error; }
			if (expectedRatingVersion!==null) {
				const covered=new Set(relationManifest?.coveredUserIds || []);
				if (relationManifest?.basis!=='admission-evidence'||relationManifest.complete!==true||!relationManifest.version||!relationManifest.evidenceRef||![uId,Number(noteRow.rows[0]?.user_id),Number(noteRow.rows[0]?.post_author_id)].every(id=>covered.has(id))) throw new Error('関係証跡が不完全です');
			}
			const prior=await client.query('SELECT revision,authorized,legacy FROM note_vote_admissions WHERE note_id=$1 AND user_id=$2 ORDER BY revision DESC LIMIT 1',[nId,uId]);
			const reacceptLegacy=expectedRatingVersion!==null&&prior.rows.length>0&&(prior.rows[0].legacy===true||prior.rows[0].authorized!==true);
			const now = new Date();
			const savedWeight = Math.min(1.5,Math.max(1,weight));
			const changed = await client.query(`INSERT INTO note_ratings(note_id,user_id,helpful,created_at,updated_at,weight)
				 SELECT $1,$2,$3,$6,$6,$4 WHERE EXISTS(SELECT 1 FROM note_ratings WHERE note_id=$1 AND user_id=$2) OR (SELECT COUNT(*) FROM note_ratings WHERE note_id=$1)<$5
				 ON CONFLICT(note_id,user_id) DO UPDATE SET helpful=EXCLUDED.helpful,updated_at=EXCLUDED.updated_at WHERE note_ratings.helpful IS DISTINCT FROM EXCLUDED.helpful OR $7 RETURNING note_id`,[nId,uId,help,savedWeight,maxRatings,now,reacceptLegacy]);
			if (changed.rowCount) {
				const current = await client.query('SELECT weight FROM note_ratings WHERE note_id=$1 AND user_id=$2',[nId,uId]);
				const revision = Number(prior.rows[0]?.revision || 0) + 1;
				await client.query('INSERT INTO note_vote_admissions(note_id,user_id,revision,admitted_at,authorized,weight,evidence_ref,relation_manifest,legacy) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,FALSE)',[nId,uId,revision,now,Boolean(relationManifest&&expectedRatingVersion!==null),Number(current.rows[0].weight),relationManifest&&expectedRatingVersion!==null?`note:${nId}:vote:${uId}:revision:${revision}`:null,relationManifest == null ? null : JSON.stringify(relationManifest)]);
			}
		});
		return this.getRatingsSummary(nId, uId);
	},

	async getNoteVoteEvidence(noteId) {
		const nId = Number(noteId);
		return this._withTransaction(async client=>{
			await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
			const note=await client.query('SELECT rating_version FROM community_notes WHERE id=$1',[nId]);
			if (!note.rows[0]) return null;
			const ratings=await client.query(`SELECT r.user_id,r.helpful,r.created_at,r.updated_at,r.weight,a.revision,a.admitted_at AS cast_at,a.legacy
				FROM note_ratings r LEFT JOIN LATERAL (SELECT revision,admitted_at,legacy FROM note_vote_admissions WHERE note_id=r.note_id AND user_id=r.user_id ORDER BY revision DESC LIMIT 1) a ON TRUE
				WHERE r.note_id=$1 ORDER BY r.user_id`,[nId]);
			const admissions=await client.query('SELECT user_id,revision,admitted_at,authorized,weight,evidence_ref,relation_manifest,legacy FROM note_vote_admissions WHERE note_id=$1 ORDER BY user_id,revision',[nId]);
			return {version:Number(note.rows[0].rating_version),
				ratings:ratings.rows.map(row=>({userId:Number(row.user_id),helpful:row.helpful,weight:Number(row.weight),revision:row.legacy||row.revision==null?null:Number(row.revision),castAt:row.legacy?null:toIsoString(row.cast_at),createdAt:toIsoString(row.created_at),updatedAt:toIsoString(row.updated_at)})),
				admissions:admissions.rows.map(row=>({noteId:nId,userId:Number(row.user_id),revision:Number(row.revision),admittedAt:toIsoString(row.admitted_at),authorized:Boolean(row.authorized),weight:Number(row.weight),evidenceRef:row.evidence_ref,relationManifest:typeof row.relation_manifest==='string'?JSON.parse(row.relation_manifest):row.relation_manifest,legacy:Boolean(row.legacy)})),
			};
		});
	},

	async getNoteConsensusHistories(input) {
		const {sql,values}=historyQuery(input,'postgres');
		const {rows}=await this.pool.query(sql,values);
		return mapHistoryRows(rows);
	},

	async getRatingsSummary(noteIdOrObj, userId = null) {
		let noteId = noteIdOrObj;
		let uid = userId;
		if (noteIdOrObj && typeof noteIdOrObj === 'object') {
			noteId = noteIdOrObj.noteId ?? noteIdOrObj.id;
			uid = noteIdOrObj.userId ?? noteIdOrObj.user_id ?? uid;
		}
		const nId = Number(noteId);
		const { rows } = await this.pool.query('SELECT helpful, COUNT(*)::int cnt FROM note_ratings WHERE note_id=$1 GROUP BY helpful', [nId]);
		let helpfulCount = 0;
		let total = 0;
		for (const r of rows) {
			const c = Number(r.cnt) || 0;
			total += c;
			if (r.helpful === true) helpfulCount += c;
		}
		let myRating = null;
		if (uid != null) {
			const r = await this.pool.query('SELECT helpful FROM note_ratings WHERE note_id=$1 AND user_id=$2', [nId, Number(uid)]);
			if (r.rows[0]) myRating = Boolean(r.rows[0].helpful);
		}
		return { helpfulCount, totalRatingCount: total, myRating };
	},

	async deleteNote(noteId) {
		const { rowCount } = await this.pool.query('DELETE FROM community_notes WHERE id = $1', [Number(noteId)]);
		return (rowCount || 0) > 0;
	},

	async listEngagedUsersByPost(postId) {
		const { rows } = await this.pool.query(
			`SELECT user_id FROM likes WHERE post_id = $1
			 UNION SELECT user_id FROM stars WHERE post_id = $1
			 UNION SELECT user_id FROM reposts WHERE post_id = $1
			 UNION SELECT user_id FROM posts WHERE reply_to = $1`,
			[Number(postId)],
		);
		return rows.map((r) => Number(r.user_id)).filter(Number.isSafeInteger);
	},

	async listEngagedUsersByPostPage(postId,{afterUserId=0,limit=500}={}) {
		const {rows}=await this.pool.query(`SELECT user_id FROM (
			SELECT user_id FROM likes WHERE post_id=$1 AND user_id>$2
			UNION SELECT user_id FROM stars WHERE post_id=$1 AND user_id>$2
			UNION SELECT user_id FROM reposts WHERE post_id=$1 AND user_id>$2
			UNION SELECT user_id FROM posts WHERE reply_to=$1 AND user_id>$2
		) engaged ORDER BY user_id LIMIT $3`,[Number(postId),Number(afterUserId),Math.min(500,Math.max(1,Number(limit)||500))]);
		return rows.map(row=>Number(row.user_id)).filter(Number.isSafeInteger);
	},

	async getUserFollows(userId) {
		const { rows } = await this.pool.query('SELECT following_id FROM follows WHERE follower_id = $1', [Number(userId)]);
		return rows.map((r) => Number(r.following_id)).filter(Number.isSafeInteger);
	},

	async getNoteRelevanceContext(userIds,authorId) {
		const ids=[...new Set([...userIds.map(Number),Number(authorId)])];if(!ids.length)return {users:[],followingByUser:new Map(),sharedUserIds:new Set()};
		const [users,relations]=await Promise.all([
			this.getUsersByIds(ids),
			this.pool.query(`WITH candidates AS (SELECT unnest($1::int[]) AS user_id), counts AS (
				SELECT follower_id,COUNT(*)::int AS total FROM follows WHERE follower_id=ANY($3::int[]) GROUP BY follower_id
			), intersection_counts AS (
				SELECT f.follower_id AS user_id,COUNT(*)::int AS total FROM follows f JOIN follows a ON a.following_id=f.following_id AND a.follower_id=$2 WHERE f.follower_id=ANY($1::int[]) GROUP BY f.follower_id
			), shared AS (
				SELECT candidate.user_id FROM candidates candidate WHERE
				EXISTS(SELECT 1 FROM group_memberships a JOIN group_memberships b ON a.group_id=b.group_id WHERE a.user_id=candidate.user_id AND b.user_id=$2 AND a.status='active' AND b.status='active') OR
				EXISTS(SELECT 1 FROM dm_channels d WHERE d.participants @> ARRAY[candidate.user_id,$2]::int[]) OR
				EXISTS(SELECT 1 FROM group_dms d WHERE d.member @> ARRAY[candidate.user_id,$2]::int[])
			)
			SELECT candidates.user_id,COALESCE(counts.total,0) AS user_total,COALESCE(author.total,0) AS author_total,COALESCE(intersection_counts.total,0) AS overlap,shared.user_id IS NOT NULL AS shared
			FROM candidates LEFT JOIN counts ON counts.follower_id=candidates.user_id LEFT JOIN counts author ON author.follower_id=$2
			LEFT JOIN intersection_counts ON intersection_counts.user_id=candidates.user_id LEFT JOIN shared ON shared.user_id=candidates.user_id`,[userIds.map(Number),Number(authorId),ids]),
		]);
		const sharedUserIds=new Set(),relevanceByUser=new Map();for(const row of relations.rows){const id=Number(row.user_id),union=Number(row.user_total)+Number(row.author_total)-Number(row.overlap);const shared=Boolean(row.shared);if(shared)sharedUserIds.add(id);relevanceByUser.set(id,(union?Number(row.overlap)/union:0)+(shared?0.2:0));}
		return {users,relevanceByUser,sharedUserIds};
	},

	async createNoteDistribution(data = {}) {
		const noteId = Number(data.noteId ?? data.note_id);
		const userId = Number(data.userId ?? data.user_id);
		const tier = Number(data.tier ?? 1);
		const notified = Boolean(data.notified ?? false);
		await this.pool.query(
			`INSERT INTO note_distribution (note_id, user_id, tier, notified, created_at)
			 VALUES ($1,$2,$3,$4,NOW()) ON CONFLICT (note_id, user_id) DO UPDATE SET tier=$3, notified=$4`,
			[noteId, userId, tier, notified],
		);
		const { rows } = await this.pool.query('SELECT * FROM note_distribution WHERE note_id=$1 AND user_id=$2', [noteId, userId]);
		return rows[0] ? {
				noteId: Number(rows[0].note_id),
				userId: Number(rows[0].user_id),
				tier: Number(rows[0].tier),
				notified: Boolean(rows[0].notified),
				createdAt: toIsoString(rows[0].created_at),
			} : null;
	},

	async getNoteDistribution(noteId, userId) {
		const { rows } = await this.pool.query('SELECT * FROM note_distribution WHERE note_id=$1 AND user_id=$2', [Number(noteId), Number(userId)]);
		return rows[0] ? {noteId:Number(rows[0].note_id),userId:Number(rows[0].user_id),tier:Number(rows[0].tier),notified:Boolean(rows[0].notified),createdAt:toIsoString(rows[0].created_at)} : null;
	},

	async getNoteDistributionStates(noteId,userIds) {
		if(!userIds.length)return [];
		const {rows}=await this.pool.query('SELECT note_id,user_id,tier,notified,created_at FROM note_distribution WHERE note_id=$1 AND user_id=ANY($2::int[])',[Number(noteId),userIds.map(Number)]);
		return rows.map(r=>({noteId:Number(r.note_id),userId:Number(r.user_id),tier:Number(r.tier),notified:Boolean(r.notified),createdAt:toIsoString(r.created_at)}));
	},

	async listNoteDistributionsByNote(noteId) {
		const { rows } = await this.pool.query('SELECT * FROM note_distribution WHERE note_id=$1', [Number(noteId)]);
		return rows.map((r) => ({
				noteId: Number(r.note_id),
				userId: Number(r.user_id),
				tier: Number(r.tier),
				notified: Boolean(r.notified),
				createdAt: toIsoString(r.created_at),
			}));
	},

	async listNoteDistributionsByUser(userId) {
		const { rows } = await this.pool.query('SELECT * FROM note_distribution WHERE user_id=$1', [Number(userId)]);
		return rows.map((r) => ({
				noteId: Number(r.note_id),
				userId: Number(r.user_id),
				tier: Number(r.tier),
				notified: Boolean(r.notified),
				createdAt: toIsoString(r.created_at),
			}));
	},

	async listNoteDistributionsByUserForNotes(userId, noteIds) {
		const ids = [...new Set((noteIds || []).map(Number).filter(Number.isSafeInteger))];
		if (ids.length === 0) return [];
		const { rows } = await this.pool.query('SELECT note_id, user_id FROM note_distribution WHERE user_id=$1 AND note_id = ANY($2::int[])', [Number(userId), ids]);
		return rows.map((r) => ({ noteId: Number(r.note_id), userId: Number(r.user_id) }));
	},

	async getNoteDistributionSummaryByNote(noteId) {
		const { rows } = await this.pool.query('SELECT user_id FROM note_distribution WHERE note_id=$1', [Number(noteId)]);
		const userIds = rows.map((r) => Number(r.user_id)).filter(Number.isSafeInteger);
		return { count: userIds.length, userIds };
	},

	async hasUserEngagedWithPosts(postIds, userId) {
		const ids = [...new Set((postIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
		const engaged = new Set();
		for (let offset = 0; offset < ids.length; offset += 1000) {
			const chunk = ids.slice(offset, offset + 1000);
			const { rows } = await this.pool.query(
				`SELECT post_id FROM likes WHERE post_id = ANY($1::int[]) AND user_id = $2
				 UNION SELECT post_id FROM stars WHERE post_id = ANY($1::int[]) AND user_id = $2
				 UNION SELECT post_id FROM reposts WHERE post_id = ANY($1::int[]) AND user_id = $2
				 UNION SELECT reply_to AS post_id FROM posts WHERE reply_to = ANY($1::int[]) AND user_id = $2`,
				[chunk, Number(userId)],
			);
			for (const row of rows) engaged.add(Number(row.post_id));
		}
		return engaged;
	},

	async hasUserEngagedWithPost(postId, userId) {
		const { rows } = await this.pool.query(
			`SELECT 1 AS hit FROM (
				SELECT user_id FROM likes WHERE post_id = $1 AND user_id = $2
				UNION SELECT user_id FROM stars WHERE post_id = $1 AND user_id = $2
				UNION SELECT user_id FROM reposts WHERE post_id = $1 AND user_id = $2
				UNION SELECT user_id FROM posts WHERE reply_to = $1 AND user_id = $2
			) engaged LIMIT 1`,
			[Number(postId), Number(userId)],
		);
		return rows.length > 0;
	},

	// ノート著者全員分の関連度材料をまとめて取る。著者ごとの
	// getCommonFollowData と getSharedGroupMembership の組と同じ値を返す。
	// 大きな1クエリは計画だけで重いため、フォロー分と共有分を分けて並行に引く。
	async getNoteRelevanceData(userId, authorIds) {
		const uid = Number(userId);
		const ids = [...new Set((authorIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
		const result = new Map();
		for (let offset = 0; offset < ids.length; offset += 500) {
			const chunk = ids.slice(offset, offset + 500);
			const [followRows, sharedRows] = await Promise.all([
				this.pool.query(
					`SELECT a.author_id,
						(SELECT COUNT(*)::int FROM follows f1
							JOIN follows f2 ON f2.following_id = f1.following_id AND f2.follower_id = a.author_id
							WHERE f1.follower_id = $1) AS common_count,
						(SELECT COUNT(*)::int FROM follows WHERE follower_id = a.author_id) AS author_count,
						(SELECT COUNT(*)::int FROM follows WHERE follower_id = $1) AS user_count
					FROM unnest($2::int[]) AS a(author_id)`,
					[uid, chunk],
				).then(({ rows }) => rows),
				this.pool.query(
					`SELECT a.author_id,
						(SELECT COUNT(*)::int FROM group_memberships gm
							JOIN group_memberships vg ON vg.group_id = gm.group_id
								AND vg.user_id = $1 AND vg.status = 'active'
							WHERE gm.user_id = a.author_id AND gm.status = 'active')
						+ (SELECT COUNT(*)::int FROM dm_channels WHERE participants @> ARRAY[$1::int, a.author_id])
						+ (SELECT COUNT(*)::int FROM group_dms WHERE member @> ARRAY[$1::int, a.author_id]) AS shared_total
					FROM unnest($2::int[]) AS a(author_id)`,
					[uid, chunk],
				).then(({ rows }) => rows),
			]);
			const sharedByAuthor = new Map(sharedRows.map((row) => [Number(row.author_id), Number(row.shared_total) || 0]));
			for (const row of followRows) {
				const authorId = Number(row.author_id);
				result.set(authorId, {
					commonCount: Number(row.common_count) || 0,
					userCount: Number(row.user_count) || 0,
					authorCount: Number(row.author_count) || 0,
					sharedTotal: sharedByAuthor.get(authorId) || 0,
				});
			}
		}
		return result;
	},

	async updateNoteDistribution(noteId, userId, fields = {}) {
		const sets = [];
		const params = [];
		let idx = 1;
		if (fields.tier != null) { sets.push(`tier=$${idx++}`); params.push(Number(fields.tier)); }
		if (fields.notified != null) { sets.push(`notified=$${idx++}`); params.push(Boolean(fields.notified)); }
		if (sets.length === 0) return this.getNoteDistribution(noteId, userId);
		params.push(Number(noteId), Number(userId));
		await this.pool.query(`UPDATE note_distribution SET ${sets.join(',')} WHERE note_id=$${idx++} AND user_id=$${idx}`, params);
		return this.getNoteDistribution(noteId, userId);
	},

	async upsertNoteDistribution(data = {}) {
		return this.createNoteDistribution(data);
	},

	async upsertNoteDistributions(rows=[]) {
		for(let offset=0;offset<rows.length;offset+=500){const batch=rows.slice(offset,offset+500);if(!batch.length)continue;
			await this.pool.query(`INSERT INTO note_distribution(note_id,user_id,tier,notified,created_at)
				SELECT * FROM UNNEST($1::int[],$2::int[],$3::int[],$4::boolean[],$5::timestamptz[])
				ON CONFLICT(note_id,user_id) DO UPDATE SET tier=EXCLUDED.tier,notified=EXCLUDED.notified`,[
				batch.map(r=>Number(r.noteId)),batch.map(r=>Number(r.userId)),batch.map(r=>Number(r.tier??1)),batch.map(r=>Boolean(r.notified)),batch.map(()=>new Date()),
			]);
		}return rows;
	},

	async deleteNoteDistribution(noteId, userId = null) {
		if (userId == null) {
			await this.pool.query('DELETE FROM note_distribution WHERE note_id=$1', [Number(noteId)]);
		} else {
			await this.pool.query('DELETE FROM note_distribution WHERE note_id=$1 AND user_id=$2', [Number(noteId), Number(userId)]);
		}
		return true;
	},

	async updateNote(noteId, fields = {}) {
		const sets = [];
		const params = [];
		let idx = 1;
		if (fields.status != null) { sets.push(`status=$${idx++}`); params.push(String(fields.status)); }
		if (fields.stage != null) { sets.push(`stage=$${idx++}`); params.push(Number(fields.stage)); }
		if (fields.publishedAt != null || fields.published_at != null) {
			const v = fields.publishedAt ?? fields.published_at;
			sets.push(`published_at=$${idx++}`); params.push(v ? new Date(v) : null);
		}
		if (sets.length === 0) return this.getNote(noteId);
		sets.push('updated_at=NOW()');
		params.push(Number(noteId));
		const { rows } = await this.pool.query(`UPDATE community_notes SET ${sets.join(',')} WHERE id=$${idx} RETURNING *`, params);
		if (!rows[0]) return null;
		const tags = await this._reasonTagsForNotes([Number(noteId)]);
		const summary = await this._getNoteRatingSummary(noteId);
		return this._formatNote(rows[0], summary, tags);
	},

	async listNoteReasonTagDefs({ side } = {}) {
		const params = [];
		let sql = 'SELECT code, side, label_ja, description, sort_order FROM note_reason_tag_defs WHERE enabled = TRUE';
		if (side) {
			params.push(String(side));
			sql += ` AND side = $${params.length}`;
		}
		sql += ' ORDER BY sort_order ASC, code ASC';
		const { rows } = await this.pool.query(sql, params);
		return rows.map((r) => ({
			code: r.code,
			side: r.side,
			label: r.label_ja,
			description: r.description ?? null,
			sortOrder: Number(r.sort_order) || 0,
		}));
	},

	async saveNoteRatingReasons({ noteId, userId, codes = [] } = {}) {
		const nId = Number(noteId);
		const uId = Number(userId);
		const unique = [...new Set((Array.isArray(codes) ? codes : []).map((c) => String(c || '').trim()).filter(Boolean))];
		await this._withTransaction(async (client) => {
			await client.query('DELETE FROM note_rating_reasons WHERE note_id = $1 AND user_id = $2', [nId, uId]);
			for (const code of unique) {
				await client.query(
					`INSERT INTO note_rating_reasons (note_id, user_id, code, created_at)
					 VALUES ($1,$2,$3,NOW())
					 ON CONFLICT (note_id, user_id, code) DO NOTHING`,
					[nId, uId, code],
				);
			}
		});
		return unique;
	},
};

module.exports = { methods };
