'use strict';

const methods = {
	// 閲覧者に見えない投稿を ID 一覧の段階で落とす条件断片。
	// JS 側の可視性判定が最終判断として残るため、ここでは JS が必ず落とす
	// ものだけを落とす。alias は posts 行の別名。values へ値を追加し $n で参照する。
	// flags: block, locked（相互フォロー・返信先著者・本人は残す。グループ投稿には適用しない）,
	// scheduled, shadow（フォロー外のみ）, muted, groupMember, excludeViewerPosts
	_viewerPostExclusionSql(alias, values, viewerId, flags = {}) {
		const viewer = Number(viewerId);
		if (!Number.isInteger(viewer) || viewer <= 0) return '';
		const hasFlag = flags.block || flags.locked || flags.scheduled || flags.shadow
			|| flags.muted || flags.groupMember || flags.excludeViewerPosts;
		if (!hasFlag) return '';
		const a = alias ? `${alias}.` : '';
		// Only callers with an outer equality (posts.user_id = $n) may supply this.
		// Constant author predicates become one-time checks, not per-post lookups.
		const authorParam = flags.fixedAuthorParam;
		const author = Number.isInteger(authorParam) && authorParam > 0 && authorParam <= values.length
			? '$' + authorParam + '::int' : a + 'user_id';
		const lateAlias = flags.publicSearch && flags.publicSearchLateAlias;
		const row = lateAlias ? `${lateAlias}.` : a;
		values.push(viewer, JSON.stringify([viewer]), JSON.stringify([String(viewer)]));
		const v = values.length - 2;
		const vj = values.length - 1;
		const vs = values.length;
		const parts = [];
		const rowParts = lateAlias ? [] : parts;
		if (flags.block) {
			if (flags.publicSearch) {
				parts.push(`(${author} = $${v} OR (${author}::text NOT IN (
					SELECT CASE WHEN jsonb_typeof(blocked.value) = 'number'
						THEN trim_scale((blocked.value #>> '{}')::numeric)::text ELSE blocked.value #>> '{}' END
					FROM users viewer_user CROSS JOIN LATERAL jsonb_array_elements(viewer_user."block") blocked(value)
					WHERE viewer_user.id = $${v} AND jsonb_typeof(blocked.value) IN ('number', 'string')
				) AND ${author} NOT IN (
					SELECT id FROM users WHERE "block" @> $${vj}::jsonb OR "block" @> $${vs}::jsonb
				)))`);
			} else if (Array.isArray(flags.viewerBlockIds)) {
				values.push([...flags.viewerBlockIds]);
				const vb = values.length;
				parts.push(`(${author} = $${v} OR (NOT (${author} = ANY($${vb}::int[]))
					AND NOT EXISTS (
						SELECT 1 FROM users author_user WHERE author_user.id = ${author}
						  AND (author_user."block" @> $${vj}::jsonb OR author_user."block" @> $${vs}::jsonb)
					)))`);
			} else {
				parts.push(`(${author} = $${v} OR (NOT EXISTS (
					SELECT 1 FROM users viewer_user WHERE viewer_user.id = $${v}
					  AND (viewer_user."block" @> jsonb_build_array(${author})
						OR viewer_user."block" @> jsonb_build_array(${author}::text))
				) AND NOT EXISTS (
					SELECT 1 FROM users author_user WHERE author_user.id = ${author}
					  AND (author_user."block" @> $${vj}::jsonb OR author_user."block" @> $${vs}::jsonb)
				)))`);
			}
		}
		// 候補索引で絞った行への返信先判定は、閲覧者の全投稿を読む必要がない。
		// 主キーで返信先1件を引く。NULLも既存のWHEREでのINと同じ閲覧結果になる。
		// 別名なしでも外側の posts を明示する。内側の返信先にも reply_to があるため。
		const replyOwner = (prefix) => `EXISTS (SELECT 1 FROM posts parent_post WHERE parent_post.id = ${prefix || 'posts.'}reply_to AND parent_post.user_id = $${v})`;
		if (flags.locked && flags.publicSearch) {
			rowParts.push(`(${row}user_id = $${v}
				OR NOT (COALESCE(${row}lock, false) OR ${row}user_id IN (
					SELECT id FROM users WHERE COALESCE((settings ->> 'lock')::boolean, false)
				))
				OR ${row}user_id IN (
					SELECT f1.following_id FROM follows f1 JOIN follows f2
					  ON f2.follower_id = f1.following_id AND f2.following_id = f1.follower_id
					WHERE f1.follower_id = $${v}
				)
				OR ${flags.publicSearchCandidateLookup ? replyOwner(row) : `${row}reply_to IN (SELECT id FROM posts WHERE user_id = $${v})`})`);
		} else if (flags.locked) {
			parts.push(`(${a}group_id IS NOT NULL OR ${author} = $${v}
				OR NOT (COALESCE(${a}lock, false) OR EXISTS (
					SELECT 1 FROM users author_user WHERE author_user.id = ${author}
					  AND COALESCE((author_user.settings ->> 'lock')::boolean, false)
				))
				OR (EXISTS (SELECT 1 FROM follows f1 WHERE f1.follower_id = $${v} AND f1.following_id = ${author})
					AND EXISTS (SELECT 1 FROM follows f2 WHERE f2.follower_id = ${author} AND f2.following_id = $${v}))
				OR ${replyOwner(a)})`);
		}
		if (flags.scheduled) {
			rowParts.push(`(${row}scheduled_at IS NULL OR ${row}user_id = $${v})`);
		}
		if (flags.shadow && flags.publicSearch) {
			parts.push(`(${a}user_id = $${v} OR ${a}user_id NOT IN (
				SELECT id FROM users WHERE COALESCE(shadow, false)
			) OR ${a}user_id IN (SELECT following_id FROM follows WHERE follower_id = $${v}))`);
		} else if (flags.shadow) {
			parts.push(`(${a}user_id = $${v} OR NOT EXISTS (
				SELECT 1 FROM users author_user WHERE author_user.id = ${a}user_id AND COALESCE(author_user.shadow, false)
			) OR EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $${v} AND f.following_id = ${a}user_id))`);
		}
		if (flags.muted) {
			if (flags.publicSearch) {
				parts.push(`(${a}user_id = $${v} OR ${a}user_id NOT IN (
					SELECT muted_user_id FROM user_mutes WHERE user_id = $${v}
				))`);
			} else if (Array.isArray(flags.viewerMuteIds)) {
				values.push([...flags.viewerMuteIds]);
				const vm = values.length;
				parts.push(`(${a}user_id = $${v} OR NOT (${a}user_id = ANY($${vm}::int[])))`);
			} else {
				parts.push(`(${a}user_id = $${v} OR NOT EXISTS (
					SELECT 1 FROM user_mutes m WHERE m.user_id = $${v} AND m.muted_user_id = ${a}user_id
				))`);
			}
		}
		if (flags.groupMember) {
			parts.push(`(${a}group_id IS NULL OR EXISTS (
				SELECT 1 FROM group_memberships gm WHERE gm.group_id = ${a}group_id AND gm.user_id = $${v} AND gm.status = 'active'
			))`);
		}
		if (flags.excludeViewerPosts) {
			parts.push(`${a}user_id <> $${v}`);
		}
		return lateAlias
			? { covering: parts.join(' AND '), requiresHeap: rowParts.join(' AND ') }
			: parts.join(' AND ');
	},

	// 閲覧者に見せないリポスターを一覧の段階で落とす条件断片。
	// alias は users 行の別名。経路のリポスター判定（ブロック・鍵・検索除外）と同じ。
	_viewerUserExclusionSql(alias, values, viewerId) {
		const viewer = Number(viewerId);
		if (!Number.isInteger(viewer) || viewer <= 0) return '';
		const a = alias ? `${alias}.` : '';
		values.push(viewer, JSON.stringify([viewer]), JSON.stringify([String(viewer)]));
		const v = values.length - 2;
		const vj = values.length - 1;
		const vs = values.length;
		return `(${a}id = $${v} OR (NOT EXISTS (
				SELECT 1 FROM users viewer_user WHERE viewer_user.id = $${v}
				  AND (viewer_user."block" @> jsonb_build_array(${a}id)
				    OR viewer_user."block" @> jsonb_build_array(${a}id::text))
			) AND NOT EXISTS (
				SELECT 1 FROM users author_user WHERE author_user.id = ${a}id
				  AND (author_user."block" @> $${vj}::jsonb OR author_user."block" @> $${vs}::jsonb)
			) AND NOT (COALESCE((${a}settings ->> 'lock')::boolean, false)
				AND NOT (EXISTS (SELECT 1 FROM follows f1 WHERE f1.follower_id = $${v} AND f1.following_id = ${a}id)
					AND EXISTS (SELECT 1 FROM follows f2 WHERE f2.follower_id = ${a}id AND f2.following_id = $${v})))
			AND NOT (COALESCE(${a}shadow, false)
				AND NOT EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $${v} AND f.following_id = ${a}id))))`;
	},
};

module.exports = { methods };
