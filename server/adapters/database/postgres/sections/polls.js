'use strict';

const crypto = require('crypto');
const { toIsoString } = require('./rowUtils');

const methods = {
	_formatPoll(pollRow, voteRows = [], currentUserId = null) {
		if (!pollRow) return null;
		const parsedUserId = currentUserId != null ? String(currentUserId).trim() : null;
		const validUserId = parsedUserId && /^[A-Za-z0-9_-]+$/.test(parsedUserId) ? parsedUserId : null;
		const voteCounts = new Map();
		const otherVotes = [];
		const myVotes = [];
		let myOtherText = null;
		const uniqueVoters = new Set();
		for (const vote of voteRows) {
			const vUserId = String(vote.user_id);
			uniqueVoters.add(vUserId);
			const optId = Number(vote.option_id);
			voteCounts.set(optId, (voteCounts.get(optId) || 0) + 1);
			if (optId === -1 && vote.other_text) {
				otherVotes.push({ text: String(vote.other_text) });
			}
			if (validUserId && vUserId === validUserId) {
				myVotes.push(optId);
				if (optId === -1 && vote.other_text) myOtherText = String(vote.other_text);
			}
		}
		return this._formatPollWithAggregates(pollRow, {
			voteCounts,
			otherVotes,
			myVotes,
			myOtherText,
			totalVotes: voteRows.length,
			totalVoters: uniqueVoters.size,
		});
	},

	_formatPollWithAggregates(pollRow, aggregates) {
		if (!pollRow) return null;
		let rawOptions = [];
		if (Array.isArray(pollRow.options)) {
			rawOptions = pollRow.options;
		} else if (typeof pollRow.options === 'string') {
			try {
				rawOptions = JSON.parse(pollRow.options);
			} catch (_) {
				rawOptions = [];
			}
		}
		const { voteCounts, otherVotes, myVotes, myOtherText } = aggregates;
		const isExpired = Boolean(pollRow.expires_at && new Date(pollRow.expires_at) <= new Date()) || Boolean(pollRow.closed);
		const hasVoted = myVotes.length > 0;
		const showResultsBeforeVoting = Boolean(pollRow.show_results_before_voting);
		// 投票前に結果を出さない投票は、集計値も出さない。
		const revealResults = isExpired || hasVoted || showResultsBeforeVoting;
		const totalVotes = revealResults ? aggregates.totalVotes : 0;
		const totalVoters = revealResults ? aggregates.totalVoters : 0;
		const options = rawOptions.map((opt) => {
			const id = Number(opt.id);
			const count = revealResults ? (voteCounts.get(id) || 0) : 0;
			return {
				id,
				text: String(opt.text || ''),
				votes_count: count,
				percentage: totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0,
			};
		});
		const otherCount = revealResults ? (voteCounts.get(-1) || 0) : 0;
		return {
			id: String(pollRow.id),
			post_id: String(pollRow.post_id),
			user_id: String(pollRow.user_id),
			title: String(pollRow.title || ''),
			options,
			allow_multiple: Boolean(pollRow.allow_multiple),
			allow_other: Boolean(pollRow.allow_other),
			show_results_before_voting: showResultsBeforeVoting,
			other_count: otherCount,
			other_percentage: totalVotes > 0 ? Math.round((otherCount / totalVotes) * 100) : 0,
			other_votes: revealResults ? otherVotes : [],
			total_votes: totalVotes,
			total_voters: totalVoters,
			my_votes: myVotes,
			my_other_text: myOtherText,
			has_voted: hasVoted,
			expires_at: pollRow.expires_at ? toIsoString(pollRow.expires_at) : null,
			is_expired: isExpired,
			closed: Boolean(pollRow.closed),
			created_at: toIsoString(pollRow.created_at),
		};
	},

	// 票は集計値と、表示に必要な分だけを取得する。
	async _fetchPollAggregates(pollRows, currentUserId = null, queryable = this.pool) {
		const parsedUserId = currentUserId != null ? String(currentUserId).trim() : null;
		const validUserId = parsedUserId && /^[A-Za-z0-9_-]+$/.test(parsedUserId) ? parsedUserId : null;
		const ids = pollRows.map((r) => String(r.id));
		const aggregates = new Map(ids.map((id) => [id, {
			voteCounts: new Map(), otherVotes: [], myVotes: [], myOtherText: null, totalVotes: 0, totalVoters: 0,
		}]));
		const otherVisibleIds = pollRows
			.filter((r) => Boolean(r.expires_at && new Date(r.expires_at) <= new Date()) || Boolean(r.closed) || Boolean(r.show_results_before_voting))
			.map((r) => String(r.id));
		const countRows = await queryable.query(
			`SELECT poll_id::text AS poll_id, option_id, COUNT(*)::int AS count
			 FROM poll_votes WHERE poll_id::text = ANY($1::text[])
			 GROUP BY poll_id, option_id`,
			[ids],
		).then((r) => r.rows);
		const totalRows = await queryable.query(
			`SELECT poll_id::text AS poll_id, COUNT(*)::int AS total_votes,
			 COUNT(DISTINCT user_id)::int AS total_voters
			 FROM poll_votes WHERE poll_id::text = ANY($1::text[])
			 GROUP BY poll_id`,
			[ids],
		).then((r) => r.rows);
		const detailRows = await queryable.query(
			`SELECT poll_id::text AS poll_id, user_id, option_id, other_text
			 FROM poll_votes
			 WHERE poll_id::text = ANY($1::text[])
			 AND ((poll_id::text = ANY($3::text[]) AND option_id = -1 AND other_text IS NOT NULL AND other_text <> '')
			   OR ($2::text IS NOT NULL AND user_id::text = $2::text))
			 ORDER BY ctid`,
			[ids, validUserId, otherVisibleIds],
		).then((r) => r.rows);
		for (const row of countRows) {
			const agg = aggregates.get(String(row.poll_id));
			if (agg) agg.voteCounts.set(Number(row.option_id), Number(row.count) || 0);
		}
		for (const row of totalRows) {
			const agg = aggregates.get(String(row.poll_id));
			if (!agg) continue;
			agg.totalVotes = Number(row.total_votes) || 0;
			agg.totalVoters = Number(row.total_voters) || 0;
		}
		const applyDetail = (row) => {
			const agg = aggregates.get(String(row.poll_id));
			if (!agg) return;
			const vUserId = String(row.user_id);
			const optId = Number(row.option_id);
			if (optId === -1 && row.other_text) {
				agg.otherVotes.push({ text: String(row.other_text) });
			}
			if (validUserId && vUserId === validUserId) {
				agg.myVotes.push(optId);
				if (optId === -1 && row.other_text) agg.myOtherText = String(row.other_text);
			}
		};
		for (const row of detailRows) applyDetail(row);
		// 投票済みで結果が見える分は、その他の票を後から補う。
		const missingOtherIds = ids.filter((id) => {
			const agg = aggregates.get(id);
			return !otherVisibleIds.includes(id) && agg.myVotes.length > 0 && (agg.voteCounts.get(-1) || 0) > 0;
		});
		if (missingOtherIds.length > 0) {
			const { rows } = await queryable.query(
				`SELECT poll_id::text AS poll_id, user_id, option_id, other_text
				 FROM poll_votes
				 WHERE poll_id::text = ANY($1::text[])
				 AND option_id = -1 AND other_text IS NOT NULL AND other_text <> ''
				 ORDER BY ctid`,
				[missingOtherIds],
			);
			for (const id of missingOtherIds) aggregates.get(id).otherVotes = [];
			for (const row of rows) {
				const agg = aggregates.get(String(row.poll_id));
				if (agg) agg.otherVotes.push({ text: String(row.other_text) });
			}
		}
		return aggregates;
	},

	async createPoll({
		id = null,
		postId,
		userId,
		title,
		options,
		allowMultiple = false,
		allowOther = false,
		showResultsBeforeVoting = true,
		expiresAt = null,
	}) {
		// 選択肢IDは保存時に連番へそろえる。指定値の重複や「その他」との衝突を残さない。
		const normOptions = Array.isArray(options)
			? options
				.map((opt) => String(opt && typeof opt === 'object' ? (opt.text ?? '') : opt).trim())
				.filter((text) => text.length > 0)
				.map((text, idx) => ({ id: idx + 1, text }))
			: [];

		if (normOptions.length < 2) {
			throw new Error('投票には最低2つの選択肢が必要です');
		}

		const pollId = id != null
			? (Number(id) || String(id).trim())
			: crypto.randomInt(100000000000, 999999999999);
		const pId = Number(postId) || String(postId).trim();
		const uId = Number(userId) || String(userId).trim();

		const { rows } = await this.pool.query(
			`INSERT INTO polls (id, post_id, user_id, title, options, allow_multiple, allow_other, show_results_before_voting, expires_at)
			 VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)
			 RETURNING *`,
			[
				pollId,
				pId,
				uId,
				String(title || '').trim() || '投票',
				JSON.stringify(normOptions),
				Boolean(allowMultiple),
				Boolean(allowOther),
				Boolean(showResultsBeforeVoting),
				expiresAt ? toIsoString(expiresAt) : null,
			],
		);
		return this._formatPoll(rows[0], [], uId);
	},

	async getPollPostId(pollId) {
		const pId = pollId != null ? String(pollId).trim() : '';
		if (!/^[A-Za-z0-9_-]+$/.test(pId)) return null;
		const { rows } = await this.pool.query('SELECT post_id FROM polls WHERE id::text = $1', [pId]);
		return rows[0]?.post_id == null ? null : String(rows[0].post_id);
	},

	async getPollById(pollId, currentUserId = null) {
		const pId = pollId != null ? String(pollId).trim() : '';
		if (!/^[A-Za-z0-9_-]+$/.test(pId)) return null;

		const { rows: pollRows } = await this.pool.query(
			'SELECT * FROM polls WHERE id::text = $1',
			[pId],
		);
		if (!pollRows[0]) return null;

		const aggregates = await this._fetchPollAggregates(pollRows, currentUserId);
		return this._formatPollWithAggregates(pollRows[0], aggregates.get(String(pollRows[0].id)));
	},

	async getPollsByIds(pollIds, currentUserId = null) {
		const ids = [...new Set((pollIds || []).map((id) => String(id).trim()).filter((id) => /^[A-Za-z0-9_-]+$/.test(id)))];
		if (ids.length === 0) return new Map();

		const { rows: pollRows } = await this.pool.query(
			'SELECT * FROM polls WHERE id::text = ANY($1::text[])',
			[ids],
		);
		if (pollRows.length === 0) return new Map();

		const aggregates = await this._fetchPollAggregates(pollRows, currentUserId);

		const map = new Map();
		for (const pollRow of pollRows) {
			const formatted = this._formatPollWithAggregates(pollRow, aggregates.get(String(pollRow.id)));
			if (formatted) map.set(String(pollRow.id), formatted);
		}
		return map;
	},

	async votePoll({ pollId, userId, optionIds = [], otherText = null }) {
		const pId = pollId != null ? String(pollId).trim() : '';
		const uId = userId != null ? String(userId).trim() : '';
		if (!/^[A-Za-z0-9_-]+$/.test(pId) || !/^[A-Za-z0-9_-]+$/.test(uId)) {
			throw Object.assign(new Error('無効なパラメータです'), { statusCode: 400 });
		}

		return this._withTransaction(async (client) => {
			const { rows: pollRows } = await client.query(
				'SELECT * FROM polls WHERE id::text = $1 FOR UPDATE',
				[pId],
			);
			const poll = pollRows[0];
			if (!poll) throw Object.assign(new Error('投票が見つかりません'), { statusCode: 400 });

			const isExpired = Boolean(poll.expires_at && new Date(poll.expires_at) <= new Date()) || Boolean(poll.closed);
			if (isExpired) throw Object.assign(new Error('この投票は既に終了しています'), { statusCode: 400 });

			let rawOptions = [];
			if (Array.isArray(poll.options)) {
				rawOptions = poll.options;
			} else if (typeof poll.options === 'string') {
				try {
					rawOptions = JSON.parse(poll.options);
				} catch (_) {
					rawOptions = [];
				}
			}

			const validOptionIds = new Set(rawOptions.map((o) => Number(o.id)));
			if (poll.allow_other) {
				validOptionIds.add(-1); // その他用のID
			}

			let targetOptionIds = [...new Set((optionIds || []).map(Number).filter((id) => validOptionIds.has(id)))];
			const isOtherSelected = targetOptionIds.includes(-1);
			const sanitizedOtherText = isOtherSelected && typeof otherText === 'string' ? otherText.trim().slice(0, 200) : null;

			if (targetOptionIds.length === 0) {
				throw Object.assign(new Error('選択肢を1つ以上選択してください'), { statusCode: 400 });
			}

			if (!poll.allow_multiple && targetOptionIds.length > 1) {
				targetOptionIds = [targetOptionIds[0]];
			}

			// 既存の投票を削除
			await client.query(
				'DELETE FROM poll_votes WHERE poll_id::text = $1 AND user_id::text = $2',
				[String(poll.id), uId],
			);

			// 新規投票を挿入
			const now = new Date().toISOString();
			const voteIds = targetOptionIds.map(() => crypto.randomInt(100000000000, 999999999999));
			await client.query(
				`INSERT INTO poll_votes (id, poll_id, user_id, option_id, other_text, created_at)
				 SELECT votes.id, $2::text, $3::integer, votes.option_id,
				        CASE WHEN votes.option_id = -1 THEN $5::text ELSE NULL END,
				        $6::timestamptz
				 FROM unnest($1::text[], $4::integer[]) WITH ORDINALITY AS votes(id, option_id, position)
				 ORDER BY votes.position`,
				[voteIds, poll.id, Number(uId) || uId, targetOptionIds, sanitizedOtherText, now],
			);

			const aggregates = await this._fetchPollAggregates([poll], uId, client);
			return this._formatPollWithAggregates(poll, aggregates.get(String(poll.id)));
		});
	},

	async getExpiredUnnotifiedPolls() {
		const { rows } = await this.pool.query(
			`SELECT * FROM polls
			 WHERE expires_at IS NOT NULL AND expires_at <= NOW() AND closed_notified = FALSE
			 LIMIT 50`,
		);
		return rows;
	},

	async markPollClosedNotified(pollId) {
		const pId = Number(pollId);
		if (!Number.isFinite(pId) || pId <= 0) return;

		await this.pool.query(
			'UPDATE polls SET closed = TRUE, closed_notified = TRUE WHERE id = $1',
			[pId],
		);
	},

	async getPollVoters(pollId, { limit = 500, offset = 0 } = {}) {
		const pId = pollId != null ? String(pollId).trim() : '';
		if (!/^[A-Za-z0-9_-]+$/.test(pId)) return [];
		const safeLimit = Math.max(1, Math.min(Math.trunc(Number(limit)) || 500, 1000));
		const safeOffset = Math.max(0, Math.trunc(Number(offset)) || 0);

		const { rows } = await this.pool.query(
			'SELECT DISTINCT user_id FROM poll_votes WHERE poll_id::text = $1 ORDER BY user_id LIMIT $2 OFFSET $3',
			[pId, safeLimit, safeOffset],
		);
		return rows.map((r) => String(r.user_id)).filter((id) => /^[A-Za-z0-9_-]+$/.test(id));
	},
};

module.exports = { methods };
