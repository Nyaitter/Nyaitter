'use strict';

const { classifySearchWindow, orderedSearchSql } = require('../../../../utils/orderedSearchWindow');
const MemoryBoundedCache = require('../../../../utils/MemoryBoundedCache');
const { buildPostSearchSql } = require('../../../../utils/postSearchQuery');
const { findRelatedWords, normalizeWordKey, TagRelationsCache, RELATIONS_CORPUS_LIMIT } = require('../../../../utils/relatedWords');
const { encodePostCursor, decodePostCursor } = require('../../../../utils/postCursor');
const { escapeLikePattern } = require('./queryUtils');
const { parseJsonSafe } = require('./rowUtils');
const { postRowColumns, normalizePostRow } = require('./postRows');

// 検索のプラン競走が同時に使える実行枠。検索が集中してもプールの接続を
// 食い潰さないための控えめな上限（1検索あたり最大2接続）。
const SEARCH_MAX_CONCURRENT = 3;
const SEARCH_PLAN_PROBE_TTL_MS = 600000;
const SPACED_FIRST_MAX_INDEX_ROWS = 512;
const SPACED_FIRST_TIMEOUT_MS = 1000;
const JP_EXACT_SEARCH_TIMEOUT_MS = 3000;
const INTERACTIVE_SEARCH_BUDGET_MS = 750;
const INTERACTIVE_TRIGRAM_SUFFIX_MS = 120;
const INTERACTIVE_TRIGRAM_CACHED_ORDERED_HEADSTART_MS = 30;
const INTERACTIVE_TRIGRAM_SUFFIX_MAX_ESTIMATE = 4096;
const SHORT_CONJUNCTION_FIRST_INDEX_BUDGET_MS = 120;

function searchDeadlineError() {
	return Object.assign(new Error('search timed out'), { code: '57014' });
}

function remainingSearchMs(deadline) {
	if (!deadline) return Infinity;
	const remaining = Math.ceil(deadline - Date.now());
	if (remaining <= 0) throw searchDeadlineError();
	return remaining;
}

function hasAsciiTrigram(word) {
	return /^[ -~]+$/.test(word) && /[A-Za-z0-9]{3}/.test(word);
}

function interactiveSearchDeadline(q, { normalizedLimit, normalizedOffset, searchStartedAt = null }) {
	return normalizedOffset + normalizedLimit <= 100 && hasAsciiTrigram(q) && simpleSubstringCandidate(q) && !leadingSymbolWindow(q)
		? Math.min(Date.now(), searchStartedAt ?? Infinity) + INTERACTIVE_SEARCH_BUDGET_MS : null;
}

// A coalesced cache read remains shared by the other callers. The timeout
// belongs only to this waiter, not to the shared operation or cache entry.
async function awaitSearchDeadline(promise, deadline) {
	if (!deadline) return promise;
	let timer;
	try {
		return await Promise.race([promise, new Promise((_, reject) => {
			timer = setTimeout(() => reject(searchDeadlineError()), remainingSearchMs(deadline));
		})]);
	} finally { clearTimeout(timer); }
}
const PUBLIC_SEARCH_ACL = { block: true, locked: true, scheduled: true, shadow: true, muted: true, publicSearch: true };
const SUBSTRING_PUBLIC_SEARCH_ACL = { ...PUBLIC_SEARCH_ACL, publicSearchCandidateLookup: true };
const SPLIT_PUBLIC_SEARCH_ACL = { ...PUBLIC_SEARCH_ACL, publicSearchLateAlias: 'visible_post' };
const PROFILE_VISIBILITY_COLUMNS = 'p.id, p.user_id, p.lock, p.age_rating, p.group_id, p.scheduled_at, p.reply_to, p.post_options';

// 検索が全フォールバックで制限時間を超えたときは、混雑として 503 にする。
// 呼び出し側のルートは 503 を「検索が混み合っています」として返す。
// 制限時間以外はそのまま返す。
function asSearchBusy(error) {
	if (error?.code !== '57014') return error;
	return Object.assign(new Error('search timed out'), { code: '57014', statusCode: 503, cause: error });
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

function mayPreferSparseSpacedPlan(word) {
	// JSON 表記互換の語は対象にしない。本文とタグで1〜2文字の日本語を照合する初回だけ。
	return simpleOrderedTagColumn(word) === 'tags_search_text_lower'
		&& /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]{1,2}$/u.test(word);
}

function bitmapProbeKey(mode, sql, values) {
	return `${mode}\n${sql}\n${(values || []).join('\n')}`;
}

// 136 の文字集合に含まれる範囲と、同じ smallint の符号化を使う。
// 2字の場合も全文に両方の文字が含まれることは部分文字列一致の必要条件。
function jpSearchTokens(word) {
	if (!mayPreferSparseSpacedPlan(word) || !/^[ぁ-ゖァ-ヺ㐀-鿿]{1,2}$/u.test(word)) return null;
	return [...new Set([...word].map(ch => ch.codePointAt(0) - 12288))].sort((a, b) => a - b);
}

function preferredSpacedPlan(plan, exactJp = false) {
	const rows = exactJp ? (plan?.measuredJpRows ?? plan?.jpIndexRows) : plan?.spacedIndexRows;
	if (!(exactJp ? plan?.usesJpBitmap : plan?.usesBitmap) || !Number.isFinite(rows)) return null;
	if (rows > SPACED_FIRST_MAX_INDEX_ROWS) return 'ordered-dense-spaced';
	return exactJp ? 'jp-exact' : 'spaced';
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

// 語頭の記号は通常の trigram から外れるため、記号を含む候補も索引で確認する。
// タグの JSON 表記を検索する語には、タグ検索用テキストの索引を適用しない。
function leadingSymbolWindow(word) {
	if (!simpleSubstringCandidate(word) || !SPACED_ASCII_SYMBOLS.includes(word[0])
		|| /\s/.test(word[0]) || simpleTagMatchColumn(word) !== 'tags_search_text') return null;
	return [word.slice(0, 8)];
}

function spacedSearchExpr(alias = '') {
	return `nyaitter_search_spaced(COALESCE(${alias}view_content_lower, '') || chr(1) || COALESCE(${alias}tags_search_text_lower, ''))`;
}

// 候補条件の節。形の候補が複数ある場合は OR でつなぐ。
function spacedLikeClause(alias, patterns, values, encodeWindow = false) {
	const parts = patterns.map((pattern) => {
		values.push(pattern);
		const param = `$${values.length}`;
		// 符号化も厳密照合と同じDBのlowerを使う。
		const bound = encodeWindow ? `('%' || nyaitter_search_spaced(lower(${param}::text)) || '%')` : param;
		return `${spacedSearchExpr(alias)} LIKE ${bound}`;
	});
	return parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`;
}

function simpleCandidateText(words, substrings, patterns, wrap = false, encodeWindow = false) {
	const values = [];
	const parts = patterns ? patterns.map(p => spacedLikeClause('', p, values, encodeWindow)) : words.map((word, i) => {
		values.push(`%${escapeLikePattern(substrings[i])}%`);
		const param = `$${values.length}`;
		return `(view_content ILIKE ${param} OR ${simpleTagMatchColumn(word)} ILIKE ${param})`;
	});
	return { values, clause: wrap || parts.length > 1 ? `(${parts.join(' OR ')})` : parts[0] };
}

function shortConjunctionWords(searchFilters) {
	const tokens = searchFilters?.tokens || [];
	if (tokens.length !== 2 || !tokens.every(token => token.type === 'text' && !token.negative && spacedSearchPatterns(token.value))) return null;
	// 投稿者だけでも一致する語は本文・タグの必須条件にできない。
	const required = tokens.filter(token => !token.authorIds?.length);
	return required.length ? required.map(token => token.value) : null;
}

function sparseTextProbe(clause, values, patternCount) {
	return { sql: `SELECT id FROM posts WHERE group_id IS NULL AND ${clause}`, values: values.slice(0, patternCount) };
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
			if (token.type !== 'text' || token.negative || token.authorIds?.length) continue;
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

// 公開カーソルでは丸められるマイクロ秒を、同じリクエスト内の続きに残す。
function searchWindowKey(row) {
	return {
		createdAt: row.window_at,
		id: Number(row.id),
		...(Number.isInteger(row.tier) ? { position: row.tier } : {}),
	};
}

function searchPlanTokens(filters) {
	return JSON.stringify(filters.tokens, (key, value) => key === 'authorIds' ? value.length : value);
}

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
		...(hasMore && lastRow?.window_at ? { next_window_key: searchWindowKey(lastRow) } : {}),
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

const methods = {
	// Routing may use our dated raw-window cursor only for exactly the
	// advanced conjunction shape that the bounded search runner handles.
	supportsShortConjunctionSearch(searchFilters) {
		return Boolean(shortConjunctionWords(searchFilters));
	},

	_searchConcurrencyLimit() {
		const configured = Math.floor(Number(this.config?.searchMaxConcurrent));
		return Number.isFinite(configured) && configured > 0 ? configured : SEARCH_MAX_CONCURRENT;
	},

	async _acquireSearchSlot(deadline = null) {
		remainingSearchMs(deadline);
		if (!this._searchSlotWaiters) {
			this._searchSlotWaiters = [];
			this._searchActiveSlots = 0;
		}
		if ((this._searchActiveSlots || 0) < this._searchConcurrencyLimit()) {
			this._searchActiveSlots = (this._searchActiveSlots || 0) + 1;
			return;
		}
		await new Promise((resolve, reject) => {
			let timer;
			const waiter = () => { clearTimeout(timer); resolve(); };
			if (deadline) {
				timer = setTimeout(() => {
					const index = this._searchSlotWaiters.indexOf(waiter);
					if (index < 0) return;
					this._searchSlotWaiters.splice(index, 1);
					reject(searchDeadlineError());
				}, remainingSearchMs(deadline));
			}
			this._searchSlotWaiters.push(waiter);
		});
	},

	_releaseSearchSlot() {
		const next = this._searchSlotWaiters?.shift?.();
		if (next) {
			next();
			return;
		}
		this._searchActiveSlots = Math.max(0, (this._searchActiveSlots || 0) - 1);
	},

	async _withSearchSlot(run, deadline = null) {
		await this._acquireSearchSlot(deadline);
		try {
			return await run();
		} finally {
			this._releaseSearchSlot();
		}
	},

	// 候補確認（requireBitmap）の EXPLAIN 結果をキャッシュし、同じ検索条件で
	// プランを選び直すたびに EXPLAIN を再実行しない。
	async _probeSearchBitmapPlan(runQuery, key, sql, values) {
		if (!this._searchBitmapProbeCache) this._searchBitmapProbeCache = new Map();
		const now = Date.now();
		const cached = this._searchBitmapProbeCache.get(key);
		if (cached && cached.expiresAt > now) return cached;
		const { rows } = await runQuery(`EXPLAIN ${sql}`, values);
		const plan = rows.map((row) => row['QUERY PLAN'] || '').join('\n');
		const usesBitmap = !plan || /Bitmap Heap Scan on (?:public\.)?posts(?: p)?(?:\s+\(cost=|\s*$)/m.test(plan);
		const estimates = [...plan.matchAll(/Bitmap Index Scan on (?:public\.)?idx_posts_search_spaced_trgm\s+\(cost=[^\n]*? rows=(\d+) width=/g)];
		const spacedIndexRows = estimates.length === 0 ? null : estimates.reduce((total, match) => total + Number(match[1]), 0);
		const usesJpBitmap = /Bitmap Heap Scan on (?:public\.)?post_search_jp_chars(?:\s+\(cost=|\s*$)/m.test(plan);
		const jpEstimates = [...plan.matchAll(/Bitmap Index Scan on (?:public\.)?idx_post_search_jp_chars\s+\(cost=[^\n]*? rows=(\d+) width=/g)];
		const jpIndexRows = jpEstimates.length ? jpEstimates.reduce((total, match) => total + Number(match[1]), 0) : null;
		const trigramEstimates = [...plan.matchAll(/Bitmap Index Scan on (?:public\.)?idx_posts_(?:view_content|tags_search)_trgm\s+\(cost=[^\n]*? rows=(\d+) width=/g)];
		const trigramIndexRows = trigramEstimates.length ? trigramEstimates.reduce((sum, m) => sum + Number(m[1]), 0) : null;
		const probe = { usesBitmap, spacedIndexRows, usesJpBitmap, jpIndexRows, trigramIndexRows, expiresAt: now + SEARCH_PLAN_PROBE_TTL_MS };
		if (this._searchBitmapProbeCache.size >= 256) this._searchBitmapProbeCache.clear();
		this._searchBitmapProbeCache.set(key, probe);
		return probe;
	},

	async _probePlanUsesBitmap(runQuery, key, sql, values) {
		return (await this._probeSearchBitmapPlan(runQuery, key, sql, values)).usesBitmap;
	},

	// 配列統計に載っていない文字の包含率は実測ではなく既定値になる。
	// 大きな表では不在の文字さえ「密」と見積もられる。2字も個別の出現率
	// からは共起の偏りが分からない。1語だけ既存GINで最大 threshold+1 件を確かめる。
	// 候補ID自体は返さず、閲覧条件、
	// 順序・ページ境界を持つ元の検索を省略しない（0件の測定も答えにはしない）。
	async _checkUnlistedJpEstimate(client, probe, lookup) {
		if (probe.jpCountChecked || !probe.usesJpBitmap || !Number.isFinite(probe.jpIndexRows) || probe.jpIndexRows <= SPACED_FIRST_MAX_INDEX_ROWS
			|| lookup.values.length !== 1) return;
		const tokens = Array.isArray(lookup.values[0]) ? lookup.values[0] : [lookup.values[0]];
		if (!tokens.length || tokens.length > 2 || !tokens.every(Number.isInteger)) return;
		const bounded = `SELECT count(*)::int AS measured FROM (${lookup.sql} LIMIT ${SPACED_FIRST_MAX_INDEX_ROWS + 1}) bounded`;
		const common = '$2::smallint[] <@ s.most_common_elems::text::smallint[]';
		const sql = `SELECT CASE WHEN ${common}
			THEN NULL ELSE (${bounded}) END AS measured, (${common}) AS known
			FROM pg_catalog.pg_stats s
			WHERE s.schemaname = (SELECT n.nspname FROM pg_catalog.pg_namespace n JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid
				WHERE c.oid='post_search_jp_chars'::regclass)
			AND s.tablename='post_search_jp_chars' AND s.attname='chars' AND NOT s.inherited`;
		const { rows } = await client.query(sql, [...lookup.values, tokens]);
		let count = rows[0]?.measured;
		if (tokens.length === 2 && rows[0]?.known === true) {
			// 統計にある2字は共起が密な場合も多い。新しい確認だけ短い予算にし、
			// 従来の希少文字の確認予算には影響させない。
			await client.query("SET LOCAL statement_timeout = '40ms'");
			const checked = await client.query(bounded, lookup.values);
			count = checked.rows[0]?.measured;
			await client.query(`SET LOCAL statement_timeout = '${SPACED_FIRST_TIMEOUT_MS}ms'`);
		}
		if (Number.isInteger(count) && count >= 0) {
			probe.measuredJpRows = count;
			probe.expiresAt = Math.min(probe.expiresAt, Date.now() + 30000);
		}
		probe.jpCountChecked = true;
	},

	// 候補が少ない初回は短語索引だけで完了できる。0件も結果として扱う。
	async _tryPreferredSpacedSearch(candidate, orderedSql, orderedValues, { sparseOnly = false, probeOnly = false } = {}) {
		const { sql, values } = candidate;
		const sparseProbe = candidate.sparseProbe;
		const exactJp = Boolean(sparseProbe.exactSearch);
		const sparseMode = exactJp ? 'jp-exact' : 'spaced';
		const key = bitmapProbeKey(exactJp ? 'jp-char-selectivity' : 'spaced-selectivity', sparseProbe.sql, sparseProbe.values);
		const cached = this._searchBitmapProbeCache?.get(key);
		if (cached?.expiresAt > Date.now()) {
			const selected = preferredSpacedPlan(cached, exactJp);
			if (sparseOnly && (selected !== sparseMode || cached.retryAfter > Date.now())) return null;
			if (selected !== 'spaced' && selected !== 'jp-exact') return selected ? { mode: selected } : null;
			if (probeOnly) return { mode: selected, probeKey: key };
		}
		let mode = null;
		let checkingCount = false;
		try {
			return await this._withTransaction(async (client) => {
				await client.query(
					`SET LOCAL enable_indexscan = off; SET LOCAL enable_seqscan = off; SET LOCAL max_parallel_workers_per_gather = 0; SET LOCAL statement_timeout = '${SPACED_FIRST_TIMEOUT_MS}ms'`,
				);
				const probe = await this._probeSearchBitmapPlan(
					(text, params) => client.query(text, params), key, sparseProbe.sql, sparseProbe.values,
				);
				if (exactJp) {
					checkingCount = true;
					await this._checkUnlistedJpEstimate(client, probe, sparseProbe);
					checkingCount = false;
				}
				mode = preferredSpacedPlan(probe, exactJp);
				if (!mode || (sparseOnly && mode !== sparseMode)) return null;
				if (probeOnly) return { mode, probeKey: key };
				if (mode === 'ordered-dense-spaced') {
					await client.query("SET LOCAL enable_indexscan = on; SET LOCAL enable_bitmapscan = off; SET LOCAL statement_timeout = '10000ms'");
					const { rows } = await client.query(orderedSql, orderedValues);
					return { mode, rows };
				}
				if (mode === 'jp-exact') {
					// 狭い索引で候補IDを確定してから投稿本体の主キーを参照する。
					await client.query(`SET LOCAL enable_indexscan = on; SET LOCAL enable_bitmapscan = on; SET LOCAL statement_timeout = '${JP_EXACT_SEARCH_TIMEOUT_MS}ms'`);
					const { rows } = await client.query(sparseProbe.exactSearch.sql, sparseProbe.exactSearch.values);
					return { mode, rows };
				}
				const { rows } = await client.query(sql, values);
				return { mode, rows };
			});
		} catch (error) {
			// カタログの読取り権限や計測予算がない場合、元の密判定を使う。
			if (checkingCount && ['42501', '57014'].includes(error?.code)) {
				return sparseOnly ? null : { mode: 'ordered-dense-spaced' };
			}
			// 疎候補を確認できなければ元の選択に戻す。
			// 確定した希少候補の実行が時間切れなら全件再走査を開始しない。
			if (sparseOnly && mode !== sparseMode) return null;
			if (sparseOnly && !exactJp && error?.code === '57014') {
				const failed = this._searchBitmapProbeCache?.get(key);
				if (failed) failed.retryAfter = Date.now() + 60000;
				return null;
			}
			if (exactJp && error?.code === '57014') throw error;
			// プランの見積が外れた場合は、同じ検索文を続けて再実行しない。
			if (mode && error?.code === '57014') return { mode, timedOut: true };
			return null;
		}
	},

	// 検索の関連語展開に使うタグ共起。直近のポストのタグから作り、短時間は再利用する。
	async _getTagRelations() {
		if (!this._tagRelationsCache) this._tagRelationsCache = new TagRelationsCache();
		return this._tagRelationsCache.get(async () => {
			const { rows } = await this.pool.query(
				`SELECT tags FROM posts WHERE group_id IS NULL AND tags IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT ${RELATIONS_CORPUS_LIMIT}`,
			);
			return rows.map((row) => (Array.isArray(row.tags) ? row.tags : parseJsonSafe(row.tags, [])));
		});
	},

	async _searchRelatedWords(query) {
		if ((normalizeWordKey(query)?.length || 0) < 2) return [];
		return findRelatedWords(await this._getTagRelations(), query);
	},

	// 詳細検索は条件の組み合わせで、順序走査も候補確認も全件走査に化ける
	// ことがある。位置判定の順序走査と候補確認型を競走させ、先に終わった
	// 方を採用する。順序走査を先に始め、すぐ終わる場合は候補確認を
	// 始めない。どちらも制限時間を超えたら従来の再実行に落とす。
	// 採用結果は条件と取得の深さの区分でしばらく再利用し、ページごとに
	// 競走を繰り返さない。
	async _runAdvancedSearchQuery(sql, values, orderedSql = null, orderedValues = null, planKey = null, depth = 0) {
		return this._withSearchSlot(() => this._runAdvancedSearchQueryUnlocked(sql, values, orderedSql, orderedValues, planKey, depth));
	},

	async _runAdvancedSearchQueryUnlocked(sql, values, orderedSql = null, orderedValues = null, planKey = null, depth = 0) {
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
	},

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
	},

	// 複数のプランを実行し、先に終わった結果を返す。early のプランを先に
	// 始め、残りは startDelayMs だけ遅らせて始める。先に始めたプランが失敗したら
	// 残りをすぐ始める。負けた方は接続を保持したまま打ち切りを送るため、
	// 打ち切りが別のクエリに当たることはない。
	async _raceSearchPlans(specs, earlyDelayMs = 8, deadline = null) {
		const connect = async () => {
			if (!deadline) return this.pool.connect();
			let expired = false;
			let timer;
			const wait = remainingSearchMs(deadline);
			// pg.Pool cannot remove an individual pending connect. Keep late,
			// cancelled waiters bounded until the pool actually settles them.
			if ((this._searchPendingConnections || 0) >= this._searchConcurrencyLimit() * 2) {
				throw searchDeadlineError();
			}
			this._searchPendingConnections = (this._searchPendingConnections || 0) + 1;
			const pending = Promise.resolve().then(() => this.pool.connect()).then(client => {
				if (expired) { client.release(); throw searchDeadlineError(); }
				return client;
			}).finally(() => {
				this._searchPendingConnections--;
			});
			try {
				return await Promise.race([pending, new Promise((_, reject) => {
					timer = setTimeout(() => { expired = true; reject(searchDeadlineError()); }, wait);
				})]);
			} finally { clearTimeout(timer); }
		};
		const deadlineSettings = (settings) => {
			if (!deadline || !settings) return settings;
			return settings.replace(/statement_timeout = '(\d+)ms'/g,
				(_, ms) => `statement_timeout = '${Math.min(Number(ms), remainingSearchMs(deadline))}ms'`);
		};
		const run = (spec) => (async () => {
			const { client, settings } = spec;
			// 取消が文の間に届いた場合も、次の文を開始しない。
			const checkActive = () => {
				if (spec.abandoned || spec.budgetCancelled || (deadline && deadline <= Date.now())) {
					throw Object.assign(new Error('search plan cancelled'), { code: '57014' });
				}
			};
			try {
				if (settings) await client.query(deadlineSettings(settings));
				checkActive();
				if (spec.requireBitmap || spec.requireSpacedBitmap || spec.requireJpBitmap) {
					// 候補を索引で引く形にならない場合は実行しない。
					// EXPLAIN の結果は条件ごとにキャッシュして再実行しない。
					const probeKey = bitmapProbeKey(spec.mode, spec.sql, spec.values);
					const query = (text, params) => client.query(text, params);
					const probe = spec.maxTrigramRows || spec.requireSpacedBitmap || spec.requireJpBitmap
						? await this._probeSearchBitmapPlan(query, probeKey, spec.sql, spec.values)
						: null;
					const usesBitmap = spec.requireSpacedBitmap ? Number.isFinite(probe?.spacedIndexRows)
						: spec.requireJpBitmap ? Boolean(probe?.usesJpBitmap)
						: probe ? probe.usesBitmap : await this._probePlanUsesBitmap(query, probeKey, spec.sql, spec.values);
					checkActive();
					// A very large suffix candidate is not a useful trial: the full
					// term is more selective. Skip only the heuristic plan, never
					// the exact search. Estimates can be unknown; then race normally.
					if (probe && probe.trigramIndexRows > spec.maxTrigramRows) {
						throw Object.assign(new Error('suffix candidate estimated dense'), { planSkipped: true });
					}
					if (!usesBitmap) {
						const skipped = new Error('candidate plan does not use an index');
						skipped.planSkipped = true;
						throw skipped;
					}
				}
				if (deadline) {
					const budget = Math.min(spec.queryBudgetMs || Infinity, remainingSearchMs(deadline));
					await client.query(`SET LOCAL statement_timeout = '${budget}ms'`);
					checkActive();
				}
				const { rows } = await client.query(spec.sql, spec.values);
				if (settings) await client.query('COMMIT');
				return { mode: spec.mode, rows };
			} catch (error) {
				if (settings) {
					try {
						await client.query('ROLLBACK');
					} catch (_) {
						spec.rollbackFailed = true;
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
			consumed: false,
			abandoned: false,
			timer: null,
			startDelayMs: spec.startDelayMs ?? (spec.early ? 0 : earlyDelayMs),
		}));
		const cancelAttempt = (attempt) => {
			if (attempt.cancelPromise) return attempt.cancelPromise;
			const target = attempt.client;
			if (!target?.processID || attempt.done) return Promise.resolve();
			attempt.cancelPromise = (async () => {
				let connection;
				try {
					connection = await connect();
					// 接続待ちの間に対象が終了していれば、再利用済みのPIDへ取消を送らない。
					if (attempt.done || attempt.client !== target) return;
					attempt.cancelSent = true;
					await connection.query('SELECT pg_cancel_backend($1)', [target.processID]);
				} catch (_) {
					if (attempt.cancelSent) attempt.cancelFailed = true;
				} finally {
					connection?.release(attempt.cancelFailed ? true : undefined);
				}
			})();
			return attempt.cancelPromise;
		};
		const releaseAttempt = async (attempt) => {
			// 送信前なら接続を返せる。送信済みの取消だけは完了後に対象接続を解放する。
			if (attempt.cancelSent) await attempt.cancelPromise;
			const client = attempt.client;
			attempt.client = null;
			client?.release(attempt.cancelFailed || attempt.rollbackFailed ? true : undefined);
		};
		const abandonAttempt = async (attempt) => {
			clearTimeout(attempt.timer);
			clearTimeout(attempt.cancelTimer);
			if (!attempt.started || attempt.done) {
				attempt.done = true;
				await releaseAttempt(attempt);
				return;
			}
			attempt.abandoned = true;
			(async () => {
				const cancellation = cancelAttempt(attempt);
				await attempt.settled;
				await releaseAttempt(attempt);
				await cancellation;
			})().catch(() => {});
		};
		const startAttempt = (attempt) => {
			if (attempt.started || attempt.done) return;
			attempt.started = true;
			if (attempt.timer) clearTimeout(attempt.timer);
			attempt.promise = (async () => {
				try {
					attempt.client = await connect();
				} catch (cause) {
					throw Object.assign(new Error('search plan could not connect', { cause }), {connectFailed: true});
				}
				if (attempt.abandoned) return { mode: attempt.mode, rows: [] };
				if (attempt.cancelAfterMs > 0) {
					attempt.cancelTimer = setTimeout(() => {
						attempt.budgetCancelled = true;
						void cancelAttempt(attempt);
					}, attempt.cancelAfterMs);
				}
				return run(attempt);
			})();
			attempt.settled = attempt.promise.then(
				(result) => { attempt.done = true; if (attempt.cancelTimer) clearTimeout(attempt.cancelTimer); return { ok: true, mode: attempt.mode, rows: result.rows }; },
				(error) => { attempt.done = true; if (attempt.cancelTimer) clearTimeout(attempt.cancelTimer); return { ok: false, mode: attempt.mode, error, budgetCancelled: Boolean(attempt.budgetCancelled), skipped: Boolean(error?.planSkipped) }; },
			);
		};
		const releaseAll = async () => {
			for (const attempt of attempts) {
				if (attempt.timer) clearTimeout(attempt.timer);
				if (attempt.cancelTimer) clearTimeout(attempt.cancelTimer);
			}
			await Promise.all(attempts.map(releaseAttempt));
		};
		const ready = attempt => !attempt.afterFailure || attempts.some(prior => prior.mode === attempt.afterFailure && prior.failed);
		const raceStartedAt = Date.now();
		for (const attempt of attempts) {
			if (!ready(attempt)) continue;
			if (attempt.startDelayMs <= 0) startAttempt(attempt);
			else attempt.timer = setTimeout(() => startAttempt(attempt), attempt.startDelayMs);
		}
		let first = null;
		const failures = [];
		while (!first) {
			const pending = attempts.filter((attempt) => attempt.started && !attempt.consumed);
			const waiting = attempts.filter((attempt) => !attempt.started && !attempt.done && ready(attempt));
			if (pending.length === 0 && waiting.length === 0) break;
			if (deadline && deadline <= Date.now()) {
				await Promise.all(attempts.map(abandonAttempt));
				throw searchDeadlineError();
			}
			const racers = pending.map((attempt) => attempt.settled);
			let timer = null;
			if (waiting.length > 0 || deadline) {
				const nextDelay = Math.max(0, Math.min(
					waiting.length ? Math.min(...waiting.map((attempt) => attempt.startDelayMs)) - (Date.now() - raceStartedAt) : Infinity,
					deadline ? deadline - Date.now() : Infinity,
				));
				racers.push(new Promise((resolve) => {
					timer = setTimeout(() => resolve(null), nextDelay);
				}));
			}
			const settled = await Promise.race(racers);
			if (timer) clearTimeout(timer);
			if (!settled) continue;
			const finished = attempts.find(attempt => attempt.mode === settled.mode);
			finished.consumed = true;
			if (settled.ok) {
				first = settled;
			} else {
				await releaseAttempt(finished);
				failures.push(settled);
				finished.failed = true;
				for (const attempt of attempts) {
					if (!attempt.started && !attempt.done && ready(attempt)) startAttempt(attempt);
				}
			}
		}
		if (!first) {
			await releaseAll();
			const error = new Error('all search plans failed');
			error.failures = failures;
			error.connectFailed = failures.some(failure => failure.error?.connectFailed);
			throw error;
		}
		const winner = attempts.find((attempt) => attempt.mode === first.mode);
		// 他のプランが予算で打ち切られたか、まだ終わっていない場合は、
		// 勝敗が確定していない。候補確認が冷えていただけの可能性が
		// あるため、採用結果の再利用は短時間に限る。
		const inconclusive = attempts.some((attempt) => attempt.mode !== first.mode
			&& (attempt.budgetCancelled || (attempt.started && !attempt.done)));
		await releaseAttempt(winner);
		await Promise.all(attempts.filter(attempt => attempt.mode !== first.mode).map(abandonAttempt));
		return { ...first, inconclusive };
	},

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
	async _runSimpleSearchQuery(sql, values, orderedSql = sql, orderedValues = values, candidate = null, planKey = null, depth = 0, deadline = null) {
		const interactive = deadline && candidate?.exact && !candidate.leadingSymbolProbe;
		return this._withSearchSlot(() => interactive
			? this._runInteractiveTrigramSearch(orderedSql, orderedValues, candidate, planKey, deadline)
			: this._runSimpleSearchQueryUnlocked(sql, values, orderedSql, orderedValues, candidate, planKey, depth),
		interactive ? deadline : null);
	},

	// A suffix candidate can contain many rows even when the complete word is rare.
	// If its small test budget is exhausted, start the complete indexed condition
	// in its vacated slot instead of waiting for a long ordered scan to time out.
	// Cached plans are hints, not permission to run a stale plan for ten seconds.
	async _runInteractiveTrigramSearch(orderedSql, orderedValues, candidate, key, deadline) {
		remainingSearchMs(deadline);
		const cache = this._simpleSearchPlanCache || (this._simpleSearchPlanCache = new Map());
		const stored = cache.get(key);
		const preferred = stored?.expiresAt > Date.now() ? stored.mode : null;
		const exactFirst = preferred === 'plain';
		const ordered = {
			mode: 'ordered', sql: orderedSql, values: orderedValues, early: !exactFirst,
			startDelayMs: exactFirst || preferred === 'substring' ? 8 : 0,
			settings: `BEGIN; SET LOCAL enable_bitmapscan = off; SET LOCAL enable_seqscan = off; SET LOCAL statement_timeout = '${INTERACTIVE_SEARCH_BUDGET_MS}ms'`,
		};
		const suffix = {
			mode: 'substring', sql: candidate.sql, values: candidate.values, early: !exactFirst,
			requireBitmap: true, queryBudgetMs: INTERACTIVE_TRIGRAM_SUFFIX_MS,
			maxTrigramRows: INTERACTIVE_TRIGRAM_SUFFIX_MAX_ESTIMATE,
			startDelayMs: preferred === 'ordered' ? INTERACTIVE_TRIGRAM_CACHED_ORDERED_HEADSTART_MS : 0,
			settings: `BEGIN; SET LOCAL enable_indexscan = off; SET LOCAL enable_seqscan = off; SET LOCAL statement_timeout = '${INTERACTIVE_TRIGRAM_SUFFIX_MS}ms'`,
			...(exactFirst ? { afterFailure: 'plain' } : {}),
		};
		// The complete ILIKE predicate is itself exact. Keep the planner free to use
		// the normal trigram plan (including a plain index scan of necessary rows).
		const exact = {
			mode: 'plain', sql: candidate.exact.sql, values: candidate.exact.values,
			early: exactFirst, startDelayMs: 0,
			settings: `BEGIN; SET LOCAL statement_timeout = '${INTERACTIVE_SEARCH_BUDGET_MS}ms'`,
			...(!exactFirst ? { afterFailure: 'substring' } : {}),
		};
		try {
			const winner = await this._raceSearchPlans([ordered, suffix, exact], 8, deadline);
			if (cache.size >= 512) cache.clear();
			cache.set(key, { mode: winner.mode, expiresAt: Date.now() + (winner.inconclusive ? 60000 : 600000) });
			return winner.rows;
		} catch (error) {
			cache.delete(key);
			const failures = error?.failures || [];
			const terminal = failures.find(entry => !entry.skipped && entry.error?.code !== '57014' && !entry.error?.connectFailed);
			if (terminal) throw terminal.error;
			if (error?.code === '57014' || failures.length) throw searchDeadlineError();
			throw error;
		}
	},

	async _runSimpleSearchQueryUnlocked(sql, values, orderedSql = sql, orderedValues = values, candidate = null, planKey = null, depth = 0) {
		if (!this._simpleSearchPlanCache) this._simpleSearchPlanCache = new Map();
		const key = planKey || `${sql}\n${values.join('\n')}`;
		let cached = this._simpleSearchPlanCache.get(key);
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
		if (candidate?.leadingSymbolProbe) {
			const preferred = await this._tryPreferredSpacedSearch(candidate.leadingSymbolProbe, orderedSql, orderedValues, { sparseOnly: true, probeOnly: true });
			if (preferred?.mode === 'spaced') {
				return this._raceSimpleSearchPlans(sql, values, orderedSql, orderedValues, candidate, remember, runPlain, runOrdered, depth,
					{ candidate: candidate.leadingSymbolProbe, probeKey: preferred.probeKey });
			}
		}
		// 2字は両字共起が多くても隣接する語が少ない場合がある。文字集合で
		// 希少と判定できた場合だけこの索引を採用し、それ以外は従来の候補/順序選択を保つ。
		if (candidate?.jpPairProbe) {
			const preferred = await this._tryPreferredSpacedSearch(
				{ ...candidate, sparseProbe: candidate.jpPairProbe }, orderedSql, orderedValues, { sparseOnly: true },
			);
			if (preferred?.rows) {
				remember('jp-exact', JP_EXACT_SEARCH_TIMEOUT_MS);
				return preferred.rows;
			}
			if (cached?.mode === 'jp-exact') {
				this._simpleSearchPlanCache.delete(key);
				cached = null;
			}
		}
		if (candidate?.sparseProbe && (candidate.sparseProbe.exactSearch || !(cached?.mode === 'spaced' && cached.expiresAt > Date.now()))) {
			let preferred;
			if (cached?.mode === 'ordered-dense-spaced' && cached.expiresAt > Date.now()) {
				preferred = { mode: cached.mode };
			} else {
				preferred = await this._tryPreferredSpacedSearch(candidate, orderedSql, orderedValues);
			}
			if (preferred?.rows) {
				remember(preferred.mode, preferred.mode === 'jp-exact' ? JP_EXACT_SEARCH_TIMEOUT_MS : preferred.mode === 'spaced' ? SPACED_FIRST_TIMEOUT_MS : 10000);
				return preferred.rows;
			}
			if (preferred?.mode === 'ordered-dense-spaced') {
				if (!preferred.timedOut) {
					try {
						const rows = await runOrdered(10000);
						remember(preferred.mode, 10000);
						return rows;
					} catch (error) {
						if (candidate.sparseProbe.exactSearch || error?.code !== '57014') throw error;
					}
				}
				this._simpleSearchPlanCache.delete(key);
				return runFinal(() => runCandidate(SPACED_FIRST_TIMEOUT_MS), () => runOrdered(30000));
			}
			if (preferred?.timedOut) {
				this._simpleSearchPlanCache.delete(key);
				return runOrdered(30000);
			}
		}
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
		let usesBitmap = true;
		try {
			usesBitmap = await this._probePlanUsesBitmap(
				(text, params) => this.pool.query(text, params),
				`plain\n${sql}\n${values.join('\n')}`,
				sql, values,
			);
		} catch (_) {
			return runFinal(runPlain, () => runOrdered(10000));
		}
		if (!usesBitmap) {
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
	},

	async _raceSimpleSearchPlans(sql, values, orderedSql, orderedValues, candidate, remember, runPlain, runOrdered, depth = 0, leadingSymbol = null) {
		// 候補確認は、候補が多い語では確認自体が重く制限時間を超える。
		// その場合に順序走査まで止めると、残りのプランが終わるのを
		// 待つか順序走査をやり直すことになる。順序走査は予算で止めず
		// 最後まで走らせ、試行として打ち切るのは候補確認だけにする。
		// 疎の見積が古くても密な候補だけを待たないよう、順序走査を遅れて開始する。
		const raceCandidate = leadingSymbol?.candidate || candidate;
		const raceMode = leadingSymbol ? 'leading-symbol' : raceCandidate?.mode;
		const coolSymbol = () => {
			if (!leadingSymbol) return;
			const probe = this._searchBitmapProbeCache?.get(leadingSymbol.probeKey);
			if (probe) probe.retryAfter = Date.now() + 60000;
		};
		const specs = [
			{
				mode: 'ordered', sql: orderedSql, values: orderedValues, early: !leadingSymbol,
				cancelAfterMs: 0,
				settings: "BEGIN; SET LOCAL enable_bitmapscan = off; SET LOCAL enable_seqscan = off; SET LOCAL statement_timeout = '10000ms'",
			},
		];
		// 競走は最大2本（順序走査＋候補確認、候補が無ければ順序走査＋通常プラン）。
		// 3本以上を同時に走らせると検索の集中時にプールの接続を奪い合うため、
		// 通常プランは競走から外し、候補確認が使えない・時間切れのときだけ使う。
		if (raceCandidate) {
			specs.push({
				mode: raceMode, sql: raceCandidate.sql, values: raceCandidate.values,
				early: Boolean(leadingSymbol),
				// 索引で候補を引けない場合は候補確認を競走に加えない。
				requireBitmap: !leadingSymbol,
				// 部分文字列の候補が膨らむ語では、候補確認自体が他の
				// プランを遅くするため、予算内に終わらなければ止める。
				// 深い取得では順序走査自体が長くなるため、部分文字列の
				// 候補確認には深さに応じた予算を与える。文字間に 0 を
				// 挟んだ候補確認は、一致が多い語では確認自体が桁違いに
				// 重く、深い取得でも短時間の試行に限る。
				cancelAfterMs: leadingSymbol ? 0 : raceCandidate.mode === 'substring'
					? (depth > 3000 ? 700 : depth > 100 ? 160 : 120)
					: (depth > 100 ? 160 : 120),
				startDelayMs: leadingSymbol || (raceCandidate.mode === 'substring' && depth <= 100) ? 0 : 8,
				settings: leadingSymbol
					? "BEGIN; SET LOCAL enable_indexscan = off; SET LOCAL enable_seqscan = off; SET LOCAL max_parallel_workers_per_gather = 0; SET LOCAL statement_timeout = '1000ms'"
					: "BEGIN; SET LOCAL enable_indexscan = off; SET LOCAL enable_seqscan = off; SET LOCAL statement_timeout = '1000ms'",
			});
		} else {
			specs.push({
				mode: 'plain', sql, values, early: false,
				settings: "BEGIN; SET LOCAL statement_timeout = '1000ms'",
				startDelayMs: 8,
			});
		}
		try {
			const winner = await this._raceSearchPlans(specs);
			if (leadingSymbol) {
				if (winner.mode === 'ordered') {
					coolSymbol();
					remember('ordered', 10000, 60000);
				}
				return winner.rows;
			}
			remember(
				winner.mode,
				winner.mode === 'plain' ? 250 : winner.mode === 'ordered' ? 10000 : 1000,
				winner.inconclusive && winner.mode === 'ordered' ? 60000 : 600000,
			);
			return winner.rows;
		} catch (error) {
			coolSymbol();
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
			const candidateFailure = failures.find((failure) => failure.mode === raceMode);
			if (candidateFailure && (candidateFailure.skipped || candidateFailure.error?.code === '42883')) {
				// 候補確認が索引を使えない・関数が無い環境では、通常プランを
				// 本来の上限で試してから順序走査へ落とす。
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
	},

	// 投稿ごとに users を引かず、各語に一致する公開プロフィールを一度に解決する。
	async resolvePostSearchAuthors(tokens) {
		const terms = new Map();
		for (const token of tokens) {
			if (!['text', 'me', 'from'].includes(token.type)) continue;
			const word = token.type === 'from' ? token.value.replace(/^@/, '') : token.value;
			if (!word) continue;
			const key = token.type + ':' + word;
			if (!terms.has(key)) terms.set(key, { type: token.type, word, tokens: [] });
			terms.get(key).tokens.push(token);
		}
		if (!terms.size) return;
		const values = [];
		const matches = [...terms.values()].map(({ type, word }) => {
			const fields = type === 'me' ? ['bio'] : type === 'from' ? ['name', 'handle_id'] : ['name', 'handle_id', 'bio'];
			const index = values.push(`%${escapeLikePattern(word)}%`);
			const match = fields.map(field => `${field} ILIKE $${index}`).join(' OR ');
			if (!jpSearchTokens(word)) return match;
			const chars = values.push([...new Set(word)]);
			return `(string_to_array(COALESCE(name, '') || COALESCE(handle_id, '') || COALESCE(bio, ''), NULL)
				@> $${chars}::text[] AND (${match}))`;
		});
		const columns = matches.map((match, i) =>
			`array_agg(id)${matches.length === 1 ? '' : ` FILTER (WHERE ${match})`} AS term${i}`);
		const { rows } = await this.pool.query(
			`SELECT ${columns.join(', ')} FROM users
			 WHERE shadow IS NOT TRUE AND COALESCE("freeze", '') = '' AND (${matches.join(' OR ')})`, values,
		);
		let i = 0;
		for (const term of terms.values()) {
			const ids = (rows[0][`term${i++}`] || []).map(Number);
			if (ids.length) for (const token of term.tokens) token.authorIds = ids;
		}
	},

	async orderedSearchWindow(options, { visibilityOnly = false } = {}) {
		const includePosts = options.includePosts && (!options.query || options.filters || options.phase === 'direct');
		const narrow = visibilityOnly && options.profileReaction && !options.query && !options.filters;
		const { sql, values } = orderedSearchSql(options, 'postgres', (params) => this._viewerPostExclusionSql(
			'p', params, options.viewerId, { block: true, locked: true, scheduled: true, groupMember: true },
		), { postColumns: narrow ? PROFILE_VISIBILITY_COLUMNS : includePosts ? postRowColumns('p') : null });
		const { rows } = await this.pool.query(sql, values).catch(error => { throw asSearchBusy(error); });
		const needsRelated = options.query && (!options.filters || options.filters.advanced === false) && options.phase !== 'direct';
		const related = needsRelated ? await this._searchRelatedWords(options.query) : [];
		const window = classifySearchWindow(rows, options, related);
		if (includePosts) {
			const matchingRows = rows.filter((_, index) => window.points[index]?.match);
			if (narrow) window.visibilityOnly = true;
			else await this._applyPostBodyArchive(matchingRows);
			window.posts = matchingRows.map(normalizePostRow);
		}
		return window;
	},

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

		const authorIds = options.searchFilters?.advanced === false ? options.searchFilters.tokens[0]?.authorIds : null;
		if (!options.searchFilters || authorIds?.length) {
			// カーソル文字列側にだけ残る段（関連語の段）を取り戻す。
			const rawCursor = typeof options?.cursor === 'string' && options.cursor.trim()
				? decodePostCursor(options.cursor.trim())
				: null;
			const cursorTier = rawCursor && Number.isInteger(rawCursor.position) ? rawCursor.position : null;
			try {
				if (authorIds?.length) {
					const result = await this._searchSimplePostIdsUncached(q, {
						normalizedLimit, normalizedOffset, normalizedBeforeId, decodedCursor, cursorTier, viewerId, authorIds,
						searchStartedAt: Number.isFinite(options.searchStartedAt) ? options.searchStartedAt : null,
					});
					return sliceSimpleSearchResult(result, normalizedLimit);
				}
				return await this._searchSimplePostIds(q, {
					normalizedLimit, normalizedOffset, normalizedBeforeId, decodedCursor, cursorTier, viewerId,
					searchStartedAt: Number.isFinite(options.searchStartedAt) ? options.searchStartedAt : null,
				});
			} catch (error) {
				throw asSearchBusy(error);
			}
		}

		const shortWords = shortConjunctionWords(options.searchFilters);
		const shortDeadline = shortWords && normalizedOffset + normalizedLimit <= 100
			? Math.min(Date.now(), Number.isFinite(options.searchStartedAt) ? options.searchStartedAt : Infinity) + INTERACTIVE_SEARCH_BUDGET_MS
			: null;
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
			if (shortDeadline && textForm === 'position') {
				const tail = `LIMIT $${limitIdx}${offsetSql}`;
				const indexed = this._buildShortConjunctionCandidates(shortWords, clauses, values, tail, viewerId);
				// For conjunctions of text tokens the position form uses only the
				// two generated covering columns, even for escaped ASCII symbols.
				const sql = this._simpleOrderedSearchSql(clauses, values, tail, viewerId, []);
				return { sql, values, indexed };
			}
			const viewerClause = this._viewerPostExclusionSql('', values, viewerId,
				PUBLIC_SEARCH_ACL);
			if (viewerClause) clauses.push(viewerClause);
			return {
				sql: `SELECT id, created_at, created_at::text AS window_at FROM posts WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${limitIdx}${offsetSql}`,
				values,
			};
		};
		const candidate = shortDeadline ? null : buildAdvanced('pattern');
		const ordered = buildAdvanced('position');
		const planKey = `advanced\n${searchPlanTokens(options.searchFilters)}\n${searchDepthBucket(normalizedOffset + normalizedLimit)}`;
		let rows;
		try {
			rows = shortDeadline
				? await this._withSearchSlot(() => this._runShortConjunctionSearch(ordered, planKey, shortDeadline), shortDeadline)
				: await this._runAdvancedSearchQuery(candidate.sql, candidate.values, ordered.sql, ordered.values, planKey, normalizedOffset + normalizedLimit);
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
			...(hasMore && lastRow?.window_at ? { next_window_key: searchWindowKey(lastRow) } : {}),
			next_cursor: hasMore && lastRow
				? (encodePostCursor({ id: Number(lastRow.id), created_at: lastRow.created_at }) || ids[ids.length - 1])
				: null,
		};
	},


	// 既存の順序索引で本文とタグを先に照合し、候補になった行だけ投稿本体で閲覧条件を判定する。
	// LIMIT/OFFSET は閲覧条件の後に置き、候補と確認は同じ文で処理する。
	_simpleInteractiveExactCandidate(clauses, values, tail, viewerId) {
		const exactValues = [...values];
		const exactClauses = [...clauses];
		const acl = this._viewerPostExclusionSql('', exactValues, viewerId, SUBSTRING_PUBLIC_SEARCH_ACL);
		if (acl) exactClauses.push(acl);
		return {
			sql: `SELECT id, created_at, created_at::text AS window_at FROM posts WHERE ${exactClauses.join(' AND ')} ORDER BY created_at DESC, id DESC ${tail}`,
			values: exactValues,
		};
	},

	_simpleOrderedSearchSql(clauses, values, tail, viewerId, words) {
		const covered = words.every((word) => simpleOrderedTagColumn(word) === 'tags_search_text_lower');
		const acl = this._viewerPostExclusionSql(covered ? 'candidate_post' : '', values, viewerId,
			covered ? SPLIT_PUBLIC_SEARCH_ACL : PUBLIC_SEARCH_ACL);
		const filters = clauses.join(' AND ');
		if (!acl || !covered) {
			return `SELECT id, created_at, created_at::text AS window_at FROM posts WHERE ${filters}${acl ? ' AND ' + acl : ''} ORDER BY created_at DESC, id DESC ${tail}`;
		}
		return `SELECT matched.id, matched.created_at, matched.created_at::text AS window_at
			FROM (
				SELECT id, created_at FROM posts AS candidate_post WHERE ${filters} AND ${acl.covering}
				ORDER BY created_at DESC, id DESC OFFSET 0
			) matched
			CROSS JOIN LATERAL (
				SELECT 1 FROM posts AS visible_post WHERE visible_post.id = matched.id AND ${acl.requiresHeap}
				OFFSET 0
			) visible
			ORDER BY matched.created_at DESC, matched.id DESC ${tail}`;
	},

	// For two positive short terms in AND, first intersect the necessary index
	// conditions. The exact predicate still rechecks each term independently,
	// including matches across body and tags. Never apply LIMIT before ACL.
	_buildShortConjunctionCandidates(words, clauses, orderedValues, tail, viewerId) {
		const build = (lookup, lookupValues, alias) => {
			const values = [...lookupValues, ...orderedValues];
			const shift = sql => sql.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + lookupValues.length}`);
			const exact = [`posts.id = ${alias}.post_id`, ...clauses.map(shift)];
			const acl = this._viewerPostExclusionSql('', values, viewerId, SUBSTRING_PUBLIC_SEARCH_ACL);
			if (acl) exact.push(acl);
			return {
				sql: `WITH ${alias} AS MATERIALIZED (${lookup})
					SELECT matched.id, matched.created_at, matched.created_at::text AS window_at FROM ${alias}
					CROSS JOIN LATERAL (
						SELECT id, created_at FROM posts WHERE ${exact.join(' AND ')} OFFSET 0
					) matched ORDER BY matched.created_at DESC, matched.id DESC ${shift(tail)}`,
				values,
			};
		};
		const spacedValues = [];
		const spacedConjunction = words.map(word => spacedLikeClause('', spacedSearchPatterns(word), spacedValues));
		const spaced = build(`SELECT id AS post_id FROM posts WHERE group_id IS NULL AND ${spacedConjunction.join(' AND ')}`, spacedValues, 'text_matches');
		const wordsChars = words.map(jpSearchTokens);
		// Both terms must be present. Union their required characters into one
		// containment lookup (not two independent OR candidates). Position is
		// checked again on the post: this is not phrase or fuzzy expansion.
		const jp = wordsChars.every(Boolean)
			? build('SELECT post_id FROM post_search_jp_chars WHERE chars @> $1::smallint[]',
				[[...new Set(wordsChars.flat())].sort((a, b) => a - b)], 'jp_matches')
			: null;
		return { spaced, jp, singleCharacters: words.every(word => [...word].length === 1) };
	},

	async _runShortConjunctionSearch(ordered, planKey, deadline) {
		remainingSearchMs(deadline);
		const cache = this._advancedSearchPlanCache || (this._advancedSearchPlanCache = new Map());
		const key = `short-conjunction\n${planKey}`;
		const stored = cache.get(key);
		const preferred = stored?.expiresAt > Date.now() ? stored.mode : null;
		const indexed = ordered.indexed;
		// Character-set lookup is highly selective for single-character
		// conjunctions. Multi-character words also require adjacency; test
		// the spaced index first unless this exact request already favored JP.
		const firstMode = indexed.jp && (preferred === 'short-jp'
			|| (preferred !== 'short-spaced' && indexed.singleCharacters)) ? 'short-jp' : 'short-spaced';
		const secondMode = indexed.jp ? (firstMode === 'short-jp' ? 'short-spaced' : 'short-jp') : null;
		const indexSpec = (mode, first) => ({
			mode, ...(mode === 'short-jp' ? indexed.jp : indexed.spaced),
			early: first,
			startDelayMs: first && preferred === 'short-ordered' ? 30 : 0,
			...(mode === 'short-jp' ? { requireJpBitmap: true } : { requireSpacedBitmap: true }),
			...(first && secondMode ? { queryBudgetMs: SHORT_CONJUNCTION_FIRST_INDEX_BUDGET_MS } : {}),
			...(!first ? { afterFailure: firstMode } : {}),
			// Keep PK index scans enabled for the exact candidate/ACL check.
			settings: `BEGIN; SET LOCAL enable_seqscan = off; SET LOCAL max_parallel_workers_per_gather = 0; SET LOCAL statement_timeout = '${INTERACTIVE_SEARCH_BUDGET_MS}ms'`,
		});
		const specs = [{
			mode: 'short-ordered', sql: ordered.sql, values: ordered.values,
			early: preferred !== firstMode, startDelayMs: preferred === firstMode ? 8 : 0,
			settings: `BEGIN; SET LOCAL enable_bitmapscan = off; SET LOCAL enable_seqscan = off; SET LOCAL max_parallel_workers_per_gather = 0; SET LOCAL statement_timeout = '${INTERACTIVE_SEARCH_BUDGET_MS}ms'`,
		}, indexSpec(firstMode, true)];
		if (secondMode) specs.push(indexSpec(secondMode, false));
		try {
			const winner = await this._raceSearchPlans(specs, 8, deadline);
			if (cache.size >= 512) cache.clear();
			cache.set(key, { mode: winner.mode, expiresAt: Date.now() + (winner.inconclusive ? 60000 : 600000) });
			return winner.rows;
		} catch (error) {
			cache.delete(key);
			const failures = error?.failures || [];
			const terminal = failures.find(entry => !entry.skipped && !['57014', '42883', '42P01'].includes(entry.error?.code) && !entry.error?.connectFailed);
			if (terminal) throw terminal.error;
			if (error?.code === '57014' || failures.length) throw searchDeadlineError();
			throw error;
		}
	},

	// 日本語の短語候補は文字集合で絞り、投稿本体の厳密な一致と閲覧条件で確認する。
	_buildJpExactSearchProbe(words, clauses, orderedValues, tail, viewerId) {
		const tokens = words.map(jpSearchTokens);
		if (!tokens.length || tokens.some(word => word == null)) return null;
		const lookupValues = [];
		const predicates = [];
		for (const word of tokens) {
			const value = word.length > 1 ? word : word[0];
			if (lookupValues.some(existing => JSON.stringify(existing) === JSON.stringify(value))) continue;
			lookupValues.push(value);
			const param = `$${lookupValues.length}`;
			predicates.push(word.length > 1 ? `chars @> ${param}::smallint[]` : `chars @> ARRAY[${param}::smallint]`);
		}
		const lookup = `SELECT post_id FROM post_search_jp_chars WHERE ${predicates.join(' OR ')}`;
		const values = [...lookupValues, ...orderedValues];
		const shift = (sql) => sql.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + lookupValues.length}`);
		const exactClauses = ['posts.id = jp_matches.post_id', ...clauses.map(shift)];
		const acl = this._viewerPostExclusionSql('', values, viewerId, PUBLIC_SEARCH_ACL);
		if (acl) exactClauses.push(acl);
		return {
			sql: lookup,
			values: lookupValues,
			exactSearch: {
				sql: `WITH jp_matches AS MATERIALIZED (${lookup})
					SELECT matched.id, matched.created_at, matched.created_at::text AS window_at FROM jp_matches
					CROSS JOIN LATERAL (
						SELECT id, created_at FROM posts WHERE ${exactClauses.join(' AND ')} OFFSET 0
					) matched
					ORDER BY matched.created_at DESC, matched.id DESC ${shift(tail)}`,
				values,
			},
		};
	},

	// 単純検索の結果は要求された深さだけ取得し、同じ条件の同時取得もまとめる。
	async _searchSimplePostIds(q, options) {
		const cache = this._simpleSearchCache || (this._simpleSearchCache = new MemoryBoundedCache({maxSize: 512, ttlMs: 30000}));
		const { normalizedLimit, normalizedOffset, normalizedBeforeId, decodedCursor, cursorTier, viewerId } = options;
		const key = JSON.stringify([q, normalizedOffset, normalizedBeforeId ?? null,
			decodedCursor ? [decodedCursor.createdAt, decodedCursor.id] : null,
			cursorTier ?? null, viewerId ?? null]);
		const waitDeadline = interactiveSearchDeadline(q, options);
		while (true) {
			const cached = cache.get(key);
			if (cached?.promise) {
				await awaitSearchDeadline(cached.promise, waitDeadline);
				continue;
			}
			if (cached && (cached.limit >= normalizedLimit || cached.result.rows.length <= cached.limit)) {
				return sliceSimpleSearchResult(cached.result, normalizedLimit);
			}
			const entry = { promise: Promise.resolve().then(() => this._searchSimplePostIdsUncached(q, options)) };
			cache.set(key, entry);
			try {
				const result = await entry.promise;
				if (cache.get(key) === entry) cache.set(key, { result, limit: normalizedLimit });
				return sliceSimpleSearchResult(result, normalizedLimit);
			} catch (error) {
				if (cache.get(key) === entry) cache.delete(key);
				throw error;
			}
		}
	},

	async _searchSimplePostIdsUncached(q, { normalizedLimit, normalizedOffset, normalizedBeforeId, decodedCursor, cursorTier, viewerId, authorIds, searchStartedAt = null }) {
		const planDepth = normalizedOffset + normalizedLimit;
		const interactiveDeadline = interactiveSearchDeadline(q, { normalizedLimit, normalizedOffset, searchStartedAt });
		remainingSearchMs(interactiveDeadline);
		const relatedWords = await awaitSearchDeadline(this._searchRelatedWords(q), interactiveDeadline);
		const tiered = relatedWords.length > 0 || cursorTier != null;

		if (!tiered && !authorIds) {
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
			const buildCandidate = (patterns, sparse = false, encodeWindow = false) => {
				const { values: candidateValues, clause: candidateClause } = simpleCandidateText([q], [substring], patterns ? [patterns] : null, false, encodeWindow);
				const patternCount = candidateValues.length;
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
				const candidateViewerClause = this._viewerPostExclusionSql('', candidateValues, viewerId, patterns ? PUBLIC_SEARCH_ACL : SUBSTRING_PUBLIC_SEARCH_ACL);
				if (candidateViewerClause) candidateClauses.push(candidateViewerClause);
				return {
					mode: patterns ? 'spaced' : 'substring',
					sparseProbe: sparse ? sparseTextProbe(candidateClause, candidateValues, patternCount) : null,
					sql: `SELECT id, created_at, created_at::text AS window_at FROM posts WHERE ${candidateClauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${candidateLimitIdx}${offsetSql ? ` OFFSET $${candidateOffsetIdx}` : ''}`,
					values: candidateValues,
					queryIdx,
				};
			};
			let candidate = null;
			if (substring || spacedPatterns) {
				candidate = buildCandidate(spacedPatterns, Boolean(spacedPatterns && !decodedCursor && normalizedBeforeId == null
					&& normalizedOffset === 0 && mayPreferSparseSpacedPlan(q)));
				const symbolPatterns = leadingSymbolWindow(q);
				if (symbolPatterns) candidate.leadingSymbolProbe = buildCandidate(symbolPatterns, true, true);
				// カーソルでも候補索引を利用し、厳密な継続境界を維持する。
				if (candidate.queryIdx === 2 && (candidate.sparseProbe || decodedCursor)) {
					const probe = this._buildJpExactSearchProbe([q], orderedClauses, orderedValues,
						`LIMIT $${limitIdx}${offsetSql}`, viewerId);
					if (probe) {
						if ([...q].length === 1) candidate.sparseProbe = probe;
						else candidate.jpPairProbe = probe;
					}
				}
			}
			if (interactiveDeadline && candidate?.mode === 'substring' && !candidate.leadingSymbolProbe) {
				candidate.exact = this._simpleInteractiveExactCandidate(clauses, values, `LIMIT $${limitIdx}${offsetSql}`, viewerId);
			}
			const viewerClause = this._viewerPostExclusionSql('', values, viewerId,
				PUBLIC_SEARCH_ACL);
			if (viewerClause) clauses.push(viewerClause);
			const orderedSql = this._simpleOrderedSearchSql(
				orderedClauses, orderedValues, `LIMIT $${limitIdx}${offsetSql}`, viewerId, [q],
			);
			const rows = await this._runSimpleSearchQuery(
				`SELECT id, created_at, created_at::text AS window_at FROM posts WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${limitIdx}${offsetSql}`,
				values,
				orderedSql,
				orderedValues,
				candidate,
				`simple\n${q}\n${searchDepthBucket(planDepth)}`,
				planDepth,
				interactiveDeadline,
			);
			return { rows: rows.map((r) => ({ id: Number(r.id), created_at: r.created_at, window_at: r.window_at })) };
		}

		// 段ごとに分けて引く。並びは段の昇順・段内は新しい順で固定なので、
		// 前の段だけで必要件数が埋まれば後の段は引かずに済み、結果は変わらない。
		const words = [q, ...relatedWords];
		const baseValues = words.map((word) => `%${escapeLikePattern(word)}%`);
		const matchFor = (i) => `(view_content ILIKE $${i} OR ${simpleTagMatchColumn(words[i - 1])} ILIKE $${i})`;
		const orderedMatchFor = (i, wordIndex = i) => `(COALESCE(position(lower($${i}) in view_content_lower), 0) > 0 OR position(lower($${i}) in ${simpleOrderedTagColumn(words[wordIndex - 1])}) > 0)`;
		const tierMatch = (tier, match) => {
			const direct = authorIds ? `(${match(1)} OR user_id = ANY($${tier === 0 ? 2 : words.length + 1}::bigint[]))` : match(1);
			if (tier === 0) return direct;
			return relatedWords.length > 0
				? `((${relatedWords.map((_, i) => match(i + 2)).join(' OR ')}) AND NOT ${direct})`
				: 'FALSE';
		};
		const want = normalizedLimit + 1;
		const planWant = want;
		const planNeed = decodedCursor || normalizedBeforeId != null
			? planWant
			: normalizedOffset + planWant;
		const fetchTier = async (tier, need, applyCursorDate) => {
			if (need <= 0 || (tier === 1 && !relatedWords.length)) return [];
			const values = tier === 0 ? [baseValues[0]] : [...baseValues];
			const wordCount = values.length;
			if (authorIds) values.push(authorIds);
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
			// 候補は段で肯定する語だけから引き、厳密条件で段全体を判定する。
			const tierWords = words.slice(0, wordCount);
			const positiveWords = tier === 0 ? [q] : relatedWords;
			const substrings = positiveWords.map(simpleSubstringCandidate);
			const spacedPatterns = positiveWords.map(spacedSearchPatterns);
			const buildCandidate = (patterns, sparse = false, encodeWindow = false) => {
				const { values: candidateValues, clause: candidateClause } = simpleCandidateText(positiveWords, substrings, patterns, true, encodeWindow);
				const patternCount = candidateValues.length;
				const required = tier === 0 && authorIds
					? `(${candidateClause} OR user_id = ANY($${patternCount + wordCount + 1}::bigint[]))`
					: candidateClause;
				const shifted = orderedWhere.slice(1).map(clause =>
					clause.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + patternCount}`));
				const candidateWhere = ['group_id IS NULL', required, ...shifted];
				candidateValues.push(...orderedValues);
				const candidateLimitIdx = candidateValues.length;
				const candidateViewerClause = this._viewerPostExclusionSql('', candidateValues, viewerId, patterns ? PUBLIC_SEARCH_ACL : SUBSTRING_PUBLIC_SEARCH_ACL);
				if (candidateViewerClause) candidateWhere.push(candidateViewerClause);
				return {
					mode: patterns ? 'spaced' : 'substring',
					sparseProbe: sparse ? sparseTextProbe(candidateClause, candidateValues, patternCount) : null,
					sql: `SELECT id, created_at, created_at::text AS window_at FROM posts WHERE ${candidateWhere.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${candidateLimitIdx}`,
					values: candidateValues,
				};
			};
			let candidate = null;
			if (positiveWords.length > 0 && (substrings.every(Boolean) || spacedPatterns.every(Boolean))) {
				candidate = buildCandidate(substrings.every(Boolean) ? null : spacedPatterns);
				const symbolPatterns = positiveWords.map(leadingSymbolWindow);
				if (!authorIds && symbolPatterns.every(Boolean)) candidate.leadingSymbolProbe = buildCandidate(symbolPatterns, true, true);
				if (!authorIds && relatedWords.length > 0 && (decodedCursor || (normalizedBeforeId == null && normalizedOffset === 0))) {
					const probe = this._buildJpExactSearchProbe(positiveWords, orderedWhere, orderedValues, `LIMIT $${limitIdx}`, viewerId);
					if (probe) candidate.jpPairProbe = probe;
				}
			}
			if (interactiveDeadline && candidate?.mode === 'substring' && !candidate.leadingSymbolProbe && positiveWords.every(hasAsciiTrigram)) {
				candidate.exact = this._simpleInteractiveExactCandidate(where, values, `LIMIT $${limitIdx}`, viewerId);
			}
			const viewerClause = this._viewerPostExclusionSql('', values, viewerId,
				PUBLIC_SEARCH_ACL);
			if (viewerClause) where.push(viewerClause);
			const orderedSql = this._simpleOrderedSearchSql(
				orderedWhere, orderedValues, `LIMIT $${limitIdx}`, viewerId, tierWords,
			);
			const rows = await this._runSimpleSearchQuery(
				`SELECT id, created_at, created_at::text AS window_at FROM posts WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${limitIdx}`,
				values,
				orderedSql,
				orderedValues,
				candidate,
				`tier${authorIds ? "-author" : ""}\n${words.join('\n')}\n${tier}\n${searchDepthBucket(planNeed)}`,
				planNeed,
				interactiveDeadline,
			);
			return rows.map((r) => ({ id: Number(r.id), created_at: r.created_at, window_at: r.window_at, tier }));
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
		return { rows: combined };
	},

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
	},
};

module.exports = { methods, asSearchBusy, spacedSearchPatterns, spacedLikeClause, buildSearchCandidateClauses, searchDepthBucket, searchPlanTokens };
