const { classifySearchWindow, orderedSearchSql } = require('../../../utils/orderedSearchWindow');
const { rewardBadgeNotification } = require('../../../utils/rewardBadgeNotification');
'use strict';

const { buildPostSearchSql } = require('../../../utils/postSearchQuery');

const { Pool } = require('pg');
const crypto = require('crypto');
const DatabaseAdapter = require('../DatabaseAdapter');
const { AttachmentCleanup, trackRemoval } = require('./AttachmentCleanup');
const { formatFollowPage, decodeFollowSearchCursor } = require('../followPage');
const {
	formatNyaitterId,
} = require('../../../utils/nyaitterAddress');
const { selectNyaitterId } = require('../../../utils/nyaitterId');
const appConfig = require('../../../config');
const MemoryBoundedCache = require('../../../utils/MemoryBoundedCache');
const { normalizeTarget, normalizeNotificationActors, mergeNotificationActors } = require('../../../utils/notification');
const { normalizeBlockList } = require('../../../utils/blockList');
const { dmReactionTarget, sameDmReactionTarget, updateDmReactions } = require('../../../utils/dmReactions');
const {
	exportPostgresSnapshot,
	importPostgresSnapshot,
} = require('../../../services/DataMigrationSql');
const { normalizeSnapshot } = require('../../../services/DataMigrationService');
const { scoreRecommendedPosts, buildAffinityProfile } = require('../../../utils/recommendation');
const { TRUST_DECAY_TAU_DAYS } = require('../../../utils/reputationPolicy');
const { normalizePostGenres, genreAffinityKeys } = require('../../../services/PostGenreService');
const { isAgeFeaturesActive } = require('../../../services/AgeEstimateService');
const { isImposter } = require('../../../services/ImposterService');
const { extractViewContent, EXTRACTION_VERSION } = require('../../../utils/viewContent');
const { normalizeScheduledOrigin } = require('../../../utils/scheduledPostOrigin');
const { PostBodyArchiveStore, BLOCK_MAX_POSTS } = require('../../../services/PostBodyArchive');
const { findRelatedWords, TagRelationsCache, RELATIONS_CORPUS_LIMIT } = require('../../../utils/relatedWords');
const { isFuzzyMatch, calculateStringSimilarity } = require('../../../utils/fuzzySearch');
const { encodePostCursor, decodePostCursor } = require('../../../utils/postCursor');
const { normalizeAffinityTags } = require('../../../utils/affinityRecompute');
const { normalizeDmReactions, applyDmReaction } = require('../../../utils/dmReactions');
const { extractPostKeywords } = require('../../../services/PostKeywordService');
const { buildTrendingTags } = require('../../../utils/trendingTags');
const RoaringBitmap = require('../../../utils/roaringBitmap');
const RECENT_VIEWS_MAX = 1000;
const { isHashtagQuery, searchHashtagsInRows } = require('../../../utils/hashtagSearch');

// アーカイブに失敗したポストを再試行対象から外す時間。
const POST_ARCHIVE_FAILURE_HOLD_HOURS = 24;

const FORYOU_RELATIONSHIP_BATCH_COOLDOWN_MS = 60 * 1000;

const GROUP_DM_READ_CACHE_TTL_MS = 2000;
const GROUP_DM_READ_CACHE_MAX_ENTRIES = 1000;

function isSignupInviteHash(value) {
	return typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value);
}

function signupInviteIssueError(code, details = {}) {
	return Object.assign(new Error(code), { code, ...details });
}

// 検索が全フォールバックで制限時間を超えたときは、混雑として 503 にする。
// 呼び出し側のルートは 503 を「検索が混み合っています」として返す。
// 制限時間以外はそのまま返す。
function asSearchBusy(error) {
	if (error?.code !== '57014') return error;
	return Object.assign(new Error('search timed out'), { code: '57014', statusCode: 503, cause: error });
}

function authProviderAlreadyLinkedError() {
	return Object.assign(new Error('この認証情報は既に他のアカウントに紐付けられています。'), {
		status: 409, code: 'auth_provider_already_linked',
	});
}

const ASSIGNED_REPORT_ACCESS_SQL = `EXISTS (
  SELECT 1 FROM users u
  WHERE u.id = r.assigned_admin_id AND COALESCE(u.freeze, '') = ''
    AND CASE WHEN r.target_snapshot->'post'->>'groupId' IS NULL THEN u.admin = TRUE
      ELSE EXISTS (
        SELECT 1 FROM group_memberships gm
        JOIN groups g ON g.id = gm.group_id AND g.deleted_at IS NULL
        LEFT JOIN group_roles gr ON gr.id = gm.role_id AND gr.group_id = gm.group_id
        WHERE gm.user_id = u.id AND gm.status = 'active'
          AND g.id::text = r.target_snapshot->'post'->>'groupId'
          AND (g.owner_id = u.id OR (
            NOT (gr.is_system AND gr.name = 'owner') AND gr.permissions ? 'admin'
          ))
      )
    END
)`;

// migration 032 で追加した集約カラムが未作成の DB かどうか。
// コードだけ先にデプロイされた環境でも DM 一覧を 500 にしないための判定。
function isMissingGroupDmSummaryColumn(error) {
	return error?.code === '42703'
		|| /column .*message_count.* does not exist/i.test(error?.message || '')
		|| /column .*latest_message.* does not exist/i.test(error?.message || '');
}

// LIKE パターン内のワイルドカード（% と _）とエスケープ文字自体を無効化する。
function escapeLikePattern(value) {
	return String(value).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

// 簡易検索のタグ照合先。基本は検索用テキストで、要素単位の部分一致と等価になる。
// JSON 表記そのものに当たってしまう語と、区切り内の空白に当たる空白だけの語は従来形で判定する。
function simpleTagMatchColumn(word) {
	if (/["\\\[\],%_]/.test(word) || word === ' ') return 'tags::text';
	for (const ch of word) {
		const cp = ch.codePointAt(0);
		if (cp < 0x20 || cp === 0x7f) return 'tags::text';
	}
	return 'tags_search_text';
}

// 候補絞り込み用の部分文字列。検索語の先頭1文字を落とすと最初の
// trigram が外れ、その trigram の出現が多い語では候補確認が大幅に速くなる。
// 一致する行は部分文字列にも必ず一致するため、厳密条件と組み合わせれば
// 結果は変わらない。先頭文字が判別に効く語では逆に候補が膨らむため、
// 単独では使わず他のプランと競走させる。大文字小文字の変換が文字単位で
// 閉じる ASCII の語だけに限る。
// 順序走査でタグを判定する列。小文字化済みの検索用テキストはそのまま使い、
// 従来形の列だけ行ごとに小文字化する。
function simpleOrderedTagColumn(word) {
	return simpleTagMatchColumn(word) === 'tags_search_text' ? 'tags_search_text_lower' : 'lower(tags::text)';
}

function simpleSubstringCandidate(word) {
	if (typeof word !== 'string' || word.length < 5) return null;
	for (let i = 0; i < word.length; i++) {
		const cp = word.charCodeAt(i);
		if (cp < 0x20 || cp > 0x7e) return null;
	}
	return word.slice(1);
}

// trigram を作れない語は候補確認が使えない。本文とタグの小文字化済み
// テキストの全文字の前に 0 を挟んだ形へ trigram 索引を張ると、短い語も
// 「0ね0こ0」のようなパターンで候補を引ける。一致する行はこの形にも
// 必ず一致するため、厳密条件と組み合わせれば結果は変わらない。
// 記号や絵文字はそのままでは trigram の語を区切ってしまうため、
// nyaitter_search_spaced が置き換える。ASCII の記号と空白は対応する
// 1文字へ、それ以外の対象記号は z と16進数と z の並びへ置き換える。
// 対象範囲と対応表はマイグレーション087の関数と一致させる。
// 小文字化済みテキストには現れない大文字を対応先に使うため、
// 対応先の文字そのものを含む投稿が候補に混ざることはない。
const SPACED_ASCII_SYMBOLS = ' !"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~\t\n\r\u00a0';
const SPACED_SYMBOL_RANGES = [
	[0x00a1, 0x00a9], [0x00ab, 0x00b3], [0x00b4, 0x00b4], [0x00b6, 0x00b9],
	[0x00bb, 0x00be], [0x00bf, 0x00bf], [0x00d7, 0x00d7], [0x00f7, 0x00f7],
	[0x0300, 0x036f], [0x2000, 0x205f], [0x20a0, 0x20bf], [0x20d0, 0x20f0],
	[0x2100, 0x2125], [0x2127, 0x2129], [0x212c, 0x2131], [0x2133, 0x2188],
	[0x2190, 0x24ea], [0x2500, 0x2bff], [0x3000, 0x3004], [0x3008, 0x303f],
	[0x3099, 0x309c], [0x30a0, 0x30a0], [0x30fb, 0x30fb], [0x3200, 0x33ff],
	[0xfe00, 0xfe0f], [0xfe20, 0xfe2f], [0xfe30, 0xfe6f], [0xff01, 0xff0f],
	[0xff1a, 0xff20], [0xff3b, 0xff40], [0xff5b, 0xff65], [0xffe0, 0xffef],
	[0xe000, 0xf8ff], [0x1f000, 0x1faff], [0xf0000, 0xffffd],
	[0x100000, 0x10fffd],
];

// 小文字化が長く安定している文字の範囲。新しい文字はデータベース側の
// 小文字化が追いつかず大文字のまま残ることがあるため、範囲外の大文字は
// 小文字化した形と元の形の両方を候補条件にして、どちらで保存されて
// いても一致する行を取りこぼさないようにする。
const STABLE_LOWERCASE_RANGES = [
	[0x00c0, 0x024f], [0x0370, 0x03ff], [0x0400, 0x052f], [0x0530, 0x058f],
	[0x10a0, 0x10ff], [0x13a0, 0x13ff], [0x1c90, 0x1cbf], [0x1e00, 0x1eff],
	[0x1f00, 0x1fff], [0x10400, 0x1044f], [0x104b0, 0x104ff],
	[0x10c80, 0x10cff], [0x118a0, 0x118ff], [0x16e40, 0x16e7f],
	[0x1e900, 0x1e95f],
];

function inSpacedSymbolRanges(cp) {
	return SPACED_SYMBOL_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
}

// 置き換え後の形の候補。小文字化の扱いが保存側と食い違う可能性のある
// 文字は、小文字化した形と元の形の両方を返す。
function spacedSearchTokenVariants(ch) {
	const asciiIndex = SPACED_ASCII_SYMBOLS.indexOf(ch);
	if (asciiIndex >= 0) return [`0${String.fromCodePoint(0x13a0 + asciiIndex)}`];
	const cp = ch.codePointAt(0);
	if (inSpacedSymbolRanges(cp)) {
		// 丸囲み大文字のように小文字化した形も対象範囲にある文字は、
		// 小文字化済みテキストに現れる形で置き換える。小文字化されずに
		// 残る環境でも引けるよう、元の形も候補に含める。
		const lower = ch.toLowerCase();
		if (lower === ch) return [`0z${cp.toString(16)}z`];
		if ([...lower].length === 1 && inSpacedSymbolRanges(lower.codePointAt(0))) {
			return [`0z${lower.codePointAt(0).toString(16)}z`, `0z${cp.toString(16)}z`];
		}
		return null;
	}
	if (/^[\p{L}\p{N}]$/u.test(ch)) {
		const lower = ch.toLowerCase();
		if ([...lower].length !== 1) return null;
		if (lower === ch) return [`0${escapeLikePattern(lower)}`];
		// 全角大文字と、小文字化が安定している範囲の大文字は小文字化した
		// 形だけを使う。それ以外は元の形も候補に含める。
		if (/^[A-Z]$/.test(ch) || (cp >= 0xff21 && cp <= 0xff3a)
			|| STABLE_LOWERCASE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi)) {
			return [`0${escapeLikePattern(lower)}`];
		}
		return [`0${escapeLikePattern(lower)}`, `0${escapeLikePattern(ch)}`];
	}
	return null;
}

// 文字や数字が3つ続く語は通常の trigram で候補を引けるため対象にしない。
// それ以外の語は、置き換えられる文字が続く最長の区間から最大8文字を
// 候補条件にする。区間は語の部分文字列なので、一致する行では必ず成り立つ。
function spacedSearchPatterns(word) {
	if (typeof word !== 'string') return null;
	const chars = [...word];
	if (chars.length < 1) return null;
	let letterRun = 0;
	for (const ch of chars) {
		// 置き換え対象の文字は通常の trigram の語にならないため数えない。
		const wordChar = /^[\p{L}\p{N}]$/u.test(ch) && !inSpacedSymbolRanges(ch.codePointAt(0));
		letterRun = wordChar ? letterRun + 1 : 0;
		if (letterRun >= 3) return null;
	}
	const joinedLength = (tokens) => tokens.reduce((sum, variants) => sum + variants[0].length, 0);
	let best = [];
	let current = [];
	for (const ch of chars) {
		const variants = spacedSearchTokenVariants(ch);
		current = variants ? [...current, variants] : [];
		// 同じ長さなら置き換え後の並びが長い区間を優先する。記号の
		// 置き換えは文字1つの区間でも候補を絞れるためである。
		if (current.length > best.length
			|| (current.length === best.length && joinedLength(current) > joinedLength(best))) {
			best = current;
		}
	}
	if (best.length < 1) return null;
	// 区間が文字1つだけの場合は候補が膨らむため、1文字の語だけに限る。
	// 空白1つだけの区間も同じ理由で使わない。
	if (best.length === 1 && (chars.length > 1 || best[0][0] === '0Ꭰ')
		&& /^0[\p{L}\p{N}]$/u.test(best[0][0])) return null;
	// 空白はどの投稿にもあるため、8文字に切り取る場合は空白の少ない
	// 窓を選ぶ。窓は区間の部分文字列なので一致する行では必ず成り立つ。
	let window = best.slice(0, 8);
	let windowSpaces = window.filter((variants) => variants[0] === '0Ꭰ').length;
	for (let start = 1; start + 8 <= best.length && windowSpaces > 0; start += 1) {
		const candidate = best.slice(start, start + 8);
		const spaces = candidate.filter((variants) => variants[0] === '0Ꭰ').length;
		if (spaces < windowSpaces) {
			window = candidate;
			windowSpaces = spaces;
		}
	}
	// 形の候補が増えすぎる場合は窓を短くして組み合わせの数を抑える。
	// 短くした窓も区間の部分文字列なので一致する行では必ず成り立つ。
	while (window.length > 2
		&& window.reduce((product, variants) => product * variants.length, 1) > 16) {
		window = window.slice(0, -1);
	}
	let patterns = [''];
	for (const variants of window) {
		patterns = patterns.flatMap((prefix) => variants.map((token) => prefix + token));
	}
	return [...new Set(patterns.map((pattern) => `%${pattern}0%`))];
}

function spacedSearchExpr(alias = '') {
	return `nyaitter_search_spaced(COALESCE(${alias}view_content_lower, '') || chr(1) || COALESCE(${alias}tags_search_text_lower, ''))`;
}

// 候補条件の節。形の候補が複数ある場合は OR でつなぐ。
function spacedLikeClause(alias, patterns, values) {
	const parts = patterns.map((pattern) => {
		values.push(pattern);
		return `${spacedSearchExpr(alias)} LIKE $${values.length}`;
	});
	return parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`;
}

// 詳細検索の候補確認の条件。OR のまとまりごとに、厳密条件と、その
// まとまりに一致する行では必ず成り立つ候補条件を AND でつなぎ、
// まとまり同士を OR でつなぐ。候補条件を作れないまとまりは厳密条件
// だけになるため、否定や著者などの条件だけのまとまりも、その条件に
// 使える索引で候補を引ける。全体の真偽は厳密条件だけの場合と変わらない。
function buildSearchCandidateClauses(searchFilters, alias, values) {
	const groups = [[]];
	for (const token of searchFilters?.tokens || []) {
		if (token.type === 'or') { groups.push([]); continue; }
		groups[groups.length - 1].push(token);
	}
	const effectiveGroups = groups.filter((group) => group.length > 0);
	const branchClauses = effectiveGroups.map((group) => {
		const clauses = buildPostSearchSql(
			{ tokens: group },
			{ values, alias: alias ? alias.slice(0, -1) : '', textForm: 'pattern' },
		).clauses;
		for (const token of group) {
			if (token.type !== 'text' || token.negative) continue;
			const patterns = spacedSearchPatterns(token.value);
			if (!patterns) continue;
			clauses.push(spacedLikeClause(alias, patterns, values));
		}
		return clauses.length === 1 ? clauses[0] : `(${clauses.join(' AND ')})`;
	});
	if (branchClauses.length <= 1) return branchClauses;
	return [`(${branchClauses.join(' OR ')})`];
}

// 検索プランの勝敗は語と取得の深さで決まる。カーソルやオフセットの
// 正確な値では変わらないため、深さの区分でプラン選択を再利用する。
function searchDepthBucket(depth) {
	if (depth <= 100) return 's';
	if (depth <= 3000) return 'm';
	return 'l';
}

// 単純検索のキャッシュは limit に依らない深さで保持する。
// canonicalRows は取得した順の行で、経路の上限 100 件に番兵 1 件を
// 足した 102 行まで入る。要求ごとの limit で切り直して返すため、
// has_more と next_cursor はここで作り直す。
function sliceSimpleSearchResult(canonical, limit) {
	const rows = canonical.rows.slice(0, limit);
	const ids = rows.map((row) => Number(row.id));
	const lastRow = rows.length > 0 ? rows[rows.length - 1] : null;
	const hasMore = canonical.rows.length > limit;
	const tiers = {};
	let hasTiers = false;
	for (const row of rows) {
		if (Number.isInteger(row.tier)) {
			tiers[Number(row.id)] = Number(row.tier);
			hasTiers = true;
		}
	}
	return {
		ids,
		has_more: hasMore,
		// 続きがないときはカーソルを返さない。
		next_cursor: hasMore && lastRow
			? (encodePostCursor({
				id: Number(lastRow.id),
				created_at: lastRow.created_at,
				...(hasTiers ? { position: Number(lastRow.tier) } : {}),
			}) || ids[ids.length - 1])
			: null,
		...(hasTiers ? { tiers } : {}),
	};
}

function parseJsonSafe(value, fallback = null) {
	if (value === null || value === undefined) return fallback;
	if (typeof value === 'object') return value;
	if (typeof value !== 'string') return fallback;
	try {
		return JSON.parse(value);
	} catch (_) {
		return fallback;
	}
}

function toIsoString(value, fallback = null) {
	if (value === null || value === undefined) return fallback;
	if (value instanceof Date) {
		return Number.isNaN(value.getTime()) ? fallback : value.toISOString();
	}
	if (typeof value === 'string') return value;
	return fallback;
}

function normalizeUserRow(row) {
	if (!row) return null;
	const id = Number(row.id);
	const rawBlock = parseJsonSafe(row.block, []);
	return {
		id,
		account_operation: row.account_operation || null,
		scid: row.scid || null,
		handle_id: row.handle_id || null,
		name: row.name || '',
		handle: row.handle || formatNyaitterId(id),
		nyaitter_address: row.nyaitter_address || null,
		auth_provider: row.auth_provider || 'local',
		provider_domain: row.provider_domain || null,
		external_id: row.external_id || null,
		external_profile: parseJsonSafe(row.external_profile, null),
		uuid: row.uuid || null,
		settings: parseJsonSafe(row.settings, {}),
		reward_badges: parseJsonSafe(row.reward_badges, []),
		bio: row.bio || '',
		me: row.me ?? row.bio ?? '',
		header_image: row.header_image || null,
		icon_data: row.icon_data || null,
		verify: Boolean(row.verify),
		admin: Boolean(row.admin),
		admin_request_excluded: Boolean(row.admin_request_excluded),
		freeze: row.freeze || null,
		shadow: Boolean(row.shadow),
		block: normalizeBlockList(rawBlock, id),
		age_estimate: row.age_estimate != null ? Number(row.age_estimate) : null,
		age_source: row.age_source || null,
		age_estimated_at: toIsoString(row.age_estimated_at),
		age_samples: Math.max(0, Number(row.age_samples) || 0),
		last_active_at: toIsoString(row.last_active_at),
		created_at: toIsoString(row.created_at),
	};
}

function normalizePostTags(value) {
	const rawTags = parseJsonSafe(value, Array.isArray(value) ? value : []);
	if (!Array.isArray(rawTags)) return [];
	return [...new Set(rawTags
		.map((tag) => String(tag || '').trim().toLocaleLowerCase('ja-JP'))
		.filter((tag) => tag.length > 0 && tag.length <= 48))]
		.slice(0, 10);
}

// 関連スコアの式。対象タグは重複を取り除いてあるため、タグごとの
// 存在判定の合計が共通タグ数と一致する。ジャンルも対象ごとに
// 包含判定で数え、候補側の重複を数えない。
function relatedCommonScoreSql(alias, targetTags, targetGenreIds, values) {
	const tagScore = targetTags.length > 0
		? targetTags.map((tag) => {
			values.push(tag);
			return `(${alias}.tags ? $${values.length})::int`;
		}).join(' + ')
		: '0';
	// ジャンルは対象ごとに包含判定で数える。候補側に同じジャンルが
	// 重複していても1件として数え、展開して数える形と一致する。
	const genreScore = targetGenreIds.length > 0
		? targetGenreIds.map((id) => {
			values.push(JSON.stringify([{ id }]));
			return `(${alias}.genres @> $${values.length}::jsonb)::int`;
		}).join(' + ')
		: '0';
	return `((${tagScore}) * 2 + ${genreScore})`;
}

function relatedImpressionSumSql(alias) {
	return `(COALESCE(${alias}.impression_view_count, 0) + COALESCE(${alias}.impression_reaction_count, 0) + COALESCE(${alias}.impression_detail_count, 0))`;
}

function relatedScoreSql(alias, targetTags, targetGenreIds, values) {
	return `(${relatedCommonScoreSql(alias, targetTags, targetGenreIds, values)} * 2`
		+ ` + ${relatedImpressionSumSql(alias)} / 3.0)`;
}

// 並び替えだけに使う場合は、スコアを3倍した整数で比べると順序が一致し、
// 候補ごとの小数演算を避けられる。
function relatedScoreTimes3Sql(alias, targetTags, targetGenreIds, values) {
	return `(${relatedCommonScoreSql(alias, targetTags, targetGenreIds, values)} * 6`
		+ ` + ${relatedImpressionSumSql(alias)})`;
}

// 関連順の並び。スコア降順、同点は新しい順、最後は ID 降順。
function compareRelatedRows(a, b) {
	const scoreDiff = Number(b.related_score) - Number(a.related_score);
	if (scoreDiff !== 0) return scoreDiff;
	const timeDiff = (b.related_time ?? new Date(b.created_at).getTime())
		- (a.related_time ?? new Date(a.created_at).getTime());
	if (timeDiff !== 0) return timeDiff;
	return Number(b.id) - Number(a.id);
}

// 投稿本体の取得で読む列。正規化と本文アーカイブが使う列だけに絞り、
// 検索用の生成列は読まない。
const POST_ROW_COLUMNS = [
	'id', 'user_id', 'content', 'view_content', 'tags', 'genres',
	'tags_generated_at', 'extraction_version', 'attachments', 'mask',
	'mask_reason', 'language', 'lock', 'age_rating', 'announcement',
	'group_id', 'group_announcement', 'scheduled_at', 'reply_control',
	'reply_to', 'repost_to', 'like_count', 'star_count', 'repost_count',
	'reply_count', 'impression_view_count', 'impression_reaction_count',
	'impression_detail_count', 'impression_raw_count',
	'recommendation_penalty', 'created_at',
];
function postRowColumns(alias = null) {
	return alias
		? POST_ROW_COLUMNS.map((column) => `${alias}.${column}`).join(', ')
		: POST_ROW_COLUMNS.join(', ');
}

function normalizePostRow(row) {
	if (!row) return null;
	const id = Number(row.id);
	const userId = Number(row.user_id ?? row.userId);
	const replyTo = row.reply_to ?? row.replyTo;
	const repostTo = row.repost_to ?? row.repostTo;
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	const tagsGeneratedAt = toIsoString(row.tags_generated_at ?? row.tagsGeneratedAt);
	const rawAttachments = parseJsonSafe(row.attachments, []);
	const attachments = Array.isArray(rawAttachments)
		? rawAttachments
		: (rawAttachments ? [rawAttachments] : []);
	const tags = normalizePostTags(row.tags);
	const genres = normalizePostGenres(row.genres);
	const extractionVersion = Math.max(0, Math.trunc(Number(row.extraction_version ?? row.extractionVersion)) || 0);
	const groupId = row.group_id ?? row.groupId ?? null;
	const groupAnnouncement = Boolean(row.group_announcement ?? row.groupAnnouncement);
	const scheduledOrigin = normalizeScheduledOrigin(row.scheduled_origin ?? row.scheduledOrigin);
	const viewContent = row.view_content ?? row.viewContent ?? extractViewContent(row.content || '');
	const replyControl = row.reply_control ?? row.replyControl ?? 'everyone';

	let author = null;
	if (row.author_id != null) {
		author = normalizeUserRow({
			id: row.author_id,
			name: row.author_name,
			scid: row.author_scid,
			handle: row.author_handle,
			handle_id: row.author_handle_id,
			icon_data: row.author_icon_data,
			bio: row.author_bio,
			header_image: row.author_header_image,
			settings: row.author_settings,
			reward_badges: row.author_reward_badges,
			block: row.author_block,
			verify: row.author_verify,
			admin: row.author_admin,
			shadow: row.author_shadow,
			created_at: row.author_created_at,
		});
	} else if (row.author && typeof row.author === 'object') {
		author = normalizeUserRow(row.author);
	}

	return {
		id,
		userId,
		user_id: userId,
		content: row.content || '',
		viewContent,
		view_content: viewContent,
		tags,
		genres,
		tagsGeneratedAt,
		tags_generated_at: tagsGeneratedAt,
		extractionVersion,
		extraction_version: extractionVersion,
		attachments,
		mask: Boolean(row.mask),
		maskReason: row.mask_reason ?? row.maskReason ?? null,
		mask_reason: row.mask_reason ?? row.maskReason ?? null,
		language: row.language ?? null,
		lock: Boolean(row.lock),
		ageRating: Number(row.age_rating ?? row.ageRating ?? 0) || 0,
		age_rating: Number(row.age_rating ?? row.ageRating ?? 0) || 0,
		announcement: Boolean(row.announcement),
		groupId: groupId == null ? null : String(groupId),
		group_id: groupId == null ? null : String(groupId),
		groupAnnouncement,
		scheduledAt: toIsoString(row.scheduled_at ?? row.scheduledAt),
		scheduledOrigin,
		scheduled_origin: scheduledOrigin,
		group_announcement: groupAnnouncement,
		replyControl,
		reply_control: replyControl,
		replyTo: replyTo == null ? null : Number(replyTo),
		reply_to: replyTo == null ? null : Number(replyTo),
		repostTo: repostTo == null ? null : Number(repostTo),
		repost_to: repostTo == null ? null : Number(repostTo),
		like_count: Math.max(0, Number(row.like_count ?? row.likeCount) || 0),
		likeCount: Math.max(0, Number(row.like_count ?? row.likeCount) || 0),
		star_count: Math.max(0, Number(row.star_count ?? row.starCount) || 0),
		starCount: Math.max(0, Number(row.star_count ?? row.starCount) || 0),
		repost_count: Math.max(0, Number(row.repost_count ?? row.repostCount) || 0),
		repostCount: Math.max(0, Number(row.repost_count ?? row.repostCount) || 0),
		reply_count: Math.max(0, Number(row.reply_count ?? row.replyCount) || 0),
		replyCount: Math.max(0, Number(row.reply_count ?? row.replyCount) || 0),
		impression_view_count: Math.max(0, Number(row.impression_view_count ?? row.impressionViewCount) || 0),
		impressionViewCount: Math.max(0, Number(row.impression_view_count ?? row.impressionViewCount) || 0),
		impression_reaction_count: Math.max(0, Number(row.impression_reaction_count ?? row.impressionReactionCount) || 0),
		impressionReactionCount: Math.max(0, Number(row.impression_reaction_count ?? row.impressionReactionCount) || 0),
		impression_detail_count: Math.max(0, Number(row.impression_detail_count ?? row.impressionDetailCount) || 0),
		impressionDetailCount: Math.max(0, Number(row.impression_detail_count ?? row.impressionDetailCount) || 0),
		impression_raw_count: Math.max(0, Number(row.impression_raw_count ?? row.impressionRawCount) || 0),
		impressionRawCount: Math.max(0, Number(row.impression_raw_count ?? row.impressionRawCount) || 0),
		recommendation_penalty: Number(row.recommendation_penalty ?? row.recommendationPenalty ?? 0) || 0,
		recommendationPenalty: Number(row.recommendation_penalty ?? row.recommendationPenalty ?? 0) || 0,
		...(row.liked_by_me !== undefined ? { liked_by_me: Boolean(row.liked_by_me) } : {}),
		...(row.starred_by_me !== undefined ? { starred_by_me: Boolean(row.starred_by_me) } : {}),
		...(author ? { author } : {}),
		createdAt,
		created_at: createdAt,
	};
}

function normalizeGroupRow(row) {
	if (!row) return null;
	const id = String(row.id);
	const ownerId = Number(row.owner_id ?? row.ownerId);
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	const updatedAt = toIsoString(row.updated_at ?? row.updatedAt);
	const deletedAt = toIsoString(row.deleted_at ?? row.deletedAt);
	return {
		id,
		ownerId,
		owner_id: ownerId,
		name: row.name || '',
		description: row.description || '',
		iconData: row.icon_data ?? row.iconData ?? null,
		icon_data: row.icon_data ?? row.iconData ?? null,
		headerImage: row.header_image ?? row.headerImage ?? null,
		header_image: row.header_image ?? row.headerImage ?? null,
		visibility: row.visibility || 'open',
		memberCount: Math.max(0, Number(row.member_count ?? row.memberCount) || 0),
		member_count: Math.max(0, Number(row.member_count ?? row.memberCount) || 0),
		createdAt,
		created_at: createdAt,
		updatedAt,
		updated_at: updatedAt,
		deletedAt,
		deleted_at: deletedAt,
	};
}

function normalizeSpaceRow(row) {
	if (!row) return null;
	const id = String(row.id);
	const rawOwnerId = row.owner_id ?? row.ownerId;
	const ownerId = rawOwnerId === null || rawOwnerId === undefined ? null : Number(rawOwnerId);
	const guestHostId = row.guest_host_id ?? row.guestHostId ?? null;
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	const updatedAt = toIsoString(row.updated_at ?? row.updatedAt);
	const memberCount = Math.max(0, Number(row.member_count ?? row.memberCount) || 0);
	return {
		id, ownerId, owner_id: ownerId,
		guestHostId, guest_host_id: guestHostId,
		name: row.name || '',
		description: row.description || '',
		iconData: row.icon_data ?? row.iconData ?? null,
		icon_data: row.icon_data ?? row.iconData ?? null,
		headerImage: row.header_image ?? row.headerImage ?? null,
		header_image: row.header_image ?? row.headerImage ?? null,
		visibility: row.visibility || 'public',
		groupId: row.group_id ?? row.groupId ?? null,
		group_id: row.group_id ?? row.groupId ?? null,
		stage_settings: row.stage_settings ?? row.stageSettings ?? null,
		memberCount, member_count: memberCount,
		createdAt, created_at: createdAt,
		updatedAt, updated_at: updatedAt,
	};
}

function normalizeSpaceChannelRow(row) {
	if (!row) return null;
	const id = String(row.id);
	const spaceId = String(row.space_id ?? row.spaceId);
	const sortOrder = Number(row.sort_order ?? row.sortOrder) || 0;
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	return {
		id, spaceId, space_id: spaceId,
		name: row.name || '',
		kind: row.kind || 'text',
		sortOrder, sort_order: sortOrder,
		createdAt, created_at: createdAt,
	};
}

function normalizeSpaceMemberRow(row) {
	if (!row) return null;
	const spaceId = String(row.space_id ?? row.spaceId);
	const userId = Number(row.user_id ?? row.userId);
	const joinedAt = toIsoString(row.joined_at ?? row.joinedAt);
	return { spaceId, space_id: spaceId, userId, user_id: userId, role: row.role || 'member', joinedAt, joined_at: joinedAt };
}


function normalizeConnectInstanceRow(row) {
	if (!row) return null;
	const id = String(row.id);
	const hostId = Number(row.host_id ?? row.hostId);
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	const updatedAt = toIsoString(row.updated_at ?? row.updatedAt);
	const participantCount = Math.max(0, Number(row.participant_count ?? row.participantCount) || 0);
	const maxParticipants = row.max_participants ?? row.maxParticipants ?? null;
	return {
		id, hostId, host_id: hostId,
		name: row.name || '',
		ref: row.ref ?? null,
		type: row.type || 'public',
		groupId: row.group_id ?? row.groupId ?? null,
		group_id: row.group_id ?? row.groupId ?? null,
		tags: Array.isArray(row.tags) ? row.tags.map(String) : (typeof row.tags === 'string' ? safeParseTags(row.tags) : []),
		memory: row.memory ?? null,
		maxParticipants: maxParticipants == null ? null : Number(maxParticipants),
		max_participants: maxParticipants == null ? null : Number(maxParticipants),
		participantCount, participant_count: participantCount,
		createdAt, created_at: createdAt,
		updatedAt, updated_at: updatedAt,
	};
}

function safeParseTags(value) {
	try {
		const parsed = JSON.parse(value);
		return Array.isArray(parsed) ? parsed.map(String) : [];
	} catch {
		return [];
	}
}

function normalizeConnectParticipantRow(row) {
	if (!row) return null;
	const instanceId = String(row.instance_id ?? row.instanceId);
	const userId = Number(row.user_id ?? row.userId);
	const joinedAt = toIsoString(row.joined_at ?? row.joinedAt);
	return { instanceId, instance_id: instanceId, userId, user_id: userId, role: row.role || 'member', joinedAt, joined_at: joinedAt };
}

function normalizeSpaceMessageRow(row) {
	if (!row) return null;
	const id = Number(row.id);
	const spaceId = String(row.space_id ?? row.spaceId);
	const channelId = String(row.channel_id ?? row.channelId);
	const userId = Number(row.user_id ?? row.userId);
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	return {
		 id, spaceId, space_id: spaceId, channelId, channel_id: channelId,
		 userId, user_id: userId, content: row.content || '', createdAt, created_at: createdAt,
	};
}

function normalizeGroupRoleRow(row) {
	if (!row) return null;
	const groupId = String(row.group_id ?? row.groupId);
	const permissions = parseJsonSafe(row.permissions, []);
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	const updatedAt = toIsoString(row.updated_at ?? row.updatedAt);
	return {
		id: String(row.id),
		groupId,
		group_id: groupId,
		name: row.name || '',
		permissions: Array.isArray(permissions) ? permissions.map(String) : [],
		isSystem: Boolean(row.is_system ?? row.isSystem),
		is_system: Boolean(row.is_system ?? row.isSystem),
		sortOrder: Number(row.sort_order ?? row.sortOrder) || 0,
		sort_order: Number(row.sort_order ?? row.sortOrder) || 0,
		createdAt,
		created_at: createdAt,
		updatedAt,
		updated_at: updatedAt,
	};
}

function normalizeGroupMembershipRow(row) {
	if (!row) return null;
	const groupId = String(row.group_id ?? row.groupId);
	const userId = Number(row.user_id ?? row.userId);
	const roleId = row.role_id ?? row.roleId ?? null;
	const joinedAt = toIsoString(row.joined_at ?? row.joinedAt);
	const updatedAt = toIsoString(row.updated_at ?? row.updatedAt);
	return {
		groupId,
		group_id: groupId,
		userId,
		user_id: userId,
		roleId: roleId == null ? null : String(roleId),
		role_id: roleId == null ? null : String(roleId),
		status: row.status || 'active',
		joinedAt,
		joined_at: joinedAt,
		updatedAt,
		updated_at: updatedAt,
	};
}

function normalizeGroupInviteRow(row) {
	if (!row) return null;
	const groupId = String(row.group_id ?? row.groupId);
	const inviterId = Number(row.inviter_id ?? row.inviterId);
	const inviteeId = Number(row.invitee_id ?? row.inviteeId);
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	const respondedAt = toIsoString(row.responded_at ?? row.respondedAt);
	return {
		id: String(row.id), groupId, group_id: groupId, inviterId, inviter_id: inviterId,
		inviteeId, invitee_id: inviteeId, status: row.status || 'pending',
		createdAt, created_at: createdAt, respondedAt, responded_at: respondedAt,
	};
}

function normalizeGroupJoinRequestRow(row) {
	if (!row) return null;
	const groupId = String(row.group_id ?? row.groupId);
	const userId = Number(row.user_id ?? row.userId);
	const reviewedBy = row.reviewed_by ?? row.reviewedBy ?? null;
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	const reviewedAt = toIsoString(row.reviewed_at ?? row.reviewedAt);
	return {
		id: String(row.id), groupId, group_id: groupId, userId, user_id: userId,
		status: row.status || 'pending',
		reviewedBy: reviewedBy == null ? null : Number(reviewedBy),
		reviewed_by: reviewedBy == null ? null : Number(reviewedBy),
		createdAt, created_at: createdAt, reviewedAt, reviewed_at: reviewedAt,
	};
}

function normalizeGroupDmRow(row, viewerId = null) {
	if (!row) return null;
	const member = parseJsonSafe(row.member, []);
	const unread = parseJsonSafe(row.unread, {});
	const time = toIsoString(row.time);
	const createdAt = toIsoString(row.created_at);
	const memberList = Array.isArray(member) ? member.map(Number).filter(Number.isInteger) : [];
	const accepted = Array.isArray(unread?._accepted)
		? unread._accepted.map(Number).filter(Number.isInteger)
		: memberList;

	// 一覧取得(getGroupDmsForUser)では post 全履歴を読まず、集約カラム
	// (message_count / latest_message)だけを受け取る。row.post がある経路
	// (getGroupDm など)は従来どおり全 post を返す。
	let post;
	if (row.post !== undefined) {
		const parsedPost = parseJsonSafe(row.post, []);
		post = Array.isArray(parsedPost) ? parsedPost : [];
	} else {
		const latest = row.latest_message !== undefined ? row.latest_message : row.latest_post;
		post = latest == null ? [] : [latest];
	}

	const rawMessageCount = row.message_count !== undefined && row.message_count !== null
		? Number(row.message_count)
		: post.length;
	const messageCount = Number.isFinite(rawMessageCount) ? rawMessageCount : post.length;

	const res = {
		id: String(row.id),
		host_id: Number(row.host_id ?? row.hostId),
		state_version: String(row.state_version),
		title: row.title || '',
		icon_data: row.icon_data || null,
		member: memberList,
		accepted,
		unread: typeof unread === 'object' && unread !== null ? unread : {},
		post,
		message_count: messageCount,
		time,
		created_at: createdAt,
	};
	if (viewerId != null) {
		res.unread_count = Number(res.unread[viewerId] ?? res.unread[String(viewerId)] ?? 0);
	}
	return res;
}

function normalizeModerationReportRow(row) {
	if (!row) return null;
	const excluded = parseJsonSafe(row.excluded_admin_ids ?? row.excludedAdminIds, []);
	const assignedAdminId = row.assigned_admin_id ?? row.assignedAdminId;
	return {
		id: Number(row.id),
		reporterUserId: Number(row.reporter_user_id ?? row.reporterUserId),
		targetKind: String(row.target_kind ?? row.targetKind),
		targetId: String(row.target_id ?? row.targetId),
		description: row.description || '',
		targetSnapshot: parseJsonSafe(row.target_snapshot ?? row.targetSnapshot, {}),
		assignmentType: String(row.assignment_type ?? row.assignmentType ?? 'report'),
		status: String(row.status || 'pending'),
		assignedAdminId: assignedAdminId == null ? null : Number(assignedAdminId),
		assignedAt: toIsoString(row.assigned_at ?? row.assignedAt),
		excludedAdminIds: Array.isArray(excluded) ? excluded.map(Number).filter(Number.isInteger) : [],
		resolution: parseJsonSafe(row.resolution, null),
		createdAt: toIsoString(row.created_at ?? row.createdAt),
		resolvedAt: toIsoString(row.resolved_at ?? row.resolvedAt),
		claimedAt: toIsoString(row.claimed_at ?? row.claimedAt),
	};
}

function mapSession(session) {
	if (!session) return null;
	const id = String(session.session_id || session.id);
	const userId = Number(session.user_id ?? session.userId);
	const expiresAt = toIsoString(session.expires_at || session.expiresAt);
	const createdAt = toIsoString(session.created_at || session.createdAt);
	const ipHash = session.ip_hash ?? session.ipHash ?? null;
	const ipMasked = session.ip_masked ?? session.ipMasked ?? '旧セッション';
	const userAgent = session.user_agent ?? session.userAgent ?? '不明な端末';

	return {
		id,
		session_id: id,
		token: session.token,
		userId,
		user_id: userId,
		expiresAt,
		expires_at: expiresAt,
		createdAt,
		created_at: createdAt,
		ipHash,
		ip_hash: ipHash,
		ipMasked,
		ip_masked: ipMasked,
		userAgent,
		user_agent: userAgent,
	};
}

function mapLoginApproval(approval) {
	if (!approval) return null;
	return {
		id: String(approval.id),
		userId: Number(approval.user_id ?? approval.userId),
		ipHash: approval.ip_hash ?? approval.ipHash ?? null,
		ipMasked: approval.ip_masked ?? approval.ipMasked ?? '不明なIPアドレス',
		userAgent: approval.user_agent ?? approval.userAgent ?? '不明な端末',
		authProvider: approval.auth_provider ?? approval.authProvider ?? null,
		pollTokenHash: String(approval.poll_token_hash ?? approval.pollTokenHash ?? ''),
		status: String(approval.status || 'pending'),
		createdAt: toIsoString(approval.created_at ?? approval.createdAt),
		expiresAt: toIsoString(approval.expires_at ?? approval.expiresAt),
		decidedAt: toIsoString(approval.decided_at ?? approval.decidedAt),
		consumedAt: toIsoString(approval.consumed_at ?? approval.consumedAt),
	};
}

function mapDeviceLoginRequest(request) {
	if (!request) return null;
	return {
		id: String(request.id),
		codeHash: String(request.code_hash ?? request.codeHash ?? ''),
		userId: request.user_id ?? request.userId ?? null,
		ipHash: request.ip_hash ?? request.ipHash ?? null,
		ipMasked: request.ip_masked ?? request.ipMasked ?? '不明なIPアドレス',
		userAgent: request.user_agent ?? request.userAgent ?? '不明な端末',
		pollTokenHash: String(request.poll_token_hash ?? request.pollTokenHash ?? ''),
		status: String(request.status || 'pending'),
		createdAt: toIsoString(request.created_at ?? request.createdAt),
		expiresAt: toIsoString(request.expires_at ?? request.expiresAt),
		decidedAt: toIsoString(request.decided_at ?? request.decidedAt),
		consumedAt: toIsoString(request.consumed_at ?? request.consumedAt),
	};
}

function mapAccountRecovery(row) {
	if (!row) return null;
	return {
		id: String(row.id),
		userId: Number(row.user_id ?? row.userId),
		ipHash: row.ip_hash ?? row.ipHash ?? null,
		ipMasked: row.ip_masked ?? row.ipMasked ?? '不明なIPアドレス',
		userAgent: row.user_agent ?? row.userAgent ?? '不明な端末',
		authProvider: row.auth_provider ?? row.authProvider ?? null,
		requestTokenHash: String(row.request_token_hash ?? row.requestTokenHash ?? ''),
		status: String(row.status || 'waiting'),
		trustScore: Number(row.trust_score ?? row.trustScore ?? 0),
		waitUntil: toIsoString(row.wait_until ?? row.waitUntil),
		startedAt: toIsoString(row.started_at ?? row.startedAt),
		lastNotifiedAt: toIsoString(row.last_notified_at ?? row.lastNotifiedAt),
		notifiedCount: Number(row.notified_count ?? row.notifiedCount ?? 0),
		decidedAt: toIsoString(row.decided_at ?? row.decidedAt),
		decidedBy: row.decided_by ?? row.decidedBy ?? null,
		consumedAt: toIsoString(row.consumed_at ?? row.consumedAt),
	};
}

function mapBlockedLoginIp(row) {
	if (!row) return null;
	return {
		userId: Number(row.user_id ?? row.userId),
		ipHash: row.ip_hash ?? row.ipHash ?? null,
		ipMasked: row.ip_masked ?? row.ipMasked ?? '不明なIPアドレス',
		reason: row.reason ?? null,
		sourceRecoveryId: row.source_recovery_id ?? row.sourceRecoveryId ?? null,
		createdAt: toIsoString(row.created_at ?? row.createdAt),
	};
}

function hubListPage(filters = {}) {
	const limit = Math.max(1, Math.min(Number(filters.limit) || 100, 200));
	const offset = Math.max(0, Number(filters.offset) || 0);
	return { limit, offset };
}

function hubListOrder(sort, values) {
	if (sort === 'latest') return ' ORDER BY created_at DESC, id DESC';
	const likes = `COALESCE(jsonb_array_length(data->'likedBy'), 0)`;
	if (sort === 'popular') return ` ORDER BY ${likes} DESC, created_at DESC, id DESC`;
	values.push(Date.now());
	const nowIndex = values.length;
	return ` ORDER BY (${likes} + CASE WHEN created_at >= $${nowIndex}::bigint - 604800000 THEN 3 WHEN created_at >= $${nowIndex}::bigint - 2592000000 THEN 1 ELSE 0 END) DESC, created_at DESC, id DESC`;
}

function hubListFilter({ ownerId = null, likedById = null, query = null } = {}) {
	const clauses = [];
	const values = [];
	if (ownerId != null) {
		values.push(ownerId);
		clauses.push(`owner_id = $${values.length}`);
	}
	if (likedById != null) {
		values.push(JSON.stringify([likedById]));
		clauses.push(`data->'likedBy' @> $${values.length}::jsonb`);
	}
	if (query) {
		values.push(`%${String(query).replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
		clauses.push(`(data->>'name' ILIKE $${values.length} OR data->>'summary' ILIKE $${values.length} OR data->>'ownerName' ILIKE $${values.length})`);
	}
	return { where: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', values };
}

const RANKING_ELIGIBLE_USER_SQL = "(u.shadow IS NULL OR u.shadow = false) AND (COALESCE(u.freeze, '') = '') AND (u.auth_provider IS NULL OR u.auth_provider <> 'imposter')";

class PostgresAdapter extends DatabaseAdapter {
	supportsNotificationCursor = true;
	async findOperatorRewardBadges(query) {
		const { rows } = await this.pool.query(
			'SELECT id, name, summary, flavor FROM extension_badges WHERE id = $1 OR name = $1 ORDER BY (id = $1) DESC LIMIT 2', [query]);
		return rows;
	}

	async applyOperatorRewardBadge(row) {
		const { rowCount } = await this.pool.query(
			`INSERT INTO operator_reward_badge_actions (id, user_id, badge_id, operation, actor, award)
			 SELECT $1, u.id, $3, $4, $5, $6::jsonb FROM users u
			 WHERE u.id = $2 AND u.account_operation IS NULL AND u.reward_badges = $7::jsonb
			 AND date_trunc('milliseconds', u.created_at) IS NOT DISTINCT FROM $8::timestamptz FOR UPDATE`,
			[row.id, row.userId, row.badgeId, row.operation, row.actor, row.award == null ? null : JSON.stringify(row.award), JSON.stringify(row.expected), row.createdAt]);
		if (rowCount) this._invalidateUserCache(row.userId);
		return rowCount === 1;
	}

	async createExtensionBadge({ id, name, keyId, summary = '所定の条件を達成したユーザー', flavor = null }) {
		const { rows } = await this.pool.query(
			`INSERT INTO extension_badges (id, name, created_by, summary, flavor) VALUES ($1, $2, $3, $4, $5)
			 ON CONFLICT (id) DO UPDATE SET id = excluded.id
			 WHERE extension_badges.name = excluded.name AND extension_badges.summary = excluded.summary
			 AND extension_badges.flavor IS NOT DISTINCT FROM excluded.flavor
			 RETURNING id, name, summary, flavor`, [id, name, keyId, summary, flavor]);
		return rows[0] || null;
	}

	async grantExtensionBadge({ id, userId, keyId }) {
		const { rows } = await this.pool.query(
			`INSERT INTO extension_badge_grants (badge_id, user_id, granted_by)
			 SELECT b.id, u.id, $3 FROM extension_badges b, users u
			 WHERE b.id = $1 AND u.id = $2 AND u.account_operation IS NULL
			   AND NOT (u.reward_badges @> jsonb_build_array(jsonb_build_object('revoked_reward', b.id)))
			 FOR UPDATE OF u
			 ON CONFLICT (badge_id, user_id) DO UPDATE SET badge_id = excluded.badge_id
			 RETURNING badge_id`, [id, userId, keyId]);
		this._invalidateUserCache(userId);
		return Boolean(rows[0]);
	}

	async createExtensionLinkRequest(row) {
		await this.pool.query(
			`INSERT INTO extension_link_requests (id, user_id, provider, actor, access_token_id, expires_at)
			 VALUES ($1,$2,$3,$4,$5,$6)`,
			[row.id, row.user_id, row.provider, row.actor, row.access_token_id, row.expires_at]);
	}

	async getExtensionLinkRequest(id, userId) {
		const { rows } = await this.pool.query(
			`SELECT * FROM extension_link_requests WHERE id = $1 AND user_id = $2
			 AND consumed_at IS NULL AND expires_at > CURRENT_TIMESTAMP`, [id, userId]);
		return rows[0] || null;
	}

	async consumeExtensionLinkRequest(id, userId) {
		const { rowCount } = await this.pool.query(
			`UPDATE extension_link_requests SET consumed_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2
			 AND consumed_at IS NULL AND expires_at > CURRENT_TIMESTAMP`, [id, userId]);
		return rowCount === 1;
	}

	async releaseExtensionLinkRequest(id, userId) {
		await this.pool.query(
			'UPDATE extension_link_requests SET consumed_at = NULL WHERE id = $1 AND user_id = $2',
			[id, userId]);
	}

	async createModLog(input) {
		const m = require('../modLogs'); const row = m.normalizeRecord(input, crypto.randomUUID());
		const inserted = await this.pool.query('INSERT INTO mod_logs (id, created_at, actor_type, actor_id, action, target_type, target_id, result) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING RETURNING id', [row.id,row.createdAt,row.actorType,row.actorId,row.action,row.targetType,row.targetId,row.result]);
		if (!inserted.rowCount) {
			const { rows } = await this.pool.query('SELECT id,created_at AS "createdAt",actor_type AS "actorType",actor_id AS "actorId",action,target_type AS "targetType",target_id AS "targetId",result FROM mod_logs WHERE id=$1', [row.id]);
			if (!rows[0] || !m.sameRecord(rows[0], row)) throw new Error('Mod log ID conflict');
		}
		return row;
	}
	async searchModLogs(input = {}) {
		const m = require('../modLogs'); const q = m.query(input, 'postgres');
		const { rows } = await this.pool.query(q.sql, q.args);
		return m.page(rows.map(m.mapRow), q.limit);
	}
	async getHubEmojiSets(filters = {}) {
		const { where, values } = hubListFilter(filters);
		const { limit, offset } = hubListPage(filters);
		const order = hubListOrder(filters.sort, values);
		values.push(limit + 1, offset);
		const { rows } = await this.pool.query(
			`SELECT data FROM hub_emoji_sets${where}${order} LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return { items: rows.slice(0, limit).map((row) => row.data), hasMore: rows.length > limit };
	}
	async getHubEmojiSet(id) {
		const { rows } = await this.pool.query('SELECT data FROM hub_emoji_sets WHERE id = $1', [String(id)]);
		return rows[0]?.data || null;
	}
	async getHubEmojiSetsByIds(ids) {
		const unique = [...new Set((ids || []).map(String))];
		if (unique.length === 0) return [];
		const { rows } = await this.pool.query('SELECT data FROM hub_emoji_sets WHERE id = ANY($1)', [unique]);
		return rows.map((row) => row.data);
	}
	async createHubEmojiSet(record) {
		await this.pool.query(
			'INSERT INTO hub_emoji_sets (id, owner_id, created_at, data) VALUES ($1, $2, $3, $4)',
			[record.id, record.ownerId, record.createdAt, JSON.stringify(record)],
		);
		return record;
	}
	async updateHubEmojiSet(record) {
		const result = await this.pool.query(
			'UPDATE hub_emoji_sets SET data = $2 WHERE id = $1',
			[record.id, JSON.stringify(record)],
		);
		return result.rowCount ? record : null;
	}
	async deleteHubEmojiSet(id) {
		const result = await this.pool.query(
			'DELETE FROM hub_emoji_sets WHERE id = $1',
			[String(id)],
		);
		return result.rowCount > 0;
	}
	async getHubThemes(filters = {}) {
		const { where, values } = hubListFilter(filters);
		const { limit, offset } = hubListPage(filters);
		const order = hubListOrder(filters.sort, values);
		values.push(limit + 1, offset);
		const { rows } = await this.pool.query(
			`SELECT data FROM hub_themes${where}${order} LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return { items: rows.slice(0, limit).map((row) => row.data), hasMore: rows.length > limit };
	}
	async getHubTheme(id) {
		const { rows } = await this.pool.query('SELECT data FROM hub_themes WHERE id = $1', [String(id)]);
		return rows[0]?.data || null;
	}
	async createHubTheme(record) {
		await this.pool.query(
			'INSERT INTO hub_themes (id, owner_id, created_at, data) VALUES ($1, $2, $3, $4)',
			[record.id, record.ownerId, record.createdAt, JSON.stringify(record)],
		);
		return record;
	}
	async updateHubTheme(record) {
		const result = await this.pool.query(
			'UPDATE hub_themes SET data = $2 WHERE id = $1',
			[record.id, JSON.stringify(record)],
		);
		return result.rowCount ? record : null;
	}
	async deleteHubTheme(id) {
		const result = await this.pool.query(
			'DELETE FROM hub_themes WHERE id = $1',
			[String(id)],
		);
		return result.rowCount > 0;
	}
	async getHubPocketSetIds(userId) {
		const { rows } = await this.pool.query(
			'SELECT set_id FROM hub_pocket_sets WHERE user_id = $1 ORDER BY created_at ASC, set_id ASC',
			[userId],
		);
		return rows.map((row) => row.set_id);
	}
	async addHubPocketSets(userId, setIds) {
		const ids = [...new Set((setIds || []).map(String))];
		if (ids.length > 0) {
			const now = Date.now();
			const values = [];
			const tuples = ids.map((setId, index) => {
				values.push(userId, setId, now + index);
				return `($${values.length - 2}, $${values.length - 1}, $${values.length})`;
			});
			await this.pool.query(
				`INSERT INTO hub_pocket_sets (user_id, set_id, created_at) VALUES ${tuples.join(', ')} ON CONFLICT (user_id, set_id) DO NOTHING`,
				values,
			);
		}
		return this.getHubPocketSetIds(userId);
	}
	async removeHubPocketSet(userId, setId) {
		await this.pool.query(
			'DELETE FROM hub_pocket_sets WHERE user_id = $1 AND set_id = $2',
			[userId, String(setId)],
		);
		return this.getHubPocketSetIds(userId);
	}
	async getHubPocketEmojiSets(userId, filters = {}) {
		const { where, values } = hubListFilter({ query: filters.query });
		const { limit, offset } = hubListPage(filters);
		const order = hubListOrder(filters.sort, values)
			.replaceAll('created_at', 'hub_emoji_sets.created_at')
			.replaceAll(' id DESC', ' hub_emoji_sets.id DESC');
		values.push(userId, limit + 1, offset);
		const { rows } = await this.pool.query(
			`SELECT hub_emoji_sets.data FROM hub_emoji_sets
			 JOIN hub_pocket_sets ON hub_pocket_sets.set_id = hub_emoji_sets.id
			 WHERE hub_pocket_sets.user_id = $${values.length - 2}${where ? ` AND ${where.slice(' WHERE '.length)}` : ''}${order}
			 LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return { items: rows.slice(0, limit).map((row) => row.data), hasMore: rows.length > limit };
	}
	async findTranslationByHash(sourceHash, targetLanguage) {
		const { rows } = await this.pool.query(
			'SELECT source_text AS "sourceText", source_normalized AS "sourceNormalized", source_language AS "sourceLanguage", target_language AS "targetLanguage", translated_text AS "translatedText" FROM translations WHERE source_hash = $1 AND target_language = $2 LIMIT 1',
			[String(sourceHash), String(targetLanguage)],
		);
		return rows[0] || null;
	}
	async findTranslationCandidates({ targetLanguage, sourceLanguage = null, terms = [], termCount = 0, minLength = 0, maxLength = Number.MAX_SAFE_INTEGER } = {}) {
		if (!terms.length) return [];
		const { rows } = await this.pool.query(
			`SELECT t.source_text AS "sourceText", t.source_normalized AS "sourceNormalized", t.source_language AS "sourceLanguage", t.target_language AS "targetLanguage", t.translated_text AS "translatedText", COUNT(*)::int AS shared
			 FROM translation_terms tt
			 JOIN translations t ON t.id = tt.translation_id
			 WHERE tt.term = ANY($1::text[])
			   AND t.target_language = $2
			   AND ($3::text IS NULL OR t.source_language = $3)
			   AND t.norm_length BETWEEN $4 AND $5
			 GROUP BY t.id
			 HAVING COUNT(*) * 10 >= 3 * ($6 + t.bigram_count)
			 ORDER BY shared DESC
			 LIMIT 50`,
			[terms, String(targetLanguage), sourceLanguage ? String(sourceLanguage) : null, Number(minLength) || 0, Number(maxLength) || Number.MAX_SAFE_INTEGER, Number(termCount) || 0],
		);
		return rows;
	}
	async saveTranslation(record) {
		const row = {
			id: crypto.randomUUID(),
			sourceHash: String(record.sourceHash),
			sourceText: String(record.sourceText),
			sourceNormalized: String(record.sourceNormalized || ''),
			normLength: String(record.sourceNormalized || '').length,
			bigramCount: Number(record.bigramCount) || 0,
			sourceLanguage: String(record.sourceLanguage),
			targetLanguage: String(record.targetLanguage),
			translatedText: String(record.translatedText),
			createdAt: Date.now(),
		};
		const upserted = await this.pool.query(
			`INSERT INTO translations (id, source_hash, source_text, source_normalized, norm_length, bigram_count, source_language, target_language, translated_text, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
			 ON CONFLICT (source_hash, target_language) DO UPDATE SET source_text = EXCLUDED.source_text, source_normalized = EXCLUDED.source_normalized, norm_length = EXCLUDED.norm_length, bigram_count = EXCLUDED.bigram_count, source_language = EXCLUDED.source_language, translated_text = EXCLUDED.translated_text
			 RETURNING id`,
			[row.id, row.sourceHash, row.sourceText, row.sourceNormalized, row.normLength, row.bigramCount, row.sourceLanguage, row.targetLanguage, row.translatedText, row.createdAt],
		);
		const terms = Array.isArray(record.terms) ? record.terms : [];
		const translationId = upserted.rows[0]?.id || row.id;
		if (terms.length) {
			await this.pool.query(
				'INSERT INTO translation_terms (translation_id, term) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING',
				[translationId, terms],
			);
		}
		return row;
	}
	constructor(options = {}) {
		super();
		this.attachmentCleanup = new AttachmentCleanup(this);
		this.config = options;
		this.pool = null;
		this.transactionRetries = Math.max(
			0,
			Math.min(10, Math.floor(Number(options.transactionRetries) || 5)),
		);
		this.retryBaseDelayMs = Math.max(
			10,
			Math.min(5000, Math.floor(Number(options.retryBaseDelayMs) || 50)),
		);
		this.groupDmReadCache = new Map();
		this.groupDmReadCacheGeneration = 0;
		this.foryouRelationshipBatchRetryAt = 0;
		this.foryouRelationshipBatchProbePending = false;
		this.supportsGroupDmSendIdempotency = true;
		this.postArchiveStats = {
			shadowChecks: 0,
			shadowMismatches: 0,
			archiveServed: 0,
		};
		this._postBodyArchiveStore = null;
		this._postArchiveUnavailable = false;
	}

	async connect() {
		const connectionString = String(
			this.config.connectionString || process.env.DATABASE_URL || '',
		).trim();

		if (!connectionString) {
			throw new Error('PostgreSQL connection string is required (DATABASE_URL or config.database.postgres.connectionString)');
		}

		let parsedConnectionString;
		try {
			parsedConnectionString = new URL(connectionString);
		} catch (_) {
			throw new Error('Invalid PostgreSQL connection string. Set DATABASE_URL to a complete postgres:// or postgresql:// URL.');
		}
		if (!['postgres:', 'postgresql:'].includes(parsedConnectionString.protocol)) {
			throw new Error('Invalid PostgreSQL connection string protocol. DATABASE_URL must start with postgres:// or postgresql://.');
		}
		if (!parsedConnectionString.hostname && !parsedConnectionString.searchParams.get('host')) {
			throw new Error('Invalid PostgreSQL connection string host. Set a hostname in DATABASE_URL, or use the host query parameter for a local Unix socket.');
		}
		const sslMode = parsedConnectionString.searchParams.get('sslmode');
		if (
			sslMode &&
			!['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full', 'no-verify'].includes(sslMode)
		) {
			throw new Error('Invalid PostgreSQL sslmode. Use disable, allow, prefer, require, verify-ca, verify-full, or no-verify.');
		}

		// poolMax は config 側で安全上限に丸め済み。アダプターを直接構築した場合も
		// 明示指定がなければ 10 を上限にして migration 等の接続枠を残す。
		const explicitPoolMax = Math.floor(Number(this.config.poolMax));
		const requestedPoolMax = Number.isFinite(explicitPoolMax) && explicitPoolMax > 0
			? explicitPoolMax
			: Math.min(Math.floor(Number(this.config.poolSize)) || 10, 10);
		const poolMax = Math.max(1, Math.min(100, requestedPoolMax));
		const poolMin = Math.min(poolMax, Math.max(1, Number(this.config.poolMin) || 2));
		const poolOptions = {
			connectionString,
			max: poolMax,
			min: poolMin,
			idleTimeoutMillis: this.config.poolIdleTimeoutMs || 300000,
			connectionTimeoutMillis: this.config.connectionTimeoutMs || 10000,
			maxLifetimeSeconds: this.config.poolMaxLifetimeSeconds || 1800,
			keepAlive: true,
			keepAliveInitialDelayMillis: 10000,
		};
		if (this.config.sslCa) {
			poolOptions.ssl = { ca: this.config.sslCa, rejectUnauthorized: true };
		} else if (this.config.ssl === true) {
			poolOptions.ssl = { rejectUnauthorized: false };
		} else if (sslMode && ['verify-full', 'verify-ca', 'require', 'prefer', 'allow'].includes(sslMode)) {
			// verify-full/verify-ca では明示的なCA証明書なしに pg v8 がハングするため、
			// システムのCA束を優先し、なければ Node.js のデフォルトに委ねる。
			const fs = require('fs');
			const SYSTEM_CA_PATHS = [
				'/etc/ssl/certs/ca-certificates.crt',   // Debian/Ubuntu
				'/etc/pki/tls/certs/ca-bundle.crt',     // RHEL/CentOS
				'/etc/ssl/ca-bundle.pem',                // OpenSUSE
			];
			let systemCa = null;
			for (const caPath of SYSTEM_CA_PATHS) {
				try { systemCa = fs.readFileSync(caPath); break; } catch (_) {}
			}
			poolOptions.ssl = systemCa
				? { ca: systemCa, rejectUnauthorized: ['verify-full', 'verify-ca'].includes(sslMode) }
				: { rejectUnauthorized: false };
		}
		this.pool = new Pool(poolOptions);

		let client;
		const warmupClients = [];
		try {
			client = await this.pool.connect();
			await client.query('SELECT 1');
			client.release();
			client = null;

			await Promise.all(Array.from({ length: poolMin }, async () => {
				const warmupClient = await this.pool.connect();
				warmupClients.push(warmupClient);
			}));
			for (const warmupClient of warmupClients.splice(0)) warmupClient.release();
		} catch (error) {
			await this.pool.end();
			this.pool = null;
			if (['EAI_AGAIN', 'ENOTFOUND'].includes(error?.code)) {
				throw new Error(`PostgreSQL host "${error.hostname || 'unknown'}" could not be resolved. Check DATABASE_URL and set the complete database connection URL, not a name such as "base".`);
			}
			throw error;
		} finally {
			client?.release();
			for (const warmupClient of warmupClients.splice(0)) warmupClient.release();
		}

		console.log(`[PostgresAdapter] Connected to PostgreSQL (pool ${poolMin}-${poolMax})`);
	}

	async disconnect() {
		if (this.pool) {
			await this.pool.end();
			this.pool = null;
			console.log('[PostgresAdapter] Disconnected from PostgreSQL');
		}
	}

	async exportDataSnapshot() {
		if (!this.pool) throw new Error('PostgreSQL adapter is not connected');
		return exportPostgresSnapshot(this.pool, 'postgres');
	}

	async importDataSnapshot(snapshot, options = {}) {
		if (!this.pool) throw new Error('PostgreSQL adapter is not connected');
		const result = await importPostgresSnapshot(this.pool, normalizeSnapshot(snapshot), options);
		// メッセージ別テーブルは書き込み側の正なので、スナップショットに含まれて
		// 投入済みなら作り直さない。テーブル分が無い古いスナップショットだけ、
		// 移行で入れ替えた group_dms に合わせて post から作り直す。
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const { rows: existingMessages } = await this.pool.query('SELECT 1 FROM group_dm_messages LIMIT 1');
			if (existingMessages.length > 0) {
				this._clearGroupDmReadCache();
				return result;
			}
			await this.pool.query('DELETE FROM group_dm_messages');
			await this.pool.query(
				`INSERT INTO group_dm_messages (dm_id, seq, message_id, sender_id, body)
				 SELECT g.id, elem.ord - 1, elem.value ->> 'id',
				        CASE WHEN elem.value ->> 'userid' ~ '^-?[0-9]+$' THEN (elem.value ->> 'userid')::int END,
				        elem.value
				   FROM group_dms g
				  CROSS JOIN LATERAL jsonb_array_elements(
				          CASE WHEN jsonb_typeof(g.post) = 'array' THEN g.post ELSE '[]'::jsonb END
				        ) WITH ORDINALITY AS elem(value, ord)`,
			);
			// 作り直したテーブルに合わせて集約カラムも揃える（列が無い移行先では失敗させない）。
			await this.pool.query(
				`UPDATE group_dms
				    SET message_count = (SELECT COUNT(*)::int FROM group_dm_messages m WHERE m.dm_id = group_dms.id),
				        latest_message = (SELECT m.body FROM group_dm_messages m WHERE m.dm_id = group_dms.id ORDER BY m.seq DESC LIMIT 1)`,
			).catch(() => {});
		}
		this._clearGroupDmReadCache();
		return result;
	}

	_isRetryableTransactionError(error) {
		if (!error) return false;
		if (error.code === '40001' || error.code === '40P01') return true;
		const msg = String(error.message || '');
		return /restart transaction|transaction retry|retry transaction|could not serialize|deadlock detected/i.test(msg);
	}

	async _waitForTransactionRetry(attempt) {
		const jitter = Math.floor(Math.random() * 50);
		const delay = Math.min(
			2000,
			this.retryBaseDelayMs * (2 ** Math.max(0, attempt - 1)) + jitter,
		);
		await new Promise((resolve) => setTimeout(resolve, delay));
	}

	async _withTransaction(operation) {
		let lastError;
		for (let attempt = 0; attempt <= this.transactionRetries; attempt += 1) {
			const client = await this.pool.connect();
			let started = false;
			try {
				await client.query('BEGIN');
				started = true;
				const result = await operation(client);
				await client.query('COMMIT');
				return result;
			} catch (error) {
				lastError = error;
				if (started) {
					try {
						await client.query('ROLLBACK');
					} catch (_) {
						// Ignored to preserve original error
					}
				}
				if (
					!this._isRetryableTransactionError(error) ||
					attempt >= this.transactionRetries
				) {
					throw error;
				}
				await this._waitForTransactionRetry(attempt + 1);
			} finally {
				client.release();
			}
		}
		throw lastError;
	}

	_normalizeUserBlockList(user) {
		return normalizeUserRow(user);
	}

	_normalizePost(post) {
		return normalizePostRow(post);
	}

	// ==================== User Methods ====================

	async getUserByScid(scid) {
		if (!scid) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM users WHERE LOWER(scid) = LOWER($1) LIMIT 1',
			[String(scid)],
		);
		const user = normalizeUserRow(rows[0]);
		if (user) this._setCachedUser(user);
		return user;
	}

	async getUserByHandleId(handleId) {
		if (!handleId) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM users WHERE LOWER(handle_id) = LOWER($1) LIMIT 1',
			[String(handleId)],
		);
		const user = normalizeUserRow(rows[0]);
		if (user) this._setCachedUser(user);
		return user;
	}

	async getUsersByHandleIds(handleIds) {
		const handles = [...new Set((Array.isArray(handleIds) ? handleIds : [])
			.map((handle) => String(handle || '').trim().toLowerCase())
			.filter(Boolean))];
		if (handles.length === 0) return [];
		const { rows } = await this.pool.query(
			'SELECT * FROM users WHERE LOWER(handle_id) = ANY($1::text[])',
			[handles],
		);
		return rows.map((row) => {
			const user = normalizeUserRow(row);
			if (user) this._setCachedUser(user);
			return user;
		}).filter(Boolean);
	}

	// 投稿の著者表示に要る項目だけへ絞る。完全レコードから作っても
	// 射影クエリの行から作っても同じ形になる。
	_projectPostAuthor(user) {
		if (!user) return null;
		return normalizeUserRow({
			id: user.id,
			auth_provider: user.auth_provider,
			external_id: user.external_id,
			name: user.name,
			scid: user.scid,
			handle: user.handle,
			handle_id: user.handle_id,
			icon_data: user.icon_data,
			bio: user.bio,
			header_image: user.header_image,
			verify: user.verify,
			admin: user.admin,
			settings: user.settings,
			reward_badges: user.reward_badges,
			block: user.block,
			shadow: user.shadow,
			created_at: user.created_at,
		});
	}

	_getAuthorCache() {
		if (!this._authorCache) {
			const cacheCfg = appConfig.cache || {};
			if (cacheCfg.userCacheEnabled !== false) {
				this._authorCache = new MemoryBoundedCache({
					maxSize: cacheCfg.userCacheMaxSize || 3000,
					ttlMs: cacheCfg.userCacheTtlMs || 300000,
					maxHeapMb: cacheCfg.memoryCacheMaxHeapMb || 0,
				});
			}
		}
		return this._authorCache;
	}

	_setCachedUser(user) {
		if (!user) return;
		const cache = this._getUserCache();
		if (cache) cache.set(user.id, user);
		const authorCache = this._getAuthorCache();
		if (authorCache) authorCache.set(user.id, this._projectPostAuthor(user));
	}

	_updateCachedUser(userId, patch) {
		const cache = this._getUserCache();
		const current = cache?.get(Number(userId));
		if (cache && current) {
			cache.set(Number(userId), { ...current, ...patch, id: Number(userId) });
		}
		const authorCache = this._getAuthorCache();
		const currentAuthor = authorCache?.get(Number(userId));
		if (authorCache && currentAuthor) {
			authorCache.set(Number(userId), this._projectPostAuthor({ ...currentAuthor, ...patch, id: Number(userId) }));
		}
	}

	_getUserCache() {
		if (!this._userCache) {
			const cacheCfg = appConfig.cache || {};
			if (cacheCfg.userCacheEnabled !== false) {
				this._userCache = new MemoryBoundedCache({
					maxSize: cacheCfg.userCacheMaxSize || 3000,
					ttlMs: cacheCfg.userCacheTtlMs || 300000,
					maxHeapMb: cacheCfg.memoryCacheMaxHeapMb || 0,
				});
			}
		}
		return this._userCache;
	}

	_getProfileStatsCache() {
		if (!this._profileStatsCache) {
			this._profileStatsCache = new MemoryBoundedCache({
				maxSize: 3000,
				ttlMs: 30000,
			});
		}
		return this._profileStatsCache;
	}

	_invalidateProfileStatsCache(userId) {
		if (this._profileStatsCache) {
			if (userId != null) {
				this._profileStatsCache.delete(Number(userId));
			} else {
				this._profileStatsCache.clear();
			}
		}
	}

	async getUserById(id, { fresh = false } = {}) {
		if (id == null) return null;
		const userId = Number(id);
		if (!Number.isSafeInteger(userId) || userId <= 0) return null;

		const cache = this._getUserCache();
		const cached = fresh ? null : cache?.get(userId);
		if (cached) return cached;

		const { rows } = await this.pool.query(
			'SELECT * FROM users WHERE id = $1 LIMIT 1',
			[userId],
		);
		const user = normalizeUserRow(rows[0]);
		if (user) {
			this._setCachedUser(user);
		} else if (fresh) {
			cache?.delete(userId);
		}
		return user;
	}

	async getUsersByIds(userIds) {
		const ids = [...new Set((userIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (ids.length === 0) return [];

		const cache = this._getUserCache();
		const userMap = new Map();
		const missingIds = [];

		for (const id of ids) {
			const cached = cache?.get(id);
			if (cached) {
				userMap.set(id, cached);
			} else {
				missingIds.push(id);
			}
		}

		for (let offset = 0; offset < missingIds.length; offset += 500) {
			const { rows } = await this.pool.query(
				'SELECT * FROM users WHERE id = ANY($1::int[])',
				[missingIds.slice(offset, offset + 500)],
			);
			for (const row of rows) {
				const user = normalizeUserRow(row);
				if (user) {
					this._setCachedUser(user);
					userMap.set(user.id, user);
				}
			}
		}

		return ids.map((id) => userMap.get(id)).filter(Boolean);
	}

	// プレゼンス表示に要る項目だけを返す。キャッシュ済みの完全レコードは
	// そのまま使い、未キャッシュ分だけ id と settings 列を読む。
	// 部分レコードを完全レコード用キャッシュへは入れない。
	async getUsersPresenceByIds(userIds) {
		const ids = [...new Set((userIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (ids.length === 0) return [];
		const cache = this._getUserCache();
		const resultById = new Map();
		const missingIds = [];
		for (const id of ids) {
			const cached = cache?.get(id);
			if (cached) {
				const settings = cached.settings || {};
				resultById.set(id, {
					id,
					lock: Boolean(settings.lock),
					settings: {
						presence_status: settings.presence_status,
						presence_text: settings.presence_text,
					},
				});
			} else {
				missingIds.push(id);
			}
		}
		for (let offset = 0; offset < missingIds.length; offset += 500) {
			const { rows } = await this.pool.query(
				'SELECT id, settings FROM users WHERE id = ANY($1::int[])',
				[missingIds.slice(offset, offset + 500)],
			);
			for (const row of rows) {
				const settings = parseJsonSafe(row.settings, {});
				resultById.set(Number(row.id), {
					id: Number(row.id),
					lock: Boolean(settings.lock),
					settings: {
						presence_status: settings.presence_status,
						presence_text: settings.presence_text,
					},
				});
			}
		}
		return ids.map((id) => resultById.get(id)).filter(Boolean);
	}

	// ブロック判定に要る項目だけを返す。取得時点とキャッシュの扱いは
	// getUsersPresenceByIds と同じ。
	async getUsersBlockListsByIds(userIds) {
		const ids = [...new Set((userIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (ids.length === 0) return [];
		const cache = this._getUserCache();
		const resultById = new Map();
		const missingIds = [];
		for (const id of ids) {
			const cached = cache?.get(id);
			if (cached) {
				const imposter = cached.settings?.imposter || {};
				resultById.set(id, {
					id,
					block: [...(cached.block || [])],
					imposter_parent_id: Number(imposter.parent_id) || null,
					imposter_member_ids: (Array.isArray(imposter.members) ? imposter.members : [])
						.map((member) => Number(member?.user_id)).filter((memberId) => memberId > 0),
				});
			} else {
				missingIds.push(id);
			}
		}
		for (let offset = 0; offset < missingIds.length; offset += 500) {
			const { rows } = await this.pool.query(
				`SELECT id, block,
				        settings -> 'imposter' ->> 'parent_id' AS imposter_parent_id,
				        settings -> 'imposter' -> 'members' AS imposter_members
				 FROM users WHERE id = ANY($1::int[])`,
				[missingIds.slice(offset, offset + 500)],
			);
			for (const row of rows) {
				const id = Number(row.id);
				const members = parseJsonSafe(row.imposter_members, []);
				resultById.set(id, {
					id,
					block: normalizeBlockList(parseJsonSafe(row.block, []), id),
					imposter_parent_id: Number(row.imposter_parent_id) || null,
					imposter_member_ids: (Array.isArray(members) ? members : [])
						.map((member) => Number(member?.user_id)).filter((memberId) => memberId > 0),
				});
			}
		}
		return ids.map((id) => resultById.get(id)).filter(Boolean);
	}

	async getPostAuthorsByIds(userIds) {
		const ids = [...new Set((userIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (ids.length === 0) return [];

		// 著者表示に要る列だけを読む。完全レコード用キャッシュには
		// 部分レコードを入れず、射影専用キャッシュで保持する。
		const authorCache = this._getAuthorCache();
		const userCache = this._getUserCache();
		const authorById = new Map();
		const missingIds = [];
		for (const id of ids) {
			const cachedAuthor = authorCache?.get(id);
			if (cachedAuthor) {
				authorById.set(id, cachedAuthor);
				continue;
			}
			const cachedUser = userCache?.get(id);
			if (cachedUser) {
				const author = this._projectPostAuthor(cachedUser);
				authorCache?.set(id, author);
				authorById.set(id, author);
				continue;
			}
			missingIds.push(id);
		}
		for (let offset = 0; offset < missingIds.length; offset += 500) {
			const { rows } = await this.pool.query(
				`SELECT id, auth_provider, external_id, name, scid, handle, handle_id,
				        icon_data, bio, header_image, verify, admin, settings, reward_badges, block, shadow, created_at
				 FROM users WHERE id = ANY($1::int[])`,
				[missingIds.slice(offset, offset + 500)],
			);
			for (const row of rows) {
				const author = this._projectPostAuthor(row);
				if (author) {
					authorCache?.set(author.id, author);
					authorById.set(author.id, author);
				}
			}
		}
		return ids.map((id) => authorById.get(id)).filter(Boolean);
	}

	_invalidateUserCache(userId) {
		if (this._userCache) {
			if (userId != null) {
				this._userCache.delete(Number(userId));
			} else {
				this._userCache.clear();
			}
		}
		if (this._authorCache) {
			if (userId != null) {
				this._authorCache.delete(Number(userId));
			} else {
				this._authorCache.clear();
			}
		}
		if (this._affinityCache) {
			if (userId != null) {
				this._affinityCache.delete(Number(userId));
			} else {
				this._affinityCache.clear();
			}
		}
		if (this._followCache) {
			if (userId != null) {
				this._followCache.delete(Number(userId));
			} else {
				this._followCache.clear();
			}
		}
		this._invalidateProfileStatsCache(userId);
	}

	async getUserByExternalId(authProvider, externalId) {
		if (!authProvider || externalId == null) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM users WHERE auth_provider = $1 AND external_id = $2 LIMIT 1',
			[String(authProvider), String(externalId)],
		);
		const user = normalizeUserRow(rows[0]);
		if (user) this._setCachedUser(user);
		return user;
	}

	async getGithubContributorFlags(userIds, cutoff) {
		const { rows } = await this.pool.query(
			`SELECT DISTINCT p.user_id FROM user_auth_providers p JOIN github_contributor_checks c
			 ON c.actor_id = p.provider_user_id WHERE p.provider = 'github' AND COALESCE(p.provider_profile->>'githubApplication','true') <> 'false' AND p.user_id = ANY($1::int[])
			 AND c.eligible AND c.checked_at > $2`, [userIds, cutoff]);
		return rows.map(row => Number(row.user_id));
	}

	async getGithubContributorLinks(userId) {
		return (await this.pool.query(
			`SELECT p.provider_user_id AS "actorId", c.eligible, c.checked_at AS "checkedAt", c.retry_after AS "retryAfter"
			 FROM user_auth_providers p LEFT JOIN github_contributor_checks c ON c.actor_id = p.provider_user_id
			 WHERE p.provider = 'github' AND COALESCE(p.provider_profile->>'githubApplication','true') <> 'false' AND p.user_id = $1`, [userId])).rows;
	}

	async getDueGithubContributor(cutoff, now) {
		return (await this.pool.query(
			`SELECT p.provider_user_id AS "actorId", p.user_id AS "userId"
			 FROM user_auth_providers p LEFT JOIN github_contributor_checks c ON c.actor_id = p.provider_user_id
			 WHERE p.provider = 'github' AND COALESCE(p.provider_profile->>'githubApplication','true') <> 'false' AND p.provider_user_id ~ '^[1-9][0-9]{0,19}$'
			 AND COALESCE(c.retry_after, 0) <= $2 AND COALESCE(c.checked_at, 0) <= $1
			 ORDER BY c.checked_at NULLS FIRST, p.id LIMIT 1`, [cutoff, now])).rows[0] || null;
	}

	async claimGithubContributorCheck(actorId, now, cutoff, lease) {
		const { rowCount } = await this.pool.query(
			`INSERT INTO github_contributor_checks(actor_id, retry_after) VALUES($1,$2)
			 ON CONFLICT(actor_id) DO UPDATE SET retry_after = EXCLUDED.retry_after
			 WHERE github_contributor_checks.retry_after <= $3
			 AND COALESCE(github_contributor_checks.checked_at, 0) <= $4`,
			[actorId, lease, now, cutoff]);
		return rowCount ? lease : null;
	}

	async finishGithubContributorCheck(actorId, lease, eligible, now) {
		await this.pool.query(`UPDATE github_contributor_checks SET eligible=$3, checked_at=$4, retry_after=0
			WHERE actor_id=$1 AND retry_after=$2`, [actorId, lease, eligible, now]);
	}

	async getUserAuthProviders(userId) {
		const targetId = Number(userId);
		const user = await this.getUserById(targetId);
		if (!user) return [];

		const { rows } = await this.pool.query(
			'SELECT id, user_id AS "userId", provider, provider_user_id AS "providerUserId", provider_profile AS "providerProfile", created_at AS "createdAt" FROM user_auth_providers WHERE user_id = $1 ORDER BY id ASC',
			[targetId],
		);

		const records = rows.map((r) => ({
			id: r.id,
			userId: r.userId,
			provider: r.provider,
			providerUserId: r.providerUserId,
			providerProfile: typeof r.providerProfile === 'string' ? JSON.parse(r.providerProfile) : (r.providerProfile || {}),
			createdAt: r.createdAt,
		}));

		const hasScratch = records.some((r) => String(r.provider).toLowerCase() === 'scratch');
		if (!hasScratch && user.scid) {
			records.unshift({
				id: 0,
				userId: targetId,
				provider: 'scratch',
				providerUserId: user.scid,
				providerProfile: { username: user.scid },
				isPrimary: records.length === 0,
				createdAt: user.created_at || new Date(),
			});
		}
		// users の auth_provider/external_id も、紐づけ行が無い場合の有効なログイン方法として一覧に含める。
		// 一覧から消すと、解除ガードや設定画面の表示が実態とズレる。
		const hasExternal = records.some((r) => String(r.provider).toLowerCase() === String(user.auth_provider || '').toLowerCase()
			&& String(r.providerUserId) === String(user.external_id));
		if (!hasExternal && user.auth_provider && user.external_id) {
			records.push({
				id: 0,
				userId: targetId,
				provider: user.auth_provider,
				providerUserId: user.external_id,
				providerProfile: user.external_profile || {},
				isPrimary: records.length === 0,
				createdAt: user.created_at || new Date(),
			});
		}

		return records;
	}

	// 認証プロバイダの紐づけ行そのものを返す（保存済みプロファイルが必要な
	// 検証フロー用）。紐づけ行が無い場合は users 側の主方式としての保存分も見る。
	async getAuthProviderRecord(provider, providerUserId) {
		if (!provider || providerUserId == null) return null;
		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();

		const { rows } = await this.pool.query(
			`SELECT user_id, provider_profile FROM user_auth_providers
			 WHERE LOWER(provider) = $1 AND LOWER(provider_user_id) = $2
			 LIMIT 1`,
			[normProvider, normUserId.toLowerCase()],
		);
		if (rows[0]) {
			const profile = typeof rows[0].provider_profile === 'string'
				? parseJsonSafe(rows[0].provider_profile, {})
				: (rows[0].provider_profile || {});
			return { userId: Number(rows[0].user_id), providerProfile: profile };
		}

		const { rows: userRows } = await this.pool.query(
			'SELECT id, external_profile FROM users WHERE auth_provider = $1 AND external_id = $2 LIMIT 1',
			[normProvider, normUserId],
		);
		if (userRows[0]) {
			const profile = typeof userRows[0].external_profile === 'string'
				? parseJsonSafe(userRows[0].external_profile, {})
				: (userRows[0].external_profile || {});
			return { userId: Number(userRows[0].id), providerProfile: profile };
		}
		return null;
	}

	async updateAuthProviderProfile(provider, providerUserId, providerProfile) {
		if (!provider || providerUserId == null) return;
		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();
		const profileJson = JSON.stringify(providerProfile || {});

		const { rowCount } = await this.pool.query(
			`UPDATE user_auth_providers SET provider_profile = $3::jsonb
			 WHERE LOWER(provider) = $1 AND LOWER(provider_user_id) = $2`,
			[normProvider, normUserId.toLowerCase(), profileJson],
		);
		if (!rowCount) {
			await this.pool.query(
				`UPDATE users SET external_profile = $3::jsonb
				 WHERE auth_provider = $1 AND external_id = $2`,
				[normProvider, normUserId, profileJson],
			);
		}
	}

	async findUserByAuthProvider(provider, providerUserId) {
		if (!provider || providerUserId == null) return null;
		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();

		const { rows } = await this.pool.query(
			`SELECT u.* FROM users u
			 JOIN user_auth_providers p ON u.id = p.user_id
			 WHERE LOWER(p.provider) = $1 AND LOWER(p.provider_user_id) = $2
			 LIMIT 1`,
			[normProvider, normUserId.toLowerCase()],
		);

		if (rows.length > 0) return normalizeUserRow(rows[0]);

		if (normProvider === 'scratch' || normProvider === 'local') {
			const userByScid = await this.getUserByScid(normUserId);
			if (userByScid) return userByScid;
		}

		const userByExt = await this.getUserByExternalId(normProvider, normUserId);
		if (userByExt) return userByExt;

		return null;
	}

	async linkAuthProvider(userId, provider, providerUserId, providerProfile = {}) {
		const targetId = Number(userId);
		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();

		const existingUser = await this.findUserByAuthProvider(normProvider, normUserId);
		if (existingUser && existingUser.id !== targetId) {
			throw authProviderAlreadyLinkedError();
		}

		const profileJson = JSON.stringify(providerProfile || {});
		const { rows } = await this.pool.query(
			`INSERT INTO user_auth_providers (user_id, provider, provider_user_id, provider_profile, created_at)
			 VALUES ($1, $2, $3, $4::jsonb, NOW())
			 ON CONFLICT (provider, provider_user_id) DO UPDATE SET provider_profile = EXCLUDED.provider_profile
			 WHERE user_auth_providers.user_id = EXCLUDED.user_id
			 RETURNING id, user_id AS "userId", provider, provider_user_id AS "providerUserId", provider_profile AS "providerProfile", created_at AS "createdAt"`,
			[targetId, normProvider, normUserId, profileJson],
		);

		if (!rows.length) {
			throw authProviderAlreadyLinkedError();
		}
		if (normProvider === 'scratch') {
			await this.pool.query(
				'UPDATE users SET scid = COALESCE(scid, $1) WHERE id = $2',
				[normUserId, targetId],
			);
		}
		if (normProvider === 'scratch') this._updateCachedUser(targetId, { scid: normUserId });

		const r = rows[0];
		return {
			id: r.id,
			userId: r.userId,
			provider: r.provider,
			providerUserId: r.providerUserId,
			providerProfile: typeof r.providerProfile === 'string' ? JSON.parse(r.providerProfile) : (r.providerProfile || {}),
			createdAt: r.createdAt,
		};
	}

	async unlinkAuthProvider(userId, provider, providerUserId = null) {
		const targetId = Number(userId);
		const normProvider = String(provider).toLowerCase();
		const linkedProviders = await this.getUserAuthProviders(targetId);

		if (linkedProviders.length <= 1) {
			const err = new Error('最後のログイン方法を解除することはできません。アカウントには最低1つのログイン方法が必要です。');
			err.status = 400;
			err.code = 'cannot_unlink_last_provider';
			throw err;
		}

		if (providerUserId != null) {
			await this.pool.query(
				'DELETE FROM user_auth_providers WHERE user_id = $1 AND LOWER(provider) = $2 AND LOWER(provider_user_id) = $3',
				[targetId, normProvider, String(providerUserId).toLowerCase()],
			);
		} else {
			await this.pool.query(
				'DELETE FROM user_auth_providers WHERE user_id = $1 AND LOWER(provider) = $2',
				[targetId, normProvider],
			);
		}

		if (normProvider === 'scratch') {
			await this.pool.query(
				'UPDATE users SET scid = NULL WHERE id = $1',
				[targetId],
			);
		}
		if (normProvider === 'scratch') this._updateCachedUser(targetId, { scid: null });

		return { success: true };
	}

	async revokeAuthProvider(userId, provider) {
		const targetId = Number(userId);
		const normProvider = String(provider || '').toLowerCase();
		if (!normProvider) return { revoked: false, reason: 'invalid_provider' };

		const linkedProviders = await this.getUserAuthProviders(targetId);
		const remaining = linkedProviders.filter((p) => String(p.provider).toLowerCase() !== normProvider);
		if (linkedProviders.length <= 1 || remaining.length < 1) {
			return { revoked: false, reason: 'last_provider' };
		}

		await this.pool.query(
			'DELETE FROM user_auth_providers WHERE user_id = $1 AND LOWER(provider) = $2',
			[targetId, normProvider],
		);

		const user = await this.getUserById(targetId);
		const fallback = remaining[0];
		const sets = [];
		const values = [];
		let idx = 1;
		if (normProvider === 'scratch' && user?.scid) {
			sets.push('scid = NULL');
		}
		// primaryの外部IDが残ると、連携解除後も同じプロバイダーで再ログインできてしまうため無効化する。
		if (user && String(user.auth_provider || '').toLowerCase() === normProvider) {
			sets.push(`auth_provider = $${idx++}`);
			values.push(String(fallback.provider).toLowerCase());
			sets.push('external_id = NULL');
			sets.push('provider_domain = NULL');
			sets.push(`external_profile = $${idx++}::jsonb`);
			values.push(JSON.stringify(fallback.providerProfile || {}));
		}
		if (sets.length > 0) {
			values.push(targetId);
			await this.pool.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${idx}`, values);
			const cacheUpdate = {};
			if (normProvider === 'scratch' && user?.scid) {
				cacheUpdate.scid = null;
			}
			if (user && String(user.auth_provider || '').toLowerCase() === normProvider) {
				cacheUpdate.auth_provider = String(fallback.provider).toLowerCase();
				cacheUpdate.external_id = null;
				cacheUpdate.provider_domain = null;
				cacheUpdate.external_profile = fallback.providerProfile || {};
			}
			if (Object.keys(cacheUpdate).length > 0) this._updateCachedUser(targetId, cacheUpdate);
		}

		return {
			revoked: true,
			provider: normProvider,
			remainingProviders: remaining.map((p) => p.provider),
		};
	}

	async createUser(userData) {
		const user = await this._insertUser(userData, this.pool);
		if (user) this._setCachedUser(user);
		return user;
	}

	async issueSignupInvite({ codeHash, issuerUserId, expiresInSeconds, verifiedLimit = 3 }) {
		if (!isSignupInviteHash(codeHash)) throw new TypeError('Invalid signup invite hash');
		if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds < 1) {
			throw new TypeError('Invalid signup invite expiry');
		}
		if (!Number.isSafeInteger(verifiedLimit) || verifiedLimit < 0) {
			throw new TypeError('Invalid verified signup invite limit');
		}
		const issuerId = issuerUserId === null ? null : Number(issuerUserId);
		if (issuerId !== null && (
			!['number', 'string'].includes(typeof issuerUserId)
			|| !Number.isInteger(issuerId) || issuerId < 1 || issuerId > 2147483647
		)) {
			throw signupInviteIssueError('invite_issue_forbidden');
		}

		return this._withTransaction(async (client) => {
			if (issuerId !== null) {
				// ロック待機中に確定した発行も、次の照会で数える。
				await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
				const { rows: [issuer] } = await client.query(
					`SELECT admin, verify, "freeze", account_operation, auth_provider, settings
					 FROM users WHERE id = $1 FOR NO KEY UPDATE`,
					[issuerId],
				);
				if (!issuer || issuer.freeze || issuer.account_operation || isImposter(issuer)
					|| (!issuer.admin && !issuer.verify)) {
					throw signupInviteIssueError('invite_issue_forbidden');
				}
				if (!issuer.admin) {
					if (verifiedLimit === 0) throw signupInviteIssueError('invite_issue_limit');
					const { rows: [blocked] } = await client.query(
						`SELECT CEIL(EXTRACT(EPOCH FROM issued_at + INTERVAL '24 hours' - statement_timestamp()))::int
						        AS "retryAfterSeconds"
						 FROM signup_invites
						 WHERE issuer_user_id = $1 AND issued_at > statement_timestamp() - INTERVAL '24 hours'
						 ORDER BY issued_at DESC OFFSET ($2::bigint - 1) LIMIT 1`,
						[issuerId, verifiedLimit],
					);
					if (blocked) throw signupInviteIssueError('invite_issue_limit', blocked);
				}
			}
			const { rows: [invite] } = await client.query(
				`INSERT INTO signup_invites (code_hash, issuer_user_id, issued_at, expires_at)
				 VALUES ($1, $2, statement_timestamp(), statement_timestamp() + $3::double precision * INTERVAL '1 second')
				 ON CONFLICT (code_hash) DO NOTHING RETURNING expires_at`,
				[codeHash, issuerId, expiresInSeconds],
			);
			if (!invite) throw signupInviteIssueError('invite_code_conflict');
			return { expiresAt: toIsoString(invite.expires_at) };
		});
	}

	async createUserWithSignupInvite(userData, codeHash, initialAuthProvider = null) {
		if (!isSignupInviteHash(codeHash)) return null;
		const user = await this._withTransaction(async (client) => {
			await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
			const { rowCount: available } = await client.query(
				`SELECT 1 FROM signup_invites WHERE code_hash = $1 AND redeemed_at IS NULL FOR UPDATE`,
				[codeHash],
			);
			if (!available) return null;
			// 有効期限はロックの取得後に確認する。
			const { rowCount: claimed } = await client.query(
				`UPDATE signup_invites SET redeemed_at = statement_timestamp()
				 WHERE code_hash = $1 AND expires_at > statement_timestamp()`,
				[codeHash],
			);
			if (!claimed) return null;
			if (!initialAuthProvider) return this._insertUser(userData, client, true);
			return this._insertSignupUserWithProvider(client, userData, initialAuthProvider);
		});
		if (user) this._setCachedUser(user);
		return user;
	}

	async _insertSignupUserWithProvider(client, userData, { provider, providerUserId, profile }) {
		const providerName = String(provider || '').toLowerCase();
		const userId = String(providerUserId ?? '').trim();
		if (!providerName || !userId) throw new TypeError('Invalid initial auth provider');
		const lookupId = userId.toLowerCase();

		// 同じ認証情報を別の招待で同時登録する場合も、大文字小文字を区別しない。
		await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
			JSON.stringify(['signup-invite-provider', providerName, lookupId]),
		]);
		const { rowCount: exists } = await client.query(
			`SELECT 1 FROM user_auth_providers WHERE LOWER(provider) = $1 AND LOWER(provider_user_id) = $2
			 UNION ALL
			 SELECT 1 FROM users WHERE (auth_provider = $1 AND external_id = $3)
			    OR ($1 IN ('scratch', 'local') AND LOWER(scid) = LOWER($3))
			 LIMIT 1`,
			[providerName, lookupId, userId],
		);
		if (exists) throw authProviderAlreadyLinkedError();
		const signupData = providerName === 'scratch' && !userData.scid ? { ...userData, scid: userId } : userData;
		const user = await this._insertUser(signupData, client, true);
		const { rowCount: linked } = await client.query(
			`INSERT INTO user_auth_providers (user_id, provider, provider_user_id, provider_profile, created_at)
			 VALUES ($1, $2, $3, $4::jsonb, NOW()) ON CONFLICT (provider, provider_user_id) DO NOTHING`,
			[user.id, providerName, userId, JSON.stringify(profile || {})],
		);
		if (!linked) throw authProviderAlreadyLinkedError();
		return user;
	}

	async _insertUser(userData, client, inTransaction = false) {
		const provider = userData.auth_provider || 'local';
		const now = new Date().toISOString();

		const countResult = await client.query('SELECT COUNT(*)::bigint AS count FROM users');
		const count = Number(countResult.rows[0].count);
		const digits = Math.max(4, String(Math.max(count, 1)).length);

		for (let attempt = 0; attempt < 20; attempt += 1) {
			const id = crypto.randomInt(1, 10 ** digits);
			const { rows: retiredRows } = await client.query('SELECT 1 FROM retired_user_ids WHERE id = $1', [id]);
			if (retiredRows.length > 0) continue;
			const handle = formatNyaitterId(selectNyaitterId(id, provider, userData.external_id));

			const address = userData.nyaitter_address || null;
			if (inTransaction) await client.query('SAVEPOINT signup_user_id');
			try {
				const { rows } = await client.query(
					`INSERT INTO users (id, scid, name, handle, nyaitter_address, auth_provider, provider_domain, external_id, external_profile, uuid, settings, "block", bio, header_image, icon_data, created_at)
					 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb, $12::jsonb, $13, $14, $15, $16) RETURNING *`,
					[
						id,
						userData.scid || null,
						userData.name || userData.scid || handle,
						handle,
						address,
						provider,
						userData.provider_domain || null,
						userData.external_id || null,
						userData.external_profile ? JSON.stringify(userData.external_profile) : null,
						userData.uuid || null,
						userData.settings ? JSON.stringify(userData.settings) : '{}',
						JSON.stringify(normalizeBlockList(userData.block, id)),
						userData.bio || userData.me || '',
						userData.header_image || null,
						userData.icon_data || null,
						now,
					],
				);
				if (inTransaction) {
					if (!rows[0]) throw new Error('Signup user was not created');
					await client.query('RELEASE SAVEPOINT signup_user_id');
				}
				return normalizeUserRow(rows[0]);
			} catch (error) {
				if (error.code !== '23505') throw error;
				if (inTransaction) {
					await client.query('ROLLBACK TO SAVEPOINT signup_user_id');
					await client.query('RELEASE SAVEPOINT signup_user_id');
				}
			}
		}
		throw new Error('Could not allocate a unique Nyaitter ID');
	}

	async searchUsers(query, limit = 20, offset = 0, { cursor = null, withNextCursor = false, excludeSearchExcluded = false } = {}) {
		const q = String(query || '').trim();
		if (!q) return withNextCursor ? { users: [], has_more: false, next_cursor: null } : [];
		const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
		const decodedCursor = typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null;
		const targetId = decodedCursor ? Number(decodedCursor.id) : null;
		const digits = q.replace(/^#/, '').replace(/\D/g, '');
		const pattern = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

		let sql = `SELECT * FROM users WHERE (name ILIKE $1 OR handle ILIKE $1 OR handle_id ILIKE $1 OR bio ILIKE $1`;
		const values = [pattern];

		if (digits) {
			values.push(`%${digits}%`);
			sql += ` OR CAST(id AS TEXT) LIKE $${values.length}`;
		}
		sql += `)`;
		if (excludeSearchExcluded) sql += ` AND (shadow IS NULL OR shadow = false) AND (COALESCE("freeze", '') = '')`;

		if (targetId != null) {
			values.push(targetId);
			sql += ` AND id > $${values.length}`;
		}

		values.push(safeLimit + 1);
		const limitIdx = values.length;

		let offsetSql = '';
		if (targetId == null) {
			const safeOffset = Math.max(Number(offset) || 0, 0);
			if (safeOffset > 0) {
				values.push(safeOffset);
				offsetSql = ` OFFSET $${values.length}`;
			}
		}

		sql += ` ORDER BY id ASC LIMIT $${limitIdx}${offsetSql}`;

		const { rows } = await this.pool.query(sql, values);
		const users = rows.map(normalizeUserRow);
		const hasMore = users.length > safeLimit;
		const slice = users.slice(0, safeLimit);
		const lastUser = slice.length > 0 ? slice[slice.length - 1] : null;
		const nextCursor = hasMore && lastUser
			? encodePostCursor({ id: lastUser.id, created_at: lastUser.created_at || new Date(0).toISOString() })
			: null;

		if (withNextCursor) {
			return { users: slice, has_more: hasMore, next_cursor: nextCursor };
		}
		return slice;
	}

	async getUsersByFlag(flag) {
		if (!['admin', 'verify'].includes(flag)) return [];
		const { rows } = await this.pool.query(
			`SELECT * FROM users WHERE ${flag} = TRUE ORDER BY id ASC`,
		);
		return rows.map(normalizeUserRow);
	}

	async getImpostersByParentId(parentId) {
		const id = Number(parentId);
		if (!Number.isSafeInteger(id) || id <= 0) return [];
		const { rows } = await this.pool.query(
			`SELECT * FROM users
			 WHERE (auth_provider = 'imposter'
			    OR (settings IS NOT NULL AND jsonb_typeof(settings) = 'object' AND settings ? 'imposter'))
			   AND jsonb_typeof(settings -> 'imposter') = 'object'
			   AND settings -> 'imposter' ->> 'parent_id' = $1
			 ORDER BY id ASC`,
			[String(id)],
		);
		return rows.map(normalizeUserRow);
	}

	async getImpostersRelatedToUserIds(userIds) {
		const ids = [...new Set((userIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (ids.length === 0) return [];
		const users = [];
		for (let offset = 0; offset < ids.length; offset += 500) {
			const chunk = ids.slice(offset, offset + 500);
			const { rows } = await this.pool.query(
				`SELECT * FROM users
				 WHERE (auth_provider = 'imposter'
				    OR (settings IS NOT NULL AND jsonb_typeof(settings) = 'object' AND settings ? 'imposter'))
				   AND (
				     id = ANY($1::int[])
				     OR (jsonb_typeof(settings -> 'imposter') = 'object' AND (
				       settings -> 'imposter' ->> 'parent_id' = ANY($2::text[])
				       OR EXISTS (
				         SELECT 1
				         FROM jsonb_array_elements(
				           CASE WHEN jsonb_typeof(settings -> 'imposter' -> 'members') = 'array'
				                THEN settings -> 'imposter' -> 'members' ELSE '[]'::jsonb END
				         ) AS member
				         WHERE member ->> 'user_id' = ANY($2::text[])
				       )
				     ))
				   )
				 ORDER BY id ASC`,
				[chunk, chunk.map(String)],
			);
			users.push(...rows.map(normalizeUserRow).filter(Boolean));
		}
		return users;
	}

	async getImposterUsers() {
		const { rows } = await this.pool.query(
			`SELECT * FROM users
			 WHERE auth_provider = 'imposter'
			    OR (settings IS NOT NULL AND jsonb_typeof(settings) = 'object' AND settings ? 'imposter')
			 ORDER BY id ASC`,
		);
		return rows.map(normalizeUserRow);
	}

	async getRecommendedUsers(limit = 3, excludedUserId = null) {
		const normalizedLimit = Math.min(Math.max(Number(limit) || 3, 1), 100);
		const values = [normalizedLimit];
		const conditions = ["(shadow IS NULL OR shadow = false)", "(COALESCE(\"freeze\", '') = '')", "(auth_provider IS NULL OR auth_provider <> 'imposter')"];
		if (excludedUserId != null && Number.isSafeInteger(Number(excludedUserId))) {
			conditions.push(`id <> $${values.push(Number(excludedUserId))}`);
		}
		const { rows } = await this.pool.query(
			`SELECT *
			 FROM users
			 WHERE ${conditions.join(' AND ')}
			 ORDER BY created_at DESC, id ASC
			 LIMIT $1`,
			values,
		);
		return rows.map(normalizeUserRow);
	}

	// フォローの完全な集合を500件ずつのページで取得する（配信・候補の判定に使うため切り捨てない）。
	async _getAllFollowIdRows(userId, startOffset = 0) {
		const rows = [];
		const pageSize = 500;
		for (let offset = startOffset; ; offset += pageSize) {
			const { rows: page } = await this.pool.query(
				'SELECT following_id FROM follows WHERE follower_id = $1 ORDER BY created_at DESC, following_id ASC LIMIT $2 OFFSET $3',
				[Number(userId), pageSize, offset],
			);
			rows.push(...page);
			if (page.length < pageSize) break;
		}
		return rows;
	}

	async getUserRecommendationProfile(userId, options = {}) {
		const id = Number(userId);
		if (!Number.isSafeInteger(id) || id <= 0) {
			return {
				affinities: [], genreAffinities: [], follows: [], extendedFollows: [], reacted: [],
				dislikedPostIds: [], dislikedAuthors: [], blockedAuthors: [],
			};
		}
		const followPromise = this._getAllFollowIdRows(id).then((rows) => ({ rows }));
		// 拡張フォローは候補の著者についてだけ判定する。全二段先を
		// 列挙するとフォロー先の数に比例して重くなり、上限で切り捨てると
		// 候補の著者が偶然外れる。候補が渡されない呼び出しでは従来どおり
		// 上限付きで列挙する。空の候補では判定自体を行わない。
		// 判定はフォロー先の一覧を渡し、候補のフォロワーの中にいるかで
		// 行う。見つかった時点で止められるため、二段先の全列挙より軽い。
		const extendedPromise = Array.isArray(options?.extendedCandidateIds)
			? (async () => {
				const candidateIds = [...new Set(options.extendedCandidateIds.map(Number)
					.filter((candidateId) => Number.isSafeInteger(candidateId) && candidateId > 0 && candidateId !== id))];
				if (candidateIds.length === 0) return { rows: [] };
				const followIds = ((await followPromise).rows || [])
					.map((row) => Number(row.following_id))
					.filter((followId) => Number.isSafeInteger(followId) && followId > 0);
				if (followIds.length === 0) return { rows: [] };
				if (followIds.length > 20000) {
					return this.pool.query(
						`SELECT cand.id AS user_id
						 FROM unnest($2::int[]) AS cand(id)
						 WHERE EXISTS (
						   SELECT 1 FROM follows f2
						   JOIN follows f1 ON f1.follower_id = $1 AND f1.following_id = f2.follower_id
						   WHERE f2.following_id = cand.id
						 )`,
						[id, candidateIds],
					);
				}
				return this.pool.query(
					`SELECT cand.id AS user_id
					 FROM unnest($2::int[]) AS cand(id)
					 WHERE EXISTS (
					   SELECT 1 FROM follows f2
					   WHERE f2.follower_id = ANY($1::int[]) AND f2.following_id = cand.id
					 )`,
					[followIds, candidateIds],
				);
			})()
			: this.pool.query(
				`SELECT DISTINCT f2.following_id AS user_id
				 FROM follows f1
				 JOIN follows f2 ON f2.follower_id = f1.following_id
				 WHERE f1.follower_id = $1 AND f2.following_id <> $1
				 LIMIT 1000`,
				[id],
			);
		const [affinityResult, genreAffinityResult, followResult, extendedResult, reactionResult, feedback, user, muteIds] = await Promise.all([
			this.pool.query(
				'SELECT keyword, score, updated_at FROM user_keyword_affinities WHERE user_id = $1 ORDER BY score DESC LIMIT 200',
				[id],
			),
			this.pool.query(
				'SELECT genre, score, updated_at FROM user_genre_affinities WHERE user_id = $1 ORDER BY score DESC LIMIT 200',
				[id],
			).catch(() => ({ rows: [] })),
			followPromise,
			extendedPromise,
			this.pool.query(
				`SELECT post_id FROM (
					(SELECT post_id, created_at FROM likes WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100)
					UNION ALL
					(SELECT post_id, created_at FROM stars WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100)
					UNION ALL
					(SELECT post_id, created_at FROM reposts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100)
				) _r`,
				[id],
			),
			this.getPostFeedbackForUser(id).catch(() => ({ postIds: [], authorIds: [] })),
			this.getUserById(id).catch(() => null),
			this.getMuteIds(id).catch(() => []),
		]);
		const follows = (followResult.rows || []).map((row) => Number(row.following_id));
		const directFollows = new Set(follows);
		const extendedFollows = new Set();
		for (const row of extendedResult.rows || []) {
			const candidateId = Number(row.user_id);
			if (Number.isSafeInteger(candidateId) && !directFollows.has(candidateId)) extendedFollows.add(candidateId);
		}
		return {
			affinities: (affinityResult.rows || []).map((row) => ({
				keyword: row.keyword,
				score: Number(row.score) || 0,
				updated_at: row.updated_at,
			})),
			genreAffinities: (genreAffinityResult.rows || []).map((row) => ({
				genre: row.genre,
				score: Number(row.score) || 0,
				updated_at: row.updated_at,
			})),
			follows,
			extendedFollows: [...extendedFollows],
			reacted: [...new Set((reactionResult.rows || []).map((row) => Number(row.post_id)).filter(Number.isSafeInteger))],
			dislikedPostIds: feedback?.postIds || [],
			dislikedAuthors: feedback?.authorIds || [],
			dislikedAuthorCounts: feedback?.authorCounts || new Map(),
			negativeTagCounts: feedback?.tagCounts || new Map(),
			blockedAuthors: normalizeBlockList(user?.block, id),
			mutedAuthors: muteIds || [],
		};
	}

	// おすすめ合図の判定だけに使う軽量プロファイル。反応・評価・ミュートは読まない。
	async getForyouRelevanceProfile(userId) {
		return this._getForyouRelevanceProfile(userId);
	}

	// 発行元が同じ合図で必要とする閲覧者だけ。同点の並び順が結果に影響する
	// 親和性2系統のSQLはまとめず、決定的なフォロー1ページ目とブロックだけを読む。
	getForyouRelevanceProfiles(userIds) {
		const ids = [...new Set(userIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (ids.length > 8) throw new RangeError('Too many foryou relevance profiles');
		const retryAt = this.foryouRelationshipBatchRetryAt;
		if (ids.length < 2 || retryAt > Date.now() || this.foryouRelationshipBatchProbePending) {
			return new Map(ids.map((id) => [id, this.getForyouRelevanceProfile(id)]));
		}
		// 復旧確認の間は他のバッチを積まず、通常の閲覧者別クエリを使う。
		const probing = retryAt > 0;
		if (probing) this.foryouRelationshipBatchProbePending = true;
		const relationships = Promise.resolve().then(() => this.pool.query(
			`SELECT viewer.id,
				(SELECT block FROM users WHERE users.id = viewer.id LIMIT 1) AS block,
				ARRAY(SELECT following_id FROM follows WHERE follower_id = viewer.id
				ORDER BY created_at DESC, following_id ASC LIMIT 500
				) AS following_ids
			FROM unnest($1::integer[]) AS viewer(id)`,
			[ids],
		)).then(({ rows }) => new Map(rows.map((row) => [Number(row.id), row])))
			.then((rows) => {
				// 発生済みの別バッチの遅い成功や、新しい障害で延長された待機を消さない。
				if (probing && retryAt === this.foryouRelationshipBatchRetryAt) {
					this.foryouRelationshipBatchRetryAt = 0;
				}
				return rows;
			})
			.catch(() => {
				this.foryouRelationshipBatchRetryAt = Math.max(
					this.foryouRelationshipBatchRetryAt,
					Date.now() + FORYOU_RELATIONSHIP_BATCH_COOLDOWN_MS,
				);
				return null;
			})
			.finally(() => {
				if (probing) this.foryouRelationshipBatchProbePending = false;
			});
		return new Map(ids.map((id) => [
			id, this._getForyouRelevanceProfile(id, relationships),
		]));
	}

	async _getForyouRelevanceProfile(userId, relationships = null) {
		const id = Number(userId);
		if (!Number.isSafeInteger(id) || id <= 0) {
			return { follows: [], affinities: [], genreAffinities: [], blockedAuthors: [] };
		}
		const fallbackFollows = (offset = 0) => this._getAllFollowIdRows(id, offset)
			.then((rows) => rows.map((row) => Number(row.following_id)));
		// ブロックが確認できなければおすすめ合図を送らない。空リストとして扱わない。
		const fallbackBlocks = () => this.pool.query('SELECT block FROM users WHERE id = $1 LIMIT 1', [id])
			.then(({ rows }) => rows[0]?.block);
		const relationship = relationships?.then((rows) => rows?.get(id));
		const [follows, affinityResult, genreAffinityResult, block] = await Promise.all([
			relationship ? relationship.then(async (row) => {
				if (!Array.isArray(row?.following_ids)) return fallbackFollows();
				const firstPage = row.following_ids.map(Number);
				if (firstPage.length < 500) return firstPage;
				return firstPage.concat(await fallbackFollows(500));
			}) : fallbackFollows(),
			this.pool.query(
				'SELECT keyword, score, updated_at FROM user_keyword_affinities WHERE user_id = $1 ORDER BY score DESC LIMIT 200',
				[id],
			),
			this.pool.query(
				'SELECT genre, score, updated_at FROM user_genre_affinities WHERE user_id = $1 ORDER BY score DESC LIMIT 200',
				[id],
			).catch(() => ({ rows: [] })),
			relationship ? relationship.then((row) => (
				row && Object.hasOwn(row, 'block') ? row.block : fallbackBlocks()
			)) : fallbackBlocks(),
		]);
		return {
			follows,
			affinities: (affinityResult.rows || []).map((row) => ({
				keyword: row.keyword,
				score: Number(row.score) || 0,
				updated_at: row.updated_at,
			})),
			genreAffinities: (genreAffinityResult.rows || []).map((row) => ({
				genre: row.genre,
				score: Number(row.score) || 0,
				updated_at: row.updated_at,
			})),
			blockedAuthors: normalizeBlockList(block, id),
		};
	}

	async getUserStatus(userId) {
		const { rows } = await this.pool.query(
			'SELECT shadow FROM users WHERE id = $1',
			[Number(userId)],
		);
		if (!rows[0]) return null;
		return { shadow: Boolean(rows[0].shadow) };
	}

	async setUserStatus(userId, status) {
		// shadow が指定されていない場合は現状を返すだけ（未指定を false と解釈して上書きしない）。
		if (!status || status.shadow === undefined) return this.getUserStatus(userId);
		const shadow = Boolean(status.shadow);
		const { rows } = await this.pool.query(
			'UPDATE users SET shadow = $2 WHERE id = $1 RETURNING shadow',
			[Number(userId), shadow],
		);
		if (!rows[0]) return null;
		this._updateCachedUser(userId, { shadow });
		return { shadow: Boolean(rows[0].shadow) };
	}

	async updateUserProfile(userId, profileData) {
		const fields = [];
		const values = [];
		let idx = 1;

		if (profileData.name !== undefined) {
			fields.push(`name = $${idx++}`);
			values.push(profileData.name);
		}
		if (profileData.bio !== undefined) {
			fields.push(`bio = $${idx++}`);
			values.push(profileData.bio);
		} else if (profileData.me !== undefined) {
			fields.push(`bio = $${idx++}`);
			values.push(profileData.me);
		}
		if (profileData.header_image !== undefined) {
			fields.push(`header_image = $${idx++}`);
			values.push(profileData.header_image);
		}
		if (profileData.icon_data !== undefined) {
			fields.push(`icon_data = $${idx++}`);
			values.push(profileData.icon_data);
		}
		if (profileData.handle_id !== undefined) {
			fields.push(`handle_id = $${idx++}`);
			values.push(profileData.handle_id);
		}
		if (profileData.settings !== undefined) {
			fields.push(`settings = $${idx++}::jsonb`);
			values.push(JSON.stringify(profileData.settings || {}));
		}
		if (profileData.block !== undefined) {
			fields.push(`"block" = $${idx++}::jsonb`);
			values.push(JSON.stringify(normalizeBlockList(profileData.block, userId)));
		}
		if (profileData.verify !== undefined) {
			fields.push(`verify = $${idx++}`);
			values.push(Boolean(profileData.verify));
		}
		if (profileData.freeze !== undefined) {
			fields.push(`"freeze" = $${idx++}`);
			values.push(profileData.freeze || null);
		}
		if (profileData.admin !== undefined) {
			fields.push(`admin = $${idx++}`);
			values.push(Boolean(profileData.admin));
		}
		if (profileData.shadow !== undefined) {
			fields.push(`shadow = $${idx++}`);
			values.push(Boolean(profileData.shadow));
		}
		if (fields.length === 0) return this.getUserById(userId);

		values.push(Number(userId));
		const { rows } = await this.pool.query(
			`UPDATE users SET ${fields.join(', ')} WHERE id = $${idx} RETURNING *`,
			values,
		);
		const user = normalizeUserRow(rows[0]);
		this._setCachedUser(user);
		return user;
	}

	async recordPostAgeEstimate(postId, userId, band) {
		const normalizedPostId = Number(postId);
		const normalizedUserId = Number(userId);
		if (!Number.isSafeInteger(normalizedPostId) || normalizedPostId <= 0) return null;
		if (!Number.isSafeInteger(normalizedUserId) || normalizedUserId <= 0) return null;
		if (!['under13', '13-15', '16-17', '18-24', '25-34', '35over'].includes(band)) return null;
		const { rows } = await this.pool.query(
			`INSERT INTO post_age_estimates (post_id, user_id, band)
			 VALUES ($1, $2, $3)
			 ON CONFLICT (post_id) DO UPDATE SET user_id = EXCLUDED.user_id, band = EXCLUDED.band, created_at = now()
			 RETURNING *`,
			[normalizedPostId, normalizedUserId, band],
		);
		return rows[0] || null;
	}

	async getPostAgeBands(userId, limit = 50) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
		const { rows } = await this.pool.query(
			'SELECT band FROM post_age_estimates WHERE user_id = $1 ORDER BY created_at DESC, post_id DESC LIMIT $2',
			[Number(userId), safeLimit],
		);
		return rows.map((row) => row.band);
	}

	async updateUserAgeEstimate(userId, fields = {}) {
		const sets = [];
		const values = [];
		if (fields.ageEstimate !== undefined) {
			const estimate = fields.ageEstimate == null ? null : Number(fields.ageEstimate);
			if (estimate == null || (Number.isFinite(estimate) && estimate >= 0 && estimate <= 120)) {
				values.push(estimate);
				sets.push(`age_estimate = $${values.length}`);
			}
		}
		if (fields.ageSource !== undefined) {
			values.push(['post', 'ondevice', 'api'].includes(fields.ageSource) ? fields.ageSource : null);
			sets.push(`age_source = $${values.length}`);
		}
		if (fields.ageSamples !== undefined) {
			values.push(Math.max(0, Number(fields.ageSamples) || 0));
			sets.push(`age_samples = $${values.length}`);
		}
		if (fields.ageEstimatedAt !== undefined) {
			values.push(fields.ageEstimatedAt == null ? null : toIsoString(fields.ageEstimatedAt));
			sets.push(`age_estimated_at = $${values.length}`);
		}
		if (sets.length === 0) return this.getUserById(userId);
		values.push(Number(userId));
		const { rows } = await this.pool.query(
			`UPDATE users SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`,
			values,
		);
		const user = normalizeUserRow(rows[0]);
		this._setCachedUser(user);
		return user;
	}

	async beginAccountOperation(userId, operation) {
		if (!['deleting'].includes(operation)) throw new Error('Invalid account operation');
		const { rows } = await this.pool.query(
			`UPDATE users
			 SET account_operation = $2
			 WHERE id = $1
			   AND auth_provider <> 'nyaitter'
			   AND account_operation IS NULL
			 RETURNING *`,
			[Number(userId), operation],
		);
		const user = normalizeUserRow(rows[0] || null);
		this._setCachedUser(user);
		return user;
	}

	async finishAccountOperation(userId, operation) {
		const { rows } = await this.pool.query(
			`UPDATE users SET account_operation = NULL
			 WHERE id = $1 AND account_operation = $2
			 RETURNING *`,
			[Number(userId), operation],
		);
		const user = normalizeUserRow(rows[0] || null);
		this._setCachedUser(user);
		return user;
	}

	async updateUserLastActiveAt(userId) {
		await this.pool.query(
			'UPDATE users SET last_active_at = NOW() WHERE id = $1',
			[Number(userId)],
		);
		this._invalidateUserCache(userId);
		return true;
	}

	async findIdleAccountCandidates({ inactiveBefore, noEngagementBefore, batchSize = 20 } = {}) {
		const { rows } = await this.pool.query(
			`SELECT u.id,
					COALESCE(u.last_active_at, write_activity.last_activity_at) AS last_activity_at
			 FROM users u
			 LEFT JOIN LATERAL (
				 SELECT MAX(t) AS last_activity_at FROM (
					 SELECT MAX(created_at) AS t FROM posts WHERE user_id = u.id
					 UNION ALL SELECT MAX(created_at) FROM likes WHERE user_id = u.id
					 UNION ALL SELECT MAX(created_at) FROM stars WHERE user_id = u.id
					 UNION ALL SELECT MAX(created_at) FROM reposts WHERE user_id = u.id
					 UNION ALL SELECT MAX(sent_at) FROM dm_messages WHERE sender_id = u.id
					 UNION ALL SELECT MAX(created_at) FROM sessions WHERE user_id = u.id
				 ) s
			 ) write_activity ON true
			 WHERE NOT COALESCE(u.admin, false)
				 AND COALESCE(u."freeze", '') = ''
				 AND u.account_operation IS NULL
				 AND u.auth_provider <> 'nyaitter'
				 AND COALESCE(u.last_active_at, write_activity.last_activity_at) < $1
				 AND NOT EXISTS (
					 SELECT 1 FROM likes l JOIN posts p ON p.id = l.post_id
					 WHERE p.user_id = u.id AND l.created_at >= $2
				 )
				 AND NOT EXISTS (
					 SELECT 1 FROM stars s JOIN posts p ON p.id = s.post_id
					 WHERE p.user_id = u.id AND s.created_at >= $2
				 )
				 AND NOT EXISTS (
					 SELECT 1 FROM reposts r JOIN posts p ON p.id = r.post_id
					 WHERE p.user_id = u.id AND r.created_at >= $2
				 )
				 AND NOT EXISTS (
					 SELECT 1 FROM posts r
					 WHERE r.reply_to IN (SELECT id FROM posts WHERE user_id = u.id)
						 AND r.created_at >= $2
				 )
			 ORDER BY COALESCE(u.last_active_at, write_activity.last_activity_at) ASC
			 LIMIT $3`,
			[inactiveBefore, noEngagementBefore, batchSize],
		);
		return rows.map((row) => ({ id: Number(row.id), lastActivityAt: toIsoString(row.last_activity_at) }));
	}

	async deleteAccount(userId) {
		this._invalidateUserCache(userId);
		return this._withTransaction(async (client) => {
			const { rows: userRows } = await client.query(
				`SELECT id FROM users WHERE id = $1 AND account_operation = 'deleting' FOR UPDATE`,
				[Number(userId)],
			);
			if (!userRows[0]) return false;

			await trackRemoval(client);
			await client.query('DELETE FROM post_age_estimates WHERE user_id = $1 OR post_id IN (SELECT id FROM posts WHERE user_id = $1)', [userId]);
			const { rows: postRows } = await client.query('SELECT id, reply_to, repost_to FROM posts WHERE user_id = $1', [userId]);
			const postIds = postRows.map((row) => Number(row.id));
			if (postIds.length > 0) {
				// Decrement reply/repost counters on parents of posts created by this user
				await client.query(
					`UPDATE posts p SET reply_count = GREATEST(0, p.reply_count - c.n)
					 FROM (SELECT reply_to AS parent_id, COUNT(*)::int AS n FROM posts
					       WHERE user_id = $1 AND reply_to IS NOT NULL GROUP BY reply_to) c
					 WHERE p.id = c.parent_id`,
					[userId],
				);
				await client.query(
					`UPDATE posts p SET repost_count = GREATEST(0, p.repost_count - c.n)
					 FROM (SELECT repost_to AS parent_id, COUNT(*)::int AS n FROM posts
					       WHERE user_id = $1 AND repost_to IS NOT NULL GROUP BY repost_to) c
					 WHERE p.id = c.parent_id`,
					[userId],
				);
				await client.query('UPDATE posts SET repost_to = NULL WHERE repost_to = ANY($1::int[])', [postIds]);
				// 本人のポストへの他人のいいねはポストごと消えるため、
				// 付けた人のいいね総数から先に差し引く。本人の分は行ごと消える。
				await this._decrementLikeTotalsForPosts(client, postIds, Number(userId));
			}

			// Decrement like counters for posts liked by this user
			const { rows: userLikes } = await client.query('SELECT post_id FROM likes WHERE user_id = $1', [userId]);
			const likedPostIds = userLikes.map((r) => Number(r.post_id)).filter((id) => !postIds.includes(id));
			if (likedPostIds.length > 0) {
				await client.query('UPDATE posts SET like_count = GREATEST(0, like_count - 1) WHERE id = ANY($1::int[])', [likedPostIds]);
			}

			// Decrement star counters for posts starred by this user
			const { rows: userStars } = await client.query('SELECT post_id FROM stars WHERE user_id = $1', [userId]);
			const starredPostIds = userStars.map((r) => Number(r.post_id)).filter((id) => !postIds.includes(id));
			if (starredPostIds.length > 0) {
				await client.query('UPDATE posts SET star_count = GREATEST(0, star_count - 1) WHERE id = ANY($1::int[])', [starredPostIds]);
			}

			const { rows: channelRows } = await client.query(
				`SELECT id, participants FROM dm_channels WHERE participants @> ARRAY[$1]::int[] FOR UPDATE`,
				[userId],
			);
			for (const channel of channelRows) {
				const participants = (channel.participants || []).map(Number).filter((id) => id !== Number(userId));
				if (participants.length < 2) await client.query('DELETE FROM dm_channels WHERE id = $1', [channel.id]);
				else await client.query('UPDATE dm_channels SET participants = $2::int[] WHERE id = $1', [channel.id, participants]);
			}

			const { rows: groupRows } = await client.query(
`SELECT id, host_id, member, post, unread
					 FROM group_dms
					 WHERE host_id = $1 OR member @> ARRAY[$1]::int[]
					 FOR UPDATE`,
				[userId],
			);
			const gdmTableReady = await this._groupDmMessagesTableReady(client);
			for (const group of groupRows) {
				const members = (group.member || []).map(Number).filter((id) => id !== Number(userId));
				if (members.length === 0) {
					await client.query('DELETE FROM group_dms WHERE id = $1', [group.id]);
					continue;
				}
				// テーブルが正の環境では履歴をテーブルから読む。post 列は全置換の
				// 機会に合わせて更新し、集約カラムも実件数に揃える。
				let rawPost;
				if (gdmTableReady) {
					const { rows: bodyRows } = await client.query(
						'SELECT body FROM group_dm_messages WHERE dm_id = $1 ORDER BY seq',
						[group.id],
					);
					rawPost = bodyRows.map((row) => row.body);
				} else {
					rawPost = Array.isArray(group.post) ? group.post : parseJsonSafe(group.post, []);
				}
				const messages = rawPost.filter((message) => Number(message?.userid) !== Number(userId));
				const unread = { ...(typeof group.unread === 'object' && group.unread !== null ? group.unread : parseJsonSafe(group.unread, {})) };
				if (Array.isArray(unread._accepted)) unread._accepted = unread._accepted.filter((id) => Number(id) !== Number(userId));
				delete unread[String(userId)];
				const hostId = Number(group.host_id) === Number(userId) ? members[0] : Number(group.host_id);
				if (gdmTableReady) {
					await client.query(
						`UPDATE group_dms
						 SET host_id = $2, member = $3::int[], post = $4::jsonb, unread = $5::jsonb,
						     message_count = $6, latest_message = $7::jsonb
						 WHERE id = $1`,
						[group.id, hostId, members, JSON.stringify(messages), JSON.stringify(unread),
							messages.length, messages.length > 0 ? JSON.stringify(messages[messages.length - 1]) : null],
					);
				} else {
					await client.query(
						`UPDATE group_dms
						 SET host_id = $2, member = $3::int[], post = $4::jsonb, unread = $5::jsonb
						 WHERE id = $1`,
						[group.id, hostId, members, JSON.stringify(messages), JSON.stringify(unread)],
					);
				}
				await this._syncGroupDmMessages(client, group.id, messages);
			}

			const { rows: blockedUsers } = await client.query(
				'SELECT id, "block" FROM users WHERE "block" @> $1::jsonb',
				[JSON.stringify([Number(userId)])],
			);
			for (const bu of blockedUsers) {
				const rawBlock = Array.isArray(bu.block) ? bu.block : parseJsonSafe(bu.block, []);
				const block = normalizeBlockList(rawBlock.filter((id) => Number(id) !== Number(userId)), bu.id);
				await client.query('UPDATE users SET "block" = $2::jsonb WHERE id = $1', [bu.id, JSON.stringify(block)]);
			}

			await client.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM bot_tokens WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM trusted_login_ips WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM login_approvals WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM account_recovery_requests WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM blocked_login_ips WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM push_subscriptions WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM dm_e2e_session_state WHERE user_id = $1', [userId]);
			await client.query('DELETE FROM moderation_reports WHERE reporter_user_id = $1', [userId]);
			await client.query('DELETE FROM logs WHERE nyaitter_id = $1', [Number(userId)]);
			const result = await client.query('DELETE FROM users WHERE id = $1', [userId]);
			if (result.rowCount > 0) {
				await client.query('INSERT INTO retired_user_ids (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [userId]);
			}
			return result.rowCount > 0;
		});
	}

	async getAccountAttachmentKeys(userId) {
		const { rows } = await this.pool.query(
			'SELECT attachments FROM posts WHERE user_id = $1',
			[Number(userId)],
		);
		const keys = new Set();
		for (const row of rows) {
			const attachments = Array.isArray(row.attachments) ? row.attachments : parseJsonSafe(row.attachments, []);
			for (const attachment of attachments) {
				const key = attachment?.key || attachment?.id;
				if (typeof key === 'string' && key.startsWith(`attachments/${Number(userId)}/`)) keys.add(key);
			}
		}
		return [...keys];
	}

	// ==================== Sessions ====================

	async createSession(userId, meta = {}) {
		const token = typeof meta.token === 'string' && meta.token
			? meta.token
			: crypto.randomBytes(appConfig.auth.sessionTokenBytes).toString('hex');
		const sessionId = typeof meta.sessionId === 'string' && meta.sessionId
			? meta.sessionId
			: crypto.randomBytes(16).toString('base64url');
		const expiresAt = meta.expiresAt
			? toIsoString(meta.expiresAt)
			: new Date(Date.now() + appConfig.auth.sessionExpiryDays * 24 * 60 * 60 * 1000).toISOString();
		const createdAt = new Date().toISOString();
		const ipHash = meta.ipHash || null;
		const ipMasked = meta.ipMasked || '不明なIPアドレス';
		const userAgent = meta.userAgent || '不明な端末';

		const { rows } = await this.pool.query(
			`INSERT INTO sessions (session_id, token, user_id, expires_at, created_at, ip_hash, ip_masked, user_agent)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
			 RETURNING *`,
			[sessionId, token, Number(userId), expiresAt, createdAt, ipHash, ipMasked, userAgent],
		);
		return mapSession(rows[0]);
	}

	async getSessionByToken(token) {
		if (!token) return null;
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`SELECT * FROM sessions WHERE token = $1 AND expires_at > $2 LIMIT 1`,
			[String(token), now],
		);
		if (!rows[0]) {
			await this.pool.query('DELETE FROM sessions WHERE token = $1 AND expires_at <= $2', [String(token), now]);
			return null;
		}
		return mapSession(rows[0]);
	}

	async getUserBySessionToken(token) {
		if (!token) return null;
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`SELECT u.*, s.token AS session_token, s.expires_at AS session_expires_at, s.session_id, s.ip_hash, s.ip_masked, s.user_agent
			 FROM sessions AS s
			 INNER JOIN users AS u ON u.id = s.user_id
			 WHERE s.token = $1 AND s.expires_at > $2
			 LIMIT 1`,
			[String(token), now],
		);
		if (!rows[0]) return null;
		return normalizeUserRow(rows[0]);
	}

	async getUsersAndSessionsByTokens(tokens) {
		const safeTokens = [...new Set((tokens || []).map(String).filter(Boolean))];
		if (safeTokens.length === 0) return [];
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`SELECT u.*, s.token AS session_token, s.expires_at AS session_expires_at, s.session_id, s.ip_hash, s.ip_masked, s.user_agent
			 FROM sessions AS s
			 INNER JOIN users AS u ON u.id = s.user_id
			 WHERE s.token = ANY($1::text[]) AND s.expires_at > $2`,
			[safeTokens, now],
		);
		return rows.map((row) => ({
			session: {
				id: row.session_id,
				token: row.session_token,
				userId: Number(row.id),
				expiresAt: toIsoString(row.session_expires_at),
				ipHash: row.ip_hash || null,
				ipMasked: row.ip_masked || '不明なIPアドレス',
				userAgent: row.user_agent || '不明な端末',
			},
			user: normalizeUserRow(row),
		}));
	}

	async invalidateSession(token) {
		if (!token) return false;
		const { rowCount } = await this.pool.query('DELETE FROM sessions WHERE token = $1', [String(token)]);
		return rowCount > 0;
	}

	async invalidateUserSessionById(userId, sessionId) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`DELETE FROM sessions
			 WHERE user_id = $1 AND session_id = $2 AND expires_at > $3
			 RETURNING token`,
			[Number(userId), String(sessionId), now],
		);
		return rows[0]?.token || null;
	}

	async revokeUserSessionsBySessionId(userId, sessionId) {
		return this._withTransaction(async (client) => {
			const now = new Date().toISOString();
			const { rows: targetRows } = await client.query(
				`SELECT ip_hash FROM sessions WHERE user_id = $1 AND session_id = $2 AND expires_at > $3`,
				[Number(userId), String(sessionId), now],
			);
			const target = targetRows[0];
			if (!target) {
				return { found: false, ipHash: null, tokens: [], invalidated: 0, trustRevoked: false };
			}
			const ipHash = target.ip_hash;
			let trustRevoked = false;
			let tokens = [];
			let invalidated = 0;

			if (ipHash) {
				const revokedResult = await client.query(
					'DELETE FROM trusted_login_ips WHERE user_id = $1 AND ip_hash = $2',
					[Number(userId), ipHash],
				);
				trustRevoked = revokedResult.rowCount > 0;

				const invalidatedResult = await client.query(
					'DELETE FROM sessions WHERE user_id = $1 AND ip_hash = $2 RETURNING token',
					[Number(userId), ipHash],
				);
				tokens = invalidatedResult.rows.map((r) => r.token);
				invalidated = invalidatedResult.rowCount;
			} else {
				const singleDel = await client.query(
					'DELETE FROM sessions WHERE user_id = $1 AND session_id = $2 RETURNING token',
					[Number(userId), String(sessionId)],
				);
				tokens = singleDel.rows.map((r) => r.token);
				invalidated = singleDel.rowCount;
			}

			return {
				found: true,
				ipHash,
				tokens,
				invalidated,
				trustRevoked,
			};
		});
	}

	async getUserSessions(userId) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`SELECT * FROM sessions WHERE user_id = $1 AND expires_at > $2 ORDER BY created_at DESC LIMIT 200`,
			[Number(userId), now],
		);
		return rows.map(mapSession);
	}

	async invalidateAllSessions(userId) {
		const { rowCount } = await this.pool.query('DELETE FROM sessions WHERE user_id = $1', [Number(userId)]);
		return Number(rowCount || 0);
	}

	async invalidateSessionsByIp(userId, ipHash) {
		const { rowCount } = await this.pool.query(
			'DELETE FROM sessions WHERE user_id = $1 AND ip_hash = $2',
			[Number(userId), String(ipHash)],
		);
		return Number(rowCount || 0);
	}

	// ==================== Trusted Login IPs ====================

	async trustLoginIp(userId, { ipHash, ipMasked }) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO trusted_login_ips (user_id, ip_hash, ip_masked, created_at, last_used_at)
			 VALUES ($1, $2, $3, $4, $4)
			 ON CONFLICT (user_id, ip_hash) DO UPDATE SET ip_masked = EXCLUDED.ip_masked, last_used_at = EXCLUDED.last_used_at
			 RETURNING *`,
			[Number(userId), String(ipHash), ipMasked || '不明なIPアドレス', now],
		);
		return {
			userId: Number(rows[0].user_id),
			ipHash: rows[0].ip_hash,
			ipMasked: rows[0].ip_masked,
			createdAt: toIsoString(rows[0].created_at),
			lastUsedAt: toIsoString(rows[0].last_used_at),
		};
	}

	async getTrustedLoginIp(userId, ipHash) {
		const { rows } = await this.pool.query(
			'SELECT * FROM trusted_login_ips WHERE user_id = $1 AND ip_hash = $2',
			[Number(userId), String(ipHash)],
		);
		if (!rows[0]) return null;
		return {
			userId: Number(rows[0].user_id),
			ipHash: rows[0].ip_hash,
			ipMasked: rows[0].ip_masked,
			createdAt: toIsoString(rows[0].created_at),
			lastUsedAt: toIsoString(rows[0].last_used_at),
		};
	}

	async countTrustedLoginIps(userId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS count FROM trusted_login_ips WHERE user_id = $1',
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	}

	async revokeTrustedLoginIp(userId, ipHash) {
		const { rowCount } = await this.pool.query(
			'DELETE FROM trusted_login_ips WHERE user_id = $1 AND ip_hash = $2',
			[Number(userId), String(ipHash)],
		);
		return rowCount > 0;
	}

	async listTrustedLoginIps(userId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM trusted_login_ips WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200',
			[Number(userId)],
		);
		return rows.map((row) => ({
			userId: Number(row.user_id),
			ipHash: row.ip_hash,
			ipMasked: row.ip_masked,
			createdAt: toIsoString(row.created_at),
			lastUsedAt: toIsoString(row.last_used_at),
		}));
	}

	// ==================== Login Approvals ====================

	async createLoginApproval(approvalData) {
		const id = approvalData.id || crypto.randomUUID();
		const now = new Date().toISOString();
		const expiresAt = approvalData.expiresAt ? toIsoString(approvalData.expiresAt) : new Date(Date.now() + 10 * 60000).toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO login_approvals (id, user_id, ip_hash, ip_masked, user_agent, auth_provider, poll_token_hash, status, expires_at, created_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9)
			 RETURNING *`,
			[
				id,
				Number(approvalData.userId),
				approvalData.ipHash || null,
				approvalData.ipMasked || '不明なIPアドレス',
				approvalData.userAgent || '不明な端末',
				approvalData.authProvider ? String(approvalData.authProvider).toLowerCase() : null,
				String(approvalData.pollTokenHash),
				expiresAt,
				now,
			],
		);
		return mapLoginApproval(rows[0]);
	}

	async getLoginApproval(id) {
		if (!id) return null;
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`WITH expired AS (
				UPDATE login_approvals SET status = 'expired'
				WHERE id = $1 AND status = 'pending' AND expires_at <= $2
				RETURNING *
			), current_row AS (
				SELECT * FROM login_approvals WHERE id = $1
			)
			SELECT * FROM expired
			UNION ALL
			SELECT * FROM current_row WHERE NOT EXISTS (SELECT 1 FROM expired)`,
			[String(id), now],
		);
		return mapLoginApproval(rows[0]);
	}

	async getLoginApprovalByPollToken(id, pollTokenHash) {
		if (!id || !pollTokenHash) return null;
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`WITH expired AS (
				UPDATE login_approvals SET status = 'expired'
				WHERE id = $1 AND status = 'pending' AND expires_at <= $2
				RETURNING *
			), current_row AS (
				SELECT * FROM login_approvals WHERE id = $1 AND poll_token_hash = $3
			)
			SELECT * FROM expired WHERE poll_token_hash = $3
			UNION ALL
			SELECT * FROM current_row WHERE NOT EXISTS (SELECT 1 FROM expired)`,
			[String(id), now, String(pollTokenHash)],
		);
		return mapLoginApproval(rows[0]);
	}

	async decideLoginApproval(userId, id, decision) {
		const status = (decision === 'approve' || decision === 'approved') ? 'approved' : 'denied';
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE login_approvals SET status = $3, decided_at = $4
			 WHERE id = $1 AND user_id = $2 AND status = 'pending' AND expires_at > $4
			 RETURNING *`,
			[String(id), Number(userId), status, now],
		);
		if (rows[0]) return mapLoginApproval(rows[0]);
		const existing = await this.getLoginApproval(id);
		return existing && Number(existing.userId) === Number(userId) ? existing : null;
	}

	async getPendingLoginApproval(userId, ipHash) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`SELECT * FROM login_approvals
			 WHERE user_id = $1 AND ip_hash = $2 AND status = 'pending' AND expires_at > $3
			 ORDER BY created_at ASC LIMIT 1`,
			[Number(userId), String(ipHash), now],
		);
		return mapLoginApproval(rows[0]);
	}

	async rotateLoginApprovalPollToken(id, pollTokenHash) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE login_approvals SET poll_token_hash = $2
			 WHERE id = $1 AND status = 'pending' AND expires_at > $3
			 RETURNING *`,
			[String(id), String(pollTokenHash), now],
		);
		return mapLoginApproval(rows[0]);
	}

	async consumeLoginApproval(id, pollTokenHash) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE login_approvals SET status = 'consumed', consumed_at = $3
			 WHERE id = $1 AND poll_token_hash = $2 AND status = 'approved' AND expires_at > $3
			 RETURNING *`,
			[String(id), String(pollTokenHash), now],
		);
		return mapLoginApproval(rows[0]);
	}

	// ==================== Device Login Requests ====================

	async createDeviceLoginRequest(requestData) {
		const id = requestData.id || crypto.randomUUID();
		const now = new Date().toISOString();
		const expiresAt = requestData.expiresAt ? toIsoString(requestData.expiresAt) : new Date(Date.now() + 10 * 60000).toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO device_login_requests (id, code_hash, ip_hash, ip_masked, user_agent, poll_token_hash, status, expires_at, created_at)
			 VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8)
			 RETURNING *`,
			[
				id,
				String(requestData.codeHash),
				requestData.ipHash || null,
				requestData.ipMasked || '不明なIPアドレス',
				requestData.userAgent || '不明な端末',
				String(requestData.pollTokenHash),
				expiresAt,
				now,
			],
		);
		return mapDeviceLoginRequest(rows[0]);
	}

	async getDeviceLoginRequest(id) {
		if (!id) return null;
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`WITH expired AS (
				UPDATE device_login_requests SET status = 'expired'
				WHERE id = $1 AND status = 'pending' AND expires_at <= $2
				RETURNING *
			), current_row AS (
				SELECT * FROM device_login_requests WHERE id = $1
			)
			SELECT * FROM expired
			UNION ALL
			SELECT * FROM current_row WHERE NOT EXISTS (SELECT 1 FROM expired)`,
			[String(id), now],
		);
		return mapDeviceLoginRequest(rows[0]);
	}

	async getDeviceLoginRequestByPollToken(id, pollTokenHash) {
		if (!id || !pollTokenHash) return null;
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`WITH expired AS (
				UPDATE device_login_requests SET status = 'expired'
				WHERE id = $1 AND status = 'pending' AND expires_at <= $2
				RETURNING *
			), current_row AS (
				SELECT * FROM device_login_requests WHERE id = $1 AND poll_token_hash = $3
			)
			SELECT * FROM expired WHERE poll_token_hash = $3
			UNION ALL
			SELECT * FROM current_row WHERE NOT EXISTS (SELECT 1 FROM expired)`,
			[String(id), now, String(pollTokenHash)],
		);
		return mapDeviceLoginRequest(rows[0]);
	}

	async getDeviceLoginRequestByCodeHash(codeHash) {
		if (!codeHash) return null;
		const now = new Date().toISOString();
		await this.pool.query(
			`UPDATE device_login_requests SET status = 'expired'
			 WHERE code_hash = $1 AND status = 'pending' AND expires_at <= $2`,
			[String(codeHash), now],
		);
		const { rows } = await this.pool.query(
			`SELECT * FROM device_login_requests
			 WHERE code_hash = $1 AND status = 'pending'
			 ORDER BY created_at DESC
			 LIMIT 1`,
			[String(codeHash)],
		);
		return mapDeviceLoginRequest(rows[0]);
	}

	async decideDeviceLoginRequest(userId, id, decision) {
		const status = (decision === 'approve' || decision === 'approved') ? 'approved' : 'denied';
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE device_login_requests SET status = $3, user_id = $2, decided_at = $4
			 WHERE id = $1 AND status = 'pending' AND expires_at > $4
			 RETURNING *`,
			[String(id), Number(userId), status, now],
		);
		if (rows[0]) return mapDeviceLoginRequest(rows[0]);
		return await this.getDeviceLoginRequest(id);
	}

	async consumeDeviceLoginRequest(id, pollTokenHash) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE device_login_requests SET status = 'consumed', consumed_at = $3
			 WHERE id = $1 AND poll_token_hash = $2 AND status = 'approved' AND expires_at > $3
			 RETURNING *`,
			[String(id), String(pollTokenHash), now],
		);
		return mapDeviceLoginRequest(rows[0]);
	}

	// ==================== Account Recovery ====================

	async createAccountRecoveryRequest(data) {
		const id = data.id || crypto.randomUUID();
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO account_recovery_requests
			 (id, user_id, ip_hash, ip_masked, user_agent, auth_provider, request_token_hash, status, trust_score, wait_until, started_at, last_notified_at, notified_count)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, 'waiting', $8, $9, $10, $10, 1)
			 RETURNING *`,
			[
				id,
				Number(data.userId),
				String(data.ipHash),
				data.ipMasked || '不明なIPアドレス',
				data.userAgent || '不明な端末',
				String(data.authProvider || '').toLowerCase(),
				String(data.requestTokenHash),
				Number(data.trustScore || 0),
				toIsoString(data.waitUntil),
				now,
			],
		);
		return mapAccountRecovery(rows[0]);
	}

	async getAccountRecoveryRequest(id) {
		if (!id) return null;
		const { rows } = await this.pool.query('SELECT * FROM account_recovery_requests WHERE id = $1', [String(id)]);
		return mapAccountRecovery(rows[0]);
	}

	async getAccountRecoveryRequestByToken(id, tokenHash) {
		if (!id || !tokenHash) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM account_recovery_requests WHERE id = $1 AND request_token_hash = $2',
			[String(id), String(tokenHash)],
		);
		return mapAccountRecovery(rows[0]);
	}

	async getActiveAccountRecoveryRequest(userId, ipHash) {
		if (!ipHash) return null;
		const { rows } = await this.pool.query(
			`SELECT * FROM account_recovery_requests
			 WHERE user_id = $1 AND ip_hash = $2 AND status = 'waiting'
			 ORDER BY started_at DESC LIMIT 1`,
			[Number(userId), String(ipHash)],
		);
		return mapAccountRecovery(rows[0]);
	}

	async getOpenAccountRecoveryRequest(userId) {
		const { rows } = await this.pool.query(
			`SELECT * FROM account_recovery_requests
			 WHERE user_id = $1 AND status IN ('waiting', 'approved')
			 ORDER BY started_at DESC LIMIT 1`,
			[Number(userId)],
		);
		return mapAccountRecovery(rows[0]);
	}

	async rotateAccountRecoveryToken(id, tokenHash) {
		const { rows } = await this.pool.query(
			`UPDATE account_recovery_requests SET request_token_hash = $2
			 WHERE id = $1 AND status = 'waiting'
			 RETURNING *`,
			[String(id), String(tokenHash)],
		);
		return mapAccountRecovery(rows[0]);
	}

	// 待機行の処理は 1 サイクル 50 件まで。D1 proxy と同じ上限にして、バックエンドごとに
	// 自動承認の速さを変えない。
	async listAccountRecoveryRequestsToNotify(cutoff, maxNotifications = null) {
		const max = Number(maxNotifications);
		const hasMax = Number.isFinite(max) && max > 0;
		const { rows } = await this.pool.query(
			`SELECT * FROM account_recovery_requests
			 WHERE status = 'waiting' AND (last_notified_at IS NULL OR last_notified_at <= $1)${hasMax ? ' AND notified_count < $2' : ''}
			 ORDER BY started_at ASC
			 LIMIT 50`,
			hasMax ? [toIsoString(cutoff), Math.trunc(max)] : [toIsoString(cutoff)],
		);
		return rows.map(mapAccountRecovery);
	}

	async markAccountRecoveryNotified(id, notifiedAt) {
		await this.pool.query(
			`UPDATE account_recovery_requests
			 SET last_notified_at = $2, notified_count = notified_count + 1
			 WHERE id = $1`,
			[String(id), toIsoString(notifiedAt || new Date())],
		);
	}

	async listDueAccountRecoveryRequests(now) {
		const { rows } = await this.pool.query(
			`SELECT * FROM account_recovery_requests
			 WHERE status = 'waiting' AND wait_until <= $1
			 ORDER BY wait_until ASC
			 LIMIT 50`,
			[toIsoString(now)],
		);
		return rows.map(mapAccountRecovery);
	}

	async decideAccountRecoveryRequest(userId, id, decision) {
		if (decision !== 'approve' && decision !== 'block') return null;
		const status = decision === 'approve' ? 'approved' : 'blocked';
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE account_recovery_requests SET status = $3, decided_at = $4, decided_by = 'user'
			 WHERE id = $1 AND user_id = $2
			   AND (status = 'waiting' OR (status = 'approved' AND $3 = 'blocked'))
			 RETURNING *`,
			[String(id), Number(userId), status, now],
		);
		if (rows[0]) return mapAccountRecovery(rows[0]);
		const existing = await this.getAccountRecoveryRequest(id);
		return existing && Number(existing.userId) === Number(userId) ? existing : null;
	}

	async expireAccountRecoveryRequest(id) {
		const { rows } = await this.pool.query(
			`UPDATE account_recovery_requests
			 SET status = 'expired', decided_at = COALESCE(decided_at, NOW())
			 WHERE id = $1 AND status = 'approved'
			 RETURNING *`,
			[String(id)],
		);
		return mapAccountRecovery(rows[0]);
	}

	async approveDueAccountRecoveryRequest(id, decidedBy = 'timeout') {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE account_recovery_requests SET status = 'approved', decided_at = $2, decided_by = $3
			 WHERE id = $1 AND status = 'waiting' AND wait_until <= $2
			 RETURNING *`,
			[String(id), now, String(decidedBy)],
		);
		return mapAccountRecovery(rows[0]);
	}

	async consumeAccountRecoveryRequest(id, tokenHash) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE account_recovery_requests SET status = 'consumed', consumed_at = $3
			 WHERE id = $1 AND request_token_hash = $2 AND status = 'approved'
			 RETURNING *`,
			[String(id), String(tokenHash), now],
		);
		return mapAccountRecovery(rows[0]);
	}

	async blockLoginIp(userId, { ipHash, ipMasked, reason = null, sourceRecoveryId = null } = {}) {
		if (!ipHash) throw new Error('ipHash is required');
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO blocked_login_ips (user_id, ip_hash, ip_masked, reason, source_recovery_id, created_at)
			 VALUES ($1, $2, $3, $4, $5, $6)
			 ON CONFLICT (user_id, ip_hash) DO UPDATE
			   SET ip_masked = EXCLUDED.ip_masked, reason = EXCLUDED.reason, source_recovery_id = EXCLUDED.source_recovery_id
			 RETURNING *`,
			[Number(userId), String(ipHash), ipMasked || '不明なIPアドレス', reason, sourceRecoveryId, now],
		);
		return mapBlockedLoginIp(rows[0]);
	}

	async getBlockedLoginIp(userId, ipHash) {
		if (!ipHash) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM blocked_login_ips WHERE user_id = $1 AND ip_hash = $2',
			[Number(userId), String(ipHash)],
		);
		return mapBlockedLoginIp(rows[0]);
	}

	async listBlockedLoginIps(userId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM blocked_login_ips WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200',
			[Number(userId)],
		);
		return rows.map(mapBlockedLoginIp);
	}

	// 恒久ブロックは誤操作だと自己ロックアウトになり得るため、所有者が自分で解除できる経路を保つ。
	async unblockLoginIp(userId, ipHash) {
		if (!ipHash) return false;
		const { rowCount } = await this.pool.query(
			'DELETE FROM blocked_login_ips WHERE user_id = $1 AND ip_hash = $2',
			[Number(userId), String(ipHash)],
		);
		return rowCount > 0;
	}

	// ==================== Bot Tokens ====================

	async createBotToken(userId, tokenId, tokenHash, name) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO bot_tokens (token_id, user_id, token_hash, name, created_at)
			 VALUES ($1, $2, $3, $4, $5)
			 RETURNING *`,
			[String(tokenId), Number(userId), String(tokenHash), String(name || ''), now],
		);
		return {
			tokenId: rows[0].token_id,
			userId: Number(rows[0].user_id),
			tokenHash: rows[0].token_hash,
			name: rows[0].name,
			createdAt: toIsoString(rows[0].created_at),
			lastUsedAt: toIsoString(rows[0].last_used_at),
		};
	}

	async getBotTokenById(tokenId) {
		if (!tokenId) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM bot_tokens WHERE token_id = $1',
			[String(tokenId)],
		);
		if (!rows[0]) return null;
		return {
			tokenId: rows[0].token_id,
			userId: Number(rows[0].user_id),
			tokenHash: rows[0].token_hash,
			name: rows[0].name,
			createdAt: toIsoString(rows[0].created_at),
			lastUsedAt: toIsoString(rows[0].last_used_at),
		};
	}

	async getUserBotTokens(userId) {
		const { rows } = await this.pool.query(
			'SELECT token_id, name, created_at, last_used_at FROM bot_tokens WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200',
			[Number(userId)],
		);
		return rows.map((r) => ({
			tokenId: r.token_id,
			name: r.name,
			createdAt: toIsoString(r.created_at),
			lastUsedAt: toIsoString(r.last_used_at),
		}));
	}

	async revokeBotToken(userId, tokenId) {
		const { rowCount } = await this.pool.query(
			'DELETE FROM bot_tokens WHERE user_id = $1 AND token_id = $2',
			[Number(userId), String(tokenId)],
		);
		return rowCount > 0;
	}

	async updateBotTokenLastUsed(tokenId) {
		if (!tokenId) return;
		const now = new Date().toISOString();
		await this.pool.query(
			'UPDATE bot_tokens SET last_used_at = $2 WHERE token_id = $1',
			[String(tokenId), now],
		);
	}

	// ==================== Authorized Apps (NyaitterAuth) ====================

	async createAuthorizedApp(userId, appId, appTokenHash, appName, appIconUrl, scopes, accessTokenId = null, accessTokenHash = null) {
		const now = new Date().toISOString();
		const scopesJson = JSON.stringify(Array.isArray(scopes) ? scopes : []);
		const { rows } = await this.pool.query(
			`INSERT INTO authorized_apps (user_id, app_id, app_token_hash, app_name, app_icon_url, scopes, access_token_id, access_token_hash, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $9)
			 ON CONFLICT (user_id, app_id, app_token_hash)
			 DO UPDATE SET
			   app_name = EXCLUDED.app_name,
			   app_icon_url = EXCLUDED.app_icon_url,
			   scopes = EXCLUDED.scopes,
			   access_token_id = EXCLUDED.access_token_id,
			   access_token_hash = EXCLUDED.access_token_hash,
			   updated_at = EXCLUDED.updated_at
			 RETURNING *`,
			[Number(userId), String(appId), String(appTokenHash), String(appName), appIconUrl ? String(appIconUrl) : null, scopesJson, accessTokenId, accessTokenHash, now],
		);
		return this._mapAuthorizedApp(rows[0]);
	}

	async getAuthorizedAppByUserAndAppToken(userId, appId, appTokenHash) {
		const { rows } = await this.pool.query(
			'SELECT * FROM authorized_apps WHERE user_id = $1 AND app_id = $2 AND app_token_hash = $3',
			[Number(userId), String(appId), String(appTokenHash)],
		);
		return this._mapAuthorizedApp(rows[0]);
	}

	async getAuthorizedAppByAccessTokenId(accessTokenId) {
		if (!accessTokenId) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM authorized_apps WHERE access_token_id = $1',
			[String(accessTokenId)],
		);
		return this._mapAuthorizedApp(rows[0]);
	}

	async getUserAuthorizedApps(userId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM authorized_apps WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200',
			[Number(userId)],
		);
		return rows.map((r) => this._mapAuthorizedApp(r));
	}

	async getAuthorizedAppById(id, userId = null) {
		const query = userId !== null
			? 'SELECT * FROM authorized_apps WHERE id = $1 AND user_id = $2'
			: 'SELECT * FROM authorized_apps WHERE id = $1';
		const params = userId !== null ? [String(id), Number(userId)] : [String(id)];
		const { rows } = await this.pool.query(query, params);
		return this._mapAuthorizedApp(rows[0]);
	}

	async updateAuthorizedAppScopes(id, userId, scopes, accessTokenId = null, accessTokenHash = null) {
		const now = new Date().toISOString();
		const scopesJson = JSON.stringify(Array.isArray(scopes) ? scopes : []);
		const query = userId !== null
			? `UPDATE authorized_apps
			   SET scopes = $3::jsonb, access_token_id = $4, access_token_hash = $5, updated_at = $6
			   WHERE id = $1 AND user_id = $2
			   RETURNING *`
			: `UPDATE authorized_apps
			   SET scopes = $2::jsonb, access_token_id = $3, access_token_hash = $4, updated_at = $5
			   WHERE id = $1
			   RETURNING *`;
		const params = userId !== null
			? [String(id), Number(userId), scopesJson, accessTokenId, accessTokenHash, now]
			: [String(id), scopesJson, accessTokenId, accessTokenHash, now];
		const { rows } = await this.pool.query(query, params);
		return this._mapAuthorizedApp(rows[0]);
	}

	async updateAuthorizedAppLastUsed(id) {
		const now = new Date().toISOString();
		await this.pool.query(
			'UPDATE authorized_apps SET last_used_at = $2 WHERE id = $1',
			[String(id), now],
		);
		return true;
	}

	async deleteAuthorizedApp(id, userId = null) {
		const query = userId !== null
			? 'DELETE FROM authorized_apps WHERE id = $1 AND user_id = $2'
			: 'DELETE FROM authorized_apps WHERE id = $1';
		const params = userId !== null ? [String(id), Number(userId)] : [String(id)];
		const { rowCount } = await this.pool.query(query, params);
		return (rowCount || 0) > 0;
	}

	_mapAuthorizedApp(row) {
		if (!row) return null;
		let parsedScopes = [];
		if (Array.isArray(row.scopes)) {
			parsedScopes = row.scopes;
		} else if (typeof row.scopes === 'string') {
			try { parsedScopes = JSON.parse(row.scopes); } catch (_) { parsedScopes = []; }
		}
		return {
			id: row.id,
			userId: Number(row.user_id),
			appId: row.app_id,
			appTokenHash: row.app_token_hash,
			appName: row.app_name,
			appIconUrl: row.app_icon_url || null,
			scopes: Array.isArray(parsedScopes) ? parsedScopes : [],
			accessTokenId: row.access_token_id || null,
			accessTokenHash: row.access_token_hash || null,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
			lastUsedAt: row.last_used_at || null,
		};
	}

	// ==================== Groups ====================

	async createGroup(groupData) {
		const now = groupData.createdAt ? toIsoString(groupData.createdAt) : new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO groups (id, owner_id, name, description, icon_data, header_image, visibility, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) RETURNING *`,
			[
				String(groupData.id), Number(groupData.ownerId), String(groupData.name || ''),
				String(groupData.description || ''), groupData.iconData ?? null, groupData.headerImage ?? null,
				String(groupData.visibility || 'open'), now,
			],
		);
		return normalizeGroupRow(rows[0] || null);
	}

	async getGroupById(groupId) {
		const { rows } = await this.pool.query(
			`SELECT g.*, (
				SELECT COUNT(*)::int FROM group_memberships gm
				WHERE gm.group_id = g.id AND gm.status = 'active'
			) AS member_count
			FROM groups g WHERE g.id = $1 AND g.deleted_at IS NULL LIMIT 1`,
			[String(groupId)],
		);
		return normalizeGroupRow(rows[0] || null);
	}

	async getGroupsByIds(groupIds) {
		const ids = [...new Set((groupIds || []).map(String).filter(Boolean))];
		if (ids.length === 0) return [];
		const { rows } = await this.pool.query(
			`SELECT g.*, (
				SELECT COUNT(*)::int FROM group_memberships gm
				WHERE gm.group_id = g.id AND gm.status = 'active'
			) AS member_count
			FROM groups g WHERE g.id = ANY($1::uuid[]) AND g.deleted_at IS NULL`,
			[ids],
		);
		return rows.map((row) => normalizeGroupRow(row)).filter(Boolean);
	}

	async updateGroup(groupId, fields) {
		const fieldMap = {
			name: 'name', description: 'description', iconData: 'icon_data', icon_data: 'icon_data',
			headerImage: 'header_image', header_image: 'header_image', visibility: 'visibility',
		};
		const sets = [];
		const values = [];
		const assigned = new Set();
		for (const [key, column] of Object.entries(fieldMap)) {
			if (fields[key] === undefined || assigned.has(column)) continue;
			assigned.add(column);
			values.push(fields[key] == null && ['icon_data', 'header_image'].includes(column) ? null : String(fields[key]));
			sets.push(`${column} = $${values.length}`);
		}
		if (sets.length === 0) return this.getGroupById(groupId);
		sets.push(`updated_at = NOW()`);
		values.push(String(groupId));
		const { rows } = await this.pool.query(
			`UPDATE groups SET ${sets.join(', ')} WHERE id = $${values.length} AND deleted_at IS NULL RETURNING *`,
			values,
		);
		if (rows[0]) {
			this._groupBadgesCache?.clear();
			this._invalidateProfileStatsCache();
		}
		return normalizeGroupRow(rows[0] || null);
	}

	async deleteGroup(groupId) {
		return this._withTransaction(async (client) => {
			const normalizedGroupId = String(groupId);
			const { rows } = await client.query(
				`UPDATE groups SET deleted_at = NOW(), updated_at = NOW()
				 WHERE id = $1 AND deleted_at IS NULL RETURNING *`,
				[normalizedGroupId],
			);
			if (!rows[0]) return null;

			const { rows: postRows } = await client.query(
				'SELECT id FROM posts WHERE group_id = $1 FOR UPDATE',
				[normalizedGroupId],
			);
			const postIds = postRows.map((post) => Number(post.id));
			if (postIds.length > 0) {
				await client.query('UPDATE posts SET repost_to = NULL WHERE repost_to = ANY($1::int[])', [postIds]);
				await this._decrementLikeTotalsForPosts(client, postIds);
				await client.query('DELETE FROM likes WHERE post_id = ANY($1::int[])', [postIds]);
				await client.query('DELETE FROM stars WHERE post_id = ANY($1::int[])', [postIds]);
				await client.query('DELETE FROM reposts WHERE post_id = ANY($1::int[])', [postIds]);
				await client.query('DELETE FROM pinned_posts WHERE post_id = ANY($1::int[])', [postIds]);
				await trackRemoval(client);
				await client.query('DELETE FROM posts WHERE id = ANY($1::int[])', [postIds]);
				for (const pId of postIds) {
					this._getPostCache()?.delete(pId);
					this._getPostMetricsCache()?.delete(pId);
				}
			}

			this._groupBadgesCache?.clear();
			this._invalidateProfileStatsCache();
			return normalizeGroupRow(rows[0]);
		});
	}

	async transferGroupOwnership(groupId, newOwnerId) {
		const { rows } = await this.pool.query(
			`UPDATE groups SET owner_id = $1, updated_at = NOW()
			 WHERE id = $2 AND deleted_at IS NULL RETURNING *`,
			[Number(newOwnerId), String(groupId)],
		);
		this._groupBadgesCache?.delete(Number(newOwnerId));
		return normalizeGroupRow(rows[0] || null);
	}

	async getGroupsByVisibility({ query = '', visibility = ['open', 'open_invite'], limit = 20, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const visibilities = (Array.isArray(visibility) ? visibility : [visibility])
			.map((item) => String(item || '').trim())
			.filter(Boolean);
		if (visibilities.length === 0) return [];
		const values = [visibilities];
		const clauses = ['g.deleted_at IS NULL', 'g.visibility = ANY($1::text[])'];
		const normalizedQuery = String(query || '').trim().toLowerCase();
		if (normalizedQuery) {
			values.push(`%${escapeLikePattern(normalizedQuery)}%`);
			clauses.push(`(LOWER(g.name) LIKE $${values.length} OR LOWER(g.description) LIKE $${values.length})`);
		}
		values.push(safeLimit, safeOffset);
		const { rows } = await this.pool.query(
			`SELECT g.*, (
				SELECT COUNT(*)::int FROM group_memberships gm
				WHERE gm.group_id = g.id AND gm.status = 'active'
			) AS member_count
			FROM groups g WHERE ${clauses.join(' AND ')}
			ORDER BY g.created_at DESC, g.id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return rows.map(normalizeGroupRow);
	}

	async getUserGroups(userId, { status = 'active', limit = 100, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 200));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			`SELECT g.*, gm.role_id AS membership_role_id, gm.status AS membership_status,
				gm.joined_at AS membership_joined_at, (
					SELECT COUNT(*)::int FROM group_memberships count_gm
					WHERE count_gm.group_id = g.id AND count_gm.status = 'active'
				) AS member_count,
				EXISTS (
					SELECT 1 FROM posts
					WHERE posts.group_id = g.id AND posts.user_id = $1 AND posts.reply_to IS NULL
				) AS has_posts,
				gr.id AS membership_role_pk, gr.name AS membership_role_name,
				gr.permissions AS membership_role_permissions, gr.is_system AS membership_role_is_system,
				gr.sort_order AS membership_role_sort_order, gr.created_at AS membership_role_created_at,
				gr.updated_at AS membership_role_updated_at
			FROM group_memberships gm
			JOIN groups g ON g.id = gm.group_id
			LEFT JOIN group_roles gr ON gr.id = gm.role_id AND gr.group_id = gm.group_id
			WHERE gm.user_id = $1 AND gm.status = $2 AND g.deleted_at IS NULL
			ORDER BY gm.joined_at DESC NULLS LAST, g.created_at DESC
			LIMIT $3 OFFSET $4`,
			[Number(userId), String(status), safeLimit, safeOffset],
		);
		return rows.map((row) => ({
			...normalizeGroupRow(row),
			hasPosts: Boolean(row.has_posts),
			has_posts: Boolean(row.has_posts),
			membership: {
				...normalizeGroupMembershipRow({
					group_id: row.id, user_id: userId, role_id: row.membership_role_id,
					status: row.membership_status, joined_at: row.membership_joined_at,
				}),
				role: row.membership_role_pk
					? normalizeGroupRoleRow({
						id: row.membership_role_pk, group_id: row.id, name: row.membership_role_name,
						permissions: row.membership_role_permissions, is_system: row.membership_role_is_system,
						sort_order: row.membership_role_sort_order, created_at: row.membership_role_created_at,
						updated_at: row.membership_role_updated_at,
					})
					: null,
			},
		}));
	}

	// 可視性判定など集合として使う用途向けに、所属グループの ID を全件返す。
	async getUserGroupIds(userId, { status = 'active' } = {}) {
		const { rows } = await this.pool.query(
			`SELECT gm.group_id FROM group_memberships gm
			 JOIN groups g ON g.id = gm.group_id
			 WHERE gm.user_id = $1 AND gm.status = $2 AND g.deleted_at IS NULL`,
			[Number(userId), String(status)],
		);
		return rows.map((row) => String(row.group_id));
	}

	async countUserGroups(userId, { status = 'active' } = {}) {
		const { rows } = await this.pool.query(
			`SELECT COUNT(*)::int AS count
			FROM group_memberships gm
			JOIN groups g ON g.id = gm.group_id
			WHERE gm.user_id = $1 AND gm.status = $2 AND g.deleted_at IS NULL`,
			[Number(userId), String(status)],
		);
		return Number(rows[0]?.count || 0);
	}

	async getMutualUserGroups(userId1, userId2, { limit = 100, offset = 0 } = {}) {
		const u1 = Number(userId1);
		const u2 = Number(userId2);
		if (!Number.isSafeInteger(u1) || !Number.isSafeInteger(u2) || u1 <= 0 || u2 <= 0) return [];
		if (u1 === u2) return this.getUserGroups(u1, { status: 'active', limit, offset });

		const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 200));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			`SELECT g.*, (
				SELECT COUNT(*)::int FROM group_memberships count_gm
				WHERE count_gm.group_id = g.id AND count_gm.status = 'active'
			) AS member_count,
			EXISTS (
				SELECT 1 FROM posts
				WHERE posts.group_id = g.id AND posts.user_id = $1 AND posts.reply_to IS NULL
			) AS has_posts
			FROM groups g
			JOIN group_memberships gm1 ON gm1.group_id = g.id AND gm1.user_id = $1 AND gm1.status = 'active'
			JOIN group_memberships gm2 ON gm2.group_id = g.id AND gm2.user_id = $2 AND gm2.status = 'active'
			WHERE g.deleted_at IS NULL
			ORDER BY g.created_at DESC
			LIMIT $3 OFFSET $4`,
			[u1, u2, safeLimit, safeOffset],
		);
		return rows.map((row) => ({
			...normalizeGroupRow(row),
			hasPosts: Boolean(row.has_posts),
			has_posts: Boolean(row.has_posts),
		}));
	}

	async countMutualUserGroups(userId1, userId2) {
		const u1 = Number(userId1);
		const u2 = Number(userId2);
		if (!Number.isSafeInteger(u1) || !Number.isSafeInteger(u2) || u1 <= 0 || u2 <= 0) return 0;
		if (u1 === u2) return this.countUserGroups(u1, { status: 'active' });

		const { rows } = await this.pool.query(
			`SELECT COUNT(*)::int AS count
			FROM groups g
			JOIN group_memberships gm1 ON gm1.group_id = g.id AND gm1.user_id = $1 AND gm1.status = 'active'
			JOIN group_memberships gm2 ON gm2.group_id = g.id AND gm2.user_id = $2 AND gm2.status = 'active'
			WHERE g.deleted_at IS NULL`,
			[u1, u2],
		);
		return Number(rows[0]?.count || 0);
	}

	_getGroupBadgesCache() {
		if (!this._groupBadgesCache) {
			this._groupBadgesCache = new MemoryBoundedCache({
				maxSize: 2000,
				ttlMs: 30000,
			});
		}
		return this._groupBadgesCache;
	}

	async getUsersGroupBadgesBatch(userIds) {
		const result = new Map();
		const ids = [...new Set((userIds || []).map(Number).filter(Number.isInteger))];
		if (ids.length === 0) return result;

		const cache = this._getGroupBadgesCache();
		const missingIds = [];
		for (const id of ids) {
			const cached = cache?.get(id);
			if (cached != null) {
				result.set(id, cached);
			} else {
				result.set(id, []);
				missingIds.push(id);
			}
		}

		if (missingIds.length === 0) return result;

		const { rows } = await this.pool.query(
			`SELECT gm.user_id, g.id AS group_id, g.name, g.icon_data, g.description AS badge_summary
			FROM group_memberships gm
			JOIN groups g ON g.id = gm.group_id
			WHERE gm.user_id = ANY($1::int[])
			  AND gm.status = 'active'
			  AND g.deleted_at IS NULL
			  AND g.icon_data IS NOT NULL
			  AND g.icon_data <> ''
			  AND g.visibility IN ('open', 'open_invite')
			ORDER BY gm.user_id, gm.joined_at DESC NULLS LAST, g.created_at DESC`,
			[missingIds],
		);

		for (const id of missingIds) {
			result.set(id, []);
		}
		for (const row of rows) {
			const userId = Number(row.user_id);
			const list = result.get(userId) || [];
			list.push({
				id: String(row.group_id),
				name: String(row.name || ''),
				icon_data: row.icon_data,
				...(row.badge_summary ? { badge_summary: row.badge_summary } : {}),
			});
			result.set(userId, list);
		}
		for (const id of missingIds) {
			cache?.set(id, result.get(id) || []);
		}
		return result;
	}

	// 本人向けバッジ用に、所属グループのバッジ項目だけを返す。公開範囲とアイコンの選別はしない。
	async getSelfGroupBadges(userId) {
		const { rows } = await this.pool.query(
			`SELECT g.id, g.name, g.icon_data, g.visibility,
				CASE WHEN g.visibility IN ('open', 'open_invite') THEN g.description END AS badge_summary
			FROM group_memberships gm
			JOIN groups g ON g.id = gm.group_id
			WHERE gm.user_id = $1 AND gm.status = 'active' AND g.deleted_at IS NULL
			ORDER BY gm.joined_at DESC NULLS LAST, g.created_at DESC`,
			[Number(userId)],
		);
		return rows.map((row) => ({
			id: row.id,
			name: row.name || '',
			icon_data: row.icon_data,
			iconData: row.icon_data,
			visibility: row.visibility,
			...(row.badge_summary ? { badge_summary: row.badge_summary } : {}),
		}));
	}

	async createGroupRole(roleData) {
		const now = roleData.createdAt ? toIsoString(roleData.createdAt) : new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO group_roles (id, group_id, name, permissions, is_system, sort_order, created_at, updated_at)
			 VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $7) RETURNING *`,
			[
				String(roleData.id), String(roleData.groupId), String(roleData.name || ''),
				JSON.stringify(Array.isArray(roleData.permissions) ? roleData.permissions : []),
				Boolean(roleData.isSystem), Number(roleData.sortOrder) || 0, now,
			],
		);
		return normalizeGroupRoleRow(rows[0] || null);
	}

	async getGroupRoles(groupId) {
		const { rows } = await this.pool.query(
			`SELECT * FROM group_roles WHERE group_id = $1 ORDER BY sort_order ASC, name ASC, id ASC`,
			[String(groupId)],
		);
		return rows.map(normalizeGroupRoleRow);
	}

	async getGroupRoleById(groupId, roleId) {
		if (roleId == null) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM group_roles WHERE group_id = $1 AND id = $2 LIMIT 1',
			[String(groupId), String(roleId)],
		);
		return normalizeGroupRoleRow(rows[0] || null);
	}

	// GroupService.hasPermission と同じ判定: アクティブなメンバーのうち、オーナー、
	// または 'admin' か対象権限を持つロール（既定オーナーロールを除く）のメンバー。
	async getGroupMemberIdsWithPermission(groupId, permission) {
		const { rows } = await this.pool.query(
			`SELECT gm.user_id
			 FROM group_memberships gm
			 JOIN groups g ON g.id = gm.group_id
			 LEFT JOIN group_roles r ON r.id = gm.role_id AND r.group_id = gm.group_id
			 WHERE gm.group_id = $1 AND gm.status = 'active' AND g.deleted_at IS NULL
			   AND (
			     g.owner_id = gm.user_id
			     OR (
			       NOT (COALESCE(r.is_system, FALSE) AND r.name = 'owner')
			       AND r.permissions IS NOT NULL
			       AND (r.permissions ? 'admin' OR r.permissions ? $2)
			     )
			   )
			 ORDER BY gm.joined_at ASC NULLS LAST, gm.user_id ASC`,
			[String(groupId), String(permission)],
		);
		return rows.map((row) => Number(row.user_id)).filter(Number.isInteger);
	}

	// GroupService.isAdmin と同じ判定を、所属グループの取得なしに1行で返す。
	async hasAnyGroupAdmin(userId) {
		const uid = Number(userId);
		if (!Number.isSafeInteger(uid) || uid < 0) return false;
		const { rows } = await this.pool.query(
			`SELECT EXISTS (
			   SELECT 1
			   FROM group_memberships gm
			   JOIN groups g ON g.id = gm.group_id
			   LEFT JOIN group_roles r ON r.id = gm.role_id AND r.group_id = gm.group_id
			   WHERE gm.user_id = $1 AND gm.status = 'active' AND g.deleted_at IS NULL
			     AND (
			       g.owner_id = gm.user_id
			       OR (
			         NOT (COALESCE(r.is_system, FALSE) AND r.name = 'owner')
			         AND r.permissions IS NOT NULL
			         AND r.permissions ? 'admin'
			       )
			     )
			 ) AS is_admin`,
			[uid],
		);
		return rows[0]?.is_admin === true;
	}

	async updateGroupRole(roleId, fields) {
		const fieldMap = { name: 'name', permissions: 'permissions', sortOrder: 'sort_order', sort_order: 'sort_order' };
		const sets = [];
		const values = [];
		const assigned = new Set();
		for (const [key, column] of Object.entries(fieldMap)) {
			if (fields[key] === undefined || assigned.has(column)) continue;
			assigned.add(column);
			if (column === 'permissions') values.push(JSON.stringify(Array.isArray(fields[key]) ? fields[key] : []));
			else if (column === 'sort_order') values.push(Number(fields[key]) || 0);
			else values.push(String(fields[key] || ''));
			sets.push(`${column} = $${values.length}${column === 'permissions' ? '::jsonb' : ''}`);
		}
		if (sets.length === 0) return null;
		sets.push('updated_at = NOW()');
		values.push(String(roleId));
		const { rows } = await this.pool.query(
			`UPDATE group_roles SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`, values,
		);
		return normalizeGroupRoleRow(rows[0] || null);
	}

	async deleteGroupRole(roleId) {
		const { rows } = await this.pool.query(`DELETE FROM group_roles WHERE id = $1 RETURNING *`, [String(roleId)]);
		return normalizeGroupRoleRow(rows[0] || null);
	}

	async getGroupMembership(groupId, userId) {
		const { rows } = await this.pool.query(
			`SELECT * FROM group_memberships WHERE group_id = $1 AND user_id = $2 LIMIT 1`,
			[String(groupId), Number(userId)],
		);
		return normalizeGroupMembershipRow(rows[0] || null);
	}

	// ページ内のグループごとにメンバーシップとロールを引く代わりに1クエリで返す。
	async getGroupMembershipStatesForUser(userId, groupIds) {
		const ids = [...new Set((groupIds || []).map(String).filter(Boolean))];
		const states = new Map();
		if (ids.length === 0) return states;
		const { rows } = await this.pool.query(
			`SELECT gm.*, gr.id AS role_pk, gr.group_id AS role_group_id, gr.name AS role_name,
				gr.permissions AS role_permissions, gr.is_system AS role_is_system,
				gr.sort_order AS role_sort_order, gr.created_at AS role_created_at,
				gr.updated_at AS role_updated_at
			 FROM group_memberships gm
			 LEFT JOIN group_roles gr ON gr.id = gm.role_id AND gr.group_id = gm.group_id
			 WHERE gm.user_id = $1 AND gm.group_id = ANY($2::uuid[])`,
			[Number(userId), ids],
		);
		for (const row of rows) {
			const membership = normalizeGroupMembershipRow(row);
			states.set(membership.groupId, {
				membership,
				role: row.role_pk ? normalizeGroupRoleRow({
					id: row.role_pk,
					group_id: row.role_group_id,
					name: row.role_name,
					permissions: row.role_permissions,
					is_system: row.role_is_system,
					sort_order: row.role_sort_order,
					created_at: row.role_created_at,
					updated_at: row.role_updated_at,
				}) : null,
			});
		}
		return states;
	}

	async getGroupMemberships(groupId, { status = null, limit = 100, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 200));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const values = [String(groupId)];
		let where = 'group_id = $1';
		if (status) { values.push(String(status)); where += ` AND status = $${values.length}`; }
		values.push(safeLimit, safeOffset);
		const { rows } = await this.pool.query(
			`SELECT * FROM group_memberships WHERE ${where}
			 ORDER BY joined_at ASC NULLS LAST, user_id ASC LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return rows.map(normalizeGroupMembershipRow);
	}

	async createGroupMembership(membershipData) {
		const now = membershipData.updatedAt ? toIsoString(membershipData.updatedAt) : new Date().toISOString();
		const joinedAt = membershipData.joinedAt ? toIsoString(membershipData.joinedAt) : null;
		const { rows } = await this.pool.query(
			`INSERT INTO group_memberships (group_id, user_id, role_id, status, joined_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6)
			 ON CONFLICT (group_id, user_id) DO UPDATE SET role_id = EXCLUDED.role_id, status = EXCLUDED.status,
			 joined_at = EXCLUDED.joined_at, updated_at = EXCLUDED.updated_at RETURNING *`,
			[String(membershipData.groupId), Number(membershipData.userId), membershipData.roleId ?? null,
				String(membershipData.status || 'active'), joinedAt, now],
		);
		this._groupBadgesCache?.delete(Number(membershipData.userId));
		this._invalidateProfileStatsCache(membershipData.userId);
		return normalizeGroupMembershipRow(rows[0] || null);
	}

	async updateGroupMembership(groupId, userId, fields) {
		const sets = [];
		const values = [];
		if (fields.roleId !== undefined || fields.role_id !== undefined) {
			values.push(fields.roleId ?? fields.role_id ?? null); sets.push(`role_id = $${values.length}`);
		}
		if (fields.status !== undefined) { values.push(String(fields.status)); sets.push(`status = $${values.length}`); }
		if (fields.joinedAt !== undefined || fields.joined_at !== undefined) {
			values.push(toIsoString(fields.joinedAt ?? fields.joined_at)); sets.push(`joined_at = $${values.length}`);
		}
		if (sets.length === 0) return this.getGroupMembership(groupId, userId);
		sets.push('updated_at = NOW()');
		values.push(String(groupId), Number(userId));
		const { rows } = await this.pool.query(
			`UPDATE group_memberships SET ${sets.join(', ')} WHERE group_id = $${values.length - 1} AND user_id = $${values.length} RETURNING *`, values,
		);
		this._groupBadgesCache?.delete(Number(userId));
		this._invalidateProfileStatsCache(userId);
		return normalizeGroupMembershipRow(rows[0] || null);
	}

	async createGroupInvite(inviteData) {
		const now = inviteData.createdAt ? toIsoString(inviteData.createdAt) : new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO group_invites (id, group_id, inviter_id, invitee_id, status, created_at)
			 VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
			[String(inviteData.id), String(inviteData.groupId), Number(inviteData.inviterId), Number(inviteData.inviteeId),
				String(inviteData.status || 'pending'), now],
		);
		return normalizeGroupInviteRow(rows[0] || null);
	}

	async getGroupInvite(inviteId) {
		const { rows } = await this.pool.query(`SELECT * FROM group_invites WHERE id = $1 LIMIT 1`, [String(inviteId)]);
		return normalizeGroupInviteRow(rows[0] || null);
	}

	async getGroupInvites({ groupId = null, inviteeId = null, status = null, limit = 100, offset = 0 } = {}) {
		const values = [];
		const clauses = [];
		if (groupId != null) { values.push(String(groupId)); clauses.push(`group_id = $${values.length}`); }
		if (inviteeId != null) { values.push(Number(inviteeId)); clauses.push(`invitee_id = $${values.length}`); }
		if (status != null) { values.push(String(status)); clauses.push(`status = $${values.length}`); }
		if (clauses.length === 0) return [];
		values.push(Math.max(1, Math.min(Number(limit) || 100, 200)), Math.max(0, Number(offset) || 0));
		const { rows } = await this.pool.query(
			`SELECT * FROM group_invites WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC
			 LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return rows.map(normalizeGroupInviteRow);
	}

	async updateGroupInvite(inviteId, fields) {
		const sets = [];
		const values = [];
		if (fields.status !== undefined) { values.push(String(fields.status)); sets.push(`status = $${values.length}`); }
		if (fields.respondedAt !== undefined || fields.responded_at !== undefined) {
			values.push(toIsoString(fields.respondedAt ?? fields.responded_at)); sets.push(`responded_at = $${values.length}`);
		} else if (fields.status && fields.status !== 'pending') { sets.push('responded_at = NOW()'); }
		if (sets.length === 0) return this.getGroupInvite(inviteId);
		if (fields.status !== undefined) {
			// 状態ごとの一意制約があるため、同じ状態の古い行を先に落とす。
			await this.pool.query(
				`DELETE FROM group_invites
				  WHERE id <> $1 AND status = $2
				    AND (group_id, invitee_id) = (SELECT group_id, invitee_id FROM group_invites WHERE id = $1)`,
				[String(inviteId), String(fields.status)],
			);
		}
		values.push(String(inviteId));
		const { rows } = await this.pool.query(
			`UPDATE group_invites SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`, values,
		);
		return normalizeGroupInviteRow(rows[0] || null);
	}

	async createGroupJoinRequest(requestData) {
		const now = requestData.createdAt ? toIsoString(requestData.createdAt) : new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO group_join_requests (id, group_id, user_id, status, created_at)
			 VALUES ($1, $2, $3, $4, $5) RETURNING *`,
			[String(requestData.id), String(requestData.groupId), Number(requestData.userId), String(requestData.status || 'pending'), now],
		);
		return normalizeGroupJoinRequestRow(rows[0] || null);
	}

	async getGroupJoinRequest(requestId) {
		const { rows } = await this.pool.query(`SELECT * FROM group_join_requests WHERE id = $1 LIMIT 1`, [String(requestId)]);
		return normalizeGroupJoinRequestRow(rows[0] || null);
	}

	async getGroupJoinRequests({ groupId = null, userId = null, status = null, limit = 100, offset = 0 } = {}) {
		const values = [];
		const clauses = [];
		if (groupId != null) { values.push(String(groupId)); clauses.push(`group_id = $${values.length}`); }
		if (userId != null) { values.push(Number(userId)); clauses.push(`user_id = $${values.length}`); }
		if (status != null) { values.push(String(status)); clauses.push(`status = $${values.length}`); }
		if (clauses.length === 0) return [];
		values.push(Math.max(1, Math.min(Number(limit) || 100, 200)), Math.max(0, Number(offset) || 0));
		const { rows } = await this.pool.query(
			`SELECT * FROM group_join_requests WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC
			 LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return rows.map(normalizeGroupJoinRequestRow);
	}

	async updateGroupJoinRequest(requestId, fields) {
		const sets = [];
		const values = [];
		if (fields.status !== undefined) { values.push(String(fields.status)); sets.push(`status = $${values.length}`); }
		if (fields.reviewedBy !== undefined || fields.reviewed_by !== undefined) {
			values.push(fields.reviewedBy ?? fields.reviewed_by ?? null); sets.push(`reviewed_by = $${values.length}`);
		}
		if (fields.reviewedAt !== undefined || fields.reviewed_at !== undefined) {
			values.push(toIsoString(fields.reviewedAt ?? fields.reviewed_at)); sets.push(`reviewed_at = $${values.length}`);
		} else if (fields.status && fields.status !== 'pending') { sets.push('reviewed_at = NOW()'); }
		if (sets.length === 0) return this.getGroupJoinRequest(requestId);
		if (fields.status !== undefined) {
			await this.pool.query(
				`DELETE FROM group_join_requests
				  WHERE id <> $1 AND status = $2
				    AND (group_id, user_id) = (SELECT group_id, user_id FROM group_join_requests WHERE id = $1)`,
				[String(requestId), String(fields.status)],
			);
		}
		values.push(String(requestId));
		const { rows } = await this.pool.query(
			`UPDATE group_join_requests SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`, values,
		);
		return normalizeGroupJoinRequestRow(rows[0] || null);
	}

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
		values.push(viewer, JSON.stringify([viewer]), JSON.stringify([String(viewer)]));
		const v = values.length - 2;
		const vj = values.length - 1;
		const vs = values.length;
		const parts = [];
		if (flags.block) {
			if (Array.isArray(flags.viewerBlockIds)) {
				values.push([...flags.viewerBlockIds]);
				const vb = values.length;
				parts.push(`(${a}user_id = $${v} OR (NOT (${a}user_id = ANY($${vb}::int[]))
					AND NOT EXISTS (
						SELECT 1 FROM users author_user WHERE author_user.id = ${a}user_id
						  AND (author_user."block" @> $${vj}::jsonb OR author_user."block" @> $${vs}::jsonb)
					)))`);
			} else {
				parts.push(`(${a}user_id = $${v} OR (NOT EXISTS (
					SELECT 1 FROM users viewer_user WHERE viewer_user.id = $${v}
					  AND (viewer_user."block" @> jsonb_build_array(${a}user_id)
						OR viewer_user."block" @> jsonb_build_array(${a}user_id::text))
				) AND NOT EXISTS (
					SELECT 1 FROM users author_user WHERE author_user.id = ${a}user_id
					  AND (author_user."block" @> $${vj}::jsonb OR author_user."block" @> $${vs}::jsonb)
				)))`);
			}
		}
		if (flags.locked) {
			parts.push(`(${a}group_id IS NOT NULL OR ${a}user_id = $${v}
				OR NOT (COALESCE(${a}lock, false) OR EXISTS (
					SELECT 1 FROM users author_user WHERE author_user.id = ${a}user_id
					  AND COALESCE((author_user.settings ->> 'lock')::boolean, false)
				))
				OR (EXISTS (SELECT 1 FROM follows f1 WHERE f1.follower_id = $${v} AND f1.following_id = ${a}user_id)
					AND EXISTS (SELECT 1 FROM follows f2 WHERE f2.follower_id = ${a}user_id AND f2.following_id = $${v}))
				OR EXISTS (SELECT 1 FROM posts parent_post WHERE parent_post.id = ${a}reply_to AND parent_post.user_id = $${v}))`);
		}
		if (flags.scheduled) {
			parts.push(`(${a}scheduled_at IS NULL OR ${a}user_id = $${v})`);
		}
		if (flags.shadow) {
			parts.push(`(${a}user_id = $${v} OR NOT EXISTS (
				SELECT 1 FROM users author_user WHERE author_user.id = ${a}user_id AND COALESCE(author_user.shadow, false)
			) OR EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $${v} AND f.following_id = ${a}user_id))`);
		}
		if (flags.muted) {
			if (Array.isArray(flags.viewerMuteIds)) {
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
		return parts.join(' AND ');
	}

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
	}

	async getGroupPostIds(groupId, { limit = 30, offset = 0, beforeId = null, authorId = null, subType = 'posts_only', order = 'latest', cursor = null, cursorCreatedAt = null, cursorId = null, viewerId = null, excludeViewerPosts = false } = {}) {
		if (order !== 'latest') { beforeId = null; cursor = null; cursorCreatedAt = null; cursorId = null; }
		const safeLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
		const orderSql = order === 'oldest'
			? 'created_at ASC, id ASC'
			: order === 'recommended'
				? '(COALESCE(like_count,0)*2 + COALESCE(star_count,0)*3 + COALESCE(repost_count,0)*4 + COALESCE(reply_count,0)) DESC, created_at DESC, id DESC'
				: 'created_at DESC, id DESC';
		const values = [String(groupId)];
		// 反応順の返信だけの取得は、返信だけの部分索引を条件の証明に使って
		// 全返信のビットマップを作る計画に化けることがある。条件の形を
		// 変えて、その索引を証明に使わせない。意味は同じ。
		const replyClause = subType === 'replies_only'
			? (order === 'recommended' ? '(reply_to + 0) IS NOT NULL' : 'reply_to IS NOT NULL')
			: 'reply_to IS NULL';
		const clauses = ['group_id = $1', replyClause];
		if (authorId != null && authorId !== '' && Number.isInteger(Number(authorId)) && Number(authorId) >= 0) {
			values.push(Number(authorId)); clauses.push(`user_id = $${values.length}`);
		}
		const viewerClause = this._viewerPostExclusionSql('', values, viewerId,
			{ block: true, scheduled: true, excludeViewerPosts: Boolean(excludeViewerPosts) });
		if (viewerClause) clauses.push(viewerClause);
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);

		if (decodedCursor) {
			values.push(decodedCursor.createdAt, decodedCursor.id);
			clauses.push(`(created_at, id) < ($${values.length - 1}, $${values.length})`);
		} else if (Number.isInteger(Number(beforeId)) && Number(beforeId) > 0) {
			values.push(Number(beforeId)); clauses.push(`id < $${values.length}`);
		}
		values.push(safeLimit + 1);
		const limitIndex = values.length;
		let offsetSql = '';
		if (!decodedCursor && !clauses.some((clause) => clause.startsWith('id <'))) {
			values.push(Math.max(0, Number(offset) || 0)); offsetSql = ` OFFSET $${values.length}`;
		}
		const { rows } = await this.pool.query(
			`SELECT id, created_at FROM posts WHERE ${clauses.join(' AND ')} ORDER BY ${orderSql} LIMIT $${limitIndex}${offsetSql}`,
			values,
		);
		const selectedRows = rows.slice(0, safeLimit);
		const ids = selectedRows.map((row) => Number(row.id));
		const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
		const nextCursor = order === 'latest' && rows.length > safeLimit && lastRow
			? (encodePostCursor(lastRow) || ids[ids.length - 1])
			: null;
		return { ids, has_more: rows.length > safeLimit, next_cursor: nextCursor, use_offset_pagination: order !== 'latest' };
	}

	async getGroupAnnouncementPostIds(groupId, params = {}) {
		const safeLimit = Math.max(1, Math.min(Number(params.limit) || 30, 100));
		const values = [String(groupId)];
		const clauses = ['group_id = $1', 'group_announcement = true'];
		const viewerClause = this._viewerPostExclusionSql('', values, params.viewerId, { block: true, scheduled: true });
		if (viewerClause) clauses.push(viewerClause);
		const decodedCursor = params.cursorCreatedAt && params.cursorId
			? { createdAt: params.cursorCreatedAt, id: Number(params.cursorId) }
			: (typeof params.cursor === 'string' && params.cursor.trim() ? decodePostCursor(params.cursor.trim()) : null);

		if (decodedCursor) {
			values.push(decodedCursor.createdAt, decodedCursor.id);
			clauses.push(`(created_at, id) < ($${values.length - 1}, $${values.length})`);
		} else if (Number.isInteger(Number(params.beforeId)) && Number(params.beforeId) > 0) {
			values.push(Number(params.beforeId)); clauses.push(`id < $${values.length}`);
		}
		values.push(safeLimit + 1);
		const limitIndex = values.length;
		let offsetSql = '';
		if (!decodedCursor && !clauses.some((clause) => clause.startsWith('id <'))) {
			values.push(Math.max(0, Number(params.offset) || 0)); offsetSql = ` OFFSET $${values.length}`;
		}
		const { rows } = await this.pool.query(
			`SELECT id, created_at FROM posts WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${limitIndex}${offsetSql}`,
			values,
		);
		const selectedRows = rows.slice(0, safeLimit);
		const ids = selectedRows.map((row) => Number(row.id));
		const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
		const nextCursor = rows.length > safeLimit && lastRow
			? (encodePostCursor(lastRow) || ids[ids.length - 1])
			: null;
		return { ids, has_more: rows.length > safeLimit, next_cursor: nextCursor };
	}

	async searchGroupPostIds(userId, query, { limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null, searchFilters = null } = {}) {
		const normalizedQuery = String(query || '').trim().toLowerCase();
		if (!normalizedQuery && !searchFilters) return { ids: [], has_more: false, next_cursor: null };
		const safeLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		const hasBeforeId = !decodedCursor && Number.isInteger(Number(beforeId)) && Number(beforeId) > 0;
		const effectiveOffset = !decodedCursor && !hasBeforeId ? Math.max(0, Number(offset) || 0) : 0;

		// 候補確認型と、グループごとに新しい順へ必要件数だけ拾う順序走査を競走させる。
		const buildGroup = (textForm) => {
			const values = searchFilters
				? [Number(userId)]
				: [Number(userId), textForm === 'position' ? normalizedQuery : `%${escapeLikePattern(normalizedQuery)}%`];
			const searchClauses = searchFilters
				? (textForm === 'pattern'
					? buildSearchCandidateClauses(searchFilters, 'p.', values)
					: buildPostSearchSql(searchFilters, { values, alias: 'p', textForm }).clauses)
				: [textForm === 'position' ? 'position($2 in p.view_content_lower) > 0' : 'p.view_content ILIKE $2'];
			const clauses = [
				'NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.user_id = $1 AND m.muted_user_id = p.user_id)',
				...searchClauses,
			];
			const viewerClause = this._viewerPostExclusionSql('p', values, userId, { block: true, shadow: true, scheduled: true });
			if (viewerClause) clauses.push(viewerClause);
			if (textForm === 'pattern' && !searchFilters) {
				const patterns = spacedSearchPatterns(normalizedQuery);
				if (patterns) clauses.push(spacedLikeClause('p.', patterns, values));
			}
			if (decodedCursor) {
				values.push(decodedCursor.createdAt, decodedCursor.id);
				clauses.push(`(p.created_at < $${values.length - 1} OR (p.created_at = $${values.length - 1} AND p.id < $${values.length}))`);
			} else if (hasBeforeId) {
				values.push(Number(beforeId));
				clauses.push(`p.id < $${values.length}`);
			}
			if (textForm === 'position') {
				values.push(safeLimit + 1 + effectiveOffset);
				const innerLimitIndex = values.length;
				values.push(safeLimit + 1);
				const limitIndex = values.length;
				let offsetSql = '';
				if (effectiveOffset > 0) {
					values.push(effectiveOffset);
					offsetSql = ` OFFSET $${values.length}`;
				}
				return {
					sql: `SELECT id, created_at FROM group_memberships gm
						CROSS JOIN LATERAL (
							SELECT p.id, p.created_at FROM posts p
							WHERE p.group_id = gm.group_id AND ${clauses.join(' AND ')}
							ORDER BY p.created_at DESC, p.id DESC LIMIT $${innerLimitIndex}
						) s
						WHERE gm.user_id = $1 AND gm.status = 'active'
						ORDER BY created_at DESC, id DESC LIMIT $${limitIndex}${offsetSql}`,
					values,
				};
			}
			values.push(safeLimit + 1);
			const limitIndex = values.length;
			let offsetSql = '';
			if (effectiveOffset > 0) {
				values.push(effectiveOffset);
				offsetSql = ` OFFSET $${values.length}`;
			}
			const joinClauses = ['gm.user_id = $1', "gm.status = 'active'", 'p.group_id = gm.group_id', ...clauses];
			return {
				sql: `SELECT p.id, p.created_at FROM posts p JOIN group_memberships gm ON ${joinClauses.join(' AND ')}
					ORDER BY p.created_at DESC, p.id DESC LIMIT $${limitIndex}${offsetSql}`,
				values,
			};
		};
		const candidate = buildGroup('pattern');
		const ordered = buildGroup('position');
		const planKey = `group\n${Number(userId)}\n${searchFilters ? JSON.stringify(searchFilters.tokens) : normalizedQuery}\n${searchDepthBucket(effectiveOffset + safeLimit)}`;
		let rows;
		try {
			rows = await this._runAdvancedSearchQuery(candidate.sql, candidate.values, ordered.sql, ordered.values, planKey, effectiveOffset + safeLimit);
		} catch (error) {
			throw asSearchBusy(error);
		}
		const selectedRows = rows.slice(0, safeLimit);
		const ids = selectedRows.map((row) => Number(row.id));
		const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
		const nextCursor = rows.length > safeLimit && lastRow
			? (encodePostCursor(lastRow) || ids[ids.length - 1])
			: null;
		return { ids, has_more: rows.length > safeLimit, next_cursor: nextCursor };
	}

	// ==================== Posts ====================

	// ==================== Spaces ====================
	async createSpace(spaceData) {
		const now = spaceData.createdAt ? toIsoString(spaceData.createdAt) : new Date().toISOString();
		const rawOwnerId = spaceData.ownerId ?? spaceData.owner_id;
		const ownerId = rawOwnerId === null || rawOwnerId === undefined ? null : Number(rawOwnerId);
		const { rows } = await this.pool.query(
			`INSERT INTO spaces (id, owner_id, guest_host_id, name, description, icon_data, header_image, visibility, group_id, stage_settings, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11) RETURNING *`,
			[
				String(spaceData.id), ownerId, spaceData.guestHostId ?? spaceData.guest_host_id ?? null,
				String(spaceData.name || ''),
				String(spaceData.description || ''), spaceData.iconData ?? spaceData.icon_data ?? null,
				spaceData.headerImage ?? spaceData.header_image ?? null,
				String(spaceData.visibility || 'public'), spaceData.groupId ?? spaceData.group_id ?? null,
				spaceData.stage_settings ?? spaceData.stageSettings ?? null,
				now,
			],
		);
		return normalizeSpaceRow(rows[0] || null);
	}

	async getSpaceById(spaceId) {
		const { rows } = await this.pool.query(
			`SELECT s.*, (SELECT COUNT(*)::int FROM space_members sm WHERE sm.space_id = s.id) AS member_count
			 FROM spaces s WHERE s.id = $1 LIMIT 1`,
			[String(spaceId)],
		);
		return normalizeSpaceRow(rows[0] || null);
	}

	async updateSpace(spaceId, fields) {
		const fieldMap = {
			name: 'name', description: 'description',
			iconData: 'icon_data', icon_data: 'icon_data',
			headerImage: 'header_image', header_image: 'header_image', visibility: 'visibility',
			groupId: 'group_id', group_id: 'group_id',
			stage_settings: 'stage_settings',
		};
		const sets = [];
		const values = [];
		const assigned = new Set();
		const nullableColumns = ['icon_data', 'header_image', 'group_id'];
		for (const [key, column] of Object.entries(fieldMap)) {
			if (fields[key] === undefined || assigned.has(column)) continue;
			assigned.add(column);
			values.push(fields[key] == null && nullableColumns.includes(column) ? null : String(fields[key]));
			sets.push(`${column} = $${values.length}`);
		}
		if (sets.length === 0) return this.getSpaceById(spaceId);
		sets.push('updated_at = NOW()');
		values.push(String(spaceId));
		const { rows } = await this.pool.query(
			`UPDATE spaces SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`,
			values,
		);
		return normalizeSpaceRow(rows[0] || null);
	}

	async deleteSpace(spaceId) {
		const { rowCount } = await this.pool.query('DELETE FROM spaces WHERE id = $1', [String(spaceId)]);
		return Number(rowCount) > 0;
	}

	async listSpaces({ query = '', includePrivate = false, groupIds = null, limit = 20, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 101));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const groups = Array.isArray(groupIds) ? groupIds.map(String).filter(Boolean) : [];
		const clauses = groups.length ? [] : includePrivate ? [] : ["s.visibility = 'public'"];
		const values = [];
		if (groups.length) {
			values.push(groups);
			clauses.push(`s.group_id::text = ANY($${values.length}::text[])`);
		}
		const normalizedQuery = String(query || '').trim().toLowerCase();
		if (normalizedQuery) {
			values.push(`%${escapeLikePattern(normalizedQuery)}%`);
			clauses.push(`(LOWER(s.name) LIKE $${values.length} OR LOWER(s.description) LIKE $${values.length})`);
		}
		values.push(safeLimit, safeOffset);
		const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
		const { rows } = await this.pool.query(
			`SELECT s.*, (SELECT COUNT(*)::int FROM space_members sm WHERE sm.space_id = s.id) AS member_count
			 FROM spaces s ${where}
			 ORDER BY s.created_at DESC, s.id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return rows.map(normalizeSpaceRow);
	}

	async listUserSpaces(userId, { limit = 50, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 101));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			`SELECT s.*, sm.role AS membership_role, sm.joined_at AS membership_joined_at,
				(SELECT COUNT(*)::int FROM space_members count_sm WHERE count_sm.space_id = s.id) AS member_count
			 FROM space_members sm JOIN spaces s ON s.id = sm.space_id
			 WHERE sm.user_id = $1
			 ORDER BY s.created_at DESC, s.id DESC LIMIT $2 OFFSET $3`,
			[Number(userId), safeLimit, safeOffset],
		);
		return rows.map((row) => ({
			...normalizeSpaceRow(row),
			membership: normalizeSpaceMemberRow({
				space_id: row.id, user_id: row.user_id ?? userId, role: row.membership_role, joined_at: row.membership_joined_at,
			}),
		}));
	}

	async countSpacesByOwner(ownerId) {
		const { rows } = await this.pool.query('SELECT COUNT(*)::int AS count FROM spaces WHERE owner_id = $1', [Number(ownerId)]);
		return Number(rows[0]?.count || 0);
	}

	async countGroupsByOwner(userId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS count FROM groups WHERE owner_id = $1 AND deleted_at IS NULL',
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	}

	// stage_settings は JSON.stringify された文字列で保存されるため、終了済み判定は文字列パターンで行う。
	async countNonEndedStagesByOwner(ownerId) {
		const { rows } = await this.pool.query(
			`SELECT COUNT(*)::int AS count
			 FROM space_members sm
			 JOIN spaces s ON s.id = sm.space_id
			 WHERE sm.user_id = $1 AND sm.role = 'owner'
			   AND NOT (
			     s.stage_settings ~ '"version"\\s*:\\s*1'
			     AND s.stage_settings ~ '"status"\\s*:\\s*"ended"'
			   )`,
			[Number(ownerId)],
		);
		return Number(rows[0]?.count || 0);
	}

	async createSpaceChannel(channelData) {
		const { rows } = await this.pool.query(
			`INSERT INTO space_channels (id, space_id, name, kind, sort_order, created_at)
			 VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
			[
				String(channelData.id), String(channelData.spaceId ?? channelData.space_id),
				String(channelData.name || ''), String(channelData.kind || 'text'),
				Number(channelData.sortOrder ?? channelData.sort_order) || 0,
				channelData.createdAt ? toIsoString(channelData.createdAt) : new Date().toISOString(),
			],
		);
		return normalizeSpaceChannelRow(rows[0] || null);
	}

	async getSpaceChannel(channelId) {
		const { rows } = await this.pool.query('SELECT * FROM space_channels WHERE id = $1 LIMIT 1', [String(channelId)]);
		return normalizeSpaceChannelRow(rows[0] || null);
	}

	async listSpaceChannels(spaceId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM space_channels WHERE space_id = $1 ORDER BY sort_order ASC, created_at ASC',
			[String(spaceId)],
		);
		return rows.map(normalizeSpaceChannelRow);
	}

	async updateSpaceChannel(channelId, fields) {
		const fieldMap = { name: 'name', kind: 'kind', sortOrder: 'sort_order', sort_order: 'sort_order' };
		const sets = [];
		const values = [];
		const assigned = new Set();
		for (const [key, column] of Object.entries(fieldMap)) {
			if (fields[key] === undefined || assigned.has(column)) continue;
			assigned.add(column);
			values.push(column === 'sort_order' ? Number(fields[key]) || 0 : String(fields[key]));
			sets.push(`${column} = $${values.length}`);
		}
		if (sets.length === 0) return this.getSpaceChannel(channelId);
		values.push(String(channelId));
		const { rows } = await this.pool.query(
			`UPDATE space_channels SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`,
			values,
		);
		return normalizeSpaceChannelRow(rows[0] || null);
	}

	async deleteSpaceChannel(channelId) {
		const { rowCount } = await this.pool.query('DELETE FROM space_channels WHERE id = $1', [String(channelId)]);
		return Number(rowCount) > 0;
	}

	async createSpaceMember(memberData) {
		const { rows } = await this.pool.query(
			`INSERT INTO space_members (space_id, user_id, role, joined_at)
			 VALUES ($1, $2, $3, $4)
			 ON CONFLICT (space_id, user_id) DO UPDATE SET role = EXCLUDED.role
			 RETURNING *`,
			[
				String(memberData.spaceId ?? memberData.space_id),
				Number(memberData.userId ?? memberData.user_id),
				String(memberData.role || 'member'),
				memberData.joinedAt ? toIsoString(memberData.joinedAt) : new Date().toISOString(),
			],
		);
		return normalizeSpaceMemberRow(rows[0] || null);
	}

	async getSpaceMember(spaceId, userId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM space_members WHERE space_id = $1 AND user_id = $2 LIMIT 1',
			[String(spaceId), Number(userId)],
		);
		return normalizeSpaceMemberRow(rows[0] || null);
	}

	async listSpaceMembers(spaceId, { limit = 100, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 200));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			'SELECT * FROM space_members WHERE space_id = $1 ORDER BY joined_at ASC LIMIT $2 OFFSET $3',
			[String(spaceId), safeLimit, safeOffset],
		);
		return rows.map(normalizeSpaceMemberRow);
	}

	async deleteSpaceMember(spaceId, userId) {
		const { rowCount } = await this.pool.query(
			'DELETE FROM space_members WHERE space_id = $1 AND user_id = $2',
			[String(spaceId), Number(userId)],
		);
		return Number(rowCount) > 0;
	}

	async updateSpaceMemberCount(spaceId) {
		const { rows } = await this.pool.query(
			`UPDATE spaces SET updated_at = NOW() WHERE id = $1
			 RETURNING (SELECT COUNT(*)::int FROM space_members WHERE space_id = $1) AS member_count`,
			[String(spaceId)],
		);
		return Number(rows[0]?.member_count || 0);
	}

	
	

	
	async createConnectInstance(instanceData) {
		const now = instanceData.createdAt ? toIsoString(instanceData.createdAt) : new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO connect_instances (id, host_id, name, ref, type, group_id, tags, memory, max_participants, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $10) RETURNING *`,
			[
				String(instanceData.id), Number(instanceData.hostId ?? instanceData.host_id), String(instanceData.name || ''),
				instanceData.ref ?? null, String(instanceData.type || 'public'),
				instanceData.groupId ?? instanceData.group_id ?? null,
				JSON.stringify(Array.isArray(instanceData.tags) ? instanceData.tags.map(String) : []),
				instanceData.memory ?? null,
				instanceData.maxParticipants ?? instanceData.max_participants ?? null,
				now,
			],
		);
		return normalizeConnectInstanceRow(rows[0] || null);
	}

	async getConnectInstanceById(instanceId) {
		const { rows } = await this.pool.query(
			`SELECT i.*, (SELECT COUNT(*)::int FROM connect_participants cp WHERE cp.instance_id = i.id AND cp.role <> 'invited') AS participant_count
			 FROM connect_instances i WHERE i.id = $1 LIMIT 1`,
			[String(instanceId)],
		);
		return normalizeConnectInstanceRow(rows[0] || null);
	}

	async updateConnectInstance(instanceId, fields) {
		const fieldMap = {
			name: 'name', ref: 'ref', type: 'type',
			groupId: 'group_id', group_id: 'group_id',
			tags: 'tags', memory: 'memory',
			hostId: 'host_id', host_id: 'host_id',
			maxParticipants: 'max_participants', max_participants: 'max_participants',
		};
		const sets = [];
		const values = [];
		const assigned = new Set();
		for (const [key, column] of Object.entries(fieldMap)) {
			if (fields[key] === undefined || assigned.has(column)) continue;
			assigned.add(column);
			if (column === 'tags') {
				values.push(JSON.stringify(Array.isArray(fields[key]) ? fields[key].map(String) : []));
				sets.push(`tags = $${values.length}::jsonb`);
			} else {
				values.push((column === 'max_participants' || column === 'host_id') ? (fields[key] == null ? null : Number(fields[key])) : fields[key]);
				sets.push(`${column} = $${values.length}`);
			}
		}
		if (sets.length === 0) return this.getConnectInstanceById(instanceId);
		sets.push('updated_at = NOW()');
		values.push(String(instanceId));
		await this.pool.query(
			`UPDATE connect_instances SET ${sets.join(', ')} WHERE id = $${values.length}`,
			values,
		);
		return this.getConnectInstanceById(instanceId);
	}

	async deleteConnectInstance(instanceId) {
		const { rowCount } = await this.pool.query('DELETE FROM connect_instances WHERE id = $1', [String(instanceId)]);
		return Number(rowCount) > 0;
	}

	async listConnectInstances({ query = '', ref = null, tag = null, limit = 20, offset = 0, viewerId = null } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const clauses = [];
		const values = [];
		if (ref != null) {
			values.push(String(ref));
			clauses.push(`i.ref = $${values.length}`);
		}
		if (tag != null) {
			values.push(String(tag));
			clauses.push(`EXISTS (SELECT 1 FROM jsonb_array_elements_text(i.tags) AS t WHERE t = $${values.length})`);
		}
		const normalizedQuery = String(query || '').trim().toLowerCase();
		if (normalizedQuery) {
			values.push(`%${escapeLikePattern(normalizedQuery)}%`);
			clauses.push(`LOWER(i.name) LIKE $${values.length}`);
		}
		values.push(Number(viewerId));
		const v = `$${values.length}`;
		clauses.push(`(i.host_id = ${v}
			OR (NOT EXISTS (SELECT 1 FROM users hu WHERE hu.id = i.host_id AND hu.block @> to_jsonb(${v}::int))
				AND NOT EXISTS (SELECT 1 FROM users vu WHERE vu.id = ${v} AND vu.block @> to_jsonb(i.host_id))))`);
		clauses.push(`(
			i.host_id = ${v}
			OR (i.type = 'invite' AND EXISTS (SELECT 1 FROM connect_participants jp WHERE jp.instance_id = i.id AND jp.user_id = ${v}))
			OR i.type = 'public'
			OR (i.type = 'follower' AND EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = ${v} AND f.following_id = i.host_id))
			OR (i.type = 'friend' AND EXISTS (SELECT 1 FROM follows f1 WHERE f1.follower_id = ${v} AND f1.following_id = i.host_id)
			    AND EXISTS (SELECT 1 FROM follows f2 WHERE f2.follower_id = i.host_id AND f2.following_id = ${v}))
			OR (i.type = 'group' AND i.group_id IS NOT NULL AND EXISTS (SELECT 1 FROM group_memberships gm WHERE gm.group_id = i.group_id AND gm.user_id = ${v} AND gm.status = 'active'))
		)`);
		values.push(safeLimit, safeOffset);
		const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
		const { rows } = await this.pool.query(
			`SELECT i.*, (SELECT COUNT(*)::int FROM connect_participants cp WHERE cp.instance_id = i.id AND cp.role <> 'invited') AS participant_count
			 FROM connect_instances i ${where}
			 ORDER BY i.created_at DESC, i.id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
			values,
		);
		return rows.map(normalizeConnectInstanceRow);
	}

	async listUserConnectInstances(userId, { limit = 50, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 100));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			`SELECT i.*, cp.role AS participant_role, cp.joined_at AS participant_joined_at,
				(SELECT COUNT(*)::int FROM connect_participants count_cp WHERE count_cp.instance_id = i.id AND count_cp.role <> 'invited') AS participant_count
			 FROM connect_participants cp JOIN connect_instances i ON i.id = cp.instance_id
			 WHERE cp.user_id = $1
			 ORDER BY i.created_at DESC, i.id DESC LIMIT $2 OFFSET $3`,
			[Number(userId), safeLimit, safeOffset],
		);
		return rows.map((row) => ({
			...normalizeConnectInstanceRow(row),
			participant: normalizeConnectParticipantRow({
				instance_id: row.id, user_id: row.user_id ?? userId, role: row.participant_role, joined_at: row.participant_joined_at,
			}),
		}));
	}

	async countConnectInstancesByHost(hostId) {
		const { rows } = await this.pool.query('SELECT COUNT(*)::int AS count FROM connect_instances WHERE host_id = $1', [Number(hostId)]);
		return Number(rows[0]?.count || 0);
	}

	async createConnectParticipant(participantData) {
		const { rows } = await this.pool.query(
			`INSERT INTO connect_participants (instance_id, user_id, role, joined_at)
			 VALUES ($1, $2, $3, $4)
			 ON CONFLICT (instance_id, user_id) DO UPDATE SET role = EXCLUDED.role
			 RETURNING *`,
			[
				String(participantData.instanceId ?? participantData.instance_id),
				Number(participantData.userId ?? participantData.user_id),
				String(participantData.role || 'member'),
				participantData.joinedAt ? toIsoString(participantData.joinedAt) : new Date().toISOString(),
			],
		);
		return normalizeConnectParticipantRow(rows[0] || null);
	}

	async getConnectParticipant(instanceId, userId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM connect_participants WHERE instance_id = $1 AND user_id = $2 LIMIT 1',
			[String(instanceId), Number(userId)],
		);
		return normalizeConnectParticipantRow(rows[0] || null);
	}

	async listConnectParticipants(instanceId, { limit = 100, offset = 0 } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 200));
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			'SELECT * FROM connect_participants WHERE instance_id = $1 ORDER BY joined_at ASC LIMIT $2 OFFSET $3',
			[String(instanceId), safeLimit, safeOffset],
		);
		return rows.map(normalizeConnectParticipantRow);
	}

	async deleteConnectParticipant(instanceId, userId) {
		const { rowCount } = await this.pool.query(
			'DELETE FROM connect_participants WHERE instance_id = $1 AND user_id = $2',
			[String(instanceId), Number(userId)],
		);
		return Number(rowCount) > 0;
	}

	async updateConnectInstanceParticipantCount(instanceId) {
		const { rows } = await this.pool.query(
			`UPDATE connect_instances SET updated_at = NOW(),
				empty_since = CASE
					WHEN (SELECT COUNT(*) FROM connect_participants WHERE instance_id = $1 AND role <> 'invited') = 0
						THEN COALESCE(empty_since, NOW())
					ELSE NULL
				END
			 WHERE id = $1
			 RETURNING (SELECT COUNT(*)::int FROM connect_participants WHERE instance_id = $1 AND role <> 'invited') AS participant_count`,
			[String(instanceId)],
		);
		return Number(rows[0]?.participant_count || 0);
	}

	async deleteEmptyConnectInstancesBefore(cutoff) {
		const { rowCount } = await this.pool.query(
			`DELETE FROM connect_instances
			 WHERE empty_since IS NOT NULL AND empty_since <= $1
			 AND NOT EXISTS (SELECT 1 FROM connect_participants WHERE instance_id = connect_instances.id AND role <> 'invited')`,
			[toIsoString(cutoff) || new Date(cutoff).toISOString()],
		);
		return Number(rowCount) || 0;
	}

	async deleteExpiredRetentionRows({ modLogRetryBefore, modLogSuccessBefore, notificationsBefore, translationTermsBefore, translationsBefore, postEventsCompletedBefore, postEventsFailedBefore, deviceLoginBefore, accountRecoveryBefore, logsBefore, expiredBefore, groupDmSendRequestsBefore, groupHistoryBefore, batchSize = 1000 } = {}) {
		const limit = Math.max(1, Math.min(Math.trunc(Number(batchSize)) || 1000, 10000));
		// translations.created_at はエポックミリ秒のため、翻訳用語だけは数値の締め切りで比較する。
		const targets = [
			['modLogs', 'mod_logs', 'id', `action = 'moderate_post_retry' AND created_at < $1`, modLogRetryBefore],
			['modLogSuccess', 'mod_logs', 'id', `result = 'success' AND created_at < $1`, modLogSuccessBefore],
			['notifications', 'notifications', 'id', 'created_at < $1', notificationsBefore],
			['translationTerms', 'translation_terms', 'translation_id', 'translation_id IN (SELECT id FROM translations WHERE created_at < $1)', translationTermsBefore,
				(cutoffIso) => String(new Date(cutoffIso).getTime())],
			['translations', 'translations', 'id', 'created_at < $1', translationsBefore,
				(cutoffIso) => String(new Date(cutoffIso).getTime())],
			['postEventsCompleted', 'post_events', 'id', `status = 'completed' AND processed_at < $1`, postEventsCompletedBefore],
			['postEventsFailed', 'post_events', 'id', `status = 'failed' AND created_at < $1`, postEventsFailedBefore],
			['deviceLoginRequests', 'device_login_requests', 'id', 'expires_at < $1', deviceLoginBefore],
			['accountRecoveryRequests', 'account_recovery_requests', 'id', `status IN ('blocked', 'expired', 'consumed') AND COALESCE(consumed_at, decided_at, started_at) < $1`, accountRecoveryBefore],
			['logs', 'logs', 'id', 'log_time < $1', logsBefore],
			['sessions', 'sessions', 'token', 'expires_at < $1', expiredBefore],
			['loginApprovals', 'login_approvals', 'id', 'expires_at < $1', expiredBefore],
			['groupInvites', 'group_invites', 'id', `status <> 'pending' AND COALESCE(responded_at, created_at) < $1`, groupHistoryBefore],
			['groupJoinRequests', 'group_join_requests', 'id', `status <> 'pending' AND COALESCE(reviewed_at, created_at) < $1`, groupHistoryBefore],
		];
		const counts = {};
		for (const [key, table, keyColumn, condition, cutoff, transformCutoff] of targets) {
			if (cutoff == null) { counts[key] = 0; continue; }
			const cutoffIso = toIsoString(cutoff) || new Date(cutoff).toISOString();
			const cutoffValue = transformCutoff ? transformCutoff(cutoffIso) : cutoffIso;
			let total = 0;
			for (;;) {
				const { rowCount } = await this.pool.query(
					`DELETE FROM ${table} WHERE ${keyColumn} IN (SELECT ${keyColumn} FROM ${table} WHERE ${condition} LIMIT $2)`,
					[cutoffValue, limit],
				);
				const deleted = Number(rowCount) || 0;
				total += deleted;
				if (deleted < limit) break;
			}
			counts[key] = total;
		}
		// 冪等記録は複合主キーのため、キー列をまとめて照合して削除する。
		if (groupDmSendRequestsBefore == null) {
			counts.groupDmSendRequests = 0;
		} else {
			const cutoffIso = toIsoString(groupDmSendRequestsBefore) || new Date(groupDmSendRequestsBefore).toISOString();
			let total = 0;
			for (;;) {
				const { rowCount } = await this.pool.query(
					`DELETE FROM group_dm_send_requests
					 WHERE (dm_id, sender_id, request_id) IN (
					   SELECT dm_id, sender_id, request_id FROM group_dm_send_requests
					    WHERE created_at < $1
					    LIMIT $2
					 )`,
					[cutoffIso, limit],
				);
				const deleted = Number(rowCount) || 0;
				total += deleted;
				if (deleted < limit) break;
			}
			counts.groupDmSendRequests = total;
		}
		// キーコード証明はセッションとBotトークン単位の記録。消えた
		// セッションと消えた利用者の分は残さない。利用者全体とBotの行は残す。
		if (expiredBefore == null) {
			counts.dmE2eSessionStates = 0;
		} else {
			const cutoffIso = toIsoString(expiredBefore) || new Date(expiredBefore).toISOString();
			let total = 0;
			for (;;) {
				const { rowCount } = await this.pool.query(
					`DELETE FROM dm_e2e_session_state
					  WHERE (user_id, session_hash) IN (
					    SELECT s.user_id, s.session_hash FROM dm_e2e_session_state s
					     WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = s.user_id)
					        OR (s.session_hash <> '' AND s.session_hash NOT LIKE 'bot:%' AND NOT EXISTS (
					              SELECT 1 FROM sessions sess
					               WHERE sess.user_id = s.user_id
					                 AND sess.token = s.session_hash
					                 AND sess.expires_at > $1))
					     LIMIT $2
					  )`,
					[cutoffIso, limit],
				);
				const deleted = Number(rowCount) || 0;
				total += deleted;
				if (deleted < limit) break;
			}
			counts.dmE2eSessionStates = total;
		}
		// 却下通知の記録は、対象ノートが消えた分だけ残さない。
		{
			let total = 0;
			for (;;) {
				const { rowCount } = await this.pool.query(
					`DELETE FROM reputation_notice_claims
					  WHERE notice_key IN (
					    SELECT notice_key FROM reputation_notice_claims
					     WHERE notice_key ~ '^note-rejected:[0-9]+$'
					       AND NOT EXISTS (
					             SELECT 1 FROM community_notes n
					              WHERE n.id::bigint = substring(notice_key from 15)::bigint)
					     LIMIT $1
					  )`,
					[limit],
				);
				const deleted = Number(rowCount) || 0;
				total += deleted;
				if (deleted < limit) break;
			}
			counts.reputationNoticeClaims = total;
		}
		return counts;
	}

	async createSpaceMessage(messageData) {
		const { rows } = await this.pool.query(
			`INSERT INTO space_messages (space_id, channel_id, user_id, content, created_at)
			 VALUES ($1, $2, $3, $4, $5) RETURNING *`,
			[
				String(messageData.spaceId ?? messageData.space_id),
				String(messageData.channelId ?? messageData.channel_id),
				Number(messageData.userId ?? messageData.user_id),
				String(messageData.content || ''),
				messageData.createdAt ? toIsoString(messageData.createdAt) : new Date().toISOString(),
			],
		);
		return normalizeSpaceMessageRow(rows[0] || null);
	}

	async listSpaceMessages(channelId, { limit = 50, beforeId = null } = {}) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 100));
		const values = [String(channelId), safeLimit];
		let beforeClause = '';
		if (beforeId != null && Number.isFinite(Number(beforeId))) {
			values.push(Number(beforeId));
			beforeClause = `AND id < $${values.length}`;
		}
		const { rows } = await this.pool.query(
			`SELECT * FROM space_messages WHERE channel_id = $1 ${beforeClause}
			 ORDER BY id DESC LIMIT $2`,
			values,
		);
		return rows.map(normalizeSpaceMessageRow);
	}

	async getSpaceMessageById(messageId) {
		const { rows } = await this.pool.query('SELECT * FROM space_messages WHERE id = $1 LIMIT 1', [Number(messageId)]);
		return normalizeSpaceMessageRow(rows[0] || null);
	}

	async deleteSpaceMessage(messageId) {
		const { rowCount } = await this.pool.query('DELETE FROM space_messages WHERE id = $1', [Number(messageId)]);
		return Number(rowCount) > 0;
	}

	async createPost(postData) {
		const now = postData.createdAt ? toIsoString(postData.createdAt) : new Date().toISOString();
		const viewContent = postData.viewContent != null
			? String(postData.viewContent)
			: (postData.view_content != null ? String(postData.view_content) : extractViewContent(postData.content || ''));
		const replyControl = String(postData.replyControl ?? postData.reply_control ?? 'everyone');
		const hasExplicitId = postData.id != null && Number.isSafeInteger(Number(postData.id)) && Number(postData.id) > 0;
		// 主要語を生成済みの投稿は現行の定義の版、それ以外は未生成として記録する。
		const extractionVersion = Math.max(0, Math.trunc(Number(
			postData.extractionVersion ?? postData.extraction_version ?? (postData.tagsGeneratedAt ? EXTRACTION_VERSION : 0),
		)) || 0);
		const scheduledOrigin = normalizeScheduledOrigin(postData.scheduledOrigin ?? postData.scheduled_origin);

		const values = [
			Number(postData.userId),
			String(postData.content || ''),
			viewContent,
			postData.attachments ? JSON.stringify(postData.attachments) : null,
			Boolean(postData.mask),
			Boolean(postData.lock),
			Boolean(postData.announcement),
			(postData.replyTo ?? postData.reply_to ?? postData.reply_id) ? Number(postData.replyTo ?? postData.reply_to ?? postData.reply_id) : null,
			(postData.repostTo ?? postData.repost_to ?? postData.repost_id) ? Number(postData.repostTo ?? postData.repost_to ?? postData.repost_id) : null,
			JSON.stringify(normalizePostTags(postData.tags)),
			postData.tagsGeneratedAt ? toIsoString(postData.tagsGeneratedAt) : null,
			postData.groupId ?? postData.group_id ?? null,
			Boolean(postData.groupAnnouncement ?? postData.group_announcement),
			replyControl,
			now,
			postData.scheduledAt ?? null,
			(postData.maskReason ?? postData.mask_reason) ? String(postData.maskReason ?? postData.mask_reason) : null,
			postData.language ? String(postData.language) : null,
			JSON.stringify(normalizePostGenres(postData.genres)),
			extractionVersion,
			scheduledOrigin ? JSON.stringify(scheduledOrigin) : null,
		];

		const insertQuery = hasExplicitId
			? `INSERT INTO posts (id, user_id, content, view_content, attachments, mask, lock, announcement, reply_to, repost_to, tags, tags_generated_at, group_id, group_announcement, reply_control, created_at, scheduled_at, mask_reason, language, genres, extraction_version, scheduled_origin)
			   VALUES ($22, $1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20, $21::jsonb)
			   RETURNING *`
			: `INSERT INTO posts (user_id, content, view_content, attachments, mask, lock, announcement, reply_to, repost_to, tags, tags_generated_at, group_id, group_announcement, reply_control, created_at, scheduled_at, mask_reason, language, genres, extraction_version, scheduled_origin)
			   VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20, $21::jsonb)
			   RETURNING *`;

		if (hasExplicitId) {
			values.push(Number(postData.id));
		}

		const createdPost = await this._withTransaction(async (client) => {
			const { rows } = await client.query(insertQuery, values);
			const post = normalizePostRow(rows[0] || null);
			if (post) {
				const isScheduled = Boolean(post.scheduledAt ?? post.scheduled_at);
				if (!isScheduled) {
					await this.enqueuePostEvent(
						'post.created',
						{ postId: Number(post.id), userId: Number(post.userId) },
						{ postId: Number(post.id), client },
					);
					// reply/repost カウント更新は公開時だけ行う。
					await Promise.all([
						post.replyTo
							? client.query('UPDATE posts SET reply_count = reply_count + 1 WHERE id = $1', [Number(post.replyTo)])
							: null,
						post.repostTo
							? client.query('UPDATE posts SET repost_count = repost_count + 1 WHERE id = $1', [Number(post.repostTo)])
							: null,
					].filter(Boolean));
				}
				if (!isScheduled && post.replyTo) {
					const parentId = Number(post.replyTo);
					const cachedParent = this._getPostCache()?.get(parentId);
					if (cachedParent) {
						const replyCount = (Number(cachedParent.reply_count ?? cachedParent.replyCount) || 0) + 1;
						this._getPostCache()?.set(parentId, {
							...cachedParent,
							reply_count: replyCount,
							replyCount,
						});
					}
					const cachedMetrics = this._getPostMetricsCache()?.get(parentId);
					if (cachedMetrics) {
						this._updateCachedPostMetrics(parentId, {
							reply_count: (Number(cachedMetrics.reply_count) || 0) + 1,
						});
					}
				}
				if (!isScheduled && post.repostTo) {
					const parentId = Number(post.repostTo);
					const cachedParent = this._getPostCache()?.get(parentId);
					if (cachedParent) {
						const repostCount = (Number(cachedParent.repost_count ?? cachedParent.repostCount) || 0) + 1;
						this._getPostCache()?.set(parentId, {
							...cachedParent,
							repost_count: repostCount,
							repostCount,
						});
					}
					const cachedMetrics = this._getPostMetricsCache()?.get(parentId);
					if (cachedMetrics) {
						this._updateCachedPostMetrics(parentId, {
							repost_count: (Number(cachedMetrics.repost_count) || 0) + 1,
						});
					}
				}
				this._getPostCache()?.set(post.id, post);
			}
			return post;
		});
		if (createdPost?.userId) {
			this._invalidateProfileStatsCache(createdPost.userId);
			this._invalidateNewReward(createdPost);
		}
		return createdPost;
	}

	async processPostCreatedEvent(event) {
		const postId = Number(event?.post_id ?? event?.payload?.postId);
		if (!Number.isSafeInteger(postId) || postId <= 0) return;
		const post = await this.getPostById(postId);
		if (!post) return;
		// 単発の UPDATE なので専用クライアントを確保せずプールに任せる。
		await this._adjustUserKeywordAffinitiesForTags(this.pool, post.userId, post.tags, 1);
		await this._adjustUserGenreAffinitiesForGenres(this.pool, post.userId, post.genres, 1);
	}

	// 親和度を現在の投稿・いいね・スター・「興味なし」から再導出して置き換える。
	// 集計は SQL 側で行い、投稿や反応をメモリに載せない。
	// 加算規則は通常経路と同一で、削除済み投稿への反応や消えた投稿の分は残らない。
	async recomputeUserAffinities({ dryRun = false } = {}) {
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');
			await client.query(
				'CREATE TEMP TABLE _affinity_contrib (kind text, user_id int, key text, delta numeric, at timestamptz) ON COMMIT DROP',
			);
			const postTagKeys = `SELECT DISTINCT p.id, p.user_id, t AS key, p.created_at AS at
				FROM posts p, jsonb_array_elements_text(COALESCE(p.tags, '[]'::jsonb)) t`;
			const postGenreKeys = `SELECT DISTINCT id, user_id, key, at FROM (
					SELECT p.id, p.user_id, g->>'id' AS key, p.created_at AS at
					FROM posts p, jsonb_array_elements(COALESCE(p.genres, '[]'::jsonb)) g
					WHERE g->>'id' IS NOT NULL
					UNION ALL
					SELECT p.id, p.user_id, (g->>'id') || '/' || (m->>'id') AS key, p.created_at AS at
					FROM posts p, jsonb_array_elements(COALESCE(p.genres, '[]'::jsonb)) g,
						jsonb_array_elements(COALESCE(g->'minis', '[]'::jsonb)) m
					WHERE g->>'id' IS NOT NULL AND m->>'id' IS NOT NULL
				) genre_keys`;
			// 投稿ごとのキーは一度だけ展開して使い回す。
			await client.query(
				'CREATE TEMP TABLE _post_keys (post_id bigint, author_id int, kind text, key text, at timestamptz) ON COMMIT DROP',
			);
			await client.query(
				`INSERT INTO _post_keys (post_id, author_id, kind, key, at)
				 SELECT id, user_id, 'keyword', key, at FROM (${postTagKeys}) tag_keys`,
			);
			await client.query(
				`INSERT INTO _post_keys (post_id, author_id, kind, key, at)
				 SELECT id, user_id, 'genre', key, at FROM (${postGenreKeys}) genre_key_rows`,
			);
			await client.query('CREATE INDEX _post_keys_post_id_idx ON _post_keys (post_id)');
			await client.query(
				`INSERT INTO _affinity_contrib (kind, user_id, key, delta, at)
				 SELECT kind, author_id, key, COUNT(*)::numeric, MAX(at) FROM _post_keys GROUP BY kind, author_id, key`,
			);
			const insertContrib = async (kind, sourceSql, deltaExpr) => {
				await client.query(
					`INSERT INTO _affinity_contrib (kind, user_id, key, delta, at)
					 SELECT $1, s.user_id, k.key, ${deltaExpr}, MAX(s.at)
					 FROM _post_keys k JOIN (${sourceSql}) s ON s.post_id = k.post_id
					 WHERE k.kind = $1
					 GROUP BY s.user_id, k.key`,
					[kind],
				);
			};
			await insertContrib('keyword', 'SELECT post_id, user_id, created_at AS at FROM likes', 'COUNT(*)::numeric');
			await insertContrib('genre', 'SELECT post_id, user_id, created_at AS at FROM likes', 'COUNT(*)::numeric');
			await insertContrib('keyword', 'SELECT post_id, user_id, created_at AS at FROM stars', '(3 * COUNT(*))::numeric');
			await insertContrib('genre', 'SELECT post_id, user_id, created_at AS at FROM stars', '(3 * COUNT(*))::numeric');
			await insertContrib('keyword', "SELECT post_id, user_id, created_at AS at FROM post_feedback WHERE kind = 'not_interested'", '(-15 * COUNT(*))::numeric');
			await insertContrib('genre', "SELECT post_id, user_id, created_at AS at FROM post_feedback WHERE kind = 'not_interested'", '(-15 * COUNT(*))::numeric');

			// タグが無い投稿への「興味なし」は通常経路と同じく本文から抽出する（対象は少数）。
			const { rows: taglessFeedback } = await client.query(
				`SELECT pf.user_id, pf.created_at, p.view_content, p.content, p.genres
				 FROM post_feedback pf JOIN posts p ON p.id = pf.post_id
				 WHERE pf.kind = 'not_interested'
				   AND jsonb_array_length(COALESCE(p.tags, '[]'::jsonb)) = 0`,
			);
			for (const row of taglessFeedback) {
				const extracted = normalizeAffinityTags(await extractPostKeywords(row.view_content || row.content || ''));
				for (const tag of extracted) {
					await client.query(
						"INSERT INTO _affinity_contrib (kind, user_id, key, delta, at) VALUES ('keyword', $1, $2, -15, $3)",
						[Number(row.user_id), tag, row.created_at],
					);
				}
				for (const key of genreAffinityKeys(row.genres)) {
					await client.query(
						"INSERT INTO _affinity_contrib (kind, user_id, key, delta, at) VALUES ('genre', $1, $2, -15, $3)",
						[Number(row.user_id), key, row.created_at],
					);
				}
			}

			await client.query(
				`CREATE TEMP TABLE _affinity_derived (kind text, user_id int, key text, score numeric, updated_at timestamptz) ON COMMIT DROP`,
			);
			await client.query(
				`INSERT INTO _affinity_derived
				 SELECT kind, user_id, key, SUM(delta), MAX(at) FROM _affinity_contrib
				 GROUP BY kind, user_id, key HAVING SUM(delta) > 0`,
			);

			const diffFor = async (table, keyColumn, kind) => {
				const { rows } = await client.query(
					`SELECT
						(SELECT COUNT(*)::int FROM ${table}) AS rows_before,
						(SELECT COUNT(*)::int FROM _affinity_derived WHERE kind = $1) AS rows_after,
						(SELECT COUNT(*)::int FROM _affinity_derived d WHERE d.kind = $1
							AND NOT EXISTS (SELECT 1 FROM ${table} c WHERE c.user_id = d.user_id AND c.${keyColumn} = d.key)) AS added,
						(SELECT COUNT(*)::int FROM ${table} c WHERE NOT EXISTS
							(SELECT 1 FROM _affinity_derived d WHERE d.kind = $1 AND d.user_id = c.user_id AND d.key = c.${keyColumn})) AS removed,
						(SELECT COUNT(*)::int FROM _affinity_derived d JOIN ${table} c
							ON c.user_id = d.user_id AND c.${keyColumn} = d.key WHERE d.kind = $1 AND c.score <> d.score) AS changed,
						(SELECT COALESCE(MAX(score), 0) FROM ${table}) AS max_before,
						(SELECT COALESCE(MAX(score), 0) FROM _affinity_derived WHERE kind = $1) AS max_after`,
					[kind],
				);
				const row = rows[0];
				return {
					rowsBefore: row.rows_before,
					rowsAfter: row.rows_after,
					added: row.added,
					removed: row.removed,
					changed: row.changed,
					maxScoreBefore: Number(row.max_before) || 0,
					maxScoreAfter: Number(row.max_after) || 0,
				};
			};
			const summary = {
				dryRun: Boolean(dryRun),
				keyword: await diffFor('user_keyword_affinities', 'keyword', 'keyword'),
				genre: await diffFor('user_genre_affinities', 'genre', 'genre'),
			};

			if (dryRun) {
				await client.query('ROLLBACK');
				return summary;
			}
			await client.query('DELETE FROM user_keyword_affinities');
			await client.query(
				`INSERT INTO user_keyword_affinities (user_id, keyword, score, updated_at)
				 SELECT user_id, key, score, COALESCE(updated_at, NOW()) FROM _affinity_derived WHERE kind = 'keyword'`,
			);
			await client.query('DELETE FROM user_genre_affinities');
			await client.query(
				`INSERT INTO user_genre_affinities (user_id, genre, score, updated_at)
				 SELECT user_id, key, score, COALESCE(updated_at, NOW()) FROM _affinity_derived WHERE kind = 'genre'`,
			);
			await client.query('COMMIT');
			this._affinityCache?.clear();
			this._genreAffinityCache?.clear();
			return summary;
		} catch (error) {
			try { await client.query('ROLLBACK'); } catch (_) { /* 接続側の失敗時は無視する */ }
			throw error;
		} finally {
			client.release();
		}
	}

	async enqueuePostEvent(eventType, payload, { postId = null, availableAt = null, client = null } = {}) {
		const executor = client || this.pool;
		const result = await executor.query(
			`INSERT INTO post_events (event_type, post_id, payload, available_at)
			 VALUES ($1, $2, $3::jsonb, COALESCE($4, NOW()))
			 RETURNING *`,
			[String(eventType), postId == null ? null : Number(postId), JSON.stringify(payload || {}), availableAt],
		);
		return result.rows[0] || null;
	}

	async claimPostEvents(limit = 50, workerId = null) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
		return this._withTransaction(async (client) => {
			const { rows } = await client.query(
				`WITH candidates AS (
					SELECT id FROM post_events
					WHERE (status = 'pending' AND available_at <= NOW())
					   OR (status = 'processing' AND locked_at < NOW() - INTERVAL '60 seconds')
					ORDER BY available_at ASC, id ASC
					FOR UPDATE SKIP LOCKED
					LIMIT $1
				)
				UPDATE post_events e
				SET status = 'processing', attempts = e.attempts + 1,
				    locked_at = NOW(), worker_id = $2
				FROM candidates c
				WHERE e.id = c.id
				RETURNING e.*`,
				[safeLimit, workerId == null ? null : String(workerId)],
			);
			return rows;
		});
	}

	async completePostEvent(eventId) {
		// post_events の ID は 2^53 を超えることがあるため、Number を経由すると
		// 別 ID に化けて更新が永久に届かなくなる。文字列のまま渡す。
		const id = String(eventId ?? '');
		if (!/^\d+$/.test(id)) return false;
		const result = await this.pool.query(
			`UPDATE post_events
			 SET status = 'completed', locked_at = NULL, processed_at = NOW(), last_error = NULL
			 WHERE id = $1 AND status = 'processing'`,
			[id],
		);
		return result.rowCount > 0;
	}

	async failPostEvent(eventId, error, retryAt = null) {
		const id = String(eventId ?? '');
		if (!/^\d+$/.test(id)) return false;
		const result = await this.pool.query(
			`UPDATE post_events
			 SET status = CASE WHEN $2::timestamptz IS NULL THEN 'failed' ELSE 'pending' END,
			     available_at = COALESCE($2::timestamptz, available_at), locked_at = NULL,
			     last_error = LEFT($3, 2000)
			 WHERE id = $1 AND status = 'processing'`,
			[id, toIsoString(retryAt), String(error?.message || error || 'Unknown error')],
		);
		return result.rowCount > 0;
	}

	_getPostCache() {
		if (!this._postCache) {
			const cacheCfg = appConfig.cache || {};
			if (cacheCfg.postCacheEnabled !== false) {
				this._postCache = new MemoryBoundedCache({
					maxSize: cacheCfg.postCacheMaxSize || 1000,
					ttlMs: cacheCfg.postCacheTtlMs || 1800000,
					maxHeapMb: cacheCfg.memoryCacheMaxHeapMb || 0,
				});
			}
		}
		return this._postCache;
	}

	_getPostMetricsCache() {
		if (!this._postMetricsCache) {
			this._postMetricsCache = new MemoryBoundedCache({
				maxSize: 4000,
				ttlMs: 3600000,
				maxHeapMb: appConfig.cache?.memoryCacheMaxHeapMb || 0,
			});
		}
		return this._postMetricsCache;
	}

	_getPostReactionCache() {
		if (!this._postReactionCache) {
			this._postReactionCache = new MemoryBoundedCache({
				maxSize: 8000,
				ttlMs: 3600000,
				maxHeapMb: appConfig.cache?.memoryCacheMaxHeapMb || 0,
			});
		}
		return this._postReactionCache;
	}

	_updateCachedPostMetrics(postId, metrics) {
		const cache = this._getPostMetricsCache();
		const normalizedPostId = Number(postId);
		if (!Number.isSafeInteger(normalizedPostId) || !cache) return;
		const cached = cache.get(normalizedPostId);
		if (!cached) return;
		cache.set(normalizedPostId, { ...cached, ...metrics, post_id: normalizedPostId });
	}

	_updateCachedPostReaction(postId, userId, type, active) {
		const cache = this._getPostMetricsCache();
		const normalizedPostId = Number(postId);
		const normalizedUserId = Number(userId);
		if (!Number.isSafeInteger(normalizedPostId) || !Number.isSafeInteger(normalizedUserId)) return;
		const reactionCache = this._getPostReactionCache();
		const reactionKey = `${normalizedPostId}:${normalizedUserId}`;
		const reaction = reactionCache?.get(reactionKey);
		if (reaction) {
			reactionCache.set(reactionKey, {
				liked: type === 'star' ? reaction.liked : Boolean(active),
				starred: type === 'star' ? Boolean(active) : reaction.starred,
			});
		}
		const cached = cache?.get(normalizedPostId);
		if (!cached || !cached.reactionStateReady) return;
		const key = type === 'star' ? 'starredBy' : 'likedBy';
		const users = new Set(cached[key] || []);
		if (active) users.add(normalizedUserId);
		else users.delete(normalizedUserId);
		cache.set(normalizedPostId, { ...cached, [key]: [...users] });
	}

	_postArchiveStore() {
		if (!this._postBodyArchiveStore) {
			this._postBodyArchiveStore = new PostBodyArchiveStore(this.pool);
		}
		return this._postBodyArchiveStore;
	}

	_postArchiveReadMode() {
		const mode = appConfig.postArchive?.readMode;
		return mode === 'shadow' || mode === 'archive' ? mode : 'off';
	}

	_postArchiveActive() {
		return Boolean(appConfig.postArchive?.enabled) || this._postArchiveReadMode() !== 'off';
	}

	// 全文の行に対して、アーカイブ側の本文系を影で照合する（shadow）か差し替える（archive）。
	// アーカイブが無い・壊れている行は PostgreSQL 側の値のまま返す。
	async _applyPostBodyArchive(rows) {
		const mode = this._postArchiveReadMode();
		if (mode === 'off' || this._postArchiveUnavailable || !Array.isArray(rows) || rows.length === 0) {
			return rows;
		}
		const targets = rows.filter((row) => row && row.id != null && row.content !== undefined);
		if (targets.length === 0) return rows;
		let bodies;
		try {
			bodies = await this._postArchiveStore().getMany(targets.map((row) => row.id));
		} catch (error) {
			if (error?.code === '42P01') this._postArchiveUnavailable = true;
			console.warn('[post-archive] read failed, using PostgreSQL body:', error.message);
			return rows;
		}
		for (const row of targets) {
			const body = bodies.get(Number(row.id));
			if (!body) continue;
			if (mode === 'archive') {
				row.content = body.content;
				row.tags = body.tags;
				row.genres = body.genres;
				row.attachments = body.attachments;
				delete row.view_content;
				delete row.viewContent;
				this.postArchiveStats.archiveServed += 1;
			} else {
				this.postArchiveStats.shadowChecks += 1;
				const matches = body.content === (row.content || '')
					&& JSON.stringify(body.tags ?? null) === JSON.stringify(row.tags ?? null)
					&& JSON.stringify(body.genres ?? null) === JSON.stringify(row.genres ?? null)
					&& JSON.stringify(body.attachments ?? null) === JSON.stringify(row.attachments ?? null)
					&& (row.view_content == null || extractViewContent(body.content) === row.view_content);
				if (!matches) {
					this.postArchiveStats.shadowMismatches += 1;
					if (this.postArchiveStats.shadowMismatches <= 5) {
						console.warn(`[post-archive] shadow mismatch on post ${row.id}`);
					}
				}
			}
		}
		return rows;
	}

	// 本文が変わったポストのアーカイブ側を消す。アーカイブの表が無い DB では何もしない。
	async _invalidatePostBodyArchive(client, postId) {
		if (this._postArchiveUnavailable) return;
		try {
			await this._postArchiveStore().delete(client, postId);
		} catch (error) {
			if (error?.code === '42P01') {
				this._postArchiveUnavailable = true;
				return;
			}
			throw error;
		}
	}

	// 期限を過ぎたポストの本文系をアーカイブへ複製する。PostgreSQL 側は消さない。
	// バッチ全体を1トランザクションにすると、1件の決定的な失敗で全体が巻き戻り、
	// 同じ先頭バッチが毎回再試行されて後続が進まなくなる。ブロック単位の
	// トランザクションで進め、失敗したブロックは行単位に分けて、
	// 失敗した行だけ保持期限で後回しにする。
	async archiveColdPostBodies({ limit = null, coldAfterDays = null } = {}) {
		const cfg = appConfig.postArchive || {};
		const days = Math.max(1, Math.trunc(Number(coldAfterDays ?? cfg.coldAfterDays)) || 30);
		const batch = Math.min(5000, Math.max(1, Math.trunc(Number(limit ?? cfg.batchSize)) || 500));
		if (this._postArchiveUnavailable) return { archived: 0, candidates: 0, failed: 0 };
		const candidateSql = `
					 WHERE p.created_at < NOW() - ($1 || ' days')::interval
					   AND p.scheduled_at IS NULL
					   AND (p.archive_hold_until IS NULL OR p.archive_hold_until <= NOW())
					   AND NOT EXISTS (SELECT 1 FROM post_body_archive a WHERE a.post_id = p.id)`;
		let rows;
		try {
			({ rows } = await this.pool.query(
				`SELECT p.id, p.content, p.tags, p.genres, p.attachments
				 FROM posts p
				 ${candidateSql}
				 ORDER BY p.id ASC
				 LIMIT $2`,
				[String(days), batch],
			));
		} catch (error) {
			if (error?.code === '42P01') {
				this._postArchiveUnavailable = true;
				return { archived: 0, candidates: 0, failed: 0 };
			}
			throw error;
		}
		// 対象行をロックして現在の本文を読み直してから保存する。編集で保持期限が
		// 付いた行やアーカイブ済みの行は、この時点で対象から外れる。
		const archiveRows = async (targets) => this._withTransaction(async (client) => {
			const { rows: locked } = await client.query(
				`SELECT p.id, p.content, p.tags, p.genres, p.attachments
				 FROM posts p
				 ${candidateSql}
				   AND p.id = ANY($2::int[])
				 ORDER BY p.id ASC
				 FOR UPDATE OF p`,
				[String(days), targets.map((row) => Number(row.id))],
			);
			let storedTotal = 0;
			for (let offset = 0; offset < locked.length; offset += BLOCK_MAX_POSTS) {
				const { stored } = await this._postArchiveStore()
					.putBatch(client, locked.slice(offset, offset + BLOCK_MAX_POSTS));
				storedTotal += stored;
			}
			return storedTotal;
		});
		let archived = 0;
		let failed = 0;
		for (let offset = 0; offset < rows.length; offset += BLOCK_MAX_POSTS) {
			const block = rows.slice(offset, offset + BLOCK_MAX_POSTS);
			try {
				archived += await archiveRows(block);
				continue;
			} catch (error) {
				if (error?.code === '42P01') {
					this._postArchiveUnavailable = true;
					return { archived, candidates: rows.length, failed };
				}
			}
			for (const row of block) {
				try {
					archived += await archiveRows([row]);
				} catch (error) {
					if (error?.code === '42P01') {
						this._postArchiveUnavailable = true;
						return { archived, candidates: rows.length, failed };
					}
					failed += 1;
					console.warn(`[post-archive] failed to archive post ${row.id}, deferring:`, error.message);
					try {
						await this.pool.query(
							`UPDATE posts SET archive_hold_until = NOW() + ($1 || ' hours')::interval WHERE id = $2`,
							[String(POST_ARCHIVE_FAILURE_HOLD_HOURS), Number(row.id)],
						);
					} catch (holdError) {
						console.warn(`[post-archive] failed to defer post ${row.id}:`, holdError.message);
					}
				}
			}
		}
		return { archived, candidates: rows.length, failed };
	}

	async withRecommendationPosts(ids, consume, { lock = false, generation } = {}) {
		const query = `SELECT p.id, p.content, p.lock, p.age_rating, p.mask, p.group_id, p.scheduled_at,
			p.reply_to, p.repost_to, p.user_id, p.created_at, u.settings, u.shadow, u."freeze", u.account_operation,
			u.auth_provider, f.revision AS feature_revision, f.feature
			FROM posts p JOIN users u ON u.id = p.user_id
			LEFT JOIN post_recommendation_features f ON f.post_id = p.id AND f.generation = $2
				AND f.expires_at > now() WHERE p.id = ANY($1::int[])`;
		const read = async (client, suffix, store) => {
			const { rows } = await client.query(query + suffix, [ids, generation]);
			return consume(rows.map(row => ({
				post: row,
				author: {
					settings: row.settings, shadow: row.shadow, freeze: row.freeze,
					account_operation: row.account_operation, auth_provider: row.auth_provider,
				},
				stored: row.feature_revision != null ? { revision: row.feature_revision, feature: row.feature } : null,
			})), store);
		};
		if (!lock) return read(this.pool, '');
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');
			await client.query("SET LOCAL lock_timeout = '250ms'");
			const store = async (entries, ttl, capacity) => {
				if (!entries.length) return;
				await client.query(`
					INSERT INTO post_recommendation_features (post_id, generation, revision, feature, expires_at)
					SELECT id, $2, revision, feature, clock_timestamp() + $3 * INTERVAL '1 millisecond'
					FROM jsonb_to_recordset($1::jsonb) AS entry(id integer, revision text, feature jsonb)
					ON CONFLICT (post_id) DO UPDATE SET generation = EXCLUDED.generation, revision = EXCLUDED.revision,
						feature = EXCLUDED.feature, expires_at = EXCLUDED.expires_at`, [JSON.stringify(entries), generation, ttl]);
				await client.query(`
					DELETE FROM post_recommendation_features WHERE post_id IN (
						SELECT post_id FROM post_recommendation_features
						WHERE expires_at <= clock_timestamp() OR (expires_at, post_id) <= (
							SELECT expires_at, post_id FROM post_recommendation_features
							ORDER BY expires_at DESC, post_id DESC OFFSET $1 LIMIT 1
						) FOR UPDATE SKIP LOCKED
					)`, [capacity]);
			};
			const result = await read(client, ' ORDER BY p.id FOR NO KEY UPDATE OF p NOWAIT FOR SHARE OF u NOWAIT', store);
			await client.query('COMMIT');
			return result;
		} catch (error) {
			await client.query('ROLLBACK');
			throw error;
		} finally {
			client.release();
		}
	}

	async getPostById(id) {
		if (id == null) return null;
		const postId = Number(id);
		if (!Number.isSafeInteger(postId) || postId <= 0) return null;

		const cache = this._getPostCache();
		const cached = cache?.get(postId);
		if (cached) return cached;

		const { rows } = await this.pool.query(
			`SELECT ${postRowColumns('p')}, u.id AS author_id, u.name AS author_name, u.scid AS author_scid, u.handle AS author_handle, u.handle_id AS author_handle_id, u.icon_data AS author_icon_data, u.bio AS author_bio, u.header_image AS author_header_image, u.verify AS author_verify, u.admin AS author_admin, u.settings AS author_settings, u.reward_badges AS author_reward_badges, u.block AS author_block, u.created_at AS author_created_at, u.shadow AS author_shadow
			 FROM posts p
			 LEFT JOIN users u ON u.id = p.user_id
			 WHERE p.id = $1`,
			[postId],
		);
		await this._applyPostBodyArchive(rows);
		const post = normalizePostRow(rows[0] || null);
		if (post) {
			cache?.set(postId, post);
		}
		return post;
	}

	async findDesignatedImageCustody(key) {
		const { rows } = await this.pool.query(
			`SELECT 'group' AS kind, id::text, owner_id, visibility, NULL::int[] AS member, NULL::jsonb AS unread
			 FROM groups WHERE deleted_at IS NULL AND (
			   (icon_custody_key = $1 AND icon_data = $1) OR
			   (header_custody_key = $1 AND header_image = $1)
			 )
			 UNION ALL
			 SELECT 'dm', id::text, host_id, NULL::text, member, unread FROM group_dms
			 WHERE icon_custody_key = $1 AND icon_data = $1`,
			[key],
		);
		return {
			groups: rows.filter(row => row.kind === 'group').map(row => ({
				id: row.id, ownerId: row.owner_id, visibility: row.visibility,
			})),
			groupDms: rows.filter(row => row.kind === 'dm').map(row => ({
				member: row.member,
				accepted: Object.hasOwn(row.unread || {}, '_accepted') ? row.unread._accepted : row.member,
				authorIds: [row.owner_id],
			})),
		};
	}

	async hasDesignatedImageCustody(keys) {
		const { rows } = await this.pool.query(
			`SELECT EXISTS (
				SELECT FROM groups WHERE deleted_at IS NULL AND (
					(icon_custody_key = ANY($1::text[]) AND icon_data = icon_custody_key) OR
					(header_custody_key = ANY($1::text[]) AND header_image = header_custody_key)
				)
				UNION ALL
				SELECT FROM group_dms WHERE icon_custody_key = ANY($1::text[]) AND icon_data = icon_custody_key
			) AS held`,
			[keys],
		);
		return rows[0]?.held === true;
	}

	async findAttachmentReferences(storageKey, { includePosts = true, includeDms = true, includeGroups = false } = {}) {
		const key = String(storageKey || '');
		if (!key) return { posts: [], groupDms: [], groups: [] };
		const isIndexedAssetKey = /^attachments\/[0-9]+\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key);
		const patterns = [JSON.stringify([{ key }]), JSON.stringify([{ id: key }])];
		let posts = [];
		if (includePosts) {
			const { rows } = isIndexedAssetKey
				? await this.pool.query(
					`SELECT ${postRowColumns('p')} FROM posts p
					 WHERE p.attachments IS NOT NULL AND ny_attachment_keys(p.attachments) @> ARRAY[$1::text]
					 LIMIT 10`,
					[key],
				)
				: await this.pool.query(
					`SELECT ${postRowColumns('p')} FROM posts p
					 WHERE p.attachments @> $1::jsonb OR p.attachments @> $2::jsonb
					 LIMIT 10`,
					patterns,
				);
			posts = rows.map((row) => normalizePostRow(row)).filter(Boolean);
		}
		let groups = [];
		if (includeGroups) {
			const { rows } = await this.pool.query(
				`SELECT id, owner_id, visibility, deleted_at FROM groups
				 WHERE icon_data = $1 OR header_image = $1 LIMIT 10`,
				[key],
			);
			groups = rows.map(({ id, owner_id, visibility, deleted_at }) => ({ id, ownerId: owner_id, visibility, deletedAt: deleted_at }));
		}
		if (!includeDms) return { posts, groupDms: [], groups };
		const usesMessageTable = await this._groupDmMessagesTableReady(this.pool);
		const { rows } = usesMessageTable && isIndexedAssetKey
			? await this.pool.query(
				`SELECT g.id, g.member, g.unread, matches.author_ids
				 FROM (
				   SELECT m.dm_id, array_agg(DISTINCT m.body->>'userid') FILTER (
				     WHERE COALESCE(m.body->>'deleted', 'false') NOT IN ('true','1')
				       AND NULLIF(m.body->>'deleted_at', '') IS NULL
				   ) AS author_ids
				   FROM group_dm_messages m
				   WHERE m.body ? 'attachments' AND ny_attachment_keys(m.body->'attachments') @> ARRAY[$1::text]
				   GROUP BY m.dm_id
				   LIMIT 10
				 ) matches
				 JOIN group_dms g ON g.id = matches.dm_id`,
				[key],
			)
			: usesMessageTable
				? await this.pool.query(
					`SELECT g.id, g.member, g.unread, matches.author_ids FROM group_dms g
					 CROSS JOIN LATERAL (
					   SELECT COUNT(*) AS hits, array_agg(DISTINCT m.body->>'userid') FILTER (
					     WHERE COALESCE(m.body->>'deleted', 'false') NOT IN ('true','1')
					       AND NULLIF(m.body->>'deleted_at', '') IS NULL
					   ) AS author_ids
					   FROM group_dm_messages m
					   WHERE (m.body->'attachments' @> $1::jsonb OR m.body->'attachments' @> $2::jsonb)
					     AND m.dm_id = g.id
					 ) matches
					 WHERE matches.hits > 0
					 LIMIT 10`,
					patterns,
				)
				: await this.pool.query(
					`SELECT g.id, g.member, g.unread, matches.author_ids FROM group_dms g
					 CROSS JOIN LATERAL (
					   SELECT COUNT(*) AS hits, array_agg(DISTINCT m.body->>'userid') FILTER (
					     WHERE COALESCE(m.body->>'deleted', 'false') NOT IN ('true','1')
					       AND NULLIF(m.body->>'deleted_at', '') IS NULL
					   ) AS author_ids
					   FROM jsonb_array_elements(CASE WHEN jsonb_typeof(g.post) = 'array' THEN g.post ELSE '[]'::jsonb END) m(body)
					   WHERE (m.body->'attachments' @> $1::jsonb OR m.body->'attachments' @> $2::jsonb)
					 ) matches
					 WHERE matches.hits > 0
					 LIMIT 10`,
					patterns,
				);
		const groupDms = rows.map((row) => {
			const member = parseJsonSafe(row.member, []);
			const memberList = Array.isArray(member) ? member.map(Number).filter(Number.isInteger) : [];
			const unread = parseJsonSafe(row.unread, {});
			return {
				id: String(row.id),
				member: memberList,
				accepted: Object.hasOwn(unread || {}, '_accepted')
					? (Array.isArray(unread._accepted) ? unread._accepted.map(Number).filter(Number.isInteger) : [])
					: memberList,
				authorIds: (row.author_ids || []).filter((id) => id != null).map(Number).filter(Number.isSafeInteger),
			};
		});
		return { posts, groupDms, groups };
	}

	// ID 指定でポスト本体と著者を引く。著者を結合すると、取得件数が多い場合に
	// 利用者全体を走査する結合が選ばれるため、著者は ID で分けて引く。
	// 返す行の形は結合した場合と同じ author_* 列を持つ。
	async _fetchPostRowsWithAuthors(postIds) {
		const { rows } = await this.pool.query(
			`SELECT ${postRowColumns()} FROM posts WHERE id = ANY($1::int[])`,
			[postIds],
		);
		if (rows.length === 0) return rows;
		const authorIds = [...new Set(rows.map((row) => Number(row.user_id))
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		const authorById = new Map();
		const authorCache = this._getAuthorCache();
		const userCache = this._getUserCache();
		const missingAuthorIds = [];
		for (const authorId of authorIds) {
			const cachedAuthor = authorCache?.get(authorId);
			if (cachedAuthor) {
				authorById.set(authorId, cachedAuthor);
				continue;
			}
			const cachedUser = userCache?.get(authorId);
			if (cachedUser) {
				const author = this._projectPostAuthor(cachedUser);
				authorCache?.set(authorId, author);
				authorById.set(authorId, author);
				continue;
			}
			missingAuthorIds.push(authorId);
		}
		for (let offset = 0; offset < missingAuthorIds.length; offset += 500) {
			const { rows: authorRows } = await this.pool.query(
				`SELECT id, name, scid, handle, handle_id, icon_data, bio, header_image,
				        verify, admin, settings, reward_badges, block, created_at, shadow
				 FROM users WHERE id = ANY($1::int[])`,
				[missingAuthorIds.slice(offset, offset + 500)],
			);
			for (const author of authorRows) {
				authorById.set(Number(author.id), author);
				authorCache?.set(Number(author.id), this._projectPostAuthor(author));
			}
		}
		for (const row of rows) {
			const author = authorById.get(Number(row.user_id)) || null;
			row.author_id = author?.id ?? null;
			row.author_name = author?.name ?? null;
			row.author_scid = author?.scid ?? null;
			row.author_handle = author?.handle ?? null;
			row.author_handle_id = author?.handle_id ?? null;
			row.author_icon_data = author?.icon_data ?? null;
			row.author_bio = author?.bio ?? null;
			row.author_header_image = author?.header_image ?? null;
			row.author_verify = author?.verify ?? null;
			row.author_admin = author?.admin ?? null;
			row.author_settings = author?.settings ?? null;
			row.author_reward_badges = author?.reward_badges ?? null;
			row.author_block = author?.block ?? null;
			row.author_created_at = author?.created_at ?? null;
			row.author_shadow = author?.shadow ?? null;
		}
		return rows;
	}

	async getPostsByIds(postIds) {
		const ids = [...new Set((postIds || []).map(Number).filter(Number.isSafeInteger))];
		if (ids.length === 0) return [];

		const cache = this._getPostCache();
		const postMap = new Map();
		const missingIds = [];

		for (const id of ids) {
			const cached = cache?.get(id);
			if (cached) {
				postMap.set(id, cached);
			} else {
				missingIds.push(id);
			}
		}

		for (let offset = 0; offset < missingIds.length; offset += 500) {
			const rows = await this._fetchPostRowsWithAuthors(missingIds.slice(offset, offset + 500));
			await this._applyPostBodyArchive(rows);
			for (const row of rows) {
				const post = normalizePostRow(row);
				if (post) {
					cache?.set(post.id, post);
					postMap.set(post.id, post);
				}
			}
		}

		return ids.map((id) => postMap.get(id)).filter(Boolean);
	}

	/**
	 * WITH RECURSIVE で 1 クエリで祖先ポストを全取得。
	 * 返り値は [直接の親, ..., ルートポスト] の配列。
	 * PostgreSQL・CockroachDB 両方互換。
	 */
	async getPostAncestors(postId, maxDepth = 20) {
		const rootId = Number(postId);
		if (!Number.isSafeInteger(rootId) || rootId <= 0) return [];
		const limit = Math.min(50, Math.max(1, Number(maxDepth) || 20));

		// WITH RECURSIVE: 起点を direct parent、JOIN で上方向に再帰
		// p.* に depth 計算列を含める形ではなく、depth は CTE の独立列として管理し
		// 外側 SELECT では posts の実カラムのみを取得
		const { rows } = await this.pool.query(
			`WITH RECURSIVE ancestors(post_id, anc_depth) AS (
			   SELECT reply_to, 1
			   FROM posts
			   WHERE id = $1 AND reply_to IS NOT NULL
			 UNION ALL
			   SELECT p.reply_to, a.anc_depth + 1
			   FROM posts p
			   JOIN ancestors a ON p.id = a.post_id
			   WHERE p.reply_to IS NOT NULL AND a.anc_depth < $2
			 )
			 SELECT ${postRowColumns('p')}, u.id AS author_id, u.name AS author_name, u.scid AS author_scid, u.handle AS author_handle, u.handle_id AS author_handle_id, u.icon_data AS author_icon_data, u.bio AS author_bio, u.header_image AS author_header_image, u.verify AS author_verify, u.admin AS author_admin, u.settings AS author_settings, u.reward_badges AS author_reward_badges, u.block AS author_block, u.created_at AS author_created_at, u.shadow AS author_shadow
			 FROM posts p
			 JOIN ancestors a ON p.id = a.post_id
			 LEFT JOIN users u ON u.id = p.user_id
			 ORDER BY a.anc_depth`,
			[rootId, limit],
		);
		await this._applyPostBodyArchive(rows);
		const cache = this._getPostCache();
		return rows.map((row) => {
			const post = normalizePostRow(row);
			if (post) {
				cache?.set(post.id, post);
			}
			return post;
		}).filter(Boolean);
	}

	async getPostReferencesByIds(postIds, maxDepth = 2) {
		const rootIds = [...new Set((postIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		const normalizedMaxDepth = Math.min(4, Math.max(0, Number(maxDepth) || 0));
		if (rootIds.length === 0) return [];

		const cache = this._getPostCache();
		const resolved = new Map();
		let currentIds = rootIds;
		let depth = 0;

		while (currentIds.length > 0 && depth <= normalizedMaxDepth) {
			const nextIds = new Set();
			const uncachedIds = [];

			for (const id of currentIds) {
				if (resolved.has(id)) continue;
				const cached = cache?.get(id);
				if (cached) {
					resolved.set(cached.id, cached);
					if (depth < normalizedMaxDepth) {
						if (cached.replyTo && !resolved.has(cached.replyTo)) nextIds.add(cached.replyTo);
						if (cached.repostTo && !resolved.has(cached.repostTo)) nextIds.add(cached.repostTo);
					}
				} else {
					uncachedIds.push(id);
				}
			}

			if (uncachedIds.length > 0) {
				const rows = await this._fetchPostRowsWithAuthors(uncachedIds);
				await this._applyPostBodyArchive(rows);
				for (const row of rows) {
					const post = normalizePostRow(row);
					if (post) {
						cache?.set(post.id, post);
						resolved.set(post.id, post);
						if (depth < normalizedMaxDepth) {
							if (post.replyTo && !resolved.has(post.replyTo)) nextIds.add(post.replyTo);
							if (post.repostTo && !resolved.has(post.repostTo)) nextIds.add(post.repostTo);
						}
					}
				}
			}

			currentIds = [...nextIds];
			depth += 1;
		}

		return Array.from(resolved.values());
	}

	async auditAndHealPostCounters(postId) {
		const id = Number(postId);
		if (!Number.isSafeInteger(id) || id <= 0) return null;

		return this._withTransaction(async (client) => {
			const { rows: sketchRows } = await client.query(
				'SELECT view_bitmap, reaction_bitmap, detail_bitmap FROM post_impression_sketches WHERE post_id = $1',
				[id],
			);
			const sketch = sketchRows[0] || null;
			const viewCount = sketch?.view_bitmap
				? RoaringBitmap.deserialize(sketch.view_bitmap).cardinality()
				: 0;
			const reactionCount = sketch?.reaction_bitmap
				? RoaringBitmap.deserialize(sketch.reaction_bitmap).cardinality()
				: 0;
			const detailCount = sketch?.detail_bitmap
				? RoaringBitmap.deserialize(sketch.detail_bitmap).cardinality()
				: 0;
			const { rows } = await client.query(
				`UPDATE posts
				 SET like_count = (SELECT COUNT(*)::int FROM likes WHERE post_id = $1),
				     star_count = (SELECT COUNT(*)::int FROM stars WHERE post_id = $1),
				     repost_count = (SELECT COUNT(*)::int FROM reposts WHERE post_id = $1),
				     reply_count = (SELECT COUNT(*)::int FROM posts WHERE reply_to = $1),
				     impression_view_count = $2,
				     impression_reaction_count = $3,
				     impression_detail_count = $4
				 WHERE id = $1
				 RETURNING *`,
				[id, viewCount, reactionCount, detailCount],
			);
			const post = normalizePostRow(rows[0] || null);
			if (post) {
				this._getPostCache()?.set(post.id, post);
			}
			return post;
		});
	}

	async auditAndHealUserCounters(userId) {
		const id = Number(userId);
		if (!Number.isSafeInteger(id) || id <= 0) return null;

		const { rows } = await this.pool.query(
			`SELECT
				(SELECT COUNT(*)::bigint FROM follows WHERE following_id = $1) AS follower_count,
				(SELECT COUNT(*)::bigint FROM follows WHERE follower_id = $1) AS following_count,
				(SELECT COUNT(*)::bigint FROM posts WHERE user_id = $1 AND repost_to IS NULL) AS post_count`,
			[id],
		);

		return {
			userId: id,
			followerCount: Number(rows[0]?.follower_count || 0),
			followingCount: Number(rows[0]?.following_count || 0),
			postCount: Number(rows[0]?.post_count || 0),
		};
	}

	async getPostMetricsBatch(postIds, currentUserId = null) {
		const ids = [...new Set((postIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (ids.length === 0) return [];

		const parsedViewerId = Number(currentUserId);
		const viewerId = Number.isSafeInteger(parsedViewerId) && parsedViewerId > 0
			? parsedViewerId
			: null;

		const metricsCache = this._getPostMetricsCache();
		const reactionCache = this._getPostReactionCache();
		const metricsByPostId = new Map();
		const missingIds = [];
		const reactionOnlyIds = [];
		for (const id of ids) {
			const cached = metricsCache?.get(id);
			if (cached && viewerId == null) {
				metricsByPostId.set(id, {
					...cached,
					liked_by_me: false,
					starred_by_me: false,
				});
			} else if (cached?.reactionStateReady) {
				metricsByPostId.set(id, {
					...cached,
					liked_by_me: viewerId != null ? cached.likedBy?.includes(viewerId) : false,
					starred_by_me: viewerId != null ? cached.starredBy?.includes(viewerId) : false,
				});
			} else if (cached?.countersReady && viewerId != null) {
				const reaction = reactionCache?.get(`${id}:${viewerId}`);
				if (reaction) {
					metricsByPostId.set(id, {
						...cached,
						liked_by_me: Boolean(reaction.liked),
						starred_by_me: Boolean(reaction.starred),
					});
				} else {
					metricsByPostId.set(id, {
						...cached,
						liked_by_me: false,
						starred_by_me: false,
					});
					reactionOnlyIds.push(id);
				}
			} else {
				missingIds.push(id);
			}
		}

		if (reactionOnlyIds.length > 0) {
			const reactionQuery = `SELECT p.id AS post_id,
				(l_viewer.post_id IS NOT NULL) AS liked_by_me,
				(s_viewer.post_id IS NOT NULL) AS starred_by_me
				FROM posts p
				LEFT JOIN likes l_viewer ON l_viewer.post_id = p.id AND l_viewer.user_id = $2
				LEFT JOIN stars s_viewer ON s_viewer.post_id = p.id AND s_viewer.user_id = $2
				WHERE p.id = ANY($1::int[])`;
			for (let offset = 0; offset < reactionOnlyIds.length; offset += 500) {
				const chunk = reactionOnlyIds.slice(offset, offset + 500);
				const { rows: reactionRows } = await this.pool.query(reactionQuery, [chunk, viewerId]);
				for (const row of reactionRows) {
					const id = Number(row.post_id);
					const current = metricsByPostId.get(id);
					if (current) {
						metricsByPostId.set(id, {
							...current,
							liked_by_me: Boolean(row.liked_by_me),
							starred_by_me: Boolean(row.starred_by_me),
						});
					}
					reactionCache?.set(`${id}:${viewerId}`, {
						liked: Boolean(row.liked_by_me),
						starred: Boolean(row.starred_by_me),
					});
				}
			}
		}
		if (missingIds.length === 0) return ids.map((id) => metricsByPostId.get(id));

		const viewerReactionColumns = viewerId == null
			? `FALSE AS liked_by_me, FALSE AS starred_by_me`
			: `(l_viewer.post_id IS NOT NULL) AS liked_by_me,
				(s_viewer.post_id IS NOT NULL) AS starred_by_me`;
		const viewerReactionJoins = viewerId == null
			? ''
			: `LEFT JOIN likes l_viewer ON l_viewer.post_id = p.id AND l_viewer.user_id = $2
			   LEFT JOIN stars s_viewer ON s_viewer.post_id = p.id AND s_viewer.user_id = $2`;
		const query = `SELECT
				p.id AS post_id,
				COALESCE(p.like_count, 0)::int AS like_count,
				COALESCE(p.star_count, 0)::int AS star_count,
				COALESCE(p.repost_count, 0)::int AS repost_count,
				COALESCE(p.reply_count, 0)::int AS reply_count,
				COALESCE(p.impression_view_count, 0)::int AS impression_view_count,
				COALESCE(p.impression_reaction_count, 0)::int AS impression_reaction_count,
				COALESCE(p.impression_detail_count, 0)::int AS impression_detail_count,
				COALESCE(p.impression_raw_count, 0)::int AS impression_raw_count,
				${viewerReactionColumns}
			   FROM posts p
			   ${viewerReactionJoins}
			   WHERE p.id = ANY($1::int[])`;

		for (let offset = 0; offset < missingIds.length; offset += 500) {
			const chunk = missingIds.slice(offset, offset + 500);
			const params = viewerId == null ? [chunk] : [chunk, viewerId];
			const { rows } = await this.pool.query(query, params);
			const rowMap = new Map(rows.map((r) => [Number(r.post_id), r]));
			for (const id of chunk) {
				const row = rowMap.get(id);
				const value = {
					post_id: id,
					like_count: Math.max(0, Number(row?.like_count) || 0),
					star_count: Math.max(0, Number(row?.star_count) || 0),
					repost_count: Math.max(0, Number(row?.repost_count) || 0),
					reply_count: Math.max(0, Number(row?.reply_count) || 0),
					impression_view_count: Math.max(0, Number(row?.impression_view_count) || 0),
					impression_reaction_count: Math.max(0, Number(row?.impression_reaction_count) || 0),
					impression_detail_count: Math.max(0, Number(row?.impression_detail_count) || 0),
					impression_raw_count: Math.max(0, Number(row?.impression_raw_count) || 0),
					likedBy: [],
					starredBy: [],
					reactionStateReady: false,
					countersReady: true,
				};
				metricsByPostId.set(id, {
					...value,
					liked_by_me: viewerId != null ? Boolean(row?.liked_by_me) : false,
					starred_by_me: viewerId != null ? Boolean(row?.starred_by_me) : false,
				});
				metricsCache?.set(id, value);
				if (viewerId != null && row) {
					reactionCache?.set(`${id}:${viewerId}`, {
						liked: Boolean(row.liked_by_me),
						starred: Boolean(row.starred_by_me),
					});
				}
			}
		}
		return ids.map((id) => {
			return metricsByPostId.get(id);
		});
	}

	async getViewerPostReactions(postIds, currentUserId) {
		const ids = [...new Set((postIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		const viewerId = Number(currentUserId);
		if (ids.length === 0 || !Number.isSafeInteger(viewerId) || viewerId <= 0) return [];
		const reactionCache = this._getPostReactionCache();
		const byId = new Map();
		const missingIds = [];
		for (const id of ids) {
			const cached = reactionCache?.get(`${id}:${viewerId}`);
			if (cached) {
				byId.set(id, {
					post_id: id,
					liked_by_me: Boolean(cached.liked),
					starred_by_me: Boolean(cached.starred),
				});
			} else {
				missingIds.push(id);
			}
		}
		if (missingIds.length > 0) {
			const { rows } = await this.pool.query(
				`SELECT requested.post_id,
					EXISTS (SELECT 1 FROM likes WHERE post_id = requested.post_id AND user_id = $2) AS liked_by_me,
					EXISTS (SELECT 1 FROM stars WHERE post_id = requested.post_id AND user_id = $2) AS starred_by_me
				 FROM unnest($1::int[]) AS requested(post_id)`,
				[missingIds, viewerId],
			);
			for (const row of rows) {
				const id = Number(row.post_id);
				byId.set(id, row);
				reactionCache?.set(`${id}:${viewerId}`, {
					liked: Boolean(row.liked_by_me),
					starred: Boolean(row.starred_by_me),
				});
			}
		}
		return ids.map((id) => byId.get(id)).filter(Boolean);
	}

	async getDueScheduledPosts(now = new Date().toISOString(), limit = 100) {
		// 発行前検証に要る項目まで返し、投稿ごとの取り直しを省く。
		const { rows } = await this.pool.query(
			'SELECT id, user_id, attachments, group_id, announcement, group_announcement, reply_to, repost_to, scheduled_origin FROM posts WHERE scheduled_at IS NOT NULL AND scheduled_at <= $1 ORDER BY scheduled_at ASC LIMIT $2',
			[now, limit],
		);
		return rows.map((row) => normalizePostRow(row));
	}

	async getStaleExtractionPostIds(currentVersion, limit = 100) {
		const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 1000);
		const { rows } = await this.pool.query(
			'SELECT id FROM posts WHERE extraction_version < $1 OR view_content IS NULL ORDER BY id ASC LIMIT $2',
			[Math.max(0, Math.trunc(Number(currentVersion)) || 0), safeLimit],
		);
		return rows.map((row) => Number(row.id));
	}

	_invalidateNewReward(post) {
		if (!post || post.scheduledAt || post.lock || post.groupId || post.replyTo || post.repostTo) return;
		const cached = this._userCache?.get(Number(post.userId)) || this._authorCache?.get(Number(post.userId));
		if (cached && !cached.reward_badges?.includes('reward:first_post')) this._invalidateUserCache(post.userId);
	}

	async publishScheduledPost(postId, now = new Date().toISOString()) {
		const published = await this._withTransaction(async client => {
			const { rows } = await client.query('UPDATE posts SET created_at = scheduled_at, scheduled_at = NULL WHERE id = $1 AND scheduled_at IS NOT NULL AND scheduled_at <= $2 RETURNING *', [Number(postId), now]);
			const post = normalizePostRow(rows[0]);
			if (!post) return null;
			if (post.replyTo) await client.query('UPDATE posts SET reply_count = reply_count + 1 WHERE id = $1', [post.replyTo]);
			if (post.repostTo) await client.query('UPDATE posts SET repost_count = repost_count + 1 WHERE id = $1', [post.repostTo]);
			this._getPostCache()?.delete(Number(postId));
			this._invalidateProfileStatsCache(post.userId);
			await this.enqueuePostEvent('post.created', { postId: Number(postId), userId: post.userId }, { postId: Number(postId), client });
			return post;
		});
		this._invalidateNewReward(published);
		return published;
	}

	async updatePost(postId, fields) {

		const sets = [];
		const values = [];
		if (fields.content !== undefined) {
			values.push(fields.content);
			sets.push(`content = $${values.length}`);
			const viewContent = fields.viewContent != null
				? String(fields.viewContent)
				: (fields.view_content != null ? String(fields.view_content) : extractViewContent(fields.content || ''));
			values.push(viewContent);
			sets.push(`view_content = $${values.length}`);
		} else if (fields.viewContent !== undefined || fields.view_content !== undefined) {
			const viewContent = String(fields.viewContent ?? fields.view_content ?? '');
			values.push(viewContent);
			sets.push(`view_content = $${values.length}`);
		}
		if (fields.tags !== undefined) {
			values.push(JSON.stringify(normalizePostTags(fields.tags)));
			sets.push(`tags = $${values.length}::jsonb`);
		}
		if (fields.genres !== undefined) {
			values.push(JSON.stringify(normalizePostGenres(fields.genres)));
			sets.push(`genres = $${values.length}::jsonb`);
		}
		if (fields.tagsGeneratedAt !== undefined) {
			values.push(fields.tagsGeneratedAt ? toIsoString(fields.tagsGeneratedAt) : null);
			sets.push(`tags_generated_at = $${values.length}`);
		}
		if (fields.extractionVersion !== undefined || fields.extraction_version !== undefined) {
			values.push(Math.max(0, Math.trunc(Number(fields.extractionVersion ?? fields.extraction_version)) || 0));
			sets.push(`extraction_version = $${values.length}`);
		}
		if (fields.attachments !== undefined) {
			values.push(fields.attachments ? JSON.stringify(fields.attachments) : null);
			sets.push(`attachments = $${values.length}::jsonb`);
		}
		if (fields.mask !== undefined) {
			values.push(Boolean(fields.mask));
			sets.push(`mask = $${values.length}`);
		}
		if (fields.mask_reason !== undefined || fields.maskReason !== undefined) {
			const reason = fields.maskReason ?? fields.mask_reason;
			values.push(reason ? String(reason) : null);
			sets.push(`mask_reason = $${values.length}`);
		}
		if (fields.language !== undefined) {
			values.push(fields.language ? String(fields.language) : null);
			sets.push(`language = $${values.length}`);
		}
		if (fields.lock !== undefined) {
			values.push(Boolean(fields.lock));
			sets.push(`lock = $${values.length}`);
		}
		if (fields.age_rating !== undefined || fields.ageRating !== undefined) {
			values.push(Number(fields.ageRating ?? fields.age_rating ?? 0) || 0);
			sets.push(`age_rating = $${values.length}`);
		}
		if (fields.reply_control !== undefined || fields.replyControl !== undefined) {
			values.push(String(fields.reply_control ?? fields.replyControl ?? 'everyone'));
			sets.push(`reply_control = $${values.length}`);
		}
		const touchesBody = fields.content !== undefined
			|| fields.tags !== undefined
			|| fields.genres !== undefined
			|| fields.attachments !== undefined;
		if (touchesBody && this._postArchiveActive()) {
			values.push(String(Math.max(1, Math.trunc(Number(appConfig.postArchive?.coldAfterDays)) || 30)));
			sets.push(`archive_hold_until = NOW() + ($${values.length} || ' days')::interval`);
		}
		if (sets.length === 0) {
			return this.getPostById(postId);
		}
		return this._withTransaction(async (client) => {
			const existingResult = await client.query(
				'SELECT user_id, tags, genres FROM posts WHERE id = $1 FOR UPDATE',
				[Number(postId)],
			);
			const existing = existingResult.rows[0];
			if (!existing) return null;
			if (fields.attachments !== undefined) await trackRemoval(client);
			const updateValues = [...values, Number(postId)];
			const { rows } = await client.query(
				`UPDATE posts SET ${sets.join(', ')} WHERE id = $${updateValues.length} RETURNING *`,
				updateValues,
			);
			const updated = normalizePostRow(rows[0] || null);
			if (updated && touchesBody) {
				await this._invalidatePostBodyArchive(client, postId);
			}
			if (updated && fields.tags !== undefined) {
				await this._adjustUserKeywordAffinitiesForTags(client, existing.user_id, existing.tags, -1);
				await this._adjustUserKeywordAffinitiesForTags(client, existing.user_id, updated.tags, 1);
			}
			if (updated && fields.genres !== undefined) {
				await this._adjustUserGenreAffinitiesForGenres(client, existing.user_id, existing.genres, -1);
				await this._adjustUserGenreAffinitiesForGenres(client, existing.user_id, updated.genres, 1);
			}
			if (updated) {
				this._getPostCache()?.set(updated.id, updated);
			}
			return updated;
		});
	}

	async deletePost(postId, userId) {
		const targetId = Number(postId);
		this._getPostCache()?.delete(targetId);
		this._getPostMetricsCache()?.delete(targetId);
		return this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT user_id, reply_to, repost_to FROM posts WHERE id = $1 FOR UPDATE', [targetId]);
			if (!rows[0] || Number(rows[0].user_id) !== Number(userId)) {
				return false;
			}
			const post = rows[0];
			await client.query('DELETE FROM post_age_estimates WHERE post_id = $1', [targetId]);
			if (post.reply_to) {
				const parentId = Number(post.reply_to);
				await client.query('UPDATE posts SET reply_count = GREATEST(0, reply_count - 1) WHERE id = $1', [parentId]);
				const cachedParent = this._getPostCache()?.get(parentId);
				if (cachedParent) {
					const replyCount = Math.max(0, (Number(cachedParent.reply_count ?? cachedParent.replyCount) || 0) - 1);
					this._getPostCache()?.set(parentId, { ...cachedParent, reply_count: replyCount, replyCount });
				}
				const cachedMetrics = this._getPostMetricsCache()?.get(parentId);
				if (cachedMetrics) {
					this._updateCachedPostMetrics(parentId, {
						reply_count: Math.max(0, (Number(cachedMetrics.reply_count) || 0) - 1),
					});
				}
			}
			if (post.repost_to) {
				const parentId = Number(post.repost_to);
				await client.query('UPDATE posts SET repost_count = GREATEST(0, repost_count - 1) WHERE id = $1', [parentId]);
				await client.query('DELETE FROM reposts WHERE user_id = $1 AND post_id = $2', [Number(userId), parentId]);
				const cachedParent = this._getPostCache()?.get(parentId);
				if (cachedParent) {
					const repostCount = Math.max(0, (Number(cachedParent.repost_count ?? cachedParent.repostCount) || 0) - 1);
					this._getPostCache()?.set(parentId, { ...cachedParent, repost_count: repostCount, repostCount });
				}
				const cachedMetrics = this._getPostMetricsCache()?.get(parentId);
				if (cachedMetrics) {
					this._updateCachedPostMetrics(parentId, {
						repost_count: Math.max(0, (Number(cachedMetrics.repost_count) || 0) - 1),
					});
				}
			}
			await client.query('UPDATE posts SET repost_to = NULL WHERE repost_to = $1', [targetId]);
			await this._decrementLikeTotalsForPosts(client, [targetId]);
			await client.query('DELETE FROM likes WHERE post_id = $1', [targetId]);
			await client.query('DELETE FROM stars WHERE post_id = $1', [targetId]);
			await client.query('DELETE FROM reposts WHERE post_id = $1', [targetId]);
			await client.query('DELETE FROM pinned_posts WHERE post_id = $1', [targetId]);
			await trackRemoval(client);
			const result = await client.query('DELETE FROM posts WHERE id = $1', [targetId]);
			if (result.rowCount > 0 && userId) {
				this._invalidateProfileStatsCache(userId);
			}
			return result.rowCount > 0;
		});
	}

	async adminDeletePost(postId) {
		const targetId = Number(postId);
		this._getPostCache()?.delete(targetId);
		this._getPostMetricsCache()?.delete(targetId);
		let authorId = null;
		return this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT user_id, reply_to, repost_to FROM posts WHERE id = $1 FOR UPDATE', [targetId]);
			if (rows[0]) {
				const post = rows[0];
				authorId = post.user_id ? Number(post.user_id) : null;
				if (post.reply_to) {
					const parentId = Number(post.reply_to);
					await client.query('UPDATE posts SET reply_count = GREATEST(0, reply_count - 1) WHERE id = $1', [parentId]);
					const cachedParent = this._getPostCache()?.get(parentId);
					if (cachedParent) {
						const replyCount = Math.max(0, (Number(cachedParent.reply_count ?? cachedParent.replyCount) || 0) - 1);
						this._getPostCache()?.set(parentId, { ...cachedParent, reply_count: replyCount, replyCount });
					}
					const cachedMetrics = this._getPostMetricsCache()?.get(parentId);
					if (cachedMetrics) {
						this._updateCachedPostMetrics(parentId, {
							reply_count: Math.max(0, (Number(cachedMetrics.reply_count) || 0) - 1),
						});
					}
				}
				if (post.repost_to) {
					const parentId = Number(post.repost_to);
					await client.query('UPDATE posts SET repost_count = GREATEST(0, repost_count - 1) WHERE id = $1', [parentId]);
					if (post.user_id) {
						await client.query('DELETE FROM reposts WHERE user_id = $1 AND post_id = $2', [Number(post.user_id), parentId]);
					}
					const cachedParent = this._getPostCache()?.get(parentId);
					if (cachedParent) {
						const repostCount = Math.max(0, (Number(cachedParent.repost_count ?? cachedParent.repostCount) || 0) - 1);
						this._getPostCache()?.set(parentId, { ...cachedParent, repost_count: repostCount, repostCount });
					}
					const cachedMetrics = this._getPostMetricsCache()?.get(parentId);
					if (cachedMetrics) {
						this._updateCachedPostMetrics(parentId, {
							repost_count: Math.max(0, (Number(cachedMetrics.repost_count) || 0) - 1),
						});
					}
				}
			}
			await client.query('UPDATE posts SET repost_to = NULL WHERE repost_to = $1', [Number(postId)]);
			await this._decrementLikeTotalsForPosts(client, [Number(postId)]);
			await client.query('DELETE FROM likes WHERE post_id = $1', [Number(postId)]);
			await client.query('DELETE FROM stars WHERE post_id = $1', [Number(postId)]);
			await client.query('DELETE FROM reposts WHERE post_id = $1', [Number(postId)]);
			await client.query('DELETE FROM pinned_posts WHERE post_id = $1', [Number(postId)]);
			await trackRemoval(client);
			const result = await client.query('DELETE FROM posts WHERE id = $1', [Number(postId)]);
			if (result.rowCount > 0 && authorId) {
				this._invalidateProfileStatsCache(authorId);
			}
			return result.rowCount > 0;
		});
	}

	async getRecentPosts(limit = 30) {
		const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
		const { rows } = await this.pool.query(
			`SELECT ${postRowColumns()} FROM posts WHERE group_id IS NULL AND reply_to IS NULL ORDER BY created_at DESC, id DESC LIMIT $1`,
			[safeLimit],
		);
		await this._applyPostBodyArchive(rows);
		return rows.map(normalizePostRow);
	}

	// おすすめ採点用に、採点が読む列だけを返す。
	async getRecentPostScoringRows(limit = 30) {
		const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
		const { rows } = await this.pool.query(
			`SELECT id, user_id, created_at, like_count, star_count, repost_count, reply_count,
				tags, genres, recommendation_penalty
			 FROM posts WHERE group_id IS NULL AND reply_to IS NULL ORDER BY created_at DESC, id DESC LIMIT $1`,
			[safeLimit],
		);
		return rows.map(normalizePostRow);
	}

	async getPostsByUserId(userId, limit = 50, _currentUserId = null, offset = 0) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT id, created_at FROM posts WHERE user_id = $1 AND group_id IS NULL
				ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3
			)
			SELECT ${postRowColumns('p')} FROM top_ids t JOIN posts p ON p.id = t.id
			ORDER BY t.created_at DESC, t.id DESC`,
			[Number(userId), safeLimit, safeOffset],
		);
		await this._applyPostBodyArchive(rows);
		return rows.map(normalizePostRow);
	}

	async getScheduledPostsByUser(userId, now = new Date().toISOString(), { limit = 50, offset = 0 } = {}) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT id, scheduled_at FROM posts WHERE user_id = $1 AND group_id IS NULL AND scheduled_at IS NOT NULL AND scheduled_at > $2
				ORDER BY scheduled_at ASC, id ASC LIMIT $3 OFFSET $4
			)
			SELECT ${postRowColumns('p')} FROM top_ids t JOIN posts p ON p.id = t.id
			ORDER BY t.scheduled_at ASC, t.id ASC`,
			[Number(userId), now, safeLimit, safeOffset],
		);
		await this._applyPostBodyArchive(rows);
		return rows.map(normalizePostRow);
	}

	async getTimelinePosts(params = {}) {
		const limit = Math.min(Math.max(Number(params.limit) || 30, 1), 100);
		const posts = await this.getRecentPosts(limit);
		return { posts, hasMore: posts.length === limit };
	}

	// タイムライン候補の段階で除く著者（閲覧者がブロック／ミュートした相手）。
	// 下流の可視性判定でも必ず落ちるため、候補から除いても表示は変わらない。
	// getRecommendedPostIds と同じく 300 件で有界化し、60 秒キャッシュする。
	// 閲覧者のブロック一覧を1回だけ取る。返信一覧の閲覧者除外は
	// 一覧を ANY() 引数で渡し、走査行ごとの jsonb 包含判定を避ける。
	async _getViewerBlockIds(validViewerId) {
		if (validViewerId == null) return null;
		if (!this._viewerBlockIdsCache) this._viewerBlockIdsCache = new Map();
		const cached = this._viewerBlockIdsCache.get(validViewerId);
		if (cached && cached.expiresAt > Date.now()) return cached.ids;
		const viewer = await this.getUserById(validViewerId).catch(() => null);
		const ids = Array.isArray(viewer?.block) ? [...viewer.block] : [];
		if (this._viewerBlockIdsCache.size >= 2000) this._viewerBlockIdsCache.clear();
		this._viewerBlockIdsCache.set(validViewerId, { ids, expiresAt: Date.now() + 60000 });
		return ids;
	}

	async _getViewerMuteIds(validViewerId) {
		if (validViewerId == null) return null;
		if (!this._viewerMuteIdsCache) this._viewerMuteIdsCache = new Map();
		const cached = this._viewerMuteIdsCache.get(validViewerId);
		if (cached && cached.expiresAt > Date.now()) return cached.ids;
		const ids = await this.getMuteIds(validViewerId).catch(() => []);
		if (this._viewerMuteIdsCache.size >= 2000) this._viewerMuteIdsCache.clear();
		this._viewerMuteIdsCache.set(validViewerId, { ids, expiresAt: Date.now() + 60000 });
		return ids;
	}

	async _getTimelineExcludedAuthorIds(validViewerId) {
		if (validViewerId == null) return new Set();
		if (!this._blockCache) this._blockCache = new Map();
		if (!this._muteCache) this._muteCache = new Map();
		const now = Date.now();
		const cachedBlock = this._blockCache.get(validViewerId);
		const cachedMute = this._muteCache.get(validViewerId);
		let blockedAuthors = cachedBlock && cachedBlock.expiresAt > now
			? cachedBlock.blocks
			: null;
		let mutedAuthors = cachedMute && cachedMute.expiresAt > now
			? cachedMute.mutes
			: null;
		if (blockedAuthors == null || mutedAuthors == null) {
			const [viewer, muteIds] = await Promise.all([
				blockedAuthors == null ? this.getUserById(validViewerId).catch(() => null) : Promise.resolve(null),
				mutedAuthors == null ? this.getMuteIds(validViewerId).catch(() => []) : Promise.resolve([]),
			]);
			if (blockedAuthors == null) {
				blockedAuthors = new Set(Array.isArray(viewer?.block) ? viewer.block.map(Number).filter(Number.isInteger) : []);
				if (this._blockCache.size >= 2000) this._blockCache.clear();
				this._blockCache.set(validViewerId, { blocks: blockedAuthors, expiresAt: Date.now() + 60000 });
			}
			if (mutedAuthors == null) {
				mutedAuthors = new Set((muteIds || []).map(Number).filter(Number.isInteger));
				if (this._muteCache.size >= 2000) this._muteCache.clear();
				this._muteCache.set(validViewerId, { mutes: mutedAuthors, expiresAt: Date.now() + 60000 });
			}
		}
		return new Set([...blockedAuthors, ...mutedAuthors]
			.filter((id) => Number.isSafeInteger(id) && id > 0 && id !== validViewerId)
			.slice(0, 300));
	}

	async getTimelinePostIds({ tab = 'foryou', followIds = [], viewerId = null, limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null } = {}) {
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		const normalizedOffset = (decodedCursor || (Number.isInteger(Number(beforeId)) && Number(beforeId) > 0))
			? 0
			: Math.max(0, Number(offset) || 0);
		const normalizedBeforeId = Number.isInteger(Number(beforeId)) && Number(beforeId) > 0
			? Number(beforeId)
			: null;
		const parsedViewerId = Number(viewerId);
		const validViewerId = Number.isSafeInteger(parsedViewerId) && parsedViewerId > 0 ? parsedViewerId : null;
		const excludedAuthorIds = await this._getTimelineExcludedAuthorIds(validViewerId);
		const exclusionSql = excludedAuthorIds.size > 0
			? ` AND user_id NOT IN (${[...excludedAuthorIds].join(',')})`
			: '';
		const authorSelect = `u.id AS author_id, u.name AS author_name, u.scid AS author_scid, u.handle AS author_handle, u.handle_id AS author_handle_id, u.icon_data AS author_icon_data, u.bio AS author_bio, u.header_image AS author_header_image, u.verify AS author_verify, u.admin AS author_admin, u.settings AS author_settings, u.reward_badges AS author_reward_badges, u.block AS author_block, u.created_at AS author_created_at, u.shadow AS author_shadow`;
		const outerSelect = validViewerId == null
			? `${postRowColumns('p')}, ${authorSelect}`
			: `${postRowColumns('p')}, ${authorSelect},
				(l_viewer.post_id IS NOT NULL) AS liked_by_me,
				(s_viewer.post_id IS NOT NULL) AS starred_by_me`;
		const viewerReactionJoins = validViewerId == null
			? ''
			: `LEFT JOIN likes l_viewer ON l_viewer.post_id = p.id AND l_viewer.user_id = ${validViewerId}
			LEFT JOIN stars s_viewer ON s_viewer.post_id = p.id AND s_viewer.user_id = ${validViewerId}`;

		// 対象の判定と並び替えは ID と作成日時だけで行い、本文と著者は
		// 最終的な取得分だけを引く。深い位置の取得でも、飛ばす分の
		// 投稿本体を読まない形にする。
		const outerFromTopIds = `
			SELECT ${outerSelect}
			FROM top_ids t
			JOIN posts p ON p.id = t.id
			LEFT JOIN users u ON u.id = p.user_id
			${viewerReactionJoins}
			ORDER BY p.created_at DESC, p.id DESC
		`;
		const wrapTopIds = (innerQuery) => `
			WITH top_ids AS (
				${innerQuery}
			)
			${outerFromTopIds}
		`;

		let query;
		let values;
		let rows;

		if (tab === 'following' || tab === 'friends') {
			let authorIds;
			if (validViewerId != null) {
				const { rows: authorRows } = await this.pool.query(
					tab === 'friends'
						? `SELECT f1.following_id AS author_id FROM follows f1
							JOIN follows f2 ON f2.follower_id = f1.following_id AND f2.following_id = $1
							WHERE f1.follower_id = $1`
						: 'SELECT following_id AS author_id FROM follows WHERE follower_id = $1',
					[validViewerId],
				);
				authorIds = authorRows.map((row) => Number(row.author_id));
			} else {
				authorIds = [...new Set((followIds || []).map(Number).filter(Number.isSafeInteger))];
			}
			if (excludedAuthorIds.size > 0) {
				authorIds = authorIds.filter((id) => !excludedAuthorIds.has(Number(id)));
			}
			if (authorIds.length === 0) return { ids: [], posts: [], has_more: false, next_cursor: null };

			// 本文は最終的な取得分だけを引く。取得方法は2つあり、結果は一致する。
			// 著者ごとに新しい順で集める形は著者数に比例し、新しい順の走査で
			// 著者を判定する形は対象著者の投稿の密度に比例する。著者が多い
			// 場合は走査を短い制限時間で試し、超えたら著者ごとの形で引く。
			const pageLimit = Math.trunc(normalizedLimit) + 1;
			let pagingCondition = '';
			let rangeLimit = pageLimit;
			let offsetClause = '';
			if (decodedCursor) {
				pagingCondition = 'AND (created_at, id) < ($2, $3)';
				values = [authorIds, decodedCursor.createdAt, decodedCursor.id];
			} else if (normalizedBeforeId != null) {
				pagingCondition = 'AND id < $2';
				values = [authorIds, normalizedBeforeId];
			} else {
				rangeLimit = Math.trunc(normalizedOffset) + pageLimit;
				offsetClause = ' OFFSET $2';
				values = [authorIds, normalizedOffset];
			}
			const lateralQuery = `
				WITH top_ids AS (
					SELECT p.id, p.created_at
					FROM unnest($1::int[]) AS a(author_id)
					JOIN LATERAL (
						SELECT id, created_at FROM posts
						WHERE user_id = a.author_id AND group_id IS NULL AND reply_to IS NULL
						  ${pagingCondition}
						ORDER BY created_at DESC, id DESC LIMIT ${rangeLimit}
					) p ON TRUE
					ORDER BY p.created_at DESC, p.id DESC LIMIT ${pageLimit}${offsetClause}
				)
				${outerFromTopIds}
			`;
			// 深い位置と著者が多い場合は、著者ごとに必要な分だけを集める。
			// 集めた分で足りるかは、境界より新しい投稿が著者ごとの上限を
			// 超える著者がいないことで確かめる。超える著者がいれば、その
			// 著者の境界より新しい分だけを追加で集めて合わせる。集めた分と
			// 追加分以外は境界より新しくならないため、取得範囲は変わらない。
			const tryBounded = async (scanFallback) => {
				// 集め量は取得範囲を著者数で割った分に少しの余裕を足した量で
				// 足りる。余裕を超えて新しい投稿を持つ著者は、境界の確認で
				// 見つけて追加分を合わせるため、結果は集め量によらない。
				let perAuthor = scanFallback
					? Math.max(1, Math.ceil((rangeLimit / authorIds.length) * 1.5))
					: Math.ceil((rangeLimit / authorIds.length) * 1.3) + 8;
				while (perAuthor < rangeLimit
					&& authorIds.length * perAuthor <= rangeLimit * 4 + 50000) {
					const boundedSelect = `
						SELECT p.id, p.created_at
						FROM unnest($1::int[]) AS a(author_id)
						JOIN LATERAL (
							SELECT id, created_at FROM posts
							WHERE user_id = a.author_id AND group_id IS NULL AND reply_to IS NULL
							  ${pagingCondition}
							ORDER BY created_at DESC, id DESC LIMIT ${perAuthor}
						) p ON TRUE`;
					const boundedQuery = `
						WITH top_ids AS (
							${boundedSelect}
							ORDER BY p.created_at DESC, p.id DESC LIMIT ${pageLimit}${offsetClause}
						)
						${outerFromTopIds}
					`;
					const bounded = await this.pool.query(boundedQuery, values);
					if (bounded.rows.length < pageLimit) return null;
					const cutoff = bounded.rows[bounded.rows.length - 1];
					// 先頭から引く場合は、境界より新しい分に現れる著者だけが
					// 上限を超え得るため、確認はその著者に限る。
					const hotCandidateIds = (!offsetClause || normalizedOffset === 0)
						? [...new Set(bounded.rows.slice(0, -1).map((row) => Number(row.user_id)))]
						: authorIds;
					const hotValues = pagingCondition
						? [hotCandidateIds, ...values.slice(1), cutoff.created_at, cutoff.id]
						: [hotCandidateIds, cutoff.created_at, cutoff.id];
					const cutoffIdx = hotValues.length - 1;
					// 件数は、追加分が多すぎて集め直す境目まで数えれば足りる。
					const countCap = perAuthor + rangeLimit * 2 + 10001;
					const { rows: hotRows } = await this.pool.query(
						`SELECT a.author_id, x.n
						 FROM unnest($1::int[]) AS a(author_id)
						 JOIN LATERAL (
							SELECT count(*)::int AS n FROM (
								SELECT 1 FROM posts
								WHERE user_id = a.author_id AND group_id IS NULL AND reply_to IS NULL
								  ${pagingCondition}
								  AND (created_at, id) > ($${cutoffIdx}, $${cutoffIdx + 1})
								LIMIT ${countCap}
							) counted
						 ) x ON x.n > ${perAuthor}`,
						hotValues,
					);
					if (hotRows.length === 0) return bounded.rows;
					const extraTotal = hotRows.reduce((sum, row) => sum + (Number(row.n) - perAuthor), 0);
					if (extraTotal > rangeLimit * 2 + 10000) {
						perAuthor *= 2;
						continue;
					}
					const hotIds = hotRows.map((row) => Number(row.author_id));
					const maxExtra = Math.max(...hotRows.map((row) => Number(row.n)));
					if (!offsetClause || normalizedOffset === 0) {
						// 取得範囲は集めた先頭分と追加分のどちらかに入るため、
						// 追加分だけを引いて合わせれば足りる。
						const extraValues = pagingCondition
							? [hotIds, ...values.slice(1), cutoff.created_at, cutoff.id]
							: [hotIds, cutoff.created_at, cutoff.id];
						const extraCutoffIdx = extraValues.length - 1;
						const { rows: extraRows } = await this.pool.query(
							`WITH top_ids AS (
								SELECT p.id, p.created_at
								FROM unnest($1::int[]) AS a(author_id)
								JOIN LATERAL (
									SELECT id, created_at FROM posts
									WHERE user_id = a.author_id AND group_id IS NULL AND reply_to IS NULL
									  ${pagingCondition}
									  AND (created_at, id) > ($${extraCutoffIdx}, $${extraCutoffIdx + 1})
									ORDER BY created_at DESC, id DESC LIMIT ${maxExtra} OFFSET ${perAuthor}
								) p ON TRUE
								ORDER BY p.created_at DESC, p.id DESC LIMIT ${pageLimit}
							)
							${outerFromTopIds}`,
							extraValues,
						);
						return [...bounded.rows, ...extraRows]
							.sort((a, b) => (new Date(b.created_at) - new Date(a.created_at)) || (Number(b.id) - Number(a.id)))
							.slice(0, pageLimit);
					}
					const combinedValues = [...values, hotIds, cutoff.created_at, cutoff.id];
					const hotIdx = combinedValues.length - 2;
					const combinedCutoffIdx = combinedValues.length - 1;
					const combinedQuery = `
						WITH top_ids AS (
							SELECT id, created_at FROM (
								${boundedSelect}
								UNION ALL
								SELECT p.id, p.created_at
								FROM unnest($${hotIdx}::int[]) AS a(author_id)
								JOIN LATERAL (
									SELECT id, created_at FROM posts
									WHERE user_id = a.author_id AND group_id IS NULL AND reply_to IS NULL
									  ${pagingCondition}
									  AND (created_at, id) > ($${combinedCutoffIdx}, $${combinedCutoffIdx + 1})
									ORDER BY created_at DESC, id DESC LIMIT ${maxExtra} OFFSET ${perAuthor}
								) p ON TRUE
							) merged
							ORDER BY created_at DESC, id DESC LIMIT ${pageLimit}${offsetClause}
						)
						${outerFromTopIds}
					`;
					const combined = await this.pool.query(combinedQuery, combinedValues);
					return combined.rows;
				}
				return null;
			};
			const manyAuthors = authorIds.length >= 50;
			if (!pagingCondition && authorIds.length >= 50 && rangeLimit >= 2048 && rangeLimit <= 65536) {
				rows = await tryBounded(false);
			}
			if (rows) {
				// 上の取得で確定している。
			} else if (authorIds.length < 50) {
				({ rows } = await this.pool.query(lateralQuery, values));
			} else {
				// 走査が制限時間を超えた閲覧者は、対象著者の投稿が薄い。
				// 同じ深さ区分ではしばらく走査を試さず、著者ごとの形で引く。
				// フォロー先が変わっても結果は同じで、選び直しは期限後になる。
				if (!this._followingScanPlanCache) this._followingScanPlanCache = new Map();
				const scanPlanKey = validViewerId != null
					? `${tab}:${validViewerId}`
					: `${tab}:guest:${authorIds.length}:${authorIds[0]}:${authorIds[authorIds.length - 1]}`;
				const depthBucket = rangeLimit <= 64 ? 0 : rangeLimit <= 512 ? 1 : 2;
				const remembered = this._followingScanPlanCache.get(scanPlanKey);
				if (remembered && remembered.expiresAt > Date.now() && depthBucket >= remembered.minBucket) {
					rows = manyAuthors ? await tryBounded(true) : null;
					if (!rows) ({ rows } = await this.pool.query(lateralQuery, values));
				} else {
					const scanQuery = `
						WITH top_ids AS (
							SELECT id, created_at FROM posts
							WHERE user_id = ANY($1::int[]) AND group_id IS NULL AND reply_to IS NULL
							  ${pagingCondition}
							ORDER BY created_at DESC, id DESC LIMIT ${pageLimit}${offsetClause}
						)
						${outerFromTopIds}
					`;
					try {
						rows = await this._withTransaction(async (client) => {
							await client.query(`SET LOCAL statement_timeout = '${Math.min(500, 30 + rangeLimit + Math.floor(authorIds.length / 20))}ms'`);
							const result = await client.query(scanQuery, values);
							return result.rows;
						});
						if (remembered && depthBucket >= remembered.minBucket) {
							this._followingScanPlanCache.delete(scanPlanKey);
						}
					} catch (error) {
						if (error?.code !== '57014') throw error;
						if (this._followingScanPlanCache.size >= 512) this._followingScanPlanCache.clear();
						const minBucket = remembered && remembered.expiresAt > Date.now()
							? Math.min(remembered.minBucket, depthBucket)
							: depthBucket;
						this._followingScanPlanCache.set(scanPlanKey, {
							minBucket,
							expiresAt: Date.now() + 600000,
						});
						rows = manyAuthors ? await tryBounded(true) : null;
						if (!rows) ({ rows } = await this.pool.query(lateralQuery, values));
					}
				}
			}
		} else {
			const pageLimit = Math.trunc(normalizedLimit) + 1;
			const pageOffset = Math.trunc(normalizedOffset);
			let pagingCondition = '';
			let rangeLimit = pageLimit;
			let offsetClause = '';
			const pagingValues = [];
			if (decodedCursor) {
				pagingCondition = 'AND (created_at, id) < ($P1, $P2)';
				pagingValues.push(decodedCursor.createdAt, decodedCursor.id);
			} else if (normalizedBeforeId != null) {
				pagingCondition = 'AND id < $P1';
				pagingValues.push(normalizedBeforeId);
			} else {
				rangeLimit = pageOffset + pageLimit;
				offsetClause = ' OFFSET $POFFSET';
			}
			// 位置指定の値を、前に置く値の数だけずらして埋める。
			const fillPaging = (sql, leadingCount) => sql
				.replaceAll('$P1', `$${leadingCount + 1}`)
				.replaceAll('$P2', `$${leadingCount + 2}`)
				.replaceAll('$POFFSET', `$${leadingCount + pagingValues.length + 1}`);
			if (tab === 'announce' || validViewerId == null) {
				const condition = tab === 'announce'
					? 'group_id IS NULL AND announcement = TRUE AND reply_to IS NULL'
					: 'group_id IS NULL AND reply_to IS NULL';
				query = wrapTopIds(fillPaging(`
					SELECT id, created_at FROM posts
					WHERE ${condition} ${pagingCondition}${exclusionSql}
					ORDER BY created_at DESC, id DESC LIMIT ${pageLimit}${offsetClause}
				`, 0));
				values = [...pagingValues, ...(offsetClause ? [pageOffset] : [])];
			} else {
				// 公開分と所属グループ分を分けて拾い、新しい順に混ぜる。
				// どちらも必要な件数だけを索引で拾える形に閉じる。
				query = wrapTopIds(fillPaging(`
					(SELECT id, created_at FROM posts
					 WHERE group_id IS NULL AND reply_to IS NULL ${pagingCondition}${exclusionSql}
					 ORDER BY created_at DESC, id DESC LIMIT ${rangeLimit})
					UNION ALL
					(SELECT p.id, p.created_at
					 FROM group_memberships gm
					 JOIN LATERAL (
						SELECT id, created_at FROM posts
						WHERE group_id = gm.group_id AND reply_to IS NULL ${pagingCondition}${exclusionSql}
						ORDER BY created_at DESC, id DESC LIMIT ${rangeLimit}
					 ) p ON TRUE
					 WHERE gm.user_id = $1 AND gm.status = 'active')
					ORDER BY created_at DESC, id DESC LIMIT ${pageLimit}${offsetClause}
				`, 1));
				values = [validViewerId, ...pagingValues, ...(offsetClause ? [pageOffset] : [])];
			}
		}
		if (!rows) ({ rows } = await this.pool.query(query, values));
		await this._applyPostBodyArchive(rows);
		const normalizedRows = rows.map(normalizePostRow);
		const posts = normalizedRows.slice(0, normalizedLimit);
		const ids = posts.map((post) => Number(post.id));
		const lastPost = posts.length > 0 ? posts[posts.length - 1] : null;
		const nextCursor = rows.length > normalizedLimit && lastPost
			? (encodePostCursor(lastPost) || ids[ids.length - 1])
			: null;
		return {
			ids,
			posts,
			has_more: rows.length > normalizedLimit,
			next_cursor: nextCursor,
		};
	}

	async getRecommendedPostIds({ viewerId = null, limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null } = {}) {
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		const normalizedOffset = decodedCursor ? 0 : Math.max(0, Number(offset) || 0);
		const normalizedBeforeId = Number.isInteger(Number(beforeId)) && Number(beforeId) > 0
			? Number(beforeId)
			: null;
		const parsedViewerId = Number(viewerId);
		const validViewerId = Number.isSafeInteger(parsedViewerId) && parsedViewerId > 0 ? parsedViewerId : null;

		// Score a wider, bounded recent window. This keeps DB work predictable while
		// giving personalization enough candidates to make a meaningful difference.
		const candidateLimit = Math.min(800, Math.max(240, normalizedLimit * 8)) + 1;

		if (!this._affinityCache) this._affinityCache = new Map();
		if (!this._genreAffinityCache) this._genreAffinityCache = new Map();
		if (!this._followCache) this._followCache = new Map();
		if (!this._reactionCache) this._reactionCache = new Map();
		if (!this._feedbackCache) this._feedbackCache = new Map();
		if (!this._blockCache) this._blockCache = new Map();
		if (!this._muteCache) this._muteCache = new Map();
		if (!this._candidatePostsCache) this._candidatePostsCache = { posts: [], hasMore: false, expiresAt: 0 };
		if (!this._popularPostsCache) this._popularPostsCache = { posts: [], expiresAt: 0 };
		const now = Date.now();

		let keywordProfile = new Map();
		let genreProfile = new Map();
		let directFollows = new Set();
		let extendedFollows = new Set();
		let reactedPostIds = new Set();
		let dislikedPostIds = new Set();
		let dislikedAuthors = new Set();
		let dislikedAuthorCounts = new Map();
		let negativeTagCounts = new Map();
		let blockedAuthors = new Set();
		let mutedAuthors = new Set();

		if (validViewerId != null) {
			const cachedAffinity = this._affinityCache.get(validViewerId);
			const cachedGenreAffinity = this._genreAffinityCache.get(validViewerId);
			const cachedFollows = this._followCache.get(validViewerId);
			const cachedReactions = this._reactionCache.get(validViewerId);
			const cachedFeedback = this._feedbackCache.get(validViewerId);
			const cachedBlock = this._blockCache.get(validViewerId);
			const cachedMute = this._muteCache.get(validViewerId);

			if (cachedAffinity && cachedAffinity.expiresAt > now) keywordProfile = cachedAffinity.profile;
			if (cachedGenreAffinity && cachedGenreAffinity.expiresAt > now) genreProfile = cachedGenreAffinity.profile;
			if (cachedFollows && cachedFollows.expiresAt > now) directFollows = cachedFollows.follows;
			if (cachedReactions && cachedReactions.expiresAt > now) reactedPostIds = cachedReactions.posts;
			if (cachedFeedback && cachedFeedback.expiresAt > now) {
				dislikedPostIds = cachedFeedback.postIds;
				dislikedAuthors = cachedFeedback.authorIds;
				dislikedAuthorCounts = cachedFeedback.authorCounts || new Map();
				negativeTagCounts = cachedFeedback.tagCounts || new Map();
			}
			if (cachedBlock && cachedBlock.expiresAt > now) blockedAuthors = cachedBlock.blocks;
			if (cachedMute && cachedMute.expiresAt > now) mutedAuthors = cachedMute.mutes;

			const needsAffinity = !cachedAffinity || cachedAffinity.expiresAt <= now;
			const needsGenreAffinity = !cachedGenreAffinity || cachedGenreAffinity.expiresAt <= now;
			const needsFollows = !cachedFollows || cachedFollows.expiresAt <= now;
			const needsReactions = !cachedReactions || cachedReactions.expiresAt <= now;
			const needsFeedback = !cachedFeedback || cachedFeedback.expiresAt <= now;
			const needsBlock = !cachedBlock || cachedBlock.expiresAt <= now;
			const needsMute = !cachedMute || cachedMute.expiresAt <= now;

			if (needsAffinity || needsGenreAffinity || needsFollows || needsReactions || needsFeedback || needsBlock || needsMute) {
				const [
					affinityRows,
					genreAffinityRows,
					followRows,
					reactionRows,
					feedbackRows,
					viewer,
					muteIds,
				] = await Promise.all([
					needsAffinity
						? this.pool.query(
							'SELECT keyword, score, updated_at FROM user_keyword_affinities WHERE user_id = $1 ORDER BY score DESC LIMIT 200',
							[validViewerId],
						)
						: Promise.resolve({ rows: [] }),
					needsGenreAffinity
						? this.pool.query(
							'SELECT genre, score, updated_at FROM user_genre_affinities WHERE user_id = $1 ORDER BY score DESC LIMIT 200',
							[validViewerId],
						).catch(() => ({ rows: [] }))
						: Promise.resolve({ rows: [] }),
					needsFollows
						? this._getAllFollowIdRows(validViewerId).then((rows) => ({ rows }))
						: Promise.resolve({ rows: [] }),
					needsReactions
						? this.pool.query(
							`SELECT post_id FROM (
								(SELECT post_id, created_at FROM likes WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100)
								UNION ALL
								(SELECT post_id, created_at FROM stars WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100)
								UNION ALL
								(SELECT post_id, created_at FROM reposts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100)
							) _r`,
							[validViewerId],
						)
						: Promise.resolve({ rows: [] }),
					(needsFeedback && typeof this.getPostFeedbackForUser === 'function')
						? this.getPostFeedbackForUser(validViewerId).catch(() => ({ postIds: [], authorIds: [] }))
						: Promise.resolve(null),
					needsBlock
						? this.getUserById(validViewerId).catch(() => null)
						: Promise.resolve(null),
					needsMute
						? this.getMuteIds(validViewerId).catch(() => [])
						: Promise.resolve([]),
				]);

				if (needsAffinity) {
					// 古い興味を自然に退役させるため updated_at で時間減衰（半減期14日）し、
					// 減衰後の上位25件だけをプロファイルに残す。
					keywordProfile = buildAffinityProfile(affinityRows.rows, { now, limit: 25 });
					if (this._affinityCache.size >= 2000) this._affinityCache.clear();
					this._affinityCache.set(validViewerId, { profile: keywordProfile, expiresAt: Date.now() + 60000 });
				}
				if (needsGenreAffinity) {
					genreProfile = buildAffinityProfile(
						(genreAffinityRows.rows || []).map((row) => ({ keyword: row.genre, score: row.score, updated_at: row.updated_at })),
						{ now, limit: 40 },
					);
					if (this._genreAffinityCache.size >= 2000) this._genreAffinityCache.clear();
					this._genreAffinityCache.set(validViewerId, { profile: genreProfile, expiresAt: Date.now() + 60000 });
				}
				if (needsFollows) {
					directFollows = new Set((followRows.rows || []).map((r) => Number(r.following_id)));
					if (this._followCache.size >= 2000) this._followCache.clear();
					this._followCache.set(validViewerId, { follows: directFollows, expiresAt: Date.now() + 60000 });
				}
				if (needsReactions) {
					reactedPostIds = new Set((reactionRows.rows || []).map((r) => Number(r.post_id)));
					if (this._reactionCache.size >= 2000) this._reactionCache.clear();
					this._reactionCache.set(validViewerId, { posts: reactedPostIds, expiresAt: Date.now() + 60000 });
				}
				if (needsFeedback && feedbackRows) {
					dislikedPostIds = new Set((feedbackRows.postIds || []).map(Number).filter(Number.isInteger));
					dislikedAuthors = new Set((feedbackRows.authorIds || []).map(Number).filter(Number.isInteger));
					dislikedAuthorCounts = feedbackRows.authorCounts instanceof Map ? feedbackRows.authorCounts : new Map();
					negativeTagCounts = feedbackRows.tagCounts instanceof Map ? feedbackRows.tagCounts : new Map();
					if (this._feedbackCache.size >= 2000) this._feedbackCache.clear();
					this._feedbackCache.set(validViewerId, {
						postIds: dislikedPostIds,
						authorIds: dislikedAuthors,
						authorCounts: dislikedAuthorCounts,
						tagCounts: negativeTagCounts,
						expiresAt: Date.now() + 60000,
					});
				}
				if (needsBlock) {
					blockedAuthors = new Set(Array.isArray(viewer?.block) ? viewer.block.map(Number).filter(Number.isInteger) : []);
					if (this._blockCache.size >= 2000) this._blockCache.clear();
					this._blockCache.set(validViewerId, { blocks: blockedAuthors, expiresAt: Date.now() + 60000 });
				}
				if (needsMute) {
					mutedAuthors = new Set((muteIds || []).map(Number).filter(Number.isInteger));
					if (this._muteCache.size >= 2000) this._muteCache.clear();
					this._muteCache.set(validViewerId, { mutes: mutedAuthors, expiresAt: Date.now() + 60000 });
				}
			}
		}

		// ミュート著者もブロック著者と同じく候補から除く。
		if (mutedAuthors.size > 0) blockedAuthors = new Set([...blockedAuthors, ...mutedAuthors]);
		// ブロック著者を候補クエリの段階で除外し、候補枠の浪費を防ぐ。
		// 「関連性が低いと評価」の著者は除外せず、採点側のペナルティで扱う。
		// NOT IN はリテラル連結なので、フォロー補完チャネルと同じ300件上限でSQL自体を有界化する。
		const excludedAuthorIds = [...blockedAuthors]
			.filter((id) => Number.isSafeInteger(id) && id > 0)
			.slice(0, 300);
		const exclusionSql = excludedAuthorIds.length > 0
			? ` AND p.user_id NOT IN (${excludedAuthorIds.join(',')})`
			: '';
		// 鍵・検索除外の著者は、閲覧者がフォローしていない場合だけ候補から除く。
		// 未ログインはフォロー関係が無いため、鍵・検索除外の投稿は候補に入らない。
		// グループ投稿は参加者には鍵でも見えるため、グループ分は検索除外だけを対象にする。
		// 著者行が無い投稿は判定材料が無いため残す。
		const visibilityExclusionSql = validViewerId != null
			? ` AND (
				EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = p.user_id)
				OR NOT (
					COALESCE(u.shadow, false)
					OR (p.group_id IS NULL AND (COALESCE(p.lock, false) OR COALESCE((u.settings ->> 'lock')::boolean, false)))
				)
			)`
			: '';
		const guestVisibilityExclusionSql = ` AND NOT (
			COALESCE(u.shadow, false)
			OR COALESCE(p.lock, false)
			OR COALESCE((u.settings ->> 'lock')::boolean, false)
		)`;

		let query;
		let params;

		if (validViewerId != null) {
			if (decodedCursor) {
				query = `SELECT p.id, p.user_id, p.created_at, p.tags, p.genres,
				          COALESCE(p.like_count, 0)::int AS like_count,
				          COALESCE(p.star_count, 0)::int AS star_count,
				          COALESCE(p.repost_count, 0)::int AS repost_count,
				          COALESCE(p.reply_count, 0)::int AS reply_count,
				          COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
				   FROM posts p
				   LEFT JOIN users u ON u.id = p.user_id
				   WHERE p.reply_to IS NULL AND p.user_id != $1
				     AND (p.group_id IS NULL OR EXISTS (
				       SELECT 1 FROM group_memberships gm
				       WHERE gm.group_id = p.group_id AND gm.user_id = $1 AND gm.status = 'active'
				     ))${exclusionSql}${visibilityExclusionSql}
				     AND (p.created_at < $2 OR (p.created_at = $2 AND p.id < $3))
				   ORDER BY p.created_at DESC, p.id DESC
				   LIMIT $4`;
				params = [validViewerId, decodedCursor.createdAt, decodedCursor.id, candidateLimit];
			} else if (normalizedBeforeId != null) {
				query = `SELECT p.id, p.user_id, p.created_at, p.tags, p.genres,
				          COALESCE(p.like_count, 0)::int AS like_count,
				          COALESCE(p.star_count, 0)::int AS star_count,
				          COALESCE(p.repost_count, 0)::int AS repost_count,
				          COALESCE(p.reply_count, 0)::int AS reply_count,
				          COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
				   FROM posts p
				   LEFT JOIN users u ON u.id = p.user_id
				   WHERE p.reply_to IS NULL AND p.user_id != $1 AND p.id < $2${exclusionSql}${visibilityExclusionSql}
				     AND (p.group_id IS NULL OR EXISTS (
				       SELECT 1 FROM group_memberships gm
				       WHERE gm.group_id = p.group_id AND gm.user_id = $1 AND gm.status = 'active'
				     ))
				   ORDER BY p.created_at DESC, p.id DESC
				   LIMIT $3`;
				params = [validViewerId, normalizedBeforeId, candidateLimit];
			} else {
				query = `SELECT p.id, p.user_id, p.created_at, p.tags, p.genres,
				          COALESCE(p.like_count, 0)::int AS like_count,
				          COALESCE(p.star_count, 0)::int AS star_count,
				          COALESCE(p.repost_count, 0)::int AS repost_count,
				          COALESCE(p.reply_count, 0)::int AS reply_count,
				          COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
				   FROM posts p
				   LEFT JOIN users u ON u.id = p.user_id
				   WHERE p.reply_to IS NULL AND p.user_id != $1${exclusionSql}${visibilityExclusionSql}
				     AND (p.group_id IS NULL OR EXISTS (
				       SELECT 1 FROM group_memberships gm
				       WHERE gm.group_id = p.group_id AND gm.user_id = $1 AND gm.status = 'active'
				     ))
				   ORDER BY p.created_at DESC, p.id DESC
				   LIMIT $2 OFFSET $3`;
				params = [validViewerId, candidateLimit, normalizedOffset];
			}
		} else if (decodedCursor) {
			query = `SELECT p.id, p.user_id, p.created_at, p.tags, p.genres,
			          COALESCE(p.like_count, 0)::int AS like_count,
			          COALESCE(p.star_count, 0)::int AS star_count,
			          COALESCE(p.repost_count, 0)::int AS repost_count,
			          COALESCE(p.reply_count, 0)::int AS reply_count,
			          COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
			   FROM posts p
			   LEFT JOIN users u ON u.id = p.user_id
			   WHERE p.group_id IS NULL AND p.reply_to IS NULL${guestVisibilityExclusionSql}
			     AND (p.created_at < $1 OR (p.created_at = $1 AND p.id < $2))
			   ORDER BY p.created_at DESC, p.id DESC
			   LIMIT $3`;
			params = [decodedCursor.createdAt, decodedCursor.id, candidateLimit];
		} else if (normalizedBeforeId != null) {
			query = `SELECT p.id, p.user_id, p.created_at, p.tags, p.genres,
			          COALESCE(p.like_count, 0)::int AS like_count,
			          COALESCE(p.star_count, 0)::int AS star_count,
			          COALESCE(p.repost_count, 0)::int AS repost_count,
			          COALESCE(p.reply_count, 0)::int AS reply_count,
			          COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
			   FROM posts p
			   LEFT JOIN users u ON u.id = p.user_id
			   WHERE p.group_id IS NULL AND p.reply_to IS NULL AND p.id < $1${guestVisibilityExclusionSql}
			   ORDER BY p.created_at DESC, p.id DESC
			   LIMIT $2`;
			params = [normalizedBeforeId, candidateLimit];
		} else {
			query = `SELECT p.id, p.user_id, p.created_at, p.tags, p.genres,
			          COALESCE(p.like_count, 0)::int AS like_count,
			          COALESCE(p.star_count, 0)::int AS star_count,
			          COALESCE(p.repost_count, 0)::int AS repost_count,
			          COALESCE(p.reply_count, 0)::int AS reply_count,
			          COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
			   FROM posts p
			   LEFT JOIN users u ON u.id = p.user_id
			   WHERE p.group_id IS NULL AND p.reply_to IS NULL${guestVisibilityExclusionSql}
			   ORDER BY p.created_at DESC, p.id DESC
			   LIMIT $1 OFFSET $2`;
			params = [candidateLimit, normalizedOffset];
		}

		let candidateRows = [];
		let hasMore = false;

		const candidateTask = (async () => {
			if (validViewerId == null && !decodedCursor && normalizedBeforeId == null && normalizedOffset === 0 && this._candidatePostsCache.expiresAt > now && this._candidatePostsCache.posts.length > 0) {
				candidateRows = this._candidatePostsCache.posts;
				hasMore = this._candidatePostsCache.hasMore === true;
			} else {
				const { rows } = await this.pool.query(query, params);
				hasMore = rows.length >= candidateLimit;
				candidateRows = rows.slice(0, candidateLimit - 1);
				if (validViewerId == null && !decodedCursor && normalizedBeforeId == null && normalizedOffset === 0) {
					this._candidatePostsCache = { posts: candidateRows, hasMore, expiresAt: now + 30000 };
				}
			}
		})();

		// フォロー補完と親和性の2チャネルは閲覧者ごとに30秒保持する。
		// 入力（フォロー先・キーワード・ジャンル・ブロック）が
		// 変われば署名が変わって引き直す。候補上限は署名に入れない。
		// フォロー補完は上限の最大値300件で引き、使うときに要求ごとの
		// followLimit で切る。主窓とマージ時の切り捨ては要求ごとの
		// candidateLimit のまま変えない。主窓と人気チャネルは従来どおり
		// 毎回引くため、新着の反映は主窓側で保たれる。
		const channelsApplicable = validViewerId != null && !decodedCursor && normalizedBeforeId == null && normalizedOffset === 0;
		const channelFollowIds = channelsApplicable
			? [...directFollows].filter((id) => Number.isSafeInteger(id) && id > 0).slice(0, 300)
			: [];
		const channelKeywords = channelsApplicable
			? [...keywordProfile.keys()].filter((key) => typeof key === 'string' && key.length > 0).slice(0, 25)
			: [];
		const channelGenreIds = channelsApplicable
			? [...new Set([...genreProfile.keys()].map((key) => String(key || '').split('/')[0]).filter(Boolean))].slice(0, 40)
			: [];
		if (!this._channelRowsCache) this._channelRowsCache = new Map();
		const channelSignature = channelsApplicable
			? [channelFollowIds.join(','), channelKeywords.join(','), channelGenreIds.join(','), excludedAuthorIds.join(',')].join('|')
			: null;
		const cachedChannels = channelsApplicable ? this._channelRowsCache.get(validViewerId) : null;
		const channelCacheHit = Boolean(cachedChannels && cachedChannels.expiresAt > now && cachedChannels.signature === channelSignature);
		let channelFetchOk = true;
		// 要求ごとのフォロー補完の上限。取得は常に最大値 300 件で行い、
		// ここで切る。マージの後で切ると、121〜300 位のフォロー行が
		// 主窓の古い行を押し出してしまう。
		const followLimit = Math.min(300, Math.max(60, Math.floor(candidateLimit / 2)));

		const followChannelTask = (async () => {
			// 直近窓だけでは取りこぼす「フォロー中ユーザーの投稿」を補完チャネルとして合流する。
			if (!channelsApplicable) return [];
			if (channelCacheHit) return cachedChannels.followedRows;
			const followIds = channelFollowIds;
			if (followIds.length === 0) return [];
			try {
				// 著者ごとに新しい順で引く。全体の上位に入る投稿は、
				// その著者の上位にも必ず入るため、結果は変わらない。
				const { rows } = await this.pool.query(
					`SELECT p.id, p.user_id, p.created_at, p.tags, p.genres,
					        COALESCE(p.like_count, 0)::int AS like_count,
					        COALESCE(p.star_count, 0)::int AS star_count,
					        COALESCE(p.repost_count, 0)::int AS repost_count,
					        COALESCE(p.reply_count, 0)::int AS reply_count,
					        COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
					 FROM unnest($1::int[]) AS f(user_id)
					 JOIN LATERAL (
					   SELECT p.id, p.user_id, p.created_at, p.tags, p.genres,
					          COALESCE(p.like_count, 0)::int AS like_count,
					          COALESCE(p.star_count, 0)::int AS star_count,
					          COALESCE(p.repost_count, 0)::int AS repost_count,
					          COALESCE(p.reply_count, 0)::int AS reply_count,
					          COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
					   FROM posts p
					   WHERE p.group_id IS NULL AND p.reply_to IS NULL
					     AND p.user_id = f.user_id
					     AND p.created_at > NOW() - INTERVAL '30 days'
					   ORDER BY p.created_at DESC, p.id DESC
					   LIMIT $2
					 ) p ON true
					 ORDER BY p.created_at DESC, p.id DESC
					 LIMIT $2`,
					[followIds, 300],
				);
				return rows;
			} catch (_) {
				channelFetchOk = false;
				return [];
			}
		})();

		const affinityChannelTask = (async () => {
			// 親和性チャネル: 新しい順の主窓では届かない、閲覧者の上位キーワード・ジャンルに
			// 一致する過去の投稿を合流する。絞り込みはタグ・ジャンルの GIN 索引が効く形で
			// アダプタ側で行い、可視性と除外の条件は主窓と完全に揃える。古い投稿は
			// 採点側の親和性の鮮度減衰で割り引かれるため、窓は90日まで広く取る。
			if (!channelsApplicable) return [];
			if (channelCacheHit) return cachedChannels.affinityRows;
			const keywords = channelKeywords;
			const genreIds = channelGenreIds;
			if (keywords.length === 0 && genreIds.length === 0) return [];
			const channelParams = [validViewerId];
			const matchClauses = [];
			if (keywords.length > 0) {
				channelParams.push(keywords);
				matchClauses.push(`p.tags ?| $${channelParams.length}::text[]`);
			}
			if (genreIds.length > 0) {
				channelParams.push(genreIds.map((id) => JSON.stringify([{ id }])));
				matchClauses.push(`p.genres @> ANY($${channelParams.length}::jsonb[])`);
			}
			channelParams.push(200);
			const limitParam = channelParams.length;
			const channelSelect = `SELECT p.id, p.user_id, p.created_at, p.tags, p.genres,
					        COALESCE(p.like_count, 0)::int AS like_count,
					        COALESCE(p.star_count, 0)::int AS star_count,
					        COALESCE(p.repost_count, 0)::int AS repost_count,
					        COALESCE(p.reply_count, 0)::int AS reply_count,
					        COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
					 FROM posts p
					 LEFT JOIN users u ON u.id = p.user_id
					 WHERE p.reply_to IS NULL AND p.user_id != $1
					   AND (p.group_id IS NULL OR EXISTS (
					     SELECT 1 FROM group_memberships gm
					     WHERE gm.group_id = p.group_id AND gm.user_id = $1 AND gm.status = 'active'
					   ))${exclusionSql}${visibilityExclusionSql}
					   AND p.created_at > NOW() - INTERVAL '90 days'`;
			try {
				// タグとジャンルの両方がある場合は分けて引いて合流する。
				// 1つの取得で両方の判定を全候補に掛けるより軽く、
				// 片方だけが索引で絞れる場合もそのまま効く。
				// 各側は取得上限までで足り、重なりは合流時に除く。
				const query = matchClauses.length > 1
					? `SELECT * FROM (
					     SELECT DISTINCT ON (id) * FROM (
					       (${channelSelect} AND (${matchClauses[0]})
					        ORDER BY p.created_at DESC, p.id DESC LIMIT $${limitParam})
					       UNION ALL
					       (${channelSelect} AND (${matchClauses[1]})
					        ORDER BY p.created_at DESC, p.id DESC LIMIT $${limitParam})
					     ) merged
					     ORDER BY id, created_at DESC
					   ) deduped
					   ORDER BY created_at DESC, id DESC
					   LIMIT $${limitParam}`
					: `${channelSelect}
					   AND (${matchClauses.join(' OR ')})
					 ORDER BY p.created_at DESC, p.id DESC
					 LIMIT $${limitParam}`;
				const { rows } = await this.pool.query(query, channelParams);
				return rows;
			} catch (_) {
				channelFetchOk = false;
				return [];
			}
		})();

		const popularityChannelTask = (async () => {
			// 人気チャネル: 直近7日の高反応投稿の共有リスト（全閲覧者共通）を合流する。
			// 共有のためグループ投稿は含めず、閲覧者ごとの除外は合流時に適用する。
			// 並びは採点の反応数と同じ重み（いいね×1・スター×1.5・リポスト×3）で決める。
			// 集計クエリが重いため、結果は裏で更新する（stale-while-revalidate）。
			// 7日窓の集計なので、鮮度は fresh 2分・stale 1時間でも利用者への影響は小さい。
			if (decodedCursor || normalizedBeforeId != null || normalizedOffset !== 0) return [];
			const POPULAR_FRESH_MS = 120000;
			const POPULAR_STALE_MS = 3600000;
			const loadPopular = async () => {
				const { rows } = await this.pool.query(
					`SELECT p.id, p.user_id, p.created_at, p.tags, p.genres,
					        COALESCE(p.like_count, 0)::int AS like_count,
					        COALESCE(p.star_count, 0)::int AS star_count,
					        COALESCE(p.repost_count, 0)::int AS repost_count,
					        COALESCE(p.reply_count, 0)::int AS reply_count,
					        COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
					 FROM posts p
					 WHERE p.group_id IS NULL AND p.reply_to IS NULL
					   AND p.created_at > NOW() - INTERVAL '7 days'
					 ORDER BY (COALESCE(p.like_count, 0) + COALESCE(p.star_count, 0) * 1.5 + COALESCE(p.repost_count, 0) * 3) DESC, p.created_at DESC, p.id DESC
					 LIMIT 100`,
				);
				return rows;
			};
			const cache = this._popularPostsCache;
			if (cache.posts.length > 0 && cache.expiresAt > now) {
				return cache.posts;
			}
			if (cache.posts.length > 0 && now - cache.expiresAt < POPULAR_STALE_MS && !cache.refreshing) {
				cache.refreshing = true;
				loadPopular()
					.then((rows) => {
						this._popularPostsCache = { posts: rows, expiresAt: Date.now() + POPULAR_FRESH_MS };
					})
					.catch(() => {
						cache.refreshing = false;
						cache.expiresAt = Date.now() + 5000;
					});
				return cache.posts;
			}
			if (cache.refreshPromise) return cache.refreshPromise;
			const promise = loadPopular()
				.then((rows) => {
					this._popularPostsCache = { posts: rows, expiresAt: Date.now() + POPULAR_FRESH_MS };
					return rows;
				})
				.catch(() => {
					if (this._popularPostsCache === cache) cache.refreshPromise = null;
					return cache.posts.length > 0 ? cache.posts : [];
				});
			cache.refreshPromise = promise;
			return promise;
		})();

		const [, followedRows, affinityRows, popularRows] = await Promise.all([
			candidateTask, followChannelTask, affinityChannelTask, popularityChannelTask,
		]);
		if (channelsApplicable && !channelCacheHit && channelFetchOk) {
			if (this._channelRowsCache.size >= 256) this._channelRowsCache.clear();
			this._channelRowsCache.set(validViewerId, {
				signature: channelSignature,
				followedRows,
				affinityRows,
				expiresAt: now + 30000,
			});
		}
		// 窓の境界は必ず主候補クエリの最古行で決める。補完チャネル（30日さかのぼり得る）を
		// マージした後の末尾を使うと、次ページがその古い位置から再開して中間の投稿を巻き飛ばす。
		const windowBoundaryRow = candidateRows.length > 0 ? candidateRows[candidateRows.length - 1] : null;
		if (followedRows.length > 0) {
			// 取得は 300 件固定のため、使う分だけ先に切ってから合流する。
			const effectiveFollowedRows = followedRows.slice(0, followLimit);
			const merged = new Map();
			for (const row of candidateRows) merged.set(Number(row.id), row);
			for (const row of effectiveFollowedRows) {
				if (!merged.has(Number(row.id))) merged.set(Number(row.id), row);
			}
			candidateRows = [...merged.values()]
				.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime() || Number(b.id) - Number(a.id))
				.slice(0, candidateLimit - 1);
		}
		// オフセットは主窓（＋フォロー補完）の件数だけで進める。チャネルで足した分まで
		// 進めると、次ページが主窓の未取得範囲を飛ばしてしまう。
		const windowRowCount = candidateRows.length;
		// 親和性・人気チャネルは主窓の外を拾うことが目的なので、フォロー補完のような
		// 新しい順への並べ直しと切り捨てはせず、各チャネルの上限の範囲で候補に足す。
		// 人気チャネルは共有リストのため、自分の投稿とブロック著者は合流時に除く
		// （グループ投稿と返信は取得時点で含まれない）。
		const channelRows = [...affinityRows];
		for (const row of popularRows) {
			const authorId = Number(row.user_id);
			if (validViewerId != null && authorId === validViewerId) continue;
			if (blockedAuthors.has(authorId)) continue;
			channelRows.push(row);
		}
		if (channelRows.length > 0) {
			const merged = new Map();
			for (const row of candidateRows) merged.set(Number(row.id), row);
			for (const row of channelRows) {
				if (!merged.has(Number(row.id))) merged.set(Number(row.id), row);
			}
			candidateRows = [...merged.values()];
		}

		// 年齢近接ボーナス用に、閲覧者と候補の投稿者の推定年齢をまとめて引く。
		// 列が無い旧 DB 等で失敗しても、おすすめ自体は止めない。
			const ageTask = (async () => {
			let viewerAgeEstimate = null;
			let authorAgeEstimates = new Map();
				if (isAgeFeaturesActive(appConfig.autoMod) && validViewerId != null && candidateRows.length > 0) {
				try {
					const authorIds = [...new Set(candidateRows.map((row) => Number(row.user_id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
					const { rows: ageRows } = await this.pool.query(
						`SELECT id, age_estimate FROM users
						 WHERE age_estimate IS NOT NULL AND id = ANY($1::int[])
						   AND EXISTS (SELECT 1 FROM users viewer
						     WHERE viewer.id = $2 AND viewer.age_estimate IS NOT NULL)`,
						[[validViewerId, ...authorIds], validViewerId],
					);
					authorAgeEstimates = new Map((ageRows || []).filter((row) => row.age_estimate != null).map((row) => [Number(row.id), Number(row.age_estimate)]));
					viewerAgeEstimate = authorAgeEstimates.get(validViewerId) ?? null;
					authorAgeEstimates.delete(validViewerId);
				} catch (err) {
					console.warn('[recommendations] Postgres age lookup failed:', err?.message || err);
					viewerAgeEstimate = null;
					authorAgeEstimates = new Map();
				}
			}
			return { viewerAgeEstimate, authorAgeEstimates };
		})();

		// 信頼スコアが負の投稿者はおすすめで沈めるため、候補の投稿者の信頼スコアをまとめて引く。
		// 失敗してもおすすめ自体は止めない。
			const trustTask = (async () => {
			let authorTrustScores = new Map();
			if (candidateRows.length > 0) {
				try {
					const authorIds = [...new Set(candidateRows.map((row) => Number(row.user_id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
						const { rows: trustRows } = await this.pool.query(
						`SELECT user_id, score FROM (
							SELECT user_id, SUM(EXP(-(CURRENT_DATE-day::date)/${TRUST_DECAY_TAU_DAYS}.0) * (CASE WHEN cap=-1 THEN positive ELSE LEAST(positive-uncapped_positive,cap)+uncapped_positive END+negative)) AS score
							FROM reputation_daily WHERE dimension = $1 AND user_id = ANY($2::int[]) GROUP BY user_id
						) s WHERE score < 0`,
						['trust', authorIds],
					);
					authorTrustScores = new Map((trustRows || []).filter((row) => Number(row.score) < 0).map((row) => [Number(row.user_id), Math.max(-50, Number(row.score))]));
				} catch (err) {
					console.warn('[recommendations] Postgres trust lookup failed:', err?.message || err);
					authorTrustScores = new Map();
				}
			}
			return authorTrustScores;
		})();

		// いいねの評価価値: 候補へのいいねを、付けた人の選択性で重み付けして合計する。
		// 重みは直近90日のいいね数 L に対して 0.1 + 0.9 / (1 + ln(1 + L)) で、配る量が
		// 増えるほど単調に軽くなり、下限0.1でゼロにはならない。失敗した場合は
		// 生カウントで採点する。
		// 付けた人の90日いいね総数は恒常カウンタ（user_like_totals）から引く。
		// 重み付けと合計はデータベース側で行い、投稿ごとの合計だけを受け取る。
		// カウンタは移行時の再計算と付与・解除のたびの増減で維持されるため、
		// 行が無い利用者は90日以内のいいねが無いものとして総数0で集計する。
		// カウンタが使えないDBでは、付けた人ごとにその場で数える。
		// 投稿ごとの合計は候補の保持と同じ30秒だけ使い回す。いいねの
		// 付け外しがあった投稿はその時点で捨てる。
		const likeWeightsTask = (async () => {
			let likeWeights = new Map();
			if (candidateRows.length > 0) {
				try {
					const postIds = [...new Set(candidateRows.map((row) => Number(row.id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
					if (!this._likeWeightCache) this._likeWeightCache = new Map();
					const likeWeightCache = this._likeWeightCache;
					if (likeWeightCache.size > 20000) {
						for (const [id, entry] of likeWeightCache) {
							if (entry.expiresAt <= now) likeWeightCache.delete(id);
						}
						if (likeWeightCache.size > 20000) likeWeightCache.clear();
					}
					const cachedWeights = new Map();
					const fetchIds = [];
					for (const postId of postIds) {
						const entry = likeWeightCache.get(postId);
						if (entry && entry.expiresAt > now) {
							if (entry.weight != null) cachedWeights.set(postId, entry.weight);
						} else {
							fetchIds.push(postId);
						}
					}
					if (fetchIds.length === 0) return cachedWeights;
					if (await this._likeTotalsReady(this.pool)) {
						const { rows: aggRows } = await this.pool.query(
							`SELECT l.post_id,
							        SUM(0.1 + 0.9 / (1 + LN(1 + COALESCE(t.total, 0)))) AS weight
							 FROM likes l
							 LEFT JOIN user_like_totals t ON t.user_id = l.user_id
							 WHERE l.post_id = ANY($1::int[])
							 GROUP BY l.post_id`,
							[fetchIds],
						);
						likeWeights = new Map();
						for (const row of aggRows || []) {
							likeWeights.set(Number(row.post_id), Number(row.weight) || 0);
						}
					} else {
						if (!this._likerTotalCache) this._likerTotalCache = new Map();
						const likerTotalCache = this._likerTotalCache;
						if (likerTotalCache.size > 20000) {
							for (const [id, entry] of likerTotalCache) {
								if (entry.expiresAt <= now) likerTotalCache.delete(id);
							}
						}
						const { rows } = await this.pool.query(
							'SELECT post_id, user_id FROM likes WHERE post_id = ANY($1::int[])',
							[fetchIds],
						);
						const likeRows = rows || [];
						const likerIds = [...new Set(likeRows.map((row) => Number(row.user_id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
						const totals = new Map();
						const uncountedIds = [];
						for (const id of likerIds) {
							const entry = likerTotalCache.get(id);
							if (entry && entry.expiresAt > now) totals.set(id, entry.total);
							else uncountedIds.push(id);
						}
						if (uncountedIds.length > 0) {
							const { rows: countRows } = await this.pool.query(
								`SELECT user_id, COUNT(*)::float AS total
								 FROM likes
								 WHERE user_id = ANY($1::int[]) AND created_at > NOW() - INTERVAL '90 days'
								 GROUP BY user_id`,
								[uncountedIds],
							);
							const fetched = new Map((countRows || []).map((row) => [Number(row.user_id), Number(row.total)]));
							for (const id of uncountedIds) {
								const total = fetched.get(id) || 0;
								likerTotalCache.set(id, { total, expiresAt: now + 600000 });
								totals.set(id, total);
							}
						}
						likeWeights = new Map();
						for (const row of likeRows) {
							const postId = Number(row.post_id);
							const total = totals.get(Number(row.user_id)) || 0;
							const weight = 0.1 + 0.9 / (1 + Math.log(1 + total));
							likeWeights.set(postId, (likeWeights.get(postId) || 0) + weight);
						}
					}
					// いいねが無い投稿は合計なしとして保持する。生カウントへの
					// 戻しは採点側の扱いのままにするため、0とは区別する。
					for (const postId of fetchIds) {
						likeWeightCache.set(postId, {
							weight: likeWeights.has(postId) ? likeWeights.get(postId) : null,
							expiresAt: now + 30000,
						});
					}
					for (const [postId, weight] of cachedWeights) likeWeights.set(postId, weight);
				} catch (err) {
					console.warn('[recommendations] Postgres like weight lookup failed:', err?.message || err);
					likeWeights = new Map();
				}
			}
			return likeWeights;
		})();

		// 表示済み（見たが反応していない）投稿は採点で割り引くため、閲覧者の
		// view 記録を候補分だけ引く。失敗してもおすすめ自体は止めない。
			const viewedTask = (async () => {
			let viewedPostIds = new Set();
			if (validViewerId != null && candidateRows.length > 0) {
				try {
					const postIds = [...new Set(candidateRows.map((row) => Number(row.id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
					viewedPostIds = await this.getViewedPostIds(validViewerId, postIds);
				} catch (err) {
					console.warn('[recommendations] Postgres impression lookup failed:', err?.message || err);
					viewedPostIds = new Set();
				}
			}
			return viewedPostIds;
		})();

		// 発見枠で露出の少ない著者を優先するため、候補の投稿者の直近30日の
		// 表示回数をまとめて引く。発見枠が発動し得る場合だけ引く。
		// 集計は著者単位で60秒保持し、期限切れ分と未取得分は待たずに
		// 裏で引き直す。露出数は発見枠の割り引きにだけ使う近似値で、
		// 引き直しが終わるまでの遅れは並びに影響しない。集計の初回は
		// 候補著者の投稿をまとめて読むため、応答を待たせない。
			const exposureTask = (async () => {
			let authorExposureCounts = new Map();
			if (validViewerId != null && directFollows.size >= 5 && candidateRows.length > 0) {
				try {
					if (!this._authorExposureCache) this._authorExposureCache = new Map();
					const exposureCache = this._authorExposureCache;
					if (exposureCache.size > 5000) {
						for (const [id, entry] of exposureCache) {
							if (entry.expiresAt + 600000 <= now) exposureCache.delete(id);
						}
					}
					const authorIds = [...new Set(candidateRows.map((row) => Number(row.user_id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
					const refreshIds = [];
					for (const id of authorIds) {
						const entry = exposureCache.get(id);
						if (entry && entry.expiresAt > now) {
							authorExposureCounts.set(id, entry.views);
						} else if (entry) {
							authorExposureCounts.set(id, entry.views);
							if (!entry.refreshing) refreshIds.push(id);
						} else {
							refreshIds.push(id);
						}
					}
					if (refreshIds.length > 0) {
						for (const id of refreshIds) {
							const entry = exposureCache.get(id);
							if (entry) entry.refreshing = true;
							else exposureCache.set(id, { views: 0, expiresAt: now + 5000, refreshing: true });
						}
						// 著者ごとに索引だけで合計する。まとめて引く形は
						// 投稿本体の読み取りに化ける場合がある。
						void this.pool.query(
							`SELECT a.user_id, COALESCE(s.views, 0)::float AS views
							 FROM unnest($1::int[]) AS a(user_id)
							 LEFT JOIN LATERAL (
								SELECT SUM(impression_view_count) AS views FROM posts
								WHERE user_id = a.user_id AND created_at > NOW() - INTERVAL '30 days'
							 ) s ON TRUE`,
							[refreshIds],
						).then(({ rows: exposureRows }) => {
							const fetched = new Map((exposureRows || []).map((row) => [Number(row.user_id), Number(row.views)]));
							const fetchedAt = Date.now();
							for (const id of refreshIds) {
								exposureCache.set(id, { views: fetched.get(id) || 0, expiresAt: fetchedAt + 60000 });
							}
						}).catch(() => {
							for (const id of refreshIds) {
								const entry = exposureCache.get(id);
								if (entry) {
									entry.refreshing = false;
									entry.expiresAt = Date.now() + 5000;
								}
							}
						});
					}
				} catch (err) {
					console.warn('[recommendations] Postgres author exposure lookup failed:', err?.message || err);
					authorExposureCounts = new Map();
				}
			}
			return authorExposureCounts;
		})();

		// 拡張フォローは候補の著者についてだけ判定する。全二段先を
		// 列挙するとフォロー先の数に比例して重くなり、上限で切り捨てると
		// 候補の著者が偶然外れる。著者単位の判定は候補数で有界である。
		// 判定結果は閲覧者ごとに60秒保持し、繰り返しの取得では引かない。
		const extendedTask = (async () => {
			if (validViewerId == null || candidateRows.length === 0) return new Set();
			const authorIds = [...new Set(candidateRows.map((row) => Number(row.user_id))
				.filter((id) => Number.isSafeInteger(id) && id > 0 && id !== validViewerId && !directFollows.has(id)))];
			if (authorIds.length === 0) return new Set();
			const result = new Set();
			const nowMs = Date.now();
			if (!this._extendedFollowCache) this._extendedFollowCache = new Map();
			let entry = this._extendedFollowCache.get(validViewerId);
			if (!entry || entry.expiresAt <= nowMs) {
				entry = { expiresAt: nowMs + 60000, known: new Map() };
				this._extendedFollowCache.set(validViewerId, entry);
				if (this._extendedFollowCache.size > 1000) {
					for (const [viewerId, cached] of this._extendedFollowCache) {
						if (cached.expiresAt <= nowMs) this._extendedFollowCache.delete(viewerId);
					}
					while (this._extendedFollowCache.size > 1000) {
						this._extendedFollowCache.delete(this._extendedFollowCache.keys().next().value);
					}
				}
			}
			const unknownIds = [];
			for (const id of authorIds) {
				const known = entry.known.get(id);
				if (known === undefined) unknownIds.push(id);
				else if (known) result.add(id);
			}
			if (unknownIds.length === 0) return result;
			try {
				// フォロー先の一覧を渡し、候補のフォロワーの中にいるかで判定する。
				// 見つかった時点で止められるため、二段先の全列挙より軽い。
				const followIds = [...directFollows]
					.filter((followId) => Number.isSafeInteger(followId) && followId > 0);
				const { rows } = followIds.length === 0
					? { rows: [] }
					: followIds.length > 20000
						? await this.pool.query(
							`SELECT cand.id AS user_id
							 FROM unnest($2::int[]) AS cand(id)
							 WHERE EXISTS (
							   SELECT 1 FROM follows f2
							   JOIN follows f1 ON f1.follower_id = $1 AND f1.following_id = f2.follower_id
							   WHERE f2.following_id = cand.id
							 )`,
							[validViewerId, unknownIds],
						)
						: await this.pool.query(
							`SELECT cand.id AS user_id
							 FROM unnest($2::int[]) AS cand(id)
							 WHERE EXISTS (
							   SELECT 1 FROM follows f2
							   WHERE f2.follower_id = ANY($1::int[]) AND f2.following_id = cand.id
							 )`,
							[followIds, unknownIds],
						);
				const found = new Set((rows || []).map((row) => Number(row.user_id)));
				if (entry.known.size + unknownIds.length > 5000) entry.known.clear();
				for (const id of unknownIds) {
					entry.known.set(id, found.has(id));
					if (found.has(id)) result.add(id);
				}
				return result;
			} catch (err) {
				console.warn('[recommendations] Postgres extended follow lookup failed:', err?.message || err);
				return result;
			}
		})();

			// 候補が揃った後の付随取得は互いに独立なので並行に進める。
		const [
			{ viewerAgeEstimate, authorAgeEstimates },
			authorTrustScores,
			likeWeights,
			viewedPostIds,
			authorExposureCounts,
			extendedFollowIds,
		] = await Promise.all([ageTask, trustTask, likeWeightsTask, viewedTask, exposureTask, extendedTask]);
		extendedFollows = extendedFollowIds;

		// 共通の採点ユーティリティで Node.js サーバー上で高速にスコアリングする。
		// 親和性は投稿の経過時間でも割り引く（半減期48時間）。一致だけで古い投稿が
		// 新しい投稿を押し出さないようにするためで、候補の集め方は変えない。
		// 反応数の飽和スケールは、重み付きいいねが典型的に生カウントの約3分の1に
		// 圧縮される分に合わせて 8 から 3 に置く。
		const scored = scoreRecommendedPosts(candidateRows, {
			viewerId: validViewerId,
			keywordProfile,
			genreProfile,
			directFollows,
			extendedFollows,
			reactedPostIds,
			dislikedPostIds,
			dislikedAuthorCounts,
			negativeTagCounts,
			blockedAuthors,
			viewerAgeEstimate,
			authorAgeEstimates,
			authorTrustScores,
			now,
			limit: normalizedLimit,
			affinityHalfLifeHours: 48,
			genreHalfLifeHours: 48,
			likeWeights,
			engagementScale: 3,
			viewedPostIds,
			authorDecayPerExtra: 0.7,
			authorDecayFloor: 0.3,
			authorExposureCounts,
		});

		const selectedIds = scored.map((s) => s.id);
		const lastCandidateId = windowBoundaryRow ? Number(windowBoundaryRow.id) : null;
		return {
			ids: selectedIds,
			has_more: hasMore,
			next_cursor: hasMore && lastCandidateId
				? (encodePostCursor(windowBoundaryRow) || lastCandidateId)
				: null,
			next_offset: normalizedOffset + windowRowCount,
			use_offset_pagination: normalizedBeforeId == null && !decodedCursor,
		};
	}

	async getRelatedPostIds({ postId, limit = 30, offset = 0, cursor = null, keyset = false, viewerId = null } = {}) {
		const normalizedPostId = Number(postId);
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
		const normalizedOffset = Math.max(0, Number(offset) || 0);
		const emptyPage = { ids: [], has_more: false, next_cursor: null, next_offset: normalizedOffset, use_offset_pagination: true };
		if (!Number.isSafeInteger(normalizedPostId) || normalizedPostId <= 0) return emptyPage;
		const decodedCursor = typeof cursor === 'string' && cursor.trim()
			? decodePostCursor(cursor.trim())
			: null;
		const cursorScore = Number.isInteger(decodedCursor?.position) ? decodedCursor.position : null;
		const cursorTime = cursorScore != null ? new Date(decodedCursor.createdAt).getTime() : NaN;
		const cursorId = cursorScore != null && !Number.isNaN(cursorTime)
			&& Number.isInteger(decodedCursor.id) && decodedCursor.id > 0
			? decodedCursor.id
			: null;
		const keysetMode = keyset === true || cursorId != null;
		// 閲覧者のブロック・ミュート一覧は一度だけ取り、走査行ごとの
		// 判定にしない。取得は60秒キャッシュの裏にある。
		const parsedViewerId = Number(viewerId);
		const validViewerId = Number.isSafeInteger(parsedViewerId) && parsedViewerId > 0 ? parsedViewerId : null;
		const [viewerBlockIds, viewerMuteIds] = validViewerId != null
			? await Promise.all([this._getViewerBlockIds(validViewerId), this._getViewerMuteIds(validViewerId)])
			: [null, null];
		const viewerFlags = {
			block: true, locked: true, scheduled: true, shadow: true, muted: true,
			...(viewerBlockIds != null ? { viewerBlockIds } : {}),
			...(viewerMuteIds != null ? { viewerMuteIds } : {}),
		};

		const { rows: targetRows } = await this.pool.query(
			'SELECT tags, genres, reply_to FROM posts WHERE id = $1 LIMIT 1',
			[normalizedPostId],
		);
		if (targetRows.length === 0) return emptyPage;
		const targetTags = normalizePostTags(targetRows[0].tags);
		const targetGenreIds = normalizePostGenres(targetRows[0].genres).map((genre) => genre.id);
		if (targetTags.length === 0 && targetGenreIds.length === 0) return emptyPage;

		// 対象ポスト自身・祖先・スレッド内の返信と、それらへのリポストは関連から除く。
		// 候補はルート投稿だけなので、スレッド内の返信そのものは候補にならない。
		// 除外が要るのは対象と祖先、およびそれらとスレッド内返信へのリポストだけであり、
		// スレッド全体は列挙しない。リポスト先がスレッド内かどうかは、リポスト先から
		// 親を辿って対象へ届くかで判定する。
		const genreProbes = targetGenreIds.map((id) => JSON.stringify([{ id }]));

		// スコアは共通タグ数×4＋共通ジャンル数×2＋関与数の合計÷3で、共通分には
		// 上限がある。関与数の合計を100単位の段に分けた降順でルート投稿を
		// 辿れば、残りの候補が取得範囲へ入り得なくなった時点で止められ、
		// 候補全体を読まずに済む。段が0の候補は共通分の上限に100÷3を足した
		// 値を超えないため、その値より高い取得範囲が確定すれば辿らなくてよい。
		// 証明できない場合は候補を GIN インデックスで絞る従来の取得へ戻る。
		let rows = null;
		const want = normalizedOffset + normalizedLimit + 1;
		if (!keysetMode && want <= 16384 && await this._relatedScanReady()) {
			const maxBonus = targetTags.length * 4 + targetGenreIds.length * 2;
			const sumSql = '((COALESCE(p.impression_view_count, 0) + COALESCE(p.impression_reaction_count, 0) + COALESCE(p.impression_detail_count, 0)))';
			const bucketSql = `(${sumSql} / 100)`;
			const ancestorIds = new Set();
			if (targetRows[0].reply_to != null) {
				const { rows: ancestorRows } = await this.pool.query(
					`WITH RECURSIVE ancestor_ids AS (
						SELECT reply_to AS id FROM posts WHERE id = $1 AND reply_to IS NOT NULL
						UNION
						SELECT p.reply_to FROM posts p JOIN ancestor_ids a ON p.id = a.id WHERE p.reply_to IS NOT NULL
					)
					SELECT id FROM ancestor_ids`,
					[normalizedPostId],
				);
				for (const row of ancestorRows) ancestorIds.add(Number(row.id));
			}
			const scanCap = Math.min(want + 8192, 16384);
			const candidates = [];
			let scanned = 0;
			let cursor = null;
			let proven = false;
			let exhausted = false;
			while (scanned < scanCap) {
				const batchSize = Math.min(8192, scanCap - scanned, Math.max(256, want - candidates.length));
				const batchValues = [targetTags.length > 0 ? targetTags : genreProbes];
				const candidateSql = targetTags.length > 0
					? '(p.tags ?| $1::text[])'
					: '(p.genres @> ANY($1::jsonb[]))';
				const batchScoreSql = relatedScoreSql('p', targetTags, targetGenreIds, batchValues);
				batchValues.push(batchSize);
				const limitIdx = batchValues.length;
				let cursorSql = '';
				if (cursor) {
					batchValues.push(cursor.bucket, cursor.createdAt, cursor.id);
					cursorSql = ` AND (${bucketSql}, p.created_at, p.id) < ($${batchValues.length - 2}, $${batchValues.length - 1}, $${batchValues.length})`;
				}
				const viewerClause = this._viewerPostExclusionSql('p', batchValues, viewerId,
					viewerFlags);
				const { rows: batch } = await this.pool.query(
					`SELECT p.id, p.created_at, p.repost_to,
						${sumSql} AS impression_sum,
						${candidateSql} AS is_candidate,
						CASE WHEN ${candidateSql} THEN ${batchScoreSql} ELSE 0 END AS related_score
					FROM posts p
					WHERE p.reply_to IS NULL AND ${bucketSql} > 0${viewerClause ? ` AND ${viewerClause}` : ''}${cursorSql}
					ORDER BY ${bucketSql} DESC, p.created_at DESC, p.id DESC
					LIMIT $${limitIdx}`,
					batchValues,
				);
				if (batch.length === 0) { exhausted = true; break; }
				scanned += batch.length;
				const last = batch[batch.length - 1];
				cursor = {
					bucket: Math.trunc((Number(last.impression_sum) || 0) / 100),
					createdAt: last.created_at,
					id: Number(last.id),
				};

				const fresh = [];
				for (const row of batch) {
					const id = Number(row.id);
					if (!row.is_candidate || id === normalizedPostId || ancestorIds.has(id)) continue;
					const repostTo = row.repost_to == null ? null : Number(row.repost_to);
					if (repostTo != null && (repostTo === normalizedPostId || ancestorIds.has(repostTo))) continue;
					row.related_score = Number(row.related_score);
					row.related_time = new Date(row.created_at).getTime();
					fresh.push(row);
				}
				// リポスト先がスレッド内の返信である候補を除く。判定は
				// リポスト先から親を辿って対象へ届くかで、候補分だけ行う。
				const repostTargets = [...new Set(fresh
					.map((row) => (row.repost_to == null ? null : Number(row.repost_to)))
					.filter((id) => id != null))];
				if (repostTargets.length > 0) {
					const { rows: threadRows } = await this.pool.query(
						`WITH RECURSIVE up(root_id, id) AS (
							SELECT p.id, p.reply_to FROM posts p
							WHERE p.id = ANY($1::int[]) AND p.reply_to IS NOT NULL
							UNION
							SELECT up.root_id, p.reply_to FROM posts p
							JOIN up ON p.id = up.id WHERE p.reply_to IS NOT NULL
						)
						SELECT DISTINCT root_id FROM up WHERE id = $2`,
						[repostTargets, normalizedPostId],
					);
					const threadIds = new Set(threadRows.map((row) => Number(row.root_id)));
					for (const row of fresh) {
						if (row.repost_to == null || !threadIds.has(Number(row.repost_to))) candidates.push(row);
					}
				} else {
					candidates.push(...fresh);
				}

				if (batch.length < batchSize) { exhausted = true; break; }
				if (candidates.length >= want) {
					const scores = candidates.map((row) => row.related_score).sort((x, y) => y - x);
					if (((cursor.bucket + 1) * 100) / 3 + maxBonus < scores[want - 1] - 1e-9) { proven = true; break; }
				} else if (candidates.length === 0
					|| scanned + Math.ceil(((want - candidates.length) * scanned) / candidates.length) > scanCap) {
					// この密度では上限まで辿っても取得範囲に届かないため、
					// 早めに従来の取得へ戻る。
					break;
				}
			}
			if (!proven && exhausted && candidates.length >= want) {
				const scores = candidates.map((row) => row.related_score).sort((x, y) => y - x);
				if (scores[want - 1] > maxBonus + 100 / 3 + 1e-9) proven = true;
			}
			if (proven) {
				rows = [...candidates].sort(compareRelatedRows)
					.slice(normalizedOffset, normalizedOffset + normalizedLimit + 1);
			}
		}
		if (!rows) {
			const hasKeysetCursor = keysetMode && cursorId != null;
			const values = hasKeysetCursor
				? [normalizedPostId, targetTags, normalizedLimit + 1, 0, genreProbes,
					cursorScore, new Date(cursorTime).toISOString(), cursorId]
				: [normalizedPostId, targetTags, normalizedLimit + 1, keysetMode ? 0 : normalizedOffset, genreProbes];
			// スコアは候補を絞る段階で計算し、タグとジャンルの本体は
			// 候補の保持へ持ち込まない。候補の実体化は、順序走査で
			// 全件にタグ判定を掛ける計画へ化けないために残す。
			const scoreSql = relatedScoreTimes3Sql('p', targetTags, targetGenreIds, values);
			const viewerClause = this._viewerPostExclusionSql('p', values, viewerId,
				viewerFlags);
			({ rows } = await this.pool.query(
			`WITH RECURSIVE ancestor_ids AS (
				SELECT reply_to AS id FROM posts WHERE id = $1 AND reply_to IS NOT NULL
				UNION
				SELECT p.reply_to FROM posts p JOIN ancestor_ids a ON p.id = a.id WHERE p.reply_to IS NOT NULL
			),
			candidates AS MATERIALIZED (
				SELECT p.id, p.created_at, p.repost_to, ${scoreSql} AS related_score
				FROM posts p
				WHERE p.reply_to IS NULL
				  AND p.id <> $1
				  AND p.id NOT IN (SELECT id FROM ancestor_ids)
				  AND (
					(COALESCE(array_length($2::text[], 1), 0) > 0 AND p.tags ?| $2::text[])
					OR (
						COALESCE(array_length($2::text[], 1), 0) = 0
						AND p.genres @> ANY($5::jsonb[])
					)
				  )
				  ${viewerClause ? `AND ${viewerClause}` : ''}
			)
			SELECT ${keysetMode ? 'c.id, c.related_score, c.created_at' : 'c.id'}
			FROM candidates c
			WHERE (c.repost_to IS NULL
			   OR (
				c.repost_to <> $1
				AND c.repost_to NOT IN (SELECT id FROM ancestor_ids)
				AND NOT EXISTS (
					WITH RECURSIVE up(id) AS (
						SELECT p.reply_to FROM posts p
						WHERE p.id = c.repost_to AND p.reply_to IS NOT NULL
						UNION
						SELECT p.reply_to FROM posts p JOIN up ON p.id = up.id
						WHERE p.reply_to IS NOT NULL
					)
					SELECT 1 FROM up WHERE up.id = $1
				)
			   ))
			${hasKeysetCursor ? 'AND (c.related_score, c.created_at, c.id) < ($6, $7, $8)' : ''}
			ORDER BY c.related_score DESC, c.created_at DESC, c.id DESC
			LIMIT $3 OFFSET $4`,
				values,
			));
		}
		const pageRows = rows.slice(0, normalizedLimit);
		if (keysetMode) {
			const tiers = {};
			for (const row of pageRows) tiers[Number(row.id)] = Number(row.related_score);
			const lastRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : null;
			return {
				ids: pageRows.map((row) => Number(row.id)),
				has_more: rows.length > normalizedLimit,
				next_cursor: rows.length > normalizedLimit && lastRow
					? (encodePostCursor(
						{ id: Number(lastRow.id), created_at: lastRow.created_at },
						Number(lastRow.related_score),
					) || null)
					: null,
				next_offset: null,
				use_offset_pagination: false,
				tiers,
			};
		}
		return {
			ids: pageRows.map((row) => Number(row.id)),
			has_more: rows.length > normalizedLimit,
			next_cursor: null,
			next_offset: normalizedOffset + pageRows.length,
			use_offset_pagination: true,
		};
	}

	async getProfilePostIds({ userId, subType = 'all', order = 'latest', limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null, viewerId = null } = {}) {
		if (order !== 'latest') { beforeId = null; cursor = null; cursorCreatedAt = null; cursorId = null; }
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		const normalizedOffset = decodedCursor ? 0 : Math.max(0, Number(offset) || 0);
		const normalizedBeforeId = Number.isInteger(Number(beforeId)) && Number(beforeId) > 0
			? Number(beforeId)
			: null;
		const values = [Number(userId)];
		const orderSql = order === 'oldest' ? 'created_at ASC, id ASC' : order === 'recommended' ? '(COALESCE(like_count,0)*2 + COALESCE(star_count,0)*3 + COALESCE(repost_count,0)*4 + COALESCE(reply_count,0)) DESC, created_at DESC, id DESC' : 'created_at DESC, id DESC';
		const outerOrderSql = order === 'oldest' ? 'p.created_at ASC, p.id ASC' : order === 'recommended' ? '(COALESCE(p.like_count,0)*2 + COALESCE(p.star_count,0)*3 + COALESCE(p.repost_count,0)*4 + COALESCE(p.reply_count,0)) DESC, p.created_at DESC, p.id DESC' : 'p.created_at DESC, p.id DESC';
		const clauses = ['user_id = $1', 'group_id IS NULL'];
		const viewerClause = this._viewerPostExclusionSql('', values, viewerId,
			{ block: true, locked: true, scheduled: true });
		if (viewerClause) clauses.push(viewerClause);
		if (subType === 'posts_only') clauses.push('reply_to IS NULL');
		// 反応順の返信だけの取得は、返信だけの部分索引を条件の証明に使って
		// 全返信のビットマップを作る計画に化けることがある。条件の形を
		// 変えて、その索引を証明に使わせない。意味は同じ。
		if (subType === 'replies_only') clauses.push(order === 'recommended' ? '(reply_to + 0) IS NOT NULL' : 'reply_to IS NOT NULL');
		if (decodedCursor) {
			values.push(decodedCursor.createdAt, decodedCursor.id);
			clauses.push(`(created_at, id) < ($${values.length - 1}, $${values.length})`);
		} else if (normalizedBeforeId != null) {
			values.push(normalizedBeforeId);
			clauses.push(`id < $${values.length}`);
		}
		values.push(normalizedLimit + 1);
		const limitParam = values.length;
		let offsetSql = '';
		if (normalizedBeforeId == null && !decodedCursor) {
			values.push(normalizedOffset);
			offsetSql = ` OFFSET $${values.length}`;
		}
		// 並びと取得範囲は ID と並びに要る列だけで決め、本文は取得分だけを引く。
		// 深い位置や反応順でも、飛ばす分の投稿本体を読まない。
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT id FROM posts WHERE ${clauses.join(' AND ')}
				ORDER BY ${orderSql} LIMIT $${limitParam}${offsetSql}
			)
			SELECT ${postRowColumns('p')} FROM top_ids t JOIN posts p ON p.id = t.id
			ORDER BY ${outerOrderSql}`,
			values,
		);
		await this._applyPostBodyArchive(rows);
		const normalizedRows = rows.map(normalizePostRow).filter(Boolean);
		const ids = normalizedRows.slice(0, normalizedLimit).map((post) => Number(post.id));
		return {
			ids,
			use_offset_pagination: order !== 'latest',
			posts: normalizedRows.slice(0, normalizedLimit),
			has_more: rows.length > normalizedLimit,
			next_cursor: order === 'latest' && rows.length > normalizedLimit && ids.length > 0
				? (encodePostCursor(normalizedRows[normalizedLimit - 1]) || ids[ids.length - 1])
				: null,
		};
	}

	// 検索の関連語展開に使うタグ共起。直近のポストのタグから作り、短時間は再利用する。
	async _getTagRelations() {
		if (!this._tagRelationsCache) this._tagRelationsCache = new TagRelationsCache();
		return this._tagRelationsCache.get(async () => {
			const { rows } = await this.pool.query(
				`SELECT tags FROM posts WHERE group_id IS NULL AND tags IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT ${RELATIONS_CORPUS_LIMIT}`,
			);
			return rows.map((row) => (Array.isArray(row.tags) ? row.tags : parseJsonSafe(row.tags, [])));
		});
	}

	// 詳細検索は条件の組み合わせで、順序走査も候補確認も全件走査に化ける
	// ことがある。位置判定の順序走査と候補確認型を競走させ、先に終わった
	// 方を採用する。順序走査を先に始め、すぐ終わる場合は候補確認を
	// 始めない。どちらも制限時間を超えたら従来の再実行に落とす。
	// 採用結果は条件と取得の深さの区分でしばらく再利用し、ページごとに
	// 競走を繰り返さない。
	async _runAdvancedSearchQuery(sql, values, orderedSql = null, orderedValues = null, planKey = null, depth = 0) {
		if (!orderedSql) return this._runAdvancedSearchQueryFallback(sql, values, orderedSql, orderedValues);
		if (!this._advancedSearchPlanCache) this._advancedSearchPlanCache = new Map();
		const key = planKey || `${sql}\n${values.join('\n')}`;
		const remember = (mode, ttlMs = 600000) => {
			if (this._advancedSearchPlanCache.size >= 512) this._advancedSearchPlanCache.clear();
			this._advancedSearchPlanCache.set(key, { mode, expiresAt: Date.now() + ttlMs });
		};
		// 候補確認は、一致が多い語では候補の確認自体が重く制限時間を
		// 超えることがある。その場合に順序走査まで止めると候補確認の
		// 失敗を待ってからやり直しになるため、順序走査は予算で止めない。
		const spaced = sql.includes('nyaitter_search_spaced');
		const specs = [
			{
				mode: 'ordered', sql: orderedSql, values: orderedValues, early: true,
				cancelAfterMs: 0,
				settings: "BEGIN; SET LOCAL enable_bitmapscan = off; SET LOCAL enable_seqscan = off; SET LOCAL max_parallel_workers_per_gather = 0; SET LOCAL statement_timeout = '10000ms'",
			},
			{
				mode: 'candidate', sql, values, early: false, startDelayMs: 8,
				// 索引で候補を引けない条件では候補確認が全件走査になり、
				// 順序走査と競合するだけなので競走に加えない。
				requireBitmap: true,
				// 文字間に 0 を挟んだ候補確認は、短時間で終わらなければ
				// 候補の確認自体が重い形になっている。順序走査を遅らせ
				// 続けないよう、試行として打ち切る。
				cancelAfterMs: spaced ? (depth > 100 ? 160 : 120) : 0,
				settings: "BEGIN; SET LOCAL enable_indexscan = off; SET LOCAL enable_seqscan = off; SET LOCAL max_parallel_workers_per_gather = 0; SET LOCAL statement_timeout = '5000ms'",
			},
		];
		const cached = this._advancedSearchPlanCache.get(key);
		if (cached && cached.expiresAt > Date.now()) {
			const spec = specs.find((entry) => entry.mode === cached.mode);
			try {
				return await this._withTransaction(async (client) => {
					await client.query(spec.settings.replace(/^BEGIN; /, ''));
					const { rows } = await client.query(spec.sql, spec.values);
					return rows;
				});
			} catch (error) {
				if (error?.code !== '57014') throw error;
				this._advancedSearchPlanCache.delete(key);
			}
		}
		try {
			const winner = await this._raceSearchPlans(specs);
			remember(winner.mode, winner.inconclusive && winner.mode === 'ordered' ? 60000 : 600000);
			return winner.rows;
		} catch (error) {
			if (error?.connectFailed) return this._runAdvancedSearchQueryFallback(sql, values, orderedSql, orderedValues);
			const failures = error?.failures || [];
			const orderedFailure = failures.find((failure) => failure.mode === 'ordered');
			const candidateFailure = failures.find((failure) => failure.mode === 'candidate');
			// 候補確認が使えない環境と、試行として打ち切った候補確認と
			// 競合して順序走査が制限時間を超えた場合は、順序走査を
			// 単独でやり直す。
			if (candidateFailure?.error?.code === '42883'
				|| (candidateFailure?.budgetCancelled && orderedFailure?.error?.code === '57014')) {
				const spec = specs[0];
				const rows = await this._withTransaction(async (client) => {
					await client.query(spec.settings.replace(/^BEGIN; /, ''));
					const result = await client.query(spec.sql, spec.values);
					return result.rows;
				});
				remember('ordered');
				return rows;
			}
			if (candidateFailure?.skipped) {
				// 候補確認を省いた場合は順序走査の結果だけが残る。
				if (orderedFailure?.error?.code === '57014') {
					return this._runAdvancedSearchQueryFallback(sql, values, orderedSql, orderedValues);
				}
				throw orderedFailure?.error || error;
			}
			if (failures.length > 0 && failures.every((failure) => failure.error?.code === '57014')) {
				return this._runAdvancedSearchQueryFallback(sql, values, orderedSql, orderedValues);
			}
			throw (candidateFailure || failures[0] || error).error || error;
		}
	}

	async _runAdvancedSearchQueryFallback(sql, values, orderedSql = null, orderedValues = null) {
		try {
			return await this._withTransaction(async (client) => {
				await client.query("SET LOCAL statement_timeout = '3000ms'");
				const { rows } = await client.query(sql, values);
				return rows;
			});
		} catch (error) {
			if (error?.code !== '57014') throw error;
			// 再実行にも上限を置く。制限なしに走らせると、病的な条件の
			// 検索が接続を占有し続ける。
			try {
				return await this._withTransaction(async (client) => {
					await client.query("SET LOCAL enable_indexscan = off; SET LOCAL statement_timeout = '10000ms'");
					const { rows } = await client.query(sql, values);
					return rows;
				});
			} catch (retryError) {
				if (retryError?.code !== '57014' || !orderedSql) throw retryError;
				// 候補確認が制限時間を超えた場合は、競合のない状態で
				// 順序走査を最後に試す。ここでも超えたらそのまま返す。
				return this._withTransaction(async (client) => {
					await client.query("SET LOCAL enable_bitmapscan = off; SET LOCAL enable_seqscan = off; SET LOCAL statement_timeout = '10000ms'");
					const { rows } = await client.query(orderedSql, orderedValues);
					return rows;
				});
			}
		}
	}

	// 複数のプランを実行し、先に終わった結果を返す。early のプランを先に
	// 始め、残りは startDelayMs だけ遅らせて始める。先に始めたプランが失敗したら
	// 残りをすぐ始める。負けた方は接続を保持したまま打ち切りを送るため、
	// 打ち切りが別のクエリに当たることはない。
	async _raceSearchPlans(specs, earlyDelayMs = 8) {
		try {
			await Promise.all(specs.map(async (spec) => {
				spec.client = await this.pool.connect();
			}));
		} catch (_) {
			for (const spec of specs) spec.client?.release();
			const error = new Error('search plan race could not connect');
			error.connectFailed = true;
			throw error;
		}
		const run = (spec) => (async () => {
			const { client, settings } = spec;
			if (settings) await client.query(settings);
			try {
				if (spec.requireBitmap) {
					// 候補を索引で引く形にならない場合は実行しない。
					const explained = await client.query(`EXPLAIN ${spec.sql}`, spec.values);
					const plan = explained.rows.map((row) => row['QUERY PLAN'] || '').join('\n');
					if (plan && !plan.includes('Bitmap')) {
						const skipped = new Error('candidate plan does not use an index');
						skipped.planSkipped = true;
						throw skipped;
					}
				}
				const { rows } = await client.query(spec.sql, spec.values);
				if (settings) await client.query('COMMIT');
				return { mode: spec.mode, rows };
			} catch (error) {
				if (settings) {
					try {
						await client.query('ROLLBACK');
					} catch (_) {
						// 元のエラーを優先する。
					}
				}
				throw error;
			}
		})();
		const attempts = specs.map((spec) => ({
			...spec,
			promise: null,
			started: false,
			done: false,
			timer: null,
			startDelayMs: spec.startDelayMs ?? (spec.early ? 0 : earlyDelayMs),
		}));
		const startAttempt = (attempt) => {
			if (attempt.started || attempt.done) return;
			attempt.started = true;
			if (attempt.timer) clearTimeout(attempt.timer);
			if (attempt.cancelAfterMs > 0) {
				attempt.cancelTimer = setTimeout(() => {
					attempt.budgetCancelled = true;
					if (attempt.client.processID) {
						this.pool.query('SELECT pg_cancel_backend($1)', [attempt.client.processID])
							.catch(() => {});
					}
				}, attempt.cancelAfterMs);
			}
			attempt.promise = run(attempt);
			attempt.settled = attempt.promise.then(
				(result) => { attempt.done = true; if (attempt.cancelTimer) clearTimeout(attempt.cancelTimer); return { ok: true, mode: attempt.mode, rows: result.rows }; },
				(error) => { attempt.done = true; if (attempt.cancelTimer) clearTimeout(attempt.cancelTimer); return { ok: false, mode: attempt.mode, error, budgetCancelled: Boolean(attempt.budgetCancelled), skipped: Boolean(error?.planSkipped) }; },
			);
		};
		const releaseAll = () => {
			for (const attempt of attempts) {
				if (attempt.timer) clearTimeout(attempt.timer);
				if (attempt.cancelTimer) clearTimeout(attempt.cancelTimer);
				attempt.client.release();
			}
		};
		const raceStartedAt = Date.now();
		for (const attempt of attempts) {
			if (attempt.startDelayMs <= 0) startAttempt(attempt);
			else attempt.timer = setTimeout(() => startAttempt(attempt), attempt.startDelayMs);
		}
		let first = null;
		const failures = [];
		while (!first) {
			const pending = attempts.filter((attempt) => attempt.started && !attempt.done);
			const waiting = attempts.filter((attempt) => !attempt.started && !attempt.done);
			if (pending.length === 0 && waiting.length === 0) break;
			const racers = pending.map((attempt) => attempt.settled);
			let timer = null;
			if (waiting.length > 0) {
				const nextDelay = Math.max(0, Math.min(...waiting.map((attempt) => attempt.startDelayMs)) - (Date.now() - raceStartedAt));
				racers.push(new Promise((resolve) => {
					timer = setTimeout(() => resolve(null), nextDelay);
				}));
			}
			const settled = await Promise.race(racers);
			if (timer) clearTimeout(timer);
			if (!settled) continue;
			if (settled.ok) {
				first = settled;
			} else {
				failures.push(settled);
				for (const attempt of waiting) startAttempt(attempt);
			}
		}
		if (!first) {
			releaseAll();
			const error = new Error('all search plans failed');
			error.failures = failures;
			throw error;
		}
		const winner = attempts.find((attempt) => attempt.mode === first.mode);
		// 他のプランが予算で打ち切られたか、まだ終わっていない場合は、
		// 勝敗が確定していない。候補確認が冷えていただけの可能性が
		// あるため、採用結果の再利用は短時間に限る。
		const inconclusive = attempts.some((attempt) => attempt.mode !== first.mode
			&& (attempt.budgetCancelled || (attempt.started && !attempt.done)));
		winner.client.release();
		for (const loser of attempts) {
			if (loser.mode === first.mode) continue;
			if (loser.timer) clearTimeout(loser.timer);
			if (loser.cancelTimer) clearTimeout(loser.cancelTimer);
			if (!loser.started || loser.done) {
				loser.done = true;
				loser.client.release();
				continue;
			}
			(async () => {
				if (loser.client.processID) {
					await this.pool.query('SELECT pg_cancel_backend($1)', [loser.client.processID])
						.catch(() => {});
				}
				await loser.settled;
				loser.client.release();
			})().catch(() => {});
		}
		return { ...first, inconclusive };
	}

	// 単純検索の実行。候補確認型のプランは一致件数の見積もりが外れると
	// 候補を全件確認するため、新しい順の索引走査で必要件数だけ拾う方が
	// 速い場合がある。順序走査側は部分文字列の位置判定で照合し、
	// パターン照合より速く判定する。
	// 通常プランが順序走査を選ぶ場合は順序走査だけを実行する。
	// 候補確認型の場合は、希少語では通常プランが速く、候補が多い語では
	// 順序走査が速いため、見積もりでは判別できない。順序走査を先に始め、
	// 終わらなければ通常プランも始めて、先に終わった方を採用する。
	// 先頭の trigram が重い語では、部分文字列で候補を絞るプランも競走に
	// 加える。trigram を作れない語は文字間に 0 を挟んだ形の候補確認と競走させる。
	// 採用結果は語と取得の深さの区分でしばらく再利用し、ページごとに
	// 競走を繰り返さない。
	async _runSimpleSearchQuery(sql, values, orderedSql = sql, orderedValues = values, candidate = null, planKey = null, depth = 0) {
		if (!this._simpleSearchPlanCache) this._simpleSearchPlanCache = new Map();
		const key = planKey || `${sql}\n${values.join('\n')}`;
		const cached = this._simpleSearchPlanCache.get(key);
		const remember = (mode, timeoutMs = 250, ttlMs = 600000) => {
			if (this._simpleSearchPlanCache.size >= 512) this._simpleSearchPlanCache.clear();
			this._simpleSearchPlanCache.set(key, { mode, timeoutMs, expiresAt: Date.now() + ttlMs });
		};
		const runOrdered = (timeoutMs = 60) => this._withTransaction(async (client) => {
			await client.query(
				`SET LOCAL enable_bitmapscan = off; SET LOCAL enable_seqscan = off; SET LOCAL statement_timeout = '${timeoutMs}ms'`,
			);
			const { rows } = await client.query(orderedSql, orderedValues);
			return rows;
		});
		// 通常プランの再実行にも上限を置く。
		const runPlain = () => this._withTransaction(async (client) => {
			await client.query("SET LOCAL statement_timeout = '10000ms'");
			const { rows } = await client.query(sql, values);
			return rows;
		});
		// 候補確認型のプランは順序走査に化けないよう索引走査を止め、
		// 候補が膨らんだ場合は制限時間で打ち切る。
		const runCandidate = candidate ? (timeoutMs) => this._withTransaction(async (client) => {
			await client.query(
				`SET LOCAL enable_indexscan = off; SET LOCAL enable_seqscan = off; SET LOCAL statement_timeout = '${timeoutMs}ms'`,
			);
			const { rows } = await client.query(candidate.sql, candidate.values);
			return rows;
		}) : null;
		// 最終実行が制限時間を超えたら、もう一方の形で引き直す。
		// 採用済みプランが冷態や密度の変化で合わなくなっても、
		// 制限時間のエラーがそのまま利用者へ返らないようにする。
		const runFinal = async (first, second) => {
			try {
				return await first();
			} catch (error) {
				if (error?.code !== '57014' || !second) throw error;
				return second();
			}
		};
		if (cached && cached.expiresAt > Date.now()) {
			if (cached.mode === 'plain') {
				try {
					return await runPlain();
				} catch (error) {
					if (error?.code !== '57014') throw error;
					this._simpleSearchPlanCache.delete(key);
					const rows = await runOrdered(10000);
					remember('ordered', 10000, 60000);
					return rows;
				}
			}
			const runCached = candidate && cached.mode === candidate.mode
				? () => runCandidate(cached.timeoutMs || 250)
				: () => runOrdered(cached.timeoutMs || 250);
			try {
				return await runCached();
			} catch (error) {
				if (error?.code !== '57014') throw error;
				// 深さや密度が変わって採用プランが合わなくなった場合は、
				// 次回に競走し直す。今回は残りの方式で結果を返す。
				this._simpleSearchPlanCache.delete(key);
				return candidate?.mode === 'spaced'
					? runOrdered(30000)
					: runFinal(runPlain, () => runOrdered(10000));
			}
		}
		if (candidate?.mode === 'spaced') {
			// 短い語の通常プランは候補確認にならないため競走に加えない。
			return this._raceSimpleSearchPlans(sql, values, orderedSql, orderedValues, candidate, remember, runPlain, runOrdered, depth);
		}
		let plan;
		try {
			const { rows } = await this.pool.query(`EXPLAIN ${sql}`, values);
			plan = rows.map((row) => row['QUERY PLAN']).join('\n');
		} catch (_) {
			return runFinal(runPlain, () => runOrdered(10000));
		}
		if (!plan.includes('Bitmap')) {
			// 通常プランも順序走査で、本文を毎行読む分だけ遅い。競走させると
			// 競合で順序走査が制限時間を超えるため、順序走査だけを実行する。
			try {
				const rows = await runOrdered(10000);
				remember('ordered', 10000);
				return rows;
			} catch (error) {
				this._simpleSearchPlanCache.delete(key);
				return runPlain();
			}
		}
		return this._raceSimpleSearchPlans(sql, values, orderedSql, orderedValues, candidate, remember, runPlain, runOrdered, depth);
	}

	async _raceSimpleSearchPlans(sql, values, orderedSql, orderedValues, candidate, remember, runPlain, runOrdered, depth = 0) {
		// 候補確認は、候補が多い語では確認自体が重く制限時間を超える。
		// その場合に順序走査まで止めると、残りのプランが終わるのを
		// 待つか順序走査をやり直すことになる。順序走査は予算で止めず
		// 最後まで走らせ、試行として打ち切るのは候補確認だけにする。
		const spaced = candidate?.mode === 'spaced';
		const specs = [
			{
				mode: 'ordered', sql: orderedSql, values: orderedValues, early: true,
				cancelAfterMs: 0,
				settings: "BEGIN; SET LOCAL enable_bitmapscan = off; SET LOCAL enable_seqscan = off; SET LOCAL statement_timeout = '10000ms'",
			},
		];
		if (candidate?.mode !== 'spaced') {
			specs.push({
				mode: 'plain', sql, values, early: false,
				settings: "BEGIN; SET LOCAL statement_timeout = '1000ms'",
				// 部分文字列の候補確認がある場合は、そちらが終わらない
				// ときだけ通常プランを始める。
				startDelayMs: 8 + (candidate ? (depth > 100 ? 112 : 50) : 0),
			});
		}
		if (candidate) {
			specs.push({
				mode: candidate.mode, sql: candidate.sql, values: candidate.values,
				early: false,
				// 索引で候補を引けない場合は候補確認を競走に加えない。
				requireBitmap: true,
				// 部分文字列の候補が膨らむ語では、候補確認自体が他の
				// プランを遅くするため、予算内に終わらなければ止める。
				// 深い取得では順序走査自体が長くなるため、部分文字列の
				// 候補確認には深さに応じた予算を与える。文字間に 0 を
				// 挟んだ候補確認は、一致が多い語では確認自体が桁違いに
				// 重く、深い取得でも短時間の試行に限る。
				cancelAfterMs: candidate.mode === 'substring'
					? (depth > 3000 ? 700 : depth > 100 ? 160 : 120)
					: (depth > 100 ? 160 : 120),
				startDelayMs: candidate.mode === 'substring' && depth <= 100 ? 0 : 8,
				settings: "BEGIN; SET LOCAL enable_indexscan = off; SET LOCAL enable_seqscan = off; SET LOCAL statement_timeout = '1000ms'",
			});
		}
		try {
			const winner = await this._raceSearchPlans(specs);
			remember(
				winner.mode,
				winner.mode === 'plain' ? 250 : winner.mode === 'ordered' ? 10000 : 1000,
				winner.inconclusive && winner.mode === 'ordered' ? 60000 : 600000,
			);
			return winner.rows;
		} catch (error) {
			if (candidate?.mode === 'spaced') {
				// 候補確認が使えない環境でも順序走査で同じ結果を返す。
				// 冷態の順序走査は通常の上限を超えることがあるため、
				// 最後の再実行だけ上限を広げる。
				const rows = await runOrdered(30000);
				remember('ordered', 10000);
				return rows;
			}
			if (error?.connectFailed) {
				try {
					return await runPlain();
				} catch (retryError) {
					if (retryError?.code !== '57014') throw retryError;
					return runOrdered(10000);
				}
			}
			const failures = error?.failures || [];
			// 競走では通常プランと候補確認は短い予算しか与えられていない。
			// 全て制限時間で終わった場合は、競合のない状態で通常プランを
			// 本来の上限で引き直し、それでも超えたら順序走査を試す。
			if (failures.length > 0 && failures.every((failure) => failure.error?.code === '57014')) {
				try {
					const rows = await runPlain();
					remember('plain', 250, 60000);
					return rows;
				} catch (retryError) {
					if (retryError?.code !== '57014') throw retryError;
					const rows = await runOrdered(10000);
					remember('ordered', 10000, 60000);
					return rows;
				}
			}
			const plainFailure = failures.find((failure) => failure.mode === 'plain');
			throw (plainFailure || failures[0] || error).error || error;
		}
	}

	async orderedSearchWindow(options) {
		const { sql, values } = orderedSearchSql(options, 'postgres', (params) => this._viewerPostExclusionSql(
			'p', params, options.viewerId, { block: true, locked: true, scheduled: true, groupMember: true },
		));
		const { rows } = await this.pool.query(sql, values);
		const needsRelated = options.query && !options.filters && options.phase !== 'direct';
		const related = needsRelated ? findRelatedWords(await this._getTagRelations(), options.query) : [];
		return classifySearchWindow(rows, options, related);
	}

	async searchPostIds(query, limit = 30, offset = 0, beforeId = null, viewerId = null, options = {}) {
		const q = String(query || '').trim();
		if (!q && !options.searchFilters) return { ids: [], has_more: false, next_cursor: null };
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
		const decodedCursor = options?.cursorCreatedAt && options?.cursorId
			? { createdAt: options.cursorCreatedAt, id: Number(options.cursorId) }
			: (typeof options?.cursor === 'string' && options.cursor.trim() ? decodePostCursor(options.cursor.trim()) : null);
		const normalizedOffset = decodedCursor ? 0 : Math.max(0, Number(offset) || 0);
		const normalizedBeforeId = Number.isInteger(Number(beforeId)) && Number(beforeId) > 0
			? Number(beforeId)
			: null;

		if (!options.searchFilters) {
			// カーソル文字列側にだけ残る段（関連語の段）を取り戻す。
			const rawCursor = typeof options?.cursor === 'string' && options.cursor.trim()
				? decodePostCursor(options.cursor.trim())
				: null;
			const cursorTier = rawCursor && Number.isInteger(rawCursor.position) ? rawCursor.position : null;
			try {
				return await this._searchSimplePostIds(q, {
					normalizedLimit, normalizedOffset, normalizedBeforeId, decodedCursor, cursorTier, viewerId,
				});
			} catch (error) {
				throw asSearchBusy(error);
			}
		}

		const buildAdvanced = (textForm) => {
			const values = [];
			const clauses = ['group_id IS NULL', ...(textForm === 'pattern'
				? buildSearchCandidateClauses(options.searchFilters, '', values)
				: buildPostSearchSql(options.searchFilters, { values, textForm }).clauses)];
			if (decodedCursor) {
				values.push(decodedCursor.createdAt, decodedCursor.id);
				clauses.push(`(created_at, id) < ($${values.length - 1}, $${values.length})`);
			} else if (normalizedBeforeId != null) {
				values.push(normalizedBeforeId);
				clauses.push(`id < $${values.length}`);
			}
			values.push(normalizedLimit + 1);
			const limitIdx = values.length;
			let offsetSql = '';
			if (normalizedBeforeId == null && !decodedCursor && normalizedOffset > 0) {
				values.push(normalizedOffset);
				offsetSql = ` OFFSET $${values.length}`;
			}
			const viewerClause = this._viewerPostExclusionSql('', values, viewerId,
				{ block: true, locked: true, scheduled: true, shadow: true, muted: true });
			if (viewerClause) clauses.push(viewerClause);
			return {
				sql: `SELECT id, created_at FROM posts WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${limitIdx}${offsetSql}`,
				values,
			};
		};
		const candidate = buildAdvanced('pattern');
		const ordered = buildAdvanced('position');
		const planKey = `advanced\n${JSON.stringify(options.searchFilters.tokens)}\n${searchDepthBucket(normalizedOffset + normalizedLimit)}`;
		let rows;
		try {
			rows = await this._runAdvancedSearchQuery(candidate.sql, candidate.values, ordered.sql, ordered.values, planKey, normalizedOffset + normalizedLimit);
		} catch (error) {
			throw asSearchBusy(error);
		}

		const hasMore = rows.length > normalizedLimit;
		const slice = rows.slice(0, normalizedLimit);
		const ids = slice.map((r) => Number(r.id));
		const lastRow = slice.length > 0 ? slice[slice.length - 1] : null;

		return {
			ids,
			has_more: hasMore,
			next_cursor: hasMore && lastRow
				? (encodePostCursor({ id: Number(lastRow.id), created_at: lastRow.created_at }) || ids[ids.length - 1])
				: null,
		};
	}

	// 単純検索。照合対象は表示本文（view_content）とタグだけ。
	// 関連語がある場合は、検索語そのものの一致を先、関連語の一致を後に並べる。
	// 一致件数が多い語は索引の候補を全件確認するため、同じ条件の結果を
	// 30秒だけ保持して繰り返しの検索で引き直さない。鍵に limit は入れず、
	// 未キャッシュ時は経路の上限 100 件に番兵 1 件を足した深さで引き、
	// 要求ごとの limit で切り直す。offset・beforeId・カーソル・段・
	// 閲覧者は鍵に残す。
	async _searchSimplePostIds(q, options) {
		if (!this._simpleSearchCache) this._simpleSearchCache = new Map();
		const { normalizedLimit, normalizedOffset, normalizedBeforeId, decodedCursor, cursorTier, viewerId } = options;
		const key = [
			q, normalizedOffset, normalizedBeforeId ?? '',
			decodedCursor ? `${decodedCursor.createdAt}|${decodedCursor.id}` : '',
			cursorTier ?? '',
			viewerId ?? '',
		].join('\n');
		const cached = this._simpleSearchCache.get(key);
		if (cached && cached.expiresAt > Date.now()) {
			return sliceSimpleSearchResult(cached.result, normalizedLimit);
		}
		const result = await this._searchSimplePostIdsUncached(q, {
			...options,
			normalizedLimit: 101,
			requestedLimit: normalizedLimit,
		});
		if (this._simpleSearchCache.size >= 512) this._simpleSearchCache.clear();
		this._simpleSearchCache.set(key, { result, expiresAt: Date.now() + 30000 });
		return sliceSimpleSearchResult(result, normalizedLimit);
	}

	async _searchSimplePostIdsUncached(q, { normalizedLimit, normalizedOffset, normalizedBeforeId, decodedCursor, cursorTier, viewerId, requestedLimit }) {
		// normalizedLimit は常に canonical な深さ 101。要求された limit は
		// requestedLimit に残し、プラン選択の深さ区分と競走の予算だけに使う。
		// 取得する行数・切り捨ては canonical な深さで行う。
		const planDepth = normalizedOffset + (requestedLimit ?? normalizedLimit);
		const relations = await this._getTagRelations();
		const relatedWords = findRelatedWords(relations, q);
		const tiered = relatedWords.length > 0 || cursorTier != null;

		if (!tiered) {
			const values = [`%${escapeLikePattern(q)}%`];
			const clauses = ['group_id IS NULL', `(view_content ILIKE $1 OR ${simpleTagMatchColumn(q)} ILIKE $1)`];
			const orderedClauses = ['group_id IS NULL', `(COALESCE(position(lower($1) in view_content_lower), 0) > 0 OR position(lower($1) in ${simpleOrderedTagColumn(q)}) > 0)`];
			if (decodedCursor) {
				values.push(decodedCursor.createdAt, decodedCursor.id);
				clauses.push(`(created_at, id) < ($${values.length - 1}, $${values.length})`);
				orderedClauses.push(`(created_at, id) < ($${values.length - 1}, $${values.length})`);
			} else if (normalizedBeforeId != null) {
				values.push(normalizedBeforeId);
				clauses.push(`id < $${values.length}`);
				orderedClauses.push(`id < $${values.length}`);
			}
			values.push(normalizedLimit + 1);
			const limitIdx = values.length;
			let offsetSql = '';
			if (normalizedBeforeId == null && !decodedCursor && normalizedOffset > 0) {
				values.push(normalizedOffset);
				offsetSql = ` OFFSET $${values.length}`;
			}
			const orderedValues = [q, ...values.slice(1)];
			// 候補確認プラン。候補条件と厳密条件の2つで通常プランと等価。
			// 長い語は部分文字列、trigram を作れない語は文字間に 0 を挟んだ形で引く。
			const substring = simpleSubstringCandidate(q);
			const spacedPatterns = substring ? null : spacedSearchPatterns(q);
			let candidate = null;
			if (substring || spacedPatterns) {
				const candidateValues = [];
				const candidateClause = substring
					? `(view_content ILIKE $1 OR ${simpleTagMatchColumn(q)} ILIKE $1)`
					: spacedLikeClause('', spacedPatterns, candidateValues);
				if (substring) candidateValues.push(`%${escapeLikePattern(substring)}%`);
				candidateValues.push(q);
				const queryIdx = candidateValues.length;
				const candidateClauses = [
					'group_id IS NULL',
					candidateClause,
					`(COALESCE(position(lower($${queryIdx}) in view_content_lower), 0) > 0 OR position(lower($${queryIdx}) in ${simpleOrderedTagColumn(q)}) > 0)`,
				];
				candidateValues.push(...values.slice(1));
				if (decodedCursor) candidateClauses.push(`(created_at, id) < ($${queryIdx + 1}, $${queryIdx + 2})`);
				else if (normalizedBeforeId != null) candidateClauses.push(`id < $${queryIdx + 1}`);
				const candidateLimitIdx = candidateValues.length - (offsetSql ? 1 : 0);
				const candidateOffsetIdx = candidateValues.length;
				const candidateViewerClause = this._viewerPostExclusionSql('', candidateValues, viewerId,
					{ block: true, locked: true, scheduled: true, shadow: true, muted: true });
				if (candidateViewerClause) candidateClauses.push(candidateViewerClause);
				candidate = {
					mode: substring ? 'substring' : 'spaced',
					sql: `SELECT id, created_at FROM posts WHERE ${candidateClauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${candidateLimitIdx}${offsetSql ? ` OFFSET $${candidateOffsetIdx}` : ''}`,
					values: candidateValues,
				};
			}
			const viewerClause = this._viewerPostExclusionSql('', values, viewerId,
				{ block: true, locked: true, scheduled: true, shadow: true, muted: true });
			if (viewerClause) {
				clauses.push(viewerClause);
				orderedClauses.push(viewerClause);
				orderedValues.push(...values.slice(values.length - 3));
			}
			const rows = await this._runSimpleSearchQuery(
				`SELECT id, created_at FROM posts WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${limitIdx}${offsetSql}`,
				values,
				`SELECT id, created_at FROM posts WHERE ${orderedClauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${limitIdx}${offsetSql}`,
				orderedValues,
				candidate,
				`simple\n${q}\n${searchDepthBucket(planDepth)}`,
				planDepth,
			);
			return { rows: rows.map((r) => ({ id: Number(r.id), created_at: r.created_at })) };
		}

		// 段ごとに分けて引く。並びは段の昇順・段内は新しい順で固定なので、
		// 前の段だけで必要件数が埋まれば後の段は引かずに済み、結果は変わらない。
		const words = [q, ...relatedWords];
		const baseValues = words.map((word) => `%${escapeLikePattern(word)}%`);
		const matchFor = (i) => `(view_content ILIKE $${i} OR ${simpleTagMatchColumn(words[i - 1])} ILIKE $${i})`;
		const orderedMatchFor = (i, wordIndex = i) => `(COALESCE(position(lower($${i}) in view_content_lower), 0) > 0 OR position(lower($${i}) in ${simpleOrderedTagColumn(words[wordIndex - 1])}) > 0)`;
		const tierMatch = (tier, match) => {
			if (tier === 0) return match(1);
			return relatedWords.length > 0
				? `((${relatedWords.map((_, i) => match(i + 2)).join(' OR ')}) AND NOT ${match(1)})`
				: 'FALSE';
		};
		const want = normalizedLimit + 1;
		// プラン選択の深さは要求された limit から決める。段ごとの取得は
		// canonical な深さで行うため、段1の深さも段0と同じ要求値を使う。
		const planWant = (requestedLimit ?? normalizedLimit) + 1;
		const planNeed = decodedCursor || normalizedBeforeId != null
			? planWant
			: normalizedOffset + planWant;
		const fetchTier = async (tier, need, applyCursorDate) => {
			if (need <= 0) return [];
			const values = tier === 0 ? [baseValues[0]] : [...baseValues];
			const wordCount = values.length;
			const where = ['group_id IS NULL', tierMatch(tier, matchFor)];
			const orderedWhere = ['group_id IS NULL', tierMatch(tier, orderedMatchFor)];
			if (decodedCursor && applyCursorDate) {
				values.push(decodedCursor.createdAt, decodedCursor.id);
				where.push(`(created_at, id) < ($${values.length - 1}, $${values.length})`);
				orderedWhere.push(`(created_at, id) < ($${values.length - 1}, $${values.length})`);
			} else if (!decodedCursor && normalizedBeforeId != null) {
				values.push(normalizedBeforeId);
				where.push(`id < $${values.length}`);
				orderedWhere.push(`id < $${values.length}`);
			}
			values.push(need);
			const limitIdx = values.length;
			const orderedValues = [...words.slice(0, wordCount), ...values.slice(wordCount)];
			// 候補確認プラン。段の語が全て対象の場合だけ候補条件を足す。
			// 候補は段の語の部分文字列か、trigram を作れない語では文字間に 0 を
			// 挟んだ形のいずれかで、厳密条件は段そのもの。
			const tierWords = words.slice(0, wordCount);
			const substrings = tierWords.map((word) => simpleSubstringCandidate(word));
			const spacedPatterns = tierWords.map((word) => spacedSearchPatterns(word));
			let candidate = null;
			if (substrings.every(Boolean) || spacedPatterns.every(Boolean)) {
				const useSpaced = !substrings.every(Boolean);
				const candidateWords = tier === 0 ? [1] : relatedWords.map((_, i) => i + 2);
				const candidateValues = [];
				let candidateClause;
				if (useSpaced) {
					const parts = [];
					tierWords.forEach((word, index) => {
						const clause = spacedLikeClause('', spacedPatterns[index], candidateValues);
						if (candidateWords.includes(index + 1)) parts.push(clause);
					});
					candidateClause = `(${parts.join(' OR ')})`;
				} else {
					candidateClause = `(${candidateWords.map((i) => matchFor(i)).join(' OR ')})`;
					candidateValues.push(...substrings.map((substring) => `%${escapeLikePattern(substring)}%`));
				}
				const patternCount = candidateValues.length;
				const exactMatchFor = (i) => orderedMatchFor(i + patternCount, i);
				const candidateWhere = ['group_id IS NULL', candidateClause, tierMatch(tier, exactMatchFor)];
				candidateValues.push(...tierWords, ...values.slice(wordCount));
				if (decodedCursor && applyCursorDate) {
					candidateWhere.push(`(created_at, id) < ($${patternCount + wordCount + 1}, $${patternCount + wordCount + 2})`);
				} else if (!decodedCursor && normalizedBeforeId != null) {
					candidateWhere.push(`id < $${patternCount + wordCount + 1}`);
				}
				const candidateLimitIdx = candidateValues.length;
				const candidateViewerClause = this._viewerPostExclusionSql('', candidateValues, viewerId,
					{ block: true, locked: true, scheduled: true, shadow: true, muted: true });
				if (candidateViewerClause) candidateWhere.push(candidateViewerClause);
				candidate = {
					mode: useSpaced ? 'spaced' : 'substring',
					sql: `SELECT id, created_at FROM posts WHERE ${candidateWhere.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${candidateLimitIdx}`,
					values: candidateValues,
				};
			}
			const viewerClause = this._viewerPostExclusionSql('', values, viewerId,
				{ block: true, locked: true, scheduled: true, shadow: true, muted: true });
			if (viewerClause) {
				where.push(viewerClause);
				orderedWhere.push(viewerClause);
				orderedValues.push(...values.slice(values.length - 3));
			}
			const rows = await this._runSimpleSearchQuery(
				`SELECT id, created_at FROM posts WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${limitIdx}`,
				values,
				`SELECT id, created_at FROM posts WHERE ${orderedWhere.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${limitIdx}`,
				orderedValues,
				candidate,
				`tier\n${words.join('\n')}\n${tier}\n${searchDepthBucket(planNeed)}`,
				planNeed,
			);
			return rows.map((r) => ({ id: Number(r.id), created_at: r.created_at, tier }));
		};

		let combined;
		if (decodedCursor) {
			const cursorT = cursorTier != null ? cursorTier : 0;
			combined = [];
			if (cursorT <= 0) {
				combined = await fetchTier(0, want, cursorT === 0);
				if (combined.length < want) {
					combined = combined.concat(await fetchTier(1, want - combined.length, false));
				}
			} else if (cursorT === 1) {
				combined = await fetchTier(1, want, true);
			} else {
				combined = [];
			}
		} else if (normalizedBeforeId != null) {
			combined = await fetchTier(0, want, false);
			if (combined.length < want) {
				combined = combined.concat(await fetchTier(1, want - combined.length, false));
			}
		} else {
			const need = normalizedOffset + want;
			combined = await fetchTier(0, need, false);
			if (combined.length < need) {
				combined = combined.concat(await fetchTier(1, need - combined.length, false));
			}
			combined = combined.slice(normalizedOffset, normalizedOffset + want);
		}
		// canonical な深さで引いた行をそのまま返す。呼び出し側が
		// 要求ごとの limit で切り直し、has_more・next_cursor・tiers を作る。
		return { rows: combined };
	}

	async searchPosts(query, limit = 20) {
		const result = await this.searchPostIds(query, limit, 0);
		if (!result.ids.length) return [];
		const { rows } = await this.pool.query(
			`SELECT ${postRowColumns()} FROM posts WHERE id = ANY($1::int[])`,
			[result.ids],
		);
		await this._applyPostBodyArchive(rows);
		const map = new Map(rows.map((r) => [Number(r.id), normalizePostRow(r)]));
		return result.ids.map((id) => map.get(id)).filter(Boolean);
	}

	async getReplyPostIds(parentPostId, limit = 50, offset = 0, options = {}) {
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 50, 100));
		const parsedViewerId = Number(options?.viewerId);
		const validViewerId = Number.isSafeInteger(parsedViewerId) && parsedViewerId > 0 ? parsedViewerId : null;
		const viewerBlockIds = await this._getViewerBlockIds(validViewerId);
		const viewerFlags = {
			block: true, locked: true, scheduled: true, groupMember: true, muted: true,
			...(viewerBlockIds != null ? { viewerBlockIds } : {}),
		};
		if (options?.order === 'related') {
			// 関連順は、対象ポストとの共通タグ・ジャンルによる関係性と平均関与ユーザー数のバランスで並べる。
			const normalizedOffset = Math.max(0, Number(offset) || 0);
			const { rows: targetRows } = await this.pool.query(
				'SELECT tags, genres, reply_count FROM posts WHERE id = $1 LIMIT 1',
				[Number(parentPostId)],
			);
			const targetTags = targetRows.length > 0 ? normalizePostTags(targetRows[0].tags) : [];
			const targetGenreIds = targetRows.length > 0 ? normalizePostGenres(targetRows[0].genres).map((genre) => genre.id) : [];
			const parentId = Number(parentPostId);
			const want = normalizedOffset + normalizedLimit + 1;
			const sumSql = '(COALESCE(p.impression_view_count, 0) + COALESCE(p.impression_reaction_count, 0) + COALESCE(p.impression_detail_count, 0))';
			// スコアは共通タグ数×4＋共通ジャンル数×2＋関与数の合計÷3。
			// 共通分には上限があるため、関与数の合計の降順に辿れば、
			// 残りが取得範囲へ入り得なくなった時点で止められる。
			const maxBonus = targetTags.length * 4 + targetGenreIds.length * 2;
			let rows = null;
			if (maxBonus === 0) {
				// 共通分が無い場合は関与数の合計の降順と一致する。
				const values = [parentId];
				const viewerClause = this._viewerPostExclusionSql('p', values, options?.viewerId,
					viewerFlags);
				({ rows } = await this.pool.query(
					`SELECT p.id, p.created_at FROM posts p WHERE p.reply_to = $1${viewerClause ? ' AND ' + viewerClause : ''}
					 ORDER BY ${sumSql} DESC, p.created_at DESC, p.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
					[...values, normalizedLimit + 1, normalizedOffset],
				));
			} else {
				const replyCount = Number(targetRows[0]?.reply_count) || 0;
				const scanCap = want + 8192;
				const scored = [];
				let cursor = null;
				let proven = false;
				let maxScore = -Infinity;
				let batchStep = 256;
				while (scored.length < scanCap) {
					// 取得範囲までは必ず辿るため、深い取得では1回の取得を
					// 大きくして往復を減らす。範囲を超えた分は少しずつ広げ、
					// 証明で止まれる位置を大きく行き過ぎない。
					const batchSize = Math.min(8192, Math.max(batchStep, want - scored.length));
					batchStep = Math.min(8192, batchStep * 2);
					const values = [parentId, batchSize];
					const viewerClause = this._viewerPostExclusionSql('p', values, options?.viewerId,
						viewerFlags);
					const scoreSql = relatedScoreSql('p', targetTags, targetGenreIds, values);
					let cursorSql = '';
					if (cursor) {
						values.push(cursor.sum, cursor.createdAt, cursor.id);
						cursorSql = ` AND (${sumSql}, p.created_at, p.id) < ($${values.length - 2}, $${values.length - 1}, $${values.length})`;
					}
					const { rows: batch } = await this.pool.query(
						`SELECT p.id, p.created_at, ${sumSql} AS impression_sum,
							${scoreSql} AS related_score
						FROM posts p
						WHERE p.reply_to = $1${viewerClause ? ' AND ' + viewerClause : ''}${cursorSql}
						ORDER BY ${sumSql} DESC, p.created_at DESC, p.id DESC
						LIMIT $2`,
						values,
					);
					if (batch.length === 0) { proven = true; break; }
					for (const row of batch) {
						row.related_score = Number(row.related_score);
						row.related_time = new Date(row.created_at).getTime();
						if (row.related_score > maxScore) maxScore = row.related_score;
					}
					scored.push(...batch);
					const last = batch[batch.length - 1];
					cursor = { sum: Number(last.impression_sum) || 0, createdAt: last.created_at, id: Number(last.id) };
					if (batch.length < batchSize) { proven = true; break; }
					const bound = cursor.sum / 3 + maxBonus;
					if (scored.length >= want && bound <= maxScore + 1e-9) {
						const scores = scored.map((row) => row.related_score).sort((x, y) => y - x);
						const threshold = scores[want - 1];
						if (bound < threshold - 1e-9) { proven = true; break; }
						if (bound <= threshold + 1e-9) {
							// 残りが上限と同点になるのは、共通分が最大で関与数が
							// 現在位置と同じ場合だけである。その場合、残りは
							// 現在位置より新しくならないため、同点で現在位置より
							// 新しい分と上限を超える分で取得範囲が埋まれば止められる。
							const cursorTime = new Date(cursor.createdAt).getTime();
							let preceding = 0;
							for (const row of scored) {
								if (row.related_score > threshold + 1e-9
									|| (row.related_score >= threshold - 1e-9
										&& (row.related_time > cursorTime
											|| (row.related_time === cursorTime && Number(row.id) > cursor.id)))) {
									preceding += 1;
									if (preceding >= want) break;
								}
							}
							if (preceding >= want) { proven = true; break; }
						}
					}
					// 返信が少ない場合は、残りを何度も辿るより全返信を
					// 一度に採点する方が軽い。最初の取得で絞り切れた
					// 場合はそのまま使う。
					if (!proven && replyCount > scored.length && replyCount <= 4096) break;
				}
				if (proven) {
					rows = [...scored].sort(compareRelatedRows)
						.slice(normalizedOffset, normalizedOffset + normalizedLimit + 1);
				}
			}
			if (!rows) {
				// 絞り切れない場合は全返信を採点する。
				const values = [parentId];
				const viewerClause = this._viewerPostExclusionSql('p', values, options?.viewerId,
					viewerFlags);
				const scoreSql = relatedScoreTimes3Sql('p', targetTags, targetGenreIds, values);
				values.push(normalizedLimit + 1, normalizedOffset);
				({ rows } = await this.pool.query(
					`SELECT p.id, p.created_at
					FROM posts p
					WHERE p.reply_to = $1${viewerClause ? ' AND ' + viewerClause : ''}
					ORDER BY ${scoreSql} DESC, p.created_at DESC, p.id DESC
					LIMIT $${values.length - 1} OFFSET $${values.length}`,
					values,
				));
			}
			const selectedRows = rows.slice(0, normalizedLimit);
			return {
				ids: selectedRows.map((row) => Number(row.id)),
				has_more: rows.length > normalizedLimit,
				next_cursor: null,
			};
		}
		if (options?.order === 'popular') {
			// 好評順は平均関与ユーザー数（3経路の平均）の降順。オフセットでページングする。
			const normalizedOffset = Math.max(0, Number(offset) || 0);
			const values = [Number(parentPostId)];
			const viewerClause = this._viewerPostExclusionSql('', values, options?.viewerId,
				viewerFlags);
			const { rows } = await this.pool.query(
				`SELECT id, created_at FROM posts WHERE reply_to = $1${viewerClause ? ' AND ' + viewerClause : ''}
				 ORDER BY (COALESCE(impression_view_count, 0) + COALESCE(impression_reaction_count, 0) + COALESCE(impression_detail_count, 0)) DESC,
				 created_at DESC, id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
				[...values, normalizedLimit + 1, normalizedOffset],
			);
			const selectedRows = rows.slice(0, normalizedLimit);
			return {
				ids: selectedRows.map((row) => Number(row.id)),
				has_more: rows.length > normalizedLimit,
				next_cursor: null,
			};
		}
		const cursor = options?.cursor || null;
		const cursorCreatedAt = options?.cursorCreatedAt || null;
		const cursorId = options?.cursorId || null;
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);

		if (decodedCursor) {
		const values = [Number(parentPostId), decodedCursor.createdAt, decodedCursor.id];
		const viewerClause = this._viewerPostExclusionSql('', values, options?.viewerId,
			viewerFlags);
		const { rows } = await this.pool.query(
			`SELECT id, created_at FROM posts
			 WHERE reply_to = $1 AND (created_at, id) < ($2, $3)${viewerClause ? ' AND ' + viewerClause : ''}
			 ORDER BY created_at DESC, id DESC LIMIT $${values.length + 1}`,
			[...values, normalizedLimit + 1],
		);
			const selectedRows = rows.slice(0, normalizedLimit);
			const ids = selectedRows.map((row) => Number(row.id));
			const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
			const nextCursor = rows.length > normalizedLimit && lastRow
				? (encodePostCursor(lastRow) || ids[ids.length - 1])
				: null;
			return {
				ids,
				has_more: rows.length > normalizedLimit,
				next_cursor: nextCursor,
			};
		}

	const normalizedOffset = Math.max(0, Number(offset) || 0);
	const values = [Number(parentPostId)];
	const viewerClause = this._viewerPostExclusionSql('', values, options?.viewerId,
		viewerFlags);
	const { rows } = await this.pool.query(
		`SELECT id, created_at FROM posts WHERE reply_to = $1${viewerClause ? ' AND ' + viewerClause : ''}
		 ORDER BY created_at DESC, id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
		[...values, normalizedLimit + 1, normalizedOffset],
	);
		const selectedRows = rows.slice(0, normalizedLimit);
		const ids = selectedRows.map((row) => Number(row.id));
		const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
		const nextCursor = rows.length > normalizedLimit && lastRow
			? (encodePostCursor(lastRow) || ids[ids.length - 1])
			: null;
		return {
			ids,
			has_more: rows.length > normalizedLimit,
			next_cursor: nextCursor,
		};
	}

	async getReplyCount(postId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS count FROM posts WHERE reply_to = $1',
			[Number(postId)],
		);
		return Number(rows[0]?.count || 0);
	}

	async getThreadReplyPostIds(parentPostId, limit = 50, offset = 0) {
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
		const normalizedOffset = Math.max(0, Number(offset) || 0);
		// 深さ優先の反復走査は取得範囲までの分だけを辿る。深い鎖の
		// ように1件ずつ問い合わせが続く形では走査を打ち切り、木全体を
		// 列挙する再帰 CTE に落とす。
		const walked = await this._getThreadReplyPostIdsWalk(parentPostId, normalizedLimit, normalizedOffset);
		if (walked) return walked;
		const { rows } = await this.pool.query(
			`WITH RECURSIVE reply_tree AS (
				SELECT id, reply_to, 0 AS depth, ARRAY[id] AS path
				FROM posts
				WHERE reply_to = $1
				UNION ALL
				SELECT child.id, child.reply_to, tree.depth + 1, tree.path || child.id
				FROM posts child
				JOIN reply_tree tree ON child.reply_to = tree.id
				WHERE NOT child.id = ANY(tree.path)
			)
			SELECT id FROM reply_tree
			ORDER BY path
			LIMIT $2 OFFSET $3`,
			[Number(parentPostId), normalizedLimit + 1, normalizedOffset],
		);
		return {
			ids: rows.slice(0, normalizedLimit).map((row) => Number(row.id)),
			has_more: rows.length > normalizedLimit,
		};
	}

	async _getThreadReplyPostIdsWalk(parentPostId, normalizedLimit, normalizedOffset) {
		const rootId = Number(parentPostId);
		const want = normalizedOffset + normalizedLimit + 1;
		const ids = [];
		// 子リストは親ごとに、走査で要る上限までだけ id 順に取る。
		// 上限に達した親は、実際に辿り切ったときだけ続きを取り直す。
		const childCache = new Map();
		let fetchQueries = 0;
		const fetchChildren = async (parentIds, perParentLimit = want) => {
			const targets = parentIds.filter((id) => !childCache.has(id));
			if (targets.length === 0) return;
			fetchQueries += 1;
			const { rows } = await this.pool.query(
				`SELECT a.reply_to, c.id
				 FROM unnest($1::int[]) AS a(reply_to)
				 JOIN LATERAL (
					SELECT id FROM posts WHERE reply_to = a.reply_to ORDER BY id ASC LIMIT $2
				 ) c ON TRUE`,
				[targets, perParentLimit],
			);
			for (const id of targets) childCache.set(id, { ids: [], complete: true, limitUsed: perParentLimit });
			for (const row of rows) childCache.get(Number(row.reply_to)).ids.push(Number(row.id));
			for (const id of targets) {
				const entry = childCache.get(id);
				entry.ids.sort((a, b) => a - b);
				entry.complete = entry.ids.length < entry.limitUsed;
			}
		};
		const fetchMoreChildren = async (id) => {
			fetchQueries += 1;
			const entry = childCache.get(id);
			const { rows } = await this.pool.query(
				'SELECT id FROM posts WHERE reply_to = $1 ORDER BY id ASC LIMIT $2 OFFSET $3',
				[id, want, entry.ids.length],
			);
			for (const row of rows) entry.ids.push(Number(row.id));
			entry.complete = rows.length < want;
			return rows.length;
		};
		const spineCovered = new Set();
		// 子が1件だけの鎖は、親ごとに問い合わせると鎖の長さだけ往復する。
		// 鎖の続きをまとめて辿り、各親の子リストとして保持する。最後の
		// 親の子リストは保持せず、実際に辿るときに取る。
		// 開始IDは posts.id の列型に合わせる。行が消えていても、子が
		// 残っていれば辿れるように、ID自体は失わない。
		const fetchSpine = async (startId) => {
			fetchQueries += 1;
			const cap = Math.min(4096, want - ids.length);
			const { rows } = await this.pool.query(
				`WITH RECURSIVE spine(id, depth) AS (
					SELECT COALESCE((SELECT id FROM posts WHERE id = $1), $1), 0
					UNION ALL
					SELECT nxt.id, s.depth + 1
					FROM spine s
					JOIN LATERAL (
						SELECT (array_agg(id ORDER BY id))[1] AS id, count(*) AS n
						FROM (SELECT id FROM posts WHERE reply_to = s.id ORDER BY id ASC LIMIT 2) t
					) nxt ON nxt.n = 1
					WHERE s.depth < $2
				)
				SELECT id FROM spine ORDER BY depth ASC`,
				[startId, cap],
			);
			const spineIds = rows.map((row) => Number(row.id));
			for (let i = 0; i + 1 < spineIds.length; i += 1) {
				childCache.set(spineIds[i], { ids: [spineIds[i + 1]], complete: true, limitUsed: 1 });
				spineCovered.add(spineIds[i]);
			}
		};
		// 深さ優先の前順走査。子は id 順、祖先と重なる子は辿らない。
		// 兄弟の子リストはまとめて先読みし、親ごとの件数を抑える。
		// 実際に辿る親だけ続きを取り直す。問い合わせの割に進まない
		// 形は走査を打ち切って呼び出し側の再帰 CTE に任せる。
		await fetchChildren([rootId]);
		const path = new Set();
		const stack = [{ id: rootId, i: 0 }];
		let singleChildStreak = 0;
		while (stack.length > 0 && ids.length < want) {
			// 問い合わせの割に進まない形は深い鎖か細い木で、
			// 木全体を列挙する再帰 CTE の方が速い。
			if (fetchQueries > 48 && fetchQueries * 16 > ids.length + 128 && want - ids.length > 128) return null;
			const frame = stack[stack.length - 1];
			const entry = childCache.get(frame.id);
			if (frame.i >= entry.ids.length) {
				if (!entry.complete && ids.length < want && await fetchMoreChildren(frame.id) > 0) continue;
				stack.pop();
				if (frame.id !== rootId) path.delete(frame.id);
				continue;
			}
			if (frame.i % 4096 === 0) {
				const chunk = Math.min(4096, want - ids.length);
				await fetchChildren(entry.ids.slice(frame.i, frame.i + chunk), Math.min(want, 64));
			}
			const childId = entry.ids[frame.i];
			frame.i += 1;
			if (path.has(childId)) continue;
			ids.push(childId);
			if (ids.length >= want) break;
			path.add(childId);
			if (!childCache.has(childId)) {
				await fetchChildren([childId]);
			}
			const childEntry = childCache.get(childId);
			singleChildStreak = childEntry.complete && childEntry.ids.length === 1 && !spineCovered.has(childId)
				? singleChildStreak + 1
				: 0;
			if (singleChildStreak >= 4 && want - ids.length > 16) {
				singleChildStreak = 0;
				await fetchSpine(childId);
			}
			stack.push({ id: childId, i: 0 });
		}
		const window = ids.slice(normalizedOffset, normalizedOffset + normalizedLimit + 1);
		return {
			ids: window.slice(0, normalizedLimit),
			has_more: window.length > normalizedLimit,
		};
	}

	async getPostDetail(id, currentUserId = null) {
		const { rows } = await this.pool.query(
			`SELECT ${postRowColumns('p')},
				author.id AS author_id,
				author.name AS author_name,
				author.scid AS author_scid,
				author.handle AS author_handle, author.handle_id AS author_handle_id,
				author.icon_data AS author_icon_data,
				author.bio AS author_bio,
				author.header_image AS author_header_image,
				author.verify AS author_verify,
				author.admin AS author_admin,
				author.settings AS author_settings, author.reward_badges AS author_reward_badges,
				author.block AS author_block,
				author.created_at AS author_created_at, author.shadow AS author_shadow,
				parent.id AS parent_id,
				parent.content AS parent_content,
				parent_author.id AS parent_author_id,
				parent_author.name AS parent_author_name
			 FROM posts p
			 LEFT JOIN users author ON author.id = p.user_id
			 LEFT JOIN posts parent ON parent.id = p.reply_to
			 LEFT JOIN users parent_author ON parent_author.id = parent.user_id
			 WHERE p.id = $1`,
			[Number(id)],
		);
		await this._applyPostBodyArchive(rows);
		const detail = rows[0];
		if (!detail) return null;
		const [metric] = await this.getPostMetricsBatch([Number(id)], currentUserId);

		const normalized = normalizePostRow(detail);
		return {
			...normalized,
			author: normalized.author,
			like_count: Number(metric?.like_count || 0),
			star_count: Number(metric?.star_count || 0),
			liked_by_me: Boolean(metric?.liked_by_me),
			starred_by_me: Boolean(metric?.starred_by_me),
			parent_post: detail.parent_id == null
				? null
				: {
					id: Number(detail.parent_id),
					content: detail.parent_content ? String(detail.parent_content).substring(0, 100) : '',
					author: detail.parent_author_id == null
						? null
						: { id: Number(detail.parent_author_id), name: detail.parent_author_name || '' },
				},
		};
	}

	async getTrendingPosts(limit = 20) {
		const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
		// 順位は ID と作成日時だけで決め、本文は取得分だけを引く。
		const { rows } = await this.pool.query(
			`WITH recent_posts AS (
				SELECT id, created_at
				FROM posts
				WHERE group_id IS NULL
				  AND reply_to IS NULL
				  AND created_at >= NOW() - INTERVAL '3 days'
				ORDER BY created_at DESC, id DESC
				LIMIT 500
			), recent_ids AS (
				SELECT array_agg(id) AS ids FROM recent_posts
			), reaction_agg AS (
				SELECT post_id, SUM(weight)::int AS score
				FROM (
					SELECT l.post_id, 1 AS weight
					FROM likes l, recent_ids
					WHERE l.post_id = ANY(recent_ids.ids)
					  AND l.created_at >= NOW() - INTERVAL '3 days'
					UNION ALL
					SELECT s.post_id, 2 AS weight
					FROM stars s, recent_ids
					WHERE s.post_id = ANY(recent_ids.ids)
					  AND s.created_at >= NOW() - INTERVAL '3 days'
					UNION ALL
					SELECT r.post_id, 3 AS weight
					FROM reposts r, recent_ids
					WHERE r.post_id = ANY(recent_ids.ids)
					  AND r.created_at >= NOW() - INTERVAL '3 days'
				) reactions
				GROUP BY post_id
			), top_posts AS (
				SELECT rp.id, rp.created_at, COALESCE(ra.score, 0) AS score
				FROM recent_posts rp
				LEFT JOIN reaction_agg ra ON ra.post_id = rp.id
				ORDER BY score DESC, rp.created_at DESC, rp.id DESC
				LIMIT $1
			)
			SELECT ${postRowColumns('p')}, t.score
			FROM top_posts t
			JOIN posts p ON p.id = t.id
			ORDER BY t.score DESC, t.created_at DESC, t.id DESC`,
			[safeLimit],
		);
		await this._applyPostBodyArchive(rows);
		return rows.map(normalizePostRow);
	}

	async getTrendingHashtags(limit = 10, options = {}) {
		// 表示本文がある投稿は元の本文を読まない。
		const { rows } = await this.pool.query(
			`SELECT user_id,
				CASE WHEN view_content IS NOT NULL AND view_content <> ''
					THEN view_content ELSE content END AS body,
				(view_content IS NULL OR view_content = '') AS needs_extract,
				tags
			 FROM posts
			 WHERE group_id IS NULL
			   AND NOT COALESCE(lock, false)
			   AND NOT COALESCE(mask, false)
			   AND COALESCE(age_rating, 0) <= 0
			   AND scheduled_at IS NULL
			   AND NOT EXISTS (
				 SELECT 1 FROM users
				 WHERE users.id = posts.user_id
				   AND (COALESCE(users.shadow, false)
					 OR COALESCE((users.settings ->> 'lock')::boolean, false))
			   )
			   AND created_at >= NOW() - INTERVAL '3 days'
			 ORDER BY created_at DESC
			 LIMIT 500`,
		);
		return buildTrendingTags(rows.map((row) => ({
			userId: row.user_id || 'anonymous',
			content: row.needs_extract ? extractViewContent(row.body || '') : row.body,
			tags: Array.isArray(row.tags)
				? row.tags
				: (typeof row.tags === 'string' ? parseJsonSafe(row.tags, []) : []),
		})), limit, options);
	}

	async searchHashtags(prefix, limit = 10, viewerId = null) {
		const query = isHashtagQuery(prefix);
		if (!query) return [];
		const viewer = Number(viewerId);
		const hasViewer = Number.isInteger(viewer) && viewer > 0;
		// ブロック関係のある著者の投稿は数えない。閲覧者が著者をブロック、
		// 著者が閲覧者をブロック、どちらも対象。閲覧者側のブロック一覧は
		// このリクエストで1回だけ取り直し、ANY 形で判定する。キャッシュ済み
		// の一覧は使わないため、ブロック直後の候補にも反映される。
		// 著者側の判定は行数が少ないため従来の形のままにする。
		const viewerBlockIds = hasViewer
			? await this.pool.query('SELECT block FROM users WHERE id = $1 LIMIT 1', [viewer])
				.then(({ rows }) => (Array.isArray(rows[0]?.block) ? rows[0].block : [])
					.map(Number).filter(Number.isInteger))
				.catch(() => [])
			: [];
		const blockConditions = hasViewer ? `
		   AND NOT (posts.user_id = ANY($3::int[]))
		   AND NOT EXISTS (
			 SELECT 1 FROM users author_user
			 WHERE author_user.id = posts.user_id
			   AND (author_user."block" @> $1::jsonb
				 OR author_user."block" @> $2::jsonb)
		   )` : '';
		const { rows } = await this.pool.query(
			`SELECT posts.user_id,
				CASE WHEN posts.view_content IS NOT NULL AND posts.view_content <> ''
				THEN posts.view_content ELSE posts.content END AS body,
				(posts.view_content IS NULL OR posts.view_content = '') AS needs_extract
			 FROM posts
			 WHERE posts.group_id IS NULL
			   AND NOT COALESCE(posts.lock, false)
			   AND NOT COALESCE(posts.mask, false)
			   AND posts.scheduled_at IS NULL
			   AND NOT EXISTS (
				 SELECT 1 FROM users
				 WHERE users.id = posts.user_id
				   AND (COALESCE(users.shadow, false)
					 OR COALESCE((users.settings ->> 'lock')::boolean, false))
			   )${blockConditions}
			   AND posts.created_at >= NOW() - INTERVAL '30 days'
			 ORDER BY posts.created_at DESC
			 LIMIT 2000`,
			hasViewer ? [JSON.stringify([viewer]), JSON.stringify([String(viewer)]), viewerBlockIds] : [],
		);
		return searchHashtagsInRows(rows.map((row) => ({
			userId: row.user_id || 'anonymous',
			content: row.needs_extract ? extractViewContent(row.body || '') : row.body,
		})), query, limit);
	}

	async getPostCount(userId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS count FROM posts WHERE user_id = $1',
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	}

	async getMediaCount(userId) {
		// search_flags の添付ビットは添付配列が空でないことと等しい。
		// 候補の ID を部分索引で先に絞り、添付の中身は候補だけを見る。
		const { rows } = await this.pool.query(
			`WITH media_ids AS MATERIALIZED (
				SELECT id FROM posts WHERE user_id = $1 AND (search_flags & 1) <> 0
			 )
			 SELECT COUNT(*)::int AS count FROM media_ids m
			 JOIN posts p ON p.id = m.id
			 WHERE p.attachments IS NOT NULL
			   AND jsonb_typeof(p.attachments) = 'array'
			   AND EXISTS (
					SELECT 1 FROM jsonb_array_elements(p.attachments) AS attachment(file)
					WHERE COALESCE(attachment.file->>'type', 'file') IN ('image', 'video')
			   )`,
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	}

	async getMediaPosts(userId, limit = 15, offset = 0, type = null, options = {}) {
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 15, 100));
		const cursor = options?.cursor || null;
		const cursorCreatedAt = options?.cursorCreatedAt || null;
		const cursorId = options?.cursorId || null;
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId), position: options?.cursorPosition != null ? Number(options.cursorPosition) : null }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);

		let query = `SELECT p.id AS post_id,
				p.created_at,
				attachment.position,
				COALESCE(NULLIF(attachment.file->>'key', ''), attachment.file->>'id') AS file_id,
				COALESCE(attachment.file->>'type', 'file') AS file_type
		 FROM posts p
		 CROSS JOIN LATERAL jsonb_array_elements(p.attachments) WITH ORDINALITY AS attachment(file, position)
		 WHERE p.user_id = $1
		   AND (p.search_flags & 1) <> 0
		   AND p.attachments IS NOT NULL
		   AND jsonb_typeof(p.attachments) = 'array'
		   AND jsonb_array_length(p.attachments) > 0`;
		const params = [Number(userId)];
		const viewerClause = this._viewerPostExclusionSql('p', params, options?.viewerId,
			{ block: true, locked: true, scheduled: true, groupMember: true });
		if (viewerClause) query += ` AND ${viewerClause}`;
		if (type && (type === 'image' || type === 'video')) {
			query += ` AND COALESCE(attachment.file->>'type', 'file') = $${params.length + 1}`;
			params.push(type);
		} else {
			query += ` AND COALESCE(attachment.file->>'type', 'file') IN ('image', 'video')`;
		}
		if (decodedCursor) {
			if (decodedCursor.position != null) {
				query += ` AND (p.created_at < $${params.length + 1} OR (p.created_at = $${params.length + 1} AND p.id < $${params.length + 2}) OR (p.created_at = $${params.length + 1} AND p.id = $${params.length + 2} AND attachment.position > $${params.length + 3}))`;
				params.push(decodedCursor.createdAt, decodedCursor.id, decodedCursor.position);
			} else {
				query += ` AND (p.created_at < $${params.length + 1} OR (p.created_at = $${params.length + 1} AND p.id < $${params.length + 2}))`;
				params.push(decodedCursor.createdAt, decodedCursor.id);
			}
			query += ` ORDER BY p.created_at DESC, p.id DESC, attachment.position ASC LIMIT $${params.length + 1}`;
			params.push(normalizedLimit + 1);
		} else {
			const normalizedOffset = Math.max(0, Number(offset) || 0);
			query += ` ORDER BY p.created_at DESC, p.id DESC, attachment.position ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
			params.push(normalizedLimit + 1, normalizedOffset);
		}

		// メディアだけの部分索引を新しい順に辿り、取得範囲で止める。
		// 見積もり次第では全メディア投稿を集めて並べ替える計画になり、
		// 深い取得ほど無駄が増えるため、順序走査に固定する。
		const rows = await this._withTransaction(async (client) => {
			await client.query('SET LOCAL enable_bitmapscan = off; SET LOCAL enable_seqscan = off');
			const result = await client.query(query, params);
			return result.rows;
		});
		const selectedRows = rows.slice(0, normalizedLimit);
		const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
		const nextCursor = rows.length > normalizedLimit && lastRow
			? encodePostCursor({ createdAt: lastRow.created_at, id: lastRow.post_id, position: lastRow.position })
			: null;

		const items = selectedRows.map((row) => ({
			post_id: Number(row.post_id),
			file_id: row.file_id,
			file_type: row.file_type || 'file',
			type: row.file_type || 'file',
		}));

		if (options?.withNextCursor || decodedCursor) {
			return {
				media_items: items,
				has_more: rows.length > normalizedLimit,
				next_cursor: nextCursor,
			};
		}
		items.next_cursor = nextCursor;
		items.has_more = rows.length > normalizedLimit;
		return items;
	}

	// ==================== Reactions ====================

	async _adjustUserKeywordAffinitiesForTags(client, userId, tags, delta) {
		const normalizedDelta = Number(delta);
		const normalizedTags = [...new Set(normalizePostTags(tags))].sort();
		if (!Number.isFinite(normalizedDelta) || normalizedDelta === 0 || normalizedTags.length === 0) return;
		if (normalizedDelta > 0) {
			await client.query(
				`INSERT INTO user_keyword_affinities (user_id, keyword, score, updated_at)
				 SELECT $1, keyword, $3::numeric, NOW() FROM unnest($2::text[]) AS keyword ORDER BY keyword
				 ON CONFLICT (user_id, keyword) DO UPDATE
				 SET score = user_keyword_affinities.score + EXCLUDED.score,
					 updated_at = NOW()`,
				[Number(userId), normalizedTags, normalizedDelta],
			);
		} else {
			await client.query(
				`WITH locked AS (
					SELECT keyword FROM user_keyword_affinities
					WHERE user_id = $1 AND keyword = ANY($2::text[])
					ORDER BY keyword
					FOR UPDATE
				)
				UPDATE user_keyword_affinities AS a
				SET score = GREATEST(0, a.score + $3::numeric),
					updated_at = NOW()
				FROM locked
				WHERE a.user_id = $1 AND a.keyword = locked.keyword`,
				[Number(userId), normalizedTags, normalizedDelta],
			);
			await client.query(
				'DELETE FROM user_keyword_affinities WHERE user_id = $1 AND score <= 0',
				[Number(userId)],
			);
		}
	}

	async _adjustUserKeywordAffinities(client, userId, postId, delta) {
		const { rows } = await client.query(
			'SELECT tags FROM posts WHERE id = $1 LIMIT 1',
			[Number(postId)],
		);
		await this._adjustUserKeywordAffinitiesForTags(client, userId, rows[0]?.tags, delta);
	}

	async _adjustUserGenreAffinitiesForGenres(client, userId, genres, delta) {
		const normalizedDelta = Number(delta);
		const keys = [...new Set(genreAffinityKeys(genres))].sort();
		if (!Number.isFinite(normalizedDelta) || normalizedDelta === 0 || keys.length === 0) return;
		if (normalizedDelta > 0) {
			await client.query(
				`INSERT INTO user_genre_affinities (user_id, genre, score, updated_at)
				 SELECT $1, genre, $3::numeric, NOW() FROM unnest($2::text[]) AS genre ORDER BY genre
				 ON CONFLICT (user_id, genre) DO UPDATE
				 SET score = user_genre_affinities.score + EXCLUDED.score,
					 updated_at = NOW()`,
				[Number(userId), keys, normalizedDelta],
			);
		} else {
			await client.query(
				`WITH locked AS (
					SELECT genre FROM user_genre_affinities
					WHERE user_id = $1 AND genre = ANY($2::text[])
					ORDER BY genre
					FOR UPDATE
				)
				UPDATE user_genre_affinities AS a
				SET score = GREATEST(0, a.score + $3::numeric),
					updated_at = NOW()
				FROM locked
				WHERE a.user_id = $1 AND a.genre = locked.genre`,
				[Number(userId), keys, normalizedDelta],
			);
			await client.query(
				'DELETE FROM user_genre_affinities WHERE user_id = $1 AND score <= 0',
				[Number(userId)],
			);
		}
	}

	async _adjustUserGenreAffinities(client, userId, postId, delta) {
		const { rows } = await client.query(
			'SELECT genres FROM posts WHERE id = $1 LIMIT 1',
			[Number(postId)],
		);
		await this._adjustUserGenreAffinitiesForGenres(client, userId, rows[0]?.genres, delta);
	}

	async dislikePost(userId, postId) {
		const uId = Number(userId);
		const pId = Number(postId);
		this._affinityCache?.delete(uId);
		this._genreAffinityCache?.delete(uId);
		this._feedbackCache?.delete(uId);
		return this._withTransaction(async (client) => {
			const { rows } = await client.query(
				'SELECT tags, genres, content, view_content FROM posts WHERE id = $1 LIMIT 1',
				[pId],
			);
			const post = rows[0];
			if (!post) return false;
			// 低評価の記録自体を一度だけの印にし、繰り返しで親和度を下げ続けない。
			const claimed = await client.query(
				`INSERT INTO post_feedback (user_id, post_id, kind, created_at)
				 VALUES ($1, $2, 'not_interested', NOW())
				 ON CONFLICT (user_id, post_id, kind) DO NOTHING
				 RETURNING post_id`,
				[uId, pId],
			);
			if (claimed.rows.length === 0) return true;
			let tags = normalizePostTags(post.tags);
			if (tags.length === 0) {
				const keywords = await extractPostKeywords(post.view_content || post.content || '');
				tags = normalizePostTags(keywords);
			}
			if (tags.length > 0) {
				await this._adjustUserKeywordAffinitiesForTags(client, uId, tags, -15);
			}
			await this._adjustUserGenreAffinitiesForGenres(client, uId, post.genres, -15);
			return true;
		});
	}

	async recordPostFeedback(userId, postId, kind = 'not_interested') {
		const uId = Number(userId);
		const pId = Number(postId);
		if (!Number.isInteger(uId) || !Number.isInteger(pId)) return false;
		this._feedbackCache?.delete(uId);
		await this.pool.query(
			`INSERT INTO post_feedback (user_id, post_id, kind, created_at)
			 VALUES ($1, $2, $3, NOW())
			 ON CONFLICT (user_id, post_id, kind) DO NOTHING`,
			[uId, pId, String(kind || 'not_interested')],
		);
		return true;
	}

	async getPostFeedbackForUser(userId) {
		const uId = Number(userId);
		if (!Number.isInteger(uId)) return { postIds: [], authorIds: [], authorCounts: new Map(), tagCounts: new Map() };
		// 古い「興味なし」は自然退役させる。フォローと同じ500件、新着順に絞る。
		const { rows } = await this.pool.query(
			`SELECT pf.post_id, p.user_id AS author_id, p.tags
			 FROM post_feedback pf
			 JOIN posts p ON p.id = pf.post_id
			 WHERE pf.user_id = $1 AND pf.kind = 'not_interested'
			 ORDER BY pf.created_at DESC LIMIT 500`,
			[uId],
		);
		const postIds = [];
		const authorIds = new Set();
		const authorCounts = new Map();
		const tagCounts = new Map();
		for (const row of rows || []) {
			postIds.push(Number(row.post_id));
			const authorId = Number(row.author_id);
			if (Number.isInteger(authorId)) {
				authorIds.add(authorId);
				authorCounts.set(authorId, (authorCounts.get(authorId) || 0) + 1);
			}
			for (const tag of normalizePostTags(row.tags)) {
				tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
			}
		}
		return { postIds, authorIds: [...authorIds], authorCounts, tagCounts };
	}

	// 関連ポストの順序走査に使う索引の有無。マイグレーション前の DB では
	// 候補を絞る従来の取得に落とす。
	async _relatedScanReady() {
		const cached = this._relatedScanIndexState;
		if (cached && (cached.ready || Date.now() - cached.checkedAt < 60000)) return cached.ready;
		let ready = false;
		try {
			const { rows } = await this.pool.query(
				"SELECT 1 FROM pg_indexes WHERE indexname = 'idx_posts_root_impression_related' LIMIT 1",
			);
			ready = rows.length > 0;
		} catch (_) {
			ready = false;
		}
		this._relatedScanIndexState = { ready, checkedAt: Date.now() };
		return ready;
	}

	// 直近90日のいいね総数カウンタ（user_like_totals）の有無。
	// 期限切れの差し引き位置が無いDBではカウンタが維持されないため、
	// マイグレーション前のDBとあわせて従来の数え直しに落とす。
	async _likeTotalsReady(client) {
		const cached = this._likeTotalsTableState;
		if (cached && (cached.ready || Date.now() - cached.checkedAt < 60000)) return cached.ready;
		let ready = false;
		try {
			const { rows } = await client.query(
				`SELECT count(*)::int AS n FROM information_schema.tables
				 WHERE table_name IN ('user_like_totals', 'user_like_totals_state')`,
			);
			if (rows[0]?.n >= 2) {
				const { rows: stateRows } = await client.query(
					'SELECT 1 FROM user_like_totals_state WHERE id = 1 LIMIT 1',
				);
				ready = stateRows.length > 0;
			}
		} catch (_) {
			ready = false;
		}
		this._likeTotalsTableState = { ready, checkedAt: Date.now() };
		return ready;
	}

	// いいね1件分の増減をカウンタと日次内訳へ反映する。
	// 期限切れの差し引き済みの日（swept_through_day 以前）の分は
	// カウンタに含まれていないため、減らすときも触らない。
	async _adjustLikeTotal(client, userId, delta, likeCreatedAt) {
		if (!(await this._likeTotalsReady(client))) return;
		await client.query(
			`WITH bounds AS (
				SELECT swept_through_day FROM user_like_totals_state WHERE id = 1
			), adjusted AS (
				INSERT INTO user_like_daily_counts (user_id, day, count)
				SELECT $1, ($3::timestamptz AT TIME ZONE 'UTC')::date, GREATEST(0, $2)
				FROM bounds
				WHERE ($3::timestamptz AT TIME ZONE 'UTC')::date > bounds.swept_through_day
				ON CONFLICT (user_id, day)
				DO UPDATE SET count = GREATEST(0, user_like_daily_counts.count + $2)
				RETURNING user_id
			)
			INSERT INTO user_like_totals (user_id, total)
			SELECT user_id, GREATEST(0, $2) FROM adjusted
			ON CONFLICT (user_id)
			DO UPDATE SET total = GREATEST(0, user_like_totals.total + $2)`,
			[userId, delta, likeCreatedAt],
		);
	}

	// ポスト削除で消えるいいねの分を、付けた人ごとにまとめて差し引く。
	// likes の削除より前に呼ぶこと。
	async _decrementLikeTotalsForPosts(client, postIds, excludeUserId = null) {
		if (!postIds.length || !(await this._likeTotalsReady(client))) return;
		await client.query(
			`WITH removed AS (
				SELECT user_id, (created_at AT TIME ZONE 'UTC')::date AS day, COUNT(*)::int AS n
				FROM likes
				WHERE post_id = ANY($1::int[]) AND ($2::int IS NULL OR user_id <> $2)
				GROUP BY user_id, (created_at AT TIME ZONE 'UTC')::date
			), bucketed AS (
				UPDATE user_like_daily_counts b
				SET count = GREATEST(0, b.count - r.n)
				FROM removed r
				WHERE b.user_id = r.user_id AND b.day = r.day
				RETURNING b.user_id
			)
			UPDATE user_like_totals t
			SET total = GREATEST(0, t.total - c.n)
			FROM (
				SELECT user_id, SUM(n)::int AS n FROM removed
				WHERE day > (SELECT swept_through_day FROM user_like_totals_state WHERE id = 1)
				GROUP BY user_id
			) c
			WHERE t.user_id = c.user_id`,
			[postIds, excludeUserId],
		);
	}

	// 90日を過ぎた日の内訳をカウンタから差し引いて消す。
	// 保持期間の定期掃除から1日1回呼ばれる想定で、遅れても
	// 次回にまとめて追いつく。
	async expireLikeTotals() {
		if (!(await this._likeTotalsReady(this.pool))) return 0;
		return this._withTransaction(async (client) => {
			const { rows } = await client.query(
				`SELECT swept_through_day,
				        (NOW() AT TIME ZONE 'UTC')::date - 90 AS target_day
				 FROM user_like_totals_state WHERE id = 1 FOR UPDATE`,
			);
			if (!rows[0]) return 0;
			const swept = new Date(rows[0].swept_through_day).getTime();
			const target = new Date(rows[0].target_day).getTime();
			if (!(target > swept)) return 0;
			const expired = await client.query(
				`WITH expired AS (
					DELETE FROM user_like_daily_counts
					WHERE day <= $1::date
					RETURNING user_id, count
				)
				UPDATE user_like_totals t
				SET total = GREATEST(0, t.total - c.n)
				FROM (SELECT user_id, SUM(count)::int AS n FROM expired GROUP BY user_id) c
				WHERE t.user_id = c.user_id`,
				[rows[0].target_day],
			);
			await client.query(
				'UPDATE user_like_totals_state SET swept_through_day = $1::date WHERE id = 1',
				[rows[0].target_day],
			);
			return expired.rowCount || 0;
		});
	}

	async toggleLike(userId, postId) {
		const uId = Number(userId);
		const pId = Number(postId);
		const now = new Date().toISOString();

		const { liked, unliked, count, tags, genres } = await this._withTransaction(async (client) => {
			const removed = await client.query(
				'DELETE FROM likes WHERE user_id = $1 AND post_id = $2 RETURNING created_at',
				[uId, pId],
			);
			let added = false;
			if (removed.rowCount === 0) {
				const inserted = await client.query(
					'INSERT INTO likes (user_id, post_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1',
					[uId, pId, now],
				);
				added = inserted.rowCount > 0;
			}
			const delta = removed.rowCount > 0 ? -1 : (added ? 1 : 0);
			if (delta !== 0) {
				await this._adjustLikeTotal(client, uId, delta, removed.rows[0]?.created_at || now);
			}
			const updated = await client.query(
				`UPDATE posts
				 SET like_count = GREATEST(0, like_count + $1)
				 WHERE id = $2
				 RETURNING like_count, tags, genres`,
				[delta, pId],
			);
			return {
				liked: added,
				unliked: removed.rowCount > 0,
				count: Math.max(0, Number(updated.rows[0]?.like_count) || 0),
				tags: updated.rows[0]?.tags,
				genres: updated.rows[0]?.genres,
			};
		});

		if (tags && (liked || unliked)) {
			const delta = liked ? 1 : -1;
			this._adjustUserKeywordAffinitiesForTags(this.pool, uId, tags, delta)
				.then(() => this._affinityCache?.delete(uId))
				.catch(() => {});
		}
		if (liked || unliked) {
			const delta = liked ? 1 : -1;
			this._adjustUserGenreAffinitiesForGenres(this.pool, uId, genres, delta)
				.then(() => this._genreAffinityCache?.delete(uId))
				.catch(() => {});
		}
		this._reactionCache?.delete(uId);
		this._likeWeightCache?.delete(pId);

		const result = { liked, count };
		const cachedPost = this._getPostCache()?.get(pId);
		if (cachedPost) {
			this._getPostCache()?.set(pId, {
				...cachedPost,
				like_count: result.count,
				likeCount: result.count,
			});
		}
		this._updateCachedPostMetrics(pId, { like_count: result.count });
		this._updateCachedPostReaction(pId, uId, 'like', result.liked);
		return result;
	}

	async getLikeCount(postId) {
		const { rows } = await this.pool.query(
			'SELECT like_count FROM posts WHERE id = $1',
			[Number(postId)],
		);
		return Number(rows[0]?.like_count || 0);
	}

	async recordImpressions(userId, postIds, kind) {
		const viewerId = Number(userId);
		const ids = [...new Set((postIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (!['view', 'reaction', 'detail'].includes(kind)
			|| !Number.isSafeInteger(viewerId) || viewerId <= 0 || ids.length === 0) return [];
		const recorded = await this._withTransaction(async (client) => {
			// 存在する投稿とそのスケッチ行を一度に取り、行ロックも
			// ID 順にそろえて取る。存在しない投稿にはスケッチ行を作らない。
			// 件数の更新とスケッチの upsert も unnest で各1文にまとめる。
			const sortedIds = [...ids].sort((a, b) => a - b);
			const { rows: existingRows } = await client.query(
				`SELECT p.id, s.view_bitmap, s.reaction_bitmap, s.detail_bitmap
				 FROM unnest($1::int[]) WITH ORDINALITY AS wanted(id, ord)
				 JOIN posts p ON p.id = wanted.id
				 LEFT JOIN post_impression_sketches s ON s.post_id = p.id
				 ORDER BY wanted.id
				 FOR UPDATE OF p`,
				[sortedIds],
			);
			if (existingRows.length === 0) return [];
			const postIdsOut = [];
			const viewCounts = [];
			const reactionCounts = [];
			const detailCounts = [];
			const sketchIds = [];
			const viewBitmaps = [];
			const reactionBitmaps = [];
			const detailBitmaps = [];
			for (const row of existingRows) {
				const postId = Number(row.id);
				const view = row.view_bitmap
					? RoaringBitmap.deserialize(row.view_bitmap)
					: new RoaringBitmap();
				const reaction = row.reaction_bitmap
					? RoaringBitmap.deserialize(row.reaction_bitmap)
					: new RoaringBitmap();
				const detail = row.detail_bitmap
					? RoaringBitmap.deserialize(row.detail_bitmap)
					: new RoaringBitmap();
				const bitmapByKind = { view, reaction, detail };
				bitmapByKind[kind].add(viewerId);
				postIdsOut.push(postId);
				viewCounts.push(view.cardinality());
				reactionCounts.push(reaction.cardinality());
				detailCounts.push(detail.cardinality());
				sketchIds.push(postId);
				viewBitmaps.push(view.serialize());
				reactionBitmaps.push(reaction.serialize());
				detailBitmaps.push(detail.serialize());
			}
			await client.query(
				`UPDATE posts p
				 SET impression_view_count = d.view_count,
				     impression_reaction_count = d.reaction_count,
				     impression_detail_count = d.detail_count
				 FROM unnest($1::int[], $2::int[], $3::int[], $4::int[])
				   AS d(id, view_count, reaction_count, detail_count)
				 WHERE p.id = d.id`,
				[postIdsOut, viewCounts, reactionCounts, detailCounts],
			);
			await client.query(
				`INSERT INTO post_impression_sketches (post_id, view_bitmap, reaction_bitmap, detail_bitmap)
				 SELECT * FROM unnest($1::int[], $2::bytea[], $3::bytea[], $4::bytea[])
				 ON CONFLICT (post_id) DO UPDATE
				 SET view_bitmap = EXCLUDED.view_bitmap,
				     reaction_bitmap = EXCLUDED.reaction_bitmap,
				     detail_bitmap = EXCLUDED.detail_bitmap`,
				[sketchIds, viewBitmaps, reactionBitmaps, detailBitmaps],
			);
			// 返す順序は従来どおり呼び出し側の入力順にする。
			const existing = new Set(postIdsOut);
			return ids.filter((id) => existing.has(id));
		});
		for (const id of recorded) {
			this._getPostMetricsCache()?.delete(id);
			this._getPostCache()?.delete(id);
		}
		return recorded;
	}

	async getViewedPostIds(userId, postIds) {
		const viewerId = Number(userId);
		const ids = [...new Set((postIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (!Number.isSafeInteger(viewerId) || viewerId <= 0 || ids.length === 0) return new Set();
		const { rows } = await this.pool.query(
			'SELECT post_id FROM user_recent_views WHERE user_id = $1 AND post_id = ANY($2::int[])',
			[viewerId, ids],
		);
		return new Set((rows || []).map((row) => Number(row.post_id)));
	}

	async recordRecentViews(userId, postIds) {
		const viewerId = Number(userId);
		const ids = [...new Set((postIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (!Number.isSafeInteger(viewerId) || viewerId <= 0 || ids.length === 0) return [];
		await this.pool.query(
			`WITH upserted AS (
				INSERT INTO user_recent_views (user_id, post_id, viewed_at)
				SELECT $1, unnest($2::int[]), NOW()
				ON CONFLICT (user_id, post_id) DO UPDATE SET viewed_at = EXCLUDED.viewed_at
				RETURNING post_id
			)
			DELETE FROM user_recent_views
			WHERE user_id = $1
			  AND post_id NOT IN (
				SELECT post_id FROM user_recent_views
				WHERE user_id = $1
				ORDER BY viewed_at DESC, post_id DESC
				LIMIT $3
			)`,
			[viewerId, ids, RECENT_VIEWS_MAX],
		);
		return ids;
	}

	async addRawImpressions(postIds, counts = null) {
		const seen = new Set();
		const ids = [];
		const deltas = [];
		(postIds || []).forEach((postId, index) => {
			const id = Number(postId);
			if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) return;
			seen.add(id);
			ids.push(id);
			const delta = counts ? Math.trunc(Number(counts[index])) : 1;
			deltas.push(Number.isSafeInteger(delta) && delta > 0 ? delta : 1);
		});
		if (ids.length === 0) return;
		await this.pool.query(
			`UPDATE posts p SET impression_raw_count = impression_raw_count + d.delta
			 FROM unnest($1::int[], $2::int[]) AS d(id, delta)
			 WHERE p.id = d.id`,
			[ids, deltas],
		);
	}

	async getImpressionCounts(postId) {
		const { rows } = await this.pool.query(
			'SELECT impression_view_count, impression_reaction_count, impression_detail_count, impression_raw_count FROM posts WHERE id = $1',
			[Number(postId)],
		);
		return {
			view: Math.max(0, Number(rows[0]?.impression_view_count) || 0),
			reaction: Math.max(0, Number(rows[0]?.impression_reaction_count) || 0),
			detail: Math.max(0, Number(rows[0]?.impression_detail_count) || 0),
			raw: Math.max(0, Number(rows[0]?.impression_raw_count) || 0),
		};
	}

	async hasUserLikedPost(userId, postId) {
		const { rows } = await this.pool.query(
			'SELECT 1 FROM likes WHERE user_id = $1 AND post_id = $2 LIMIT 1',
			[Number(userId), Number(postId)],
		);
		return rows.length > 0;
	}

	async getLikeIds(userId, options = {}) {
		const limit = Number(options?.limit);
		const offset = Number(options?.offset);
		const values = [Number(userId)];
		const viewerClause = this._viewerPostExclusionSql('p', values, options?.viewerId,
			{ block: true, locked: true, scheduled: true, groupMember: true });
		const joinClause = viewerClause
			? ` JOIN posts p ON p.id = likes.post_id AND ${viewerClause}` : '';
		if (Number.isSafeInteger(limit) && limit > 0) {
			const { rows } = await this.pool.query(
				`SELECT likes.post_id FROM likes${joinClause} WHERE likes.user_id = $1 ORDER BY likes.created_at DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
				[...values, limit, Number.isSafeInteger(offset) && offset > 0 ? offset : 0],
			);
			return rows.map((row) => Number(row.post_id));
		}
		const { rows } = await this.pool.query(
			`SELECT likes.post_id FROM likes${joinClause} WHERE likes.user_id = $1 ORDER BY likes.created_at DESC`,
			values,
		);
		return rows.map((row) => Number(row.post_id));
	}

	async toggleStar(userId, postId) {
		const uId = Number(userId);
		const pId = Number(postId);
		const now = new Date().toISOString();

		const { starred, unstarred, count, tags, genres } = await this._withTransaction(async (client) => {
			const removed = await client.query(
				'DELETE FROM stars WHERE user_id = $1 AND post_id = $2 RETURNING 1',
				[uId, pId],
			);
			let added = false;
			if (removed.rowCount === 0) {
				const inserted = await client.query(
					'INSERT INTO stars (user_id, post_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1',
					[uId, pId, now],
				);
				added = inserted.rowCount > 0;
			}
			const delta = removed.rowCount > 0 ? -1 : (added ? 1 : 0);
			const updated = await client.query(
				`UPDATE posts
				 SET star_count = GREATEST(0, star_count + $1)
				 WHERE id = $2
				 RETURNING star_count, tags, genres`,
				[delta, pId],
			);
			return {
				starred: added,
				unstarred: removed.rowCount > 0,
				count: Math.max(0, Number(updated.rows[0]?.star_count) || 0),
				tags: updated.rows[0]?.tags,
				genres: updated.rows[0]?.genres,
			};
		});

		if (tags && (starred || unstarred)) {
			const delta = starred ? 3 : -3;
			this._adjustUserKeywordAffinitiesForTags(this.pool, uId, tags, delta)
				.then(() => this._affinityCache?.delete(uId))
				.catch(() => {});
		}
		if (starred || unstarred) {
			const delta = starred ? 3 : -3;
			this._adjustUserGenreAffinitiesForGenres(this.pool, uId, genres, delta)
				.then(() => this._genreAffinityCache?.delete(uId))
				.catch(() => {});
		}
		this._reactionCache?.delete(uId);

		const result = { starred, count };
		const cachedPost = this._getPostCache()?.get(pId);
		if (cachedPost) {
			this._getPostCache()?.set(pId, {
				...cachedPost,
				star_count: result.count,
				starCount: result.count,
			});
		}
		this._updateCachedPostMetrics(pId, { star_count: result.count });
		this._updateCachedPostReaction(pId, uId, 'star', result.starred);
		return result;
	}

	async getStarCount(postId) {
		const { rows } = await this.pool.query(
			'SELECT star_count FROM posts WHERE id = $1',
			[Number(postId)],
		);
		return Number(rows[0]?.star_count || 0);
	}

	async hasUserStarredPost(userId, postId) {
		const { rows } = await this.pool.query(
			'SELECT 1 FROM stars WHERE user_id = $1 AND post_id = $2 LIMIT 1',
			[Number(userId), Number(postId)],
		);
		return rows.length > 0;
	}

	async getStarIds(userId, options = {}) {
		const limit = Number(options?.limit);
		const offset = Number(options?.offset);
		const values = [Number(userId)];
		const viewerClause = this._viewerPostExclusionSql('p', values, options?.viewerId,
			{ block: true, locked: true, scheduled: true, groupMember: true });
		const joinClause = viewerClause
			? ` JOIN posts p ON p.id = stars.post_id AND ${viewerClause}` : '';
		if (Number.isSafeInteger(limit) && limit > 0) {
			const { rows } = await this.pool.query(
				`SELECT stars.post_id FROM stars${joinClause} WHERE stars.user_id = $1 ORDER BY stars.created_at DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
				[...values, limit, Number.isSafeInteger(offset) && offset > 0 ? offset : 0],
			);
			return rows.map((row) => Number(row.post_id));
		}
		const { rows } = await this.pool.query(
			`SELECT stars.post_id FROM stars${joinClause} WHERE stars.user_id = $1 ORDER BY stars.created_at DESC`,
			values,
		);
		return rows.map((row) => Number(row.post_id));
	}

	async togglePin(userId, postId) {
		const uId = Number(userId);
		const pId = Number(postId);
		const now = new Date().toISOString();

		const sql = `
			WITH post_check AS (
				SELECT id FROM posts WHERE id = $1 AND user_id = $2
			),
			del AS (
				DELETE FROM pinned_posts
				WHERE user_id = $2 AND post_id = $1 AND EXISTS (SELECT 1 FROM post_check)
				RETURNING 1
			),
			ins AS (
				INSERT INTO pinned_posts (user_id, post_id, created_at)
				SELECT $2, $1, $3
				WHERE EXISTS (SELECT 1 FROM post_check) AND NOT EXISTS (SELECT 1 FROM del)
				ON CONFLICT DO NOTHING
				RETURNING 1
			)
			SELECT
				EXISTS (SELECT 1 FROM post_check) AS post_exists,
				EXISTS (SELECT 1 FROM ins) AS pinned;
		`;
		const { rows } = await this.pool.query(sql, [pId, uId, now]);
		if (!rows[0]?.post_exists) {
			throw Object.assign(new Error('Cannot pin a post you do not own'), { statusCode: 400 });
		}
		this._invalidateProfileStatsCache(uId);
		return { pinned: Boolean(rows[0]?.pinned) };
	}

	async getPinnedPosts(userId) {
		const { rows } = await this.pool.query(
			`SELECT ${postRowColumns('p')} FROM posts p
			 JOIN pinned_posts pp ON pp.post_id = p.id
			 WHERE pp.user_id = $1
			 ORDER BY pp.created_at DESC`,
			[Number(userId)],
		);
		await this._applyPostBodyArchive(rows);
		return rows.map(normalizePostRow);
	}

	async getPinnedPostId(userId) {
		const { rows } = await this.pool.query(
			`SELECT post_id FROM pinned_posts
			 WHERE user_id = $1
			 ORDER BY created_at DESC
			 LIMIT 1`,
			[Number(userId)],
		);
		return rows.length > 0 ? Number(rows[0].post_id) : null;
	}

	async repostPost(userId, postId, knownOriginal = null) {
		const normalizedUserId = Number(userId);
		const repost = await this._withTransaction(async (client) => {
			// 呼び出し元が取得済みの元投稿を渡した場合は再取得しない。
			// 存在は reposts への INSERT の外部キーで担保される。
			let origRow = null;
			if (knownOriginal) {
				origRow = {
					mask: knownOriginal.mask,
					lock: knownOriginal.lock,
					mask_reason: knownOriginal.mask_reason ?? knownOriginal.maskReason ?? null,
					group_id: knownOriginal.groupId ?? knownOriginal.group_id ?? null,
				};
			} else {
				const original = await client.query('SELECT * FROM posts WHERE id = $1', [Number(postId)]);
				if (!original.rows[0]) throw Object.assign(new Error('Post not found'), { statusCode: 400 });
				origRow = original.rows[0];
			}

			const existing = await client.query(
				'SELECT 1 FROM reposts WHERE user_id = $1 AND post_id = $2',
				[Number(userId), Number(postId)],
			);
			if (existing.rows.length > 0) throw Object.assign(new Error('Already reposted'), { statusCode: 400 });

			const now = new Date().toISOString();
			try {
				await client.query(
					'INSERT INTO reposts (user_id, post_id, created_at) VALUES ($1, $2, $3)',
					[Number(userId), Number(postId), now],
				);
			} catch (error) {
				if (knownOriginal && error?.code === '23503') throw Object.assign(new Error('Post not found'), { statusCode: 400 });
				throw error;
			}
			await client.query(
				'UPDATE posts SET repost_count = repost_count + 1 WHERE id = $1',
				[Number(postId)],
			);

			// 純粋なリポスト行は content を空・attachments を NULL のままにする。
			// 元投稿の本文/添付をコピーすると、クライアントが content の有無で
			// リポストを引用ポストと誤判定してしまうため。
			const { rows: created } = await client.query(
				`INSERT INTO posts (user_id, content, attachments, mask, lock, repost_to, created_at, mask_reason, group_id)
				 VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9)
				 RETURNING *`,
				[
					Number(userId),
					'',
					null,
					origRow.mask,
					origRow.lock,
					Number(postId),
					now,
					origRow.mask_reason ?? null,
					origRow.group_id ?? origRow.groupId ?? null,
				],
			);
			const post = normalizePostRow(created[0]);
			if (post) {
				this._getPostCache()?.set(post.id, post);
			}
			const parentId = Number(postId);
			const cachedParent = this._getPostCache()?.get(parentId);
			if (cachedParent) {
				const repostCount = (Number(cachedParent.repost_count ?? cachedParent.repostCount) || 0) + 1;
				this._getPostCache()?.set(parentId, { ...cachedParent, repost_count: repostCount, repostCount });
			}
			const cachedMetrics = this._getPostMetricsCache()?.get(parentId);
			if (cachedMetrics) {
				this._updateCachedPostMetrics(parentId, {
					repost_count: (Number(cachedMetrics.repost_count) || 0) + 1,
				});
			}
			return post;
		});
		this._reactionCache?.delete(normalizedUserId);
		return repost;
	}

	async getReposts(userId) {
		const { rows } = await this.pool.query(
			`SELECT ${postRowColumns('p')} FROM posts p
			 JOIN reposts r ON r.post_id = p.repost_to
			 WHERE r.user_id = $1
			 ORDER BY r.created_at DESC`,
			[Number(userId)],
		);
		await this._applyPostBodyArchive(rows);
		return rows.map(normalizePostRow);
	}

	async hasRepostedPost(userId, postId) {
		const { rows } = await this.pool.query(
			'SELECT 1 AS hit FROM reposts WHERE user_id = $1 AND post_id = $2 LIMIT 1',
			[Number(userId), Number(postId)],
		);
		return rows.length > 0;
	}

	async getRepostsOfPost(postId, limit = 50, offset = 0, options = {}) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		const values = [Number(postId)];
		const viewerClause = this._viewerUserExclusionSql('u', values, options?.viewerId);
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT r.user_id, r.created_at FROM reposts r
				${viewerClause ? `JOIN users u ON u.id = r.user_id AND ${viewerClause}` : ''}
				WHERE r.post_id = $1
				ORDER BY r.created_at DESC, r.user_id DESC
				LIMIT $${values.length + 1} OFFSET $${values.length + 2}
			)
			SELECT u.id as user_id, u.name, u.handle, u.icon_data, u.verify, u.admin, u.bio, t.created_at as reposted_at
			FROM top_ids t
			JOIN users u ON u.id = t.user_id
			ORDER BY t.created_at DESC, t.user_id DESC`,
			[...values, safeLimit, safeOffset],
		);
		return rows.map((r) => ({
			user_id: Number(r.user_id),
			id: Number(r.user_id),
			name: r.name,
			handle: r.handle,
			icon_data: r.icon_data,
			verify: Boolean(r.verify),
			admin: Boolean(r.admin),
			bio: r.bio,
			reposted_at: toIsoString(r.reposted_at),
		}));
	}

	async getLikesOfPost(postId, limit = 50, offset = 0) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT user_id, created_at FROM likes
				WHERE post_id = $1
				ORDER BY created_at DESC, user_id DESC
				LIMIT $2 OFFSET $3
			)
			SELECT u.id as user_id, u.name, u.handle, u.icon_data, u.verify, u.admin, u.bio, t.created_at as liked_at
			FROM top_ids t
			JOIN users u ON u.id = t.user_id
			ORDER BY t.created_at DESC, t.user_id DESC`,
			[Number(postId), safeLimit, safeOffset],
		);
		return rows.map((r) => ({
			user_id: Number(r.user_id),
			id: Number(r.user_id),
			name: r.name,
			handle: r.handle,
			icon_data: r.icon_data,
			verify: Boolean(r.verify),
			admin: Boolean(r.admin),
			bio: r.bio,
			liked_at: toIsoString(r.liked_at),
		}));
	}

	async getStarsOfPost(postId, limit = 50) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT user_id, created_at FROM stars
				WHERE post_id = $1
				ORDER BY created_at DESC, user_id DESC
				LIMIT $2
			)
			SELECT u.id as user_id, u.name, u.handle, u.icon_data, u.verify, u.admin, u.bio, t.created_at as starred_at
			FROM top_ids t
			JOIN users u ON u.id = t.user_id
			ORDER BY t.created_at DESC, t.user_id DESC`,
			[Number(postId), safeLimit],
		);
		return rows.map((r) => ({
			user_id: Number(r.user_id),
			id: Number(r.user_id),
			name: r.name,
			handle: r.handle,
			icon_data: r.icon_data,
			verify: Boolean(r.verify),
			admin: Boolean(r.admin),
			bio: r.bio,
			starred_at: toIsoString(r.starred_at),
		}));
	}

	async getQuotesOfPost(postId, limit = 50, offset = 0, options = {}) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		const values = [Number(postId)];
		const viewerClause = this._viewerPostExclusionSql('', values, options?.viewerId,
			{ block: true, locked: true, scheduled: true, groupMember: true });
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT id, created_at FROM posts
				WHERE repost_to = $1 AND content IS NOT NULL AND content != ''${viewerClause ? ' AND ' + viewerClause : ''}
				ORDER BY created_at DESC, id DESC
				LIMIT $${values.length + 1} OFFSET $${values.length + 2}
			)
			SELECT ${postRowColumns('p')} FROM top_ids t JOIN posts p ON p.id = t.id
			ORDER BY t.created_at DESC, t.id DESC`,
			[...values, safeLimit, safeOffset],
		);
		await this._applyPostBodyArchive(rows);
		return rows.map(normalizePostRow);
	}

	async getQuoteCount(postId) {
		const { rows } = await this.pool.query(
			`SELECT COUNT(*)::int as count FROM posts
			 WHERE repost_to = $1 AND content IS NOT NULL AND content != ''`,
			[Number(postId)],
		);
		return Number(rows[0]?.count || 0);
	}

	async getRepostCount(postId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int as count FROM reposts WHERE post_id = $1',
			[Number(postId)],
		);
		return Number(rows[0]?.count || 0);
	}

	// ==================== Direct Messages ====================

	async getDmList(userId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM dm_channels WHERE participants @> ARRAY[$1]::int[]',
			[Number(userId)],
		);
		return rows.map((r) => ({
			id: r.id,
			participants: (r.participants || []).map(Number),
			created_at: toIsoString(r.created_at),
		}));
	}

	async getOrCreateDmChannel(userId1, userId2) {
		const u1 = Math.min(Number(userId1), Number(userId2));
		const u2 = Math.max(Number(userId1), Number(userId2));
		const channelId = `${u1}:${u2}`;
		const now = new Date().toISOString();

		const { rows } = await this.pool.query(
			`INSERT INTO dm_channels (id, participants, created_at)
			 VALUES ($1, $2, $3)
			 ON CONFLICT (id) DO NOTHING
			 RETURNING *`,
			[channelId, [u1, u2], now],
		);

		if (rows.length > 0) {
			return {
				id: rows[0].id,
				participants: (rows[0].participants || []).map(Number),
				created_at: toIsoString(rows[0].created_at),
			};
		}

		const existing = await this.pool.query('SELECT * FROM dm_channels WHERE id = $1', [channelId]);
		return existing.rows[0] ? {
			id: existing.rows[0].id,
			participants: (existing.rows[0].participants || []).map(Number),
			created_at: toIsoString(existing.rows[0].created_at),
		} : null;
	}

	async getDmMessages(channelId, limit = 50, offset = 0) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		const { rows } = await this.pool.query(
			`SELECT * FROM dm_messages
			 WHERE channel_id = $1
			 ORDER BY sent_at DESC
			 LIMIT $2 OFFSET $3`,
			[String(channelId), safeLimit, safeOffset],
		);
		return rows.map((r) => ({
			id: Number(r.id),
			channelId: r.channel_id,
			channel_id: r.channel_id,
			senderId: Number(r.sender_id),
			sender_id: Number(r.sender_id),
			content: r.content,
			sentAt: toIsoString(r.sent_at),
			sent_at: toIsoString(r.sent_at),
			readAt: toIsoString(r.read_at),
			read_at: toIsoString(r.read_at),
		}));
	}

	async sendDmMessage(channelId, senderId, content, meta = {}) {
		const now = meta?.sentAt ? toIsoString(meta.sentAt) : new Date().toISOString();
		const hasExplicitId = meta?.id != null && Number.isSafeInteger(Number(meta.id)) && Number(meta.id) > 0;

		const values = [String(channelId), Number(senderId), String(content || ''), now];
		const insertQuery = hasExplicitId
			? `INSERT INTO dm_messages (id, channel_id, sender_id, content, sent_at)
			   VALUES ($5, $1, $2, $3, $4)
			   RETURNING *`
			: `INSERT INTO dm_messages (channel_id, sender_id, content, sent_at)
			   VALUES ($1, $2, $3, $4)
			   RETURNING *`;

		if (hasExplicitId) {
			values.push(Number(meta.id));
		}

		const { rows } = await this.pool.query(insertQuery, values);
		const row = rows[0];
		return row ? {
			id: Number(row.id),
			channelId: row.channel_id,
			channel_id: row.channel_id,
			senderId: Number(row.sender_id),
			sender_id: Number(row.sender_id),
			content: row.content,
			sentAt: toIsoString(row.sent_at),
			sent_at: toIsoString(row.sent_at),
			readAt: toIsoString(row.read_at),
			read_at: toIsoString(row.read_at),
		} : null;
	}

	async markDmMessagesAsRead(channelId, userId) {
		const now = new Date().toISOString();
		await this.pool.query(
			`UPDATE dm_messages SET read_at = $3
			 WHERE channel_id = $1 AND sender_id != $2 AND read_at IS NULL`,
			[String(channelId), Number(userId), now],
		);
	}

	async getUnreadDmCount(userId) {
		const { rows } = await this.pool.query(
			// participants @> ARRAY[$1] は整数配列の GIN 索引 (gin(participants)) を利用できる形。
			`SELECT COUNT(*)::int as count FROM dm_messages m
			 JOIN dm_channels c ON c.id = m.channel_id
			 WHERE c.participants @> ARRAY[$1]::int[]
			   AND m.sender_id != $1
			   AND m.read_at IS NULL`,
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	}

	_clearGroupDmReadCache() {
		this.groupDmReadCacheGeneration += 1;
		this.groupDmReadCache.clear();
	}

	// グループ DM のメッセージ別テーブル (migration 069)。
	// 書き込みは post とこのテーブルへ二重に行い、窓・スライス系の読み取りは
	// このテーブルから返す。テーブル未作成の環境では post 側で処理する。
	async _groupDmMessagesTableReady(client) {
		const cached = this._groupDmMessagesTableState;
		if (cached && (cached.ready || Date.now() - cached.checkedAt < 60000)) return cached.ready;
		let ready = false;
		try {
			const { rows } = await client.query(
				"SELECT 1 FROM information_schema.tables WHERE table_name = 'group_dm_messages' LIMIT 1",
			);
			ready = rows.length > 0;
		} catch (_) {
			ready = false;
		}
		this._groupDmMessagesTableState = { ready, checkedAt: Date.now() };
		return ready;
	}

	async _insertGroupDmMessages(client, dmId, startSeq, messages) {
		const CHUNK = 200;
		for (let offset = 0; offset < messages.length; offset += CHUNK) {
			const slice = messages.slice(offset, offset + CHUNK);
			const placeholders = [];
			const params = [];
			slice.forEach((message, index) => {
				const base = params.length;
				placeholders.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::jsonb)`);
				params.push(
					String(dmId),
					startSeq + offset + index,
					message?.id != null ? String(message.id) : null,
					message?.userid != null && Number.isInteger(Number(message.userid)) ? Number(message.userid) : null,
					JSON.stringify(message ?? null),
				);
			});
			await client.query(
				`INSERT INTO group_dm_messages (dm_id, seq, message_id, sender_id, body)
				 VALUES ${placeholders.join(', ')}
				 ON CONFLICT (dm_id, seq) DO UPDATE
				 SET message_id = EXCLUDED.message_id, sender_id = EXCLUDED.sender_id, body = EXCLUDED.body`,
				params,
			);
		}
	}

	async _syncGroupDmMessages(client, dmId, posts) {
		if (!(await this._groupDmMessagesTableReady(client))) return;
		await client.query('DELETE FROM group_dm_messages WHERE dm_id = $1', [String(dmId)]);
		const list = Array.isArray(posts) ? posts : [];
		if (list.length > 0) await this._insertGroupDmMessages(client, dmId, 0, list);
	}

	async _appendGroupDmMessages(client, dmId, startSeq, messages) {
		if (!Array.isArray(messages) || messages.length === 0) return;
		if (!(await this._groupDmMessagesTableReady(client))) return;
		await this._insertGroupDmMessages(client, dmId, startSeq, messages);
	}

	_cachedGroupDmRead(key, loader) {
		const now = Date.now();
		const cached = this.groupDmReadCache.get(key);
		if (cached && cached.expiresAt > now) return cached.value;
		if (cached) this.groupDmReadCache.delete(key);

		if (this.groupDmReadCache.size >= GROUP_DM_READ_CACHE_MAX_ENTRIES) {
			for (const [cachedKey, entry] of this.groupDmReadCache) {
				if (entry.expiresAt <= now) this.groupDmReadCache.delete(cachedKey);
			}
			if (this.groupDmReadCache.size >= GROUP_DM_READ_CACHE_MAX_ENTRIES) {
				const oldestKey = this.groupDmReadCache.keys().next().value;
				if (oldestKey !== undefined) this.groupDmReadCache.delete(oldestKey);
			}
		}

		const generation = this.groupDmReadCacheGeneration;
		const promise = Promise.resolve()
			.then(loader)
			.then((value) => {
				if (
					this.groupDmReadCacheGeneration === generation
					&& this.groupDmReadCache.get(key)?.value === promise
				) {
					this.groupDmReadCache.set(key, {
						value,
						expiresAt: Date.now() + GROUP_DM_READ_CACHE_TTL_MS,
					});
				}
				return value;
			})
			.catch((error) => {
				if (this.groupDmReadCache.get(key)?.value === promise) this.groupDmReadCache.delete(key);
				throw error;
			});
		this.groupDmReadCache.set(key, {
			value: promise,
			expiresAt: Date.now() + GROUP_DM_READ_CACHE_TTL_MS,
		});
		return promise;
	}

	async getGroupDmsForUser(userId, { limit = 50, offset = 0 } = {}) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		return this._cachedGroupDmRead(`list:${Number(userId)}:${safeLimit}:${safeOffset}`, async () => {
			// 会話の全メッセージ(post)は一覧では不要。末尾メッセージと件数のみ取得する。
			// member @> ARRAY[$1] は整数配列の GIN 索引 (gin(member)) を利用できる形。
			let rows;
			try {
				({ rows } = await this.pool.query(
					`SELECT id, host_id, title, member, unread, time, created_at,
					        message_count,
					        latest_message
					   FROM group_dms
					  WHERE member @> ARRAY[$1]::int[]
					  ORDER BY time DESC LIMIT $2 OFFSET $3`,
					[Number(userId), safeLimit, safeOffset],
				));
			} catch (error) {
				if (!isMissingGroupDmSummaryColumn(error)) throw error;
				// migration 032 未適用の DB: 集約カラムを使わず従来どおり post 全件から組み立てる。
				if (!this._groupDmSummaryFallbackWarned) {
					this._groupDmSummaryFallbackWarned = true;
					console.warn('[PostgresAdapter] group_dms の message_count/latest_message が未作成です。migration 032 を適用してください。DM 一覧は post 取得にフォールバックします。');
				}
				({ rows } = await this.pool.query(
					`SELECT * FROM group_dms
					  WHERE member @> ARRAY[$1]::int[]
					  ORDER BY time DESC LIMIT $2 OFFSET $3`,
					[Number(userId), safeLimit, safeOffset],
				));
			}
			return rows.map((row) => normalizeGroupDmRow(row, Number(userId)));
		});
	}

	async getGroupDmVisibilityDataForUser(userId) {
		return this._cachedGroupDmRead(`visibility:${Number(userId)}`, async () => {
			// 未読分の著者だけを返す。退出済みの送信者の判定に使う。
			const unreadAuthorsExpr = await this._groupDmMessagesTableReady(this.pool)
				? `COALESCE((SELECT array_agg(DISTINCT sender_id) FROM (
						SELECT sender_id FROM group_dm_messages
						 WHERE dm_id = group_dms.id AND sender_id IS NOT NULL
						 ORDER BY seq DESC LIMIT (group_dms.unread ->> $2)::int
					) tail), ARRAY[]::int[])`
				: `COALESCE((SELECT array_agg(DISTINCT author_id) FROM (
						SELECT (elem ->> 'userid')::int AS author_id
						  FROM jsonb_array_elements(group_dms.post) WITH ORDINALITY AS t(elem, ord)
						 WHERE ord > jsonb_array_length(group_dms.post) - (group_dms.unread ->> $2)::int
						   AND elem ->> 'userid' ~ '^[0-9]+$'
					) tail), ARRAY[]::int[])`;
			const { rows } = await this.pool.query(
				`SELECT id, member, unread, ${unreadAuthorsExpr} AS unread_author_ids FROM group_dms WHERE member @> ARRAY[$1]::int[] AND (unread ->> $2) ~ '^[0-9]+$' AND (unread ->> $2)::int > 0`,
				[Number(userId), String(userId)],
			);
			return rows.map((row) => ({
				id: String(row.id),
				member: (row.member || []).map(Number),
				accepted: (() => {
					const unread = typeof row.unread === 'object' && row.unread !== null
						? row.unread
						: parseJsonSafe(row.unread, {});
					return Array.isArray(unread._accepted) ? unread._accepted.map(Number) : (row.member || []).map(Number);
				})(),
				unread: typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {}),
				unread_author_ids: (row.unread_author_ids || []).map(Number).filter(Number.isInteger),
			}));
		});
	}

	async getGroupDm(dmId) {
		if (!dmId) return null;
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const { rows } = await this.pool.query(
				`SELECT id, host_id, title, icon_data, member, unread, time, created_at, state_version, message_count, latest_message
				   FROM group_dms WHERE id = $1 LIMIT 1`,
				[String(dmId)],
			);
			if (!rows[0]) return null;
			const { rows: msgRows } = await this.pool.query(
				'SELECT body FROM group_dm_messages WHERE dm_id = $1 ORDER BY seq',
				[String(dmId)],
			);
			return normalizeGroupDmRow({ ...rows[0], post: msgRows.map((row) => row.body) });
		}
		const { rows } = await this.pool.query(
			'SELECT * FROM group_dms WHERE id = $1 LIMIT 1',
			[String(dmId)],
		);
		return normalizeGroupDmRow(rows[0] || null);
	}

	// 会話の窓取得用メタ情報。post 全件は読まず、件数だけを返す。
	// forCall の場合は通話の参加判定に要る列だけを読み、読み取りキャッシュに相乗りする。
	async getGroupDmWindowMeta(dmId, { forCall = false } = {}) {
		if (!dmId) return null;
		if (forCall) {
			return this._cachedGroupDmRead(`callmeta:${String(dmId)}`, async () => {
				let row;
				try {
					({ rows: [row] } = await this.pool.query(
						`SELECT id, host_id, title, member, unread, time, created_at, state_version, message_count
						   FROM group_dms WHERE id = $1 LIMIT 1`,
						[String(dmId)],
					));
				} catch (error) {
					if (!isMissingGroupDmSummaryColumn(error)) throw error;
					({ rows: [row] } = await this.pool.query(
						`SELECT id, host_id, title, member, unread, time, created_at, state_version
						   FROM group_dms WHERE id = $1 LIMIT 1`,
						[String(dmId)],
					));
					if (row) row.message_count = 0;
				}
				if (!row) return null;
				return normalizeGroupDmRow({ ...row, post: undefined, latest_message: null });
			});
		}
		let row;
		const totalCountExpr = await this._groupDmMessagesTableReady(this.pool)
			? '(SELECT COUNT(*)::int FROM group_dm_messages WHERE dm_id = group_dms.id)'
			: 'jsonb_array_length(post)';
		try {
			({ rows: [row] } = await this.pool.query(
				`SELECT id, host_id, title, icon_data, member, unread, time, created_at, state_version,
				        message_count, ${totalCountExpr} AS total_count
				   FROM group_dms WHERE id = $1 LIMIT 1`,
				[String(dmId)],
			));
		} catch (error) {
			if (!isMissingGroupDmSummaryColumn(error)) throw error;
			({ rows: [row] } = await this.pool.query(
				`SELECT id, host_id, title, icon_data, member, unread, time, created_at, state_version,
				        ${totalCountExpr} AS total_count
				   FROM group_dms WHERE id = $1 LIMIT 1`,
				[String(dmId)],
			));
			if (row) row.message_count = row.total_count;
		}
		if (!row) return null;
		const dm = normalizeGroupDmRow({ ...row, post: undefined, latest_message: null });
		dm.total_count = Number(row.total_count) || 0;
		return dm;
	}

	// メッセージ列の [start, end]（両端含む）の範囲だけを返す。
	async getGroupDmMessageSlice(dmId, start, end) {
		const s = Math.max(0, Math.floor(Number(start)) || 0);
		const e = Math.floor(Number(end));
		if (!Number.isFinite(e) || e < s) return [];
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const { rows } = await this.pool.query(
				'SELECT body FROM group_dm_messages WHERE dm_id = $1 AND seq >= $2 AND seq <= $3 ORDER BY seq',
				[String(dmId), s, e],
			);
			return rows.map((row) => row.body);
		}
		const { rows } = await this.pool.query(
			`SELECT jsonb_path_query_array(post, '$[${s} to ${e}]') AS slice FROM group_dms WHERE id = $1`,
			[String(dmId)],
		);
		return Array.isArray(rows[0]?.slice) ? rows[0].slice : [];
	}

	// 全メッセージの userid 値（重複あり、順序保持）を返す。著者集合の判定用。
	// start/end 指定時はその範囲（両端含む）の分だけを返す。
	async getGroupDmAuthorIds(dmId, start = null, end = null) {
		let range = null;
		if (start != null && end != null) {
			const s = Math.max(0, Math.floor(Number(start)) || 0);
			const e = Math.floor(Number(end));
			if (!Number.isFinite(e) || e < s) return [];
			range = { s, e };
		}
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const { rows } = range
				? await this.pool.query(
					'SELECT array_agg(sender_id ORDER BY seq) FILTER (WHERE sender_id IS NOT NULL) AS ids FROM group_dm_messages WHERE dm_id = $1 AND seq >= $2 AND seq <= $3',
					[String(dmId), range.s, range.e],
				)
				: await this.pool.query(
					'SELECT array_agg(sender_id ORDER BY seq) FILTER (WHERE sender_id IS NOT NULL) AS ids FROM group_dm_messages WHERE dm_id = $1',
					[String(dmId)],
				);
			return Array.isArray(rows[0]?.ids) ? rows[0].ids : [];
		}
		const path = range ? `$[${range.s} to ${range.e}].userid` : '$[*].userid';
		const { rows } = await this.pool.query(
			`SELECT jsonb_path_query_array(post, '${path}') AS ids FROM group_dms WHERE id = $1`,
			[String(dmId)],
		);
		return Array.isArray(rows[0]?.ids) ? rows[0].ids : [];
	}

	// 候補著者だけの発言件数を返す。全履歴の著者ID列は返さない。
	async getGroupDmAuthorCounts(dmId, authorIds, start = null, end = null) {
		const counts = new Map();
		const ids = [...new Set((authorIds || []).map(Number).filter(Number.isInteger))];
		if (ids.length === 0) return counts;
		let range = null;
		if (start != null && end != null) {
			const s = Math.max(0, Math.floor(Number(start)) || 0);
			const e = Math.floor(Number(end));
			if (!Number.isFinite(e) || e < s) return counts;
			range = { s, e };
		}
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const { rows } = range
				? await this.pool.query(
					'SELECT sender_id, COUNT(*)::int AS n FROM group_dm_messages WHERE dm_id = $1 AND sender_id = ANY($2::int[]) AND seq >= $3 AND seq <= $4 GROUP BY sender_id',
					[String(dmId), ids, range.s, range.e],
				)
				: await this.pool.query(
					'SELECT sender_id, COUNT(*)::int AS n FROM group_dm_messages WHERE dm_id = $1 AND sender_id = ANY($2::int[]) GROUP BY sender_id',
					[String(dmId), ids],
				);
			for (const row of rows) counts.set(Number(row.sender_id), Number(row.n) || 0);
			return counts;
		}
		const { rows } = range
			? await this.pool.query(
				`SELECT (e.value->>'userid')::int AS sender_id, COUNT(*)::int AS n
				   FROM group_dms, jsonb_array_elements(post) WITH ORDINALITY AS e(value, ord)
				  WHERE group_dms.id = $1 AND (e.value->>'userid') ~ '^-?[0-9]+$'
				    AND (e.value->>'userid')::int = ANY($2::int[])
				    AND e.ord - 1 >= $3 AND e.ord - 1 <= $4
				  GROUP BY sender_id`,
				[String(dmId), ids, range.s, range.e],
			)
			: await this.pool.query(
				`SELECT (e->>'userid')::int AS sender_id, COUNT(*)::int AS n
				   FROM group_dms, jsonb_array_elements(post) e
				  WHERE group_dms.id = $1 AND (e->>'userid') ~ '^-?[0-9]+$'
				    AND (e->>'userid')::int = ANY($2::int[])
				  GROUP BY sender_id`,
				[String(dmId), ids],
			);
		for (const row of rows) counts.set(Number(row.sender_id), Number(row.n) || 0);
		return counts;
	}

	// 指定 ID のうち会話内に実在するものの集合を返す。
	async getGroupDmExistingMessageIds(dmId, messageIds) {
		const ids = [...new Set((messageIds || []).map(String))];
		const existing = new Set();
		if (ids.length === 0) return existing;
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const { rows } = await this.pool.query(
				'SELECT DISTINCT message_id AS id FROM group_dm_messages WHERE dm_id = $1 AND message_id = ANY($2::text[])',
				[String(dmId), ids],
			);
			for (const row of rows) existing.add(row.id);
			return existing;
		}
		if (ids.length > 32) {
			const { rows } = await this.pool.query(
				`SELECT DISTINCT e->>'id' AS id FROM group_dms, jsonb_array_elements(post) e
				  WHERE group_dms.id = $1 AND (e->>'id') = ANY($2::text[])`,
				[String(dmId), ids],
			);
			for (const row of rows) existing.add(row.id);
			return existing;
		}
		await Promise.all(ids.map(async (messageId) => {
			const { rows } = await this.pool.query(
				`SELECT jsonb_path_exists(post, '$[*] ? (@.id == $x)', $2::jsonb) AS ex FROM group_dms WHERE id = $1`,
				[String(dmId), JSON.stringify({ x: messageId })],
			);
			if (rows[0]?.ex) existing.add(messageId);
		}));
		return existing;
	}

	// メッセージ ID の配列内位置（0始まり）。無ければ -1。
	async getGroupDmMessageIndex(dmId, messageId) {
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const { rows } = await this.pool.query(
				'SELECT seq FROM group_dm_messages WHERE dm_id = $1 AND message_id = $2 ORDER BY seq LIMIT 1',
				[String(dmId), String(messageId)],
			);
			return rows[0] ? Number(rows[0].seq) : -1;
		}
		const { rows } = await this.pool.query(
			`SELECT (ord - 1)::int AS idx FROM group_dms, jsonb_array_elements(post) WITH ORDINALITY AS t(e, ord)
			  WHERE group_dms.id = $1 AND (e->>'id') = $2 LIMIT 1`,
			[String(dmId), String(messageId)],
		);
		return rows[0] ? Number(rows[0].idx) : -1;
	}

	// 対象ユーザーをブロックしているユーザーの ID 一覧。
	async getBlockerUserIds(userId) {
		const uid = Number(userId);
		if (!Number.isInteger(uid) || uid < 0) return [];
		const { rows } = await this.pool.query(
			'SELECT id FROM users WHERE "block" @> $1::jsonb OR "block" @> $2::jsonb',
			[JSON.stringify([uid]), JSON.stringify([String(uid)])],
		);
		return rows.map((row) => Number(row.id));
	}

	async createGroupDm(dmData) {
		const hostId = Number(dmData.hostId);
		const member = Array.from(new Set((dmData.member || [hostId]).map(Number).filter(Number.isInteger)));
		const id = crypto.randomUUID();
		const now = new Date().toISOString();
		const title = String(dmData.title || '');
		const unreadObj = dmData.unread && typeof dmData.unread === 'object' ? { ...dmData.unread } : {};
		if (Array.isArray(dmData.accepted)) {
			unreadObj._accepted = dmData.accepted.map(Number).filter(Number.isInteger);
		}

		const { rows } = await this.pool.query(
			`INSERT INTO group_dms (id, host_id, title, member, post, unread, time, created_at)
			 VALUES ($1, $2, $3, $4::int[], '[]'::jsonb, $5::jsonb, $6, $6)
			 RETURNING *`,
			[id, hostId, title, member, JSON.stringify(unreadObj), now],
		);
		this._clearGroupDmReadCache();
		return normalizeGroupDmRow(rows[0], hostId);
	}

	async updateGroupDm(dmId, updates, expectedPost = undefined, expectedState = undefined) {
		const sets = [];
		const values = [];
		let i = 1;

		if (updates.title !== undefined) {
			sets.push(`title = $${i++}`);
			values.push(String(updates.title));
		}
		if (updates.icon_data !== undefined) {
			sets.push(`icon_data = $${i++}`);
			values.push(updates.icon_data == null ? null : String(updates.icon_data));
		}
		if (updates.member !== undefined) {
			const memberSet = Array.from(new Set(updates.member.map(Number).filter(Number.isInteger)));
			sets.push(`member = $${i++}::int[]`);
			values.push(memberSet);
		}
		if (updates.host_id !== undefined || updates.hostId !== undefined) {
			sets.push(`host_id = $${i++}`);
			values.push(Number(updates.host_id ?? updates.hostId));
		}
		if (updates.post !== undefined) {
			const postPlaceholder = `$${i++}`;
			sets.push(`post = ${postPlaceholder}::jsonb`);
			// 一覧用の集約カラムも同時に更新する。
			sets.push(`message_count = jsonb_array_length(${postPlaceholder}::jsonb)`);
			sets.push(`latest_message = CASE WHEN jsonb_array_length(${postPlaceholder}::jsonb) > 0 THEN (${postPlaceholder}::jsonb) -> -1 ELSE NULL END`);
			values.push(JSON.stringify(updates.post));
		}
		if (updates.unread !== undefined) {
			sets.push(`unread = $${i++}::jsonb`);
			values.push(JSON.stringify(updates.unread));
		} else if (updates.accepted !== undefined) {
			sets.push(`unread = jsonb_set(COALESCE(unread, '{}'::jsonb), '{_accepted}', $${i++}::jsonb)`);
			values.push(JSON.stringify(Array.from(new Set(updates.accepted.map(Number).filter(Number.isInteger)))));
		}
		if (updates.time !== undefined) {
			sets.push(`time = $${i++}`);
			values.push(toIsoString(updates.time));
		}

		if (sets.length === 0) {
			this._clearGroupDmReadCache();
			return this.getGroupDm(dmId);
		}

		values.push(String(dmId));
		let condition = '';
		const expectedPostFromTable = expectedPost !== undefined && await this._groupDmMessagesTableReady(this.pool);
		if (expectedPost !== undefined) {
			values.push(JSON.stringify(expectedPost));
			condition += expectedPostFromTable
				? ` AND COALESCE((SELECT jsonb_agg(body ORDER BY seq) FROM group_dm_messages WHERE dm_id = $${i}), '[]'::jsonb) = $${values.length}::jsonb`
				: ` AND post = $${values.length}::jsonb`;
		}
		if (expectedState) {
			values.push(Number(expectedState.host_id), expectedState.member, JSON.stringify(expectedState.accepted));
			condition += ` AND host_id = $${values.length - 2} AND member = $${values.length - 1}::int[] AND COALESCE(unread->'_accepted', to_jsonb(member)) = $${values.length}::jsonb`;
			values.push(String(expectedState.state_version));
			condition += ` AND state_version = $${values.length}::bigint`;
		}
		const rows = await this._withTransaction(async (client) => {
			const { rows: updatedRows } = await client.query(
				`UPDATE group_dms SET ${sets.join(', ')} WHERE id = $${i}${condition} RETURNING *`,
				values,
			);
			if (updatedRows[0] && updates.post !== undefined) {
				await trackRemoval(client);
				await this._syncGroupDmMessages(client, dmId, updates.post);
			}
			return updatedRows;
		});
		this._clearGroupDmReadCache();
		if (!rows[0]) return null;
		// テーブルが正の環境では、post 列でなくテーブルから組み立てた行を返す。
		if (await this._groupDmMessagesTableReady(this.pool)) {
			return this.getGroupDm(dmId);
		}
		return normalizeGroupDmRow(rows[0]);
	}

	async editGroupDmMessage(dmId, messageId, userId, content, e2e = null) {
		if (await this._groupDmMessagesTableReady(this.pool)) {
			return this._editGroupDmMessageFromTable(dmId, messageId, userId, content, e2e);
		}
		return this._editGroupDmMessageLegacy(dmId, messageId, userId, content, e2e);
	}

	// メッセージ別テーブルを正とする編集経路。全履歴は読まず、対象の行だけを書き換える。
	async _editGroupDmMessageFromTable(dmId, messageId, userId, content, e2e = null) {
		const result = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT member, unread FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
			const row = rows[0];
			if (!row) return { error: 'not_found' };
			if (!(row.member || []).map(Number).includes(Number(userId))) return { error: 'forbidden' };
			const unread = typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {});
			const accepted = Array.isArray(unread._accepted) ? unread._accepted : row.member;
			if (!accepted.map(Number).includes(Number(userId))) return { error: 'forbidden' };
			const { rows: msgRows } = await client.query(
				'SELECT seq, body FROM group_dm_messages WHERE dm_id = $1 AND message_id = $2 ORDER BY seq LIMIT 1',
				[String(dmId), String(messageId)],
			);
			if (!msgRows[0]) return { error: 'not_found' };
			const message = msgRows[0].body;
			if (Number(message.userid) !== Number(userId) || message.type !== 'user' || message.deleted || message.deleted_at) return { error: 'forbidden' };
			if (Boolean(message.e2e) !== Boolean(e2e)) return { error: 'forbidden' };
			const edited = e2e
				? { ...message, content: '', e2e, edited_at: new Date().toISOString() }
				: { ...message, content, edited_at: new Date().toISOString() };
			await client.query(
				'UPDATE group_dm_messages SET body = $3::jsonb WHERE dm_id = $1 AND seq = $2',
				[String(dmId), msgRows[0].seq, JSON.stringify(edited)],
			);
			// 最終メッセージの編集では集約カラムも合わせる。世代は従来どおり
			// 編集ごとに進める（トリガーは集約列の変化では進めないため明示加算）。
			const { rows: tailRows } = await client.query(
				'SELECT body FROM group_dm_messages WHERE dm_id = $1 ORDER BY seq DESC LIMIT 1',
				[String(dmId)],
			);
			await client.query(
				'UPDATE group_dms SET latest_message = $2::jsonb, state_version = state_version + 1 WHERE id = $1',
				[String(dmId), JSON.stringify(tailRows[0]?.body ?? null)],
			);
			return { message: edited, member: row.member.filter((id) => accepted.map(Number).includes(Number(id))) };
		});
		this._clearGroupDmReadCache();
		return result;
	}

	async _editGroupDmMessageLegacy(dmId, messageId, userId, content, e2e = null) {
		const result = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT * FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
			const row = rows[0];
			if (!row) return { error: 'not_found' };
			if (!(row.member || []).map(Number).includes(Number(userId))) return { error: 'forbidden' };
			const unread = typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {});
			const accepted = Array.isArray(unread._accepted) ? unread._accepted : row.member;
			if (!accepted.map(Number).includes(Number(userId))) return { error: 'forbidden' };
			const posts = Array.isArray(row.post) ? row.post : parseJsonSafe(row.post, []);
			const index = posts.findIndex((item) => String(item.id) === String(messageId));
			if (index < 0) return { error: 'not_found' };
			const message = posts[index];
			if (Number(message.userid) !== Number(userId) || message.type !== 'user' || message.deleted || message.deleted_at) return { error: 'forbidden' };
			if (Boolean(message.e2e) !== Boolean(e2e)) return { error: 'forbidden' };
			posts[index] = e2e
				? { ...message, content: '', e2e, edited_at: new Date().toISOString() }
				: { ...message, content, edited_at: new Date().toISOString() };
			await client.query('UPDATE group_dms SET post = $2::jsonb, latest_message = $2::jsonb -> -1 WHERE id = $1', [String(dmId), JSON.stringify(posts)]);
			if (await this._groupDmMessagesTableReady(client)) {
				await client.query(
					'UPDATE group_dm_messages SET body = $3::jsonb WHERE dm_id = $1 AND seq = $2',
					[String(dmId), index, JSON.stringify(posts[index])],
				);
			}
			return { message: posts[index], member: row.member.filter((id) => accepted.map(Number).includes(Number(id))) };
		});
		this._clearGroupDmReadCache();
		return result;
	}

	async _getGroupDmReactionEntry(client, dmId, messageId, userId, useTable, lock = false) {
		const { rows: [dm] } = await client.query(`SELECT member, unread FROM group_dms WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [String(dmId)]);
		if (!dm) return null;
		const query = useTable
			? 'SELECT seq, body FROM group_dm_messages WHERE dm_id = $1 AND message_id = $2 LIMIT 2'
			: `SELECT ord - 1 AS seq, body FROM group_dms, jsonb_array_elements(post) WITH ORDINALITY AS messages(body, ord)
				WHERE id = $1 AND body ->> 'id' = $2 LIMIT 2`;
		const { rows } = await client.query(query, [String(dmId), String(messageId)]);
		if (rows.length !== 1) return null;
		const unread = parseJsonSafe(dm.unread, {});
		const target = dmReactionTarget(rows[0].body, dm.member, unread._accepted, userId);
		return target ? { seq: Number(rows[0].seq), target } : null;
	}

	async getGroupDmReactionTarget(dmId, messageId, userId) {
		const useTable = await this._groupDmMessagesTableReady(this.pool);
		return (await this._getGroupDmReactionEntry(this.pool, dmId, messageId, userId, useTable))?.target ?? null;
	}

	async setGroupDmReaction(dmId, messageId, userId, reaction, add, expected) {
		const useTable = await this._groupDmMessagesTableReady(this.pool);
		const result = await this._withTransaction(async (client) => {
			const entry = await this._getGroupDmReactionEntry(client, dmId, messageId, userId, useTable, true);
			if (!entry) return { error: 'not_found' };
			const { seq, target } = entry;
			if (!sameDmReactionTarget(target, expected)) return { error: 'conflict' };
			const result = updateDmReactions(target.message, Number(userId), reaction, add, target.audience);
			if (result.error) return result;
			if (result.changed) {
				const payload = JSON.stringify(result.message);
				if (useTable) {
					await client.query('UPDATE group_dm_messages SET body = $3::jsonb WHERE dm_id = $1 AND seq = $2', [String(dmId), seq, payload]);
					await client.query(`UPDATE group_dms SET latest_message = CASE WHEN latest_message ->> 'id' = $2 THEN $3::jsonb ELSE latest_message END,
						state_version = state_version + 1 WHERE id = $1`, [String(dmId), String(messageId), payload]);
				} else {
					await client.query(`UPDATE group_dms SET post = jsonb_set(post, $2::text[], $3::jsonb),
						latest_message = CASE WHEN latest_message ->> 'id' = $4 THEN $3::jsonb ELSE latest_message END WHERE id = $1`,
					[String(dmId), [String(seq)], payload, String(messageId)]);
				}
			}
			return { ...result, audience: target.audience };
		});
		if (result.changed) this._clearGroupDmReadCache();
		return result;
	}

	async deleteGroupDmMessage(dmId, messageId, userId, expectedState = undefined) {
		if (await this._groupDmMessagesTableReady(this.pool)) {
			return this._deleteGroupDmMessageFromTable(dmId, messageId, userId, expectedState);
		}
		return this._deleteGroupDmMessageLegacy(dmId, messageId, userId, expectedState);
	}

	// メッセージ別テーブルを正とする削除経路。全履歴は読まず、対象の行だけを
	// 削除して seq を詰める。自分のメッセージの返信参照だけを外す範囲と、
	// 世代の進み幅は従来の全置換経路と一致させる。
	async _deleteGroupDmMessageFromTable(dmId, messageId, userId, expectedState = undefined) {
		const result = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT host_id, member, unread, state_version FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
			const row = rows[0];
			if (!row) return { error: 'not_found' };
			const members = (row.member || []).map(Number);
			const unread = typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {});
			const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : members;
			if (expectedState && (String(row.state_version) !== String(expectedState.state_version)
				|| Number(row.host_id) !== Number(expectedState.host_id)
				|| JSON.stringify(members) !== JSON.stringify((expectedState.member || []).map(Number))
				|| JSON.stringify(accepted) !== JSON.stringify((expectedState.accepted || []).map(Number)))) {
				return { error: 'conflict' };
			}
			if (!members.includes(Number(userId)) || !accepted.includes(Number(userId))) return { error: 'not_found' };
			const { rows: msgRows } = await client.query(
				'SELECT seq, body FROM group_dm_messages WHERE dm_id = $1 AND message_id = $2 ORDER BY seq',
				[String(dmId), String(messageId)],
			);
			if (msgRows.length !== 1) return { error: 'not_found' };
			const target = msgRows[0];
			if (!target.body || target.body.type !== 'user' || Number(target.body.userid) !== Number(userId)) return { error: 'not_found' };
			await trackRemoval(client);
			await client.query('DELETE FROM group_dm_messages WHERE dm_id = $1 AND seq = $2', [String(dmId), target.seq]);
			await client.query(
				`UPDATE group_dm_messages SET body = body - 'reply_to'
				  WHERE dm_id = $1 AND body ->> 'reply_to' = $2 AND body ->> 'type' = 'user' AND body ->> 'userid' = $3`,
				[String(dmId), String(messageId), String(userId)],
			);
			// seq を詰める。主キーと衝突しないよう負数へ退避してから戻す。
			await client.query('UPDATE group_dm_messages SET seq = -seq WHERE dm_id = $1 AND seq > $2', [String(dmId), target.seq]);
			await client.query('UPDATE group_dm_messages SET seq = -seq - 1 WHERE dm_id = $1 AND seq < 0', [String(dmId)]);
			const { rows: tailRows } = await client.query(
				'SELECT body FROM group_dm_messages WHERE dm_id = $1 ORDER BY seq DESC LIMIT 1',
				[String(dmId)],
			);
			await client.query(
				`UPDATE group_dms
				    SET message_count = (SELECT COUNT(*)::int FROM group_dm_messages WHERE dm_id = $1),
				        latest_message = $2::jsonb,
				        state_version = state_version + 1
				  WHERE id = $1`,
				[String(dmId), tailRows[0] ? JSON.stringify(tailRows[0].body) : null],
			);
			return { success: true, message: target.body, audience: members.filter(id => accepted.includes(id)) };
		});
		this._clearGroupDmReadCache();
		return result;
	}

	async _deleteGroupDmMessageLegacy(dmId, messageId, userId, expectedState = undefined) {
		const result = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT * FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
			const row = rows[0];
			if (!row) return { error: 'not_found' };
			const members = (row.member || []).map(Number);
			const unread = typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {});
			const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : members;
			if (expectedState && (String(row.state_version) !== String(expectedState.state_version)
				|| Number(row.host_id) !== Number(expectedState.host_id)
				|| JSON.stringify(members) !== JSON.stringify((expectedState.member || []).map(Number))
				|| JSON.stringify(accepted) !== JSON.stringify((expectedState.accepted || []).map(Number)))) {
				return { error: 'conflict' };
			}
			if (!members.includes(Number(userId)) || !accepted.includes(Number(userId))) return { error: 'not_found' };
			const posts = Array.isArray(row.post) ? row.post : parseJsonSafe(row.post, []);
			const matches = posts.filter((message) => String(message?.id) === String(messageId));
			if (matches.length !== 1) return { error: 'not_found' };
			const target = matches[0];
			if (!target || target.type !== 'user' || Number(target.userid) !== Number(userId)) return { error: 'not_found' };
			const next = posts.filter((message) => message !== target).map((message) => {
				if (!message || message.type !== 'user' || Number(message.userid) !== Number(userId) || String(message.reply_to) !== String(messageId)) return message;
				const { reply_to: _replyTo, ...rest } = message;
				return rest;
			});
			await client.query(
				`UPDATE group_dms
				    SET post = $2::jsonb,
				        message_count = jsonb_array_length($2::jsonb),
				        latest_message = CASE WHEN jsonb_array_length($2::jsonb) > 0 THEN ($2::jsonb) -> -1 ELSE NULL END
				  WHERE id = $1`,
				[String(dmId), JSON.stringify(next)],
			);
			if (await this._groupDmMessagesTableReady(client)) {
				await this._syncGroupDmMessages(client, dmId, next);
			}
			return { success: true, message: target, audience: members.filter(id => accepted.includes(id)) };
		});
		this._clearGroupDmReadCache();
		return result;
	}

	// メッセージ別テーブルを正とするリアクション更新。メッセージ本文と独立して
	// 扱い、入力履歴の世代 (state_version) は進めない。
	async updateGroupDmMessageReactions(dmId, messageId, userId, emoji, action) {
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const result = await this._withTransaction(async (client) => {
				const { rows } = await client.query('SELECT member, unread FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
				const row = rows[0];
				if (!row) return { error: 'not_found' };
				const members = (row.member || []).map(Number);
				const unread = typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {});
				const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : members;
				if (!members.includes(Number(userId)) || !accepted.includes(Number(userId))) return { error: 'forbidden' };
				const { rows: msgRows } = await client.query(
					'SELECT seq, body FROM group_dm_messages WHERE dm_id = $1 AND message_id = $2 ORDER BY seq LIMIT 1',
					[String(dmId), String(messageId)],
				);
				if (!msgRows[0]) return { error: 'not_found' };
				const message = msgRows[0].body;
				if (!message || (message.type && message.type !== 'user') || message.deleted || message.deleted_at) return { error: 'not_found' };
				const applied = applyDmReaction(message.reactions, { emoji, userId, action });
				if (applied.error) return { error: applied.error };
				const reactions = normalizeDmReactions(applied.reactions);
				const updated = { ...message, reactions };
				if (applied.changed) {
					await client.query(
						'UPDATE group_dm_messages SET body = $3::jsonb WHERE dm_id = $1 AND seq = $2',
						[String(dmId), msgRows[0].seq, JSON.stringify(updated)],
					);
				}
				return { message: updated, reactions };
			});
			this._clearGroupDmReadCache();
			return result;
		}
		const result = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT member, unread, post FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
			const row = rows[0];
			if (!row) return { error: 'not_found' };
			const members = (row.member || []).map(Number);
			const unread = typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {});
			const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : members;
			if (!members.includes(Number(userId)) || !accepted.includes(Number(userId))) return { error: 'forbidden' };
			const posts = Array.isArray(row.post) ? row.post : parseJsonSafe(row.post, []);
			const index = posts.findIndex((item) => String(item?.id) === String(messageId));
			if (index < 0) return { error: 'not_found' };
			const message = posts[index];
			if (!message || (message.type && message.type !== 'user') || message.deleted || message.deleted_at) return { error: 'not_found' };
			const applied = applyDmReaction(message.reactions, { emoji, userId, action });
			if (applied.error) return { error: applied.error };
			const reactions = normalizeDmReactions(applied.reactions);
			const updated = { ...message, reactions };
			if (applied.changed) {
				posts[index] = updated;
				await client.query(
					'UPDATE group_dms SET post = $2::jsonb, latest_message = $2::jsonb -> -1 WHERE id = $1',
					[String(dmId), JSON.stringify(posts)],
				);
			}
			return { message: updated, reactions };
		});
		this._clearGroupDmReadCache();
		return result;
	}

	async appendToGroupDm(dmId, message, senderId = null, options = undefined) {
		if (await this._groupDmMessagesTableReady(this.pool)) {
			return this._appendToGroupDmTable(dmId, message, senderId, options);
		}
		return this._appendToGroupDmLegacy(dmId, message, senderId, options);
	}

	// メッセージ別テーブルを正とする追記経路。全履歴は読まず、メタ列の行ロックで
	// 採番し、新しい行だけを挿入する。message_count はテーブル側の最大 seq から
	// 導き直すため、集約カラムがずれていてもここで揃う。
	async _appendToGroupDmTable(dmId, message, senderId = null, options = undefined) {
		const result = await this._withTransaction(async (client) => {
			const { rows: existingRows } = await client.query(
				'SELECT host_id, title, icon_data, member, unread, time, created_at, state_version, latest_message FROM group_dms WHERE id = $1 FOR UPDATE',
				[String(dmId)],
			);
			const row = existingRows[0];
			if (!row) return null;

			const unread = { ...(typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {})) };
			const members = (row.member || []).map(Number);
			const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : members;
			if (options?.requestId != null && members.includes(Number(senderId))) {
				const { rows } = await client.query('SELECT request_hash, response_message FROM group_dm_send_requests WHERE dm_id = $1 AND sender_id = $2 AND request_id = $3', [String(dmId), Number(senderId), options.requestId]);
				if (rows[0]) {
					if (rows[0].request_hash !== options.requestHash) return { idempotencyConflict: true };
					return { ...normalizeGroupDmRow({ ...row, id: String(dmId) }, senderId), idempotencyReplay: rows[0].response_message };
				}
			}
			if (options) {
				const expected = options.expectedState;
				if (!expected || !members.includes(Number(senderId)) || String(row.state_version) !== String(expected.state_version) || Number(row.host_id) !== Number(expected.host_id) || JSON.stringify(members) !== JSON.stringify(expected.member) || JSON.stringify(accepted) !== JSON.stringify(expected.accepted)) return null;
				if (!accepted.includes(Number(senderId))) return null;
			}
			const time = message.time ? toIsoString(message.time) : new Date().toISOString();
			const appended = [message];
			const { rows: seqRows } = await client.query(
				'SELECT COALESCE(MAX(seq), -1) AS max_seq FROM group_dm_messages WHERE dm_id = $1',
				[String(dmId)],
			);
			const baseSeq = Number(seqRows[0]?.max_seq ?? -1) + 1;
			await this._insertGroupDmMessages(client, dmId, baseSeq, appended);

			if (senderId !== null) {
				unread[String(senderId)] = 0;
				for (const memberId of row.member || []) {
					const normalizedMemberId = Number(memberId);
					if (normalizedMemberId === Number(senderId)) continue;
					const key = String(normalizedMemberId);
					unread[key] = Number(unread[key] || 0) + appended.length;
				}
			}

			// 世代は従来どおり追記ごとに1つ進める。トリガーは post / time の変化で
			// 進める作りだが、この経路では post を書かず time が前回と同値になり得る
			// ため、明示的に加算して進み幅を一致させる。
			const { rows } = await client.query(
				`UPDATE group_dms
				 SET message_count = $2,
				     latest_message = $3::jsonb,
				     time = $4,
				     unread = $5::jsonb,
				     state_version = state_version + 1
				 WHERE id = $1
				 RETURNING host_id, title, icon_data, member, unread, time, created_at, state_version, message_count, latest_message`,
				[String(dmId), baseSeq + appended.length, JSON.stringify(message), time, JSON.stringify(unread)],
			);
			if (options?.requestId != null) {
				await client.query('INSERT INTO group_dm_send_requests (dm_id, sender_id, request_id, request_hash, response_message) VALUES ($1, $2, $3, $4, $5::jsonb)', [String(dmId), Number(senderId), options.requestId, options.requestHash, JSON.stringify(message)]);
			}
			return normalizeGroupDmRow({ ...rows[0], id: String(dmId) }, senderId);
		});
		this._clearGroupDmReadCache();
		return result;
	}

	async _appendToGroupDmLegacy(dmId, message, senderId = null, options = undefined) {
		const result = await this._withTransaction(async (client) => {
			const { rows: existingRows } = await client.query(
				'SELECT * FROM group_dms WHERE id = $1 FOR UPDATE',
				[String(dmId)],
			);
			const row = existingRows[0];
			if (!row) return null;

			const unread = { ...(typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {})) };
			const members = (row.member || []).map(Number);
			const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : members;
			if (options?.requestId != null && members.includes(Number(senderId))) {
				const { rows } = await client.query('SELECT request_hash, response_message FROM group_dm_send_requests WHERE dm_id = $1 AND sender_id = $2 AND request_id = $3', [String(dmId), Number(senderId), options.requestId]);
				if (rows[0]) {
					if (rows[0].request_hash !== options.requestHash) return { idempotencyConflict: true };
					return { ...normalizeGroupDmRow(row, senderId), idempotencyReplay: rows[0].response_message };
				}
			}
			if (options) {
				const expected = options.expectedState;
				if (!expected || !members.includes(Number(senderId)) || String(row.state_version) !== String(expected.state_version) || Number(row.host_id) !== Number(expected.host_id) || JSON.stringify(members) !== JSON.stringify(expected.member) || JSON.stringify(accepted) !== JSON.stringify(expected.accepted)) return null;
				if (!accepted.includes(Number(senderId))) return null;
			}
			const time = message.time ? toIsoString(message.time) : new Date().toISOString();
			const posts = Array.isArray(row.post) ? row.post : parseJsonSafe(row.post, []);
			posts.push(message);

		if (senderId !== null) {
			unread[String(senderId)] = 0;
			for (const memberId of row.member || []) {
					const normalizedMemberId = Number(memberId);
					if (normalizedMemberId === Number(senderId)) continue;
					const key = String(normalizedMemberId);
					unread[key] = Number(unread[key] || 0) + 1;
				}
			}

			const { rows } = await client.query(
				`UPDATE group_dms
				 SET post = $1::jsonb,
				     message_count = message_count + $5,
				     latest_message = $1::jsonb -> -1,
				     time = $2,
				     unread = $3::jsonb
				 WHERE id = $4
				 RETURNING *`,
				[JSON.stringify(posts), time, JSON.stringify(unread), String(dmId), 1],
			);
			if (rows[0]) {
				await this._appendGroupDmMessages(client, dmId, posts.length - 1, posts.slice(posts.length - 1));
			}
			if (options?.requestId != null) {
				await client.query('INSERT INTO group_dm_send_requests (dm_id, sender_id, request_id, request_hash, response_message) VALUES ($1, $2, $3, $4, $5::jsonb)', [String(dmId), Number(senderId), options.requestId, options.requestHash, JSON.stringify(message)]);
			}
			return normalizeGroupDmRow(rows[0], senderId);
		});
		this._clearGroupDmReadCache();
		return result;
	}

	async markGroupDmRead(dmId, userId, cursor = null) {
		const useTable = cursor && await this._groupDmMessagesTableReady(this.pool);
		const result = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT unread FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
			if (!rows[0]) return;
			const unread = { ...(typeof rows[0].unread === 'object' && rows[0].unread !== null ? rows[0].unread : parseJsonSafe(rows[0].unread, {})) };
			const previous = Number(unread[userId] || 0);
			let trailing = 0;
			if (cursor) {
				const entry = await this._getGroupDmReactionEntry(client, dmId, cursor.messageId, userId, useTable);
				if (!entry || Number(entry.target.message.userid) !== cursor.senderId) return { error: 'not_found' };
				const query = useTable ? 'SELECT COUNT(*) AS trailing FROM group_dm_messages WHERE dm_id = $1 AND seq > $2'
					: 'SELECT jsonb_array_length(post) - $2::int - 1 AS trailing FROM group_dms WHERE id = $1';
				const { rows: [count] } = await client.query(query, [String(dmId), entry.seq]);
				trailing = Number(count.trailing);
			}
			unread[String(userId)] = Math.min(previous, trailing);
			const changed = Number(unread[userId]) < previous;
			if (changed) await client.query('UPDATE group_dms SET unread = $2::jsonb WHERE id = $1', [String(dmId), JSON.stringify(unread)]);
			return { unread_count: unread[userId], changed };
		});
		this._clearGroupDmReadCache();
		return result;
	}

	async getGroupDmUnreadCounts(userId) {
		return this._cachedGroupDmRead(`unread-counts:${Number(userId)}`, async () => {
			const { rows } = await this.pool.query(
				`SELECT id, COALESCE((unread ->> $2)::int, 0) AS unread_count FROM group_dms WHERE member @> ARRAY[$1]::int[]`,
				[Number(userId), String(userId)],
			);
			return rows.map((r) => ({ dm_id: r.id, unread_count: Number(r.unread_count || 0) }));
		});
	}

	async getGroupDmUnreadTotal(userId) {
		return this._cachedGroupDmRead(`unread-total:${Number(userId)}`, async () => {
			const { rows } = await this.pool.query(
				`SELECT COALESCE(SUM(COALESCE((unread ->> $2)::int, 0)), 0)::int AS total
				 FROM group_dms WHERE member @> ARRAY[$1]::int[]`,
				[Number(userId), String(userId)],
			);
			return Number(rows[0]?.total || 0);
		});
	}

	async deleteGroupDm(dmId, expectedState = undefined) {
		const values = [String(dmId)];
		let condition = '';
		if (expectedState) {
			values.push(Number(expectedState.host_id), expectedState.member, JSON.stringify(expectedState.accepted), String(expectedState.state_version));
			condition = " AND host_id = $2 AND member = $3::int[] AND COALESCE(unread->'_accepted', to_jsonb(member)) = $4::jsonb AND state_version = $5::bigint";
		}
		const { rowCount } = await this._withTransaction(async (client) => {
			await trackRemoval(client);
			return client.query(`DELETE FROM group_dms WHERE id = $1${condition}`, values);
		});
		this._clearGroupDmReadCache();
		return rowCount > 0;
	}

	async leaveGroupDm(dmId, userId, expectedState = undefined) {
		const result = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT host_id, member, unread, state_version FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
			if (!rows[0]) return false;

			const unread = { ...(typeof rows[0].unread === 'object' && rows[0].unread !== null ? rows[0].unread : parseJsonSafe(rows[0].unread, {})) };
			const currentMembers = (rows[0].member || []).map(Number);
			const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : currentMembers;
			if (!currentMembers.includes(Number(userId))) return false;
			if (expectedState && (String(rows[0].state_version) !== String(expectedState.state_version) || Number(rows[0].host_id) !== Number(expectedState.host_id) || JSON.stringify(currentMembers) !== JSON.stringify(expectedState.member) || JSON.stringify(accepted) !== JSON.stringify(expectedState.accepted))) return false;
			const members = currentMembers.filter((id) => id !== Number(userId));
			unread._accepted = accepted.filter((id) => id !== Number(userId));
			delete unread[String(userId)];

			if (members.length === 0) {
				await trackRemoval(client);
				// 最後の参加者が抜けたらルームごと消す。メッセージは外部キーで連動削除される。
				await client.query('DELETE FROM group_dms WHERE id = $1', [String(dmId)]);
				return true;
			}

			let hostId = Number(rows[0].host_id);
			if (hostId === Number(userId)) {
				// ホストの退出では、残りの承認済みメンバーの先頭へ譲る。
				// 承認済みメンバーが誰も残らなければ会話ごと消す。
				const nextHost = members.find((id) => unread._accepted.includes(id));
				if (nextHost === undefined) {
					await trackRemoval(client);
					await client.query('DELETE FROM group_dms WHERE id = $1', [String(dmId)]);
					return true;
				}
				hostId = nextHost;
			}

			await client.query(
				'UPDATE group_dms SET member = $2::int[], unread = $3::jsonb, host_id = $4 WHERE id = $1',
				[String(dmId), members, JSON.stringify(unread), hostId],
			);
			return true;
		});
		this._clearGroupDmReadCache();
		return result;
	}

	async findGroupDmByMembers(memberIds) {
		const target = Array.from(new Set(memberIds.map(Number).filter(Number.isInteger))).sort((a, b) => a - b);
		if (target.length === 0) return null;
		const { rows } = await this.pool.query(
			`SELECT * FROM group_dms
			 WHERE cardinality(member) = $1
			   AND member @> $2::int[] AND member <@ $2::int[]`,
			[target.length, target],
		);
		if (!rows[0]) return null;
		return normalizeGroupDmRow(rows[0]);
	}

	async getDmPublicKeys(userIds) {
		const ids = Array.from(
			new Set((userIds || []).map(Number).filter((id) => Number.isInteger(id) && id >= 0)),
		);
		if (ids.length === 0) return [];
		const { rows } = await this.pool.query(
			'SELECT user_id, public_key FROM dm_e2e_keys WHERE user_id = ANY($1::int[])',
			[ids],
		);
		return rows.map((row) => ({ user_id: Number(row.user_id), public_key: String(row.public_key) }));
	}

	async setDmPublicKey(userId, publicKey) {
		const now = new Date().toISOString();
		await this.pool.query(
			`INSERT INTO dm_e2e_keys (user_id, public_key, created_at, updated_at)
			 VALUES ($1, $2, $3, $3)
			 ON CONFLICT (user_id)
			 DO UPDATE SET public_key = EXCLUDED.public_key, updated_at = EXCLUDED.updated_at`,
			[Number(userId), String(publicKey), now],
		);
	}

	async getDmKeyMaterial(userId) {
		const { rows } = await this.pool.query(
			`SELECT user_id, public_key, wrapped_private_key, salt, kdf_params, version, challenge, verifier, prev_verifier, rotation_expires_at
			 FROM dm_e2e_keys WHERE user_id = $1`,
			[Number(userId)],
		);
		if (!rows[0]) return null;
		const row = rows[0];
		return {
			user_id: Number(row.user_id),
			public_key: row.public_key ? String(row.public_key) : null,
			wrapped_private_key: row.wrapped_private_key ? String(row.wrapped_private_key) : null,
			salt: row.salt ? String(row.salt) : null,
			version: Number(row.version || 0),
			challenge: row.challenge ? String(row.challenge) : null,
			verifier: row.verifier ? String(row.verifier) : null,
			prev_verifier: row.prev_verifier ? String(row.prev_verifier) : null,
			rotation_expires_at: row.rotation_expires_at ? new Date(row.rotation_expires_at).toISOString() : null,
			kdf_params: row.kdf_params ? JSON.parse(row.kdf_params) : null,
		};
	}

	async setDmKeyMaterial(userId, material) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO dm_e2e_keys (user_id, public_key, wrapped_private_key, salt, kdf_params, version, challenge, verifier, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8, $8)
			 ON CONFLICT (user_id)
			 DO UPDATE SET
				public_key = COALESCE(EXCLUDED.public_key, dm_e2e_keys.public_key),
				wrapped_private_key = EXCLUDED.wrapped_private_key,
				salt = EXCLUDED.salt,
				kdf_params = EXCLUDED.kdf_params,
				version = dm_e2e_keys.version + 1,
				challenge = EXCLUDED.challenge,
				verifier = EXCLUDED.verifier,
				prev_verifier = NULL,
				rotation_expires_at = NULL,
				updated_at = EXCLUDED.updated_at
			 RETURNING version`,
			[
				Number(userId),
				material.publicKey == null ? null : String(material.publicKey),
				String(material.wrappedPrivateKey),
				String(material.salt),
				JSON.stringify(material.kdfParams),
				String(material.challenge),
				String(material.verifier),
				now,
			],
		);
		return Number(rows[0].version);
	}

	async updateDmKeyChallenge(userId, patch) {
		const sets = [];
		const values = [Number(userId)];
		const columns = {
			challenge: 'challenge',
			verifier: 'verifier',
			prevVerifier: 'prev_verifier',
			rotationExpiresAt: 'rotation_expires_at',
		};
		for (const [key, column] of Object.entries(columns)) {
			if (!(key in patch)) continue;
			values.push(patch[key] == null ? null : String(patch[key]));
			sets.push(`${column} = $${values.length}`);
		}
		if (sets.length === 0) return;
		await this.pool.query(
			`UPDATE dm_e2e_keys SET ${sets.join(', ')}, updated_at = NOW() WHERE user_id = $1`,
			values,
		);
	}

	async getDmUnlockState(userId, sessionHash) {
		const { rows } = await this.pool.query(
			`SELECT failures, locked, pending_verifier, pending_expires_at, proved_version
			 FROM dm_e2e_session_state WHERE user_id = $1 AND session_hash = $2`,
			[Number(userId), String(sessionHash)],
		);
		if (!rows[0]) return null;
		return {
			failures: Number(rows[0].failures),
			locked: rows[0].locked === true,
			pending_verifier: rows[0].pending_verifier ? String(rows[0].pending_verifier) : null,
			pending_expires_at: rows[0].pending_expires_at ? new Date(rows[0].pending_expires_at).toISOString() : null,
			proved_version: Number(rows[0].proved_version || 0),
		};
	}

	async getDmKeyProofState(userId, sessionHash) {
		const { rows } = await this.pool.query(
			`SELECT k.wrapped_private_key IS NOT NULL AS configured,
			        COALESCE(k.version, 0) AS version,
			        COALESCE(s.proved_version, 0) AS proved_version
			 FROM (SELECT $1::int AS user_id) u
			 LEFT JOIN dm_e2e_keys k ON k.user_id = u.user_id
			 LEFT JOIN dm_e2e_session_state s
			   ON s.user_id = u.user_id AND s.session_hash = $2`,
			[Number(userId), String(sessionHash)],
		);
		const row = rows[0] || {};
		return {
			configured: row.configured === true,
			version: Number(row.version || 0),
			proved_version: Number(row.proved_version || 0),
		};
	}

	async setDmPendingVerifier(userId, sessionHash, pending_verifier, expiresAt) {
		await this.pool.query(
			`INSERT INTO dm_e2e_session_state (user_id, session_hash, pending_verifier, pending_expires_at)
			 VALUES ($1, $2, $3, $4)
			 ON CONFLICT (user_id, session_hash) DO UPDATE SET
				pending_verifier = EXCLUDED.pending_verifier,
				pending_expires_at = EXCLUDED.pending_expires_at,
				updated_at = NOW()`,
			[Number(userId), String(sessionHash), pending_verifier == null ? null : String(pending_verifier), expiresAt],
		);
	}

	async recordDmUnlockFailure(userId, sessionHash, maxFailures) {
		const { rows } = await this.pool.query(
			`INSERT INTO dm_e2e_session_state (user_id, session_hash, failures, locked)
			 VALUES ($1, $2, 1, $3)
			 ON CONFLICT (user_id, session_hash) DO UPDATE SET
				failures = dm_e2e_session_state.failures + 1,
				locked = dm_e2e_session_state.locked
					OR dm_e2e_session_state.failures + 1 >= $4,
				updated_at = NOW()
			 RETURNING failures, locked`,
			[Number(userId), String(sessionHash), Number(maxFailures) <= 1, Number(maxFailures)],
		);
		return { failures: Number(rows[0].failures), locked: rows[0].locked === true };
	}

	async clearDmUnlockFailures(userId, sessionHash = null) {
		if (sessionHash == null) {
			await this.pool.query(
				'UPDATE dm_e2e_session_state SET failures = 0, locked = FALSE, updated_at = NOW() WHERE user_id = $1',
				[Number(userId)],
			);
		} else {
			await this.pool.query(
				`UPDATE dm_e2e_session_state SET failures = 0, locked = FALSE, updated_at = NOW()
				 WHERE user_id = $1 AND session_hash = $2`,
				[Number(userId), String(sessionHash)],
			);
		}
	}

	async markDmProved(userId, sessionHash, version) {
		await this.pool.query(
			`INSERT INTO dm_e2e_session_state (user_id, session_hash, proved_version)
			 VALUES ($1, $2, $3)
			 ON CONFLICT (user_id, session_hash) DO UPDATE SET
				proved_version = EXCLUDED.proved_version,
				updated_at = NOW()`,
			[Number(userId), String(sessionHash), Number(version)],
		);
	}

	async getDmConversationKeyState(dmId, userId) {
		const { rows } = await this.pool.query(
			'SELECT version, user_id, recipient_public_key FROM dm_conversation_keys WHERE dm_id = $1 ORDER BY version, user_id',
			[String(dmId)],
		);
		const versions = new Map();
		for (const row of rows) {
			const version = Number(row.version);
			if (!versions.has(version)) versions.set(version, []);
			versions.get(version).push({ user_id: Number(row.user_id), recipient_public_key: String(row.recipient_public_key) });
		}
		const versionList = [...versions.entries()].map(([version, members]) => ({ version, members }));
		const currentVersion = versionList.length ? versionList[versionList.length - 1].version : 0;
		const mine = currentVersion > 0
			? await this.getDmConversationKey(dmId, currentVersion, userId)
			: null;
		return { current_version: currentVersion, versions: versionList, mine };
	}

	async getDmConversationKeyCurrent(dmId) {
		const { rows } = await this.pool.query(
			`SELECT version, user_id FROM dm_conversation_keys
			 WHERE dm_id = $1
			   AND version = (SELECT MAX(version) FROM dm_conversation_keys WHERE dm_id = $1)
			 ORDER BY user_id`,
			[String(dmId)],
		);
		return {
			current_version: rows.length ? Number(rows[0].version) : 0,
			member_ids: rows.map((row) => Number(row.user_id)),
		};
	}

	async getDmConversationKey(dmId, version, userId) {
		const { rows } = await this.pool.query(
			`SELECT version, wrapped_key, wrapper_public_key FROM dm_conversation_keys
			 WHERE dm_id = $1 AND version = $2 AND user_id = $3`,
			[String(dmId), Number(version), Number(userId)],
		);
		if (!rows[0]) return null;
		return {
			version: Number(rows[0].version),
			wrapped_key: String(rows[0].wrapped_key),
			wrapper_public_key: String(rows[0].wrapper_public_key),
		};
	}

	async setDmConversationKeys(dmId, version, entries, options = {}) {
		const id = String(dmId);
		const ver = Number(version);
		return this._withTransaction(async (client) => {
			if (options.createVersion) {
				const claimed = await client.query(
					`INSERT INTO dm_conversation_key_versions (dm_id, version, created_by)
					 SELECT $1, $2, $3
					 WHERE NOT EXISTS (SELECT 1 FROM dm_conversation_keys WHERE dm_id = $1 AND version = $2)
					 ON CONFLICT (dm_id, version) DO NOTHING
					 RETURNING version`,
					[id, ver, options.createdBy == null ? null : Number(options.createdBy)],
				);
				if (claimed.rows.length === 0) return false;
			}
			if (entries.length === 0) return false;
			const values = [];
			const params = [id, ver];
			for (const entry of entries) {
				const base = params.length;
				values.push(`($1, $2, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`);
				params.push(
					Number(entry.userId),
					String(entry.wrappedKey),
					String(entry.wrapperPublicKey),
					String(entry.recipientPublicKey),
				);
			}
			const inserted = await client.query(
				`INSERT INTO dm_conversation_keys (dm_id, version, user_id, wrapped_key, wrapper_public_key, recipient_public_key)
				 VALUES ${values.join(', ')}
				 ON CONFLICT (dm_id, version, user_id) DO NOTHING
				 RETURNING user_id`,
				params,
			);
			return inserted.rows.length > 0;
		});
	}

	// ==================== Follows ====================

	async toggleFollow(followerId, followingId) {
		const u1 = Number(followerId);
		const u2 = Number(followingId);
		if (u1 === u2) {
			throw Object.assign(new Error('Cannot follow yourself'), { statusCode: 400 });
		}

		const now = new Date().toISOString();
		const result = await this._withTransaction(async (client) => {
			const delResult = await client.query(
				'DELETE FROM follows WHERE follower_id = $1 AND following_id = $2 RETURNING 1',
				[u1, u2],
			);
			if (delResult.rowCount > 0) {
				return { following: false };
			}
			const inserted = await client.query(
				`INSERT INTO follows (follower_id, following_id, created_at)
				 SELECT $1, $2, $3
				 WHERE EXISTS (SELECT 1 FROM users WHERE id = $1)
				   AND EXISTS (SELECT 1 FROM users WHERE id = $2)
				 ON CONFLICT DO NOTHING
				 RETURNING 1`,
				[u1, u2, now],
			);
			if (inserted.rowCount === 0) {
				const existing = await client.query(
					'SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2',
					[u1, u2],
				);
				if (existing.rowCount === 0) {
					throw Object.assign(new Error('User not found'), { statusCode: 404 });
				}
			}
			return { following: true };
		});
		const followCache = this._followCache?.get(u1);
		if (followCache?.follows instanceof Set) {
			if (result.following) followCache.follows.add(u2);
			else followCache.follows.delete(u2);
			this._followCache.set(u1, followCache);
		}
		this._invalidateProfileStatsCache(u1);
		this._invalidateProfileStatsCache(u2);
		return result;
	}

	async toggleBlock(userId, targetUserId) {
		const u1 = Number(userId);
		const u2 = Number(targetUserId);
		if (!Number.isInteger(u1) || !Number.isInteger(u2) || u1 <= 0 || u2 <= 0) {
			throw Object.assign(new Error('Invalid user ID'), { statusCode: 400 });
		}
		if (u1 === u2) {
			throw Object.assign(new Error('Cannot block yourself'), { statusCode: 400 });
		}

		return this._withTransaction(async (client) => {
			const userRes = await client.query('SELECT id, "block" FROM users WHERE id = $1 FOR UPDATE', [u1]);
			if (userRes.rows.length === 0) {
				throw Object.assign(new Error('User not found'), { statusCode: 400 });
			}
			const rawBlock = parseJsonSafe(userRes.rows[0].block, []);
			const currentBlock = normalizeBlockList(rawBlock, u1);
			const isBlocked = currentBlock.includes(u2);
			const newBlock = isBlocked
				? currentBlock.filter((id) => id !== u2)
				: [...currentBlock, u2];
			const normalized = normalizeBlockList(newBlock, u1);
			await client.query('UPDATE users SET "block" = $2::jsonb WHERE id = $1', [u1, JSON.stringify(normalized)]);

			if (!isBlocked) {
				await client.query(
					'DELETE FROM follows WHERE (follower_id = $1 AND following_id = $2) OR (follower_id = $2 AND following_id = $1)',
					[u1, u2],
				);
				this._followCache?.delete(u1);
				this._followCache?.delete(u2);
			}

			this._updateCachedUser(u1, { block: normalized });
			this._invalidateProfileStatsCache(u1);
			this._invalidateProfileStatsCache(u2);

			return {
				blocked: !isBlocked,
				block: normalized,
			};
		});
	}

	async toggleMute(userId, targetUserId) {
		const u1 = Number(userId);
		const u2 = Number(targetUserId);
		if (!Number.isInteger(u1) || !Number.isInteger(u2) || u1 <= 0 || u2 <= 0) {
			throw Object.assign(new Error('Invalid user ID'), { statusCode: 400 });
		}
		if (u1 === u2) {
			throw Object.assign(new Error('Cannot mute yourself'), { statusCode: 400 });
		}
		return this._withTransaction(async (client) => {
			const userRes = await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [u1]);
			if (userRes.rows.length === 0) {
				throw Object.assign(new Error('User not found'), { statusCode: 400 });
			}
			const deleted = await client.query(
				'DELETE FROM user_mutes WHERE user_id = $1 AND muted_user_id = $2',
				[u1, u2],
			);
			const muted = deleted.rowCount === 0;
			if (muted) {
				await client.query(
					'INSERT INTO user_mutes (user_id, muted_user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
					[u1, u2],
				);
			}
			const { rows } = await client.query(
				'SELECT muted_user_id FROM user_mutes WHERE user_id = $1 ORDER BY muted_user_id',
				[u1],
			);
			this._muteCache?.delete(u1);
			return {
				muted,
				mute: rows.map((row) => Number(row.muted_user_id)),
			};
		});
	}

	async getMuteIds(userId) {
		const { rows } = await this.pool.query(
			'SELECT muted_user_id FROM user_mutes WHERE user_id = $1 ORDER BY muted_user_id',
			[Number(userId)],
		);
		return rows.map((row) => Number(row.muted_user_id));
	}

	async findMutedTargetIds(userId, targetIds) {
		const ids = [...new Set((targetIds || []).map(Number).filter(Number.isInteger))];
		if (ids.length === 0) return [];
		const { rows } = await this.pool.query(
			'SELECT muted_user_id FROM user_mutes WHERE user_id = $1 AND muted_user_id = ANY($2::int[])',
			[Number(userId), ids],
		);
		return rows.map((row) => Number(row.muted_user_id));
	}

	async findMuterIds(targetId, candidateIds) {
		const ids = [...new Set((candidateIds || []).map(Number).filter(Number.isInteger))];
		if (ids.length === 0) return [];
		const { rows } = await this.pool.query(
			'SELECT user_id FROM user_mutes WHERE muted_user_id = $1 AND user_id = ANY($2::int[])',
			[Number(targetId), ids],
		);
		return rows.map((row) => Number(row.user_id));
	}

	async isFollowing(followerId, followingId) {
		const { rows } = await this.pool.query(
			'SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2 LIMIT 1',
			[Number(followerId), Number(followingId)],
		);
		return rows.length > 0;
	}

	async getPublicProfileStats(userId) {
		const targetUserId = Number(userId);
		if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
			return {
				followingCount: 0, followerCount: 0, postCount: 0, mediaCount: 0, pinnedPostId: null,
				following_count: 0, follower_count: 0, post_count: 0, media_count: 0, pinned_post_id: null,
			};
		}

		const cache = this._getProfileStatsCache();
		const cached = cache?.get(targetUserId);
		if (cached) return cached;

		const { rows } = await this.pool.query(
			`SELECT
				(SELECT COUNT(*)::int FROM follows WHERE follower_id = $1) AS following_count,
				(SELECT COUNT(*)::int FROM follows WHERE following_id = $1) AS follower_count,
				(SELECT COUNT(*)::int FROM posts WHERE user_id = $1 AND group_id IS NULL AND scheduled_at IS NULL) AS post_count,
				(WITH media_ids AS MATERIALIZED (
					SELECT id FROM posts WHERE user_id = $1 AND scheduled_at IS NULL AND (search_flags & 1) <> 0
				 )
				 SELECT COUNT(*)::int FROM media_ids m
				 JOIN posts p ON p.id = m.id
					WHERE p.group_id IS NULL
						AND p.attachments IS NOT NULL
						AND jsonb_typeof(p.attachments) = 'array'
						AND EXISTS (
							SELECT 1 FROM jsonb_array_elements(p.attachments) AS attachment(file)
							WHERE COALESCE(attachment.file->>'type', 'file') IN ('image', 'video')
						)) AS media_count,
				(SELECT post_id FROM pinned_posts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1) AS pinned_post_id,
				COALESCE((
					SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id', g.id, 'name', g.name, 'icon_data', g.icon_data, 'badge_summary', NULLIF(g.badge_summary, ''))))
					FROM (
						SELECT g.id, g.name, g.icon_data, g.description AS badge_summary
						FROM group_memberships gm
						JOIN groups g ON g.id = gm.group_id
						WHERE gm.user_id = $1 AND gm.status = 'active'
						  AND g.deleted_at IS NULL AND g.icon_data IS NOT NULL AND g.icon_data <> ''
						  AND g.visibility IN ('open', 'open_invite')
						ORDER BY gm.joined_at DESC NULLS LAST, g.created_at DESC
					) g
				), '[]'::jsonb) AS group_badges`,
			[targetUserId],
		);
		const row = rows[0] || {};
		const groupBadges = Array.isArray(row.group_badges)
			? row.group_badges
			: (typeof row.group_badges === 'string' ? JSON.parse(row.group_badges || '[]') : []);
		const stats = {
			followingCount: Math.max(0, Number(row.following_count) || 0),
			followerCount: Math.max(0, Number(row.follower_count) || 0),
			postCount: Math.max(0, Number(row.post_count) || 0),
			mediaCount: Math.max(0, Number(row.media_count) || 0),
			pinnedPostId: row.pinned_post_id != null ? Number(row.pinned_post_id) : null,
			following_count: Math.max(0, Number(row.following_count) || 0),
			follower_count: Math.max(0, Number(row.follower_count) || 0),
			post_count: Math.max(0, Number(row.post_count) || 0),
			media_count: Math.max(0, Number(row.media_count) || 0),
			pinned_post_id: row.pinned_post_id != null ? Number(row.pinned_post_id) : null,
			groupBadges,
			group_badges: groupBadges,
		};
		cache?.set(targetUserId, stats);
		return stats;
	}

	async _getFollowPage(section, userId, limit, offset, { cursor, withNextCursor, terms = [] }) {
		const size = Math.min(Math.max(Number(limit) || 100, 1), 500);
		const filtered = terms.length > 0;
		const decoded = filtered ? decodeFollowSearchCursor(cursor) : decodePostCursor(cursor);
		const incoming = section === 'followers';
		const mutual = section === 'friends';
		const owner = incoming ? 'f.following_id' : 'f.follower_id';
		const peer = incoming ? 'f.follower_id' : 'f.following_id';
		const time = mutual ? 'GREATEST(f.created_at, r.created_at)' : 'f.created_at';
		const reverseJoin = mutual
			? 'JOIN follows r ON r.follower_id = f.following_id AND r.following_id = f.follower_id'
			: '';
		const afterCursor = decoded && filtered && decoded.createdAt === null
			? `AND ($2::timestamptz IS NULL AND ((${time} IS NULL AND ${peer} < $3) OR ${time} IS NOT NULL))`
			: decoded ? `AND (${time} < $2 OR (${time} = $2 AND ${peer} < $3))`
			: '';
		const params = decoded
			? [Number(userId), decoded.createdAt, decoded.id, size + 1]
			: [Number(userId), size + 1, Math.max(Number(offset) || 0, 0)];
		// Only inspect cards belonging to this owner's indexed relationship edges.
		// OFFSET 0 keeps the correlated lookup keyed by PK even for absent/common terms.
		let cardJoin = '', cardFilter = '';
		if (filtered) {
			params.push(terms);
			cardJoin = `JOIN LATERAL (
				SELECT p.name, p.handle_id, p.bio,
					CASE WHEN p.auth_provider = 'nyaitter' AND p.external_id IS NOT NULL AND strpos(p.external_id, ':') = 0
						THEN CASE WHEN btrim(p.external_id) ~ '^[+]?[0-9]+([.]0*)?$'
								THEN COALESCE(NULLIF(ltrim(split_part(btrim(p.external_id), '.', 1), '+0'), ''), '0')
								WHEN btrim(p.external_id) = '' THEN '0' END
						ELSE p.id::text END AS tag
				FROM users p WHERE p.id = ${peer} OFFSET 0
			) card ON true`;
			const displayId = `concat(CASE WHEN card.handle_id <> '' THEN '@' || card.handle_id END,
				'#', lpad(card.tag, GREATEST(4, length(card.tag)), '0'))`;
			cardFilter = `AND (length(card.tag) < 16 OR (length(card.tag) = 16 AND card.tag COLLATE "C" <= '9007199254740991'))
				AND NOT EXISTS (SELECT 1 FROM unnest($${params.length}::text[]) AS needle(term)
				WHERE strpos(lower(normalize(concat_ws(' ', card.name, card.handle_id, ${displayId}, card.bio), NFKC)), needle.term) = 0)`;
		}
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT ${peer} AS user_id, ${time} AS follow_created_at
				FROM follows f ${reverseJoin} ${cardJoin}
				WHERE ${owner} = $1 ${afterCursor} ${cardFilter}
				ORDER BY follow_created_at DESC, ${peer} DESC
				${decoded ? 'LIMIT $4' : 'LIMIT $2 OFFSET $3'}
			)
			SELECT u.*, t.follow_created_at
				${filtered ? `, to_char(t.follow_created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS follow_cursor_time` : ''}
			FROM top_ids t
			JOIN users u ON u.id = t.user_id
			ORDER BY t.follow_created_at DESC, t.user_id DESC`,
			params,
		);
		return formatFollowPage(rows, size, withNextCursor, normalizeUserRow, filtered);
	}

	async getFollowIds(userId) {
		const { rows } = await this.pool.query(
			`SELECT following_id FROM follows
			 WHERE follower_id = $1
			 ORDER BY created_at DESC, following_id ASC`,
			[Number(userId)],
		);
		return rows.map((row) => Number(row.following_id));
	}

	async getFollowRelationshipSnapshot(userId, candidateUserIds) {
		const normalizedUserId = Number(userId);
		const ids = [...new Set((candidateUserIds || [])
			.map(Number)
			.filter((id) => Number.isInteger(id) && id !== normalizedUserId))];
		if (!Number.isSafeInteger(normalizedUserId) || ids.length === 0) {
			return { followingIds: [], followerIds: [] };
		}
		const followingIds = [];
		const followerIds = [];
		// 候補は呼び出し側が渡した ID のみで、絞り込みは DB 側で行う。
		// 1クエリの対象は500件までに区切り、候補全体を処理する。
		for (let offset = 0; offset < ids.length; offset += 500) {
			const { rows } = await this.pool.query(
				`SELECT following_id AS user_id, 'following' AS direction
				 FROM follows
				 WHERE follower_id = $1 AND following_id = ANY($2::int[])
				 UNION ALL
				 SELECT follower_id AS user_id, 'follower' AS direction
				 FROM follows
				 WHERE following_id = $1 AND follower_id = ANY($2::int[])`,
				[normalizedUserId, ids.slice(offset, offset + 500)],
			);
			for (const row of rows) {
				if (row.direction === 'following') followingIds.push(Number(row.user_id));
				if (row.direction === 'follower') followerIds.push(Number(row.user_id));
			}
		}
		return { followingIds, followerIds };
	}

	// 候補投稿者に対するフォロー関係とミュートを1クエリで返す。
	async getViewerRelationshipSnapshot(userId, candidateUserIds) {
		const normalizedUserId = Number(userId);
		const ids = [...new Set((candidateUserIds || [])
			.map(Number)
			.filter((id) => Number.isInteger(id) && id !== normalizedUserId))];
		if (!Number.isSafeInteger(normalizedUserId) || normalizedUserId <= 0 || ids.length === 0) {
			return { followingIds: [], followerIds: [], mutedIds: [] };
		}
		const followingIds = [];
		const followerIds = [];
		const mutedIds = [];
		for (let offset = 0; offset < ids.length; offset += 500) {
			const { rows } = await this.pool.query(
				`SELECT following_id AS user_id, 'following' AS direction
				 FROM follows
				 WHERE follower_id = $1 AND following_id = ANY($2::int[])
				 UNION ALL
				 SELECT follower_id AS user_id, 'follower' AS direction
				 FROM follows
				 WHERE following_id = $1 AND follower_id = ANY($2::int[])
				 UNION ALL
				 SELECT muted_user_id AS user_id, 'muted' AS direction
				 FROM user_mutes
				 WHERE user_id = $1 AND muted_user_id = ANY($2::int[])`,
				[normalizedUserId, ids.slice(offset, offset + 500)],
			);
			for (const row of rows) {
				if (row.direction === 'following') followingIds.push(Number(row.user_id));
				if (row.direction === 'follower') followerIds.push(Number(row.user_id));
				if (row.direction === 'muted') mutedIds.push(Number(row.user_id));
			}
		}
		return { followingIds, followerIds, mutedIds };
	}

	async getFollowingCount(userId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS count FROM follows WHERE follower_id = $1',
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	}

	async getFollowerCount(userId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS count FROM follows WHERE following_id = $1',
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	}

	// ==================== Notifications ====================

	async getRewardBadgeNotificationEpoch() {
		const { rows } = await this.pool.query('SELECT started_at FROM reward_badge_notification_epoch WHERE id = 1');
		return rows[0]?.started_at;
	}

	async recordTenureBadgeNotification(userId, badge) {
		const event = rewardBadgeNotification(userId, badge);
		await this.pool.query(
			`WITH earned AS (
				INSERT INTO reward_tenure_notification_progress(user_id, months)
				SELECT u.id, $2 FROM users u WHERE u.id = $1
				AND NOT (u.reward_badges @> '[{"revoked_reward":"reward:months_with_nyaitter"}]'::jsonb) FOR UPDATE
				ON CONFLICT(user_id) DO UPDATE SET months = EXCLUDED.months
				WHERE reward_tenure_notification_progress.months < EXCLUDED.months RETURNING user_id
			)
			INSERT INTO notifications(user_id, type, message, target)
			SELECT user_id, 'badge_earned', $3, $4::jsonb FROM earned`,
			[Number(userId), badge.months, event.message, JSON.stringify(event.target)]);
	}

	async createNotification(notificationData) {
		return this._createNotificationWithClient(this.pool, notificationData);
	}

	// 通知を1件作る。queryable が pool なら従来どおりの単発書き込み、
	// トランザクション中の client ならそのトランザクション内で書く。
	async _createNotificationWithClient(queryable, notificationData) {
		const target = normalizeTarget(notificationData.target, {
			postId: notificationData.postId,
			open: notificationData.open,
		});
		const now = notificationData.createdAt ? toIsoString(notificationData.createdAt) : new Date().toISOString();
		const hasExplicitId = notificationData.id != null && Number.isSafeInteger(Number(notificationData.id)) && Number(notificationData.id) > 0;
		const userId = Number(notificationData.userId);
		const type = String(notificationData.type);
		const fromUserId = notificationData.fromUserId != null ? Number(notificationData.fromUserId) : null;
		const postId = target?.kind === 'post' ? Number(target.id) : (notificationData.postId != null ? Number(notificationData.postId) : null);

		const mapRow = (row) => ({
			id: Number(row.id),
			userId: Number(row.user_id),
			user_id: Number(row.user_id),
			type: row.type,
			fromUserId: row.from_user_id != null ? Number(row.from_user_id) : null,
			from_user_id: row.from_user_id != null ? Number(row.from_user_id) : null,
			postId: row.post_id != null ? Number(row.post_id) : null,
			post_id: row.post_id != null ? Number(row.post_id) : null,
			target: parseJsonSafe(row.target, null),
			actors: normalizeNotificationActors(row.actors),
			actorCount: row.actor_count != null ? Number(row.actor_count) : null,
			actor_count: row.actor_count != null ? Number(row.actor_count) : null,
			message: row.message || null,
			read: Boolean(row.read),
			clicked: Boolean(row.clicked),
			createdAt: toIsoString(row.created_at),
			created_at: toIsoString(row.created_at),
		});

		// いいね通知は同じポストへの既存の行に集約する。
		if (!hasExplicitId && type === 'like' && postId != null && fromUserId != null) {
			const { rows: existingRows } = await queryable.query(
				`SELECT * FROM notifications
				 WHERE user_id = $1 AND type = 'like' AND post_id = $2
				 ORDER BY created_at DESC, id DESC
				 LIMIT 1`,
				[userId, postId],
			);
			const existing = existingRows[0];
			if (existing) {
				const previousActors = normalizeNotificationActors(existing.actors);
				const previousCount = existing.actor_count != null
					? Number(existing.actor_count)
					: (previousActors.length || (existing.from_user_id != null ? 1 : 0));
				const merged = mergeNotificationActors(
					previousActors.length ? previousActors : (existing.from_user_id != null ? [Number(existing.from_user_id)] : []),
					previousCount,
					fromUserId,
				);
				const { rows } = await queryable.query(
					`UPDATE notifications
					 SET from_user_id = $2, actors = $3::jsonb, actor_count = $4,
					     read = false, clicked = false, created_at = $5
					 WHERE id = $1
					 RETURNING *`,
					[Number(existing.id), fromUserId, JSON.stringify(merged.actors), merged.actorCount, now],
				);
				return rows[0] ? mapRow(rows[0]) : null;
			}
		}

		let actors = null;
		let actorCount = null;
		if (notificationData.actors != null || notificationData.actorCount != null || notificationData.actor_count != null) {
			actors = normalizeNotificationActors(notificationData.actors);
			actorCount = Number(notificationData.actorCount ?? notificationData.actor_count);
			if (!Number.isInteger(actorCount) || actorCount < actors.length) actorCount = actors.length;
		} else if (type === 'like' && fromUserId != null) {
			actors = [fromUserId];
			actorCount = 1;
		}

		const values = [
			userId,
			type,
			fromUserId,
			postId,
			target ? JSON.stringify(target) : null,
			typeof notificationData.message === 'string' ? notificationData.message : null,
			now,
			actors ? JSON.stringify(actors) : null,
			actorCount,
		];

		const insertQuery = hasExplicitId
			? `INSERT INTO notifications
				 (id, user_id, type, from_user_id, post_id, target, message, read, clicked, created_at, actors, actor_count)
				 VALUES ($10, $1, $2, $3, $4, $5::jsonb, $6, false, false, $7, $8::jsonb, $9)
			   RETURNING *`
			: `INSERT INTO notifications
				 (user_id, type, from_user_id, post_id, target, message, read, clicked, created_at, actors, actor_count)
				 VALUES ($1, $2, $3, $4, $5::jsonb, $6, false, false, $7, $8::jsonb, $9)
			   RETURNING *`;

		if (hasExplicitId) {
			values.push(Number(notificationData.id));
		}

		const { rows } = await queryable.query(insertQuery, values);
		const row = rows[0];
		if (!row) return null;
		return mapRow(row);
	}

	// 通知をまとめて1トランザクションで作る。件ごとの失敗はその件だけを
	// 落とし、残りは作る。like の集約も同一トランザクション内で行う。
	// 対応しないアダプタではサービス側が従来の1件ずつの作成に後退する。
	async createNotifications(notificationDataList) {
		const items = Array.isArray(notificationDataList) ? notificationDataList : [];
		if (items.length === 0) return [];
		return this._withTransaction(async (client) => {
			const results = [];
			for (let index = 0; index < items.length; index += 1) {
				const savepoint = `r102_n${index}`;
				await client.query(`SAVEPOINT ${savepoint}`);
				try {
					results.push(await this._createNotificationWithClient(client, items[index]));
				} catch (error) {
					try {
						await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
						await client.query(`RELEASE SAVEPOINT ${savepoint}`);
					} catch (_) {
						throw error;
					}
					results.push(null);
					continue;
				}
				// 成功した分の SAVEPOINT は COMMIT 時にまとめて解放される。
			}
			return results;
		});
	}

	async getNotifications(userId, limit = 50, offset = 0, filters = {}) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		const values = [Number(userId)];
		// ミュートした相手起因の通知は表示しない。
		let where = 'n.user_id = $1 AND NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.user_id = $1 AND m.muted_user_id = n.from_user_id)';
		const types = Array.isArray(filters?.types)
			? [...new Set(filters.types.filter((type) => typeof type === 'string' && type))]
			: [];
		if (types.length) {
			values.push(types);
			where += ` AND n.type = ANY($${values.length})`;
		}
		const fromUserIds = Array.isArray(filters?.fromUserIds)
			? [...new Set(filters.fromUserIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
			: [];
		if (fromUserIds.length) {
			values.push(fromUserIds);
			const idsParam = values.length;
			values.push(fromUserIds.map(String));
			where += ` AND (n.from_user_id = ANY($${idsParam})
				OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(n.actors) AS a(v) WHERE a.v = ANY($${values.length})))`;
		}
		const cursor = filters?.cursor;
		let hasCursor = false;
		if (cursor && Number.isInteger(Number(cursor.id)) && Number(cursor.id) > 0) {
			const cursorCreatedAt = new Date(cursor.createdAt);
			if (!Number.isNaN(cursorCreatedAt.getTime())) {
				values.push(cursorCreatedAt.toISOString(), Number(cursor.id));
				where += ` AND (n.created_at, n.id) < ($${values.length - 1}, $${values.length})`;
				hasCursor = true;
			}
		}
		const since = filters?.since ? new Date(filters.since) : null;
		if (since && !Number.isNaN(since.getTime())) {
			values.push(since.toISOString());
			where += ` AND n.created_at > $${values.length}`;
		}
		values.push(safeLimit, hasCursor ? 0 : safeOffset);
		// 取得範囲の ID を新しい順の索引走査で先に絞ってから、本体と
		// 著者と対象ポストを結合する。見積もり次第では対象ユーザーの
		// 通知を全て集めて並べ替える計画になり、取得範囲が浅くても
		// 全件に比例するため、順序走査に固定する。結果は同じ。
		const rows = await this._withTransaction(async (client) => {
			await client.query('SET LOCAL enable_bitmapscan = off; SET LOCAL enable_seqscan = off');
			const result = await client.query(
				`WITH top_ids AS (
					SELECT n.id, n.created_at FROM notifications n
					WHERE ${where}
					ORDER BY n.created_at DESC, n.id DESC
					LIMIT $${values.length - 1} OFFSET $${values.length}
				 )
				 SELECT n.*,
				        u.id AS from_user_id, u.name AS from_user_name, u.scid AS from_user_scid, u.handle AS from_user_handle, u.icon_data AS from_user_icon_data, u.settings AS from_user_settings, u.admin AS from_user_admin, u.verify AS from_user_verify, u.reward_badges AS from_user_reward_badges, u.block AS from_user_block, u.created_at AS from_user_created_at,
				        p.id AS target_post_id, p.content AS target_post_content, p.view_content AS target_post_view_content, p.created_at AS target_post_created_at
				 FROM top_ids t
				 JOIN notifications n ON n.id = t.id
				 LEFT JOIN users u ON u.id = n.from_user_id
				 LEFT JOIN posts p ON p.id = n.post_id
				 ORDER BY t.created_at DESC, t.id DESC`,
				values,
			);
			return result.rows;
		});
		return rows.map((r) => {
			const fromUser = r.from_user_id != null ? {
				id: Number(r.from_user_id),
				name: r.from_user_name,
				scid: r.from_user_scid,
				handle: r.from_user_handle,
				icon_data: r.from_user_icon_data,
				settings: r.from_user_settings,
				admin: r.from_user_admin,
				verify: r.from_user_verify,
				reward_badges: r.from_user_reward_badges,
				block: r.from_user_block,
				created_at: toIsoString(r.from_user_created_at),
			} : null;
			const targetPost = r.target_post_id != null ? {
				id: Number(r.target_post_id),
				content: r.target_post_content,
				view_content: r.target_post_view_content,
				created_at: toIsoString(r.target_post_created_at),
			} : null;
			return {
				id: Number(r.id),
				userId: Number(r.user_id),
				user_id: Number(r.user_id),
				type: r.type,
				fromUserId: r.from_user_id != null ? Number(r.from_user_id) : null,
				from_user_id: r.from_user_id != null ? Number(r.from_user_id) : null,
				fromUser,
				postId: r.post_id != null ? Number(r.post_id) : null,
				post_id: r.post_id != null ? Number(r.post_id) : null,
				targetPost,
				target: parseJsonSafe(r.target, null),
				actors: normalizeNotificationActors(r.actors),
				actorCount: r.actor_count != null ? Number(r.actor_count) : null,
				actor_count: r.actor_count != null ? Number(r.actor_count) : null,
				message: r.message || null,
				read: Boolean(r.read),
				clicked: Boolean(r.clicked),
				createdAt: toIsoString(r.created_at),
				created_at: toIsoString(r.created_at),
			};
		});
	}

	async markNotificationAsRead(notificationId) {
		await this.pool.query(
			'UPDATE notifications SET read = true WHERE id = $1',
			[Number(notificationId)],
		);
		return { success: true };
	}

	async markNotificationAsClicked(notificationId) {
		await this.pool.query(
			'UPDATE notifications SET clicked = true WHERE id = $1',
			[Number(notificationId)],
		);
		return { success: true };
	}

	async markNotificationAsReadAndClicked(notificationId) {
		await this.pool.query(
			`UPDATE notifications SET read = true, clicked = true
			 WHERE id = $1 AND (read IS NOT TRUE OR clicked IS NOT TRUE)`,
			[Number(notificationId)],
		);
	}

	async getNotificationById(notificationId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM notifications WHERE id = $1',
			[Number(notificationId)],
		);
		const r = rows[0];
		if (!r) return null;
		return {
			id: Number(r.id),
			userId: Number(r.user_id),
			user_id: Number(r.user_id),
			type: r.type,
			fromUserId: r.from_user_id != null ? Number(r.from_user_id) : null,
			from_user_id: r.from_user_id != null ? Number(r.from_user_id) : null,
			postId: r.post_id != null ? Number(r.post_id) : null,
			post_id: r.post_id != null ? Number(r.post_id) : null,
			target: parseJsonSafe(r.target, null),
			actors: normalizeNotificationActors(r.actors),
			actorCount: r.actor_count != null ? Number(r.actor_count) : null,
			actor_count: r.actor_count != null ? Number(r.actor_count) : null,
			message: r.message || null,
			read: Boolean(r.read),
			clicked: Boolean(r.clicked),
			createdAt: toIsoString(r.created_at),
			created_at: toIsoString(r.created_at),
		};
	}

	async markAllNotificationsAsRead(userId) {
		await this.pool.query(
			'UPDATE notifications SET read = true WHERE user_id = $1 AND read = false',
			[Number(userId)],
		);
		return { success: true };
	}

	async markAllNotificationsAsClicked(userId) {
		await this.pool.query(
			'UPDATE notifications SET read = true, clicked = true WHERE user_id = $1 AND (read = false OR clicked = false)',
			[Number(userId)],
		);
		return { success: true };
	}

	async markNotificationsAsReadByPostId(userId, postId) {
		const { rowCount } = await this.pool.query(
			`UPDATE notifications SET read = true, clicked = true
			 WHERE user_id = $1 AND (read = false OR clicked = false)
			   AND (post_id = $2 OR post_id IN (SELECT id FROM posts WHERE reply_to = $2 OR repost_to = $2))`,
			[Number(userId), Number(postId)],
		);
		return rowCount;
	}

	async deleteNotification(notificationId) {
		const { rowCount } = await this.pool.query(
			'DELETE FROM notifications WHERE id = $1',
			[Number(notificationId)],
		);
		return rowCount > 0;
	}

	async getUnreadNotificationCount(userId) {
		const { rows } = await this.pool.query(
			`SELECT COUNT(*)::int as count FROM notifications n
			 WHERE n.user_id = $1 AND n.read = false
			   AND NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.user_id = $1 AND m.muted_user_id = n.from_user_id)`,
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	}

	// 未読数を宛先ごとに1往復ずつ取らないための一括版。単体の条件式と同じ。
	async getUnreadNotificationCounts(userIds) {
		const ids = [...new Set((userIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
		const counts = new Map(ids.map((id) => [id, 0]));
		if (ids.length === 0) return counts;
		const { rows } = await this.pool.query(
			`SELECT n.user_id, COUNT(*)::int as count FROM notifications n
			 WHERE n.user_id = ANY($1::int[]) AND n.read = false
			   AND NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.user_id = n.user_id AND m.muted_user_id = n.from_user_id)
			 GROUP BY n.user_id`,
			[ids],
		);
		for (const row of rows) counts.set(Number(row.user_id), Number(row.count || 0));
		return counts;
	}

	// ==================== Moderation Reports ====================

	async createModerationReport(reportData) {
		const now = reportData.createdAt ? toIsoString(reportData.createdAt) : new Date().toISOString();
		const assignmentType = ['freeze_appeal', 'verification_application'].includes(reportData.assignmentType)
			? reportData.assignmentType
			: 'report';
		const hasExplicitId = reportData.id != null && Number.isSafeInteger(Number(reportData.id)) && Number(reportData.id) > 0;

		const values = [
			Number(reportData.reporterUserId),
			String(reportData.targetKind),
			String(reportData.targetId),
			String(reportData.description || ''),
			JSON.stringify(reportData.targetSnapshot || {}),
			assignmentType,
			now,
		];

		const insertQuery = hasExplicitId
			? `INSERT INTO moderation_reports
				(id, reporter_user_id, target_kind, target_id, description, target_snapshot, assignment_type, status, excluded_admin_ids, created_at)
			   VALUES ($8, $1, $2, $3, $4, $5::jsonb, $6, 'pending', '[]'::jsonb, $7)
			   RETURNING *`
			: `INSERT INTO moderation_reports
				(reporter_user_id, target_kind, target_id, description, target_snapshot, assignment_type, status, excluded_admin_ids, created_at)
			   VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'pending', '[]'::jsonb, $7)
			   RETURNING *`;

		if (hasExplicitId) {
			values.push(Number(reportData.id));
		}

		const { rows } = await this.pool.query(insertQuery, values);
		return normalizeModerationReportRow(rows[0]);
	}

	async getOpenModerationAppealByUserId(userId) {
		const { rows } = await this.pool.query(
			`SELECT * FROM moderation_reports
			 WHERE reporter_user_id = $1 AND assignment_type = 'freeze_appeal' AND status <> 'resolved'
			 ORDER BY created_at DESC LIMIT 1`,
			[Number(userId)],
		);
		return normalizeModerationReportRow(rows[0]);
	}

	async getOpenModerationVerificationByUserId(userId) {
		const { rows } = await this.pool.query(
			`SELECT * FROM moderation_reports
			 WHERE reporter_user_id = $1 AND assignment_type = 'verification_application' AND status <> 'resolved'
			 ORDER BY created_at DESC LIMIT 1`,
			[Number(userId)],
		);
		return normalizeModerationReportRow(rows[0]);
	}

	async getModerationReportById(reportId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM moderation_reports WHERE id = $1 LIMIT 1',
			[Number(reportId)],
		);
		return normalizeModerationReportRow(rows[0]);
	}

	async getOpenModerationReportByTarget(targetKind, targetId, options = {}) {
		const reporterUserId = options.reporterUserId != null ? Number(options.reporterUserId) : null;
		const { rows } = await this.pool.query(
			`SELECT * FROM moderation_reports
			 WHERE target_kind = $1 AND target_id = $2 AND assignment_type = 'report' AND status IN ('pending', 'assigned')
			   AND ($3::int IS NULL OR reporter_user_id = $3)
			 ORDER BY created_at ASC, id ASC LIMIT 1`,
			[String(targetKind), String(targetId), reporterUserId],
		);
		return rows[0] ? normalizeModerationReportRow(rows[0]) : null;
	}

	async updateModerationReportSnapshot(reportId, targetSnapshot) {
		const { rows } = await this.pool.query(
			'UPDATE moderation_reports SET target_snapshot = $2::jsonb WHERE id = $1 RETURNING *',
			[Number(reportId), JSON.stringify(targetSnapshot || {})],
		);
		return rows[0] ? normalizeModerationReportRow(rows[0]) : null;
	}

	async listModerationReportsForAdmin(adminId, options = {}) {
		const status = options.status || 'assigned';
		const limit = Math.max(1, Math.min(Number(options.limit) || 50, 100));
		const offset = Math.max(0, Number(options.offset) || 0);
		const targetKind = options.targetKind ? String(options.targetKind) : null;
		const groupId = options.groupId != null ? String(options.groupId) : null;
		const { rows } = await this.pool.query(
			`SELECT r.* FROM moderation_reports r
			 WHERE assigned_admin_id = $1
			   AND ${ASSIGNED_REPORT_ACCESS_SQL}
			   AND ($2::text IS NULL OR status = $2)
			   AND ($5::text IS NULL OR target_kind = $5)
			   AND ($6::text IS NULL OR COALESCE(target_snapshot->'post'->>'groupId', '') = $6)
			 ORDER BY COALESCE(assigned_at, created_at) DESC, id DESC
			 LIMIT $3 OFFSET $4`,
			[Number(adminId), status || null, limit, offset, targetKind, groupId],
		);
		return rows.map(normalizeModerationReportRow);
	}

	async getModerationReportSummaryForAdmin(adminId, options = {}) {
		const status = options.status || 'assigned';
		const { rows } = await this.pool.query(
			`SELECT target_kind, COALESCE(target_snapshot->'post'->>'groupId', '') AS group_id, COUNT(*)::int AS total
			 FROM moderation_reports r
			 WHERE assigned_admin_id = $1 AND ($2::text IS NULL OR status = $2)
			   AND ${ASSIGNED_REPORT_ACCESS_SQL}
			 GROUP BY target_kind, group_id`,
			[Number(adminId), status || null],
		);
		const byTargetKind = {};
		const byGroup = {};
		let total = 0;
		for (const row of rows) {
			const n = Number(row.total || 0);
			total += n;
			byTargetKind[row.target_kind || ''] = (byTargetKind[row.target_kind || ''] || 0) + n;
			const key = row.group_id || '';
			byGroup[key] = (byGroup[key] || 0) + n;
		}
		return { total, by_target_kind: byTargetKind, by_group: byGroup };
	}

	async getModerationAdminWorkloads(excludedAdminIds = []) {
		const excluded = [...new Set((excludedAdminIds || []).map(Number).filter(Number.isInteger))];
		const { rows } = await this.pool.query(
			`SELECT u.id AS admin_id, COUNT(r.id)::int AS active_count
			 FROM users u
			 LEFT JOIN moderation_reports r
			   ON r.assigned_admin_id = u.id AND r.status = 'assigned'
			 WHERE u.admin = TRUE
			   AND u.admin_request_excluded = FALSE
			   AND COALESCE(u."freeze", '') = ''
			   AND NOT (u.id = ANY($1::int[]))
			 GROUP BY u.id`,
			[excluded],
		);
		return rows.map((row) => ({
			adminId: Number(row.admin_id),
			activeCount: Number(row.active_count || 0),
		}));
	}

	async setAdminRequestExcluded(userId, excluded) {
		const { rows } = await this.pool.query(
			'UPDATE users SET admin_request_excluded = $2 WHERE id = $1 AND admin = TRUE RETURNING *',
			[Number(userId), excluded],
		);
		return normalizeUserRow(rows[0]);
	}

	async assignModerationReport(reportId, assignment = {}) {
		return this._withTransaction(async (client) => {
			const eligible = await client.query(
				`SELECT id FROM users WHERE id = $1 AND COALESCE("freeze", '') = ''
				   AND ((admin = TRUE AND admin_request_excluded = FALSE) OR $2::boolean) FOR UPDATE`,
				[Number(assignment.adminId), Boolean(assignment.groupModerator)],
			);
			if (!eligible.rows.length) return null;
			const existingRes = await client.query('SELECT * FROM moderation_reports WHERE id = $1 FOR UPDATE', [Number(reportId)]);
			const existing = existingRes.rows[0];
			if (!existing || existing.status === 'resolved') return null;

			if (Object.prototype.hasOwnProperty.call(assignment, 'expectedAdminId') &&
				existing.assigned_admin_id !== null &&
				Number(existing.assigned_admin_id) !== Number(assignment.expectedAdminId)) {
				return null;
			}

			const rawExistingExcluded = Array.isArray(existing.excluded_admin_ids) ? existing.excluded_admin_ids : parseJsonSafe(existing.excluded_admin_ids, []);
			const excluded = [...new Set((Array.isArray(assignment.excludedAdminIds) ? assignment.excludedAdminIds : rawExistingExcluded)
				.map(Number)
				.filter(Number.isInteger))];
			const assignedAt = assignment.assignedAt ? toIsoString(assignment.assignedAt) : new Date().toISOString();

			// スイープの SELECT を信用しない: read→write の窓で旧担当者が再claimすると無条件 UPDATE が lease を潰して二重対応になるため、assign 側で lease を CAS する。
			const claimStaleBefore = assignment.claimStaleBefore == null || assignment.claimStaleBefore === ''
				? null
				: toIsoString(assignment.claimStaleBefore);
			const claimClause = claimStaleBefore === null
				? ''
				: ' AND (claimed_at IS NULL OR claimed_at <= $5::timestamptz)';
			const values = [Number(reportId), Number(assignment.adminId), assignedAt, JSON.stringify(excluded)];
			if (claimStaleBefore !== null) values.push(claimStaleBefore);

			const { rows } = await client.query(
				`UPDATE moderation_reports
				 SET status = 'assigned', assigned_admin_id = $2,
					 assigned_at = $3,
					 excluded_admin_ids = $4::jsonb,
					 claimed_at = NULL
				 WHERE id = $1${claimClause}
				 RETURNING *`,
				values,
			);
			return normalizeModerationReportRow(rows[0]);
		});
	}

	async getOverdueModerationReports(cutoff, claimStaleBeforeIso = null, limit = 100) {
		const cutoffIso = toIsoString(cutoff);
		const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 100));
		// lease は SQL 側で除外する。JS フィルタだと read→assign の窓で再割り当てが走り二重対応が残る。
		const claimClause = claimStaleBeforeIso == null || claimStaleBeforeIso === ''
			? ''
			: 'AND (claimed_at IS NULL OR claimed_at <= $2::timestamptz)';
		const values = claimClause
			? [cutoffIso, toIsoString(claimStaleBeforeIso), safeLimit]
			: [cutoffIso, safeLimit];
		const { rows } = await this.pool.query(
			`SELECT * FROM moderation_reports
			 WHERE status = 'assigned' AND assigned_at IS NOT NULL AND assigned_at <= $1::timestamptz
			 ${claimClause}
			 ORDER BY assigned_at ASC LIMIT $${values.length}`,
			values,
		);
		return rows.map(normalizeModerationReportRow);
	}

	async countModerationReportsForAdmin(adminId, status = 'assigned') {
		const { rows } = await this.pool.query(
			`SELECT COUNT(*)::int AS count FROM moderation_reports
			 WHERE assigned_admin_id = $1 AND ($2::text IS NULL OR status = $2)`,
			[Number(adminId), status || null],
		);
		return Number(rows[0]?.count || 0);
	}

	async getUnassignedModerationReports(limit = 100) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 100));
		const { rows } = await this.pool.query(
			`SELECT * FROM moderation_reports
			 WHERE status = 'pending'
			 ORDER BY created_at ASC, id ASC LIMIT $1`,
			[safeLimit],
		);
		return rows.map(normalizeModerationReportRow);
	}

	async claimModerationReport(reportId, adminId, claimedAtIso) {
		// 排他ロックではなく lease の更新なので freshness 条件は置かない:
		// 今の担当者が何度でも claim できないと、処理途中で失敗した管理者が期限まで再試行できない。
		const claimedAt = toIsoString(claimedAtIso) || new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE moderation_reports
			 SET claimed_at = $3
			 WHERE id = $1 AND status = 'assigned' AND assigned_admin_id = $2
			 RETURNING *`,
			[Number(reportId), Number(adminId), claimedAt],
		);
		return rows.length ? normalizeModerationReportRow(rows[0]) : null;
	}

	async resolveModerationReport(reportId, adminId, resolution) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE moderation_reports
			 SET status = 'resolved', resolution = $3::jsonb, resolved_at = $4, claimed_at = NULL
			 WHERE id = $1 AND assigned_admin_id = $2 AND status = 'assigned'
			 RETURNING *`,
			[Number(reportId), Number(adminId), JSON.stringify(resolution || {}), now],
		);
		return normalizeModerationReportRow(rows[0]);
	}

	async updateModerationReportResolution(reportId, resolution) {
		const { rows } = await this.pool.query(
			`UPDATE moderation_reports
			 SET resolution = $2::jsonb
			 WHERE id = $1 AND status = 'resolved'
			 RETURNING *`,
			[Number(reportId), JSON.stringify(resolution || {})],
		);
		return normalizeModerationReportRow(rows[0]);
	}

	// ==================== Push Subscriptions ====================

	async upsertPushSubscription(userId, subscription) {
		const now = new Date().toISOString();
		const expTime = subscription.expirationTime ? new Date(Number(subscription.expirationTime)).toISOString() : null;
		const { rows } = await this.pool.query(
			`INSERT INTO push_subscriptions
				(user_id, endpoint, expiration_time, p256dh, auth, session_token, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
			 ON CONFLICT (user_id, endpoint)
			 DO UPDATE SET
				expiration_time = EXCLUDED.expiration_time,
				p256dh = EXCLUDED.p256dh,
				auth = EXCLUDED.auth,
				session_token = COALESCE(EXCLUDED.session_token, push_subscriptions.session_token),
				updated_at = EXCLUDED.updated_at
			 RETURNING *`,
			[
				Number(userId),
				String(subscription.endpoint),
				expTime,
				String(subscription.keys?.p256dh || ''),
				String(subscription.keys?.auth || ''),
				subscription.sessionToken ? String(subscription.sessionToken) : null,
				now,
			],
		);
		const r = rows[0];
		if (!r) return null;
		return {
			userId: Number(r.user_id),
			endpoint: r.endpoint,
			expirationTime: r.expiration_time ? new Date(r.expiration_time).getTime() : null,
			keys: { p256dh: r.p256dh, auth: r.auth },
			sessionToken: r.session_token || null,
		};
	}

	async getPushSubscriptions(userId) {
		const { rows } = await this.pool.query(
			`SELECT endpoint, expiration_time, p256dh, auth, session_token
			 FROM push_subscriptions
			 WHERE user_id = $1
			 ORDER BY created_at DESC`,
			[Number(userId)],
		);
		return rows.map((row) => ({
			endpoint: row.endpoint,
			expirationTime: row.expiration_time ? new Date(row.expiration_time).getTime() : null,
			keys: { p256dh: row.p256dh, auth: row.auth },
			sessionToken: row.session_token || null,
		}));
	}

	async countPushSubscriptions(userId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS count FROM push_subscriptions WHERE user_id = $1',
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	}

	async hasPushSubscription(userId, endpoint) {
		const { rows } = await this.pool.query(
			'SELECT EXISTS(SELECT 1 FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2) AS exists',
			[Number(userId), String(endpoint)],
		);
		return Boolean(rows[0]?.exists);
	}

	async deletePushSubscription(userId, endpoint) {
		const result = await this.pool.query(
			'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
			[Number(userId), String(endpoint)],
		);
		return result.rowCount > 0;
	}

	// ==================== User Account State & Batch Profile Data ====================

	async getUserAccountState(userId) {
		const { rows } = await this.pool.query(
			`SELECT
				COALESCE((
					SELECT array_agg(following_id ORDER BY created_at DESC, following_id ASC)
					FROM (
						SELECT following_id, created_at
						FROM follows
						WHERE follower_id = $1
						ORDER BY created_at DESC, following_id ASC
					) recent_follows
				), ARRAY[]::INTEGER[]) AS follow_ids,
				COALESCE((
					SELECT array_agg(post_id ORDER BY created_at DESC)
					FROM (
						SELECT post_id, created_at
						FROM likes
						WHERE user_id = $1
						ORDER BY created_at DESC
					) recent_likes
				), ARRAY[]::INTEGER[]) AS like_ids,
				COALESCE((
					SELECT array_agg(post_id ORDER BY created_at DESC)
					FROM (
						SELECT post_id, created_at
						FROM stars
						WHERE user_id = $1
						ORDER BY created_at DESC
					) recent_stars
				), ARRAY[]::INTEGER[]) AS star_ids,
				(
					SELECT post_id FROM pinned_posts WHERE user_id = $1
					ORDER BY created_at DESC LIMIT 1
				) AS pinned_post_id`,
			[Number(userId)],
		);
		const normalizeIds = (values) => (Array.isArray(values) ? values : [])
			.map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0);
		const state = rows[0] || {};
		const result = {
			follow: normalizeIds(state.follow_ids),
			like: normalizeIds(state.like_ids),
			star: normalizeIds(state.star_ids),
			pin: state.pinned_post_id != null && Number.isSafeInteger(Number(state.pinned_post_id))
				? Number(state.pinned_post_id)
				: null,
		};
		return result;
	}

	async getUserBootstrapData(userId, notificationLimit = 200) {
		const normalizedLimit = Math.min(Math.max(Number(notificationLimit) || 200, 1), 200);
		const targetId = Number(userId);
		// 各部は互いに独立しているため並行に引く。1つのクエリに束ねて
		// JSON へ集約する形は、通知の著者まで含めた全行の変換が直列に
		// 効いてしまう。返す形と並びは従来と同じにする。
		const [accountState, notificationRows, unreadCount, badgeRows] = await Promise.all([
			this.getUserAccountState(targetId),
			this.pool.query(
				`SELECT * FROM notifications
				 WHERE user_id = $1
				 ORDER BY created_at DESC, id DESC
				 LIMIT $2`,
				[targetId, normalizedLimit],
			).then((result) => result.rows),
			this.pool.query(
				'SELECT COUNT(*)::int AS count FROM notifications WHERE user_id = $1 AND read = false',
				[targetId],
			).then((result) => Math.max(0, Number(result.rows[0]?.count) || 0)),
			this.pool.query(
				`SELECT g.id, g.name, g.icon_data, g.description AS badge_summary
				 FROM group_memberships gm
				 JOIN groups g ON g.id = gm.group_id
				 WHERE gm.user_id = $1 AND gm.status = 'active'
				   AND g.deleted_at IS NULL AND g.icon_data IS NOT NULL AND g.icon_data <> ''
				   AND g.visibility IN ('open', 'open_invite')
				 ORDER BY gm.joined_at DESC NULLS LAST, g.created_at DESC`,
				[targetId],
			).then((result) => result.rows),
		]);
		const fromUserIds = [...new Set(notificationRows
			.map((row) => Number(row.from_user_id))
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		const targetPostIds = [...new Set(notificationRows
			.map((row) => Number(row.post_id))
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		const [notificationUsers, notificationPostRows] = await Promise.all([
			this.getUsersByIds(fromUserIds),
			targetPostIds.length > 0
				? this.pool.query(
					'SELECT id, content FROM posts WHERE id = ANY($1::int[])',
					[targetPostIds],
				).then((result) => result.rows)
				: Promise.resolve([]),
		]);
		const postById = new Map(notificationPostRows.map((row) => [Number(row.id), row]));
		return {
			follow: accountState.follow,
			like: accountState.like,
			star: accountState.star,
			pin: accountState.pin,
			unreadCount,
			group_badges: badgeRows.map((gb) => ({
				id: String(gb.id),
				name: String(gb.name || ''),
				icon_data: gb.icon_data,
				...(gb.badge_summary ? { badge_summary: gb.badge_summary } : {}),
			})),
			notifications: notificationRows.map((r) => ({
				id: Number(r.id),
				userId: Number(r.user_id),
				user_id: Number(r.user_id),
				type: r.type,
				fromUserId: r.from_user_id != null ? Number(r.from_user_id) : null,
				from_user_id: r.from_user_id != null ? Number(r.from_user_id) : null,
				postId: r.post_id != null ? Number(r.post_id) : null,
				post_id: r.post_id != null ? Number(r.post_id) : null,
				target: parseJsonSafe(r.target, null),
				actors: normalizeNotificationActors(r.actors),
				actorCount: r.actor_count != null ? Number(r.actor_count) : null,
				actor_count: r.actor_count != null ? Number(r.actor_count) : null,
				message: r.message || null,
				read: Boolean(r.read),
				clicked: Boolean(r.clicked),
				createdAt: toIsoString(r.created_at),
				created_at: toIsoString(r.created_at),
			})),
			notificationUsers,
			notificationPosts: targetPostIds
				.map((id) => postById.get(id))
				.filter(Boolean),
		};
	}

	// ==================== Rankings ====================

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
	}

	async refreshDailyRanking(day,asOf,cutoff) {
		const client=await this.pool.connect();
		try {
			await client.query('BEGIN');
			const claim=await client.query('SELECT pg_try_advisory_xact_lock(1314473050,113) AS held');
			if (!claim.rows[0].held) { await client.query('ROLLBACK'); return false; }
			const ranking=require('../dailyRankingSql');
			const buildId=ranking.RATE_BUILD_PREFIX+require('node:crypto').randomUUID();
			const inserted=await client.query('INSERT INTO daily_ranking_days(day,as_of,build_id) VALUES ($1,$2,$3) ON CONFLICT(day) DO NOTHING',[day,asOf,buildId]);
			if (inserted.rowCount) {
				await client.query("SET LOCAL statement_timeout TO '90s'");
				await client.query('SET LOCAL enable_nestloop = off');
				await client.query("SET LOCAL work_mem = '256MB'");
				await client.query(ranking.snapshotSql(true),[day,buildId]);
				await client.query('DELETE FROM daily_ranking_days WHERE day < $1',[cutoff]);
			}
			await client.query('COMMIT');
			return true;
		} catch(err) {
			await client.query('ROLLBACK').catch(()=>{});
			throw err;
		} finally { client.release(); }
	}

	async readDailyRanking(scope,metric,id) {
		return (await this.pool.query(require('../dailyRankingSql').readSql(true,scope),[metric,id])).rows;
	}

	async getDailyRankingVersion() {
		const {rows:[head]}=await this.pool.query('SELECT day,build_id FROM daily_ranking_days ORDER BY day DESC LIMIT 1');
		return head ? `${head.day}/${head.build_id}` : null;
	}

	async getDailyRankingMedalists() {
		return (await this.pool.query(require('../dailyRankingSql').podiumSql(true))).rows;
	}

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
	}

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
	}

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
	}

	// ==================== Logs ====================

	async addLog(entry) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO logs (scratch_id, nyaitter_id, masked_ip_uuid, log_time)
			 VALUES ($1, $2, $3, $4)
			 RETURNING id`,
			[entry.scratch_id || '', entry.nyaitter_id != null ? Number(entry.nyaitter_id) : null, entry.masked_ip_uuid || '', now],
		);
		return rows[0] ? { id: Number(rows[0].id) } : { success: true };
	}

	async getLogs(limit = 20, offset = 0) {
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
		const normalizedOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			`SELECT * FROM logs
			 ORDER BY log_time DESC, id DESC
			 LIMIT $1 OFFSET $2`,
			[normalizedLimit, normalizedOffset],
		);
		return rows.map((r) => ({
			id: Number(r.id),
			scratch_id: r.scratch_id,
			nyaitter_id: r.nyaitter_id != null ? Number(r.nyaitter_id) : null,
			masked_ip_uuid: r.masked_ip_uuid,
			log_time: toIsoString(r.log_time),
		}));
	}

	async getUserPostSubscribers(authorUserId, { modes = null } = {}) {
		const authorKey = String(authorUserId);
		// 投稿の内容で決まる mode だけを DB 側で絞る。未指定時は従来どおり全 mode。
		const wantedModes = Array.isArray(modes) && modes.length > 0
			? modes.filter((mode) => ['important', 'media', 'all'].includes(mode))
			: ['important', 'media', 'all'];
		if (wantedModes.length === 0) return [];
		const conditions = wantedModes.map((_, index) => `(settings->'user_notifications') @> $${index + 2}::jsonb`);
		const { rows } = await this.pool.query(
			`SELECT id, settings->'user_notifications'->>$1 AS mode
			 FROM users
			 WHERE ${conditions.join(' OR ')}`,
			[
				authorKey,
				...wantedModes.map((mode) => JSON.stringify({ [authorKey]: mode })),
			],
		);
		return rows.map((r) => ({
			userId: Number(r.id),
			mode: r.mode,
		}));
	}

	// ==================== Polls ====================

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
	}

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
	}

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
	}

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
	}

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
	}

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
	}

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
	}

	async getExpiredUnnotifiedPolls() {
		const { rows } = await this.pool.query(
			`SELECT * FROM polls
			 WHERE expires_at IS NOT NULL AND expires_at <= NOW() AND closed_notified = FALSE
			 LIMIT 50`,
		);
		return rows;
	}

	async markPollClosedNotified(pollId) {
		const pId = Number(pollId);
		if (!Number.isFinite(pId) || pId <= 0) return;

		await this.pool.query(
			'UPDATE polls SET closed = TRUE, closed_notified = TRUE WHERE id = $1',
			[pId],
		);
	}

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
	}
	// ==================== Community Notes ====================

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
	}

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
	}

	async _reasonTagsForNotes(noteIds) {
		if (!noteIds || noteIds.length === 0) return [];
		const { rows } = await this.pool.query(
			'SELECT * FROM note_reason_tags WHERE note_id = ANY($1::int[])',
			[noteIds.map(Number)],
		);
		return rows;
	}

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
	}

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
	}

	async _ensureReasonDef(code, side, label) {
		try {
			await this.pool.query(
				`INSERT INTO note_reason_tag_defs (code, side, label_ja) VALUES ($1,$2,$3) ON CONFLICT (code) DO NOTHING`,
				[String(code), String(side), String(label || code)],
			);
		} catch (_) {}
	}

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
	}

	async getNote(noteId, currentUserId = null) {
		const nId = Number(noteId);
		if (!Number.isSafeInteger(nId) || nId <= 0) return null;
		const { rows } = await this.pool.query('SELECT * FROM community_notes WHERE id = $1', [nId]);
		if (!rows[0]) return null;
		const tags = await this._reasonTagsForNotes([nId]);
		const summary = await this._getNoteRatingSummary(nId, currentUserId);
		return this._formatNote(rows[0], summary, tags, currentUserId);
	}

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
	}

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
	}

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
	}

	async countNotesByUserSince(userId, since) {
		const uId = Number(userId);
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS cnt FROM community_notes WHERE user_id = $1 AND created_at >= $2',
			[uId, since instanceof Date ? since : new Date(since)],
		);
		return Number(rows[0]?.cnt || 0);
	}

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
	}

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
	}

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
	}


	async deleteNote(noteId) {
		const { rowCount } = await this.pool.query('DELETE FROM community_notes WHERE id = $1', [Number(noteId)]);
		return (rowCount || 0) > 0;
	}

	// ===== Phase 2 helpers =====
	async listEngagedUsersByPost(postId) {
		const { rows } = await this.pool.query(
			`SELECT user_id FROM likes WHERE post_id = $1
			 UNION SELECT user_id FROM stars WHERE post_id = $1
			 UNION SELECT user_id FROM reposts WHERE post_id = $1
			 UNION SELECT user_id FROM posts WHERE reply_to = $1`,
			[Number(postId)],
		);
		return rows.map((r) => Number(r.user_id)).filter(Number.isSafeInteger);
	}

	async listEngagedUsersByPostPage(postId,{afterUserId=0,limit=500}={}) {
		const {rows}=await this.pool.query(`SELECT user_id FROM (
			SELECT user_id FROM likes WHERE post_id=$1 AND user_id>$2
			UNION SELECT user_id FROM stars WHERE post_id=$1 AND user_id>$2
			UNION SELECT user_id FROM reposts WHERE post_id=$1 AND user_id>$2
			UNION SELECT user_id FROM posts WHERE reply_to=$1 AND user_id>$2
		) engaged ORDER BY user_id LIMIT $3`,[Number(postId),Number(afterUserId),Math.min(500,Math.max(1,Number(limit)||500))]);
		return rows.map(row=>Number(row.user_id)).filter(Number.isSafeInteger);
	}

	async getUserFollows(userId) {
		const { rows } = await this.pool.query('SELECT following_id FROM follows WHERE follower_id = $1', [Number(userId)]);
		return rows.map((r) => Number(r.following_id)).filter(Number.isSafeInteger);
	}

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
	}

	async listGroupDmsForUser(userId) {
		const { rows } = await this.pool.query('SELECT id FROM group_dms WHERE member @> ARRAY[$1]::int[]', [Number(userId)]);
		return rows.map((r) => String(r.id));
	}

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
	}

	async getNoteDistribution(noteId, userId) {
		const { rows } = await this.pool.query('SELECT * FROM note_distribution WHERE note_id=$1 AND user_id=$2', [Number(noteId), Number(userId)]);
		return rows[0] ? {noteId:Number(rows[0].note_id),userId:Number(rows[0].user_id),tier:Number(rows[0].tier),notified:Boolean(rows[0].notified),createdAt:toIsoString(rows[0].created_at)} : null;
	}

	async getNoteDistributionStates(noteId,userIds) {
		if(!userIds.length)return [];
		const {rows}=await this.pool.query('SELECT note_id,user_id,tier,notified,created_at FROM note_distribution WHERE note_id=$1 AND user_id=ANY($2::int[])',[Number(noteId),userIds.map(Number)]);
		return rows.map(r=>({noteId:Number(r.note_id),userId:Number(r.user_id),tier:Number(r.tier),notified:Boolean(r.notified),createdAt:toIsoString(r.created_at)}));
	}

	async listNoteDistributionsByNote(noteId) {
		const { rows } = await this.pool.query('SELECT * FROM note_distribution WHERE note_id=$1', [Number(noteId)]);
		return rows.map((r) => ({
				noteId: Number(r.note_id),
				userId: Number(r.user_id),
				tier: Number(r.tier),
				notified: Boolean(r.notified),
				createdAt: toIsoString(r.created_at),
			}));
	}

	async listNoteDistributionsByUser(userId) {
		const { rows } = await this.pool.query('SELECT * FROM note_distribution WHERE user_id=$1', [Number(userId)]);
		return rows.map((r) => ({
				noteId: Number(r.note_id),
				userId: Number(r.user_id),
				tier: Number(r.tier),
				notified: Boolean(r.notified),
				createdAt: toIsoString(r.created_at),
			}));
	}

	async listNoteDistributionsByUserForNotes(userId, noteIds) {
		const ids = [...new Set((noteIds || []).map(Number).filter(Number.isSafeInteger))];
		if (ids.length === 0) return [];
		const { rows } = await this.pool.query('SELECT note_id, user_id FROM note_distribution WHERE user_id=$1 AND note_id = ANY($2::int[])', [Number(userId), ids]);
		return rows.map((r) => ({ noteId: Number(r.note_id), userId: Number(r.user_id) }));
	}

	async getNoteDistributionSummaryByNote(noteId) {
		const { rows } = await this.pool.query('SELECT user_id FROM note_distribution WHERE note_id=$1', [Number(noteId)]);
		const userIds = rows.map((r) => Number(r.user_id)).filter(Number.isSafeInteger);
		return { count: userIds.length, userIds };
	}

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
	}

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
	}

	async getCommonFollowIds(userId, otherUserId) {
		const { rows } = await this.pool.query(
			`SELECT f1.following_id FROM follows f1
				JOIN follows f2 ON f2.following_id = f1.following_id AND f2.follower_id = $2
				WHERE f1.follower_id = $1`,
			[Number(userId), Number(otherUserId)],
		);
		return rows.map((row) => Number(row.following_id)).filter(Number.isSafeInteger);
	}

	// 関連度判定は共通フォローの件数だけを使うため、ID列は返さない。
	async getCommonFollowData(userId, otherUserId) {
		const { rows } = await this.pool.query(
			`SELECT (SELECT COUNT(*)::int FROM follows f1
				JOIN follows f2 ON f2.following_id = f1.following_id AND f2.follower_id = $2
				WHERE f1.follower_id = $1) AS common_count,
				(SELECT COUNT(*)::int FROM follows WHERE follower_id = $1) AS user_count,
				(SELECT COUNT(*)::int FROM follows WHERE follower_id = $2) AS author_count`,
			[Number(userId), Number(otherUserId)],
		);
		const row = rows[0] || {};
		return {
			commonCount: Number(row.common_count) || 0,
			userCount: Number(row.user_count) || 0,
			authorCount: Number(row.author_count) || 0,
		};
	}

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
	}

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
	}

	async upsertNoteDistribution(data = {}) {
		return this.createNoteDistribution(data);
	}

	async upsertNoteDistributions(rows=[]) {
		for(let offset=0;offset<rows.length;offset+=500){const batch=rows.slice(offset,offset+500);if(!batch.length)continue;
			await this.pool.query(`INSERT INTO note_distribution(note_id,user_id,tier,notified,created_at)
				SELECT * FROM UNNEST($1::int[],$2::int[],$3::int[],$4::boolean[],$5::timestamptz[])
				ON CONFLICT(note_id,user_id) DO UPDATE SET tier=EXCLUDED.tier,notified=EXCLUDED.notified`,[
				batch.map(r=>Number(r.noteId)),batch.map(r=>Number(r.userId)),batch.map(r=>Number(r.tier??1)),batch.map(r=>Boolean(r.notified)),batch.map(()=>new Date()),
			]);
		}return rows;
	}

	async deleteNoteDistribution(noteId, userId = null) {
		if (userId == null) {
			await this.pool.query('DELETE FROM note_distribution WHERE note_id=$1', [Number(noteId)]);
		} else {
			await this.pool.query('DELETE FROM note_distribution WHERE note_id=$1 AND user_id=$2', [Number(noteId), Number(userId)]);
		}
		return true;
	}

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
	}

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
	}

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
	}

	// Shared group / DM membership helpers (Phase 2)
	async getSharedGroupCount(userId1, userId2) {
		const { rows } = await this.pool.query(
			`SELECT COUNT(*)::int AS cnt
			 FROM group_memberships a
			 JOIN group_memberships b ON a.group_id = b.group_id
			 WHERE a.user_id = $1 AND b.user_id = $2
			   AND a.status = 'active' AND b.status = 'active'`,
			[Number(userId1), Number(userId2)],
		);
		return Number(rows?.[0]?.cnt || 0);
	}

	async getSharedDmCount(userId1, userId2) {
		const { rows } = await this.pool.query(
			`SELECT
			 (SELECT COUNT(*)::int FROM dm_channels WHERE participants @> ARRAY[$1::int, $2::int]) +
			 (SELECT COUNT(*)::int FROM group_dms WHERE member @> ARRAY[$1::int, $2::int]) AS cnt`,
			[Number(userId1), Number(userId2)],
		);
		return Number(rows?.[0]?.cnt || 0);
	}

	async getSharedGroupMembership(userId1, userId2) {
		const { rows } = await this.pool.query(
			`SELECT
				(SELECT COUNT(*)::int FROM group_memberships a
					JOIN group_memberships b ON a.group_id = b.group_id
					WHERE a.user_id = $1 AND b.user_id = $2
						AND a.status = 'active' AND b.status = 'active') AS groups,
				(SELECT COUNT(*)::int FROM dm_channels WHERE participants @> ARRAY[$1::int, $2::int])
					+ (SELECT COUNT(*)::int FROM group_dms WHERE member @> ARRAY[$1::int, $2::int]) AS dms`,
			[Number(userId1), Number(userId2)],
		);
		const groups = Number(rows?.[0]?.groups || 0);
		const dms = Number(rows?.[0]?.dms || 0);
		const bonus = (groups > 0 || dms > 0) ? 0.2 : 0;
		return { groups, dms, total: groups + dms, bonus };
	}

	async sharedGroupCount(...args) { return this.getSharedGroupCount(...args); }
	async sharedGroupMembership(...args) { return this.getSharedGroupMembership(...args); }
	async hasSharedGroupMembership(userId1, userId2) {
		return (await this.getSharedGroupCount(userId1, userId2)) > 0;
	}

	async updatePostRecommendationPenalty(postId, delta = 0.1, max = 1) {
		const result = await this.pool.query(
			`UPDATE posts
			 SET recommendation_penalty = LEAST($2::real, GREATEST(0::real, COALESCE(recommendation_penalty,0) + $3::real))
			 WHERE id = $1`,
			[Number(postId), Number(max) || 1, Number(delta) || 0],
		);
		return (result.rowCount || 0) > 0;
	}
	async incrementPostRecommendationPenalty(...args) { return this.updatePostRecommendationPenalty(...args); }
	async addPostRecommendationPenalty(...args) { return this.updatePostRecommendationPenalty(...args); }

}

require('../reputation').installPostgres(PostgresAdapter);
require('../trustV2').installPostgres(PostgresAdapter);
module.exports = PostgresAdapter;


module.exports = PostgresAdapter;
