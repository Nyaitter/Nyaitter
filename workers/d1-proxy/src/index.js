import relatedPostRank from '../../../server/utils/relatedPostRank.js';
import userIdNamespace from '../../../server/utils/userIds.js';
const { isUserId, isSystemUserId, shouldImportUserRow } = userIdNamespace;
import collectionQueries from '../../../server/adapters/database/collectionQueries.js';
import dailyRankingSql from '../../../server/adapters/database/dailyRankingSql.js';
import orderedWindowUtil from '../../../server/utils/orderedSearchWindow.js';
import postSearchQuery from '../../../server/utils/postSearchQuery.js';
import userGroupSearchQuery from '../../../server/utils/userGroupSearchQuery.js';
import profileGroupPage from '../../../server/utils/profileGroupPage.js';
const viewerReactionProjection = postId => `
	EXISTS (SELECT 1 FROM likes WHERE post_id = ${postId} AND user_id = ?) AS liked_by_me,
	EXISTS (SELECT 1 FROM stars WHERE post_id = ${postId} AND user_id = ?) AS starred_by_me,
	EXISTS (SELECT 1 FROM posts own_repost WHERE own_repost.repost_to = ${postId}
		AND own_repost.user_id = ? AND own_repost.scheduled_at IS NULL) AS reposted_by_me`;
const {profileGroupPageQuery, profileGroupPageResult} = profileGroupPage;
import groupMemberPage from '../../../server/utils/groupMemberPage.js';
const { normalizeGroupMemberPageOptions, buildGroupMemberQuery, fetchGroupMembershipPage } = groupMemberPage;
import viewContentUtil from '../../../server/utils/viewContent.js';
import relatedWordsUtil from '../../../server/utils/relatedWords.js';
import nyaitterId from '../../../server/utils/nyaitterId.js';
import hashtagSearchUtil from '../../../server/utils/hashtagSearch.js';
import dmReactions from '../../../server/utils/dmReactions.js';
const { normalizeDmReactions, applyDmReaction } = dmReactions;
const { extractViewContent, EXTRACTION_VERSION } = viewContentUtil;
const { isHashtagQuery, searchHashtagsInRows } = hashtagSearchUtil;
const { isNamespacedNyaitterId, selectNyaitterId } = nyaitterId;
const { findRelatedWords, TagRelationsCache, RELATIONS_CORPUS_LIMIT } = relatedWordsUtil;
import modLogs from '../../../server/adapters/database/modLogs.js';
import noteConsensusHistory from '../../../server/adapters/database/noteConsensusHistory.js';
import reputationStorage from '../../../server/adapters/database/reputation.js';
import reactionActivity from '../../../server/adapters/database/positiveReactionActivity.js';
import reportReputation from '../../../server/adapters/database/reportReputation.js';
import trustV2Storage from '../../../server/adapters/database/trustV2.js';
import noteRatingRequests from '../../../server/adapters/database/noteRatingRequests.js';
import postDrafts from '../../../server/adapters/database/postDraftsD1.js';
import draftUtils from '../../../server/utils/postDrafts.js';
import { RoaringBitmap } from './sketches.js';
import dataMigrationSchema from '../../../server/services/DataMigrationSchema.js';
import dataMigrationOrder from '../../../server/services/DataMigrationOrder.js';
const { buildPostSearchSql, matchesPostSearch } = postSearchQuery;
const { parseUserSearchQuery, allowsSystemUserSearch, resolveGroupSearchQuery, buildUserSearchSql, buildGroupSearchSql, groupSortOrder } = userGroupSearchQuery;
const {
	TABLE_SPECS,
	INSERT_ORDER,
	RESET_ORDER,
	EXCLUDED_TABLES,
} = dataMigrationSchema;
const { orderDeletions } = dataMigrationOrder;

function json(data, status = 200, headers = {}) {
	return new Response(JSON.stringify(data), {
		status,
		headers: {
			'Content-Type': 'application/json',
			'Cache-Control': 'no-store',
			...headers,
		},
	});
}

function badRequest(message = 'Bad Request') {
	return json({ error: message }, 400);
}

function unauthorized(message = 'Unauthorized') {
	return json({ error: message }, 401);
}

function notFound(message = 'Not Found') {
	return json({ error: message }, 404);
}

function internalError(error) {
	console.error('[d1-proxy] Internal Error:', error);
	// D1/SQLiteの詳細や内部実装を呼び出し元へ露出しない。
	return json({ error: 'Internal Server Error' }, 500);
}

function formatNyaitterId(id) {
	const num = Number(id);
	if (!isUserId(num)) return '#?';
	if (isSystemUserId(num)) return `#${num}`;
	return `#${String(num).padStart(4, '0')}`;
}

async function secureTokenEqual(provided, expected) {
	const enc = new TextEncoder();
	const [a, b] = await Promise.all([
		crypto.subtle.digest('SHA-256', enc.encode(String(provided))),
		crypto.subtle.digest('SHA-256', enc.encode(String(expected))),
	]);
	const aBytes = new Uint8Array(a);
	const bBytes = new Uint8Array(b);
	let diff = 0;
	for (let i = 0; i < aBytes.length; i += 1) {
		diff |= aBytes[i] ^ bBytes[i];
	}
	return diff === 0;
}

function encodePostCursor(post, extra = null) {
	if (!post) return null;
	const id = Number(post.id ?? post.i);
	if (!Number.isInteger(id) || id <= 0) return null;
	const rawDate = post.createdAt ?? post.created_at ?? post.c;
	const parsedDate = rawDate ? new Date(rawDate) : null;
	if (!parsedDate || Number.isNaN(parsedDate.getTime())) return null;

	const pos = post.position != null ? Number(post.position) : (extra != null ? Number(extra) : null);
	const payload = JSON.stringify(Number.isInteger(pos) ? [parsedDate.toISOString(), id, pos] : [parsedDate.toISOString(), id]);
	if (typeof Buffer !== 'undefined') {
		return Buffer.from(payload, 'utf8').toString('base64url');
	}
	return btoa(payload).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodePostCursor(cursor) {
	if (!cursor || typeof cursor !== 'string') return null;
	try {
		let raw;
		if (typeof Buffer !== 'undefined') {
			raw = Buffer.from(cursor.trim(), 'base64url').toString('utf8');
		} else {
			const b64 = cursor.trim().replace(/-/g, '+').replace(/_/g, '/');
			raw = atob(b64);
		}
		let createdAt = null;
		let id = null;
		let position = null;

		if (raw.startsWith('[') && raw.endsWith(']')) {
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed) && parsed.length >= 2) {
				createdAt = parsed[0];
				id = Number(parsed[1]);
				if (parsed.length >= 3 && Number.isInteger(Number(parsed[2]))) position = Number(parsed[2]);
			}
		} else if (raw.startsWith('{') && raw.endsWith('}')) {
			const parsed = JSON.parse(raw);
			createdAt = parsed.c || parsed.createdAt || parsed.created_at;
			id = Number(parsed.i || parsed.id);
		} else if (raw.includes('_')) {
			const parts = raw.split('_');
			createdAt = parts[0];
			id = Number(parts[1]);
		}

		if (!createdAt || !Number.isInteger(id) || id <= 0) return null;
		const parsedDate = new Date(createdAt);
		if (Number.isNaN(parsedDate.getTime())) return null;

		return {
			createdAt: parsedDate.toISOString(),
			id,
			position,
		};
	} catch {
		return null;
	}
}

// Fail-closed: when AUTH_TOKEN is not configured the proxy must refuse all
// requests. A token that was never set must never be treated as "no auth".
async function requireAuth(request, env) {
	const expected = env.AUTH_TOKEN;
	if (!expected) {
		return false;
	}
	const authHeader = request.headers.get('Authorization') || '';
	const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
	if (!token) {
		return false;
	}
	return secureTokenEqual(token, expected);
}

// 予約投稿の委譲元。server/utils/scheduledPostOrigin.js と同じ形にそろえる。
function normalizeScheduledOrigin(value) {
	if (typeof value === 'string') {
		try {
			return normalizeScheduledOrigin(JSON.parse(value));
		} catch (_) {
			return null;
		}
	}
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const byUserId = Number(value.byUserId ?? value.by_user_id);
	if (!Number.isInteger(byUserId) || byUserId <= 0) return null;
	const kind = String(value.kind || '');
	if (!kind) return null;
	const origin = { byUserId, kind };
	if (!['remembered', 'imposter', 'app'].includes(kind)) return origin;
	const sessionHash = value.sessionHash ?? value.session_hash;
	if (typeof sessionHash === 'string' && sessionHash) origin.sessionHash = sessionHash;
	const appId = value.appId ?? value.app_id;
	if (typeof appId === 'string' && appId) origin.appId = appId;
	return origin;
}

function parseJsonSafe(value, fallback = null) {
	if (!value) return fallback;
	if (typeof value !== 'string') return value;
	try {
		return JSON.parse(value);
	} catch (_) {
		return fallback;
	}
}

const MAX_NOTIFICATION_ACTORS = 100;

function normalizeNotificationActors(value) {
	const list = parseJsonSafe(value, Array.isArray(value) ? value : []);
	if (!Array.isArray(list)) return [];
	const seen = new Set();
	const actors = [];
	for (const entry of list) {
		const id = Number(entry);
		if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
		seen.add(id);
		actors.push(id);
		if (actors.length >= MAX_NOTIFICATION_ACTORS) break;
	}
	return actors;
}

function mergeNotificationActors(existingActors, existingCount, fromUserId) {
	const actors = normalizeNotificationActors(existingActors);
	const actorId = Number(fromUserId);
	let count = Number.isInteger(Number(existingCount)) && Number(existingCount) >= actors.length
		? Number(existingCount)
		: actors.length;
	if (Number.isInteger(actorId) && actorId > 0) {
		const index = actors.indexOf(actorId);
		if (index === -1) {
			count += 1;
		} else {
			actors.splice(index, 1);
		}
		actors.unshift(actorId);
	}
	return { actors: actors.slice(0, MAX_NOTIFICATION_ACTORS), actorCount: count };
}

function normalizePostTags(value) {
	const rawTags = parseJsonSafe(value, Array.isArray(value) ? value : []);
	if (!Array.isArray(rawTags)) return [];
	return [...new Set(rawTags
		.map((tag) => String(tag || '').trim().toLocaleLowerCase('ja-JP'))
		.filter((tag) => tag.length > 0 && tag.length <= 48))]
		.slice(0, 10);
}

// ジャンル分類の形だけを整える。ID の正しさは分類側（Node サーバー）が担保する。
function normalizePostGenres(value) {
	const raw = parseJsonSafe(value, Array.isArray(value) ? value : []);
	if (!Array.isArray(raw)) return [];
	const seen = new Set();
	const genres = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') continue;
		const id = String(entry.id || '').trim();
		if (!id || id.length > 32 || seen.has(id)) continue;
		seen.add(id);
		const score = Number(entry.score);
		const minis = [];
		const seenMinis = new Set();
		for (const rawMini of Array.isArray(entry.minis) ? entry.minis : []) {
			if (!rawMini || typeof rawMini !== 'object') continue;
			const miniId = String(rawMini.id || '').trim();
			if (!miniId || miniId.length > 32 || seenMinis.has(miniId)) continue;
			seenMinis.add(miniId);
			const miniScore = Number(rawMini.score);
			minis.push({ id: miniId, score: Number.isFinite(miniScore) && miniScore > 0 ? Math.round(miniScore * 100) / 100 : 0 });
		}
		minis.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
		genres.push({ id, score: Number.isFinite(score) && score > 0 ? Math.round(score * 100) / 100 : 0, minis: minis.slice(0, 3) });
	}
	genres.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
	return genres.slice(0, 3);
}

function genreAffinityKeys(genres) {
	const keys = [];
	for (const genre of normalizePostGenres(genres)) {
		keys.push(genre.id);
		for (const mini of genre.minis) keys.push(`${genre.id}/${mini.id}`);
	}
	return [...new Set(keys)];
}

function normalizePostEventRow(row) {
	if (!row) return null;
	let payload = {};
	try {
		payload = typeof row.payload === 'object' && row.payload !== null ? row.payload : JSON.parse(row.payload || '{}');
	} catch (_) {
		payload = {};
	}
	return {
		id: Number(row.id),
		event_type: row.event_type,
		post_id: row.post_id == null ? null : Number(row.post_id),
		payload,
		status: row.status,
		attempts: Number(row.attempts || 0),
		worker_id: row.worker_id || null,
		available_at: row.available_at,
		locked_at: row.locked_at || null,
		processed_at: row.processed_at || null,
		last_error: row.last_error || null,
		created_at: row.created_at,
	};
}

const SPACE_LIKE = new Set(['\t', '\n', '\v', '\f', '\r', ' ', '\u00a0', '\u1680',
	'\u2000', '\u2001', '\u2002', '\u2003', '\u2004', '\u2005', '\u2006', '\u2007',
	'\u2008', '\u2009', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff']);

function isSpaceLike(char) {
	return SPACE_LIKE.has(char);
}

function bigramCounts(text) {
	const counts = new Map();
	for (let i = 0; i + 1 < text.length; i += 1) {
		const gram = text.slice(i, i + 2);
		counts.set(gram, (counts.get(gram) || 0) + 1);
	}
	return counts;
}

function bigramIntersection(counts, text) {
	const remaining = new Map(counts);
	let intersection = 0;
	for (let i = 0; i + 1 < text.length; i += 1) {
		const gram = text.slice(i, i + 2);
		const left = remaining.get(gram) || 0;
		if (left > 0) {
			intersection += 1;
			remaining.set(gram, left - 1);
		}
	}
	return intersection;
}

// 距離が limit 以下ならその値を、超えるなら limit + 1 を返す。
// 帯の外は距離が limit を超えることが確定しているため計算しない。
function levenshteinWithin(a, b, limit, scratch) {
	const lenA = a.length;
	const lenB = b.length;
	if (Math.abs(lenA - lenB) > limit) return limit + 1;
	if (limit >= Math.max(lenA, lenB)) {
		return levenshteinDistance(a, b);
	}
	let prev = scratch?.prev;
	let cur = scratch?.cur;
	if (!prev || prev.length < lenB + 1) {
		prev = new Array(lenB + 1);
		cur = new Array(lenB + 1);
		if (scratch) {
			scratch.prev = prev;
			scratch.cur = cur;
		}
	}
	const INF = limit + 1;
	for (let j = 0; j <= lenB; j += 1) prev[j] = j <= limit ? j : INF;
	for (let i = 1; i <= lenA; i += 1) {
		const lo = Math.max(0, i - limit);
		const hi = Math.min(lenB, i + limit);
		for (let j = 0; j < lo; j += 1) cur[j] = INF;
		if (lo === 0) cur[0] = i;
		let rowMin = lo === 0 ? cur[0] : INF;
		const charA = a[i - 1];
		for (let j = Math.max(1, lo); j <= hi; j += 1) {
			const cost = charA === b[j - 1] ? 0 : 1;
			let value = prev[j] + 1;
			const insert = cur[j - 1] + 1;
			if (insert < value) value = insert;
			const replace = prev[j - 1] + cost;
			if (replace < value) value = replace;
			cur[j] = value > INF ? INF : value;
			if (cur[j] < rowMin) rowMin = cur[j];
		}
		for (let j = hi + 1; j <= lenB; j += 1) cur[j] = INF;
		if (rowMin > limit) return limit + 1;
		const swap = prev;
		prev = cur;
		cur = swap;
		if (scratch) {
			scratch.prev = prev;
			scratch.cur = cur;
		}
	}
	return prev[lenB];
}

// Myers のビット並列法による正確な Levenshtein 距離。
function levenshteinDistance(a, b) {
	let pattern = a;
	let text = b;
	if (pattern.length > text.length) {
		pattern = b;
		text = a;
	}
	const m = pattern.length;
	if (m === 0) return text.length;
	const masks = new Map();
	for (let i = 0; i < m; i += 1) {
		const char = pattern[i];
		masks.set(char, (masks.get(char) || 0n) | (1n << BigInt(i)));
	}
	const all = (1n << BigInt(m)) - 1n;
	const top = 1n << BigInt(m - 1);
	let pv = all;
	let mv = 0n;
	let score = m;
	for (let j = 0; j < text.length; j += 1) {
		const eq = masks.get(text[j]) || 0n;
		const xv = eq | mv;
		const xh = (((eq & pv) + pv) ^ pv) | eq;
		let ph = mv | ~(xh | pv);
		let mh = pv & xh;
		if (ph & top) score += 1;
		if (mh & top) score -= 1;
		ph = ((ph << 1n) | 1n) & all;
		mh = (mh << 1n) & all;
		pv = (mh | ~(xv | ph)) & all;
		mv = ph & xv;
	}
	return score;
}

// threshold 以上の類似度は正確な値を返し、未満の場合は
// threshold 未満であることだけが分かる値を返す。
// 閾値との比較と、閾値以上同士の順位付けは従来と一致する。
function boundedStringSimilarity(str1, str2, threshold) {
	const s1 = normalizeForSimilarity(str1);
	const s2 = normalizeForSimilarity(str2);
	if (s1 === s2) return 1.0;
	if (!s1 || !s2) return 0.0;

	const len1 = s1.length;
	const len2 = s2.length;
	const maxLen = Math.max(len1, len2);
	const minLen = Math.min(len1, len2);

	const substringSim = (s1.includes(s2) || s2.includes(s1)) ? minLen / maxLen : 0;

	let diceSim = 0;
	let intersection = 0;
	if (len1 >= 2 && len2 >= 2) {
		intersection = bigramIntersection(bigramCounts(s1), s2);
		diceSim = (2 * intersection) / ((len1 - 1) + (len2 - 1));
	}

	const best = Math.max(substringSim, diceSim);
	const goal = Math.max(best, threshold);
	if (goal >= 1) return best;
	const limit = Math.floor((1 - goal) * maxLen + 1e-9);
	// 共通バイグラムが少なすぎる文字列同士は距離が必ず limit を超える。
	if (len1 >= 2 && len2 >= 2 && intersection < (maxLen - 1) - 2 * limit - 1) {
		return best;
	}
	const distance = maxLen >= 128
		? levenshteinDistance(s1, s2)
		: levenshteinWithin(s1, s2, limit);
	if (distance > limit) return best;
	return Math.max(best, 1 - distance / maxLen);
}

function calculateStringSimilarity(str1, str2) {
	return boundedStringSimilarity(str1, str2, 0);
}

/**
 * テキスト中に対象クエリが80%以上の類似度であいまい一致するか判定する
 * @param {string} text - 検索対象テキスト
 * @param {string} query - 検索クエリ
 * @param {number} threshold - 許容閾値
 * @returns {boolean}
 */
function isFuzzyMatch(text, query, threshold = 0.8) {
	const target = String(text || '').trim().toLowerCase();
	const q = String(query || '').trim().toLowerCase().replace(/^[#＃]/, '');
	if (!target || !q) return false;
	if (target.includes(q)) return true;

	const qLen = q.length;
	if (qLen <= 1) return false;
	if (threshold > 1) return false;

	// 窓ごとの類似度計算では、クエリ側にもう一度先頭の # 除去が掛かる。
	const qSim = normalizeForSimilarity(q);
	if (!qSim) {
		for (const windowLen of [qLen, qLen - 1, qLen + 1]) {
			if (windowLen <= 0 || windowLen > target.length) continue;
			for (let i = 0; i <= target.length - windowLen; i += 1) {
				if (calculateStringSimilarity(target.slice(i, i + windowLen), q) >= threshold) return true;
			}
		}
		return false;
	}
	const qBigrams = bigramCounts(qSim);
	const scratch = {};

	for (const windowLen of [qLen, qLen - 1, qLen + 1]) {
		if (windowLen <= 0 || windowLen > target.length) continue;
		// 窓のバイグラム共通数は1文字ずらすごとに差分だけ更新する。
		const windowCounts = new Map();
		let windowIntersection = 0;
		const addGram = (gram) => {
			const qCount = qBigrams.get(gram) || 0;
			if (!qCount) return;
			const count = windowCounts.get(gram) || 0;
			if (count < qCount) windowIntersection += 1;
			windowCounts.set(gram, count + 1);
		};
		const removeGram = (gram) => {
			const qCount = qBigrams.get(gram) || 0;
			if (!qCount) return;
			const count = windowCounts.get(gram) || 0;
			if (count <= qCount) windowIntersection -= 1;
			if (count <= 1) windowCounts.delete(gram);
			else windowCounts.set(gram, count - 1);
		};
		for (let i = 0; i + 1 < windowLen; i += 1) addGram(target.slice(i, i + 2));

		for (let i = 0; i <= target.length - windowLen; i += 1) {
			if (i > 0) {
				removeGram(target.slice(i - 1, i + 1));
				if (windowLen >= 2) addGram(target.slice(i + windowLen - 2, i + windowLen));
			}
			// 端に空白や # が無い窓は、切り出さずにそのまま判定できる。
			const first = target[i];
			const last = target[i + windowLen - 1];
			const plain = first !== '#' && first !== '＃'
				&& !isSpaceLike(first) && !isSpaceLike(last);
			const sub = plain ? null : target.slice(i, i + windowLen);
			const s = plain ? null : sub.trim().replace(/^[#＃]/, '');
			if (!plain && !s) continue;
			const lenS = plain ? windowLen : s.length;
			if (lenS === qSim.length
				&& (plain ? target.startsWith(qSim, i) : s === qSim)) return true;
			const maxLen = Math.max(lenS, qSim.length);
			const minLen = Math.min(lenS, qSim.length);
			if (minLen / maxLen >= threshold && lenS !== qSim.length) {
				const contained = plain
					? (lenS > qSim.length
						? target.startsWith(qSim, i) || target.startsWith(qSim, i + lenS - qSim.length)
						: qSim.startsWith(target.slice(i, i + lenS))
							|| qSim.endsWith(target.slice(i, i + lenS)))
					: (lenS > qSim.length ? s.includes(qSim) : qSim.includes(s));
				// 長さの差が1を超える窓は上の端判定では足りないため切り出して確かめる。
				const substring = Math.abs(lenS - qSim.length) <= 1
					? contained
					: (lenS > qSim.length
						? (plain ? target.slice(i, i + lenS) : s).includes(qSim)
						: qSim.includes(plain ? target.slice(i, i + lenS) : s));
				if (substring) return true;
			}
			let intersection = 0;
			if (lenS >= 2 && qSim.length >= 2) {
				intersection = plain || s === sub
					? windowIntersection
					: bigramIntersection(qBigrams, s);
				const diceSim = (2 * intersection) / ((lenS - 1) + (qSim.length - 1));
				if (diceSim >= threshold) return true;
			}
			const limit = Math.floor((1 - threshold) * maxLen + 1e-9);
			if (Math.abs(lenS - qSim.length) > limit) continue;
			if (lenS >= 2 && qSim.length >= 2
				&& intersection < (maxLen - 1) - 2 * limit - 1) continue;
			const windowText = plain ? target.slice(i, i + windowLen) : s;
			const distance = maxLen >= 128
				? levenshteinDistance(windowText, qSim)
				: levenshteinWithin(windowText, qSim, limit, scratch);
			if (distance <= limit) return true;
		}
	}

	return false;
}

// 検索の関連語展開に使うタグ共起。直近のポストのタグから作り、短時間は再利用する。
const tagRelationsCache = new TagRelationsCache();
async function searchAdvancedPosts(db, { source, conditions, values, filters, cursor, beforeId, offset, limit }) {
	const hasText = filters.tokens.some(token => token.type === 'text');
	const clauses = [...conditions];
	const binds = [...values];
	if (beforeId && !cursor) {
		clauses.push('p.id < ?');
		binds.push(beforeId);
	}
	const ordering = 'ORDER BY julianday(p.created_at) DESC, p.id DESC';
	const pageBoundary = '(julianday(p.created_at), p.id) < (julianday(?), ?)';
	if (!hasText) {
		clauses.push(...buildPostSearchSql(filters, { dialect: 'sqlite', alias: 'p', values: binds }).clauses);
		if (cursor) {
			clauses.push(pageBoundary);
			binds.push(cursor.createdAt, cursor.id);
		}
		const { results } = await db.prepare(`SELECT p.* FROM ${source} WHERE ${clauses.join(' AND ')} ${ordering} LIMIT ? OFFSET ?`)
			.bind(...binds, limit + 1, offset).all();
		return results || [];
	}

	const page = [];
	let skipped = 0;
	let boundary = cursor;
	const replyAuthor = filters.tokens.some(token => token.type === 'to')
		? ', (SELECT parent.user_id FROM posts parent WHERE parent.id = p.reply_to) AS reply_author_id' : '';
	const batchSize = 100;
	while (page.length <= limit) {
		const where = clauses.join(' AND ') + (boundary ? ` AND ${pageBoundary}` : '');
		const args = boundary ? [...binds, boundary.createdAt, boundary.id] : binds;
		const { results = [] } = await db.prepare(`SELECT p.*${replyAuthor} FROM ${source} WHERE ${where} ${ordering} LIMIT ?`)
			.bind(...args, batchSize).all();
		for (const row of results) {
			if (!matchesPostSearch(row, filters)) continue;
			if (skipped < offset) skipped++;
			else page.push(row);
			if (page.length > limit) return page;
		}
		if (results.length < batchSize) break;
		const last = results.at(-1);
		boundary = { createdAt: last.created_at, id: last.id };
	}
	return page;
}

async function getWorkerTagRelations(db) {
	return tagRelationsCache.get(async () => {
		const { results } = await db.prepare(
			`SELECT tags FROM posts WHERE group_id IS NULL ORDER BY created_at DESC, id DESC LIMIT ${RELATIONS_CORPUS_LIMIT}`
		).all();
		return (results || []).map((row) => normalizePostTags(row.tags));
	});
}

function createAttachmentReplacementMap(replacements) {
	const replacementMap = new Map();
	for (const replacement of Array.isArray(replacements) ? replacements : []) {
		const sourceKey = typeof replacement?.sourceKey === 'string' ? replacement.sourceKey : null;
		const destinationKey = typeof replacement?.destinationKey === 'string' ? replacement.destinationKey : null;
		if (!sourceKey || !destinationKey) continue;
		replacementMap.set(sourceKey, { destinationKey, url: replacement.url ?? null });
	}
	return replacementMap;
}

function rewriteAttachmentReferences(attachments, replacementMap) {
	if (!Array.isArray(attachments) || replacementMap.size === 0) {
		return { attachments: Array.isArray(attachments) ? attachments : [], changed: false };
	}
	let changed = false;
	const rewritten = attachments.map((attachment) => {
		if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) return attachment;
		const sourceKey = typeof attachment.id === 'string'
			? attachment.id
			: (typeof attachment.key === 'string' ? attachment.key : null);
		const replacement = sourceKey ? replacementMap.get(sourceKey) : null;
		if (!replacement) return attachment;
		changed = true;
		const next = { ...attachment };
		if (typeof attachment.id === 'string') next.id = replacement.destinationKey;
		if (typeof attachment.key === 'string') next.key = replacement.destinationKey;
		if (Object.prototype.hasOwnProperty.call(next, 'url')) next.url = replacement.url;
		return next;
	});
	return { attachments: rewritten, changed };
}

// 投票の集計は票の全件ではなく、選択肢ごとの件数と投票者数、
// 自分の票、その他の自由記述だけを引く。
async function fetchD1PollVoteAggregates(db, pollIds, currentUserId = null) {
	const aggregates = new Map();
	const ids = [...new Set((pollIds || []).map(Number).filter(Number.isSafeInteger))];
	if (ids.length === 0) return aggregates;
	for (const id of ids) {
		aggregates.set(id, {
			votesByOption: new Map(),
			otherCount: 0,
			otherVotes: [],
			totalVotes: 0,
			totalVoters: 0,
			myVotes: [],
			myOtherText: null,
		});
	}
	const placeholders = ids.map(() => '?').join(', ');
	const [countRes, voterRes, otherRes, myRes] = await Promise.all([
		db.prepare(`SELECT poll_id, option_id, COUNT(*) AS count FROM poll_votes WHERE poll_id IN (${placeholders}) GROUP BY poll_id, option_id`).bind(...ids).all(),
		db.prepare(`SELECT poll_id, COUNT(DISTINCT user_id) AS count FROM poll_votes WHERE poll_id IN (${placeholders}) GROUP BY poll_id`).bind(...ids).all(),
		db.prepare(`SELECT poll_id, user_id, other_text, created_at FROM poll_votes WHERE poll_id IN (${placeholders}) AND option_id = -1`).bind(...ids).all(),
		currentUserId != null
			? db.prepare(`SELECT poll_id, option_id, other_text FROM poll_votes WHERE poll_id IN (${placeholders}) AND user_id = ?`).bind(...ids, Number(currentUserId)).all()
			: Promise.resolve(null),
	]);
	for (const row of countRes?.results || []) {
		const aggregate = aggregates.get(Number(row.poll_id));
		if (!aggregate) continue;
		const optionId = Number(row.option_id);
		const count = Number(row.count) || 0;
		aggregate.totalVotes += count;
		if (optionId === -1) aggregate.otherCount += count;
		else aggregate.votesByOption.set(optionId, (aggregate.votesByOption.get(optionId) || 0) + count);
	}
	for (const row of voterRes?.results || []) {
		const aggregate = aggregates.get(Number(row.poll_id));
		if (aggregate) aggregate.totalVoters = Number(row.count) || 0;
	}
	for (const row of otherRes?.results || []) {
		const aggregate = aggregates.get(Number(row.poll_id));
		if (!aggregate || !row.other_text) continue;
		aggregate.otherVotes.push({
			text: row.other_text,
		});
	}
	for (const row of myRes?.results || []) {
		const aggregate = aggregates.get(Number(row.poll_id));
		if (!aggregate) continue;
		const optionId = Number(row.option_id);
		aggregate.myVotes.push(optionId);
		if (optionId === -1 && row.other_text) aggregate.myOtherText = row.other_text;
	}
	return aggregates;
}

function formatD1PollRow(poll, aggregate = null, currentUserId = null) {
	if (!poll) return null;
	const isExpired = Boolean(poll.expires_at && new Date(poll.expires_at) <= new Date()) || Boolean(poll.closed);
	let rawOptions = [];
	try {
		rawOptions = typeof poll.options === 'string' ? JSON.parse(poll.options) : (poll.options || []);
	} catch (_) {
		rawOptions = [];
	}

	const votesByOption = aggregate?.votesByOption || new Map();
	const myVotes = aggregate?.myVotes || [];
	const myOtherText = aggregate?.myOtherText ?? null;
	const otherVotes = aggregate?.otherVotes || [];
	let otherCount = aggregate?.otherCount || 0;

	const hasVoted = currentUserId != null && myVotes.length > 0;
	const showResultsBeforeVoting = Boolean(poll.show_results_before_voting);
	// 投票前に結果を出さない投票は、集計値も出さない。
	const revealResults = isExpired || hasVoted || showResultsBeforeVoting;
	const totalVotesCount = revealResults ? (aggregate?.totalVotes || 0) : 0;
	const totalVotersCount = revealResults ? (aggregate?.totalVoters || 0) : 0;
	if (!revealResults) otherCount = 0;

	const formattedOptions = rawOptions.map((opt) => {
		const count = revealResults ? (votesByOption.get(Number(opt.id)) || 0) : 0;
		const percentage = totalVotesCount > 0 ? Math.round((count / totalVotesCount) * 100) : 0;
		return {
			id: Number(opt.id),
			text: String(opt.text || ''),
			votes_count: count,
			percentage,
		};
	});

	return {
		id: poll.id,
		post_id: poll.post_id,
		user_id: poll.user_id,
		title: poll.title,
		options: formattedOptions,
		allow_multiple: Boolean(poll.allow_multiple),
		allow_other: Boolean(poll.allow_other),
		show_results_before_voting: showResultsBeforeVoting,
		other_count: otherCount,
		other_percentage: totalVotesCount > 0 ? Math.round((otherCount / totalVotesCount) * 100) : 0,
		other_votes: revealResults ? otherVotes : [],
		total_votes: totalVotesCount,
		total_voters: totalVotersCount,
		my_votes: myVotes,
		my_other_text: myOtherText,
		has_voted: hasVoted,
		expires_at: poll.expires_at || null,
		is_expired: isExpired,
		closed: Boolean(poll.closed),
		created_at: poll.created_at,
	};
}

// 移行テーブル/列の定義はサーバー側の唯一の情報源（DataMigrationSchema）から取る。
// D1 とサーバーで列リストを二重管理すると必ずずれ、移行先で静かにデータが消える。
const PUBLIC_POST_OPTIONS = "COALESCE(json_extract(post_options, '$.visibility'), 'public') = 'public' AND COALESCE(json_array_length(post_options, '$.visibilityTargets'), 0) = 0";

const MIGRATION_TABLES = TABLE_SPECS.map((spec) => spec.table);
const MIGRATION_COLUMNS = Object.fromEntries(TABLE_SPECS.map((spec) => [spec.table, spec.columns]));
const MIGRATION_INSERT_ORDER = INSERT_ORDER.slice();
const MIGRATION_RESET_ORDER = RESET_ORDER.slice();
// 派生列はコピーしない。D1 はトリガーでカウンタを維持しており、値を入れたうえで
// トリガーが加算すると二重計上になるため、投入後に実データから再計算する。
const MIGRATION_DERIVED_COLUMNS = Object.fromEntries(
	TABLE_SPECS.filter((spec) => spec.derived?.length).map((spec) => [spec.table, spec.derived]),
);
const MIGRATION_JSON_COLUMNS = new Set([
	'external_profile', 'settings', 'block', 'attachments', 'tags', 'genres', 'stage_settings', 'participants', 'member', 'post',
	'unread', 'target', 'target_snapshot', 'excluded_admin_ids', 'resolution', 'permissions', 'options', 'scopes',
	'provider_profile', 'latest_message', 'response_message', 'post_options',
]);
const MIGRATION_BOOLEAN_COLUMNS = new Set([
	'verify', 'admin', 'admin_request_excluded', 'shadow', 'mask', 'lock', 'announcement', 'group_announcement',
	'is_system', 'read', 'clicked', 'allow_multiple', 'allow_other', 'show_results_before_voting', 'closed',
	'closed_notified',
]);
// Keep a replacement within documented D1 per-script binding limits and leave
// headroom for runtime overhead. A multi-batch import would lose atomicity.
const MIGRATION_MAX_BINDINGS = 5000;
// D1's batch API caps a batch at 1,000 prepared statements. Keep this explicit
// so replacements that cannot fit in one atomic batch are rejected pre-delete.
const MIGRATION_MAX_STATEMENTS = 1000;
const MIGRATION_MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const SUPPORTED_SNAPSHOT_VERSIONS = [1, 2];
// 移行対象外（意図的）。スナップショットに記録して報告する。
const MIGRATION_EXCLUDED_TABLES = EXCLUDED_TABLES.map((entry) => ({ table: entry.table, reason: entry.reason }));

function migrationValue(column, value) {
	if (column === 'admin_request_excluded' && value == null) return 0;
	if (column === 'post_options' && value == null) return '{}';
	if (value == null) return null;
	// エクスポートはD1の生値をそのまま返すため、JSON列が既に文字列の場合は再エンコードしない。
	if (MIGRATION_JSON_COLUMNS.has(column)) return typeof value === 'string' ? value : JSON.stringify(value);
	if (MIGRATION_BOOLEAN_COLUMNS.has(column)) return value ? 1 : 0;
	return value;
}

function safeMigrationIdentifier(value) {
	return /^[a-z_][a-z0-9_]*$/.test(value) ? value : null;
}

// 実スキーマの外部キー関係（削除順と CASCADE 連鎖の判定に使う）。
async function migrationForeignKeyEdges(db) {
	const { results } = await db.prepare(
		`SELECT m.name AS child, f."table" AS parent, f.on_delete AS on_delete
		   FROM sqlite_master m, pragma_foreign_key_list(m.name) f
		  WHERE m.type = 'table'`,
	).all();
	return (results || []).map((row) => ({ child: row.child, parent: row.parent, onDelete: row.on_delete }));
}

async function tableColumnNames(db, table) {
	const identifier = safeMigrationIdentifier(table);
	if (!identifier) return [];
	const { results } = await db.prepare(`PRAGMA table_info(${identifier})`).all();
	return (results || []).map((row) => row.name);
}

// 実際に存在する列だけを返す。migration 未適用の列を INSERT して
// バッチ全体を失敗させないため（欠落は結果として報告する）。
async function migrationColumnsFor(db, table) {
	const declared = MIGRATION_COLUMNS[table] || [];
	const derived = new Set(MIGRATION_DERIVED_COLUMNS[table] || []);
	const available = new Set(await tableColumnNames(db, table));
	return declared.filter((column) => available.has(column) && !derived.has(column));
}

async function deletePostRows(db, postId) {
	return db.batch([
		db.prepare('UPDATE posts SET repost_count = MAX(0, repost_count - 1) WHERE id = (SELECT repost_to FROM posts WHERE id = ? AND scheduled_at IS NULL)').bind(postId),
		...['likes', 'stars', 'reposts', 'pinned_posts', 'post_feedback', 'post_age_estimates'].map(table =>
			db.prepare(`DELETE FROM ${table} WHERE post_id = ?`).bind(postId)),
		db.prepare('DELETE FROM posts WHERE id = ?').bind(postId),
	]);
}

// 派生列（カウンタ・集約キャッシュ）を実データから再計算する。
// 投入値を使わないのでトリガーと二重計上にならず、既存のずれも自己修復する。
// 派生列（カウンタ・集約キャッシュ）を実データから再計算する。
// 投入値を使わないのでトリガーと二重計上にならず、既存のずれも自己修復する。
// 宛先に列が無い（migration 0008 未適用など）場合は文を作らない。
// 作ってしまうとバッチ全体が失敗し、置換が巻き戻って「スナップショットに無い表だけ保持」
// ではなく「何も移行されない」状態になる。
async function derivedRepairStatements(db) {
	const statements = [];
	const postColumns = new Set(await tableColumnNames(db, 'posts'));
	if (postColumns.size && ['like_count', 'star_count', 'repost_count', 'reply_count'].every((column) => postColumns.has(column))) {
		statements.push(db.prepare(
			`UPDATE posts SET
				like_count = (SELECT COUNT(*) FROM likes WHERE likes.post_id = posts.id),
				star_count = (SELECT COUNT(*) FROM stars WHERE stars.post_id = posts.id),
				repost_count = (SELECT COUNT(*) FROM posts references_post WHERE references_post.repost_to = posts.id${postColumns.has('scheduled_at') ? ' AND references_post.scheduled_at IS NULL' : ''}),
				reply_count = (SELECT COUNT(*) FROM posts replies WHERE replies.reply_to = posts.id${postColumns.has('scheduled_at') ? ' AND replies.scheduled_at IS NULL' : ''})`,
		));
	}
	const groupDmColumns = new Set(await tableColumnNames(db, 'group_dms'));
	if (groupDmColumns.has('message_count') && groupDmColumns.has('latest_message')) {
		// post は JSON 文字列で保持されているため TEXT 版の JSON 関数を使う。
		statements.push(db.prepare(
			`UPDATE group_dms SET
				message_count = COALESCE(json_array_length(post), 0),
				latest_message = CASE WHEN COALESCE(json_array_length(post), 0) > 0 THEN json_extract(post, '$[' || (json_array_length(post) - 1) || ']') ELSE NULL END`,
		));
	} else if (groupDmColumns.has('message_count')) {
		statements.push(db.prepare('UPDATE group_dms SET message_count = COALESCE(json_array_length(post), 0)'));
	}
	return statements;
}

async function exportMigrationSnapshot(db) {
	const tables = {};
	const skippedColumns = {};
	const queries = [];
	const queryTables = [];
	// D1 自身のスナップショットは常に version 2 なので、excluded_tables も必ず付ける。
	// 付け忘れると受け手が「除外表の記録が無い旧ファイル」として扱い、CLI の
	// excluded_tables が空になって「黙って落ちた」のか区別できなくなる。
	const excludedTables = MIGRATION_EXCLUDED_TABLES.map((entry) => ({ table: entry.table, reason: entry.reason }));
	for (const table of MIGRATION_TABLES) {
		if (table === 'mod_logs' && !(await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mod_logs'").first())) { tables[table] = []; continue; }
		const available = await tableColumnNames(db, table);
		if (!available.length) continue;
		const columns = MIGRATION_COLUMNS[table].filter((column) => available.includes(column));
		const missing = MIGRATION_COLUMNS[table].filter((column) => !available.includes(column));
		if (missing.length) skippedColumns[table] = missing;
		queries.push(db.prepare(`SELECT ${columns.map((column) => safeMigrationIdentifier(column)).join(', ')} FROM ${table}`));
		queryTables.push(table);
	}
	const results = queries.length ? await db.batch(queries) : [];
	for (let i = 0; i < queryTables.length; i++) tables[queryTables[i]] = results[i].results || [];
	return {
		version: 2,
		created_at: new Date().toISOString(),
		source_adapter: 'd1',
		// 実際に含むテーブル。ここに無いテーブルは宛先で保持される。
		tables_present: Object.keys(tables),
		mod_logs_present: Object.prototype.hasOwnProperty.call(tables, 'mod_logs'),
		excluded_tables: excludedTables,
		...(Object.keys(skippedColumns).length ? { skipped_columns: skippedColumns } : {}),
		tables,
	};
}

function migrationIncludedTables(snapshot) {
	const present = new Set();
	const declared = Array.isArray(snapshot?.tables_present) ? snapshot.tables_present : null;
	// version 2 は tables_present が唯一の根拠。tables にだけあるキー（省略）を
	// ここで含めてしまうと、サーバー側 createSnapshot が全表のキーを作るため
	// 省略したはずのテーブルが宛先で空に上書きされる。
	const explicit = Number(snapshot?.version) >= 2 && declared !== null;
	if (explicit) {
		for (const table of declared) if (MIGRATION_TABLES.includes(table)) present.add(table);
		// tables_present に載っていない表の行は黙って捨てない。
		for (const table of MIGRATION_TABLES) {
			if (present.has(table)) continue;
			const rows = snapshot?.tables?.[table];
			if (Array.isArray(rows) && rows.length) {
				throw new Error(`Migration snapshot table ${table} has rows but is not listed in tables_present`);
			}
		}
	} else {
		for (const table of MIGRATION_TABLES) {
			if (Object.prototype.hasOwnProperty.call(snapshot?.tables || {}, table)) present.add(table);
		}
	}
	// 後方互換: mod_logs_present === false は「保持」を意味する。
	if (snapshot?.mod_logs_present === false) present.delete('mod_logs');
	return present;
}

async function importMigrationSnapshot(db, snapshot) {
	if (!snapshot || !SUPPORTED_SNAPSHOT_VERSIONS.includes(Number(snapshot.version)) || !snapshot.tables || typeof snapshot.tables !== 'object') {
		throw new Error('Invalid migration snapshot');
	}
	const snapshotBytes = new TextEncoder().encode(JSON.stringify(snapshot)).byteLength;
	if (snapshotBytes > MIGRATION_MAX_SNAPSHOT_BYTES) {
		throw new Error(`Migration snapshot exceeds the safe atomic-import size limit (${MIGRATION_MAX_SNAPSHOT_BYTES} bytes)`);
	}
	const included = migrationIncludedTables(snapshot);
	if (included.has('group_dms') && snapshot.tables.group_dms?.length && !included.has('group_dm_send_requests')) throw new Error('DM snapshot is missing send request history');
	const modLogs = included.has('mod_logs') ? (snapshot.tables.mod_logs ?? []) : [];
	if (!Array.isArray(modLogs)) throw new Error('Invalid mod_logs snapshot');
	const modLogIds = new Set();
	for (const row of modLogs) {
		if (!row || typeof row.id !== 'string' || !row.id || modLogIds.has(row.id) ||
			['created_at', 'actor_type', 'action', 'target_type', 'target_id', 'result'].some(key => typeof row[key] !== 'string' || !row[key]) ||
			(row.actor_id != null && typeof row.actor_id !== 'string')) throw new Error('Invalid or duplicate mod log in migration snapshot');
		modLogIds.add(row.id);
	}
	const hasModLogs = Boolean(await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mod_logs'").first());
	if (!hasModLogs && modLogs.length) throw new Error('Destination requires mod_logs migration');
	if (!hasModLogs) included.delete('mod_logs');
	// データを入れるのに宛先テーブルが無ければ、黙って抜けずに失敗する。
	const missingTables = [];
	for (const table of included) {
		const rows = Array.isArray(snapshot.tables[table]) ? snapshot.tables[table] : [];
		if (rows.length && !(await tableColumnNames(db, table)).length) missingTables.push(table);
	}
	if (missingTables.length) {
		throw new Error(`Destination is missing tables required by the snapshot: ${missingTables.join(', ')}`);
	}

	const columnsByTable = {};
	const skippedColumns = {};
	for (const table of MIGRATION_INSERT_ORDER) {
		if (!included.has(table)) continue;
		const columns = await migrationColumnsFor(db, table);
		columnsByTable[table] = columns;
		const missing = (MIGRATION_COLUMNS[table] || []).filter((column) => !columns.includes(column)
			&& !(MIGRATION_DERIVED_COLUMNS[table] || []).includes(column));
		if (table === 'posts' && missing.includes('post_options') && snapshot.tables.posts?.some((row) => {
			const raw = row.post_options;
			const options = typeof raw === 'string' ? JSON.parse(raw) : raw;
			return options && ((options.visibility && options.visibility !== 'public') || options.visibilityTargets?.length || options.isArticle);
		})) throw new Error('Destination requires post options migration');
		if (table === 'group_dm_send_requests' && missing.length && snapshot.tables[table]?.length) throw new Error('Destination is missing DM send request columns');
		if (missing.length) skippedColumns[table] = missing;
	}

	const statements = [];
	let bindingCount = 0;
	const addStatement = (sql, values = []) => {
		if (statements.length >= MIGRATION_MAX_STATEMENTS) {
			throw new Error(`Migration snapshot exceeds the safe atomic-import statement limit (${MIGRATION_MAX_STATEMENTS})`);
		}
		bindingCount += values.length;
		if (bindingCount > MIGRATION_MAX_BINDINGS) {
			throw new Error(`Migration snapshot exceeds the safe atomic-import binding limit (${MIGRATION_MAX_BINDINGS})`);
		}
		statements.push(db.prepare(sql).bind(...values));
	};
	// スナップショットに含まれるテーブルと、そこからの CASCADE で消えるテーブルだけを空にする。
	// 関係の無いテーブルは残す。旧スナップショットが知らない新テーブルも、
	// 参照先が消えない限り保持される。
	// 連鎖は推移的に辿る（posts → groups → group_roles / spaces → space_channels、の様に
	// 孫以降も消える）。一段だけだと実削除と報告が食い違う。
	const foreignKeys = await migrationForeignKeyEdges(db);
	const cascaded = [];
	const cascadeStack = [...included];
	while (cascadeStack.length) {
		const parent = cascadeStack.pop();
		for (const edge of foreignKeys) {
			if (edge.parent !== parent || edge.child === parent) continue;
			if (String(edge.onDelete || '').toUpperCase() !== 'CASCADE') continue;
			if (included.has(edge.child) || cascaded.includes(edge.child)) continue;
			if (!(await tableColumnNames(db, edge.child)).length) continue;
			cascaded.push(edge.child);
			cascadeStack.push(edge.child);
		}
	}
	const deleteTargets = [...included].concat(cascaded.filter((table) => !included.has(table)));
	// SQLite は文ごとに外部キーを即時検査するため、親（参照される側）から消す。
	const { parentFirst } = orderDeletions(deleteTargets, foreignKeys);
	for (const table of parentFirst) {
		addStatement(`DELETE FROM ${table}${table === "users" ? " WHERE id > 0" : ""}`);
	}
	for (const table of MIGRATION_INSERT_ORDER) {
		if (!included.has(table)) continue;
		const columns = columnsByTable[table];
		if (!columns.length) continue;
		const rows = Array.isArray(snapshot.tables[table]) ? snapshot.tables[table] : [];
		for (const originalRow of rows) {
			if (table === "users" && !shouldImportUserRow(originalRow)) continue;
			const row = table === 'posts'
				? { ...originalRow, reply_to: null, repost_to: null }
				: originalRow;
			const placeholders = columns.map(() => '?').join(', ');
			addStatement(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`,
				columns.map((column) => migrationValue(column, row[column])));
		}
	}
	for (const row of (included.has('posts') ? (snapshot.tables.posts || []) : [])) {
		if (row.reply_to == null && row.repost_to == null) continue;
		addStatement('UPDATE posts SET reply_to = ?, repost_to = ? WHERE id = ?', [row.reply_to ?? null, row.repost_to ?? null, row.id]);
	}
	// 派生カウンタは投入後に再計算する（D1のトリガーは reply_to を後から UPDATE しても
	// 加算しないため、返信数の復帰はここでしか行えない）。
	if (included.has('posts')) {
		for (const statement of await derivedRepairStatements(db)) {
			if (statements.length >= MIGRATION_MAX_STATEMENTS) {
				throw new Error(`Migration snapshot exceeds the safe atomic-import statement limit (${MIGRATION_MAX_STATEMENTS})`);
			}
			statements.push(statement);
		}
	}
	// post_events は移行対象外。D1 のトリガーが投稿投入時に作る合成イベントを
	// 残すと、移行直後に過去投稿の通知が一斉生成されるため、最後に空にする。
	const clearedTables = [];
	if (await tableColumnNames(db, 'post_events').then((columns) => columns.length > 0)) {
		if (statements.length >= MIGRATION_MAX_STATEMENTS) {
			throw new Error(`Migration snapshot exceeds the safe atomic-import statement limit (${MIGRATION_MAX_STATEMENTS})`);
		}
		// 投稿を入れるとトリガーが post_events を作るため、投入後は必ず空にする
		// （残すと移行直後に過去投稿の通知が一斉生成される）。
		statements.push(db.prepare('DELETE FROM post_events'));
		clearedTables.push('post_events');
	}
	// D1 batch is a transaction; keep every delete, insert and reference repair
	// in this one batch so failures cannot leave a partially replaced snapshot.
	if (statements.length) await db.batch(statements);
	return {
		counts: Object.fromEntries(MIGRATION_TABLES.map((table) => [table,
			included.has(table) && Array.isArray(snapshot.tables[table]) ? snapshot.tables[table].length : null])),
		imported_tables: MIGRATION_INSERT_ORDER.filter((table) => included.has(table)),
		preserved_tables: MIGRATION_TABLES.filter((table) => !included.has(table) && !cascaded.includes(table)),
		// 置換で親行が消えるため CASCADE で連鎖削除した従属テーブル（データは失われた）。
		cascaded_tables: cascaded,
		// 置換/CASCADE とは独立した移行処理で空にしたテーブル。
		cleared_tables: clearedTables,
		skipped_columns: skippedColumns,
		excluded_tables: Array.isArray(snapshot.excluded_tables) ? snapshot.excluded_tables : MIGRATION_EXCLUDED_TABLES,
	};
}

function normalizeBlockUserId(value) {
	if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) {
		return null;
	}
	const id = Number(value);
	return Number.isInteger(id) && id >= 0 ? id : null;
}

function normalizeBlockList(value, ownerUserId = null) {
	const ownerId = normalizeBlockUserId(ownerUserId);
	if (!Array.isArray(value)) return [];
	return [...new Set(value
		.map(normalizeBlockUserId)
		.filter((id) => id !== null && id !== ownerId))]
		.sort((left, right) => left - right);
}

function normalizeUserRow(row) {
	if (!row) return null;
	const hasPlaceholderHandle = row.handle === '#0000' && isNamespacedNyaitterId(row.auth_provider, row.external_id);
	return {
		id: row.id,
		account_operation: row.account_operation || null,
		scid: row.scid || null,
		handle_id: row.handle_id || null,
		name: row.name || '',
		handle: row.handle && !hasPlaceholderHandle ? row.handle : formatNyaitterId(row.id),
		nyaitter_address: row.nyaitter_address || null,
		auth_provider: row.auth_provider || 'local',
		provider_domain: row.provider_domain || null,
		external_id: row.external_id || null,
		external_profile: parseJsonSafe(row.external_profile, null),
		uuid: row.uuid || null,
		settings: parseJsonSafe(row.settings, {}),
		reward_badges: parseJsonSafe(row.reward_badges, []),
		bio: row.bio || '',
		me: row.bio || '',
		header_image: row.header_image || null,
		icon_data: row.icon_data || null,
		verify: Boolean(row.verify),
		admin: Boolean(row.admin),
		admin_request_excluded: Boolean(row.admin_request_excluded),
		freeze: row.freeze || null,
		shadow: Boolean(row.shadow),
		block: normalizeBlockList(parseJsonSafe(row.block, []), row.id),
		age_estimate: row.age_estimate != null ? Number(row.age_estimate) : null,
		age_source: row.age_source || null,
		age_estimated_at: row.age_estimated_at || null,
		age_samples: Math.max(0, Number(row.age_samples) || 0),
		last_active_at: row.last_active_at || null,
		created_at: row.created_at,
	};
}

function normalizeAuthProviderRow(row) {
	if (!row) return null;
	return {
		id: row.id,
		userId: row.user_id,
		provider: row.provider,
		providerUserId: row.provider_user_id,
		providerProfile: parseJsonSafe(row.provider_profile, {}),
		createdAt: row.created_at || null,
	};
}

function normalizeGroupRow(row) {
	if (!row) return null;
	const ownerId = Number(row.owner_id);
	return {
		id: String(row.id), ownerId, owner_id: ownerId, name: row.name || '', description: row.description || '',
		iconData: row.icon_data ?? null, icon_data: row.icon_data ?? null, headerImage: row.header_image ?? null,
		header_image: row.header_image ?? null, visibility: row.visibility || 'open',
		memberCount: Number(row.member_count) || 0, member_count: Number(row.member_count) || 0,
		deletedAt: row.deleted_at ?? null, deleted_at: row.deleted_at ?? null, createdAt: row.created_at ?? null,
		created_at: row.created_at ?? null, updatedAt: row.updated_at ?? null, updated_at: row.updated_at ?? null,
	};
}

function normalizeGroupRoleRow(row) {
	if (!row) return null;
	const permissions = parseJsonSafe(row.permissions, []);
	return { id: String(row.id), groupId: String(row.group_id), group_id: String(row.group_id), name: row.name || '',
		permissions: Array.isArray(permissions) ? permissions.map(String) : [], isSystem: Boolean(row.is_system), is_system: Boolean(row.is_system),
		sortOrder: Number(row.sort_order) || 0, sort_order: Number(row.sort_order) || 0,
		createdAt: row.created_at ?? null, created_at: row.created_at ?? null, updatedAt: row.updated_at ?? null, updated_at: row.updated_at ?? null };
}

function normalizeGroupMembershipRow(row) {
	if (!row) return null;
	return { groupId: String(row.group_id), group_id: String(row.group_id), userId: Number(row.user_id), user_id: Number(row.user_id),
		roleId: row.role_id ?? null, role_id: row.role_id ?? null, status: row.status || 'active',
		joinedAt: row.joined_at ?? null, joined_at: row.joined_at ?? null, updatedAt: row.updated_at ?? null, updated_at: row.updated_at ?? null };
}

function normalizeGroupInviteRow(row) {
	if (!row) return null;
	return { id: String(row.id), groupId: String(row.group_id), group_id: String(row.group_id), inviterId: Number(row.inviter_id), inviter_id: Number(row.inviter_id),
		inviteeId: Number(row.invitee_id), invitee_id: Number(row.invitee_id), status: row.status || 'pending',
		createdAt: row.created_at ?? null, created_at: row.created_at ?? null, respondedAt: row.responded_at ?? null, responded_at: row.responded_at ?? null };
}

function normalizeGroupJoinRequestRow(row) {
	if (!row) return null;
	return { id: String(row.id), groupId: String(row.group_id), group_id: String(row.group_id), userId: Number(row.user_id), user_id: Number(row.user_id),
		status: row.status || 'pending', reviewedBy: row.reviewed_by ?? null, reviewed_by: row.reviewed_by ?? null,
		createdAt: row.created_at ?? null, created_at: row.created_at ?? null, reviewedAt: row.reviewed_at ?? null, reviewed_at: row.reviewed_at ?? null };
}

function normalizeSpaceRow(row) {
	if (!row) return null;
	return {
        stage_settings: row.stage_settings || null,
		id: String(row.id), ownerId: Number(row.owner_id), owner_id: Number(row.owner_id),
		name: row.name || '', description: row.description || '',
		iconData: row.icon_data ?? null, icon_data: row.icon_data ?? null,
		headerImage: row.header_image ?? null, header_image: row.header_image ?? null,
		visibility: row.visibility || 'public',
		groupId: row.group_id ?? null, group_id: row.group_id ?? null,
		memberCount: Number(row.member_count) || 0, member_count: Number(row.member_count) || 0,
		createdAt: row.created_at ?? null, created_at: row.created_at ?? null,
		updatedAt: row.updated_at ?? null, updated_at: row.updated_at ?? null,
	};
}

function normalizeSpaceChannelRow(row) {
	if (!row) return null;
	return {
		id: String(row.id), spaceId: String(row.space_id), space_id: String(row.space_id),
		name: row.name || '', kind: row.kind || 'text',
		sortOrder: Number(row.sort_order) || 0, sort_order: Number(row.sort_order) || 0,
		createdAt: row.created_at ?? null, created_at: row.created_at ?? null,
	};
}

function normalizeSpaceMemberRow(row) {
	if (!row) return null;
	return {
		spaceId: String(row.space_id), space_id: String(row.space_id),
		userId: Number(row.user_id), user_id: Number(row.user_id),
		role: row.role || 'member', joinedAt: row.joined_at ?? null, joined_at: row.joined_at ?? null,
	};
}


function normalizeConnectInstanceRow(row) {
	if (!row) return null;
	return {
		id: String(row.id), hostId: Number(row.host_id), host_id: Number(row.host_id),
		name: row.name || '', ref: row.ref ?? null,
		type: row.type || 'public',
		groupId: row.group_id ?? null, group_id: row.group_id ?? null,
		tags: (() => { try { const parsed = JSON.parse(row.tags || '[]'); return Array.isArray(parsed) ? parsed.map(String) : []; } catch { return []; } })(),
		memory: row.memory ?? null,
		maxParticipants: row.max_participants ?? null, max_participants: row.max_participants ?? null,
		participantCount: Number(row.participant_count) || 0, participant_count: Number(row.participant_count) || 0,
		createdAt: row.created_at ?? null, created_at: row.created_at ?? null,
		updatedAt: row.updated_at ?? null, updated_at: row.updated_at ?? null,
	};
}

function normalizeConnectParticipantRow(row) {
	if (!row) return null;
	return {
		instanceId: String(row.instance_id), instance_id: String(row.instance_id),
		userId: Number(row.user_id), user_id: Number(row.user_id),
		role: row.role || 'member', joinedAt: row.joined_at ?? null, joined_at: row.joined_at ?? null,
	};
}

function normalizeSpaceMessageRow(row) {
	if (!row) return null;
	return {
		id: Number(row.id), spaceId: String(row.space_id), space_id: String(row.space_id),
		channelId: String(row.channel_id), channel_id: String(row.channel_id),
		userId: Number(row.user_id), user_id: Number(row.user_id),
		content: row.content || '', createdAt: row.created_at ?? null, created_at: row.created_at ?? null,
	};
}

function normalizePostRow(row) {
	if (!row) return null;
	const scheduledOrigin = normalizeScheduledOrigin(row.scheduled_origin ?? row.scheduledOrigin);
	return {
		id: row.id,
		userId: row.user_id,
		user_id: row.user_id,
		content: row.content || '',
		tags: normalizePostTags(row.tags),
		genres: normalizePostGenres(row.genres),
		tagsGeneratedAt: row.tags_generated_at || null,
		tags_generated_at: row.tags_generated_at || null,
		extractionVersion: Math.max(0, Math.trunc(Number(row.extraction_version ?? row.extractionVersion)) || 0),
		extraction_version: Math.max(0, Math.trunc(Number(row.extraction_version ?? row.extractionVersion)) || 0),
		attachments: parseJsonSafe(row.attachments, []),
		mask: Boolean(row.mask),
		maskReason: row.mask_reason ?? row.maskReason ?? null,
		mask_reason: row.mask_reason ?? row.maskReason ?? null,
		language: row.language ?? null,
		lock: Boolean(row.lock),
		ageRating: Number(row.age_rating ?? row.ageRating ?? 0) || 0,
		age_rating: Number(row.age_rating ?? row.ageRating ?? 0) || 0,
		announcement: Boolean(row.announcement),
		groupId: row.group_id ?? null,
		group_id: row.group_id ?? null,
		groupAnnouncement: Boolean(row.group_announcement),
		group_announcement: Boolean(row.group_announcement),
		scheduledAt: row.scheduled_at ?? row.scheduledAt ?? null,
		scheduled_at: row.scheduled_at ?? row.scheduledAt ?? null,
		scheduledOrigin,
		scheduled_origin: scheduledOrigin,
		...JSON.parse(row.post_options ?? '{}'),
		replyControl: row.reply_control ?? row.replyControl ?? 'everyone',
		reply_control: row.reply_control ?? row.replyControl ?? 'everyone',
		replyTo: row.reply_to || null,
		reply_to: row.reply_to || null,
		repostTo: row.repost_to || null,
		repost_to: row.repost_to || null,
		...(row.like_count !== undefined ? { like_count: Number(row.like_count) || 0 } : {}),
		...(row.star_count !== undefined ? { star_count: Number(row.star_count) || 0 } : {}),
		...(row.repost_count !== undefined ? { repost_count: Number(row.repost_count) || 0 } : {}),
		...(row.reply_count !== undefined ? { reply_count: Number(row.reply_count) || 0 } : {}),
		...(row.recommendation_penalty !== undefined ? { recommendation_penalty: Number(row.recommendation_penalty) || 0 } : {}),
		...(row.liked_by_me !== undefined ? { liked_by_me: Boolean(row.liked_by_me) } : {}),
		...(row.starred_by_me !== undefined ? { starred_by_me: Boolean(row.starred_by_me) } : {}),
		author: row.author_id != null
			? normalizeUserRow({
				id: row.author_id,
				name: row.author_name,
				scid: row.author_scid,
				handle: row.author_handle,
				handle_id: row.author_handle_id,
				icon_data: row.author_icon_data,
				bio: row.author_bio,
				header_image: row.author_header_image,
				verify: row.author_verify,
				admin: row.author_admin,
				shadow: row.author_shadow,
				settings: row.author_settings,
				reward_badges: row.author_reward_badges,
				block: row.author_block,
				created_at: row.author_created_at,
			})
			: null,
		createdAt: row.created_at,
		created_at: row.created_at,
	};
}

// 一覧レスポンス用。投稿本体を返す場合だけ、本人リアクションを1クエリで付与する。
// 件数はpostsの非正規化カウンターをそのまま利用し、一覧ごとの集計クエリを発生させない。
async function attachInlinePostMetrics(db, rows, currentUserId) {
	const posts = Array.isArray(rows) ? rows : [];
	const viewerId = Number(currentUserId);
	if (!Number.isSafeInteger(viewerId) || viewerId <= 0 || posts.length === 0) return posts;

	const ids = [...new Set(posts.map((row) => Number(row?.id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
	if (ids.length === 0) return posts;
	const placeholders = ids.map(() => '?').join(', ');
	const { results } = await db.prepare(
		`SELECT post_id, 'like' AS kind FROM likes
		 WHERE user_id = ? AND post_id IN (${placeholders})
		 UNION ALL
		 SELECT post_id, 'star' AS kind FROM stars
		 WHERE user_id = ? AND post_id IN (${placeholders})`
	).bind(viewerId, ...ids, viewerId, ...ids).all();
	const liked = new Set();
	const starred = new Set();
	for (const row of results || []) {
		if (row.kind === 'like') liked.add(Number(row.post_id));
		if (row.kind === 'star') starred.add(Number(row.post_id));
	}
	return posts.map((row) => ({
		...row,
		liked_by_me: liked.has(Number(row.id)),
		starred_by_me: starred.has(Number(row.id)),
	}));
}

async function adjustUserKeywordAffinitiesForTags(db, userId, tags, delta) {
	const normalizedDelta = Number(delta);
	const normalizedTags = normalizePostTags(tags);
	if (!Number.isFinite(normalizedDelta) || normalizedDelta === 0 || normalizedTags.length === 0) return;
	const now = new Date().toISOString();
	const statements = normalizedTags.map((keyword) => db.prepare(
		`INSERT INTO user_keyword_affinities (user_id, keyword, score, updated_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(user_id, keyword) DO UPDATE SET
		 score = MAX(0, user_keyword_affinities.score + excluded.score),
		 updated_at = excluded.updated_at`,
	).bind(Number(userId), keyword, normalizedDelta, now));
	if (statements.length > 0) await db.batch(statements);
	await db.prepare('DELETE FROM user_keyword_affinities WHERE user_id = ? AND score <= 0')
		.bind(Number(userId)).run();
}

async function adjustUserKeywordAffinities(db, userId, postId, delta) {
	const post = await db.prepare('SELECT tags FROM posts WHERE id = ?').bind(Number(postId)).first();
	await adjustUserKeywordAffinitiesForTags(db, userId, post?.tags, delta);
}

async function adjustUserGenreAffinitiesForGenres(db, userId, genres, delta) {
	const normalizedDelta = Number(delta);
	const keys = genreAffinityKeys(genres);
	if (!Number.isFinite(normalizedDelta) || normalizedDelta === 0 || keys.length === 0) return;
	const now = new Date().toISOString();
	const statements = keys.map((genre) => db.prepare(
		`INSERT INTO user_genre_affinities (user_id, genre, score, updated_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(user_id, genre) DO UPDATE SET
		 score = MAX(0, user_genre_affinities.score + excluded.score),
		 updated_at = excluded.updated_at`,
	).bind(Number(userId), genre, normalizedDelta, now));
	if (statements.length > 0) await db.batch(statements);
	await db.prepare('DELETE FROM user_genre_affinities WHERE user_id = ? AND score <= 0')
		.bind(Number(userId)).run();
}

async function adjustUserGenreAffinities(db, userId, postId, delta) {
	const post = await db.prepare('SELECT genres FROM posts WHERE id = ?').bind(Number(postId)).first();
	await adjustUserGenreAffinitiesForGenres(db, userId, post?.genres, delta);
}

function normalizeGroupDmRow(row, viewerId = null) {
	if (!row) return null;
	const member = parseJsonSafe(row.member, []);
	const unread = parseJsonSafe(row.unread, {});
	const post = parseJsonSafe(row.post, []);
	const res = {
		id: row.id,
		state_version: String(row.state_version),
		host_id: row.host_id,
		title: row.title || '',
		icon_data: row.icon_data || null,
		member: Array.isArray(member) ? member.map(Number) : [],
		unread,
		post: Array.isArray(post) ? post : [],
		time: row.time,
		created_at: row.created_at,
	};
	if (viewerId != null) {
		res.unread_count = Number(unread[viewerId] ?? unread[String(viewerId)] ?? 0);
	}
	return res;
}

const ASSIGNED_REPORT_ACCESS_SQL = `EXISTS (
  SELECT 1 FROM users u
  WHERE u.id = r.assigned_admin_id AND COALESCE(u.freeze, '') = ''
    AND CASE WHEN json_extract(r.target_snapshot, '$.post.groupId') IS NULL THEN u.admin = 1
      ELSE EXISTS (
        SELECT 1 FROM group_memberships gm
        JOIN groups g ON g.id = gm.group_id AND g.deleted_at IS NULL
        LEFT JOIN group_roles gr ON gr.id = gm.role_id AND gr.group_id = gm.group_id
        WHERE gm.user_id = u.id AND gm.status = 'active'
          AND g.id = CAST(json_extract(r.target_snapshot, '$.post.groupId') AS TEXT)
          AND (g.owner_id = u.id OR (
            NOT (gr.is_system = 1 AND gr.name = 'owner')
            AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(gr.permissions)
              THEN gr.permissions ELSE '[]' END) WHERE value = 'admin')
          ))
      )
    END
)`;

function normalizeModerationReportRow(row) {
	if (!row) return null;
	return {
		id: Number(row.id),
		reporterUserId: Number(row.reporter_user_id),
		targetKind: row.target_kind,
		targetId: String(row.target_id),
		description: row.description || '',
		targetSnapshot: parseJsonSafe(row.target_snapshot, {}),
		assignmentType: row.assignment_type || 'report',
		status: row.status,
		assignedAdminId: row.assigned_admin_id == null ? null : Number(row.assigned_admin_id),
		assignedAt: row.assigned_at || null,
		excludedAdminIds: Array.isArray(parseJsonSafe(row.excluded_admin_ids, []))
			? parseJsonSafe(row.excluded_admin_ids, []).map(Number).filter(Number.isInteger)
			: [],
		resolution: row.resolution ? parseJsonSafe(row.resolution, null) : null,
		createdAt: row.created_at,
		resolvedAt: row.resolved_at || null,
		claimedAt: row.claimed_at || null,
	};
}

const publicRecommendationPostSql = alias => `${alias}.group_id IS NULL AND COALESCE(${alias}.lock,0) = 0
	AND ${alias}.scheduled_at IS NULL
	AND (CASE WHEN json_valid(${alias}.post_options) THEN
		COALESCE(json_extract(${alias}.post_options,'$.visibility'),'public') = 'public'
		AND (json_type(${alias}.post_options,'$.visibilityTargets') IS NULL OR
			(json_type(${alias}.post_options,'$.visibilityTargets')='array' AND json_array_length(${alias}.post_options,'$.visibilityTargets')=0)) ELSE 0 END)`;
const publicRecommendationActorSql = alias => `${alias}.id > 0 AND COALESCE(${alias}.shadow,0)=0
	AND COALESCE(${alias}.freeze,'')='' AND COALESCE(${alias}.account_operation,'')=''
	AND COALESCE(CASE WHEN json_valid(${alias}.settings) THEN json_extract(${alias}.settings,'$.lock') END,0) IN (0,'false')`;

export default {
	async fetch(request, env, ctx) {
		if (request.method === 'OPTIONS') {
			return new Response(null, {
				status: 204,
				headers: {
					'Access-Control-Allow-Origin': '*',
					'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
					'Access-Control-Allow-Headers': 'Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Api-Key, X-As-User-Id, X-Nyaitter-JS-Version, X-Nyaitter-Extension-Key',
				},
			});
		}

		if (!(await requireAuth(request, env))) {
			return unauthorized('Authentication required');
		}

		const db = env.DB;
		if (!db) {
			return internalError(new Error('D1 binding DB is not configured'));
		}

		const url = new URL(request.url);
		const pathname = url.pathname;
		const method = request.method;

					try {
				const analyticsPath = pathname.match(/^\/users\/(\d+)\/analytics-(posts|followers)$/);
				if (method === 'GET' && analyticsPath) {
					const userId = Number(analyticsPath[1]);
					const since = url.searchParams.get('since');
					if (!Number.isSafeInteger(userId) || !since || !Number.isFinite(Date.parse(since))) return badRequest();
					if (analyticsPath[2] === 'followers') {
						const history = await db.prepare(`SELECT (SELECT day FROM follower_history_start) AS start,
							(SELECT COUNT(*) FROM follows WHERE following_id = ?) AS total,
							(SELECT json_group_array(json_object('date', day, 'delta', delta))
							 FROM follower_daily_changes WHERE user_id = ? AND day >= ?) AS changes`)
							.bind(userId, userId, since.slice(0, 10)).first();
						return json({ ...history, changes: JSON.parse(history.changes) });
					}
					const until = url.searchParams.get('until');
					const afterId = Number(url.searchParams.get('afterId'));
					const limit = Number(url.searchParams.get('limit'));
					if (!until || !Number.isFinite(Date.parse(until)) || !Number.isSafeInteger(afterId) || afterId < 0
						|| !Number.isInteger(limit) || limit < 1 || limit > 100) return badRequest();
					const { results } = await db.prepare(`SELECT id, created_at, impression_raw_count, like_count, star_count,
						repost_count, reply_count FROM posts WHERE user_id = ? AND id > ? AND scheduled_at IS NULL
						AND julianday(created_at) BETWEEN julianday(?) AND julianday(?) ORDER BY id LIMIT ?`)
						.bind(userId, afterId, since, until, limit).all();
					return json(results);
				}
				if (method === 'GET' && pathname === '/sitemap-entries') {
					const limit = Number(url.searchParams.get('limit'));
					if (!Number.isInteger(limit) || limit < 1 || limit > 5000) return badRequest();
					const publicUser = `NOT COALESCE(json_extract(u.settings, '$.lock'), 0)
						AND NOT COALESCE(u.shadow, 0) AND COALESCE(u.freeze, '') = ''`;
					const [users, posts] = await Promise.all([
						db.prepare(`SELECT u.id, u.handle_id FROM users u WHERE ${publicUser}
							ORDER BY u.created_at DESC, u.id DESC LIMIT ?`).bind(limit).all(),
						db.prepare(`SELECT p.id FROM posts p JOIN users u ON u.id = p.user_id WHERE ${publicUser}
							AND p.group_id IS NULL AND p.scheduled_at IS NULL AND NOT COALESCE(p.lock, 0)
							AND NOT COALESCE(p.mask, 0) AND COALESCE(p.age_rating, 0) <= 0
							AND COALESCE(json_extract(p.post_options, '$.visibility'), 'public') = 'public'
							AND COALESCE(json_array_length(p.post_options, '$.visibilityTargets'), 0) = 0
							ORDER BY p.created_at DESC, p.id DESC LIMIT ?`).bind(limit).all(),
					]);
					return json({ users: users.results, posts: posts.results });
				}
				if (method === 'POST' && pathname === '/collections/query') {
					const { operation, values } = await request.json();
					if (typeof operation !== 'string' || !Array.isArray(values)) return badRequest();
					const sql = collectionQueries.collectionQuery(operation, 'sqlite').replace(/\$(\d+)/g, '?$1');
					const { results } = await db.prepare(sql).bind(...values).all();
					return json(results);
				}
				if (method === 'POST' && pathname === '/extension/badges/operator-lookup') {
					const { query } = await request.json();
					const { results } = await db.prepare('SELECT id, name, summary, flavor FROM extension_badges WHERE id = ? OR name = ? ORDER BY (id = ?) DESC LIMIT 2')
						.bind(query, query, query).all();
					return json(results);
				}
				if (method === 'POST' && pathname === '/extension/badges/operator-action') {
					const row = await request.json();
					const result = await db.prepare(`INSERT INTO operator_reward_badge_actions(id,user_id,badge_id,operation,actor,award)
						SELECT ?, u.id, ?, ?, ?, ? FROM users u
						WHERE u.id = ? AND u.account_operation IS NULL AND json(u.reward_badges) = json(?) AND u.created_at IS ?`)
						.bind(row.id, row.badgeId, row.operation, row.actor, row.award == null ? null : JSON.stringify(row.award),
							row.userId, JSON.stringify(row.expected), row.createdAt).run();
					return json(result.meta.changes === 1);
				}
				if (method === 'POST' && pathname === '/extension/badges') {
					const { id, name, keyId, summary = '所定の条件を達成したユーザー', flavor = null } = await request.json();
					return json(await db.prepare(`INSERT INTO extension_badges (id, name, created_by, summary, flavor) VALUES (?, ?, ?, ?, ?)
						ON CONFLICT (id) DO UPDATE SET id = excluded.id
						WHERE extension_badges.name = excluded.name AND extension_badges.summary = excluded.summary
						  AND extension_badges.flavor IS excluded.flavor
						RETURNING id, name, summary, flavor`).bind(id, name, keyId, summary, flavor).first());
				}
				if (method === 'POST' && pathname === '/extension/badges/grant') {
					const { id, userId, keyId } = await request.json();
					const row = await db.prepare(`INSERT INTO extension_badge_grants (badge_id, user_id, granted_by)
						SELECT b.id, u.id, ? FROM extension_badges b, users u
						WHERE b.id = ? AND u.id = ? AND u.account_operation IS NULL AND NOT EXISTS (
							SELECT 1 FROM json_each(u.reward_badges)
							WHERE CASE WHEN type = 'object' THEN json_extract(value, '$.revoked_reward') END = b.id)
						ON CONFLICT (badge_id, user_id) DO UPDATE SET badge_id = excluded.badge_id
						RETURNING badge_id`).bind(keyId, id, userId).first();
					return json(Boolean(row));
				}
				if (method === 'POST' && pathname === '/extension/link-requests') {
					const row = await request.json();
					await db.prepare(`INSERT INTO extension_link_requests (id, user_id, provider, actor, access_token_id, expires_at)
						VALUES (?, ?, ?, ?, ?, ?)`).bind(row.id, row.user_id, row.provider, row.actor, row.access_token_id, row.expires_at).run();
					return json(true);
				}
				if (method === 'POST' && pathname === '/extension/link-requests/get') {
					const { id, userId } = await request.json();
					return json(await db.prepare(`SELECT * FROM extension_link_requests WHERE id = ? AND user_id = ?
						AND consumed_at IS NULL AND julianday(expires_at) > julianday('now')`).bind(id, userId).first());
				}
				if (method === 'POST' && pathname === '/extension/link-requests/consume') {
					const { id, userId } = await request.json();
					const result = await db.prepare(`UPDATE extension_link_requests SET consumed_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?
						AND consumed_at IS NULL AND julianday(expires_at) > julianday('now')`).bind(id, userId).run();
					return json(result.meta.changes === 1);
				}
				if (method === 'POST' && pathname === '/extension/link-requests/release') {
					const { id, userId } = await request.json();
					await db.prepare('UPDATE extension_link_requests SET consumed_at = NULL WHERE id = ? AND user_id = ?').bind(id, userId).run();
					return json(true);
				}
				if (method === 'POST' && pathname === '/mod-logs') {
					let row; try { row = modLogs.normalizeRecord(await request.json(), crypto.randomUUID()); } catch (_) { return badRequest('Invalid mod log'); }
					const inserted = await db.prepare('INSERT INTO mod_logs (id, created_at, actor_type, actor_id, action, target_type, target_id, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id').bind(row.id, row.createdAt, row.actorType, row.actorId, row.action, row.targetType, row.targetId, row.result).first();
					if (!inserted) {
						const existing = await db.prepare('SELECT * FROM mod_logs WHERE id = ?').bind(row.id).first();
						if (!existing || !modLogs.sameRecord(modLogs.mapRow(existing), row)) throw new Error('Mod log ID conflict');
					}
					return json(row);
				}
				if (method === 'POST' && pathname === '/mod-logs/search') {
					let q; try { q = modLogs.query(await request.json(), 'sqlite'); } catch (_) { return badRequest('Invalid filters'); }
					const rows = await db.prepare(q.sql).bind(...q.args).all();
					return json(modLogs.page(rows.results.map(modLogs.mapRow), q.limit));
				}
				const hubListPage = (params) => ({
					limit: Math.max(1, Math.min(Number(params.get('limit')) || 100, 200)),
					offset: Math.max(0, Number(params.get('offset')) || 0),
				});
				const hubListFilter = ({ ownerId = null, likedById = null, query = null, tablePrefix = '' } = {}) => {
					const clauses = [];
					const values = [];
					if (ownerId != null && ownerId !== '' && Number.isSafeInteger(Number(ownerId))) {
						values.push(Number(ownerId));
						clauses.push(`${tablePrefix}owner_id = ?`);
					}
					if (likedById != null && likedById !== '' && Number.isSafeInteger(Number(likedById))) {
						values.push(Number(likedById));
						clauses.push(`EXISTS (SELECT 1 FROM json_each(${tablePrefix}data, '$.likedBy') WHERE CAST(json_each.value AS INTEGER) = ?)`);
					}
					if (query) {
						const escaped = `%${String(query).toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
						values.push(escaped, escaped, escaped);
						clauses.push(`(LOWER(COALESCE(json_extract(${tablePrefix}data, '$.name'), '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(json_extract(${tablePrefix}data, '$.summary'), '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(json_extract(${tablePrefix}data, '$.ownerName'), '')) LIKE ? ESCAPE '\\')`);
					}
					return { where: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', values };
				};
				const hubListOrder = (sort, values, tablePrefix = '') => {
					if (sort === 'latest') return ` ORDER BY ${tablePrefix}created_at DESC, ${tablePrefix}id DESC`;
					const likes = `COALESCE(json_array_length(${tablePrefix}data, '$.likedBy'), 0)`;
					if (sort === 'popular') return ` ORDER BY ${likes} DESC, ${tablePrefix}created_at DESC, ${tablePrefix}id DESC`;
					values.push(Date.now());
					return ` ORDER BY (${likes} + CASE WHEN ${tablePrefix}created_at >= ? - 604800000 THEN 3 WHEN ${tablePrefix}created_at >= ? - 2592000000 THEN 1 ELSE 0 END) DESC, ${tablePrefix}created_at DESC, ${tablePrefix}id DESC`;
				};
				const hubOrderBindFix = (sort, values) => {
					if (sort !== 'latest' && sort !== 'popular') values.push(values[values.length - 1]);
				};
				if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/hub-pocket\/emoji-sets$/)) {
					const pocketUserId = Number(pathname.split('/')[2]);
					const query = url.searchParams.get('query') || null;
					const sort = url.searchParams.get('sort') || '';
					const { limit, offset } = hubListPage(url.searchParams);
					const { where, values } = hubListFilter({ query, tablePrefix: 'hub_emoji_sets.' });
					const order = hubListOrder(sort, values, 'hub_emoji_sets.');
					hubOrderBindFix(sort, values);
					const sql = `SELECT hub_emoji_sets.data FROM hub_emoji_sets
						JOIN hub_pocket_sets ON hub_pocket_sets.set_id = hub_emoji_sets.id
						WHERE hub_pocket_sets.user_id = ?${where ? ` AND ${where.slice(' WHERE '.length)}` : ''}${order}
						LIMIT ? OFFSET ?`;
					const { results } = await db.prepare(sql).bind(pocketUserId, ...values, limit + 1, offset).all();
					const items = (results || []).map((row) => parseJsonSafe(row.data, null)).filter(Boolean);
					return json({ items: items.slice(0, limit), hasMore: items.length > limit });
				}
				const hubPocketMatch = /^\/users\/(\d+)\/hub-pocket(?:\/([A-Za-z0-9_-]{1,40}))?$/.exec(pathname);
				if (hubPocketMatch && (method === 'GET' || method === 'POST' || method === 'DELETE')) {
					const pocketUserId = Number(hubPocketMatch[1]);
					const listPocket = async () => {
						const rows = await db.prepare('SELECT set_id FROM hub_pocket_sets WHERE user_id = ? ORDER BY created_at ASC, set_id ASC').bind(pocketUserId).all();
						return (rows.results || []).map((row) => row.set_id);
					};
					if (method === 'POST') {
						let body; try { body = await request.json(); } catch (_) { return badRequest('Invalid pocket'); }
						const setIds = [...new Set((Array.isArray(body.setIds) ? body.setIds : [])
							.filter((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(id)))];
						if (setIds.length > 1000) return badRequest('Too many setIds');
						const createdAt = Number(body.createdAt) || Date.now();
						if (setIds.length > 0) {
							await db.batch(setIds.map((setId, index) => db.prepare(
								'INSERT INTO hub_pocket_sets (user_id, set_id, created_at) VALUES (?, ?, ?) ON CONFLICT(user_id, set_id) DO NOTHING',
							).bind(pocketUserId, setId, createdAt + index)));
						}
					} else if (method === 'DELETE') {
						if (!hubPocketMatch[2]) return badRequest('Invalid pocket');
						await db.prepare('DELETE FROM hub_pocket_sets WHERE user_id = ? AND set_id = ?')
							.bind(pocketUserId, hubPocketMatch[2]).run();
					}
					return json({ setIds: await listPocket() });
				}
				const hubResourceMatch = /^\/hub\/(emoji-sets|themes)(?:\/(batch|[A-Za-z0-9_-]{1,80}))?$/.exec(pathname);
				if (hubResourceMatch) {
					const table = hubResourceMatch[1] === 'emoji-sets' ? 'hub_emoji_sets' : 'hub_themes';
					const key = hubResourceMatch[2] || null;
					if (!key && method === 'GET') {
						const ownerId = url.searchParams.get('ownerId');
						const likedById = url.searchParams.get('likedById');
						const query = url.searchParams.get('query') || null;
						const sort = url.searchParams.get('sort') || '';
						const { limit, offset } = hubListPage(url.searchParams);
						const { where, values } = hubListFilter({ ownerId, likedById, query });
						const order = hubListOrder(sort, values);
						hubOrderBindFix(sort, values);
						const { results } = await db.prepare(
							`SELECT data FROM ${table}${where}${order} LIMIT ? OFFSET ?`,
						).bind(...values, limit + 1, offset).all();
						const items = (results || []).map((row) => parseJsonSafe(row.data, null)).filter(Boolean);
						return json({ items: items.slice(0, limit), hasMore: items.length > limit });
					}
					if (key === 'batch' && table === 'hub_emoji_sets' && method === 'POST') {
						const body = await request.json();
						const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(String).filter(Boolean))];
						if (ids.length === 0) return json([]);
						const placeholders = ids.map(() => '?').join(', ');
						const { results } = await db.prepare(`SELECT data FROM hub_emoji_sets WHERE id IN (${placeholders})`).bind(...ids).all();
						return json((results || []).map((row) => parseJsonSafe(row.data, null)).filter(Boolean));
					}
					if (key && key !== 'batch' && method === 'GET') {
						const row = await db.prepare(`SELECT data FROM ${table} WHERE id = ?`).bind(key).first();
						return json(row ? parseJsonSafe(row.data, null) : null);
					}
					if (!key && method === 'POST') {
						const record = await request.json();
						if (!record || !record.id || record.ownerId == null) return badRequest('Invalid hub record');
						const createdAt = Number(record.createdAt) || Date.now();
						const normalized = { ...record, id: String(record.id), ownerId: Number(record.ownerId), createdAt };
						await db.prepare(
							`INSERT INTO ${table} (id, owner_id, created_at, data) VALUES (?, ?, ?, ?)`,
						).bind(normalized.id, normalized.ownerId, normalized.createdAt, JSON.stringify(normalized)).run();
						return json(normalized);
					}
					if (key && key !== 'batch' && method === 'PUT') {
						const record = await request.json();
						if (!record) return badRequest('Invalid hub record');
						const normalized = { ...record, id: key };
						const res = await db.prepare(`UPDATE ${table} SET data = ? WHERE id = ?`)
							.bind(JSON.stringify(normalized), key).run();
						return json(res.meta.changes ? normalized : null);
					}
					if (key && key !== 'batch' && method === 'DELETE') {
						const res = await db.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(key).run();
						return json({ deleted: res.meta.changes > 0 });
					}
				}
				if (method === 'POST' && pathname.startsWith('/post-drafts/')) {
					try {
						const result = await postDrafts.handleD1(db, pathname.slice('/post-drafts/'.length), await request.json());
						return json(result.data, result.status);
					} catch (_) {
						return json({ error: 'draft_sync_unavailable' }, 503);
					}
				}
				if (method === 'POST' && pathname === '/signup-invites') {
					const body = await request.json();
					const codeHash = body?.codeHash;
					const expiresInSeconds = Number(body?.expiresInSeconds);
					const verifiedLimit = body?.verifiedLimit === undefined ? 3 : Number(body.verifiedLimit);
					const issuerRaw = body?.issuerUserId ?? null;
					const isHash = typeof codeHash === 'string' && codeHash.length === 64 && /^[0-9a-f]+$/.test(codeHash);
					if (!isHash) return badRequest('Invalid signup invite hash');
					if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds < 1) {
						return badRequest('Invalid signup invite expiry');
					}
					if (!Number.isSafeInteger(verifiedLimit) || verifiedLimit < 0) {
						return badRequest('Invalid verified signup invite limit');
					}
					const issuerId = issuerRaw === null ? null : Number(issuerRaw);
					if (issuerId !== null && (!Number.isInteger(issuerId) || issuerId < 1 || issuerId > 2147483647)) {
						return json({ error: 'invite_issue_forbidden' }, 403);
					}
					const nowMs = Date.now();
					if (issuerId !== null) {
						const issuer = await db.prepare(
							'SELECT admin, verify, freeze, account_operation, auth_provider, settings FROM users WHERE id = ? LIMIT 1',
						).bind(issuerId).first();
						const isAdmin = Boolean(issuer?.admin);
						const isVerify = Boolean(issuer?.verify);
						const settings = parseJsonSafe(issuer?.settings, {});
						const isImposterUser = issuer?.auth_provider === 'imposter' || Boolean(settings?.imposter);
						if (!issuer || issuer.freeze || issuer.account_operation || isImposterUser || (!isAdmin && !isVerify)) {
							return json({ error: 'invite_issue_forbidden' }, 403);
						}
						if (!isAdmin) {
							if (verifiedLimit === 0) return json({ error: 'invite_issue_limit' }, 429);
							const cutoffIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
							const blocked = await db.prepare(
								`SELECT issued_at FROM signup_invites
								 WHERE issuer_user_id = ? AND issued_at > ?
								 ORDER BY issued_at DESC LIMIT 1 OFFSET ?`,
							).bind(issuerId, cutoffIso, verifiedLimit - 1).first();
							if (blocked?.issued_at) {
								const retryAfterSeconds = Math.max(1, Math.ceil((Date.parse(blocked.issued_at) + 24 * 60 * 60 * 1000 - nowMs) / 1000));
								return json({ error: 'invite_issue_limit', retryAfterSeconds }, 429);
							}
						}
					}
					const issuedAt = new Date(nowMs).toISOString();
					const expiresAt = new Date(nowMs + expiresInSeconds * 1000).toISOString();
					const res = await db.prepare(
						`INSERT INTO signup_invites (code_hash, issuer_user_id, issued_at, expires_at)
						 VALUES (?, ?, ?, ?) ON CONFLICT(code_hash) DO NOTHING`,
					).bind(codeHash, issuerId, issuedAt, expiresAt).run();
					if (!res.meta.changes) return json({ error: 'invite_code_conflict' }, 409);
					return json({ expiresAt });
				}

				if (method === 'POST' && pathname === '/signup-invites/redeem') {
					const body = await request.json();
					const codeHash = body?.codeHash;
					const isHash = typeof codeHash === 'string' && codeHash.length === 64 && /^[0-9a-f]+$/.test(codeHash);
					if (!isHash) return json({ redeemed: false });
					const nowIso = new Date().toISOString();
					const res = await db.prepare(
						`UPDATE signup_invites SET redeemed_at = ?
						 WHERE code_hash = ? AND redeemed_at IS NULL AND expires_at > ?`,
					).bind(nowIso, codeHash, nowIso).run();
					return json({ redeemed: res.meta.changes > 0, redeemedAt: res.meta.changes > 0 ? nowIso : null });
				}

				if (method === 'POST' && pathname === '/signup-invites/release') {
					const body = await request.json();
					const codeHash = body?.codeHash;
					const redeemedAt = body?.redeemedAt;
					const isHash = typeof codeHash === 'string' && codeHash.length === 64 && /^[0-9a-f]+$/.test(codeHash);
					if (!isHash || !redeemedAt) return json({ released: false });
					const res = await db.prepare(
						`UPDATE signup_invites SET redeemed_at = NULL WHERE code_hash = ? AND redeemed_at = ?`,
					).bind(codeHash, String(redeemedAt)).run();
					return json({ released: res.meta.changes > 0 });
				}

				if (method === 'POST' && pathname === '/translations') {
					let body; try { body = await request.json(); } catch (_) { return badRequest('Invalid translation'); }
					const row = {
						sourceText: String(body.sourceText || ''),
						sourceNormalized: String(body.sourceNormalized || ''),
						sourceLanguage: String(body.sourceLanguage || ''),
						targetLanguage: String(body.targetLanguage || ''),
						translatedText: String(body.translatedText || ''),
					};
					const terms = Array.isArray(body.terms) ? body.terms.map((term) => String(term)) : [];
					const existing = await db.prepare('SELECT id FROM translations WHERE source_hash = ? AND target_language = ? LIMIT 1')
						.bind(String(body.sourceHash || ''), row.targetLanguage).first();
					const id = existing ? String(existing.id) : String(body.id || crypto.randomUUID());
					const write = existing
						? db.prepare('UPDATE translations SET source_text = ?, source_normalized = ?, norm_length = ?, bigram_count = ?, source_language = ?, translated_text = ? WHERE id = ?')
							.bind(row.sourceText, row.sourceNormalized, row.sourceNormalized.length, Number(body.bigramCount) || 0, row.sourceLanguage, row.translatedText, id)
						: db.prepare('INSERT INTO translations (id, source_hash, source_text, source_normalized, norm_length, bigram_count, source_language, target_language, translated_text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
							.bind(id, String(body.sourceHash || ''), row.sourceText, row.sourceNormalized, row.sourceNormalized.length, Number(body.bigramCount) || 0, row.sourceLanguage, row.targetLanguage, row.translatedText, Number(body.createdAt) || Date.now());
					const statements = [
						write,
						...terms.map((term) => db.prepare('INSERT INTO translation_terms (translation_id, term) VALUES (?, ?) ON CONFLICT DO NOTHING').bind(id, term)),
					];
					await db.batch(statements);
					return json(row);
				}
				if (method === 'POST' && pathname === '/translations/exact') {
					let body; try { body = await request.json(); } catch (_) { return badRequest('Invalid query'); }
					const found = await db.prepare('SELECT source_text AS sourceText, source_normalized AS sourceNormalized, source_language AS sourceLanguage, target_language AS targetLanguage, translated_text AS translatedText FROM translations WHERE source_hash = ? AND target_language = ? LIMIT 1')
						.bind(String(body.sourceHash || ''), String(body.targetLanguage || '')).first();
					return json(found || null);
				}
				if (method === 'POST' && pathname === '/translations/candidates') {
					let body; try { body = await request.json(); } catch (_) { return badRequest('Invalid query'); }
					const terms = Array.isArray(body.terms) ? body.terms.map((term) => String(term)) : [];
					if (!terms.length) return json([]);
					const targetLanguage = String(body.targetLanguage || '');
					const sourceLanguage = body.sourceLanguage ? String(body.sourceLanguage) : null;
					const minLength = Number(body.minLength) || 0;
					const maxLength = Number(body.maxLength) || 9007199254740991;
					const termCount = Number(body.termCount) || terms.length;
					const sharedById = new Map();
					for (let i = 0; i < terms.length; i += 90) {
						const chunk = terms.slice(i, i + 90);
						const placeholders = chunk.map(() => '?').join(', ');
						let sql = `SELECT tt.translation_id AS translationId, COUNT(*) AS shared FROM translation_terms tt JOIN translations t ON t.id = tt.translation_id WHERE tt.term IN (${placeholders}) AND t.target_language = ? AND t.norm_length BETWEEN ? AND ?`;
						const binds = [...chunk, targetLanguage, minLength, maxLength];
						if (sourceLanguage) { sql += ' AND t.source_language = ?'; binds.push(sourceLanguage); }
						sql += ' GROUP BY tt.translation_id';
						const rows = await db.prepare(sql).bind(...binds).all();
						for (const counted of rows.results || []) {
							sharedById.set(counted.translationId, (sharedById.get(counted.translationId) || 0) + counted.shared);
						}
					}
					const ids = [...sharedById.keys()];
					if (!ids.length) return json([]);
					const found = [];
					for (let i = 0; i < ids.length; i += 90) {
						const chunk = ids.slice(i, i + 90);
						const placeholders = chunk.map(() => '?').join(', ');
						const rows = await db.prepare(`SELECT id, source_text AS sourceText, source_normalized AS sourceNormalized, source_language AS sourceLanguage, target_language AS targetLanguage, translated_text AS translatedText, bigram_count AS bigramCount FROM translations WHERE id IN (${placeholders})`).bind(...chunk).all();
						found.push(...(rows.results || []));
					}
					return json(found
						.map((row) => ({ row, shared: sharedById.get(row.id) || 0 }))
						.filter(({ row, shared }) => shared * 10 >= 3 * (termCount + (Number(row.bigramCount) || 0)))
						.sort((a, b) => b.shared - a.shared)
						.slice(0, 50)
						.map(({ row }) => row));
				}
				if (method === 'GET' && pathname === '/migration/snapshot') {
					return json(await exportMigrationSnapshot(db));
				}
				if (method === 'GET' && pathname === '/migration/dm-send-requests-v1') {
					await db.prepare('SELECT dm_id, sender_id, request_id, request_hash, response_message FROM group_dm_send_requests LIMIT 0').all();
					return json({ supported: true });
				}

				if (method === 'POST' && pathname === '/migration/snapshot/import') {
					const body = await request.json();
					if (body?.replace !== true) return badRequest('replace must be true');
					return json(await importMigrationSnapshot(db, body.snapshot));
				}

				if (method === 'POST' && pathname === '/sessions') {

				const body = await request.json();
				const userId = Number(body.userId);
				const token = body.token || crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
				const sessionId = body.sessionId || crypto.randomUUID();
				const expiresAt = body.expiresAt || new Date(Date.now() + 30 * 86400000).toISOString();
				const ipHash = body.ipHash || null;
				const ipMasked = body.ipMasked || '不明なIPアドレス';
				const userAgent = body.userAgent || '不明な端末';
				const createdAt = new Date().toISOString();

				await db.prepare(
					`INSERT INTO sessions (session_id, token, user_id, ip_hash, ip_masked, user_agent, expires_at, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
				).bind(sessionId, token, userId, ipHash, ipMasked, userAgent, expiresAt, createdAt).run();

				return json({
					session_id: sessionId,
					token,
					user_id: userId,
					ip_hash: ipHash,
					ip_masked: ipMasked,
					user_agent: userAgent,
					expires_at: expiresAt,
					created_at: createdAt,
				});
			}

			if (method === 'GET' && pathname.startsWith('/sessions/token/')) {
				const token = decodeURIComponent(pathname.slice('/sessions/token/'.length));
				const now = new Date().toISOString();
				const row = await db.prepare(
					`SELECT * FROM sessions WHERE token = ? AND expires_at > ? LIMIT 1`
				).bind(token, now).first();

				if (!row) {
					// Clean up expired sessions asynchronously
					ctx?.waitUntil?.(db.prepare('DELETE FROM sessions WHERE token = ? AND expires_at <= ?').bind(token, now).run());
					return json(null);
				}
				return json(row);
			}

			if (method === 'GET' && pathname.startsWith('/sessions/token-user/')) {
				const token = decodeURIComponent(pathname.slice('/sessions/token-user/'.length));
				const now = new Date().toISOString();
				const row = await db.prepare(
					`SELECT s.session_id, s.token, s.user_id, s.ip_hash, s.ip_masked,
							s.user_agent, s.expires_at, s.created_at AS session_created_at,
							u.*
					 FROM sessions s INNER JOIN users u ON u.id = s.user_id
					 WHERE s.token = ? AND s.expires_at > ? LIMIT 1`
				).bind(token, now).first();
				if (!row) {
					ctx?.waitUntil?.(db.prepare('DELETE FROM sessions WHERE token = ? AND expires_at <= ?').bind(token, now).run());
					return json(null);
				}
				return json({
					session: {
						session_id: row.session_id,
						token: row.token,
						user_id: row.user_id,
						expires_at: row.expires_at,
						created_at: row.session_created_at,
						ip_hash: row.ip_hash,
						ip_masked: row.ip_masked,
						user_agent: row.user_agent,
					},
					user: normalizeUserRow(row),
				});
			}

			if (method === 'POST' && pathname === '/sessions/users-by-tokens') {
				const body = await request.json().catch(() => ({}));
				const tokens = Array.isArray(body?.tokens) ? body.tokens.map(String).filter(Boolean) : [];
				if (tokens.length === 0) return json([]);
				const placeholders = tokens.map(() => '?').join(',');
				const now = new Date().toISOString();
				const { results } = await db.prepare(
					`SELECT s.session_id, s.token, s.user_id, s.ip_hash, s.ip_masked,
							s.user_agent, s.expires_at, s.created_at AS session_created_at,
							u.*
					 FROM sessions s INNER JOIN users u ON u.id = s.user_id
					 WHERE s.token IN (${placeholders}) AND s.expires_at > ?`
				).bind(...tokens, now).all();
				return json((results || []).map((row) => ({
					session: {
						id: row.session_id,
						token: row.token,
						userId: row.user_id,
						expiresAt: row.expires_at,
						createdAt: row.session_created_at,
						ipHash: row.ip_hash,
						ipMasked: row.ip_masked,
						userAgent: row.user_agent,
					},
					user: normalizeUserRow(row),
				})));
			}

			if (method === 'POST' && pathname === '/sessions/invalidate') {
				const body = await request.json();
				const token = String(body.token || '');
				const res = await db.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
				return json({ success: res.meta.changes > 0 });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/sessions$/)) {
				const userId = Number(pathname.split('/')[2]);
				const now = new Date().toISOString();
				const { results } = await db.prepare(
					`SELECT * FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 200`
				).bind(userId, now).all();
				return json(results || []);
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/sessions\/invalidate-all$/)) {
				const userId = Number(pathname.split('/')[2]);
				const res = await db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
				return json({ count: res.meta.changes });
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/sessions\/invalidate-ip$/)) {
				const userId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const ipHash = String(body.ipHash || '');
				const res = await db.prepare('DELETE FROM sessions WHERE user_id = ? AND ip_hash = ?').bind(userId, ipHash).run();
				return json({ count: res.meta.changes });
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/trusted-ips$/)) {
				const userId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const ipHash = String(body.ipHash);
				const ipMasked = String(body.ipMasked || '不明なIPアドレス');
				const now = new Date().toISOString();

				await db.prepare(
					`INSERT INTO trusted_login_ips (user_id, ip_hash, ip_masked, created_at, last_used_at)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT(user_id, ip_hash) DO UPDATE SET ip_masked = excluded.ip_masked, last_used_at = excluded.last_used_at`
				).bind(userId, ipHash, ipMasked, now, now).run();

				return json({ userId, ipHash, ipMasked, createdAt: now, lastUsedAt: now });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/trusted-ips\/count$/)) {
				const userId = Number(pathname.split('/')[2]);
				const row = await db.prepare('SELECT COUNT(*) as count FROM trusted_login_ips WHERE user_id = ?').bind(userId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/trusted-ips\/([^/]+)$/)) {
				const parts = pathname.split('/');
				const userId = Number(parts[2]);
				const ipHash = decodeURIComponent(parts[4]);
				const row = await db.prepare('SELECT * FROM trusted_login_ips WHERE user_id = ? AND ip_hash = ?').bind(userId, ipHash).first();
				if (!row) return json(null);
				return json({ userId: row.user_id, ipHash: row.ip_hash, ipMasked: row.ip_masked, createdAt: row.created_at, lastUsedAt: row.last_used_at });
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/trusted-ips\/([^/]+)\/revoke$/)) {
				const parts = pathname.split('/');
				const userId = Number(parts[2]);
				const ipHash = decodeURIComponent(parts[4]);
				const res = await db.prepare('DELETE FROM trusted_login_ips WHERE user_id = ? AND ip_hash = ?').bind(userId, ipHash).run();
				return json({ success: res.meta.changes > 0 });
			}

			if (method === 'POST' && pathname === '/login-approvals') {
				const body = await request.json();
				const id = body.id || crypto.randomUUID();
				const userId = Number(body.userId);
				const ipHash = body.ipHash || null;
				const ipMasked = body.ipMasked || '不明なIPアドレス';
				const userAgent = body.userAgent || '不明な端末';
				const pollTokenHash = String(body.pollTokenHash);
				const authProvider = body.authProvider ? String(body.authProvider).toLowerCase() : null;
				const expiresAt = body.expiresAt || new Date(Date.now() + 10 * 60000).toISOString();
				const createdAt = new Date().toISOString();

				await db.prepare(
					`INSERT INTO login_approvals (id, user_id, ip_hash, ip_masked, user_agent, auth_provider, poll_token_hash, status, expires_at, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
				).bind(id, userId, ipHash, ipMasked, userAgent, authProvider, pollTokenHash, expiresAt, createdAt).run();

				return json({ id, userId, ipHash, ipMasked, userAgent, authProvider, pollTokenHash, status: 'pending', expiresAt, createdAt });
			}

			if (method === 'GET' && pathname.match(/^\/login-approvals\/([^/]+)$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				const now = new Date().toISOString();
				await db.prepare("UPDATE login_approvals SET status = 'expired' WHERE id = ? AND status = 'pending' AND expires_at <= ?").bind(id, now).run();
				const row = await db.prepare('SELECT * FROM login_approvals WHERE id = ?').bind(id).first();
				return json(row || null);
			}

			if (method === 'POST' && pathname.match(/^\/login-approvals\/([^/]+)\/poll$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const now = new Date().toISOString();
				await db.prepare("UPDATE login_approvals SET status = 'expired' WHERE id = ? AND status = 'pending' AND expires_at <= ?").bind(id, now).run();
				const row = await db.prepare('SELECT * FROM login_approvals WHERE id = ? AND poll_token_hash = ?').bind(id, String(body.pollTokenHash)).first();
				return json(row || null);
			}

			if (method === 'POST' && pathname.match(/^\/login-approvals\/([^/]+)\/decision$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId);
				const decision = body.decision === 'approve' ? 'approved' : 'denied';
				const now = new Date().toISOString();

				const res = await db.prepare(
					`UPDATE login_approvals SET status = ?, decided_at = ?
					 WHERE id = ? AND user_id = ? AND status = 'pending' AND expires_at > ?`
				).bind(decision, now, id, userId, now).run();

				if (res.meta.changes > 0) {
					const row = await db.prepare('SELECT * FROM login_approvals WHERE id = ?').bind(id).first();
					return json(row);
				}
				const existing = await db.prepare('SELECT * FROM login_approvals WHERE id = ?').bind(id).first();
				return json(existing && Number(existing.user_id) === userId ? existing : null);
			}

			if (method === 'POST' && pathname.match(/^\/login-approvals\/([^/]+)\/consume$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const now = new Date().toISOString();

				const res = await db.prepare(
					`UPDATE login_approvals SET status = 'consumed', consumed_at = ?
					 WHERE id = ? AND poll_token_hash = ? AND status = 'approved' AND expires_at > ?`
				).bind(now, id, String(body.pollTokenHash), now).run();
				// changes=0 は「既に消費済み」「トークン不一致」「承認後に期限切れ」。
				// 行を返すと同じ poll token で2つ目のセッションが発行される（Postgres は RETURNING で null）。
				if (res.meta.changes === 0) return json(null);

				const row = await db.prepare('SELECT * FROM login_approvals WHERE id = ?').bind(id).first();
				return json(row || null);
			}

			if (method === 'POST' && pathname === '/device-login-requests') {
				const body = await request.json();
				const id = body.id || crypto.randomUUID();
				const codeHash = String(body.codeHash);
				const ipHash = body.ipHash || null;
				const ipMasked = body.ipMasked || '不明なIPアドレス';
				const userAgent = body.userAgent || '不明な端末';
				const pollTokenHash = String(body.pollTokenHash);
				const expiresAt = body.expiresAt || new Date(Date.now() + 10 * 60000).toISOString();
				const createdAt = new Date().toISOString();

				await db.prepare(
					`INSERT INTO device_login_requests (id, code_hash, ip_hash, ip_masked, user_agent, poll_token_hash, status, expires_at, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
				).bind(id, codeHash, ipHash, ipMasked, userAgent, pollTokenHash, expiresAt, createdAt).run();

				return json({ id, codeHash, userId: null, ipHash, ipMasked, userAgent, pollTokenHash, status: 'pending', expiresAt, createdAt });
			}

			if (method === 'GET' && pathname.match(/^\/device-login-requests\/([^/]+)$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				const now = new Date().toISOString();
				await db.prepare("UPDATE device_login_requests SET status = 'expired' WHERE id = ? AND status = 'pending' AND expires_at <= ?").bind(id, now).run();
				const row = await db.prepare('SELECT * FROM device_login_requests WHERE id = ?').bind(id).first();
				return json(row || null);
			}

			if (method === 'POST' && pathname.match(/^\/device-login-requests\/([^/]+)\/poll$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const now = new Date().toISOString();
				await db.prepare("UPDATE device_login_requests SET status = 'expired' WHERE id = ? AND status = 'pending' AND expires_at <= ?").bind(id, now).run();
				const row = await db.prepare('SELECT * FROM device_login_requests WHERE id = ? AND poll_token_hash = ?').bind(id, String(body.pollTokenHash)).first();
				return json(row || null);
			}

			if (method === 'POST' && pathname === '/device-login-requests/by-code') {
				const body = await request.json();
				const now = new Date().toISOString();
				await db.prepare("UPDATE device_login_requests SET status = 'expired' WHERE code_hash = ? AND status = 'pending' AND expires_at <= ?").bind(String(body.codeHash), now).run();
				const row = await db.prepare("SELECT * FROM device_login_requests WHERE code_hash = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1").bind(String(body.codeHash)).first();
				return json(row || null);
			}

			if (method === 'POST' && pathname.match(/^\/device-login-requests\/([^/]+)\/decision$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId);
				const decision = body.decision === 'approve' ? 'approved' : 'denied';
				const now = new Date().toISOString();

				const res = await db.prepare(
					`UPDATE device_login_requests SET status = ?, user_id = ?, decided_at = ?
					 WHERE id = ? AND status = 'pending' AND expires_at > ?`
				).bind(decision, userId, now, id, now).run();

				if (res.meta.changes > 0) {
					const row = await db.prepare('SELECT * FROM device_login_requests WHERE id = ?').bind(id).first();
					return json(row);
				}
				const existing = await db.prepare('SELECT * FROM device_login_requests WHERE id = ?').bind(id).first();
				return json(existing || null);
			}

			if (method === 'POST' && pathname.match(/^\/device-login-requests\/([^/]+)\/consume$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const now = new Date().toISOString();

				const res = await db.prepare(
					`UPDATE device_login_requests SET status = 'consumed', consumed_at = ?
					 WHERE id = ? AND poll_token_hash = ? AND status = 'approved' AND expires_at > ?`
				).bind(now, id, String(body.pollTokenHash), now).run();
				if (res.meta.changes === 0) return json(null);

				const row = await db.prepare('SELECT * FROM device_login_requests WHERE id = ?').bind(id).first();
				return json(row || null);
			}

			if (method === 'POST' && pathname === '/account-recovery') {
				const body = await request.json();
				const id = body.id || crypto.randomUUID();
				const userId = Number(body.userId);
				const ipHash = String(body.ipHash);
				const ipMasked = body.ipMasked || '不明なIPアドレス';
				const userAgent = body.userAgent || '不明な端末';
				const authProvider = String(body.authProvider || '').toLowerCase();
				const requestTokenHash = String(body.requestTokenHash);
				const trustScore = Number(body.trustScore || 0);
				const waitUntil = body.waitUntil;
				const now = new Date().toISOString();

				try {
					await db.prepare(
						`INSERT INTO account_recovery_requests
						 (id, user_id, ip_hash, ip_masked, user_agent, auth_provider, request_token_hash, status, trust_score, wait_until, started_at, last_notified_at, notified_count)
						 VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?, 1)`
					).bind(id, userId, ipHash, ipMasked, userAgent, authProvider, requestTokenHash, trustScore, waitUntil, now, now).run();
				} catch (error) {
					if (/unique|constraint/i.test(String(error?.message || ''))) {
						return json({ error: 'account_recovery_in_progress' }, 409);
					}
					throw error;
				}

				const row = await db.prepare('SELECT * FROM account_recovery_requests WHERE id = ?').bind(id).first();
				return json(row || null);
			}

			if (method === 'GET' && pathname === '/account-recovery/waiting') {
				// 復旧を完了できる token/ip_hash は一覧の呼び出し側が読まない列なので返さない。
				// 述語と並び順は PG と同じく SQL 側で選ぶ。絞り込みを外へ出すと、LIMIT で
				// 切り落とされた行に期限到来の依頼が埋もれて自動承認が進まない。
				const mode = url.searchParams.get('mode');
				const cutoffTime = new Date(url.searchParams.get('cutoff') || '').getTime();
				if (!Number.isFinite(cutoffTime)) return badRequest('Invalid account recovery cutoff');

				let sql = '';
				if (mode === 'due') {
					sql = `SELECT id, user_id, status, wait_until, started_at, last_notified_at, notified_count
						 FROM account_recovery_requests
						 WHERE status = 'waiting' AND wait_until <= ?
						 ORDER BY wait_until ASC
						 LIMIT 50`;
				} else if (mode === 'notify') {
					const maxNotifications = Number(url.searchParams.get('maxNotifications'));
					const hasMax = Number.isFinite(maxNotifications) && maxNotifications > 0;
					sql = `SELECT id, user_id, status, wait_until, started_at, last_notified_at, notified_count
						 FROM account_recovery_requests
						 WHERE status = 'waiting' AND (last_notified_at IS NULL OR last_notified_at <= ?)${hasMax ? ' AND notified_count < ?' : ''}
						 ORDER BY started_at ASC
						 LIMIT 50`;
					const { results } = await db.prepare(sql).bind(...(hasMax
						? [new Date(cutoffTime).toISOString(), Math.trunc(maxNotifications)]
						: [new Date(cutoffTime).toISOString()])).all();
					return json(results || []);
				} else {
					return badRequest('Invalid account recovery mode');
				}

				const { results } = await db.prepare(sql).bind(new Date(cutoffTime).toISOString()).all();
				return json(results || []);
			}

			if (method === 'POST' && pathname === '/account-recovery/active') {
				const body = await request.json();
				const userId = Number(body.userId);
				const ipHash = String(body.ipHash);
				const row = await db.prepare(
					"SELECT * FROM account_recovery_requests WHERE user_id = ? AND ip_hash = ? AND status = 'waiting' ORDER BY started_at DESC LIMIT 1"
				).bind(userId, ipHash).first();
				return json(row || null);
			}

			if (method === 'GET' && pathname === '/account-recovery/open') {
				const userId = Number(url.searchParams.get('userId'));
				if (!Number.isSafeInteger(userId) || userId <= 0) return badRequest('Invalid user id');
				const row = await db.prepare(
					"SELECT * FROM account_recovery_requests WHERE user_id = ? AND status IN ('waiting', 'approved') ORDER BY started_at DESC LIMIT 1"
				).bind(userId).first();
				return json(row || null);
			}

			if (method === 'POST' && pathname.match(/^\/account-recovery\/([^/]+)\/token-check$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const row = await db.prepare('SELECT * FROM account_recovery_requests WHERE id = ? AND request_token_hash = ?').bind(id, String(body.requestTokenHash)).first();
				return json(row || null);
			}

			if (method === 'POST' && pathname.match(/^\/account-recovery\/([^/]+)\/token$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const res = await db.prepare("UPDATE account_recovery_requests SET request_token_hash = ? WHERE id = ? AND status = 'waiting'").bind(String(body.requestTokenHash), id).run();
				// Postgres の RETURNING と同じ契約にする。適用できなかった場合は行を返さない。
				if (res.meta.changes === 0) return json(null);
				const row = await db.prepare('SELECT * FROM account_recovery_requests WHERE id = ?').bind(id).first();
				return json(row || null);
			}

			if (method === 'POST' && pathname.match(/^\/account-recovery\/([^/]+)\/notified$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const notifiedAt = body.notifiedAt || new Date().toISOString();
				await db.prepare('UPDATE account_recovery_requests SET last_notified_at = ?, notified_count = notified_count + 1 WHERE id = ?').bind(notifiedAt, id).run();
				return json({ success: true });
			}

			if (method === 'POST' && pathname.match(/^\/account-recovery\/([^/]+)\/decision$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				if (body.decision !== 'approve' && body.decision !== 'block') {
					return badRequest('Invalid recovery decision');
				}
				const userId = Number(body.userId);
				const status = body.decision === 'approve' ? 'approved' : 'blocked';
				const now = new Date().toISOString();
				const res = await db.prepare(
					"UPDATE account_recovery_requests SET status = ?, decided_at = ?, decided_by = 'user' WHERE id = ? AND user_id = ? AND (status = 'waiting' OR (status = 'approved' AND ? = 'blocked'))"
				).bind(status, now, id, userId, status).run();
				const row = await db.prepare('SELECT * FROM account_recovery_requests WHERE id = ?').bind(id).first();
				if (res.meta.changes > 0) return json(row);
				return json(row && Number(row.user_id) === userId ? row : null);
			}

			if (method === 'POST' && pathname.match(/^\/account-recovery\/([^/]+)\/expire$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				await db.prepare(
					"UPDATE account_recovery_requests SET status = 'expired', decided_at = COALESCE(decided_at, datetime('now')) WHERE id = ? AND status = 'approved'"
				).bind(id).run();
				const row = await db.prepare('SELECT * FROM account_recovery_requests WHERE id = ?').bind(id).first();
				return json(row || null);
			}

			if (method === 'POST' && pathname.match(/^\/account-recovery\/([^/]+)\/approve-due$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const now = new Date().toISOString();
				const res = await db.prepare(
					"UPDATE account_recovery_requests SET status = 'approved', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'waiting' AND wait_until <= ?"
				).bind(now, String(body.decidedBy || 'timeout'), id, now).run();
				// 待機中/期限未到達の行を「承認済み」として返すと、呼び出し側が誤って承認扱いする。
				if (res.meta.changes === 0) return json(null);
				const row = await db.prepare('SELECT * FROM account_recovery_requests WHERE id = ?').bind(id).first();
				return json(row || null);
			}

			if (method === 'POST' && pathname.match(/^\/account-recovery\/([^/]+)\/consume$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const now = new Date().toISOString();
				const res = await db.prepare(
					"UPDATE account_recovery_requests SET status = 'consumed', consumed_at = ? WHERE id = ? AND request_token_hash = ? AND status = 'approved'"
				).bind(now, id, String(body.requestTokenHash)).run();
				// changes=0 は「すでに消費済み」または「トークン不一致」。行を返すと同一トークンで
				// 並列 poll した側も成功してしまい、単一使用が破れる（Postgres は RETURNING で null）。
				if (res.meta.changes === 0) return json(null);
				const row = await db.prepare('SELECT * FROM account_recovery_requests WHERE id = ?').bind(id).first();
				return json(row || null);
			}

			if (method === 'GET' && pathname.match(/^\/account-recovery\/([^/]+)$/)) {
				const id = decodeURIComponent(pathname.split('/')[2]);
				const row = await db.prepare('SELECT * FROM account_recovery_requests WHERE id = ?').bind(id).first();
				return json(row || null);
			}

			if (method === 'POST' && pathname === '/blocked-login-ips') {
				const body = await request.json();
				const userId = Number(body.userId);
				const ipHash = String(body.ipHash);
				const ipMasked = body.ipMasked || '不明なIPアドレス';
				const reason = body.reason ?? null;
				const sourceRecoveryId = body.sourceRecoveryId ?? null;
				const now = new Date().toISOString();

				await db.prepare(
					`INSERT INTO blocked_login_ips (user_id, ip_hash, ip_masked, reason, source_recovery_id, created_at)
					 VALUES (?, ?, ?, ?, ?, ?)
					 ON CONFLICT(user_id, ip_hash) DO UPDATE SET ip_masked = excluded.ip_masked, reason = excluded.reason, source_recovery_id = excluded.source_recovery_id`
				).bind(userId, ipHash, ipMasked, reason, sourceRecoveryId, now).run();

				return json({ userId, ipHash, ipMasked, reason, sourceRecoveryId, createdAt: now });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/blocked-login-ips\/([^/]+)$/)) {
				const parts = pathname.split('/');
				const userId = Number(parts[2]);
				const ipHash = decodeURIComponent(parts[4]);
				const row = await db.prepare('SELECT * FROM blocked_login_ips WHERE user_id = ? AND ip_hash = ?').bind(userId, ipHash).first();
				if (!row) return json(null);
				return json({
					userId: Number(row.user_id),
					ipHash: row.ip_hash,
					ipMasked: row.ip_masked,
					reason: row.reason,
					sourceRecoveryId: row.source_recovery_id,
					createdAt: row.created_at,
				});
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/blocked-login-ips$/)) {
				const userId = Number(pathname.split('/')[2]);
				const { results } = await db.prepare('SELECT * FROM blocked_login_ips WHERE user_id = ? ORDER BY created_at DESC LIMIT 200').bind(userId).all();
				return json((results || []).map((row) => ({
					userId: Number(row.user_id),
					ipHash: row.ip_hash,
					ipMasked: row.ip_masked,
					reason: row.reason,
					sourceRecoveryId: row.source_recovery_id,
					createdAt: row.created_at,
				})));
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/blocked-login-ips\/([^/]+)\/unblock$/)) {
				const parts = pathname.split('/');
				const userId = Number(parts[2]);
				const ipHash = decodeURIComponent(parts[4]);
				const res = await db.prepare('DELETE FROM blocked_login_ips WHERE user_id = ? AND ip_hash = ?').bind(userId, ipHash).run();
				return json({ success: res.meta.changes > 0 });
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/bot-tokens$/)) {
				const userId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const tokenId = String(body.tokenId);
				const tokenHash = String(body.tokenHash);
				const name = String(body.name || '');
				const createdAt = new Date().toISOString();

				await db.prepare(
					`INSERT INTO bot_tokens (token_id, token_hash, user_id, name, created_at)
					 VALUES (?, ?, ?, ?, ?)`
				).bind(tokenId, tokenHash, userId, name, createdAt).run();

				return json({ tokenId, tokenHash, userId, name, createdAt, lastUsedAt: null });
			}

			if (method === 'GET' && pathname.startsWith('/bot-tokens/')) {
				const tokenId = decodeURIComponent(pathname.slice('/bot-tokens/'.length));
				const row = await db.prepare('SELECT * FROM bot_tokens WHERE token_id = ?').bind(tokenId).first();
				return json(row ? { tokenId: row.token_id, tokenHash: row.token_hash, userId: row.user_id, name: row.name, createdAt: row.created_at, lastUsedAt: row.last_used_at } : null);
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/bot-tokens$/)) {
				const userId = Number(pathname.split('/')[2]);
				const { results } = await db.prepare('SELECT * FROM bot_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT 200').bind(userId).all();
				return json((results || []).map((r) => ({ tokenId: r.token_id, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at })));
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/bot-tokens\/([^/]+)\/revoke$/)) {
				const parts = pathname.split('/');
				const userId = Number(parts[2]);
				const tokenId = decodeURIComponent(parts[4]);
				const res = await db.prepare('DELETE FROM bot_tokens WHERE user_id = ? AND token_id = ?').bind(userId, tokenId).run();
				return json({ success: res.meta.changes > 0 });
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/authorized-apps$/)) {
				const userId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const now = new Date().toISOString();
				const scopes = JSON.stringify(Array.isArray(body.scopes) ? body.scopes : []);
				await db.prepare(
					`INSERT INTO authorized_apps (user_id, app_id, app_token_hash, app_name, app_icon_url, scopes, access_token_id, access_token_hash, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(user_id, app_id, app_token_hash) DO UPDATE SET
					   app_name = excluded.app_name,
					   app_icon_url = excluded.app_icon_url,
					   scopes = excluded.scopes,
					   access_token_id = excluded.access_token_id,
					   access_token_hash = excluded.access_token_hash,
					   updated_at = excluded.updated_at`
				).bind(userId, String(body.appId), String(body.appTokenHash), String(body.appName || ''), body.appIconUrl || null, scopes, body.accessTokenId || null, body.accessTokenHash || null, now, now).run();
				const row = await db.prepare('SELECT * FROM authorized_apps WHERE user_id = ? AND app_id = ? AND app_token_hash = ?')
					.bind(userId, String(body.appId), String(body.appTokenHash)).first();
				return json(row ? { ...row, scopes: parseJsonSafe(row.scopes, []) } : null);
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/authorized-apps\/lookup$/)) {
				const userId = Number(pathname.split('/')[2]);
				const row = await db.prepare('SELECT * FROM authorized_apps WHERE user_id = ? AND app_id = ? AND app_token_hash = ?')
					.bind(userId, url.searchParams.get('appId') || '', url.searchParams.get('appTokenHash') || '').first();
				return json(row ? { ...row, scopes: parseJsonSafe(row.scopes, []) } : null);
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/authorized-apps$/)) {
				const userId = Number(pathname.split('/')[2]);
				const { results } = await db.prepare('SELECT * FROM authorized_apps WHERE user_id = ? ORDER BY created_at DESC LIMIT 200').bind(userId).all();
				return json((results || []).map((row) => ({ ...row, scopes: parseJsonSafe(row.scopes, []) })));
			}

			if (method === 'GET' && pathname.match(/^\/authorized-apps\/by-token\/([^/]+)$/)) {
				const accessTokenId = decodeURIComponent(pathname.split('/')[3]);
				const row = await db.prepare('SELECT * FROM authorized_apps WHERE access_token_id = ?').bind(accessTokenId).first();
				return json(row ? { ...row, scopes: parseJsonSafe(row.scopes, []) } : null);
			}

			if (method === 'GET' && pathname.match(/^\/authorized-apps\/(\d+)$/)) {
				const id = Number(pathname.split('/')[2]);
				const userId = url.searchParams.has('userId') ? Number(url.searchParams.get('userId')) : null;
				const row = userId === null
					? await db.prepare('SELECT * FROM authorized_apps WHERE id = ?').bind(id).first()
					: await db.prepare('SELECT * FROM authorized_apps WHERE id = ? AND user_id = ?').bind(id, userId).first();
				return json(row ? { ...row, scopes: parseJsonSafe(row.scopes, []) } : null);
			}

			if (method === 'POST' && pathname.match(/^\/authorized-apps\/(\d+)\/scopes$/)) {
				const id = Number(pathname.split('/')[2]);
				const body = await request.json();
				const now = new Date().toISOString();
				const scopes = JSON.stringify(Array.isArray(body.scopes) ? body.scopes : []);
				if (body.userId !== undefined) {
					await db.prepare('UPDATE authorized_apps SET scopes = ?, access_token_id = ?, access_token_hash = ?, updated_at = ? WHERE id = ? AND user_id = ?')
						.bind(scopes, body.accessTokenId || null, body.accessTokenHash || null, now, id, Number(body.userId)).run();
				} else {
					await db.prepare('UPDATE authorized_apps SET scopes = ?, access_token_id = ?, access_token_hash = ?, updated_at = ? WHERE id = ?')
						.bind(scopes, body.accessTokenId || null, body.accessTokenHash || null, now, id).run();
				}
				const row = await db.prepare('SELECT * FROM authorized_apps WHERE id = ?').bind(id).first();
				return json(row ? { ...row, scopes: parseJsonSafe(row.scopes, []) } : null);
			}

			if (method === 'POST' && pathname.match(/^\/authorized-apps\/(\d+)\/last-used$/)) {
				const id = Number(pathname.split('/')[2]);
				await db.prepare('UPDATE authorized_apps SET last_used_at = ? WHERE id = ?').bind(new Date().toISOString(), id).run();
				return json({ success: true });
			}

			if (method === 'POST' && pathname.match(/^\/authorized-apps\/(\d+)\/delete$/)) {
				const id = Number(pathname.split('/')[2]);
				const userId = url.searchParams.has('userId') ? Number(url.searchParams.get('userId')) : null;
				const res = userId === null
					? await db.prepare('DELETE FROM authorized_apps WHERE id = ?').bind(id).run()
					: await db.prepare('DELETE FROM authorized_apps WHERE id = ? AND user_id = ?').bind(id, userId).run();
				return json({ success: res.meta.changes > 0 });
			}

			if (method === 'POST' && pathname.match(/^\/bot-tokens\/([^/]+)\/last-used$/)) {
				const tokenId = decodeURIComponent(pathname.split('/')[2]);
				const now = new Date().toISOString();
				await db.prepare('UPDATE bot_tokens SET last_used_at = ? WHERE token_id = ?').bind(now, tokenId).run();
				return json({ success: true });
			}

			if (method === 'GET' && pathname.startsWith('/users/scid/')) {
				const scid = decodeURIComponent(pathname.slice('/users/scid/'.length));
				const row = await db.prepare('SELECT * FROM users WHERE LOWER(scid) = LOWER(?) LIMIT 1').bind(scid).first();
				return json(normalizeUserRow(row));
			}

			if (method === 'GET' && pathname.startsWith('/users/handle/')) {
				const handleId = decodeURIComponent(pathname.slice('/users/handle/'.length));
				const row = await db.prepare('SELECT * FROM users WHERE LOWER(handle_id) = LOWER(?) LIMIT 1').bind(handleId).first();
				return json(normalizeUserRow(row));
			}

			if (method === 'GET' && pathname.startsWith('/users/address/')) {
				const address = decodeURIComponent(pathname.slice('/users/address/'.length));
				const row = await db.prepare('SELECT * FROM users WHERE nyaitter_address = ? LIMIT 1').bind(address).first();
				return json(normalizeUserRow(row));
			}

			if (method === 'GET' && pathname.match(/^\/users\/external\/([^/]+)\/([^/]+)$/)) {
				const authProvider = decodeURIComponent(pathname.split('/')[3]);
				const externalId = decodeURIComponent(pathname.split('/')[4]);
				if (!authProvider || !externalId) return json(null);
				const row = await db.prepare('SELECT * FROM users WHERE LOWER(auth_provider) = LOWER(?) AND external_id = ? LIMIT 1')
					.bind(authProvider, externalId).first();
				return json(normalizeUserRow(row));
			}

			if (method === 'GET' && pathname.match(/^\/users\/auth-provider\/([^/]+)\/([^/]+)$/)) {
				const provider = decodeURIComponent(pathname.split('/')[3]).toLowerCase();
				const providerUserId = decodeURIComponent(pathname.split('/')[4]).trim();
				if (!provider || !providerUserId) return json(null);

				// Postgres実装と同じ優先順: 紐づけテーブル → scid → usersのprimary列。
				let row = await db.prepare(
					`SELECT u.* FROM users u
					 JOIN user_auth_providers p ON p.user_id = u.id
					 WHERE LOWER(p.provider) = LOWER(?) AND LOWER(p.provider_user_id) = LOWER(?)
					 LIMIT 1`
				).bind(provider, providerUserId).first();
				if (!row && (provider === 'scratch' || provider === 'local')) {
					row = await db.prepare('SELECT * FROM users WHERE LOWER(scid) = LOWER(?) LIMIT 1').bind(providerUserId).first();
				}
				if (!row) {
					row = await db.prepare('SELECT * FROM users WHERE LOWER(auth_provider) = LOWER(?) AND external_id = ? LIMIT 1')
						.bind(provider, providerUserId).first();
				}
				return json(normalizeUserRow(row));
			}

			if (method === 'POST' && pathname === '/users/external') {
				const body = await request.json();
				const providerDomain = body.providerDomain;
				const externalId = String(body.externalId);
				const profile = body.profile || {};
				const address = `#${externalId}@${providerDomain}`;

				let row = await db.prepare('SELECT * FROM users WHERE nyaitter_address = ? LIMIT 1').bind(address).first();
				if (row) return json(normalizeUserRow(row));

				const handle = formatNyaitterId(externalId);
				const countRow = await db.prepare('SELECT COUNT(*) as count FROM users WHERE id > 0').first();
				const count = Number(countRow?.count || 0);
				const digits = Math.max(4, String(Math.max(count, 1)).length);
				let id = null;
				for (let attempt = 0; attempt < 20 && id === null; attempt += 1) {
					const candidate = 1 + Math.floor(Math.random() * (10 ** digits - 1));
					const collision = await db.prepare('SELECT 1 FROM users WHERE id = ? LIMIT 1').bind(candidate).first();
					if (collision) continue;
					const retired = await db.prepare('SELECT 1 FROM retired_user_ids WHERE id = ? LIMIT 1').bind(candidate).first();
					if (!retired) id = candidate;
				}
				if (id === null) return badRequest('Could not allocate unique Nyaitter ID');
				const now = new Date().toISOString();

				await db.prepare(
						`INSERT INTO users (id, scid, name, handle, nyaitter_address, auth_provider, provider_domain, external_id, external_profile, block, bio, header_image, icon_data, created_at)
								 VALUES (?, ?, ?, ?, ?, 'nyaitter', ?, ?, ?, ?, ?, ?, ?, ?)`

					).bind(
						id, profile.scid || null, profile.name || handle, handle, address, providerDomain, externalId,
						JSON.stringify(profile.external_profile || profile),
						JSON.stringify(normalizeBlockList(profile.block, id)),
						profile.bio || profile.me || '', profile.header_image || null,
						profile.icon_data || null, now
					).run();

				const created = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
				return json(normalizeUserRow(created));
			}

			if (method === 'POST' && pathname === '/users') {
				const userData = await request.json();
				const provider = userData.auth_provider || 'local';
				if (provider === 'system') return badRequest('System accounts are reserved');

				for (let attempt = 0; attempt < 20; attempt += 1) {
					const countRow = await db.prepare('SELECT COUNT(*) as count FROM users WHERE id > 0').first();
					const count = Number(countRow?.count || 0);
					const digits = Math.max(4, String(Math.max(count, 1)).length);
						const id = 1 + Math.floor(Math.random() * (10 ** digits - 1));
						const retired = await db.prepare('SELECT 1 FROM retired_user_ids WHERE id = ? LIMIT 1').bind(id).first();
						if (retired) continue;
						const handle = formatNyaitterId(selectNyaitterId(id, provider, userData.external_id));

					const address = userData.nyaitter_address || null;
					const now = new Date().toISOString();

					try {
						await db.prepare(
								`INSERT INTO users (id, scid, name, handle, nyaitter_address, auth_provider, provider_domain, external_id, external_profile, uuid, settings, block, bio, header_image, icon_data, created_at)
									 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

						).bind(
															id, userData.scid || null, userData.name || userData.scid || handle, handle, address,

							provider, userData.provider_domain || null, userData.external_id || null,
							userData.external_profile ? JSON.stringify(userData.external_profile) : null,
							userData.uuid || null, userData.settings ? JSON.stringify(userData.settings) : '{}',
							JSON.stringify(normalizeBlockList(userData.block, id)),
							userData.bio || userData.me || '', userData.header_image || null,
							userData.icon_data || null, now
						).run();

						const created = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
						return json(normalizeUserRow(created));
					} catch (err) {
						if (String(err).includes('UNIQUE') || String(err).includes('PRIMARY KEY')) continue;
						throw err;
					}
				}
				return badRequest('Could not allocate unique Nyaitter ID');
			}

			if (method === 'GET' && pathname === '/users/search') {
				try {
					const q = url.searchParams.get('q') || '';
					const limit = Math.min(Number(url.searchParams.get('limit') || 20), 100);
					const decodedCursor = decodePostCursor(url.searchParams.get('cursor'));
					const withNextCursor = url.searchParams.get('withNextCursor') === 'true';
					const excludeSearchExcluded = url.searchParams.get('excludeSearchExcluded') === 'true';
					let searchExcludedCondition = excludeSearchExcluded ? ' AND (shadow IS NULL OR shadow = 0) AND (freeze IS NULL OR freeze = \'\')' : '';
					const displayHandle = `CASE WHEN auth_provider = 'nyaitter' AND instr(external_id, ':') > 0
						AND COALESCE(handle, '') IN ('', '#0000') THEN printf('#%04d', id)
						ELSE COALESCE(handle, '') END`;
					const columns = 'id, name, scid, handle, handle_id, nyaitter_address, auth_provider, provider_domain, external_id, icon_data, bio, header_image, created_at, verify, admin, admin_request_excluded, settings, reward_badges, shadow, block, account_operation, external_profile, uuid, freeze, age_estimate, age_source, age_estimated_at, age_samples';
					const parsed = parseUserSearchQuery(q);
					if (!allowsSystemUserSearch(parsed)) searchExcludedCondition += ' AND id > 0';
					let rows;
					if (!parsed.advanced) {
						const queryPattern = `%${q.toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
						const digits = q.replace(/^#/, '').replace(/\D/g, '');
						const fetchLimit = limit + 1;
						let query;
						let bindings;
						if (decodedCursor) {
							query = `SELECT ${columns}
							 FROM users
							 WHERE id > ?${searchExcludedCondition} AND (
							    LOWER(COALESCE(name, '')) LIKE ? ESCAPE '\\'
							    OR LOWER(${displayHandle}) LIKE ? ESCAPE '\\'
							    OR LOWER(COALESCE(handle_id, '')) LIKE ? ESCAPE '\\'
							    OR LOWER(COALESCE(bio, '')) LIKE ? ESCAPE '\\'
							    OR CAST(id AS TEXT) LIKE ? ESCAPE '\\'
							 )
							 ORDER BY id ASC LIMIT ?`;
							bindings = [decodedCursor.id, queryPattern, queryPattern, queryPattern, queryPattern, digits ? `%${digits}%` : queryPattern, fetchLimit];
						} else {
							const offset = Math.max(Number(url.searchParams.get('offset') || 0), 0);
							query = `SELECT ${columns}
							 FROM users
							 WHERE (LOWER(COALESCE(name, '')) LIKE ? ESCAPE '\\'
							    OR LOWER(${displayHandle}) LIKE ? ESCAPE '\\'
							    OR LOWER(COALESCE(handle_id, '')) LIKE ? ESCAPE '\\'
							    OR LOWER(COALESCE(bio, '')) LIKE ? ESCAPE '\\'
							    OR CAST(id AS TEXT) LIKE ? ESCAPE '\\')${searchExcludedCondition}
							 ORDER BY id ASC LIMIT ? OFFSET ?`;
							bindings = [queryPattern, queryPattern, queryPattern, queryPattern, digits ? `%${digits}%` : queryPattern, fetchLimit, offset];
						}
						const { results } = await db.prepare(query).bind(...bindings).all();
						rows = results || [];
					} else {
						const values = [];
						const clauses = buildUserSearchSql(parsed, { dialect: 'sqlite', values, handleExpression: displayHandle });
						if (!allowsSystemUserSearch(parsed)) clauses.push('id > 0');
						if (excludeSearchExcluded) clauses.push('(shadow IS NULL OR shadow = 0)', "(freeze IS NULL OR freeze = '')");
						let orderBy = 'id ASC';
						if (parsed.sort === 'newest' || parsed.sort === 'oldest') {
							const direction = parsed.sort === 'newest' ? 'DESC' : 'ASC';
							const comparison = parsed.sort === 'newest' ? '<' : '>';
							const dateExpr = "julianday(COALESCE(created_at, '1970-01-01T00:00:00.000Z'))";
							if (decodedCursor) {
								const cursorDate = decodedCursor.createdAt || new Date(0).toISOString();
								values.push(cursorDate, cursorDate, decodedCursor.id);
								clauses.push(`(${dateExpr} ${comparison} julianday(?) OR (${dateExpr} = julianday(?) AND id ${comparison} ?))`);
							}
							orderBy = `${dateExpr} ${direction}, id ${direction}`;
						} else if (decodedCursor) {
							values.push(decodedCursor.id);
							clauses.push('id > ?');
						}
						values.push(limit + 1);
						let limitSql = 'LIMIT ?';
						if (!decodedCursor) {
							const offset = Math.max(Number(url.searchParams.get('offset') || 0), 0);
							if (offset > 0) {
								values.push(offset);
								limitSql += ' OFFSET ?';
							}
						}
						const where = clauses.length > 0 ? clauses.map((clause) => `(${clause})`).join(' AND ') : '1';
						const { results } = await db.prepare(`SELECT ${columns} FROM users WHERE ${where} ORDER BY ${orderBy} ${limitSql}`).bind(...values).all();
						rows = results || [];
					}
					const hasMore = rows.length > limit;
					const slice = rows.slice(0, limit);
					const lastRow = slice.length > 0 ? slice[slice.length - 1] : null;
					const nextCursor = hasMore && lastRow
						? encodePostCursor({ id: Number(lastRow.id), created_at: lastRow.created_at || new Date(0).toISOString() })
						: null;
					const users = slice.map(normalizeUserRow);
					if (withNextCursor) {
						return json({ users, has_more: hasMore, next_cursor: nextCursor });
					}
					return json(users);
				} catch (error) {
					if (error.statusCode === 400) return badRequest(error.message);
					throw error;
				}
			}
			if (method === 'POST' && pathname === '/users/batch') {
				const body = await request.json();
				const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(isUserId) : [];
				if (ids.length === 0) return json([]);

				const placeholders = ids.map(() => '?').join(', ');
				const columns = body.projection === 'post_author'
					? 'id, auth_provider, external_id, name, scid, handle_id, icon_data, bio, header_image, verify, admin, settings, reward_badges, block, shadow, created_at'
					: '*';
				const { results } = await db.prepare(
					`SELECT ${columns} FROM users WHERE id IN (${placeholders})`
				).bind(...ids).all();

				return json((results || []).map(normalizeUserRow));
			}

			if (method === 'POST' && pathname === '/users/by-handles') {
				const body = await request.json();
				const handles = [...new Set((Array.isArray(body.handleIds) ? body.handleIds : [])
					.map((handle) => String(handle || '').trim().toLowerCase())
					.filter(Boolean))];
				if (handles.length === 0) return json([]);

				const placeholders = handles.map(() => '?').join(', ');
				const { results } = await db.prepare(
					`SELECT * FROM users WHERE LOWER(handle_id) IN (${placeholders})`
				).bind(...handles).all();

				return json((results || []).map(normalizeUserRow));
			}

			if (method === 'POST' && pathname === '/users/presence/batch') {
				const body = await request.json();
				const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [])
					.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
				if (ids.length === 0) return json([]);

				const placeholders = ids.map(() => '?').join(', ');
				const { results } = await db.prepare(
					`SELECT id, settings FROM users WHERE id IN (${placeholders})`
				).bind(...ids).all();

				return json((results || []).map((row) => {
					const settings = parseJsonSafe(row.settings, {});
					return {
						id: Number(row.id),
						lock: Boolean(settings.lock),
						settings: {
							presence_status: settings.presence_status,
							presence_text: settings.presence_text,
						},
					};
				}));
			}

			if (method === 'POST' && pathname === '/users/block-lists/batch') {
				const body = await request.json();
				const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [])
					.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
				if (ids.length === 0) return json([]);

				const placeholders = ids.map(() => '?').join(', ');
				const { results } = await db.prepare(
					`SELECT id, block, settings FROM users WHERE id IN (${placeholders})`
				).bind(...ids).all();

				return json((results || []).map((row) => {
					const id = Number(row.id);
					const settings = parseJsonSafe(row.settings, {});
					const imposter = settings?.imposter || {};
					const members = Array.isArray(imposter.members) ? imposter.members : [];
					return {
						id,
						block: normalizeBlockList(parseJsonSafe(row.block, []), id),
						imposter_parent_id: Number(imposter.parent_id) || null,
						imposter_member_ids: members
							.map((member) => Number(member?.user_id)).filter((memberId) => memberId > 0),
					};
				}));
			}

			if (method === 'GET' && pathname === '/users/by-flag') {
				const field = url.searchParams.get('field');
				if (!['admin', 'verify'].includes(field)) return badRequest('Invalid field');
				const { results } = await db.prepare(`SELECT * FROM users WHERE ${field} = 1 ORDER BY id ASC`).all();
				return json((results || []).map(normalizeUserRow));
			}

			if (method === 'GET' && pathname === '/users/recommended') {
				const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 3) || 3, 1), 100);
				const excludedRaw = url.searchParams.get('excludedUserId');
				const excludedId = excludedRaw != null && Number.isSafeInteger(Number(excludedRaw)) ? Number(excludedRaw) : null;
				const stmt = excludedId != null
					? db.prepare("SELECT * FROM users WHERE id > 0 AND id <> ? AND (shadow IS NULL OR shadow = 0) AND (freeze IS NULL OR freeze = '') AND (auth_provider IS NULL OR auth_provider <> 'imposter') ORDER BY created_at DESC, id ASC LIMIT ?").bind(excludedId, limit)
					: db.prepare("SELECT * FROM users WHERE id > 0 AND (shadow IS NULL OR shadow = 0) AND (freeze IS NULL OR freeze = '') AND (auth_provider IS NULL OR auth_provider <> 'imposter') ORDER BY created_at DESC, id ASC LIMIT ?").bind(limit);
				const { results } = await stmt.all();
				return json((results || []).map(normalizeUserRow));
			}

			if (method === 'GET' && pathname.match(/^\/users\/imposters\/by-parent\/(\d+)$/)) {
				const parentId = Number(pathname.split('/')[4]);
				const { results } = await db.prepare(`SELECT * FROM users
					WHERE (auth_provider = 'imposter'
					   OR (settings IS NOT NULL AND json_valid(settings) = 1 AND json_extract(settings, '$.imposter') IS NOT NULL))
					  AND CAST(json_extract(settings, '$.imposter.parent_id') AS INTEGER) = ?
					ORDER BY id ASC`).bind(parentId).all();
				return json((results || []).map(normalizeUserRow));
			}

			if (method === 'POST' && pathname === '/users/imposters/related') {
				const body = await request.json();
				const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
				if (ids.length === 0) return json([]);
				const users = [];
				for (let offset = 0; offset < ids.length; offset += 500) {
					const chunk = ids.slice(offset, offset + 500);
					const placeholders = chunk.map(() => '?').join(', ');
					const { results } = await db.prepare(`SELECT * FROM users
						WHERE (auth_provider = 'imposter'
						   OR (settings IS NOT NULL AND json_valid(settings) = 1 AND json_extract(settings, '$.imposter') IS NOT NULL))
						  AND (
						    id IN (${placeholders})
						    OR CAST(json_extract(settings, '$.imposter.parent_id') AS INTEGER) IN (${placeholders})
						    OR EXISTS (
						      SELECT 1 FROM json_each(
						        CASE WHEN json_type(settings, '$.imposter.members') = 'array'
						             THEN json_extract(settings, '$.imposter.members') ELSE '[]' END
						      ) AS member
						      WHERE CAST(json_extract(member.value, '$.user_id') AS INTEGER) IN (${placeholders})
						    )
						  )
						ORDER BY id ASC`).bind(...chunk, ...chunk, ...chunk).all();
					users.push(...(results || []));
				}
				return json(users.map(normalizeUserRow));
			}

			if (method === 'GET' && pathname === '/users/imposters') {
				const { results } = await db.prepare(`SELECT * FROM users
					WHERE auth_provider = 'imposter'
					   OR (settings IS NOT NULL AND json_valid(settings) = 1 AND json_extract(settings, '$.imposter') IS NOT NULL)
					ORDER BY id ASC`).all();
				return json((results || []).map(normalizeUserRow));
			}

							if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/account-operation\/begin$/)) {
					const userId = Number(pathname.split('/')[2]);
					const body = await request.json();
					const operation = String(body.operation || '');
					if (!['deleting'].includes(operation)) return badRequest('Invalid account operation');
					const result = await db.prepare(
						`UPDATE users SET account_operation = ?
						 WHERE id = ? AND auth_provider <> 'nyaitter' AND account_operation IS NULL`
					).bind(operation, userId).run();
					if (result.meta.changes === 0) return json(null);
					return json(normalizeUserRow(await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first()));
				}

				if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/account-operation\/finish$/)) {
					const userId = Number(pathname.split('/')[2]);
					const body = await request.json();
					const operation = String(body.operation || '');
					const result = await db.prepare('UPDATE users SET account_operation = NULL WHERE id = ? AND account_operation = ?')
						.bind(userId, operation).run();
					if (result.meta.changes === 0) return json(null);
					return json(normalizeUserRow(await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first()));
				}

				if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/activity-touch$/)) {
					const userId = Number(pathname.split('/')[2]);
					const result = await db.prepare('UPDATE users SET last_active_at = ? WHERE id = ?')
						.bind(new Date().toISOString(), userId).run();
					return json({ success: result.meta.changes > 0 });
				}

					if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/account\/attachments$/)) {
						const userId = Number(pathname.split('/')[2]);
						const { results } = await db.prepare('SELECT attachments FROM posts WHERE user_id = ?').bind(userId).all();
						const keys = new Set();
						for (const row of results || []) {
							for (const attachment of parseJsonSafe(row.attachments, [])) {
								const key = attachment?.id || attachment?.key;
								if (typeof key === 'string' && key.startsWith(`attachments/${userId}/`)) keys.add(key);
							}
						}
						const { results: drafts } = await db.prepare('SELECT state FROM post_drafts WHERE posting_user_id = ?').bind(userId).all();
						for (const row of drafts || []) {
							for (const key of draftUtils.draftAttachmentKeys(parseJsonSafe(row.state, {}))) {
								if (draftUtils.validAttachmentKey(key, userId)) keys.add(key);
							}
						}
						return json([...keys]);
					}

				if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/account\/delete$/)) {
					const userId = Number(pathname.split('/')[2]);
					const user = await db.prepare("SELECT id FROM users WHERE id = ? AND account_operation = 'deleting'").bind(userId).first();
					if (!user) return json({ success: false });
					const { results: posts } = await db.prepare('SELECT id FROM posts WHERE user_id = ?').bind(userId).all();
					const postIds = (posts || []).map((row) => Number(row.id));
					const { results: channels } = await db.prepare('SELECT * FROM dm_channels WHERE participants LIKE ?').bind(`%${userId}%`).all();
					const { results: groups } = await db.prepare('SELECT * FROM group_dms WHERE host_id = ? OR member LIKE ?').bind(userId, `%${userId}%`).all();
					const { results: users } = await db.prepare('SELECT id, block FROM users WHERE block LIKE ?').bind(`%${userId}%`).all();
					const statements = [];
					if (postIds.length > 0) {
						const placeholders = postIds.map(() => '?').join(',');
						statements.push(db.prepare(`UPDATE posts SET repost_to = NULL WHERE repost_to IN (${placeholders})`).bind(...postIds));
					}
					for (const channel of channels || []) {
						const participants = parseJsonSafe(channel.participants, []).map(Number).filter((id) => id !== userId);
						if (participants.length < 2) statements.push(db.prepare('DELETE FROM dm_channels WHERE id = ?').bind(channel.id));
						else statements.push(db.prepare('UPDATE dm_channels SET participants = ? WHERE id = ?').bind(JSON.stringify(participants), channel.id));
					}
					for (const group of groups || []) {
						const members = parseJsonSafe(group.member, []).map(Number).filter((id) => id !== userId);
						if (members.length === 0) statements.push(db.prepare('DELETE FROM group_dms WHERE id = ?').bind(group.id));
						else {
							const messages = parseJsonSafe(group.post, []).filter((message) => Number(message?.userid) !== userId);
							const unread = { ...parseJsonSafe(group.unread, {}) }; delete unread[String(userId)];
							if (Array.isArray(unread._accepted)) unread._accepted = unread._accepted.filter((id) => Number(id) !== userId);
							const hostId = Number(group.host_id) === userId ? members[0] : Number(group.host_id);
							statements.push(db.prepare('UPDATE group_dms SET host_id = ?, member = ?, post = ?, unread = ? WHERE id = ?')
								.bind(hostId, JSON.stringify(members), JSON.stringify(messages), JSON.stringify(unread), group.id));
						}
					}
					for (const candidate of users || []) {
						const block = normalizeBlockList(parseJsonSafe(candidate.block, []).filter((id) => Number(id) !== userId), candidate.id);
						statements.push(db.prepare('UPDATE users SET block = ? WHERE id = ?').bind(JSON.stringify(block), candidate.id));
					}
					statements.push(
						db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId),
						db.prepare('DELETE FROM bot_tokens WHERE user_id = ?').bind(userId),
						db.prepare('DELETE FROM trusted_login_ips WHERE user_id = ?').bind(userId),
						db.prepare('DELETE FROM login_approvals WHERE user_id = ?').bind(userId),
						db.prepare('DELETE FROM device_login_requests WHERE user_id = ?').bind(userId),
						db.prepare('DELETE FROM account_recovery_requests WHERE user_id = ?').bind(userId),
						db.prepare('DELETE FROM blocked_login_ips WHERE user_id = ?').bind(userId),
						db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').bind(userId),
						db.prepare('DELETE FROM dm_e2e_session_state WHERE user_id = ?').bind(userId),
						db.prepare('DELETE FROM post_feedback WHERE user_id = ?').bind(userId),
						db.prepare('DELETE FROM moderation_reports WHERE reporter_user_id = ?').bind(userId),
						db.prepare('DELETE FROM post_age_estimates WHERE user_id = ?').bind(userId),
						db.prepare('INSERT OR IGNORE INTO retired_user_ids (id, retired_at) VALUES (?, ?)').bind(userId, new Date().toISOString()),
						db.prepare('DELETE FROM users WHERE id = ?').bind(userId),
					);
					await db.batch(statements);
					return json({ success: true });
				}

				if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/status$/)) {

				const userId = Number(pathname.split('/')[2]);
				const row = await db.prepare('SELECT shadow FROM users WHERE id = ?').bind(userId).first();
				return json(row ? { shadow: Boolean(row.shadow) } : null);
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/status$/)) {
				const userId = Number(pathname.split('/')[2]);
				const body = await request.json();
				// shadow が指定されていない場合は現状を返すだけ（未指定を false と解釈して上書きしない）。
				if (body.shadow === undefined) {
					const row = await db.prepare('SELECT shadow FROM users WHERE id = ?').bind(userId).first();
					return json(row ? { shadow: Boolean(row.shadow) } : null);
				}
				const shadow = Boolean(body.shadow);
				await db.prepare('UPDATE users SET shadow = ? WHERE id = ?').bind(shadow ? 1 : 0, userId).run();
				return json({ shadow });
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/auth-identity$/)) {
				const userId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const sets = [];
				const values = [];

				if (body.scid !== undefined) {
					sets.push('scid = ?');
					values.push(body.scid == null ? null : String(body.scid));
				}
				if (body.auth_provider !== undefined) {
					sets.push('auth_provider = ?');
					values.push(body.auth_provider == null ? null : String(body.auth_provider).toLowerCase());
				}
				if (body.external_id !== undefined) {
					sets.push('external_id = ?');
					values.push(body.external_id == null ? null : String(body.external_id));
				}
				if (body.external_profile !== undefined) {
					sets.push('external_profile = ?');
					values.push(body.external_profile == null ? null : JSON.stringify(body.external_profile));
				}
				if (body.provider_domain !== undefined) {
					sets.push('provider_domain = ?');
					values.push(body.provider_domain == null ? null : String(body.provider_domain));
				}

				if (sets.length === 0) return badRequest('No auth identity fields');
				values.push(userId);
				await db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...values).run();
				const row = await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
				return json(normalizeUserRow(row));
			}

			if (pathname.startsWith('/github-contributor/')) {
				if (method === 'GET' && /^\/github-contributor\/links\/\d+$/.test(pathname)) {
					const userId = Number(pathname.split('/').at(-1));
					const { results } = await db.prepare(
						`SELECT p.provider_user_id AS actorId, c.eligible, c.checked_at AS checkedAt, c.retry_after AS retryAfter
						 FROM user_auth_providers p LEFT JOIN github_contributor_checks c ON c.actor_id = p.provider_user_id
						 WHERE p.provider = 'github' AND COALESCE(json_extract(p.provider_profile, '$.githubApplication'), 1) != 0 AND p.user_id = ?`).bind(userId).all();
					return json((results || []).map(row => ({ ...row, eligible: row.eligible === 1 })));
				}
				if (method === 'GET' && pathname === '/github-contributor/due') {
					const now = Number(url.searchParams.get('now'));
					const cutoff = Number(url.searchParams.get('cutoff'));
					if (!Number.isSafeInteger(cutoff) || cutoff < 1 || !Number.isSafeInteger(now) || now < cutoff) return badRequest('Invalid time');
					return json(await db.prepare(
						`SELECT p.provider_user_id AS actorId, p.user_id AS userId
						 FROM user_auth_providers p LEFT JOIN github_contributor_checks c ON c.actor_id = p.provider_user_id
						 WHERE p.provider = 'github' AND COALESCE(json_extract(p.provider_profile, '$.githubApplication'), 1) != 0 AND p.provider_user_id NOT GLOB '*[^0-9]*'
						 AND length(p.provider_user_id) BETWEEN 1 AND 20 AND p.provider_user_id NOT LIKE '0%'
						 AND COALESCE(c.retry_after, 0) <= ? AND COALESCE(c.checked_at, 0) <= ?
						 ORDER BY c.checked_at ASC, p.id ASC LIMIT 1`).bind(now, cutoff).first());
				}
				if (method === 'POST' && pathname === '/github-contributor/flags') {
					const { userIds, cutoff } = await request.json();
					if (!Array.isArray(userIds) || !Number.isSafeInteger(cutoff)
						|| userIds.some(id => !Number.isSafeInteger(id) || id < 1) || userIds.length > 500) return badRequest('Invalid contributor lookup');
					if (!userIds.length) return json([]);
					// D1 のバインドパラメータ上限を超えないよう JSON 配列を一件で渡す。
					const { results } = await db.prepare(
						`SELECT DISTINCT p.user_id FROM user_auth_providers p JOIN github_contributor_checks c
						 ON c.actor_id = p.provider_user_id WHERE p.provider = 'github' AND COALESCE(json_extract(p.provider_profile, '$.githubApplication'), 1) != 0
						 AND p.user_id IN (SELECT value FROM json_each(?)) AND c.eligible = 1 AND c.checked_at > ?`
					).bind(JSON.stringify(userIds), cutoff).all();
					return json((results || []).map(row => Number(row.user_id)));
				}
				if (method === 'POST' && ['/github-contributor/claim', '/github-contributor/finish'].includes(pathname)) {
					const { actorId, now, cutoff, lease, eligible } = await request.json();
					if (typeof actorId !== 'string' || !/^[1-9]\d{0,19}$/.test(actorId)
						|| !Number.isSafeInteger(now) || !Number.isSafeInteger(lease) || now < 1 || lease < 1) {
						return badRequest('Invalid contributor check');
					}
					if (pathname.endsWith('/claim')) {
						if (!Number.isSafeInteger(cutoff) || cutoff > now || lease <= now) return badRequest('Invalid contributor check');
						const result = await db.prepare(
							`INSERT INTO github_contributor_checks(actor_id, retry_after) VALUES(?,?)
							 ON CONFLICT(actor_id) DO UPDATE SET retry_after = excluded.retry_after
							 WHERE github_contributor_checks.retry_after <= ?
							 AND COALESCE(github_contributor_checks.checked_at, 0) <= ?`
						).bind(actorId, lease, now, cutoff).run();
						return json({ lease: Number(result.meta?.changes || 0) > 0 ? lease : null });
					}
					if (typeof eligible !== 'boolean') return badRequest('Invalid contributor check');
					await db.prepare('UPDATE github_contributor_checks SET eligible=?, checked_at=?, retry_after=0 WHERE actor_id=? AND retry_after=?')
						.bind(Number(eligible), now, actorId, lease).run();
					return json({ ok: true });
				}
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/auth-providers$/)) {
				const userId = Number(pathname.split('/')[2]);
				const { results } = await db.prepare('SELECT * FROM user_auth_providers WHERE user_id = ? ORDER BY id ASC').bind(userId).all();
				return json((results || []).map(normalizeAuthProviderRow));
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/auth-providers$/)) {
				const userId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const provider = String(body.provider || '').trim().toLowerCase();
				const providerUserId = body.providerUserId == null ? '' : String(body.providerUserId).trim();
				if (!provider || !providerUserId) return badRequest('Invalid auth provider');

				const providerProfile = JSON.stringify(body.providerProfile && typeof body.providerProfile === 'object' ? body.providerProfile : {});
				const existing = await db.prepare(
					'SELECT * FROM user_auth_providers WHERE user_id = ? AND LOWER(provider) = ? AND LOWER(provider_user_id) = LOWER(?) LIMIT 1'
				).bind(userId, provider, providerUserId).first();

				if (existing) {
					await db.prepare('UPDATE user_auth_providers SET provider_profile = ? WHERE id = ?').bind(providerProfile, existing.id).run();
					const updated = await db.prepare('SELECT * FROM user_auth_providers WHERE id = ?').bind(existing.id).first();
					return json(normalizeAuthProviderRow(updated));
				}

				const conflict = await db.prepare(
					'SELECT id FROM user_auth_providers WHERE LOWER(provider) = ? AND LOWER(provider_user_id) = LOWER(?) LIMIT 1'
				).bind(provider, providerUserId).first();
				if (conflict) return json({ error: 'auth_provider_already_linked' }, 409);

				const createdAt = body.createdAt ? String(body.createdAt) : new Date().toISOString();
				const inserted = await db.prepare(
					'INSERT INTO user_auth_providers (user_id, provider, provider_user_id, provider_profile, created_at) VALUES (?, ?, ?, ?, ?)'
				).bind(userId, provider, providerUserId, providerProfile, createdAt).run();
				if (provider === 'scratch') {
					// Postgres実装と同じく、primaryのscidが未設定のときだけ補完する。
					await db.prepare('UPDATE users SET scid = COALESCE(scid, ?) WHERE id = ?').bind(providerUserId, userId).run();
				}
				const row = await db.prepare('SELECT * FROM user_auth_providers WHERE id = ?').bind(inserted.meta.last_row_id).first();
				return json(normalizeAuthProviderRow(row));
			}

			if (method === 'DELETE' && pathname.match(/^\/users\/(\d+)\/auth-providers$/)) {
				const userId = Number(pathname.split('/')[2]);
				const url = new URL(request.url);
				const provider = String(url.searchParams.get('provider') || '').trim().toLowerCase();
				const providerUserId = url.searchParams.get('providerUserId');
				if (!provider) return badRequest('Invalid auth provider');

				if (providerUserId) {
					await db.prepare('DELETE FROM user_auth_providers WHERE user_id = ? AND LOWER(provider) = ? AND LOWER(provider_user_id) = LOWER(?)')
						.bind(userId, provider, providerUserId).run();
				} else {
					await db.prepare('DELETE FROM user_auth_providers WHERE user_id = ? AND LOWER(provider) = ?')
						.bind(userId, provider).run();
				}
				if (provider === 'scratch') {
					await db.prepare('UPDATE users SET scid = NULL WHERE id = ?').bind(userId).run();
				}
				return json({ success: true });
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/admin-request-exclusion$/)) {
				const userId = Number(pathname.split('/')[2]);
				const body = await request.json();
				if (typeof body.excluded !== 'boolean') return badRequest('Invalid excluded value');
				const result = await db.prepare('UPDATE users SET admin_request_excluded = ? WHERE id = ? AND admin = 1').bind(body.excluded ? 1 : 0, userId).run();
				if (!result.meta.changes) return json(null);
				return json(normalizeUserRow(await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first()));
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/profile$/)) {
				const userId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const sets = [];
				const values = [];

				if (body.name !== undefined) { sets.push('name = ?'); values.push(body.name); }
				if (body.bio !== undefined) { sets.push('bio = ?'); values.push(body.bio); }
				else if (body.me !== undefined) { sets.push('bio = ?'); values.push(body.me); }
				if (body.header_image !== undefined) { sets.push('header_image = ?'); values.push(body.header_image); }
				if (body.icon_data !== undefined) { sets.push('icon_data = ?'); values.push(body.icon_data); }
				if (body.handle_id !== undefined) { sets.push('handle_id = ?'); values.push(body.handle_id); }
				if (body.settings !== undefined) { sets.push('settings = ?'); values.push(JSON.stringify(body.settings || {})); }
				if (body.block !== undefined) { sets.push('block = ?'); values.push(JSON.stringify(normalizeBlockList(body.block, userId))); }
				if (body.verify !== undefined) { sets.push('verify = ?'); values.push(body.verify ? 1 : 0); }
				if (body.freeze !== undefined) { sets.push('freeze = ?'); values.push(body.freeze || null); }
				if (body.admin !== undefined) { sets.push('admin = ?'); values.push(body.admin ? 1 : 0); }
				if (body.shadow !== undefined) { sets.push('shadow = ?'); values.push(body.shadow ? 1 : 0); }

				if (sets.length > 0) {
					values.push(userId);
					await db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...values).run();
				}
				const row = await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
				return json(normalizeUserRow(row));
			}

				if (method === 'POST' && pathname === '/users/age-estimates') {
					const body = await request.json();
					const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [])
						.map(Number)
						.filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 1000);
					if (ids.length === 0) return json({ users: [] });
					const placeholders = ids.map(() => '?').join(', ');
					const { results } = await db.prepare(
						`SELECT id, age_estimate FROM users WHERE id IN (${placeholders})`,
					).bind(...ids).all();
					return json({
						users: (results || []).map((row) => ({
							id: Number(row.id),
							age_estimate: row.age_estimate == null ? null : Number(row.age_estimate),
						})),
					});
				}

				if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/age-estimates$/)) {
					const userId = Number(pathname.split('/')[2]);
					const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 50), 500));
					const { results } = await db.prepare(
						'SELECT band FROM post_age_estimates WHERE user_id = ? ORDER BY created_at DESC, post_id DESC LIMIT ?',
					).bind(userId, limit).all();
					return json({ bands: (results || []).map((row) => row.band) });
				}

				if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/age-estimate$/)) {
					const userId = Number(pathname.split('/')[2]);
					const body = await request.json();
					const sets = [];
					const values = [];
					if (body.ageEstimate !== undefined) {
						const estimate = body.ageEstimate == null ? null : Number(body.ageEstimate);
						if (estimate != null && (!Number.isFinite(estimate) || estimate < 0 || estimate > 120)) return badRequest('Invalid age estimate');
						sets.push('age_estimate = ?'); values.push(estimate);
					}
					if (body.ageSource !== undefined) {
						if (body.ageSource != null && !['post', 'ondevice', 'api'].includes(body.ageSource)) return badRequest('Invalid age source');
						sets.push('age_source = ?'); values.push(body.ageSource || null);
					}
					if (body.ageSamples !== undefined) { sets.push('age_samples = ?'); values.push(Math.max(0, Number(body.ageSamples) || 0)); }
					if (body.ageEstimatedAt !== undefined) { sets.push('age_estimated_at = ?'); values.push(body.ageEstimatedAt == null ? null : String(body.ageEstimatedAt)); }
					if (sets.length > 0) {
						values.push(userId);
						await db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...values).run();
					}
					const row = await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
					return json(normalizeUserRow(row));
				}

				if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)$/)) {
					const userId = Number(pathname.split('/')[2]);
					const row = await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
					return json(normalizeUserRow(row));
				}

				if (method === 'POST' && pathname === '/moderation-reports') {
					const body = await request.json();
					const reporterUserId = Number(body.reporterUserId);
					const targetKind = String(body.targetKind || '');
					const targetId = ['dm', 'dm_message'].includes(targetKind)
						? String(body.targetId || '').trim()
						: Number(body.targetId);
					const description = String(body.description || '');
					const assignmentType = ['freeze_appeal', 'verification_application'].includes(body.assignmentType)
						? body.assignmentType
						: 'report';
					const validTargetId = ['dm', 'dm_message'].includes(targetKind)
						? targetId.length > 0 && targetId.length <= 256
						: Number.isInteger(targetId);
					if (!Number.isInteger(reporterUserId) || !validTargetId || !['user', 'post', 'dm', 'dm_message'].includes(targetKind)) {
						return badRequest('Invalid moderation report');
					}
					const now = body.createdAt || new Date().toISOString();
					const hasExplicitId = body.id != null && Number.isSafeInteger(Number(body.id)) && Number(body.id) > 0;
					let createdId;
					if (hasExplicitId) {
						createdId = Number(body.id);
						await db.prepare(
							`INSERT INTO moderation_reports
								(id, reporter_user_id, target_kind, target_id, description, target_snapshot, assignment_type, status, excluded_admin_ids, created_at)
							 VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '[]', ?)`
						).bind(
							createdId,
							reporterUserId,
							targetKind,
							targetId,
							description,
							JSON.stringify(body.targetSnapshot || {}),
							assignmentType,
							now,
						).run();
					} else {
						const result = await db.prepare(
							`INSERT INTO moderation_reports
								(reporter_user_id, target_kind, target_id, description, target_snapshot, assignment_type, status, excluded_admin_ids, created_at)
							 VALUES (?, ?, ?, ?, ?, ?, 'pending', '[]', ?)`
						).bind(
							reporterUserId,
							targetKind,
							targetId,
							description,
							JSON.stringify(body.targetSnapshot || {}),
							assignmentType,
							now,
						).run();
						createdId = result.meta.last_row_id;
					}
					const row = await db.prepare('SELECT * FROM moderation_reports WHERE id = ?').bind(createdId).first();
					return json(normalizeModerationReportRow(row), 201);
				}

				if (method === 'POST' && pathname === '/moderation-reports/open-by-target') {
					const body = await request.json();
					const targetKind = String(body.targetKind || '');
					const targetId = ['dm', 'dm_message'].includes(targetKind)
						? String(body.targetId || '').trim()
						: Number(body.targetId);
					const reporterUserId = body.reporterUserId != null ? Number(body.reporterUserId) : null;
					const row = await db.prepare(
						`SELECT * FROM moderation_reports
						 WHERE target_kind = ? AND target_id = ? AND assignment_type = 'report' AND status IN ('pending', 'assigned')
						   AND (? IS NULL OR reporter_user_id = ?)
						 ORDER BY created_at ASC, id ASC LIMIT 1`
					).bind(targetKind, targetId, reporterUserId, reporterUserId).first();
					return json(normalizeModerationReportRow(row));
				}

				if (method === 'POST' && pathname.match(/^\/moderation-reports\/(\d+)\/snapshot$/)) {
					const reportId = Number(pathname.split('/')[2]);
					const body = await request.json();
					await db.prepare('UPDATE moderation_reports SET target_snapshot = ? WHERE id = ?')
						.bind(JSON.stringify(body.targetSnapshot || {}), reportId).run();
					const row = await db.prepare('SELECT * FROM moderation_reports WHERE id = ?').bind(reportId).first();
					return json(normalizeModerationReportRow(row));
				}

				if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/moderation-appeal\/open$/)) {
					const userId = Number(pathname.split('/')[2]);
					const row = await db.prepare(
						`SELECT * FROM moderation_reports
						 WHERE reporter_user_id = ? AND assignment_type = 'freeze_appeal' AND status <> 'resolved'
						 ORDER BY created_at DESC LIMIT 1`
					).bind(userId).first();
					return json(normalizeModerationReportRow(row));
				}

				if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/moderation-verification\/open$/)) {
					const userId = Number(pathname.split('/')[2]);
					const row = await db.prepare(
						`SELECT * FROM moderation_reports
						 WHERE reporter_user_id = ? AND assignment_type = 'verification_application' AND status <> 'resolved'
						 ORDER BY created_at DESC LIMIT 1`
					).bind(userId).first();
					return json(normalizeModerationReportRow(row));
				}

				if (method === 'POST' && pathname === '/moderation-reports/admin-workloads') {
					const body = await request.json();
					const excluded = [...new Set((Array.isArray(body.excludedAdminIds) ? body.excludedAdminIds : [])
						.map(Number)
						.filter(Number.isInteger))];
					const placeholders = excluded.map(() => '?').join(', ');
					const exclusionClause = excluded.length > 0 ? `AND u.id NOT IN (${placeholders})` : '';
					const { results } = await db.prepare(
						`SELECT u.id AS admin_id, COUNT(r.id) AS active_count
						 FROM users u
						 LEFT JOIN moderation_reports r ON r.assigned_admin_id = u.id AND r.status = 'assigned'
						 WHERE u.admin = 1 AND u.admin_request_excluded = 0 AND COALESCE(u.freeze, '') = '' ${exclusionClause}
						 GROUP BY u.id`
					).bind(...excluded).all();
					return json((results || []).map((row) => ({
						adminId: Number(row.admin_id),
						activeCount: Number(row.active_count || 0),
					})));
				}

				if (method === 'POST' && pathname === '/moderation-reports/overdue') {
					const body = await request.json();
					const cutoff = String(body.cutoff || '');
					// lease: 最近 claim した行は管理者が作業中。スイープ側で除外しないと再割り当てが二重対応を生む。
					const claimStaleBefore = body.claimStaleBefore == null || body.claimStaleBefore === ''
						? null
						: String(body.claimStaleBefore);
					const claimClause = claimStaleBefore ? 'AND (claimed_at IS NULL OR claimed_at <= ?)' : '';
					const limit = Math.max(1, Math.min(Number(body.limit) || 100, 100));
					const bindings = claimStaleBefore ? [cutoff, claimStaleBefore, limit] : [cutoff, limit];
					const { results } = await db.prepare(
						`SELECT * FROM moderation_reports
						 WHERE status = 'assigned' AND assigned_at IS NOT NULL AND assigned_at <= ?
						 ${claimClause}
						 ORDER BY assigned_at ASC LIMIT ?`
					).bind(...bindings).all();
					return json((results || []).map(normalizeModerationReportRow));
				}

				if (method === 'POST' && pathname === '/moderation-reports/unassigned') {
					const body = await request.json();
					const limit = Math.max(1, Math.min(Number(body.limit) || 100, 100));
					const { results } = await db.prepare(
						`SELECT * FROM moderation_reports
						 WHERE status = 'pending' ORDER BY created_at ASC, id ASC LIMIT ?`
					).bind(limit).all();
					return json((results || []).map(normalizeModerationReportRow));
				}

				if (method === 'GET' && pathname.match(/^\/moderation-reports\/admin\/(\d+)\/summary$/)) {
					const adminId = Number(pathname.split('/')[3]);
					const status = url.searchParams.get('status') || 'assigned';
					const { results } = await db.prepare(
						`SELECT target_kind, COALESCE(json_extract(target_snapshot, '$.post.groupId'), '') AS group_id, COUNT(*) AS total
						 FROM moderation_reports r WHERE assigned_admin_id = ? AND (? = '' OR status = ?)
						 AND ${ASSIGNED_REPORT_ACCESS_SQL} GROUP BY target_kind, group_id`
					).bind(adminId, status, status).all();
					const by_target_kind = {}; const by_group = {}; let total = 0;
					for (const row of results || []) { const n = Number(row.total || 0); total += n; by_target_kind[row.target_kind || ''] = (by_target_kind[row.target_kind || ''] || 0) + n; const g = String(row.group_id ?? ''); by_group[g] = (by_group[g] || 0) + n; }
					return json({ total, by_target_kind, by_group });
				}

				if (method === 'GET' && pathname.match(/^\/moderation-reports\/admin\/(\d+)\/count$/)) {
					const adminId = Number(pathname.split('/')[3]);
					const status = url.searchParams.get('status') || 'assigned';
					const row = await db.prepare(
						`SELECT COUNT(*) AS count FROM moderation_reports
						 WHERE assigned_admin_id = ? AND (? = '' OR status = ?)`
					).bind(adminId, status, status).first();
					return json({ count: Number(row?.count || 0) });
				}

				if (method === 'GET' && pathname.match(/^\/moderation-reports\/admin\/(\d+)$/)) {
					const adminId = Number(pathname.split('/')[3]);
					const status = url.searchParams.get('status') || 'assigned';
					const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 50), 100));
					const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
					const targetKind = url.searchParams.get('targetKind') || '';
					const hasGroupId = url.searchParams.has('groupId');
					const groupId = url.searchParams.get('groupId') || '';
					const { results } = await db.prepare(
						`SELECT r.* FROM moderation_reports r
						 WHERE assigned_admin_id = ? AND (? = '' OR status = ?)
						 AND ${ASSIGNED_REPORT_ACCESS_SQL}
						 AND (? = '' OR target_kind = ?)
						 AND (? = 0 OR COALESCE(CAST(json_extract(target_snapshot, '$.post.groupId') AS TEXT), '') = ?)
						 ORDER BY COALESCE(assigned_at, created_at) DESC, id DESC LIMIT ? OFFSET ?`
					).bind(adminId, status, status, targetKind, targetKind, hasGroupId ? 1 : 0, groupId, limit, offset).all();
					return json((results || []).map(normalizeModerationReportRow));
				}

				if (method === 'GET' && pathname.match(/^\/moderation-reports\/(\d+)$/)) {
					const reportId = Number(pathname.split('/')[2]);
					const row = await db.prepare('SELECT * FROM moderation_reports WHERE id = ?').bind(reportId).first();
					return json(normalizeModerationReportRow(row));
				}

				if (method === 'POST' && pathname.match(/^\/moderation-reports\/(\d+)\/assign$/)) {
					const reportId = Number(pathname.split('/')[2]);
					const body = await request.json();
					const existing = await db.prepare('SELECT * FROM moderation_reports WHERE id = ?').bind(reportId).first();
					if (!existing || existing.status === 'resolved') return json(null);
					if (Object.prototype.hasOwnProperty.call(body, 'expectedAdminId') && Number(existing.assigned_admin_id) !== Number(body.expectedAdminId)) {
						return json(null);
					}
					const excluded = [...new Set((Array.isArray(body.excludedAdminIds) ? body.excludedAdminIds : parseJsonSafe(existing.excluded_admin_ids, []))
						.map(Number)
						.filter(Number.isInteger))];
					const assignedAt = body.assignedAt || new Date().toISOString();
					// SELECT 時点の lease を信用しない: 読み取り後の再claimを無条件 UPDATE が潰して二重対応になるため、assign 自体を CAS にする。
					const claimStaleBefore = body.claimStaleBefore == null || body.claimStaleBefore === ''
						? null
						: String(body.claimStaleBefore);
					const claimClause = claimStaleBefore ? ' AND (claimed_at IS NULL OR claimed_at <= ?)' : '';
					const bindings = [Number(body.adminId), assignedAt, JSON.stringify(excluded), reportId, Number(body.adminId), body.groupModerator ? 1 : 0];
					if (claimStaleBefore) bindings.push(claimStaleBefore);
					const result = await db.prepare(
						`UPDATE moderation_reports
						 SET status = 'assigned', assigned_admin_id = ?, assigned_at = ?, excluded_admin_ids = ?, claimed_at = NULL
						 WHERE id = ? AND status <> 'resolved' AND EXISTS (SELECT 1 FROM users WHERE id = ? AND COALESCE(freeze, '') = '' AND ((admin = 1 AND admin_request_excluded = 0) OR ? = 1))${claimClause}`
					).bind(...bindings).run();
					// changes 0 = CAS 失敗。再SELECT して行を返すとサービス側は奪取成功と誤認する。
					if (result.meta.changes === 0) return json(null);
					const row = await db.prepare('SELECT * FROM moderation_reports WHERE id = ?').bind(reportId).first();
					return json(normalizeModerationReportRow(row));
				}

				if (method === 'POST' && pathname.match(/^\/moderation-reports\/(\d+)\/claim$/)) {
					const reportId = Number(pathname.split('/')[2]);
					const body = await request.json();
					// lease の更新でありロックではない: 現担当者なら何度でも成功させる（freshness 条件を置かない）。
					// 呼び出し側が時刻を寄越さないと NULL になって lease が常に切れている事になるので現在時刻に倒す。
					const claimedAt = typeof body.claimedAt === 'string' && body.claimedAt
						? body.claimedAt
						: new Date().toISOString();
					const result = await db.prepare(
						`UPDATE moderation_reports
						 SET claimed_at = ?
						 WHERE id = ? AND status = 'assigned' AND assigned_admin_id = ?`
					).bind(claimedAt, reportId, Number(body.adminId)).run();
					if (result.meta.changes === 0) return json(null);
					const row = await db.prepare('SELECT * FROM moderation_reports WHERE id = ?').bind(reportId).first();
					return json(normalizeModerationReportRow(row));
				}

				if (method === 'POST' && pathname.match(/^\/moderation-reports\/(\d+)\/resolve$/)) {
					const reportId = Number(pathname.split('/')[2]);
					const body = await request.json();
					const now = new Date().toISOString();
					const result = await db.prepare(
						`UPDATE moderation_reports
						 SET status = 'resolved', resolution = ?, resolved_at = ?, claimed_at = NULL
						 WHERE id = ? AND assigned_admin_id = ? AND status = 'assigned'`
					).bind(JSON.stringify(body.resolution || {}), now, reportId, Number(body.adminId)).run();
					if (result.meta.changes === 0) return json(null);
					const row = await db.prepare('SELECT * FROM moderation_reports WHERE id = ?').bind(reportId).first();
					return json(normalizeModerationReportRow(row));
				}

				if (method === 'POST' && pathname.match(/^\/moderation-reports\/(\d+)\/resolution$/)) {
					const reportId = Number(pathname.split('/')[2]);
					const body = await request.json();
					const result = await db.prepare(
						`UPDATE moderation_reports
						 SET resolution = ?
						 WHERE id = ? AND status = 'resolved'`
					).bind(JSON.stringify(body.resolution || {}), reportId).run();
					if (result.meta.changes === 0) return json(null);
					const row = await db.prepare('SELECT * FROM moderation_reports WHERE id = ?').bind(reportId).first();
					return json(normalizeModerationReportRow(row));
				}

				if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/follow$/)) {
				const followingId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const followerId = Number(body.followerId);

				if (followerId === followingId) {
					return json({ error: 'Cannot follow yourself' }, 400);
				}
				const existing = await db.prepare('SELECT 1 FROM follows WHERE follower_id = ? AND following_id = ?').bind(followerId, followingId).first();
				if (existing) {
					await db.prepare('DELETE FROM follows WHERE follower_id = ? AND following_id = ?').bind(followerId, followingId).run();
					return json({ following: false });
				}
				const { results: users } = await db.prepare('SELECT id FROM users WHERE id IN (?, ?)').bind(followerId, followingId).all();
				if (!users || users.length < 2) {
					return json({ error: 'User not found' }, 404);
				}
				const now = new Date().toISOString();
				await db.prepare('INSERT INTO follows (follower_id, following_id, created_at) VALUES (?, ?, ?)').bind(followerId, followingId, now).run();
				return json({ following: true });
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/block$/)) {
				const targetUserId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId);
				if (!userId || !targetUserId) {
					return json({ error: 'Invalid user id' }, 400);
				}
				if (userId === targetUserId) {
					return json({ error: 'Cannot block yourself' }, 400);
				}

				const user = await db.prepare('SELECT id, block FROM users WHERE id = ?').bind(userId).first();
				if (!user) {
					return json({ error: 'User not found' }, 404);
				}

				let currentBlock = [];
				try {
					currentBlock = Array.isArray(user.block) ? user.block : JSON.parse(user.block || '[]');
				} catch (_) {
					currentBlock = [];
				}
				currentBlock = Array.isArray(currentBlock)
					? currentBlock.map(Number).filter((n) => Number.isInteger(n) && n > 0 && n !== userId)
					: [];

				const isBlocked = currentBlock.includes(targetUserId);
				const newBlock = isBlocked
					? currentBlock.filter((id) => id !== targetUserId)
					: [...currentBlock, targetUserId];
				const sortedBlock = [...new Set(newBlock)].sort((a, b) => a - b);

				await db.prepare('UPDATE users SET block = ? WHERE id = ?').bind(JSON.stringify(sortedBlock), userId).run();

				if (!isBlocked) {
					await db.prepare('DELETE FROM follows WHERE (follower_id = ? AND following_id = ?) OR (follower_id = ? AND following_id = ?)')
						.bind(userId, targetUserId, targetUserId, userId).run();
				}

				return json({
					blocked: !isBlocked,
					block: sortedBlock,
				});
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/mute$/)) {
				const targetUserId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId);
				if (!userId || !targetUserId) {
					return json({ error: 'Invalid user id' }, 400);
				}
				if (userId === targetUserId) {
					return json({ error: 'Cannot mute yourself' }, 400);
				}
				const user = await db.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first();
				if (!user) {
					return json({ error: 'User not found' }, 404);
				}
				const deleted = await db.prepare('DELETE FROM user_mutes WHERE user_id = ? AND muted_user_id = ?').bind(userId, targetUserId).run();
				const muted = Number(deleted?.meta?.changes || 0) === 0;
				if (muted) {
					await db.prepare('INSERT INTO user_mutes (user_id, muted_user_id) VALUES (?, ?) ON CONFLICT DO NOTHING').bind(userId, targetUserId).run();
				}
				const { results } = await db.prepare('SELECT muted_user_id FROM user_mutes WHERE user_id = ? ORDER BY muted_user_id').bind(userId).all();
				return json({
					muted,
					mute: (results || []).map((row) => Number(row.muted_user_id)),
				});
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/mutes$/)) {
				const userId = Number(pathname.split('/')[2]);
				const { results } = await db.prepare('SELECT muted_user_id FROM user_mutes WHERE user_id = ? ORDER BY muted_user_id').bind(userId).all();
				return json({ mute: (results || []).map((row) => Number(row.muted_user_id)) });
			}

			if (method === 'POST' && pathname === '/users/mute-relationships') {
				const body = await request.json();
				const userId = Number(body?.userId);
				const candidateIds = [...new Set((Array.isArray(body?.candidateIds) ? body.candidateIds : [])
					.map(Number)
					.filter((id) => Number.isSafeInteger(id) && id >= 0 && id !== userId))].slice(0, 500);
				if (!Number.isSafeInteger(userId) || userId < 0 || candidateIds.length === 0) {
					return json({ muted_ids: [], muter_ids: [] });
				}
				const placeholders = candidateIds.map(() => '?').join(', ');
				const { results } = await db.prepare(
					`SELECT muted_user_id AS user_id, 'muted' AS direction
					 FROM user_mutes
					 WHERE user_id = ? AND muted_user_id IN (${placeholders})
					 UNION ALL
					 SELECT user_id AS user_id, 'muter' AS direction
					 FROM user_mutes
					 WHERE muted_user_id = ? AND user_id IN (${placeholders})`
				).bind(userId, ...candidateIds, userId, ...candidateIds).all();
				const muted_ids = [];
				const muter_ids = [];
				for (const row of results || []) {
					if (row.direction === 'muted') muted_ids.push(Number(row.user_id));
					if (row.direction === 'muter') muter_ids.push(Number(row.user_id));
				}
				return json({ muted_ids, muter_ids });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/is-following$/)) {
				const followingId = Number(pathname.split('/')[2]);
				const followerId = Number(url.searchParams.get('followerId'));
				const existing = await db.prepare('SELECT 1 FROM follows WHERE follower_id = ? AND following_id = ?').bind(followerId, followingId).first();
				return json({ following: Boolean(existing) });
			}

			if (method === 'POST' && pathname === '/users/follow-relationships') {
				const body = await request.json();
				const userId = Number(body?.userId);
				const candidateIds = [...new Set((Array.isArray(body?.candidateIds) ? body.candidateIds : [])
					.map(Number)
					.filter((id) => Number.isSafeInteger(id) && id >= 0 && id !== userId))].slice(0, 500);
				if (!Number.isSafeInteger(userId) || userId < 0 || candidateIds.length === 0) {
					return json({ following_ids: [], follower_ids: [] });
				}
				const placeholders = candidateIds.map(() => '?').join(', ');
				const { results } = await db.prepare(
					`SELECT following_id AS user_id, 'following' AS direction
					 FROM follows
					 WHERE follower_id = ? AND following_id IN (${placeholders})
					 UNION ALL
					 SELECT follower_id AS user_id, 'follower' AS direction
					 FROM follows
					 WHERE following_id = ? AND follower_id IN (${placeholders})`
				).bind(userId, ...candidateIds, userId, ...candidateIds).all();
				const following_ids = [];
				const follower_ids = [];
				for (const row of results || []) {
					if (row.direction === 'following') following_ids.push(Number(row.user_id));
					if (row.direction === 'follower') follower_ids.push(Number(row.user_id));
				}
				return json({ following_ids, follower_ids });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/following$/)) {
				const userId = Number(pathname.split('/')[2]);
				const limit = Math.min(Number(url.searchParams.get('limit') || 100), 500);
				const decodedCursor = decodePostCursor(url.searchParams.get('cursor'));
				const withNextCursor = url.searchParams.get('withNextCursor') === 'true';
				const fetchLimit = limit + 1;
				let query;
				let bindings;

				if (decodedCursor) {
					query = `SELECT u.*, f.created_at AS follow_created_at
						 FROM follows f JOIN users u ON u.id = f.following_id
						 WHERE f.follower_id = ? AND (f.created_at < ? OR (f.created_at = ? AND f.following_id < ?))
						 ORDER BY f.created_at DESC, f.following_id DESC LIMIT ?`;
					bindings = [userId, decodedCursor.createdAt, decodedCursor.createdAt, decodedCursor.id, fetchLimit];
				} else {
					const offset = Math.max(Number(url.searchParams.get('offset') || 0), 0);
					query = `SELECT u.*, f.created_at AS follow_created_at
						 FROM follows f JOIN users u ON u.id = f.following_id
						 WHERE f.follower_id = ?
						 ORDER BY f.created_at DESC, f.following_id DESC LIMIT ? OFFSET ?`;
					bindings = [userId, fetchLimit, offset];
				}

				const { results } = await db.prepare(query).bind(...bindings).all();
				const rows = results || [];
				const hasMore = rows.length > limit;
				const slice = rows.slice(0, limit);
				const lastRow = slice.length > 0 ? slice[slice.length - 1] : null;
				const nextCursor = hasMore && lastRow
					? encodePostCursor({ id: Number(lastRow.id), created_at: lastRow.follow_created_at })
					: null;
				const users = slice.map(normalizeUserRow);

				if (withNextCursor) {
					return json({
						users,
						has_more: hasMore,
						next_cursor: nextCursor,
					});
				}
				return json(users);
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/followers$/)) {
				const userId = Number(pathname.split('/')[2]);
				const limit = Math.min(Number(url.searchParams.get('limit') || 100), 500);
				const decodedCursor = decodePostCursor(url.searchParams.get('cursor'));
				const withNextCursor = url.searchParams.get('withNextCursor') === 'true';
				const fetchLimit = limit + 1;
				let query;
				let bindings;

				if (decodedCursor) {
					query = `SELECT u.*, f.created_at AS follow_created_at
						 FROM follows f JOIN users u ON u.id = f.follower_id
						 WHERE f.following_id = ? AND (f.created_at < ? OR (f.created_at = ? AND f.follower_id < ?))
						 ORDER BY f.created_at DESC, f.follower_id DESC LIMIT ?`;
					bindings = [userId, decodedCursor.createdAt, decodedCursor.createdAt, decodedCursor.id, fetchLimit];
				} else {
					const offset = Math.max(Number(url.searchParams.get('offset') || 0), 0);
					query = `SELECT u.*, f.created_at AS follow_created_at
						 FROM follows f JOIN users u ON u.id = f.follower_id
						 WHERE f.following_id = ?
						 ORDER BY f.created_at DESC, f.follower_id DESC LIMIT ? OFFSET ?`;
					bindings = [userId, fetchLimit, offset];
				}

				const { results } = await db.prepare(query).bind(...bindings).all();
				const rows = results || [];
				const hasMore = rows.length > limit;
				const slice = rows.slice(0, limit);
				const lastRow = slice.length > 0 ? slice[slice.length - 1] : null;
				const nextCursor = hasMore && lastRow
					? encodePostCursor({ id: Number(lastRow.id), created_at: lastRow.follow_created_at })
					: null;
				const users = slice.map(normalizeUserRow);

				if (withNextCursor) {
					return json({
						users,
						has_more: hasMore,
						next_cursor: nextCursor,
					});
				}
				return json(users);
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/following\/count$/)) {
				const userId = Number(pathname.split('/')[2]);
				const row = await db.prepare('SELECT COUNT(*) as count FROM follows WHERE follower_id = ?').bind(userId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/followers\/count$/)) {
				const userId = Number(pathname.split('/')[2]);
				const row = await db.prepare('SELECT COUNT(*) as count FROM follows WHERE following_id = ?').bind(userId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/profile-stats$/)) {
				const userId = Number(pathname.split('/')[2]);
				const row = await db.prepare(
					`SELECT
						(SELECT COUNT(*) FROM follows WHERE follower_id = ?) AS following_count,
						(SELECT COUNT(*) FROM follows WHERE following_id = ?) AS follower_count,
						(SELECT COUNT(*) FROM posts WHERE user_id = ? AND scheduled_at IS NULL AND ${PUBLIC_POST_OPTIONS}) AS post_count,
						(SELECT COUNT(*) FROM posts
						 WHERE user_id = ?
						   AND scheduled_at IS NULL
						   AND ${PUBLIC_POST_OPTIONS}
						   AND EXISTS (
								SELECT 1 FROM json_each(CASE WHEN json_valid(attachments) = 1 THEN attachments ELSE '[]' END) AS attachment
								WHERE COALESCE(json_extract(attachment.value, '$.type'), 'file') IN ('image', 'video')
						   )) AS media_count,
						(SELECT post_id FROM pinned_posts WHERE user_id = ? ORDER BY created_at DESC LIMIT 1) AS pinned_post_id`,
				).bind(userId, userId, userId, userId, userId).first();
				return json({
					following_count: Number(row?.following_count || 0),
					follower_count: Number(row?.follower_count || 0),
					post_count: Number(row?.post_count || 0),
					media_count: Number(row?.media_count || 0),
					pinned_post_id: row?.pinned_post_id == null ? null : Number(row.pinned_post_id),
				});
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/following\/ids$/)) {
				const userId = Number(pathname.split('/')[2]);
				const { results } = await db.prepare('SELECT following_id FROM follows WHERE follower_id = ?').bind(userId).all();
				return json((results || []).map((r) => r.following_id));
			}

			// ==================== Groups ====================
			if (method === 'POST' && pathname === '/groups/user-badges-batch') {
				const body = await request.json().catch(() => ({}));
				const userIds = Array.isArray(body?.user_ids) ? body.user_ids.map(Number).filter(Number.isInteger) : [];
				if (userIds.length === 0) return json({ badges: {} });
				const placeholders = userIds.map(() => '?').join(',');
				const query = `
					SELECT gm.user_id, g.id AS group_id, g.name, g.icon_data, gm.joined_at, g.description AS badge_summary
					FROM group_memberships gm
					JOIN groups g ON g.id = gm.group_id
					WHERE gm.user_id IN (${placeholders})
					  AND gm.status = 'active'
					  AND g.deleted_at IS NULL
					  AND g.icon_data IS NOT NULL
					  AND g.icon_data <> ''
					  AND g.visibility IN ('open', 'open_invite')
					ORDER BY gm.user_id, gm.joined_at DESC, g.created_at DESC
				`;
				const { results } = await db.prepare(query).bind(...userIds).all();
				const badges = {};
				userIds.forEach((id) => { badges[id] = []; });
				for (const row of results || []) {
					const uid = Number(row.user_id);
					if (!badges[uid]) badges[uid] = [];
					{
						badges[uid].push({
							id: String(row.group_id),
							name: row.name || '',
							icon_data: row.icon_data,
							...(row.badge_summary ? { badge_summary: row.badge_summary } : {}),
						});
					}
				}
				return json({ badges });
			}

			if (method === 'GET' && pathname === '/groups') {
				try {
					const rawVisibility = String(url.searchParams.get('visibility') || 'open,open_invite');
					const visibility = rawVisibility.split(',').map((value) => value.trim()).filter(Boolean);
					if (visibility.length === 0) return json([]);
					const query = String(url.searchParams.get('query') || '').trim();
					const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 20), 100));
					const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
					const resolver = {
						getUserById: async (id) => db.prepare('SELECT id FROM users WHERE id = ? LIMIT 1').bind(id).first(),
						getUserByScid: async (scid) => db.prepare('SELECT id FROM users WHERE LOWER(scid) = LOWER(?) LIMIT 1').bind(scid).first(),
						getUserByHandleId: async (handleId) => db.prepare('SELECT id FROM users WHERE LOWER(handle_id) = LOWER(?) LIMIT 1').bind(handleId).first(),
					};
					const parsed = await resolveGroupSearchQuery(resolver, query);
					const placeholders = visibility.map(() => '?').join(', ');
					const parameters = [...visibility];
					let sql = `SELECT g.*, (SELECT COUNT(*) FROM group_memberships gm WHERE gm.group_id = g.id AND gm.status = 'active') AS member_count FROM groups g WHERE g.deleted_at IS NULL AND g.visibility IN (${placeholders})`;
					if (!parsed.advanced) {
						const normalizedQuery = query.toLowerCase();
						if (normalizedQuery) {
							sql += ' AND (LOWER(g.name) LIKE ? OR LOWER(g.description) LIKE ?)';
							parameters.push(`%${normalizedQuery}%`, `%${normalizedQuery}%`);
						}
					} else {
						const clauses = buildGroupSearchSql(parsed, { dialect: 'sqlite', values: parameters });
						for (const clause of clauses) sql += ` AND (${clause})`;
					}
					const orderBy = parsed.advanced ? groupSortOrder(parsed.sort, 'sqlite') : 'g.created_at DESC, g.id DESC';
					sql += ` ORDER BY ${orderBy} LIMIT ? OFFSET ?`;
					parameters.push(limit, offset);
					const { results } = await db.prepare(sql).bind(...parameters).all();
					return json((results || []).map(normalizeGroupRow));
				} catch (error) {
					if (error.statusCode === 400) return badRequest(error.message);
					throw error;
				}
			}
			if (method === 'POST' && pathname === '/groups') {
				const body = await request.json();
				const id = String(body.id || '').trim();
				const ownerId = Number(body.ownerId ?? body.owner_id);
				const name = String(body.name || '').trim();
				const visibility = String(body.visibility || 'open');
				if (!id || !Number.isInteger(ownerId) || ownerId < 0 || !name || name.length > 100 || !['open', 'private', 'invite', 'open_invite'].includes(visibility)) return badRequest('Invalid group');
				const description = String(body.description || '');
				if (description.length > 2000) return badRequest('Invalid description');
				const now = body.createdAt || new Date().toISOString();
				await db.prepare(`INSERT INTO groups (id, owner_id, name, description, icon_data, header_image, visibility, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
					.bind(id, ownerId, name, description, body.iconData ?? body.icon_data ?? null, body.headerImage ?? body.header_image ?? null, visibility, now, now).run();
				const row = await db.prepare(`SELECT g.*, 0 AS member_count FROM groups g WHERE g.id = ?`).bind(id).first();
				return json(normalizeGroupRow(row));
			}

			if (method === 'POST' && pathname === '/groups/batch') {
				const body = await request.json().catch(() => ({}));
				const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(String).filter(Boolean))];
				if (ids.length === 0) return json([]);
				const placeholders = ids.map(() => '?').join(', ');
				const { results } = await db.prepare(
					`SELECT g.*, (SELECT COUNT(*) FROM group_memberships gm WHERE gm.group_id = g.id AND gm.status = 'active') AS member_count FROM groups g WHERE g.id IN (${placeholders}) AND g.deleted_at IS NULL`
				).bind(...ids).all();
				return json((results || []).map(normalizeGroupRow));
			}

			if (method === 'GET' && pathname === '/groups/created-count') {
				const ownerId = Number(url.searchParams.get('ownerId') || 0);
				const row = await db.prepare('SELECT COUNT(*) AS count FROM groups WHERE owner_id = ? AND deleted_at IS NULL').bind(ownerId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname.match(/^\/groups\/[^/]+$/)) {
				const groupId = decodeURIComponent(pathname.split('/')[2]);
				const row = await db.prepare(`SELECT g.*, (SELECT COUNT(*) FROM group_memberships gm WHERE gm.group_id = g.id AND gm.status = 'active') AS member_count FROM groups g WHERE g.id = ? AND g.deleted_at IS NULL`).bind(groupId).first();
				return row ? json(normalizeGroupRow(row)) : notFound('Group not found');
			}

			if (method === 'PATCH' && pathname.match(/^\/groups\/[^/]+\/owner$/)) {
				const groupId = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const newOwnerId = Number(body.newOwnerId ?? body.new_owner_id);
				if (!Number.isInteger(newOwnerId) || newOwnerId < 0) return badRequest('Invalid new owner');
				await db.prepare('UPDATE groups SET owner_id = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL').bind(newOwnerId, new Date().toISOString(), groupId).run();
				const row = await db.prepare(`SELECT g.*, (SELECT COUNT(*) FROM group_memberships gm WHERE gm.group_id = g.id AND gm.status = 'active') AS member_count FROM groups g WHERE g.id = ? AND g.deleted_at IS NULL`).bind(groupId).first();
				return row ? json(normalizeGroupRow(row)) : notFound('Group not found');
			}

			if (method === 'PATCH' && pathname.match(/^\/groups\/[^/]+$/)) {
				const groupId = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const fields = [['name', 'name'], ['description', 'description'], ['iconData', 'icon_data'], ['icon_data', 'icon_data'], ['headerImage', 'header_image'], ['header_image', 'header_image'], ['visibility', 'visibility']];
				const sets = []; const values = []; const assigned = new Set();
				for (const [key, column] of fields) {
					if (body[key] === undefined || assigned.has(column)) continue;
					assigned.add(column);
					const value = body[key] == null && ['icon_data', 'header_image'].includes(column) ? null : String(body[key]);
					if (column === 'name' && (!value || value.length > 100)) return badRequest('Invalid group name');
					if (column === 'description' && value.length > 2000) return badRequest('Invalid description');
					if (column === 'visibility' && !['open', 'private', 'invite', 'open_invite'].includes(value)) return badRequest('Invalid visibility');
					sets.push(`${column} = ?`); values.push(value);
				}
				if (sets.length === 0) return badRequest('No editable fields');
				sets.push('updated_at = ?'); values.push(new Date().toISOString(), groupId);
				await db.prepare(`UPDATE groups SET ${sets.join(', ')} WHERE id = ? AND deleted_at IS NULL`).bind(...values).run();
				const row = await db.prepare(`SELECT g.*, (SELECT COUNT(*) FROM group_memberships gm WHERE gm.group_id = g.id AND gm.status = 'active') AS member_count FROM groups g WHERE g.id = ? AND g.deleted_at IS NULL`).bind(groupId).first();
				return row ? json(normalizeGroupRow(row)) : notFound('Group not found');
			}

			if (method === 'DELETE' && pathname.match(/^\/groups\/[^/]+$/)) {
				const groupId = decodeURIComponent(pathname.split('/')[2]);
				const now = new Date().toISOString();
				await db.batch([
					db.prepare('UPDATE groups SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL').bind(now, now, groupId),
					db.prepare('UPDATE posts SET repost_to = NULL WHERE repost_to IN (SELECT id FROM posts WHERE group_id = ?)').bind(groupId),
					db.prepare('DELETE FROM likes WHERE post_id IN (SELECT id FROM posts WHERE group_id = ?)').bind(groupId),
					db.prepare('DELETE FROM stars WHERE post_id IN (SELECT id FROM posts WHERE group_id = ?)').bind(groupId),
					db.prepare('DELETE FROM reposts WHERE post_id IN (SELECT id FROM posts WHERE group_id = ?)').bind(groupId),
					db.prepare('DELETE FROM pinned_posts WHERE post_id IN (SELECT id FROM posts WHERE group_id = ?)').bind(groupId),
					db.prepare('DELETE FROM posts WHERE group_id = ?').bind(groupId),
				]);
				const row = await db.prepare('SELECT * FROM groups WHERE id = ?').bind(groupId).first();
				return row ? json(normalizeGroupRow(row)) : notFound('Group not found');
			}

			if (method === 'GET' && /^\/users\/-?\d+\/profile-groups$/.test(pathname)) {
				const target = Number(pathname.split('/')[2]);
				const viewer = Number(url.searchParams.get('viewer'));
				if (!Number.isSafeInteger(viewer) || viewer <= 0) return badRequest('Invalid viewer');
				const {text, values} = profileGroupPageQuery(target, viewer, {
					groupId: url.searchParams.get('group_id'), hasPosts: url.searchParams.get('has_posts') === '1',
					limit: Math.max(1, Math.min(100, Number(url.searchParams.get('limit')) || 30)),
					offset: Math.max(0, Number(url.searchParams.get('offset')) || 0),
				}, 'sqlite');
				const { results } = await db.prepare(text).bind(...values).all();
				return json(profileGroupPageResult(results || []));
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/groups$/)) {
				const userId = Number(pathname.split('/')[2]);
				const status = String(url.searchParams.get('status') || 'active');
				const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 100), 200));
				const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
				const { results } = await db.prepare(`SELECT g.*, gm.role_id AS membership_role_id, gm.status AS membership_status, gm.joined_at AS membership_joined_at,
					(SELECT COUNT(*) FROM group_memberships count_gm WHERE count_gm.group_id = g.id AND count_gm.status = 'active') AS member_count,
					EXISTS (SELECT 1 FROM posts WHERE posts.group_id = g.id AND posts.user_id = ? AND posts.reply_to IS NULL) AS has_posts
					FROM group_memberships gm JOIN groups g ON g.id = gm.group_id WHERE gm.user_id = ? AND gm.status = ? AND g.deleted_at IS NULL
					ORDER BY gm.joined_at DESC, g.created_at DESC LIMIT ? OFFSET ?`).bind(userId, userId, status, limit, offset).all();
				return json((results || []).map((row) => ({ ...normalizeGroupRow(row), hasPosts: Boolean(row.has_posts), has_posts: Boolean(row.has_posts), membership: normalizeGroupMembershipRow({ group_id: row.id, user_id: userId, role_id: row.membership_role_id, status: row.membership_status, joined_at: row.membership_joined_at }) })));
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/group-ids$/)) {
				const userId = Number(pathname.split('/')[2]);
				const status = String(url.searchParams.get('status') || 'active');
				const { results } = await db.prepare(`SELECT gm.group_id AS group_id
					FROM group_memberships gm JOIN groups g ON g.id = gm.group_id WHERE gm.user_id = ? AND gm.status = ? AND g.deleted_at IS NULL`).bind(userId, status).all();
				return json((results || []).map((row) => String(row.group_id)));
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/group-badges-self$/)) {
				const userId = Number(pathname.split('/')[2]);
				const { results } = await db.prepare(`SELECT g.id AS id, g.name AS name, g.icon_data AS icon_data, g.visibility AS visibility,
					CASE WHEN g.visibility IN ('open', 'open_invite') THEN g.description END AS badge_summary
					FROM group_memberships gm JOIN groups g ON g.id = gm.group_id WHERE gm.user_id = ? AND gm.status = 'active' AND g.deleted_at IS NULL
					ORDER BY gm.joined_at DESC, g.created_at DESC`).bind(userId).all();
				return json((results || []).map((row) => ({ id: row.id, name: row.name || '', icon_data: row.icon_data, iconData: row.icon_data, visibility: row.visibility, ...(row.badge_summary ? { badge_summary: row.badge_summary } : {}) })));
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/groups\/count$/)) {
				const userId = Number(pathname.split('/')[2]);
				const status = String(url.searchParams.get('status') || 'active');
				const row = await db.prepare(`SELECT COUNT(*) AS count
					FROM group_memberships gm JOIN groups g ON g.id = gm.group_id WHERE gm.user_id = ? AND gm.status = ? AND g.deleted_at IS NULL`).bind(userId, status).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/mutual-groups$/)) {
				const userId1 = Number(pathname.split('/')[2]);
				const userId2 = Number(url.searchParams.get('targetUserId') || 0);
				const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 100), 200));
				const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
				if (!userId1 || !userId2) return json([]);
				const { results } = await db.prepare(`SELECT g.*,
					(SELECT COUNT(*) FROM group_memberships count_gm WHERE count_gm.group_id = g.id AND count_gm.status = 'active') AS member_count,
					EXISTS (SELECT 1 FROM posts WHERE posts.group_id = g.id AND posts.user_id = ? AND posts.reply_to IS NULL) AS has_posts
					FROM groups g
					JOIN group_memberships gm1 ON gm1.group_id = g.id AND gm1.user_id = ? AND gm1.status = 'active'
					JOIN group_memberships gm2 ON gm2.group_id = g.id AND gm2.user_id = ? AND gm2.status = 'active'
					WHERE g.deleted_at IS NULL
					ORDER BY g.created_at DESC LIMIT ? OFFSET ?`).bind(userId1, userId1, userId2, limit, offset).all();
				return json((results || []).map((row) => ({ ...normalizeGroupRow(row), hasPosts: Boolean(row.has_posts), has_posts: Boolean(row.has_posts) })));
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/mutual-groups\/count$/)) {
				const userId1 = Number(pathname.split('/')[2]);
				const userId2 = Number(url.searchParams.get('targetUserId') || 0);
				if (!userId1 || !userId2) return json({ count: 0 });
				const row = await db.prepare(`SELECT COUNT(*) AS count
					FROM groups g
					JOIN group_memberships gm1 ON gm1.group_id = g.id AND gm1.user_id = ? AND gm1.status = 'active'
					JOIN group_memberships gm2 ON gm2.group_id = g.id AND gm2.user_id = ? AND gm2.status = 'active'
					WHERE g.deleted_at IS NULL`).bind(userId1, userId2).first();
				return json({ count: Number(row?.count || 0) });
			}

			// ==================== NyaitterConnect ====================
			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/connect\/instances$/)) {
				const userId = Number(pathname.split('/')[2]);
				const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 50), 100));
				const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
				const { results } = await db.prepare(
					`SELECT i.*, cp.role AS participant_role, cp.joined_at AS participant_joined_at,
						 (SELECT COUNT(*) FROM connect_participants count_cp WHERE count_cp.instance_id = i.id AND count_cp.role <> 'invited') AS participant_count
					 FROM connect_participants cp JOIN connect_instances i ON i.id = cp.instance_id
					 WHERE cp.user_id = ?
					 ORDER BY i.created_at DESC, i.id DESC LIMIT ? OFFSET ?`
				).bind(userId, limit, offset).all();
				return json((results || []).map((row) => ({
					...normalizeConnectInstanceRow(row),
					participant: normalizeConnectParticipantRow({ instance_id: row.id, user_id: userId, role: row.participant_role, joined_at: row.participant_joined_at }),
				})));
			}

			if (method === 'GET' && pathname === '/connect/instances/count') {
				const hostId = Number(url.searchParams.get('hostId') || 0);
				const row = await db.prepare('SELECT COUNT(*) AS count FROM connect_instances WHERE host_id = ?').bind(hostId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname === '/connect/instances') {
				const query = String(url.searchParams.get('query') || '').trim().toLowerCase();
				const ref = url.searchParams.get('ref');
				const tag = url.searchParams.get('tag');
				const viewerId = Number(url.searchParams.get('viewerId') || 0);
				const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 20), 100));
				const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
				const clauses = [];
				const parameters = [];
				if (ref != null) { clauses.push('i.ref = ?'); parameters.push(ref); }
				if (tag != null) { clauses.push('EXISTS (SELECT 1 FROM json_each(i.tags) WHERE value = ?)'); parameters.push(tag); }
				if (query) { clauses.push('LOWER(i.name) LIKE ?'); parameters.push(`%${query}%`); }
				clauses.push(`(i.host_id = ?
					OR (NOT EXISTS (SELECT 1 FROM users hu, json_each(hu.block) WHERE hu.id = i.host_id AND json_each.value = ?)
						AND NOT EXISTS (SELECT 1 FROM users vu, json_each(vu.block) WHERE vu.id = ? AND json_each.value = i.host_id)))`);
				parameters.push(viewerId, viewerId, viewerId);
				clauses.push(`(
					i.host_id = ?
					OR EXISTS (SELECT 1 FROM connect_participants jp WHERE jp.instance_id = i.id AND jp.user_id = ?)
					OR i.type = 'public'
					OR (i.type = 'follower' AND EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = ? AND f.following_id = i.host_id))
					OR (i.type = 'friend' AND EXISTS (SELECT 1 FROM follows f1 WHERE f1.follower_id = ? AND f1.following_id = i.host_id)
					    AND EXISTS (SELECT 1 FROM follows f2 WHERE f2.follower_id = i.host_id AND f2.following_id = ?))
					OR (i.type = 'group' AND i.group_id IS NOT NULL AND EXISTS (SELECT 1 FROM group_memberships gm WHERE gm.group_id = i.group_id AND gm.user_id = ? AND gm.status = 'active'))
				)`);
				parameters.push(viewerId, viewerId, viewerId, viewerId, viewerId, viewerId);
				const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
				parameters.push(limit, offset);
				const { results } = await db.prepare(
					`SELECT i.*, (SELECT COUNT(*) FROM connect_participants cp WHERE cp.instance_id = i.id AND cp.role <> 'invited') AS participant_count
					 FROM connect_instances i ${where}
					 ORDER BY i.created_at DESC, i.id DESC LIMIT ? OFFSET ?`
				).bind(...parameters).all();
				return json((results || []).map(normalizeConnectInstanceRow));
			}

			if (method === 'POST' && pathname === '/connect/instances/empty-expired') {
				const body = await request.json();
				const cutoff = String(body.cutoff || '');
				if (!cutoff) return badRequest('Invalid cutoff');
				const info = await db.prepare(
					`DELETE FROM connect_instances
					 WHERE empty_since IS NOT NULL AND empty_since <= ?
					 AND NOT EXISTS (SELECT 1 FROM connect_participants WHERE instance_id = connect_instances.id AND role <> 'invited')`
				).bind(cutoff).run();
				return json({ deleted: Number(info?.meta?.changes || 0) });
			}

			if (method === 'POST' && pathname === '/maintenance/idle-candidates') {
				const body = await request.json();
				const inactiveBefore = String(body.inactiveBefore || '');
				const noEngagementBefore = String(body.noEngagementBefore || '');
				if (!inactiveBefore || !noEngagementBefore) return badRequest('Invalid cutoff');
				const limit = Math.max(1, Math.min(Math.trunc(Number(body.batchSize)) || 20, 100));
				const lastActivity = `COALESCE(u.last_active_at, (
					SELECT MAX(t) FROM (
						SELECT MAX(created_at) AS t FROM posts WHERE user_id = u.id
						UNION ALL SELECT MAX(created_at) FROM likes WHERE user_id = u.id
						UNION ALL SELECT MAX(created_at) FROM stars WHERE user_id = u.id
						UNION ALL SELECT MAX(created_at) FROM reposts WHERE user_id = u.id
						UNION ALL SELECT MAX(sent_at) FROM dm_messages WHERE sender_id = u.id
						UNION ALL SELECT MAX(created_at) FROM sessions WHERE user_id = u.id
					)
				))`;
				const { results } = await db.prepare(
					`SELECT u.id, ${lastActivity} AS last_activity_at
					 FROM users u
					 WHERE u.id > 0 AND NOT COALESCE(u.admin, 0)
						 AND COALESCE(u."freeze", '') = ''
						 AND u.account_operation IS NULL
						 AND u.auth_provider <> 'nyaitter'
						 AND ${lastActivity} < ?
						 AND NOT EXISTS (
							 SELECT 1 FROM likes l JOIN posts p ON p.id = l.post_id
							 WHERE p.user_id = u.id AND l.created_at >= ?
						 )
						 AND NOT EXISTS (
							 SELECT 1 FROM stars s JOIN posts p ON p.id = s.post_id
							 WHERE p.user_id = u.id AND s.created_at >= ?
						 )
						 AND NOT EXISTS (
							 SELECT 1 FROM reposts r JOIN posts p ON p.id = r.post_id
							 WHERE p.user_id = u.id AND r.created_at >= ?
						 )
						 AND NOT EXISTS (
							 SELECT 1 FROM posts r
							 WHERE r.reply_to IN (SELECT id FROM posts WHERE user_id = u.id)
								 AND r.created_at >= ?
						 )
					 ORDER BY last_activity_at ASC
					 LIMIT ?`,
				).bind(inactiveBefore, noEngagementBefore, noEngagementBefore, noEngagementBefore, noEngagementBefore, limit).all();
				return json((results || []).map((row) => ({ id: Number(row.id), lastActivityAt: row.last_activity_at || null })));
			}

			if (method === 'POST' && pathname === '/maintenance/retention-sweep') {
				const body = await request.json();
				const modLogRetryBefore = String(body.modLogRetryBefore || '');
				const notificationsBefore = String(body.notificationsBefore || '');
				const expiredBefore = String(body.expiredBefore || '');
				if (!modLogRetryBefore || !notificationsBefore || !expiredBefore) return badRequest('Invalid cutoff');
				const limit = Math.max(1, Math.min(Math.trunc(Number(body.batchSize)) || 1000, 10000));
				const targets = [
					['modLogs', 'mod_logs', 'id', `action = 'moderate_post_retry' AND created_at < ?`, modLogRetryBefore],
					['notifications', 'notifications', 'id', 'created_at < ?', notificationsBefore],
					['sessions', 'sessions', 'token', 'expires_at < ?', expiredBefore],
					['loginApprovals', 'login_approvals', 'id', 'expires_at < ?', expiredBefore],
					// 保持期間は「期限＋30日」。専用の締め切りが来た場合はそちらを使う。
					['deviceLoginRequests', 'device_login_requests', 'id', 'expires_at < ?', String(body.deviceLoginBefore || expiredBefore)],
				];
				// 新しい締め切りは任意。無い場合はその対象を飛ばす。
				// translations.created_at はエポックミリ秒のため、翻訳用語だけは数値で比較する。
				if (body.modLogSuccessBefore) {
					targets.push(['modLogSuccess', 'mod_logs', 'id', `result = 'success' AND created_at < ?`, String(body.modLogSuccessBefore)]);
				}
				if (body.translationTermsBefore) {
					const termsCutoffMs = new Date(body.translationTermsBefore).getTime();
					if (Number.isFinite(termsCutoffMs)) {
						targets.push(['translationTerms', 'translation_terms', 'rowid', 'translation_id IN (SELECT id FROM translations WHERE created_at < ?)', termsCutoffMs]);
					}
				}
				if (body.translationsBefore) {
					const translationsCutoffMs = new Date(body.translationsBefore).getTime();
					if (Number.isFinite(translationsCutoffMs)) {
						targets.push(['translations', 'translations', 'id', 'created_at < ?', translationsCutoffMs]);
					}
				}
				if (body.postEventsCompletedBefore) {
					targets.push(['postEventsCompleted', 'post_events', 'id', `status = 'completed' AND processed_at < ?`, String(body.postEventsCompletedBefore)]);
				}
				if (body.postEventsFailedBefore) {
					targets.push(['postEventsFailed', 'post_events', 'id', `status = 'failed' AND created_at < ?`, String(body.postEventsFailedBefore)]);
				}
				if (body.accountRecoveryBefore) {
					targets.push(['accountRecoveryRequests', 'account_recovery_requests', 'id', `status IN ('blocked', 'expired', 'consumed') AND COALESCE(consumed_at, decided_at, started_at) < ?`, String(body.accountRecoveryBefore)]);
				}
				if (body.logsBefore) {
					targets.push(['logs', 'logs', 'id', 'log_time < ?', String(body.logsBefore)]);
				}
				if (body.groupHistoryBefore) {
					targets.push(['groupInvites', 'group_invites', 'id', `status <> 'pending' AND COALESCE(responded_at, created_at) < ?`, String(body.groupHistoryBefore)]);
					targets.push(['groupJoinRequests', 'group_join_requests', 'id', `status <> 'pending' AND COALESCE(reviewed_at, created_at) < ?`, String(body.groupHistoryBefore)]);
				}
				const counts = {};
				// 主キーが複合のため、汎用の単一キー削除ではなく rowid でバッチ削除する。
				if (body.groupDmSendRequestsBefore) {
					let total = 0;
					for (;;) {
						const info = await db.prepare(
							'DELETE FROM group_dm_send_requests WHERE rowid IN (SELECT rowid FROM group_dm_send_requests WHERE created_at < ? LIMIT ?)'
						).bind(String(body.groupDmSendRequestsBefore), limit).run();
						const deleted = Number(info?.meta?.changes || 0);
						total += deleted;
						if (deleted < limit) break;
					}
					counts.groupDmSendRequests = total;
				}
				for (const [key, table, keyColumn, condition, cutoff] of targets) {
					let total = 0;
					for (;;) {
						const info = await db.prepare(
							`DELETE FROM ${table} WHERE ${keyColumn} IN (SELECT ${keyColumn} FROM ${table} WHERE ${condition} LIMIT ?)`
						).bind(cutoff, limit).run();
						const deleted = Number(info?.meta?.changes || 0);
						total += deleted;
						if (deleted < limit) break;
					}
					counts[key] = total;
				}
				// キーコード証明はセッションとBotトークン単位の記録。消えた
				// セッションと消えた利用者の分は残さない。利用者全体とBotの行は残す。
				{
					let total = 0;
					for (;;) {
						const info = await db.prepare(
							`DELETE FROM dm_e2e_session_state WHERE rowid IN (
								SELECT s.rowid FROM dm_e2e_session_state s
								 WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = s.user_id)
								    OR (s.session_hash <> '' AND s.session_hash NOT LIKE 'bot:%' AND NOT EXISTS (
								          SELECT 1 FROM sessions sess
								           WHERE sess.user_id = s.user_id
								             AND sess.token = s.session_hash
								             AND sess.expires_at > ?))
								 LIMIT ?)`,
						).bind(expiredBefore, limit).run();
						const deleted = Number(info?.meta?.changes || 0);
						total += deleted;
						if (deleted < limit) break;
					}
					counts.dmE2eSessionStates = total;
				}
				// 却下通知の記録は、対象ノートが消えた分だけ残さない。
				{
					let total = 0;
					for (;;) {
						const info = await db.prepare(
							`DELETE FROM reputation_notice_claims WHERE rowid IN (
								SELECT rowid FROM reputation_notice_claims
								 WHERE notice_key GLOB 'note-rejected:[0-9]*'
								   AND substr(notice_key, 15) NOT GLOB '*[^0-9]*'
								   AND NOT EXISTS (
								         SELECT 1 FROM community_notes n
								          WHERE n.id = CAST(substr(notice_key, 15) AS INTEGER))
								 LIMIT ?)`,
						).bind(limit).run();
						const deleted = Number(info?.meta?.changes || 0);
						total += deleted;
						if (deleted < limit) break;
					}
					counts.reputationNoticeClaims = total;
				}
				return json(counts);
			}

			if (method === 'POST' && pathname === '/connect/instances') {
				const body = await request.json();
				const id = String(body.id || '').trim();
				const hostId = Number(body.hostId ?? body.host_id);
				const name = String(body.name || '').trim();
				const type = String(body.type || 'public');
				if (!id || !Number.isInteger(hostId) || hostId < 0 || !name || name.length > 50 || !['public', 'follower', 'friend', 'invite', 'group'].includes(type)) return badRequest('Invalid instance');
				const now = body.createdAt || new Date().toISOString();
				await db.prepare(
					'INSERT INTO connect_instances (id, host_id, name, ref, type, group_id, tags, memory, max_participants, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
				).bind(id, hostId, name, body.ref ?? null, type, body.groupId ?? body.group_id ?? null, JSON.stringify(Array.isArray(body.tags) ? body.tags.map(String) : []), body.memory ?? null, body.maxParticipants ?? body.max_participants ?? null, now, now).run();
				const row = await db.prepare('SELECT i.*, 0 AS participant_count FROM connect_instances i WHERE i.id = ?').bind(id).first();
				return json(normalizeConnectInstanceRow(row));
			}

			if (method === 'GET' && pathname.match(/^\/connect\/instances\/([^/]+)$/)) {
				const instanceId = decodeURIComponent(pathname.split('/')[3]);
				const row = await db.prepare(
					`SELECT i.*, (SELECT COUNT(*) FROM connect_participants cp WHERE cp.instance_id = i.id AND cp.role <> 'invited') AS participant_count
					 FROM connect_instances i WHERE i.id = ? LIMIT 1`
				).bind(instanceId).first();
				return json(normalizeConnectInstanceRow(row));
			}

			if (method === 'PATCH' && pathname.match(/^\/connect\/instances\/([^/]+)$/)) {
				const instanceId = decodeURIComponent(pathname.split('/')[3]);
				const body = await request.json();
				const sets = [];
				const values = [];
				if (body.name !== undefined) { sets.push('name = ?'); values.push(String(body.name).trim()); }
				if (body.ref !== undefined) { sets.push('ref = ?'); values.push(body.ref ?? null); }
				if (body.type !== undefined) {
					const type = String(body.type);
					if (!['public', 'follower', 'friend', 'invite', 'group'].includes(type)) return badRequest('Invalid type');
					sets.push('type = ?'); values.push(type);
				}
				if (body.groupId !== undefined || body.group_id !== undefined) { sets.push('group_id = ?'); values.push(body.groupId ?? body.group_id ?? null); }
				if (body.tags !== undefined) { sets.push('tags = ?'); values.push(JSON.stringify(Array.isArray(body.tags) ? body.tags.map(String) : [])); }
				if (body.memory !== undefined) { sets.push('memory = ?'); values.push(body.memory ?? null); }
				if (body.maxParticipants !== undefined || body.max_participants !== undefined) { sets.push('max_participants = ?'); values.push(body.maxParticipants ?? body.max_participants ?? null); }
				if (body.hostId !== undefined || body.host_id !== undefined) { sets.push('host_id = ?'); values.push(Number(body.hostId ?? body.host_id)); }
				if (sets.length === 0) return badRequest('No instance fields');
				sets.push('updated_at = ?');
				values.push(new Date().toISOString(), instanceId);
				await db.prepare(`UPDATE connect_instances SET ${sets.join(', ')} WHERE id = ?`).bind(...values).run();
				const row = await db.prepare(
					`SELECT i.*, (SELECT COUNT(*) FROM connect_participants cp WHERE cp.instance_id = i.id AND cp.role <> 'invited') AS participant_count
					 FROM connect_instances i WHERE i.id = ? LIMIT 1`
				).bind(instanceId).first();
				return json(normalizeConnectInstanceRow(row));
			}

			if (method === 'DELETE' && pathname.match(/^\/connect\/instances\/([^/]+)$/)) {
				const instanceId = decodeURIComponent(pathname.split('/')[3]);
				const info = await db.prepare('DELETE FROM connect_instances WHERE id = ?').bind(instanceId).run();
				return json({ deleted: Number(info?.meta?.changes || 0) > 0 });
			}

			if (method === 'GET' && pathname.match(/^\/connect\/instances\/([^/]+)\/participants$/)) {
				const instanceId = decodeURIComponent(pathname.split('/')[3]);
				const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 100), 200));
				const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
				const { results } = await db.prepare('SELECT * FROM connect_participants WHERE instance_id = ? ORDER BY joined_at ASC LIMIT ? OFFSET ?')
					.bind(instanceId, limit, offset).all();
				return json((results || []).map(normalizeConnectParticipantRow));
			}

			if (method === 'GET' && pathname.match(/^\/connect\/instances\/([^/]+)\/participants\/(\d+)$/)) {
				const instanceId = decodeURIComponent(pathname.split('/')[3]);
				const userId = Number(pathname.split('/')[5]);
				const row = await db.prepare('SELECT * FROM connect_participants WHERE instance_id = ? AND user_id = ? LIMIT 1').bind(instanceId, userId).first();
				return json(normalizeConnectParticipantRow(row));
			}

			if (method === 'POST' && pathname.match(/^\/connect\/instances\/([^/]+)\/participant-count$/)) {
				const instanceId = decodeURIComponent(pathname.split('/')[3]);
				const countRow = await db.prepare("SELECT COUNT(*) AS count FROM connect_participants WHERE instance_id = ? AND role <> 'invited'").bind(instanceId).first();
				const count = Number(countRow?.count || 0);
				if (count === 0) {
					await db.prepare('UPDATE connect_instances SET updated_at = ?, empty_since = COALESCE(empty_since, ?) WHERE id = ?')
						.bind(new Date().toISOString(), new Date().toISOString(), instanceId).run();
				} else {
					await db.prepare('UPDATE connect_instances SET updated_at = ?, empty_since = NULL WHERE id = ?')
						.bind(new Date().toISOString(), instanceId).run();
				}
				return json({ participantCount: count, participant_count: count });
			}

			if (method === 'POST' && pathname.match(/^\/connect\/instances\/([^/]+)\/participants$/)) {
				const instanceId = decodeURIComponent(pathname.split('/')[3]);
				const body = await request.json();
				const userId = Number(body.userId ?? body.user_id);
				if (!Number.isInteger(userId) || userId < 0) return badRequest('Invalid participant');
				const role = String(body.role || 'member');
				if (!['host', 'member', 'invited'].includes(role)) return badRequest('Invalid role');
				const now = body.joinedAt || new Date().toISOString();
				await db.prepare(
					`INSERT INTO connect_participants (instance_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)
					 ON CONFLICT (instance_id, user_id) DO UPDATE SET role = EXCLUDED.role`
				).bind(instanceId, userId, role, now).run();
				const row = await db.prepare('SELECT * FROM connect_participants WHERE instance_id = ? AND user_id = ? LIMIT 1').bind(instanceId, userId).first();
				return json(normalizeConnectParticipantRow(row));
			}

			if (method === 'DELETE' && pathname.match(/^\/connect\/instances\/([^/]+)\/participants\/(\d+)$/)) {
				const instanceId = decodeURIComponent(pathname.split('/')[3]);
				const userId = Number(pathname.split('/')[5]);
				const info = await db.prepare('DELETE FROM connect_participants WHERE instance_id = ? AND user_id = ?').bind(instanceId, userId).run();
				return json({ removed: Number(info?.meta?.changes || 0) > 0 });
			}

			// ==================== Spaces ====================
			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/spaces$/)) {
				const userId = Number(pathname.split('/')[2]);
				const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 50), 101));
				const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
				const { results } = await db.prepare(
					`SELECT s.*, sm.role AS membership_role, sm.joined_at AS membership_joined_at,
						 (SELECT COUNT(*) FROM space_members count_sm WHERE count_sm.space_id = s.id) AS member_count
					 FROM space_members sm JOIN spaces s ON s.id = sm.space_id
					 WHERE sm.user_id = ?
					 ORDER BY s.created_at DESC, s.id DESC LIMIT ? OFFSET ?`
				).bind(userId, limit, offset).all();
				return json((results || []).map((row) => ({
					...normalizeSpaceRow(row),
					membership: normalizeSpaceMemberRow({ space_id: row.id, user_id: userId, role: row.membership_role, joined_at: row.membership_joined_at }),
				})));
			}

			if (method === 'GET' && pathname === '/spaces/count') {
				const ownerId = Number(url.searchParams.get('ownerId') || 0);
				const row = await db.prepare('SELECT COUNT(*) AS count FROM spaces WHERE owner_id = ?').bind(ownerId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname === '/spaces/count-non-ended') {
				const ownerId = Number(url.searchParams.get('ownerId') || 0);
				const row = await db.prepare(
					`SELECT COUNT(*) AS count
					 FROM space_members sm JOIN spaces s ON s.id = sm.space_id
					 WHERE sm.user_id = ? AND sm.role = 'owner'
					   AND NOT (
					     s.stage_settings IS NOT NULL AND json_valid(s.stage_settings)
					     AND json_extract(s.stage_settings, '$.version') = 1
					     AND json_extract(s.stage_settings, '$.status') = 'ended'
					   )`
				).bind(ownerId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'POST' && pathname === '/spaces/channels') {
				const body = await request.json();
				const id = String(body.id || '').trim();
				const spaceId = String(body.spaceId ?? body.space_id ?? '').trim();
				const name = String(body.name || '').trim();
				const kind = String(body.kind || 'text');
				if (!id || !spaceId || !name || name.length > 50 || !['text', 'voice'].includes(kind)) return badRequest('Invalid channel');
				const sortOrder = Number(body.sortOrder ?? body.sort_order) || 0;
				const now = body.createdAt || new Date().toISOString();
				await db.prepare('INSERT INTO space_channels (id, space_id, name, kind, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)')
					.bind(id, spaceId, name, kind, sortOrder, now).run();
				const row = await db.prepare('SELECT * FROM space_channels WHERE id = ?').bind(id).first();
				return json(normalizeSpaceChannelRow(row));
			}

			if (method === 'GET' && pathname.match(/^\/spaces\/channels\/([^/]+)$/)) {
				const channelId = decodeURIComponent(pathname.split('/')[3]);
				const row = await db.prepare('SELECT * FROM space_channels WHERE id = ?').bind(channelId).first();
				return json(normalizeSpaceChannelRow(row));
			}

			if (method === 'PATCH' && pathname.match(/^\/spaces\/channels\/([^/]+)$/)) {
				const channelId = decodeURIComponent(pathname.split('/')[3]);
				const body = await request.json();
				const sets = [];
				const values = [];
				if (body.name !== undefined) { sets.push('name = ?'); values.push(String(body.name).trim()); }
				if (body.kind !== undefined) {
					const kind = String(body.kind);
					if (!['text', 'voice'].includes(kind)) return badRequest('Invalid channel kind');
					sets.push('kind = ?'); values.push(kind);
				}
				if (body.sortOrder !== undefined || body.sort_order !== undefined) { sets.push('sort_order = ?'); values.push(Number(body.sortOrder ?? body.sort_order) || 0); }
				if (sets.length === 0) return badRequest('No channel fields');
				values.push(channelId);
				await db.prepare(`UPDATE space_channels SET ${sets.join(', ')} WHERE id = ?`).bind(...values).run();
				const row = await db.prepare('SELECT * FROM space_channels WHERE id = ?').bind(channelId).first();
				return json(normalizeSpaceChannelRow(row));
			}

			if (method === 'DELETE' && pathname.match(/^\/spaces\/channels\/([^/]+)$/)) {
				const channelId = decodeURIComponent(pathname.split('/')[3]);
				const info = await db.prepare('DELETE FROM space_channels WHERE id = ?').bind(channelId).run();
				return json({ deleted: Number(info?.meta?.changes || 0) > 0 });
			}

			if (method === 'GET' && pathname === '/spaces') {
				const query = String(url.searchParams.get('query') || '').trim().toLowerCase();
				const includePrivate = url.searchParams.get('include_private') === 'true';
				const groupIds = String(url.searchParams.get('group_ids') || '').split(',').map((value) => value.trim()).filter(Boolean);
				const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 20), 101));
				const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
				const clauses = groupIds.length ? [] : includePrivate ? [] : ["s.visibility = 'public'"];
				const parameters = [];
				if (groupIds.length) {
					clauses.push(`s.group_id IN (${groupIds.map(() => '?').join(', ')})`);
					parameters.push(...groupIds);
				}
				if (url.searchParams.has('live_followed_by')) {
					const viewerId = Number(url.searchParams.get('live_followed_by'));
					if (!Number.isSafeInteger(viewerId) || viewerId <= 0) return json({ error: 'Invalid viewer ID' }, 400);
					clauses.push("s.visibility = 'public'",
						"CASE WHEN json_valid(s.stage_settings) THEN json_extract(s.stage_settings, '$.version') = 1 AND json_extract(s.stage_settings, '$.status') = 'live' ELSE 0 END",
						'EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = ? AND f.following_id = s.owner_id)');
					parameters.push(viewerId);
				}
				if (query) { clauses.push('(LOWER(s.name) LIKE ? OR LOWER(s.description) LIKE ?)'); parameters.push(`%${query}%`, `%${query}%`); }
				const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
				parameters.push(limit, offset);
				const { results } = await db.prepare(
					`SELECT s.*, (SELECT COUNT(*) FROM space_members sm WHERE sm.space_id = s.id) AS member_count
					 FROM spaces s ${where}
					 ORDER BY s.created_at DESC, s.id DESC LIMIT ? OFFSET ?`
				).bind(...parameters).all();
				return json((results || []).map(normalizeSpaceRow));
			}

			if (method === 'POST' && pathname === '/spaces') {
				const body = await request.json();
				const id = String(body.id || '').trim();
				const ownerId = Number(body.ownerId ?? body.owner_id);
				const name = String(body.name || '').trim();
				const visibility = String(body.visibility || 'public');
				if (!id || !Number.isInteger(ownerId) || ownerId < 0 || !name || name.length > 50 || !['public', 'private', 'group'].includes(visibility)) return badRequest('Invalid space');
				const description = String(body.description || '');
				if (description.length > 2000) return badRequest('Invalid description');
				const now = body.createdAt || new Date().toISOString();
				await db.prepare(
					'INSERT INTO spaces (id, owner_id, name, description, icon_data, header_image, visibility, group_id, created_at, updated_at, stage_settings) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
				).bind(id, ownerId, name, description, body.iconData ?? body.icon_data ?? null, body.headerImage ?? body.header_image ?? null, visibility, body.groupId ?? body.group_id ?? null, now, now, body.stage_settings || null).run();
				const row = await db.prepare('SELECT s.*, 0 AS member_count FROM spaces s WHERE s.id = ?').bind(id).first();
				return json(normalizeSpaceRow(row));
			}

			if (method === 'GET' && pathname.match(/^\/spaces\/([^/]+)$/)) {
				const spaceId = decodeURIComponent(pathname.split('/')[2]);
				const row = await db.prepare(
					`SELECT s.*, (SELECT COUNT(*) FROM space_members sm WHERE sm.space_id = s.id) AS member_count
					 FROM spaces s WHERE s.id = ? LIMIT 1`
				).bind(spaceId).first();
				return json(normalizeSpaceRow(row));
			}

			if (method === 'PATCH' && pathname.match(/^\/spaces\/([^/]+)$/)) {
				const spaceId = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const sets = [];
				const values = [];
				if (body.name !== undefined) { sets.push('name = ?'); values.push(String(body.name).trim()); }
				if (body.description !== undefined) { sets.push('description = ?'); values.push(String(body.description || '')); }
				if (body.stage_settings !== undefined) { sets.push('stage_settings = ?'); values.push(body.stage_settings); }
				if (body.iconData !== undefined || body.icon_data !== undefined) { sets.push('icon_data = ?'); values.push(body.iconData ?? body.icon_data ?? null); }
				if (body.headerImage !== undefined || body.header_image !== undefined) { sets.push('header_image = ?'); values.push(body.headerImage ?? body.header_image ?? null); }
				if (body.visibility !== undefined) {
					const visibility = String(body.visibility);
					if (!['public', 'private', 'group'].includes(visibility)) return badRequest('Invalid visibility');
					sets.push('visibility = ?'); values.push(visibility);
				}
				if (body.groupId !== undefined || body.group_id !== undefined) { sets.push('group_id = ?'); values.push(body.groupId ?? body.group_id ?? null); }
				if (sets.length === 0) return badRequest('No space fields');
				sets.push('updated_at = ?');
				values.push(new Date().toISOString(), spaceId);
				await db.prepare(`UPDATE spaces SET ${sets.join(', ')} WHERE id = ?`).bind(...values).run();
				const row = await db.prepare(
					`SELECT s.*, (SELECT COUNT(*) FROM space_members sm WHERE sm.space_id = s.id) AS member_count
					 FROM spaces s WHERE s.id = ? LIMIT 1`
				).bind(spaceId).first();
				return json(normalizeSpaceRow(row));
			}

			if (method === 'DELETE' && pathname.match(/^\/spaces\/([^/]+)$/)) {
				const spaceId = decodeURIComponent(pathname.split('/')[2]);
				const info = await db.prepare('DELETE FROM spaces WHERE id = ?').bind(spaceId).run();
				return json({ deleted: Number(info?.meta?.changes || 0) > 0 });
			}

			if (method === 'GET' && pathname.match(/^\/spaces\/([^/]+)\/channels$/)) {
				const spaceId = decodeURIComponent(pathname.split('/')[2]);
				const { results } = await db.prepare('SELECT * FROM space_channels WHERE space_id = ? ORDER BY sort_order ASC, created_at ASC').bind(spaceId).all();
				return json((results || []).map(normalizeSpaceChannelRow));
			}

			if (method === 'GET' && pathname.match(/^\/spaces\/([^/]+)\/members$/)) {
				const spaceId = decodeURIComponent(pathname.split('/')[2]);
				const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 100), 200));
				const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
				const { results } = await db.prepare('SELECT * FROM space_members WHERE space_id = ? ORDER BY joined_at ASC LIMIT ? OFFSET ?')
					.bind(spaceId, limit, offset).all();
				return json((results || []).map(normalizeSpaceMemberRow));
			}

			if (method === 'GET' && pathname.match(/^\/spaces\/([^/]+)\/members\/(\d+)$/)) {
				const spaceId = decodeURIComponent(pathname.split('/')[2]);
				const userId = Number(pathname.split('/')[4]);
				const row = await db.prepare('SELECT * FROM space_members WHERE space_id = ? AND user_id = ? LIMIT 1').bind(spaceId, userId).first();
				return json(normalizeSpaceMemberRow(row));
			}

			if (method === 'POST' && pathname.match(/^\/spaces\/([^/]+)\/member-count$/)) {
				const spaceId = decodeURIComponent(pathname.split('/')[2]);
				await db.prepare('UPDATE spaces SET updated_at = ? WHERE id = ?').bind(new Date().toISOString(), spaceId).run();
				const row = await db.prepare('SELECT COUNT(*) AS count FROM space_members WHERE space_id = ?').bind(spaceId).first();
				return json({ memberCount: Number(row?.count || 0), member_count: Number(row?.count || 0) });
			}

			if (method === 'POST' && pathname.match(/^\/spaces\/([^/]+)\/members$/)) {
				const spaceId = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId ?? body.user_id);
				if (!Number.isInteger(userId) || userId < 0) return badRequest('Invalid member');
				const role = String(body.role || 'member');
				if (!['owner', 'member'].includes(role)) return badRequest('Invalid role');
				const now = body.joinedAt || new Date().toISOString();
				await db.prepare(
					`INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)
					 ON CONFLICT (space_id, user_id) DO UPDATE SET role = EXCLUDED.role`
				).bind(spaceId, userId, role, now).run();
				const row = await db.prepare('SELECT * FROM space_members WHERE space_id = ? AND user_id = ? LIMIT 1').bind(spaceId, userId).first();
				return json(normalizeSpaceMemberRow(row));
			}

			if (method === 'DELETE' && pathname.match(/^\/spaces\/([^/]+)\/members\/(\d+)$/)) {
				const spaceId = decodeURIComponent(pathname.split('/')[2]);
				const userId = Number(pathname.split('/')[4]);
				const info = await db.prepare('DELETE FROM space_members WHERE space_id = ? AND user_id = ?').bind(spaceId, userId).run();
				return json({ removed: Number(info?.meta?.changes || 0) > 0 });
			}





			if (method === 'GET' && pathname.match(/^\/spaces\/channels\/([^/]+)\/messages$/)) {
				const channelId = decodeURIComponent(pathname.split('/')[3]);
				const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 50), 100));
				const beforeIdRaw = url.searchParams.get('before_id');
				const parameters = [channelId];
				let beforeClause = '';
				if (beforeIdRaw != null && Number.isFinite(Number(beforeIdRaw))) {
					parameters.push(Number(beforeIdRaw));
					beforeClause = 'AND id < ?';
				}
				parameters.push(limit);
				const { results } = await db.prepare(
					`SELECT * FROM space_messages WHERE channel_id = ? ${beforeClause} ORDER BY id DESC LIMIT ?`
				).bind(...parameters).all();
				return json((results || []).map(normalizeSpaceMessageRow));
			}

			if (method === 'POST' && pathname.match(/^\/spaces\/channels\/([^/]+)\/messages$/)) {
				const channelId = decodeURIComponent(pathname.split('/')[3]);
				const body = await request.json();
				const spaceId = String(body.spaceId ?? body.space_id ?? '').trim();
				const userId = Number(body.userId ?? body.user_id);
				const content = String(body.content || '').trim();
				if (!spaceId || !Number.isInteger(userId) || userId < 0 || !content || content.length > 2000) return badRequest('Invalid message');
				const now = body.createdAt || new Date().toISOString();
				const info = await db.prepare('INSERT INTO space_messages (space_id, channel_id, user_id, content, created_at) VALUES (?, ?, ?, ?, ?)')
					.bind(spaceId, channelId, userId, content, now).run();
				const row = await db.prepare('SELECT * FROM space_messages WHERE id = ?').bind(info.meta.last_row_id).first();
				return json(normalizeSpaceMessageRow(row));
			}

			if (method === 'GET' && pathname.match(/^\/spaces\/messages\/(\d+)$/)) {
				const messageId = Number(pathname.split('/')[3]);
				const row = await db.prepare('SELECT * FROM space_messages WHERE id = ? LIMIT 1').bind(messageId).first();
				return json(normalizeSpaceMessageRow(row));
			}

			if (method === 'DELETE' && pathname.match(/^\/spaces\/messages\/(\d+)$/)) {
				const messageId = Number(pathname.split('/')[3]);
				const info = await db.prepare('DELETE FROM space_messages WHERE id = ?').bind(messageId).run();
				return json({ deleted: Number(info?.meta?.changes || 0) > 0 });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/bootstrap$/)) {
				const userId = Number(pathname.split('/')[2]);
				const notifLimit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 200), 200));

				const [
					followsRes,
					likesRes,
					starsRes,
					pinnedRes,
					notifsRes,
					unreadCountRes,
					badgesRes,
				] = await db.batch([
					db.prepare('SELECT following_id FROM follows WHERE follower_id = ? ORDER BY created_at DESC, following_id ASC').bind(userId),
					db.prepare('SELECT post_id FROM likes WHERE user_id = ? ORDER BY created_at DESC NULLS LAST, post_id ASC').bind(userId),
					db.prepare('SELECT post_id FROM stars WHERE user_id = ? ORDER BY created_at DESC NULLS LAST, post_id ASC').bind(userId),
					db.prepare('SELECT post_id FROM pinned_posts WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').bind(userId),
					db.prepare('SELECT * FROM notifications WHERE user_id = ? AND NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.user_id = ? AND m.muted_user_id = notifications.from_user_id) ORDER BY created_at DESC, id DESC LIMIT ?').bind(userId, userId, notifLimit),
					db.prepare('SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND read = 0 AND NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.user_id = ? AND m.muted_user_id = notifications.from_user_id)').bind(userId, userId),
					db.prepare(`SELECT g.id, g.name, g.icon_data, g.description AS badge_summary
						FROM group_memberships gm
						JOIN groups g ON g.id = gm.group_id
						WHERE gm.user_id = ? AND gm.status = 'active'
						  AND g.deleted_at IS NULL AND g.icon_data IS NOT NULL AND g.icon_data <> ''
						  AND g.visibility IN ('open', 'open_invite')
						ORDER BY gm.joined_at DESC, g.created_at DESC
					`).bind(userId),
				]);

				const notifications = (notifsRes?.results || []).map((r) => ({
					id: Number(r.id),
					userId: Number(r.user_id),
					user_id: Number(r.user_id),
					type: r.type,
					fromUserId: r.from_user_id != null ? Number(r.from_user_id) : null,
					from_user_id: r.from_user_id != null ? Number(r.from_user_id) : null,
					postId: r.post_id != null ? Number(r.post_id) : null,
					post_id: r.post_id != null ? Number(r.post_id) : null,
					target: parseJson(r.target, null),
					actors: normalizeNotificationActors(r.actors),
					actorCount: r.actor_count != null ? Number(r.actor_count) : null,
					actor_count: r.actor_count != null ? Number(r.actor_count) : null,
					message: r.message || null,
					read: Boolean(r.read),
					clicked: Boolean(r.clicked),
					createdAt: toIsoString(r.created_at),
					created_at: toIsoString(r.created_at),
				}));

				return json({
					follow: (followsRes?.results || []).map((r) => Number(r.following_id)).filter(Number.isInteger),
					like: (likesRes?.results || []).map((r) => Number(r.post_id)).filter(Number.isInteger),
					star: (starsRes?.results || []).map((r) => Number(r.post_id)).filter(Number.isInteger),
					pin: pinnedRes?.results?.[0]?.post_id != null ? Number(pinnedRes.results[0].post_id) : null,
					unreadCount: Number(unreadCountRes?.results?.[0]?.count || 0),
					group_badges: (badgesRes?.results || []).map((gb) => ({
						id: String(gb.id),
						name: String(gb.name || ''),
						icon_data: gb.icon_data,
						...(gb.badge_summary ? { badge_summary: gb.badge_summary } : {}),
					})),
					notifications,
				});
			}

			if (method === 'GET' && pathname.match(/^\/groups\/[^/]+\/roles$/)) {
				const groupId = decodeURIComponent(pathname.split('/')[2]);
				const { results } = await db.prepare('SELECT * FROM group_roles WHERE group_id = ? ORDER BY sort_order ASC, name ASC, id ASC').bind(groupId).all();
				return json((results || []).map(normalizeGroupRoleRow));
			}

			if (method === 'GET' && pathname.match(/^\/groups\/[^/]+\/roles\/[^/]+$/)) {
				const groupId = decodeURIComponent(pathname.split('/')[2]);
				const roleId = decodeURIComponent(pathname.split('/')[4]);
				const row = await db.prepare('SELECT * FROM group_roles WHERE group_id = ? AND id = ?').bind(groupId, roleId).first();
				return row ? json(normalizeGroupRoleRow(row)) : notFound('Group role not found');
			}

			if (method === 'GET' && pathname.match(/^\/groups\/[^/]+\/member-ids-with-permission$/)) {
				const groupId = decodeURIComponent(pathname.split('/')[2]);
				const permission = String(url.searchParams.get('permission') || '');
				const { results } = await db.prepare(
					`SELECT gm.user_id
					 FROM group_memberships gm
					 JOIN groups g ON g.id = gm.group_id
					 LEFT JOIN group_roles r ON r.id = gm.role_id AND r.group_id = gm.group_id
					 WHERE gm.group_id = ? AND gm.status = 'active' AND g.deleted_at IS NULL
					   AND (
					     g.owner_id = gm.user_id
					     OR (
					       NOT (COALESCE(r.is_system, 0) = 1 AND r.name = 'owner')
					       AND r.permissions IS NOT NULL AND json_valid(r.permissions)
					       AND EXISTS (SELECT 1 FROM json_each(r.permissions) WHERE value IN ('admin', ?))
					     )
					   )
					 ORDER BY gm.joined_at ASC, gm.user_id ASC`
				).bind(groupId, permission).all();
				return json((results || []).map((row) => Number(row.user_id)));
			}

			if (method === 'POST' && pathname.match(/^\/groups\/[^/]+\/roles$/)) {
				const groupId = decodeURIComponent(pathname.split('/')[2]); const body = await request.json(); const id = String(body.id || '').trim(); const name = String(body.name || '').trim();
				if (!id || !name || name.length > 50 || !Array.isArray(body.permissions)) return badRequest('Invalid role');
				const now = body.createdAt || new Date().toISOString();
				await db.prepare('INSERT INTO group_roles (id, group_id, name, permissions, is_system, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
					.bind(id, groupId, name, JSON.stringify(body.permissions.map(String)), body.isSystem ? 1 : 0, Number(body.sortOrder) || 0, now, now).run();
				return json(normalizeGroupRoleRow(await db.prepare('SELECT * FROM group_roles WHERE id = ?').bind(id).first()));
			}

			if (method === 'PATCH' && pathname.match(/^\/group-roles\/[^/]+$/)) {
				const roleId = decodeURIComponent(pathname.split('/')[2]); const body = await request.json(); const sets = []; const values = [];
				if (body.name !== undefined) { const name = String(body.name).trim(); if (!name || name.length > 50) return badRequest('Invalid role name'); sets.push('name = ?'); values.push(name); }
				if (body.permissions !== undefined) { if (!Array.isArray(body.permissions)) return badRequest('Invalid permissions'); sets.push('permissions = ?'); values.push(JSON.stringify(body.permissions.map(String))); }
				if (body.sortOrder !== undefined || body.sort_order !== undefined) { sets.push('sort_order = ?'); values.push(Number(body.sortOrder ?? body.sort_order) || 0); }
				if (sets.length === 0) return badRequest('No editable fields');
				sets.push('updated_at = ?'); values.push(new Date().toISOString(), roleId);
				await db.prepare(`UPDATE group_roles SET ${sets.join(', ')} WHERE id = ?`).bind(...values).run();
				const row = await db.prepare('SELECT * FROM group_roles WHERE id = ?').bind(roleId).first(); return row ? json(normalizeGroupRoleRow(row)) : notFound('Group role not found');
			}

			if (method === 'DELETE' && pathname.match(/^\/group-roles\/[^/]+$/)) {
				const roleId = decodeURIComponent(pathname.split('/')[2]); const row = await db.prepare('SELECT * FROM group_roles WHERE id = ?').bind(roleId).first();
				if (!row) return notFound('Group role not found'); await db.prepare('DELETE FROM group_roles WHERE id = ?').bind(roleId).run(); return json(normalizeGroupRoleRow(row));
			}

			if (method === 'GET' && pathname.match(/^\/groups\/[^/]+\/members\/\d+$/)) {
				const [, , encodedGroupId, , rawUserId] = pathname.split('/'); const row = await db.prepare('SELECT * FROM group_memberships WHERE group_id = ? AND user_id = ?').bind(decodeURIComponent(encodedGroupId), Number(rawUserId)).first();
				return row ? json(normalizeGroupMembershipRow(row)) : notFound('Group membership not found');
			}

			if (method === 'GET' && pathname.match(/^\/groups\/[^/]+\/members$/)) {
				const groupId = decodeURIComponent(pathname.split('/')[2]);
				let options;
				try {
					options = normalizeGroupMemberPageOptions({
						status: url.searchParams.get('status'), q: url.searchParams.get('q'),
						limit: url.searchParams.has('limit') ? url.searchParams.get('limit') : undefined,
						offset: url.searchParams.get('offset'),
					});
				} catch (error) {
					if (error.statusCode === 400) return badRequest(error.message);
					throw error;
				}
				const fetchRows = async page => {
					const { text, values } = buildGroupMemberQuery(groupId, options, { ...page, dialect: 'sqlite' });
					const { results } = await db.prepare(text).bind(...values).all();
					return results || [];
				};
				if (url.searchParams.get('page') === '1' || url.searchParams.has('q')) {
					const page = await fetchGroupMembershipPage(options, fetchRows);
					return json({ group_member_page_version: 1, ...page, memberships: page.memberships.map(normalizeGroupMembershipRow) });
				}
				// Existing internal callers retain the unfiltered array contract.
				return json((await fetchRows({ take: options.limit, offset: options.offset })).map(normalizeGroupMembershipRow));
			}

			if (method === 'POST' && pathname.match(/^\/groups\/[^/]+\/members$/)) {
				const groupId = decodeURIComponent(pathname.split('/')[2]); const body = await request.json(); const userId = Number(body.userId ?? body.user_id);
				if (!Number.isInteger(userId) || userId < 0) return badRequest('Invalid user'); const now = body.updatedAt || new Date().toISOString();
				await db.prepare(`INSERT INTO group_memberships (group_id, user_id, role_id, status, joined_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
					ON CONFLICT(group_id, user_id) DO UPDATE SET role_id=excluded.role_id, status=excluded.status, joined_at=excluded.joined_at, updated_at=excluded.updated_at`)
					.bind(groupId, userId, body.roleId ?? body.role_id ?? null, String(body.status || 'active'), body.joinedAt ?? body.joined_at ?? null, now).run();
				return json(normalizeGroupMembershipRow(await db.prepare('SELECT * FROM group_memberships WHERE group_id = ? AND user_id = ?').bind(groupId, userId).first()));
			}

			if (method === 'PATCH' && pathname.match(/^\/groups\/[^/]+\/members\/\d+$/)) {
				const [, , encodedGroupId, , rawUserId] = pathname.split('/'); const groupId = decodeURIComponent(encodedGroupId); const userId = Number(rawUserId); const body = await request.json(); const sets = []; const values = [];
				if (body.roleId !== undefined || body.role_id !== undefined) { sets.push('role_id = ?'); values.push(body.roleId ?? body.role_id ?? null); }
				if (body.status !== undefined) { sets.push('status = ?'); values.push(String(body.status)); }
				if (body.joinedAt !== undefined || body.joined_at !== undefined) { sets.push('joined_at = ?'); values.push(body.joinedAt ?? body.joined_at ?? null); }
				if (sets.length === 0) return badRequest('No editable fields'); sets.push('updated_at = ?'); values.push(new Date().toISOString(), groupId, userId);
				await db.prepare(`UPDATE group_memberships SET ${sets.join(', ')} WHERE group_id = ? AND user_id = ?`).bind(...values).run(); const row = await db.prepare('SELECT * FROM group_memberships WHERE group_id = ? AND user_id = ?').bind(groupId, userId).first(); return row ? json(normalizeGroupMembershipRow(row)) : notFound('Group membership not found');
			}

			if (method === 'POST' && pathname.match(/^\/groups\/[^/]+\/invites$/)) {
				const groupId = decodeURIComponent(pathname.split('/')[2]); const body = await request.json(); const id = String(body.id || '').trim(); const inviterId = Number(body.inviterId ?? body.inviter_id); const inviteeId = Number(body.inviteeId ?? body.invitee_id);
				if (!id || !Number.isInteger(inviterId) || !Number.isInteger(inviteeId)) return badRequest('Invalid invite'); const now = body.createdAt || new Date().toISOString();
				await db.prepare('INSERT INTO group_invites (id, group_id, inviter_id, invitee_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(id, groupId, inviterId, inviteeId, String(body.status || 'pending'), now).run(); return json(normalizeGroupInviteRow(await db.prepare('SELECT * FROM group_invites WHERE id = ?').bind(id).first()));
			}

			if (method === 'GET' && pathname === '/group-invites') {
				const groupId = url.searchParams.get('groupId'); const inviteeId = url.searchParams.get('inviteeId'); const status = url.searchParams.get('status'); const clauses = []; const values = [];
				if (groupId) { clauses.push('group_id = ?'); values.push(groupId); } if (inviteeId != null) { clauses.push('invitee_id = ?'); values.push(Number(inviteeId)); } if (status) { clauses.push('status = ?'); values.push(status); }
				if (!clauses.length) return json([]); values.push(Math.max(1, Math.min(Number(url.searchParams.get('limit') || 100), 200)), Math.max(0, Number(url.searchParams.get('offset') || 0)));
				const { results } = await db.prepare(`SELECT * FROM group_invites WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`).bind(...values).all(); return json((results || []).map(normalizeGroupInviteRow));
			}

			if (method === 'GET' && pathname.match(/^\/group-invites\/[^/]+$/)) {
				const row = await db.prepare('SELECT * FROM group_invites WHERE id = ?').bind(decodeURIComponent(pathname.split('/')[2])).first(); return row ? json(normalizeGroupInviteRow(row)) : notFound('Group invite not found');
			}

			if (method === 'PATCH' && pathname.match(/^\/group-invites\/[^/]+$/)) {
				const inviteId = decodeURIComponent(pathname.split('/')[2]); const body = await request.json(); const sets = []; const values = [];
				if (body.status !== undefined) { sets.push('status = ?'); values.push(String(body.status)); } if (body.respondedAt !== undefined || body.responded_at !== undefined) { sets.push('responded_at = ?'); values.push(body.respondedAt ?? body.responded_at ?? null); } else if (body.status && body.status !== 'pending') sets.push(`responded_at = '${new Date().toISOString()}'`);
				if (!sets.length) return badRequest('No editable fields'); if (body.status !== undefined) await db.prepare('DELETE FROM group_invites WHERE id <> ? AND status = ? AND (group_id, invitee_id) = (SELECT group_id, invitee_id FROM group_invites WHERE id = ?)').bind(inviteId, String(body.status), inviteId).run(); values.push(inviteId); await db.prepare(`UPDATE group_invites SET ${sets.join(', ')} WHERE id = ?`).bind(...values).run(); const row = await db.prepare('SELECT * FROM group_invites WHERE id = ?').bind(inviteId).first(); return row ? json(normalizeGroupInviteRow(row)) : notFound('Group invite not found');
			}

			if (method === 'POST' && pathname.match(/^\/groups\/[^/]+\/join-requests$/)) {
				const groupId = decodeURIComponent(pathname.split('/')[2]); const body = await request.json(); const id = String(body.id || '').trim(); const userId = Number(body.userId ?? body.user_id); if (!id || !Number.isInteger(userId)) return badRequest('Invalid join request'); const now = body.createdAt || new Date().toISOString();
				await db.prepare('INSERT INTO group_join_requests (id, group_id, user_id, status, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, groupId, userId, String(body.status || 'pending'), now).run(); return json(normalizeGroupJoinRequestRow(await db.prepare('SELECT * FROM group_join_requests WHERE id = ?').bind(id).first()));
			}

			if (method === 'GET' && pathname === '/group-join-requests') {
				const groupId = url.searchParams.get('groupId'); const userId = url.searchParams.get('userId'); const status = url.searchParams.get('status'); const clauses = []; const values = [];
				if (groupId) { clauses.push('group_id = ?'); values.push(groupId); } if (userId != null) { clauses.push('user_id = ?'); values.push(Number(userId)); } if (status) { clauses.push('status = ?'); values.push(status); } if (!clauses.length) return json([]);
				values.push(Math.max(1, Math.min(Number(url.searchParams.get('limit') || 100), 200)), Math.max(0, Number(url.searchParams.get('offset') || 0))); const { results } = await db.prepare(`SELECT * FROM group_join_requests WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`).bind(...values).all(); return json((results || []).map(normalizeGroupJoinRequestRow));
			}

			if (method === 'GET' && pathname.match(/^\/group-join-requests\/[^/]+$/)) { const row = await db.prepare('SELECT * FROM group_join_requests WHERE id = ?').bind(decodeURIComponent(pathname.split('/')[2])).first(); return row ? json(normalizeGroupJoinRequestRow(row)) : notFound('Group join request not found'); }

			if (method === 'PATCH' && pathname.match(/^\/group-join-requests\/[^/]+$/)) {
				const requestId = decodeURIComponent(pathname.split('/')[2]); const body = await request.json(); const sets = []; const values = [];
				if (body.status !== undefined) { sets.push('status = ?'); values.push(String(body.status)); } if (body.reviewedBy !== undefined || body.reviewed_by !== undefined) { sets.push('reviewed_by = ?'); values.push(body.reviewedBy ?? body.reviewed_by ?? null); } if (body.reviewedAt !== undefined || body.reviewed_at !== undefined) { sets.push('reviewed_at = ?'); values.push(body.reviewedAt ?? body.reviewed_at ?? null); } else if (body.status && body.status !== 'pending') sets.push(`reviewed_at = '${new Date().toISOString()}'`);
				if (!sets.length) return badRequest('No editable fields'); if (body.status !== undefined) await db.prepare('DELETE FROM group_join_requests WHERE id <> ? AND status = ? AND (group_id, user_id) = (SELECT group_id, user_id FROM group_join_requests WHERE id = ?)').bind(requestId, String(body.status), requestId).run(); values.push(requestId); await db.prepare(`UPDATE group_join_requests SET ${sets.join(', ')} WHERE id = ?`).bind(...values).run(); const row = await db.prepare('SELECT * FROM group_join_requests WHERE id = ?').bind(requestId).first(); return row ? json(normalizeGroupJoinRequestRow(row)) : notFound('Group join request not found');
			}

			if (method === 'GET' && pathname.match(/^\/groups\/[^/]+\/(posts|announcements)$/)) {
				const groupId = decodeURIComponent(pathname.split('/')[2]); const onlyAnnouncements = pathname.endsWith('/announcements'); const subType = url.searchParams.get('subType') === 'replies_only' ? 'replies_only' : 'posts_only'; const order = ['oldest', 'recommended'].includes(url.searchParams.get('order')) ? url.searchParams.get('order') : 'latest'; const orderSql = order === 'oldest' ? 'created_at ASC, id ASC' : order === 'recommended' ? '(COALESCE(like_count,0)*2 + COALESCE(star_count,0)*3 + COALESCE(repost_count,0)*4 + COALESCE(reply_count,0)) DESC, created_at DESC, id DESC' : 'created_at DESC, id DESC'; const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 30), 100)); const offset = Math.max(0, Number(url.searchParams.get('offset') || 0)); const beforeId = order === 'latest' ? (Number(url.searchParams.get('beforeId')) || null) : null; const authorId = Number.isInteger(Number(url.searchParams.get('authorId'))) && Number(url.searchParams.get('authorId')) >= 0 ? Number(url.searchParams.get('authorId')) : null;
				const decodedCursor = order === 'latest' ? decodePostCursor(url.searchParams.get('cursor')) : null;
				const clauses = ['group_id = ?']; const values = [groupId]; if (onlyAnnouncements) clauses.push('group_announcement = 1'); else clauses.push(subType === 'replies_only' ? 'reply_to IS NOT NULL' : 'reply_to IS NULL'); if (authorId != null) { clauses.push('user_id = ?'); values.push(authorId); }
				if (decodedCursor) { clauses.push('(created_at < ? OR (created_at = ? AND id < ?))'); values.push(decodedCursor.createdAt, decodedCursor.createdAt, decodedCursor.id); } else if (beforeId) { clauses.push('id < ?'); values.push(beforeId); }
				values.push(limit + 1); let offsetSql = ''; if (!beforeId && !decodedCursor) { values.push(offset); offsetSql = ' OFFSET ?'; }
				const { results } = await db.prepare(`SELECT id, created_at FROM posts WHERE ${clauses.join(' AND ')} ORDER BY ${orderSql} LIMIT ?${offsetSql}`).bind(...values).all(); const rows = results || []; const selectedRows = rows.slice(0, limit); const ids = selectedRows.map((row) => Number(row.id)); const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null; const nextCursor = order === 'latest' && rows.length > limit && lastRow ? (encodePostCursor(lastRow) || ids.at(-1) || null) : null; return json({ ids, has_more: rows.length > limit, next_cursor: nextCursor, use_offset_pagination: order !== 'latest' });
			}

			if (method === 'GET' && pathname === '/group-posts/search') {
				const searchFilters = url.searchParams.get('searchFilters'); const userId = Number(url.searchParams.get('userId')); const query = String(url.searchParams.get('query') || '').trim().toLowerCase(); if (!Number.isInteger(userId) || (!query && !searchFilters)) return json({ ids: [], has_more: false, next_cursor: null }); const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 30), 100)); const offset = Math.max(0, Number(url.searchParams.get('offset') || 0)); const beforeId = Number(url.searchParams.get('beforeId')) || null;
				const decodedCursor = decodePostCursor(url.searchParams.get('cursor'));
				if (!searchFilters) {
					// 単純検索は表示本文だけを対象にするため、候補を取り出してから絞る。
					const simpleOffset = (decodedCursor || beforeId) ? 0 : offset;
					const fetchLimit = Math.max(200, (simpleOffset + limit) * 3);
					const { results } = await db.prepare("SELECT p.id, p.content, p.created_at FROM posts p JOIN group_memberships gm ON gm.group_id = p.group_id WHERE gm.user_id = ? AND gm.status = 'active' AND NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.user_id = ? AND m.muted_user_id = p.user_id) ORDER BY p.created_at DESC, p.id DESC LIMIT ?").bind(userId, userId, fetchLimit).all();
					const cursorTime = decodedCursor ? new Date(decodedCursor.createdAt).getTime() : null;
					const matchedRows = [];
					for (const row of results || []) {
						if (beforeId && Number(row.id) >= beforeId) continue;
						if (decodedCursor) {
							const rowTime = new Date(row.created_at || 0).getTime();
							if (rowTime > cursorTime || (rowTime === cursorTime && Number(row.id) >= decodedCursor.id)) continue;
						}
						if (!extractViewContent(row.content || '').toLowerCase().includes(query)) continue;
						matchedRows.push(row);
					}
					const windowRows = matchedRows.slice(simpleOffset, simpleOffset + limit + 1);
					const selectedRows = windowRows.slice(0, limit);
					const ids = selectedRows.map((row) => Number(row.id));
					const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
					const nextCursor = windowRows.length > limit && lastRow ? (encodePostCursor(lastRow) || ids.at(-1) || null) : null;
					return json({ ids, has_more: windowRows.length > limit, next_cursor: nextCursor });
				}
				const rows = await searchAdvancedPosts(db, {
					source: 'posts p JOIN group_memberships gm ON gm.group_id = p.group_id',
					conditions: ["gm.user_id = ?", "gm.status = 'active'",
						'NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.user_id = ? AND m.muted_user_id = p.user_id)'],
					values: [userId, userId], filters: JSON.parse(searchFilters), cursor: decodedCursor,
					beforeId, offset: decodedCursor || beforeId ? 0 : offset, limit,
				});
				const selected = rows.slice(0, limit);
				return json({
					ids: selected.map(row => Number(row.id)), has_more: rows.length > limit,
					next_cursor: rows.length > limit ? encodePostCursor(selected.at(-1)) : null,
				});
			}

			if (method === 'POST' && pathname === '/designated-image-custody') {
				const { key, keys } = await request.json();
				const validKey = value => typeof value === 'string' && /^attachments\/\d+\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
				if (Array.isArray(keys)) {
					if (keys.length > 500 || !keys.every(validKey)) return badRequest('Invalid attachment keys');
					const result = await db.prepare(`
						WITH keys AS (SELECT value FROM json_each(?))
						SELECT EXISTS(
							SELECT 1 FROM groups WHERE deleted_at IS NULL AND (
								(icon_custody_key IN (SELECT value FROM keys) AND icon_data = icon_custody_key) OR
								(header_custody_key IN (SELECT value FROM keys) AND header_image = header_custody_key)
							)
							UNION ALL
							SELECT 1 FROM group_dms WHERE icon_custody_key IN (SELECT value FROM keys) AND icon_data = icon_custody_key
						) AS held
					`).bind(JSON.stringify(keys)).first();
					return json({ held: Number(result?.held) === 1 });
				}
				if (!validKey(key)) return badRequest('Invalid attachment key');
				const { results } = await db.prepare(`
					SELECT 'group' AS kind, id, owner_id, visibility, NULL AS member, NULL AS unread FROM groups
					 WHERE deleted_at IS NULL AND ((icon_custody_key = ? AND icon_data = ?) OR (header_custody_key = ? AND header_image = ?))
					UNION ALL
					SELECT 'dm', id, host_id, NULL, member, unread FROM group_dms WHERE icon_custody_key = ? AND icon_data = ?
				`).bind(key, key, key, key, key, key).all();
				const rows = results || [];
				return json({
					groups: rows.filter(row => row.kind === 'group').map(row => ({
						id: row.id, ownerId: row.owner_id, visibility: row.visibility,
					})),
					groupDms: rows.filter(row => row.kind === 'dm').map(row => {
						const { member, unread } = normalizeGroupDmRow(row);
						return {
							member,
							accepted: Object.hasOwn(unread || {}, '_accepted') ? unread._accepted : member,
							authorIds: [row.owner_id],
						};
					}),
				});
			}

			if (method === 'POST' && pathname === '/attachment-references') {
				const { key, includePosts, includeDms, includeGroups } = await request.json();
				if (typeof key !== 'string' || !/^attachments\/\d+\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key)) {
					return badRequest('Invalid attachment key');
				}
				let posts = [];
				let groupDms = [];
				let groups = [];
				if (includePosts !== false) {
					const { results } = await db.prepare(
						`SELECT p.* FROM posts p WHERE EXISTS (
						   SELECT 1 FROM json_each(CASE WHEN json_valid(p.attachments) THEN p.attachments ELSE '[]' END) a
						   WHERE a.type = 'object'
						   AND (a.value ->> '$.key' = ? OR a.value ->> '$.id' = ?)
						 ) LIMIT 10`,
					).bind(key, key).all();
					posts = (results || []).map(normalizePostRow);
				}
				if (includeDms !== false) {
					const { results } = await db.prepare(
						`SELECT g.id, g.member, g.unread,
						   json_group_array(DISTINCT m.value ->> '$.userid')
						     FILTER (WHERE COALESCE(m.value ->> '$.deleted', 0) NOT IN (1, 'true')
						       AND NULLIF(m.value ->> '$.deleted_at', '') IS NULL) AS author_ids
						 FROM group_dms g JOIN json_each(CASE WHEN json_valid(g.post) THEN g.post ELSE '[]' END) m
						   ON m.type = 'object'
						 WHERE EXISTS (
						   SELECT 1 FROM json_each(m.value -> '$.attachments') a WHERE a.type = 'object'
						   AND (a.value ->> '$.key' = ? OR a.value ->> '$.id' = ?)
						 ) GROUP BY g.id LIMIT 10`,
					).bind(key, key).all();
					groupDms = (results || []).map((row) => {
						const { id, member, unread } = normalizeGroupDmRow(row);
						const explicit = Object.hasOwn(unread || {}, '_accepted');
						return {
							id, member,
							accepted: explicit ? (Array.isArray(unread._accepted) ? unread._accepted : []) : member,
							authorIds: parseJsonSafe(row.author_ids, []).filter((id) => id != null).map(Number).filter(Number.isSafeInteger),
						};
					});
				}
				if (includeGroups === true) {
					const { results } = await db.prepare(
						`SELECT id, owner_id, visibility, deleted_at FROM groups
						 WHERE icon_data = ? OR header_image = ? LIMIT 10`,
					).bind(key, key).all();
					groups = (results || []).map(({ id, owner_id, visibility, deleted_at }) => ({ id, ownerId: owner_id, visibility, deletedAt: deleted_at }));
				}
				return json({ posts, groupDms, groups });
			}

			if (method === 'GET' && pathname === '/posts/extraction/stale') {
				const version = Math.max(0, Math.trunc(Number(url.searchParams.get('version'))) || 0);
				const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 100));
				const { results } = await db.prepare('SELECT id FROM posts WHERE extraction_version < ? OR view_content IS NULL ORDER BY id ASC LIMIT ?').bind(version, limit).all();
				return json((results || []).map((row) => Number(row.id)));
			}
			if (method === 'GET' && pathname === '/posts/scheduled/due') {
				const now = new Date(url.searchParams.get('now') || Date.now()).toISOString();
				const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 100));
				const { results } = await db.prepare('SELECT * FROM posts WHERE scheduled_at IS NOT NULL AND scheduled_at <= ? ORDER BY scheduled_at ASC LIMIT ?').bind(now, limit).all();
				return json((results || []).map(normalizePostRow));
			}
			if (method === 'POST' && /^\/posts\/\d+\/publish-scheduled$/.test(pathname)) {
				const postId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const now = new Date(body.now || Date.now()).toISOString();
				const published = await db.prepare('UPDATE posts SET created_at = scheduled_at, scheduled_at = NULL WHERE id = ? AND scheduled_at IS NOT NULL AND scheduled_at <= ? RETURNING *').bind(postId, now).first();
				if (published?.repost_to) await db.prepare('UPDATE posts SET repost_count = repost_count + 1 WHERE id = ?').bind(published.repost_to).run();
				if (published) await adjustUserKeywordAffinitiesForTags(db, Number(published.user_id), normalizePostTags(published.tags), 1);
				if (published) await adjustUserGenreAffinitiesForGenres(db, Number(published.user_id), normalizePostGenres(published.genres), 1);
				return json(published ? normalizePostRow(published) : null);
			}
			if (method === 'POST' && pathname === '/posts') {
				const postData = await request.json();
				const userId = Number(postData.userId);
				const content = postData.content || '';
				const attachments = postData.attachments ? JSON.stringify(postData.attachments) : null;
				const mask = postData.mask ? 1 : 0;
				const maskReason = (postData.maskReason ?? postData.mask_reason) ? String(postData.maskReason ?? postData.mask_reason) : null;
				const language = postData.language ? String(postData.language) : null;
				const lock = postData.lock ? 1 : 0;
				const announcement = postData.announcement ? 1 : 0;
				const replyTo = (postData.replyTo ?? postData.reply_to ?? postData.reply_id) ? Number(postData.replyTo ?? postData.reply_to ?? postData.reply_id) : null;
				const repostTo = (postData.repostTo ?? postData.repost_to ?? postData.repost_id) ? Number(postData.repostTo ?? postData.repost_to ?? postData.repost_id) : null;
				const normalizedTags = normalizePostTags(postData.tags);
				const tags = JSON.stringify(normalizedTags);
				const normalizedGenres = normalizePostGenres(postData.genres);
				const genres = JSON.stringify(normalizedGenres);
				const tagsGeneratedAt = postData.tagsGeneratedAt || null;
				const extractionVersion = Math.max(0, Math.trunc(Number(
					postData.extractionVersion ?? postData.extraction_version ?? (tagsGeneratedAt ? EXTRACTION_VERSION : 0),
				)) || 0);
				const groupId = postData.groupId ?? postData.group_id ?? null;
				const groupAnnouncement = postData.groupAnnouncement ?? postData.group_announcement ? 1 : 0;
				const replyControl = String(postData.replyControl ?? postData.reply_control ?? 'everyone');
				const scheduledAt = postData.scheduledAt ?? null;
				const scheduledOrigin = normalizeScheduledOrigin(postData.scheduledOrigin ?? postData.scheduled_origin);
				const scheduledOriginJson = scheduledOrigin ? JSON.stringify(scheduledOrigin) : null;
				const postOptions = JSON.stringify({
					visibility: postData.visibility, isArticle: postData.isArticle,
					articleTitle: postData.articleTitle, visibilityTargets: postData.visibilityTargets,
				});
				const now = postData.createdAt ? new Date(postData.createdAt).toISOString() : new Date().toISOString();
				const hasExplicitId = postData.id != null && Number.isSafeInteger(Number(postData.id)) && Number(postData.id) > 0;

				let createdId;
				let insertPost;
				if (hasExplicitId) {
					createdId = Number(postData.id);
					insertPost = db.prepare(
						`INSERT INTO posts (id, user_id, content, attachments, mask, mask_reason, lock, announcement, reply_to, repost_to, tags, tags_generated_at, group_id, group_announcement, reply_control, created_at, scheduled_at, language, genres, extraction_version, scheduled_origin, post_options)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
					).bind(createdId, userId, content, attachments, mask, maskReason, lock, announcement, replyTo, repostTo, tags, tagsGeneratedAt, groupId, groupAnnouncement, replyControl, now, scheduledAt, language, genres, extractionVersion, scheduledOriginJson, postOptions);
				} else {
					insertPost = db.prepare(
						`INSERT INTO posts (user_id, content, attachments, mask, mask_reason, lock, announcement, reply_to, repost_to, tags, tags_generated_at, group_id, group_announcement, reply_control, created_at, scheduled_at, language, genres, extraction_version, scheduled_origin, post_options)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
					).bind(userId, content, attachments, mask, maskReason, lock, announcement, replyTo, repostTo, tags, tagsGeneratedAt, groupId, groupAnnouncement, replyControl, now, scheduledAt, language, genres, extractionVersion, scheduledOriginJson, postOptions);
				}
				const insertResult = repostTo && !scheduledAt
					? (await db.batch([insertPost, db.prepare('UPDATE posts SET repost_count = repost_count + 1 WHERE id = ?').bind(repostTo)]))[0]
					: await insertPost.run();
				if (!hasExplicitId) createdId = insertResult.meta.last_row_id;

				const created = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(createdId).first();
				if (!scheduledAt) await adjustUserKeywordAffinitiesForTags(db, userId, normalizedTags, 1);
				if (!scheduledAt) await adjustUserGenreAffinitiesForGenres(db, userId, normalizedGenres, 1);
				return json(normalizePostRow(created));
			}

			if (method === 'POST' && pathname === '/post-events/enqueue') {
				const body = await request.json();
				const eventType = String(body.eventType || body.event_type || '');
				if (!eventType) return badRequest('eventType is required');
				const postId = body.postId != null || body.post_id != null ? Number(body.postId ?? body.post_id) : null;
				const payload = typeof body.payload === 'object' && body.payload !== null ? JSON.stringify(body.payload) : String(body.payload || '{}');
				const availableAt = body.availableAt || body.available_at || new Date().toISOString();
				const now = new Date().toISOString();

				const res = await db.prepare(
					`INSERT INTO post_events (event_type, post_id, payload, available_at, created_at)
					 VALUES (?, ?, ?, ?, ?)`
				).bind(eventType, postId, payload, availableAt, now).run();

				const createdId = res.meta.last_row_id;
				const created = await db.prepare('SELECT * FROM post_events WHERE id = ?').bind(createdId).first();
				return json(normalizePostEventRow(created));
			}

			if (method === 'POST' && pathname === '/post-events/claim') {
				const body = await request.json();
				const safeLimit = Math.max(1, Math.min(Number(body.limit || 50), 500));
				const workerId = body.workerId != null ? String(body.workerId) : null;
				const now = new Date().toISOString();
				const stale = new Date(Date.now() - 60000).toISOString();

				const rows = await db.prepare(
					`UPDATE post_events
					 SET status = 'processing', attempts = attempts + 1, locked_at = ?, worker_id = ?
					 WHERE id IN (
						 SELECT id FROM post_events
						 WHERE (status = 'pending' AND available_at <= ?)
						    OR (status = 'processing' AND locked_at < ?)
						 ORDER BY available_at ASC, id ASC
						 LIMIT ?
					 )
					 RETURNING *`
				).bind(now, workerId, now, stale, safeLimit).all();

				return json((rows.results || []).map(normalizePostEventRow));
			}

			if (method === 'POST' && pathname.match(/^\/post-events\/(\d+)\/complete$/)) {
				const eventId = Number(pathname.split('/')[2]);
				const res = await db.prepare(
					`UPDATE post_events
					 SET status = 'completed', locked_at = NULL, processed_at = datetime('now'), last_error = NULL
					 WHERE id = ? AND status = 'processing'`
				).bind(eventId).run();
				return json({ success: res.meta.changes > 0 });
			}

			if (method === 'POST' && pathname.match(/^\/post-events\/(\d+)\/fail$/)) {
				const eventId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const retryAt = body.retryAt || body.retry_at || null;
				const errorMessage = String(body.error || 'Unknown error').slice(0, 2000);

				let res;
				if (retryAt) {
					res = await db.prepare(
						`UPDATE post_events
						 SET status = 'pending', available_at = ?, locked_at = NULL, last_error = ?
						 WHERE id = ? AND status = 'processing'`
					).bind(new Date(retryAt).toISOString(), errorMessage, eventId).run();
				} else {
					res = await db.prepare(
						`UPDATE post_events
						 SET status = 'failed', locked_at = NULL, last_error = ?
						 WHERE id = ? AND status = 'processing'`
					).bind(errorMessage, eventId).run();
				}
				return json({ success: res.meta.changes > 0 });
			}

			if (method === 'POST' && pathname === '/posts/batch') {
				const body = await request.json();
				const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isSafeInteger) : [];
				if (ids.length === 0) return json([]);

				const placeholders = ids.map(() => '?').join(', ');
				const { results } = await db.prepare(`SELECT * FROM posts WHERE id IN (${placeholders})`).bind(...ids).all();
				return json((results || []).map(normalizePostRow));
			}

			if (method === 'POST' && pathname === '/posts/metrics/batch') {
				const body = await request.json();
				const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isSafeInteger) : [];
				const currentUserId = body.currentUserId != null ? Number(body.currentUserId) : null;
				if (ids.length === 0) return json([]);

				const requestedValues = ids.map(() => '(?)').join(', ');
				const viewerColumns = currentUserId
					? `${viewerReactionProjection('requested.id')}`
					: '0 AS liked_by_me, 0 AS starred_by_me, 0 AS reposted_by_me';
				const bindings = currentUserId
					? [...ids, currentUserId, currentUserId, currentUserId]
					: ids;
				const { results } = await db.prepare(
					`WITH requested(id) AS (VALUES ${requestedValues}),
						like_counts AS (
							SELECT likes.post_id, COUNT(*) AS count
							FROM likes JOIN requested ON requested.id = likes.post_id
							GROUP BY likes.post_id
						), star_counts AS (
							SELECT stars.post_id, COUNT(*) AS count
							FROM stars JOIN requested ON requested.id = stars.post_id
							GROUP BY stars.post_id
						), repost_counts AS (
							SELECT references_post.repost_to AS post_id, COUNT(*) AS count
							FROM posts references_post JOIN requested ON requested.id = references_post.repost_to
							WHERE references_post.scheduled_at IS NULL
							GROUP BY references_post.repost_to
						), reply_counts AS (
							SELECT posts.reply_to AS post_id, COUNT(*) AS count
							FROM posts JOIN requested ON requested.id = posts.reply_to
							WHERE posts.scheduled_at IS NULL
							GROUP BY posts.reply_to
						), impression_view_counts AS (
							SELECT post_rows.id AS post_id, COALESCE(post_rows.impression_view_count, 0) AS count
							FROM posts post_rows JOIN requested ON requested.id = post_rows.id
						), impression_reaction_counts AS (
							SELECT post_rows.id AS post_id, COALESCE(post_rows.impression_reaction_count, 0) AS count
							FROM posts post_rows JOIN requested ON requested.id = post_rows.id
						), impression_detail_counts AS (
							SELECT post_rows.id AS post_id, COALESCE(post_rows.impression_detail_count, 0) AS count
							FROM posts post_rows JOIN requested ON requested.id = post_rows.id
						)
						SELECT requested.id AS post_id,
							COALESCE(like_counts.count, 0) AS like_count,
							COALESCE(star_counts.count, 0) AS star_count,
							COALESCE(repost_counts.count, 0) AS repost_count,
							COALESCE(reply_counts.count, 0) AS reply_count,
							COALESCE(impression_view_counts.count, 0) AS impression_view_count,
							COALESCE(impression_reaction_counts.count, 0) AS impression_reaction_count,
							COALESCE(impression_detail_counts.count, 0) AS impression_detail_count,
							COALESCE(post_rows.impression_raw_count, 0) AS impression_raw_count,
							${viewerColumns}
						FROM requested
						LEFT JOIN posts post_rows ON post_rows.id = requested.id
						LEFT JOIN like_counts ON like_counts.post_id = requested.id
						LEFT JOIN star_counts ON star_counts.post_id = requested.id
						LEFT JOIN repost_counts ON repost_counts.post_id = requested.id
						LEFT JOIN reply_counts ON reply_counts.post_id = requested.id
						LEFT JOIN impression_view_counts ON impression_view_counts.post_id = requested.id
						LEFT JOIN impression_reaction_counts ON impression_reaction_counts.post_id = requested.id
						LEFT JOIN impression_detail_counts ON impression_detail_counts.post_id = requested.id`
				).bind(...bindings).all();

				const metricsById = new Map((results || []).map((row) => [Number(row.post_id), {
					post_id: Number(row.post_id),
					like_count: Number(row.like_count) || 0,
					star_count: Number(row.star_count) || 0,
					repost_count: Number(row.repost_count) || 0,
					reply_count: Number(row.reply_count) || 0,
					impression_view_count: Number(row.impression_view_count) || 0,
					impression_reaction_count: Number(row.impression_reaction_count) || 0,
					impression_detail_count: Number(row.impression_detail_count) || 0,
					impression_raw_count: Number(row.impression_raw_count) || 0,
					liked_by_me: Boolean(row.liked_by_me),
					starred_by_me: Boolean(row.starred_by_me),
					reposted_by_me: Boolean(row.reposted_by_me),
				}]));
				const metrics = ids.map((id) => metricsById.get(id) || {
					post_id: id,
					like_count: 0,
					star_count: 0,
					repost_count: 0,
					reply_count: 0,
					impression_view_count: 0,
					impression_reaction_count: 0,
					impression_detail_count: 0,
					impression_raw_count: 0,
					liked_by_me: false,
					starred_by_me: false,
					reposted_by_me: false,
				});
				return json(metrics);
			}

			if (method === 'POST' && pathname === '/posts/impressions/raw') {
				const body = await request.json();
				const seen = new Set();
				const ids = [];
				const deltas = [];
				(Array.isArray(body.postIds) ? body.postIds : []).forEach((postId, index) => {
					const id = Number(postId);
					if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) return;
					seen.add(id);
					ids.push(id);
					const delta = Array.isArray(body.counts) ? Math.trunc(Number(body.counts[index])) : 1;
					deltas.push(Number.isSafeInteger(delta) && delta > 0 ? delta : 1);
				});
				if (ids.length === 0) return json({ recorded: [] });
				await db.batch(ids.map((id, index) => db.prepare(
					'UPDATE posts SET impression_raw_count = impression_raw_count + ? WHERE id = ?',
				).bind(deltas[index], id)));
				return json({ recorded: ids });
			}

			if (method === 'POST' && pathname === '/posts/impressions/record') {
				const body = await request.json();
				const userId = Number(body.userId);
				const kind = String(body.kind || '');
				const ids = [...new Set((Array.isArray(body.postIds) ? body.postIds : [])
					.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
				if (!Number.isSafeInteger(userId) || userId <= 0 || ids.length === 0
					|| !['view', 'reaction', 'detail'].includes(kind)) {
					return json({ recorded: [] });
				}
				const recorded = [];
				for (const postId of ids) {
					const post = await db.prepare('SELECT 1 AS found FROM posts WHERE id = ? LIMIT 1').bind(postId).first();
					if (!post) continue;
					const sketch = await db.prepare(
						'SELECT view_bitmap, reaction_bitmap, detail_bitmap FROM post_impression_sketches WHERE post_id = ? LIMIT 1',
					).bind(postId).first();
					const view = RoaringBitmap.deserialize(sketch?.view_bitmap);
					const reaction = RoaringBitmap.deserialize(sketch?.reaction_bitmap);
					const detail = RoaringBitmap.deserialize(sketch?.detail_bitmap);
					const bitmapByKind = { view, reaction, detail };
					bitmapByKind[kind].add(userId);
					await db.batch([
						db.prepare(
							'UPDATE posts SET impression_view_count = ?, impression_reaction_count = ?, impression_detail_count = ? WHERE id = ?',
						).bind(view.cardinality(), reaction.cardinality(), detail.cardinality(), postId),
						db.prepare(
							`INSERT INTO post_impression_sketches (post_id, view_bitmap, reaction_bitmap, detail_bitmap)
							 VALUES (?, ?, ?, ?)
							 ON CONFLICT(post_id) DO UPDATE
							 SET view_bitmap = excluded.view_bitmap,
							     reaction_bitmap = excluded.reaction_bitmap,
							     detail_bitmap = excluded.detail_bitmap`,
						).bind(postId, view.serialize(), reaction.serialize(), detail.serialize()),
					]);
					recorded.push(postId);
				}
				return json({ recorded });
			}

			if (method === 'POST' && pathname === '/posts/recent-views/check') {
				const body = await request.json();
				const userId = Number(body.userId);
				const ids = [...new Set((Array.isArray(body.postIds) ? body.postIds : [])
					.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
				if (!Number.isSafeInteger(userId) || userId <= 0 || ids.length === 0) {
					return json({ postIds: [] });
				}
				const placeholders = ids.map(() => '?').join(', ');
				const { results } = await db.prepare(
					`SELECT post_id FROM user_recent_views WHERE user_id = ? AND post_id IN (${placeholders})`,
				).bind(userId, ...ids).all();
				return json({ postIds: (results || []).map((row) => Number(row.post_id)) });
			}

			if (method === 'POST' && pathname === '/posts/recent-views/record') {
				const body = await request.json();
				const userId = Number(body.userId);
				const ids = [...new Set((Array.isArray(body.postIds) ? body.postIds : [])
					.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
				if (!Number.isSafeInteger(userId) || userId <= 0 || ids.length === 0) {
					return json({ recorded: [] });
				}
				await db.batch(ids.map((postId) => db.prepare(
					`INSERT INTO user_recent_views (user_id, post_id, viewed_at)
					 VALUES (?, ?, datetime('now'))
					 ON CONFLICT(user_id, post_id) DO UPDATE SET viewed_at = excluded.viewed_at`,
				).bind(userId, postId)));
				await db.prepare(
					`DELETE FROM user_recent_views
					 WHERE user_id = ?
					   AND post_id NOT IN (
						 SELECT post_id FROM user_recent_views
						 WHERE user_id = ?
						 ORDER BY viewed_at DESC, post_id DESC
						 LIMIT 1000
					   )`,
				).bind(userId, userId).run();
				return json({ recorded: ids });
			}

			if (method === 'POST' && pathname === '/posts/reactions/batch') {
				const body = await request.json();
				const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [])
					.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
				const currentUserId = Number(body.currentUserId);
				if (ids.length === 0 || !Number.isSafeInteger(currentUserId) || currentUserId <= 0) return json([]);
				const requestedValues = ids.map(() => '(?)').join(', ');
				const { results } = await db.prepare(
					`WITH requested(post_id) AS (VALUES ${requestedValues})
					 SELECT requested.post_id,
						${viewerReactionProjection('requested.post_id')}
					 FROM requested`,
				).bind(...ids, currentUserId, currentUserId, currentUserId).all();
				return json(results || []);
			}

			if (method === 'POST' && pathname.match(/^\/posts\/(\d+)$/)) {
				const postId = Number(pathname.split('/')[2]);
				const fields = await request.json();
				const existing = fields.tags !== undefined || fields.genres !== undefined
					? await db.prepare('SELECT user_id, tags, genres FROM posts WHERE id = ?').bind(postId).first()
					: null;
				const sets = [];
				const values = [];

				if (fields.content !== undefined) { sets.push('content = ?'); values.push(fields.content); }
				if (fields.tags !== undefined) { sets.push('tags = ?'); values.push(JSON.stringify(normalizePostTags(fields.tags))); }
				if (fields.genres !== undefined) { sets.push('genres = ?'); values.push(JSON.stringify(normalizePostGenres(fields.genres))); }
				if (fields.tagsGeneratedAt !== undefined) { sets.push('tags_generated_at = ?'); values.push(fields.tagsGeneratedAt || null); }
				if (fields.extractionVersion !== undefined || fields.extraction_version !== undefined) { sets.push('extraction_version = ?'); values.push(Math.max(0, Math.trunc(Number(fields.extractionVersion ?? fields.extraction_version)) || 0)); }
				if (fields.attachments !== undefined) { sets.push('attachments = ?'); values.push(fields.attachments ? JSON.stringify(fields.attachments) : null); }
				if (fields.mask !== undefined) { sets.push('mask = ?'); values.push(fields.mask ? 1 : 0); }
				if (fields.mask_reason !== undefined || fields.maskReason !== undefined) { const reason = fields.maskReason ?? fields.mask_reason; sets.push('mask_reason = ?'); values.push(reason ? String(reason) : null); }
				if (fields.language !== undefined) { sets.push('language = ?'); values.push(fields.language ? String(fields.language) : null); }
				if (fields.lock !== undefined) { sets.push('lock = ?'); values.push(fields.lock ? 1 : 0); }
				if (fields.age_rating !== undefined || fields.ageRating !== undefined) { sets.push('age_rating = ?'); values.push(Number(fields.ageRating ?? fields.age_rating ?? 0) || 0); }
				if (fields.postOptions !== undefined) { sets.push('post_options = ?'); values.push(JSON.stringify(fields.postOptions)); }
				if (fields.reply_control !== undefined || fields.replyControl !== undefined) { sets.push('reply_control = ?'); values.push(String(fields.reply_control ?? fields.replyControl ?? 'everyone')); }

				if (sets.length > 0) {
					values.push(postId);
					await db.prepare(`UPDATE posts SET ${sets.join(', ')} WHERE id = ?`).bind(...values).run();
				}
				const row = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(postId).first();
				if (row && existing && fields.tags !== undefined) {
					await adjustUserKeywordAffinitiesForTags(db, existing.user_id, existing.tags, -1);
					await adjustUserKeywordAffinitiesForTags(db, existing.user_id, row.tags, 1);
				}
				if (row && existing && fields.genres !== undefined) {
					await adjustUserGenreAffinitiesForGenres(db, existing.user_id, existing.genres, -1);
					await adjustUserGenreAffinitiesForGenres(db, existing.user_id, row.genres, 1);
				}
				return json(normalizePostRow(row));
			}

			if (method === 'POST' && pathname.match(/^\/posts\/(\d+)\/age-estimate$/)) {
				const postId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId);
				const band = typeof body.band === 'string' ? body.band : '';
				const AGE_BAND_VALUES = ['under13', '13-15', '16-17', '18-24', '25-34', '35over'];
				if (!Number.isSafeInteger(userId) || userId <= 0 || !AGE_BAND_VALUES.includes(band)) return badRequest('Invalid age estimate');
				const post = await db.prepare('SELECT user_id FROM posts WHERE id = ?').bind(postId).first();
				if (!post || Number(post.user_id) !== userId) return badRequest('Age estimate author mismatch');
				await db.prepare(
					'INSERT INTO post_age_estimates (post_id, user_id, band, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(post_id) DO UPDATE SET user_id = excluded.user_id, band = excluded.band, created_at = excluded.created_at',
				).bind(postId, userId, band, new Date().toISOString()).run();
				return json({ success: true });
			}

			if (method === 'POST' && pathname.match(/^\/posts\/(\d+)\/delete$/)) {
				const postId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId);

				const post = await db.prepare('SELECT user_id FROM posts WHERE id = ?').bind(postId).first();
				if (!post || Number(post.user_id) !== userId) {
					return json({ success: false });
				}
				await deletePostRows(db, postId);
				return json({ success: true });
			}

			if (method === 'POST' && pathname.match(/^\/posts\/(\d+)\/admin-delete$/)) {
				const postId = Number(pathname.split('/')[2]);
				await deletePostRows(db, postId);
				return json({ success: true });
			}

			// Internal user recommendation input: never return a raw global post list.
			if (method === 'GET' && pathname === '/recommendations/users/scoring-posts') {
				const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 30, 1), 100);
				const { results } = await db.prepare(`SELECT p.id, p.user_id, p.created_at, p.like_count, p.star_count, p.repost_count,
					p.reply_count, p.tags, p.genres, p.recommendation_penalty
					FROM posts p JOIN users u ON u.id=p.user_id
					WHERE p.reply_to IS NULL AND p.repost_to IS NULL AND ${publicRecommendationPostSql('p')}
					  AND ${publicRecommendationActorSql('u')} AND COALESCE(u.auth_provider,'')<>'imposter'
					ORDER BY p.created_at DESC, p.id DESC LIMIT ?`).bind(limit).all();
				return json((results || []).map(row => ({
					...row, tags: normalizePostTags(row.tags), genres: normalizePostGenres(row.genres),
				})));
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/posts$/)) {
				const userId = Number(pathname.split('/')[2]);
				const limit = Math.min(Number(url.searchParams.get('limit') || 50), 100);
				const offset = Math.max(Number(url.searchParams.get('offset') || 0), 0);
				const { results } = await db.prepare('SELECT * FROM posts WHERE user_id = ? AND group_id IS NULL ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?').bind(userId, limit, offset).all();
				return json((results || []).map(normalizePostRow));
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/scheduled$/)) {
				const userId = Number(pathname.split('/')[2]);
				const now = url.searchParams.get('now') || new Date().toISOString();
				const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 50), 1), 100);
				const offset = Math.max(Number(url.searchParams.get('offset') || 0), 0);
				const { results } = await db.prepare('SELECT * FROM posts WHERE user_id = ? AND group_id IS NULL AND scheduled_at IS NOT NULL AND scheduled_at > ? ORDER BY scheduled_at ASC LIMIT ? OFFSET ?').bind(userId, now, limit, offset).all();
				return json((results || []).map(normalizePostRow));
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/post-subscribers$/)) {
				const authorUserId = Number(pathname.split('/')[2]);
				const { results } = await db.prepare(
					`SELECT u.id AS id, subscriber.value AS mode
					 FROM users u, json_each(CASE WHEN json_valid(u.settings) = 1
						 THEN json_extract(u.settings, '$.user_notifications') ELSE NULL END) AS subscriber
					 WHERE subscriber.key = ? AND subscriber.value IN ('important', 'media', 'all')`
				).bind(String(authorUserId)).all();
				return json((results || []).map((row) => ({
					userId: Number(row.id),
					mode: row.mode,
				})));
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/audit-counters$/)) {
				const userId = Number(pathname.split('/')[2]);
				const row = await db.prepare(
					`SELECT
						(SELECT COUNT(*) FROM follows WHERE following_id = ?) AS follower_count,
						(SELECT COUNT(*) FROM follows WHERE follower_id = ?) AS following_count,
						(SELECT COUNT(*) FROM posts WHERE user_id = ? AND repost_to IS NULL) AS post_count`
				).bind(userId, userId, userId).first();
				return json({
					userId,
					followerCount: Number(row?.follower_count || 0),
					followingCount: Number(row?.following_count || 0),
					postCount: Number(row?.post_count || 0),
				});
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/keyword-affinity$/)) {
				const userId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const delta = Number(body.delta);
				await adjustUserKeywordAffinitiesForTags(db, userId, body.tags, Number.isFinite(delta) ? delta : 1);
				return json({ success: true });
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/genre-affinity$/)) {
				const userId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const delta = Number(body.delta);
				await adjustUserGenreAffinitiesForGenres(db, userId, body.genres, Number.isFinite(delta) ? delta : 1);
				return json({ success: true });
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/post-feedback$/)) {
				const userId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const postId = Number(body.postId ?? body.post_id);
				const kind = String(body.kind || 'not_interested');
				if (!Number.isInteger(postId) || postId <= 0) return badRequest('postId is required');
				await db.prepare(
					`INSERT INTO post_feedback (user_id, post_id, kind, created_at)
					 VALUES (?, ?, ?, ?)
					 ON CONFLICT(user_id, post_id, kind) DO NOTHING`
				).bind(userId, postId, kind, new Date().toISOString()).run();
				return json({ success: true });
			}

			if (method === 'POST' && pathname.match(/^\/posts\/(\d+)\/audit-counters$/)) {
				const postId = Number(pathname.split('/')[2]);
				await db.prepare(
					`UPDATE posts
					 SET like_count = (SELECT COUNT(*) FROM likes WHERE post_id = ?),
					     star_count = (SELECT COUNT(*) FROM stars WHERE post_id = ?),
					     repost_count = (SELECT COUNT(*) FROM posts WHERE repost_to = ? AND scheduled_at IS NULL),
					     reply_count = (SELECT COUNT(*) FROM posts WHERE reply_to = ? AND scheduled_at IS NULL)
					 WHERE id = ?`
				).bind(postId, postId, postId, postId, postId).run();
				const row = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(postId).first();
				return json(normalizePostRow(row));
			}

			if (method === 'POST' && pathname === '/posts/timeline/ids') {
				const body = await request.json();
				const tab = body.tab;
				if (tab === 'all' || tab === 'recent') {
					return json({ error: 'Global recent timeline has been removed', code: 'global_timeline_removed' }, 410);
				}
				// The Node adapter handles ForYou via the recommendation candidate endpoint.
				if (!['following', 'friends', 'announce'].includes(tab)) {
					return json({ error: 'Invalid timeline tab', code: 'invalid_timeline_tab' }, 400);
				}
				const followIds = Array.isArray(body.followIds) ? body.followIds.map(Number).filter(Number.isSafeInteger) : [];
				const viewerId = body.viewerId != null && Number.isSafeInteger(Number(body.viewerId))
					? Number(body.viewerId)
					: null;
				const includePosts = body.includePosts === true;
				const limit = Math.min(Number(body.limit || 30), 100);
				const decodedCursor = body.cursorCreatedAt && body.cursorId
					? { createdAt: body.cursorCreatedAt, id: Number(body.cursorId) }
					: decodePostCursor(body.cursor);
				const beforeId = Number.isSafeInteger(Number(body.beforeId)) && Number(body.beforeId) > 0
					? Number(body.beforeId)
					: null;
				const offset = (beforeId == null && !decodedCursor) ? Number(body.offset || 0) : 0;

				let results = [];
				if (tab === 'following' || tab === 'friends') {
					let queryRes;
					if (followIds.length > 0) {
						const placeholders = followIds.map(() => '?').join(', ');
						if (decodedCursor) {
							queryRes = await db.prepare(
								`SELECT ${includePosts ? '*' : 'id'} FROM posts WHERE user_id IN (${placeholders}) AND group_id IS NULL AND reply_to IS NULL AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`
							).bind(...followIds, decodedCursor.createdAt, decodedCursor.createdAt, decodedCursor.id, limit + 1).all();
						} else if (beforeId != null) {
							queryRes = await db.prepare(
								`SELECT ${includePosts ? '*' : 'id'} FROM posts WHERE user_id IN (${placeholders}) AND group_id IS NULL AND reply_to IS NULL AND id < ? ORDER BY created_at DESC, id DESC LIMIT ?`
							).bind(...followIds, beforeId, limit + 1).all();
						} else {
							queryRes = await db.prepare(
								`SELECT ${includePosts ? '*' : 'id'} FROM posts WHERE user_id IN (${placeholders}) AND group_id IS NULL AND reply_to IS NULL ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
							).bind(...followIds, limit + 1, offset).all();
						}
					} else if (viewerId != null && viewerId > 0) {
						const authorCondition = tab === 'friends'
							? `user_id IN (SELECT following_id FROM follows WHERE follower_id = ?) AND user_id IN (SELECT follower_id FROM follows WHERE following_id = ?)`
							: `user_id IN (SELECT following_id FROM follows WHERE follower_id = ?)`;
						const authorBinds = tab === 'friends' ? [viewerId, viewerId] : [viewerId];
						const where = `${authorCondition} AND group_id IS NULL AND reply_to IS NULL`;
						if (decodedCursor) {
							queryRes = await db.prepare(
								`SELECT ${includePosts ? '*' : 'id'} FROM posts WHERE ${where} AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`
							).bind(...authorBinds, decodedCursor.createdAt, decodedCursor.createdAt, decodedCursor.id, limit + 1).all();
						} else if (beforeId != null) {
							queryRes = await db.prepare(
								`SELECT ${includePosts ? '*' : 'id'} FROM posts WHERE ${where} AND id < ? ORDER BY created_at DESC, id DESC LIMIT ?`
							).bind(...authorBinds, beforeId, limit + 1).all();
						} else {
							queryRes = await db.prepare(
								`SELECT ${includePosts ? '*' : 'id'} FROM posts WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
							).bind(...authorBinds, limit + 1, offset).all();
						}
					} else {
						return json({ ids: [], has_more: false });
					}
					results = queryRes.results || [];
				} else if (tab === 'announce') {
					let queryRes;
					if (decodedCursor) {
						queryRes = await db.prepare(
							`SELECT ${includePosts ? '*' : 'id'} FROM posts WHERE group_id IS NULL AND announcement = 1 AND reply_to IS NULL AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`
						).bind(decodedCursor.createdAt, decodedCursor.createdAt, decodedCursor.id, limit + 1).all();
					} else if (beforeId != null) {
						queryRes = await db.prepare(
							`SELECT ${includePosts ? '*' : 'id'} FROM posts WHERE group_id IS NULL AND announcement = 1 AND reply_to IS NULL AND id < ? ORDER BY created_at DESC, id DESC LIMIT ?`
						).bind(beforeId, limit + 1).all();
					} else {
						queryRes = await db.prepare(
							`SELECT ${includePosts ? '*' : 'id'} FROM posts WHERE group_id IS NULL AND announcement = 1 AND reply_to IS NULL ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
						).bind(limit + 1, offset).all();
					}
					results = queryRes.results || [];
				}

				const selectedRows = results.slice(0, limit);
				const hydratedRows = includePosts
					? await attachInlinePostMetrics(db, selectedRows, viewerId)
					: selectedRows;
				const ids = selectedRows.map((r) => r.id);
				const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
				const nextCursor = results.length > limit && lastRow
					? (encodePostCursor(lastRow) || ids[ids.length - 1])
					: null;
				return json({
					ids,
					...(includePosts ? { posts: hydratedRows.map(normalizePostRow) } : {}),
					has_more: results.length > limit,
					next_cursor: nextCursor,
				});
			}

				if (method === 'POST' && pathname === '/posts/recommended/value') {
					const ids = (await request.json())?.ids;
					if (!Array.isArray(ids) || ids.length > 1200
						|| !ids.every(id => Number.isSafeInteger(id) && id > 0)) return badRequest('Invalid post IDs');
					if (ids.length === 0) return json([]);
					const plain = alias => `${alias}.repost_to IS NOT NULL AND ${alias}.scheduled_at IS NULL
						AND trim(COALESCE(${alias}.content, '')) = ''
						AND (${alias}.attachments IS NULL OR CASE WHEN json_valid(${alias}.attachments)
							THEN json_type(${alias}.attachments) = 'null' OR (json_type(${alias}.attachments) = 'array' AND json_array_length(${alias}.attachments) = 0) ELSE 0 END)
						AND COALESCE(CASE WHEN json_valid(${alias}.post_options) THEN json_extract(${alias}.post_options,'$.isArticle') END,0) NOT IN (1,'true')`;

					const recentReposts = actor => `(SELECT MIN(32,COUNT(DISTINCT r.repost_to)) FROM (
						SELECT p.* FROM posts p WHERE p.user_id=${actor}
							AND julianday(p.created_at) >= julianday('now','-30 days')
						ORDER BY julianday(p.created_at) DESC,p.id DESC LIMIT 64
					) r JOIN users ru ON ru.id=r.user_id JOIN posts src ON src.id=r.repost_to JOIN users su ON su.id=src.user_id
						WHERE ${plain('r')} AND ${publicRecommendationPostSql('r')} AND ${publicRecommendationActorSql('ru')}
							AND ${publicRecommendationPostSql('src')} AND ${publicRecommendationActorSql('su')}
							AND r.user_id != src.user_id AND r.id != src.id)`;
					const {results} = await db.prepare(`
						WITH candidates AS MATERIALIZED (
							SELECT p.id,p.user_id,p.impression_view_count,p.impression_reaction_count,p.impression_detail_count,
								CASE WHEN ${plain('p')} AND p.id != p.repost_to THEN p.repost_to END AS source_id
							FROM json_each(?) requests JOIN posts p ON p.id = requests.value
						)
						, samples AS MATERIALIZED (
							SELECT p.*, (SELECT json_group_array(actor_id) FROM (
								SELECT actor_id FROM (
									SELECT *, row_number() OVER(PARTITION BY actor_id ORDER BY at DESC,id DESC) AS rn FROM (
									SELECT r.user_id AS actor_id,julianday(r.created_at) AS at,r.id FROM (
										SELECT r.* FROM posts r WHERE r.repost_to=p.id
										ORDER BY julianday(r.created_at) DESC,r.id DESC LIMIT 32
									) r JOIN users ru ON ru.id=r.user_id
										JOIN posts src ON src.id=r.repost_to JOIN users su ON su.id=src.user_id
									WHERE r.user_id != p.user_id AND r.user_id != src.user_id AND r.id != src.id
										AND ${plain('r')} AND ${publicRecommendationPostSql('r')} AND ${publicRecommendationActorSql('ru')}
										AND ${publicRecommendationPostSql('src')} AND ${publicRecommendationActorSql('su')}
								)
								) WHERE rn=1 ORDER BY at DESC,id DESC LIMIT 8
							)) AS actor_ids FROM candidates p
						), actors AS (
							SELECT actor.value AS id FROM samples p JOIN json_each(p.actor_ids) actor
							UNION SELECT user_id FROM samples WHERE source_id IS NOT NULL
						), frequency AS MATERIALIZED (
							SELECT a.id,${recentReposts('a.id')} AS recent_count FROM actors a
						)
						SELECT p.id, p.impression_view_count AS reach, p.impression_reaction_count AS reactors,
							p.impression_detail_count AS details,p.source_id,
							CASE WHEN p.source_id IS NULL THEN 0 ELSE COALESCE(sharer.recent_count,0) END AS sharer_recent_count,
							(SELECT json_group_array(json_object('actorId',actor_id,'recentCount',recent_count)) FROM (
								SELECT actor.value AS actor_id,f.recent_count FROM json_each(p.actor_ids) actor
								JOIN frequency f ON f.id=actor.value ORDER BY actor.key
							)) AS reposts
						FROM samples p LEFT JOIN frequency sharer ON sharer.id=p.user_id
					`).bind(JSON.stringify([...new Set(ids)])).all();
					return json((results || []).map(row => ({
						id: Number(row.id), reach: Number(row.reach) || 0,
						reactors: Number(row.reactors) || 0, details: Number(row.details) || 0,
						reposts: JSON.parse(row.reposts), sourceId: row.source_id == null ? null : Number(row.source_id),
						sharerRecentCount: Number(row.sharer_recent_count) || 0,
					})));
				}

				if (method === 'POST' && pathname === '/posts/recommended/author-exposure') {
					const body = await request.json();
					const ids = body?.ids;
					if (!Array.isArray(ids) || ids.length > 256 || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
						return json({error:'Invalid author ids'}, 400);
					}
					const {results} = await db.prepare(`
						SELECT user_id, SUM(impression_view_count) AS views
						FROM posts WHERE user_id IN (SELECT value FROM json_each(?))
						  AND created_at >= date('now','-30 days')
						  AND julianday(created_at) > julianday('now','-30 days')
						GROUP BY user_id
					`).bind(JSON.stringify([...new Set(ids)])).all();
					return json(results || []);
				}

				if ((method === 'GET' || method === 'POST') && pathname === '/posts/recommended/candidates') {
					// 採点は Node.js サーバー側で行うため、ここでは候補行だけを軽量に返す。
					const windowSize = Math.min(Math.max(Number(url.searchParams.get('limit') || 240), 1), 800);
					const candidateLimit = windowSize + 1;
					const present = method === 'POST' ? (await request.json())?.present_ids : [];
					if (!Array.isArray(present) || present.length > 1024
						|| !present.every(id => Number.isSafeInteger(id) && id > 0)) return badRequest('Invalid present IDs');
					const decodedCursor = decodePostCursor(url.searchParams.get('cursor'));
					const beforeId = Number.isSafeInteger(Number(url.searchParams.get('beforeId'))) && Number(url.searchParams.get('beforeId')) > 0
						? Number(url.searchParams.get('beforeId'))
						: null;
					const offset = (beforeId == null && !decodedCursor) ? Math.max(Number(url.searchParams.get('offset') || 0), 0) : 0;
					// Postgres/インメモリと揃え、閲覧者が参加中のグループ投稿も候補に入れる（自投稿は除く）。
					// 未ログインは -1 に正規化すると EXISTS も != も自然に不成立／成立になり、分岐が要らない。
					const rawViewerId = Number(url.searchParams.get('viewerId'));
					const scopeViewerId = Number.isSafeInteger(rawViewerId) && rawViewerId > 0 ? rawViewerId : -1;
					const membershipExists = "(p.group_id IS NULL OR EXISTS (SELECT 1 FROM group_memberships gm WHERE gm.group_id = p.group_id AND gm.user_id = ? AND gm.status = 'active'))";
					const omitPresent = present.length ? ' AND p.id NOT IN (SELECT value FROM json_each(?))' : '';
					const candidateHead = `${membershipExists} AND p.reply_to IS NULL AND p.user_id != ?${omitPresent}`;
					// 鍵・検索除外の著者は、閲覧者がフォローしていない場合だけ候補から除く。
					// グループ投稿は参加者には鍵でも見えるため、グループ分は検索除外だけを対象にする。
					// 未ログインは -1 に正規化されており、フォロー判定は常に不成立になる。
					const visibilityExclusion = ` AND (EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = ? AND f.following_id = p.user_id) OR NOT (COALESCE(u.shadow, 0) != 0 OR (p.group_id IS NULL AND (COALESCE(p.lock, 0) != 0 OR COALESCE(CASE WHEN json_valid(u.settings) THEN json_extract(u.settings, '$.lock') END, 0) NOT IN (0, 'false')))))`;
					const viewerBindings = [scopeViewerId, scopeViewerId, ...(present.length ? [JSON.stringify(present)] : [])];
					const candidateWhere = decodedCursor
						? `${candidateHead} AND (p.created_at < ? OR (p.created_at = ? AND p.id < ?))${visibilityExclusion}`
						: (beforeId != null ? `${candidateHead} AND p.id < ?${visibilityExclusion}` : `${candidateHead}${visibilityExclusion}`);
					const useOffset = !decodedCursor && beforeId == null;
					const bindings = [...viewerBindings, ...(decodedCursor
						? [decodedCursor.createdAt, decodedCursor.createdAt, decodedCursor.id]
						: (beforeId != null ? [beforeId] : [])), scopeViewerId, ...(decodedCursor || beforeId != null ? [candidateLimit] : [candidateLimit, offset])];
					const query = `SELECT p.id, p.user_id, p.created_at, p.tags, p.genres,
							COALESCE(p.like_count, 0) AS like_count,
							COALESCE(p.star_count, 0) AS star_count,
							COALESCE(p.repost_count, 0) AS repost_count,
							COALESCE(p.reply_count, 0) AS reply_count,
							COALESCE(p.recommendation_penalty, 0) AS recommendation_penalty
						FROM posts p
						LEFT JOIN users u ON u.id = p.user_id
						WHERE ${candidateWhere}
						ORDER BY p.created_at DESC, p.id DESC
						LIMIT ?${useOffset ? ' OFFSET ?' : ''}`;
					// Keep reaction evidence on the same internal candidate response;
					// a separate 800-ID lookup needs multiple D1 requests.
					const includeViewerState = scopeViewerId > 0;
					const scopedQuery = includeViewerState
						? `SELECT candidate.*, ${viewerReactionProjection('candidate.id')} FROM (${query}) candidate
						   ORDER BY candidate.created_at DESC,candidate.id DESC` : query;
					const scopedBindings = includeViewerState ? [scopeViewerId,scopeViewerId,scopeViewerId,...bindings] : bindings;
					const { results } = await db.prepare(scopedQuery).bind(...scopedBindings).all();
					const rows = results || [];
					const hasMore = rows.length > windowSize;
					const posts = rows.slice(0, windowSize).map((row) => ({
						id: Number(row.id),
						user_id: Number(row.user_id),
						created_at: row.created_at,
						tags: normalizePostTags(row.tags),
						genres: normalizePostGenres(row.genres),
						like_count: Number(row.like_count) || 0,
						star_count: Number(row.star_count) || 0,
						repost_count: Number(row.repost_count) || 0,
						reply_count: Number(row.reply_count) || 0,
						recommendation_penalty: Number(row.recommendation_penalty) || 0,
						...(includeViewerState ? {
							liked_by_me: Boolean(row.liked_by_me), starred_by_me: Boolean(row.starred_by_me), reposted_by_me: Boolean(row.reposted_by_me)
						} : {}),
					}));
					const last = posts.length > 0 ? posts[posts.length - 1] : null;
					return json({
						ids: posts.map((post) => post.id),
						posts,
						has_more: hasMore,
						next_cursor: hasMore && last ? encodePostCursor({ id: last.id, created_at: last.created_at }) : null,
						next_offset: offset + posts.length,
						use_offset_pagination: useOffset,
					});
				}

				if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/related$/)) {
					const relatedPostId = Number(pathname.split('/')[2]);
					const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 30), 1), 100);
					const offset = Math.max(Number(url.searchParams.get('offset') || 0), 0);
					const emptyPage = { ids: [], has_more: false, next_cursor: null, next_offset: offset, use_offset_pagination: true };
					const relatedCursor = decodePostCursor(url.searchParams.get('cursor'));
					const cursorScore = Number.isInteger(relatedCursor?.position) ? relatedCursor.position : null;
					const cursorTime = cursorScore != null ? new Date(relatedCursor.createdAt).getTime() : NaN;
					const cursorId = cursorScore != null && !Number.isNaN(cursorTime)
						&& Number.isInteger(relatedCursor.id) && relatedCursor.id > 0
						? relatedCursor.id
						: null;
					const targetRow = await db.prepare('SELECT tags, genres FROM posts WHERE id = ? LIMIT 1').bind(relatedPostId).first();
					if (!targetRow) return json(emptyPage);
					const targetTags = normalizePostTags(targetRow.tags);
					const target = relatedPostRank.targetFeatures(targetTags, normalizePostGenres(targetRow.genres));
					if (!target.tags.length && !target.genres.length) return json(emptyPage);
					const keysetSql = cursorId != null ? 'WHERE (related_score, created_at, id) < (?, ?, ?)' : '';
					const keysetBinds = cursorId != null ? [cursorScore, cursorTime, cursorId] : [];
					const score = relatedPostRank.rankSql({ tags: 'shared_tags', minis: 'shared_minis', genres: 'shared_genres',
						lead: 'lead', breadth: 'breadth', likes: 'like_count', stars: 'star_count' }, 'sqlite');
					const tagInSeed = expr => `${expr} IN (SELECT value FROM seed_tags)`;
					const firstTag = "json_extract(p.tags,'$[0]')", secondTag = "json_extract(p.tags,'$[1]')";
					const hasTag = `(${tagInSeed(firstTag)} OR (json_array_length(p.tags)>1 AND EXISTS (
						SELECT 1 FROM json_each(p.tags) t WHERE ${tagInSeed('t.value')})))`;
					// Short arrays need no virtual-table walk or temporary DISTINCT tree.
					const tagCount = `CASE json_array_length(p.tags)
						WHEN 0 THEN 0 WHEN 1 THEN (${tagInSeed(firstTag)})
						WHEN 2 THEN (${tagInSeed(firstTag)}) + (${firstTag} <> ${secondTag} AND ${tagInSeed(secondTag)})
						ELSE (SELECT count(DISTINCT t.value) FROM json_each(p.tags) t WHERE ${tagInSeed('t.value')}) END`;
					const hasGenre = "EXISTS (SELECT 1 FROM json_each(p.genres) g WHERE json_extract(g.value,'$.id') IN (SELECT value FROM seed_genres))";
					const hasMini = `(p.genres <> '[]' AND EXISTS (SELECT 1 FROM json_each(p.genres) g, json_each(g.value,'$.minis') m
						WHERE (json_extract(g.value,'$.id'),json_extract(m.value,'$.id')) IN (SELECT genre,mini FROM seed_minis)))`;
					const rows = await relatedPostRank.relatedWindow(target, cursorScore, limit, async includeMinis => {
						const eligible = target.tags.length ? (includeMinis && target.minis.length ? `(${hasTag} OR ${hasMini})` : hasTag) : hasGenre;
						const { results } = await db.prepare(
							`WITH RECURSIVE thread_ids(id) AS (
								SELECT id FROM posts WHERE id = ?
								UNION
								SELECT p.id FROM posts p JOIN thread_ids t ON p.reply_to = t.id
							), ancestor_ids(id) AS (
								SELECT reply_to FROM posts WHERE id = ? AND reply_to IS NOT NULL
								UNION
								SELECT p.reply_to FROM posts p JOIN ancestor_ids a ON p.id = a.id WHERE p.reply_to IS NOT NULL
							), excluded_ids(id) AS (
								SELECT id FROM thread_ids UNION SELECT id FROM ancestor_ids
							), seed_tags AS (SELECT value FROM json_each(?)),
							seed_genres AS (SELECT value FROM json_each(?)),
							seed_minis AS (SELECT json_extract(value,'$.genre') AS genre,json_extract(value,'$.mini') AS mini FROM json_each(?)),
							matches AS (
								SELECT p.id, ${relatedPostRank.rankTimeSql('p.created_at', 'sqlite')} AS created_at,
									p.like_count, p.star_count, json_array_length(p.tags) AS breadth,
									COALESCE(json_extract(p.tags,'$[0]') = ?,0) AS lead,
									${target.tags.length ? tagCount : '0'} AS shared_tags,
									${target.genres.length ? `CASE WHEN p.genres <> '[]' THEN ${hasGenre} ELSE 0 END` : '0'} AS shared_genres,
									${target.minis.length ? `CASE WHEN p.genres <> '[]' THEN (SELECT count(*) FROM seed_minis s WHERE EXISTS (SELECT 1 FROM json_each(p.genres) g, json_each(g.value,'$.minis') m
										WHERE json_extract(g.value,'$.id')=s.genre AND json_extract(m.value,'$.id')=s.mini)) ELSE 0 END` : '0'} AS shared_minis
								FROM posts p WHERE p.reply_to IS NULL AND p.id NOT IN (SELECT id FROM excluded_ids)
								AND (p.repost_to IS NULL OR p.repost_to NOT IN (SELECT id FROM excluded_ids)) AND ${eligible}
							), scored AS (
								SELECT id,created_at,${score} AS related_score FROM matches
							)
							SELECT id, created_at, related_score FROM scored ${keysetSql}
							ORDER BY related_score DESC, created_at DESC, id DESC LIMIT ? OFFSET ?`
						).bind(relatedPostId, relatedPostId, JSON.stringify(target.tags), JSON.stringify(target.genres), JSON.stringify(target.minis),
							target.tags[0] ?? null, ...keysetBinds, limit + 1, offset).all();
						return results || [];
					});
					const pageRows = rows.slice(0, limit);
					const ids = pageRows.map((row) => Number(row.id));
					const tiers = {};
					for (const row of pageRows) tiers[Number(row.id)] = Number(row.related_score);
					const lastRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : null;
					return json({
						ids,
						has_more: rows.length > limit,
						next_cursor: rows.length > limit && lastRow
							? encodePostCursor({ id: Number(lastRow.id), created_at: lastRow.created_at == null ? null : new Date(lastRow.created_at) }, Number(lastRow.related_score))
							: null,
						next_offset: offset + ids.length,
						use_offset_pagination: true,
						tiers,
					});
				}

				if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/recommendation-profile$/)) {
					const profileUserId = Number(pathname.split('/')[2]);
					const [affinityRows, genreAffinityRows, followRows, reactedRows, feedbackRows, extendedRows, userRow, muteRows] = await Promise.all([
						db.prepare('SELECT keyword, score, updated_at FROM user_keyword_affinities WHERE user_id = ? ORDER BY score DESC LIMIT 200').bind(profileUserId).all(),
						db.prepare('SELECT genre, score, updated_at FROM user_genre_affinities WHERE user_id = ? ORDER BY score DESC LIMIT 200').bind(profileUserId).all().catch(() => ({ results: [] })),
						db.prepare('SELECT following_id FROM follows WHERE follower_id = ? ORDER BY created_at DESC, following_id ASC').bind(profileUserId).all(),
						db.prepare(`SELECT post_id FROM (
								SELECT post_id FROM (SELECT post_id, created_at FROM likes WHERE user_id = ? AND created_at IS NOT NULL ORDER BY created_at DESC LIMIT 100)
								UNION ALL
								SELECT post_id FROM (SELECT post_id, created_at FROM stars WHERE user_id = ? AND created_at IS NOT NULL ORDER BY created_at DESC LIMIT 100)
								UNION ALL
								SELECT post_id FROM (SELECT post_id, created_at FROM reposts WHERE user_id = ? ORDER BY created_at DESC LIMIT 100)
							) _r`).bind(profileUserId, profileUserId, profileUserId).all(),
						db.prepare(`SELECT pf.post_id, p.user_id AS author_id, p.tags
							FROM post_feedback pf JOIN posts p ON p.id = pf.post_id
							WHERE pf.user_id = ? AND pf.kind = 'not_interested'
							ORDER BY pf.created_at DESC LIMIT 500`).bind(profileUserId).all(),
						db.prepare(`SELECT DISTINCT f2.following_id AS user_id
							FROM follows f1 JOIN follows f2 ON f2.follower_id = f1.following_id
							WHERE f1.follower_id = ? AND f2.following_id <> ? LIMIT 1000`).bind(profileUserId, profileUserId).all(),
						db.prepare('SELECT block FROM users WHERE id = ?').bind(profileUserId).first(),
						db.prepare('SELECT muted_user_id FROM user_mutes WHERE user_id = ?').bind(profileUserId).all().catch(() => ({ results: [] })),
					]);
					const affinities = (affinityRows.results || []).map((row) => ({
						keyword: row.keyword,
						score: Number(row.score) || 0,
						updated_at: row.updated_at,
					}));
					const genreAffinities = (genreAffinityRows.results || []).map((row) => ({
						genre: row.genre,
						score: Number(row.score) || 0,
						updated_at: row.updated_at,
					}));
					const follows = (followRows.results || []).map((row) => Number(row.following_id)).filter(Number.isSafeInteger);
					const reacted = [...new Set((reactedRows.results || []).map((row) => Number(row.post_id)).filter(Number.isSafeInteger))];
					const dislikedPostIds = [];
					const dislikedAuthorsSet = new Set();
					const dislikedAuthorCounts = {};
					const negativeTagCounts = {};
					for (const row of feedbackRows.results || []) {
						dislikedPostIds.push(Number(row.post_id));
						const authorId = Number(row.author_id);
						if (Number.isSafeInteger(authorId)) {
							dislikedAuthorsSet.add(authorId);
							dislikedAuthorCounts[authorId] = (dislikedAuthorCounts[authorId] || 0) + 1;
						}
						for (const tag of normalizePostTags(row.tags)) {
							negativeTagCounts[tag] = (negativeTagCounts[tag] || 0) + 1;
						}
					}
					const extendedFollows = (extendedRows.results || []).map((row) => Number(row.user_id)).filter(Number.isSafeInteger);
					let blockedAuthors = [];
					const parsedBlock = parseJsonSafe(userRow?.block, []);
					if (Array.isArray(parsedBlock)) blockedAuthors = parsedBlock.map(Number).filter(Number.isSafeInteger);
					const mutedAuthors = (muteRows.results || []).map((row) => Number(row.muted_user_id)).filter(Number.isSafeInteger);
					return json({
						affinities,
						genreAffinities,
						follows,
						extendedFollows,
						reacted,
						dislikedPostIds,
						dislikedAuthors: [...dislikedAuthorsSet],
						dislikedAuthorCounts,
						negativeTagCounts,
						blockedAuthors,
						mutedAuthors,
					});
				}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/post-ids$/)) {
				const userId = Number(pathname.split('/')[2]);
				if (!isUserId(userId)) return badRequest('Invalid user ID');
				const rawViewerId = url.searchParams.get('viewerId');
				const viewerId = rawViewerId == null ? null : Number(rawViewerId);
				if (viewerId != null && (!Number.isSafeInteger(viewerId) || viewerId <= 0)) return badRequest('Invalid viewer ID');
				const order = ['oldest','recommended'].includes(url.searchParams.get('order')) ? url.searchParams.get('order') : 'latest';
				const orderSql = order === 'oldest' ? 'created_at ASC, id ASC' : order === 'recommended' ? '(COALESCE(like_count,0)*2 + COALESCE(star_count,0)*3 + COALESCE(repost_count,0)*4 + COALESCE(reply_count,0)) DESC, created_at DESC, id DESC' : 'created_at DESC, id DESC';
				const subType = url.searchParams.get('subType') || 'all';
				const includePosts = url.searchParams.get('includePosts') === 'true';
				const limit = Math.min(Number(url.searchParams.get('limit') || 30), 100);
				const decodedCursor = order === 'latest' ? decodePostCursor(url.searchParams.get('cursor')) : null;
				const beforeId = order === 'latest' && Number.isSafeInteger(Number(url.searchParams.get('beforeId'))) && Number(url.searchParams.get('beforeId')) > 0
					? Number(url.searchParams.get('beforeId'))
					: null;
				const offset = (beforeId == null && !decodedCursor) ? Number(url.searchParams.get('offset') || 0) : 0;

				let sql = `SELECT ${includePosts ? '*' : 'id, created_at'} FROM posts WHERE user_id = ? AND group_id IS NULL`;
				const bindings = [userId];
				if (subType === 'posts_only') sql += ' AND reply_to IS NULL';
				if (subType === 'replies_only') sql += ' AND reply_to IS NOT NULL';
				if (decodedCursor) {
					sql += ' AND (created_at < ? OR (created_at = ? AND id < ?))';
					bindings.push(decodedCursor.createdAt, decodedCursor.createdAt, decodedCursor.id);
				} else if (beforeId != null) {
					sql += ' AND id < ?';
					bindings.push(beforeId);
				}
				sql += (decodedCursor || beforeId != null)
					? ` ORDER BY ${orderSql} LIMIT ?`
					: ` ORDER BY ${orderSql} LIMIT ? OFFSET ?`;
				bindings.push(limit + 1);
				if (!decodedCursor && beforeId == null) bindings.push(offset);

				const { results } = await db.prepare(sql).bind(...bindings).all();
				const rows = results || [];
				const ids = rows.slice(0, limit).map((r) => r.id);
				const selectedRows = rows.slice(0, limit);
				const hydratedRows = includePosts
					? await attachInlinePostMetrics(db, selectedRows, viewerId)
					: selectedRows;
				const posts = includePosts ? hydratedRows.map(normalizePostRow) : null;
				const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
				const nextCursor = order === 'latest' && rows.length > limit && lastRow
					? (encodePostCursor(lastRow) || ids[ids.length - 1])
					: null;
				return json({
					ids,
					use_offset_pagination: order !== 'latest',
					...(posts ? { posts } : {}),
					has_more: rows.length > limit,
					next_cursor: nextCursor,
				});
			}

			if (method === 'POST' && ['/posts/search/window', '/posts/search/profile-reactions/window'].includes(pathname)) {
				const options = await request.json();
				const profileWindow = pathname === '/posts/search/profile-reactions/window';
				if (profileWindow !== Boolean(options?.profileReaction)) return badRequest('Invalid search window');
				if (profileWindow) {
					try { orderedWindowUtil.reactionTable(options.profileReaction); }
					catch { return badRequest('Invalid search window'); }
				}
				if (!Number.isInteger(options?.limit) || options.limit < 1 || options.limit > orderedWindowUtil.MAX_WINDOW
					|| ((options.liked || options.bookmarked) && !(Number.isSafeInteger(options.viewerId) && options.viewerId > 0))) {
					return badRequest('Invalid search window');
				}
				// Worker-first upgrades retain the prior ordering for callers without a version.
				const version = options.profileReaction?.order_version;
				if (profileWindow && version != null && version !== orderedWindowUtil.PROFILE_REACTION_ORDER_VERSION) {
					return badRequest('Invalid profile reaction order');
				}
				const legacyProfileOrder = profileWindow && version == null;
				const includePosts = options.includePosts === true && !options.query && !options.filters;
				const { sql, values } = orderedWindowUtil.orderedSearchSql(options, 'sqlite', null, {
					legacyProfileOrder, postColumns: includePosts ? 'p.*' : null,
				});
				const { results } = await db.prepare(sql).bind(...values).all();
				const needsRelated = options.query && !options.filters && options.phase !== 'direct';
				const related = needsRelated ? findRelatedWords(await getWorkerTagRelations(db), options.query) : [];
				const rows = results || [];
				const window = orderedWindowUtil.classifySearchWindow(rows, options, related);
				if (includePosts) window.posts = rows.slice(0, options.limit).map(normalizePostRow);
				return json(profileWindow && !legacyProfileOrder ? { ...window, reaction_order: orderedWindowUtil.PROFILE_REACTION_ORDER_VERSION } : window);
			}

			if (method === 'GET' && pathname === '/posts/search/ids') {
				const q = url.searchParams.get('q') || '';
				const includePosts = url.searchParams.get('includePosts') === 'true';
				const viewerIdParam = url.searchParams.get('viewerId');
				const viewerId = viewerIdParam !== null && Number.isSafeInteger(Number(viewerIdParam))
					? Number(viewerIdParam)
					: null;
				const limit = Math.min(Number(url.searchParams.get('limit') || 30), 100);
				const decodedCursor = decodePostCursor(url.searchParams.get('cursor'));
				const beforeId = Number.isSafeInteger(Number(url.searchParams.get('beforeId'))) && Number(url.searchParams.get('beforeId')) > 0
					? Number(url.searchParams.get('beforeId'))
					: null;
				const offset = (beforeId == null && !decodedCursor) ? Number(url.searchParams.get('offset') || 0) : 0;
				const searchFilters = url.searchParams.get('searchFilters');
				if (searchFilters) {
					const rows = await searchAdvancedPosts(db, {
						source: 'posts p', conditions: ['p.group_id IS NULL'], values: [],
						filters: JSON.parse(searchFilters), cursor: decodedCursor, beforeId, offset, limit,
					});
					const selected = rows.slice(0, limit);
					const posts = includePosts ? (await attachInlinePostMetrics(db, selected, viewerId)).map(normalizePostRow) : null;
					return json({
						ids: selected.map(row => row.id), ...(posts ? { posts } : {}),
						has_more: rows.length > limit,
						next_cursor: rows.length > limit && selected.length ? encodePostCursor(selected.at(-1)) : null,
					});
				}
				if (!q.trim()) return json({ ids: [], has_more: false, next_cursor: null });

				// 単純検索。照合対象は表示本文とタグだけ。関連語の一致は後ろの段に置く。
				const relations = await getWorkerTagRelations(db);
				const relatedWords = findRelatedWords(relations, q);
				const cursorTier = decodedCursor && Number.isInteger(decodedCursor.position) ? decodedCursor.position : null;
				const tiered = relatedWords.length > 0 || cursorTier != null;
				const matched = [];
				const matchedTiers = [];
				if (tiered) {
					const fetchLimit = Math.max(600, (offset + limit) * 5);
					const { results } = await db.prepare(
						'SELECT id, content, tags, created_at FROM posts WHERE group_id IS NULL ORDER BY created_at DESC, id DESC LIMIT ?'
					).bind(fetchLimit).all();
					const cursorTime = decodedCursor ? new Date(decodedCursor.createdAt).getTime() : null;
					const effectiveCursorTier = cursorTier != null ? cursorTier : 0;
					const tier0 = [];
					const tier1 = [];
					for (const row of results || []) {
						if (beforeId != null && Number(row.id) >= beforeId) continue;
						const viewText = extractViewContent(row.content || '').toLowerCase();
						const tags = normalizePostTags(row.tags);
						let tier = -1;
						if (isFuzzyMatch(viewText, q, 0.8) || tags.some((tag) => isFuzzyMatch(String(tag), q, 0.8))) {
							tier = 0;
						} else if (relatedWords.some((word) => viewText.includes(word) || tags.some((tag) => String(tag).toLowerCase().includes(word)))) {
							tier = 1;
						}
						if (tier < 0) continue;
						if (decodedCursor) {
							if (tier < effectiveCursorTier) continue;
							if (tier === effectiveCursorTier) {
								const rowTime = new Date(row.created_at || 0).getTime();
								if (rowTime > cursorTime || (rowTime === cursorTime && Number(row.id) >= decodedCursor.id)) continue;
							}
						}
						(tier === 0 ? tier0 : tier1).push(row);
					}
					for (const row of tier0) { matched.push(row); matchedTiers.push(0); }
					for (const row of tier1) { matched.push(row); matchedTiers.push(1); }
				} else {
					const fetchLimit = Math.max(200, (offset + limit) * 3);
					const { results } = decodedCursor
						? await db.prepare(
							'SELECT id, content, tags, created_at FROM posts WHERE group_id IS NULL AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?'
						).bind(decodedCursor.createdAt, decodedCursor.createdAt, decodedCursor.id, fetchLimit).all()
						: (beforeId != null
							? await db.prepare(
								'SELECT id, content, tags, created_at FROM posts WHERE group_id IS NULL AND id < ? ORDER BY created_at DESC, id DESC LIMIT ?'
							).bind(beforeId, fetchLimit).all()
							: await db.prepare(
								'SELECT id, content, tags, created_at FROM posts WHERE group_id IS NULL ORDER BY created_at DESC, id DESC LIMIT ?'
							).bind(fetchLimit).all());
					for (const row of results || []) {
						const viewText = extractViewContent(row.content || '').toLowerCase();
						const tags = normalizePostTags(row.tags);
						if (
							isFuzzyMatch(viewText, q, 0.8) ||
							tags.some((tag) => isFuzzyMatch(String(tag), q, 0.8))
						) {
							matched.push(row);
							matchedTiers.push(0);
						}
					}
				}

				const matchedSlice = matched.slice(offset, offset + limit);
				const ids = matchedSlice.map((r) => r.id);
				let posts = null;
				if (includePosts && ids.length > 0) {
					const placeholders = ids.map(() => '?').join(', ');
					const postRows = await db.prepare(`SELECT * FROM posts WHERE id IN (${placeholders})`).bind(...ids).all();
					const hydratedRows = await attachInlinePostMetrics(db, postRows.results || [], viewerId);
					const postMap = new Map(hydratedRows.map((row) => [Number(row.id), row]));
					posts = ids.map((id) => postMap.get(Number(id))).filter(Boolean).map(normalizePostRow);
				}
				const lastMatched = matchedSlice.length > 0 ? matchedSlice[matchedSlice.length - 1] : null;
				const lastTier = matchedSlice.length > 0 ? matchedTiers[offset + matchedSlice.length - 1] : null;
				const nextCursor = matched.length > offset + limit && lastMatched
					? (encodePostCursor(lastMatched, tiered ? lastTier : null) || ids[ids.length - 1])
					: null;
				const tiers = {};
				if (tiered) matchedSlice.forEach((row, i) => { tiers[Number(row.id)] = matchedTiers[offset + i]; });
				return json({
					ids,
					...(tiered ? { tiers } : {}),
					...(posts ? { posts } : {}),
					has_more: matched.length > offset + limit,
					next_cursor: nextCursor,
				});
			}

			if (method === 'GET' && pathname === '/posts/search') {
				const q = url.searchParams.get('q') || '';
				const limit = Math.min(Number(url.searchParams.get('limit') || 20), 100);
				if (!q.trim()) return json([]);

				// 照合対象は表示本文とタグだけ。関連語の一致は後ろに置く。
				const relations = await getWorkerTagRelations(db);
				const relatedWords = findRelatedWords(relations, q);
				const fetchLimit = Math.max(200, limit * 3);
				const { results } = await db.prepare(
					'SELECT * FROM posts WHERE group_id IS NULL ORDER BY created_at DESC, id DESC LIMIT ?'
				).bind(fetchLimit).all();

				const tier0 = [];
				const tier1 = [];
				for (const row of results || []) {
					const viewText = extractViewContent(row.content || '').toLowerCase();
					const tags = normalizePostTags(row.tags);
					if (
						isFuzzyMatch(viewText, q, 0.8) ||
						tags.some((tag) => isFuzzyMatch(String(tag), q, 0.8))
					) {
						tier0.push(normalizePostRow(row));
					} else if (relatedWords.length > 0
						&& relatedWords.some((word) => viewText.includes(word) || tags.some((tag) => String(tag).toLowerCase().includes(word)))) {
						tier1.push(normalizePostRow(row));
					}
				}

				return json([...tier0, ...tier1].slice(0, limit));
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/reply-ids$/)) {
				const parentPostId = Number(pathname.split('/')[2]);
				const limit = Math.min(Number(url.searchParams.get('limit') || 50), 100);
				const popular = url.searchParams.get('order') === 'popular';
				const related = url.searchParams.get('order') === 'related';
				const decodedCursor = (popular || related) ? null : decodePostCursor(url.searchParams.get('cursor'));
				const offset = !decodedCursor ? Number(url.searchParams.get('offset') || 0) : 0;

				if (related) {
					// 関連順は、対象ポストとの共通タグ・ジャンルによる関係性と平均関与ユーザー数のバランスで並べる。
					const targetRow = await db.prepare('SELECT tags, genres FROM posts WHERE id = ? LIMIT 1').bind(parentPostId).first();
					const targetTagsJson = JSON.stringify(targetRow ? normalizePostTags(targetRow.tags) : []);
					const targetGenreIdsJson = JSON.stringify(targetRow ? normalizePostGenres(targetRow.genres).map((genre) => genre.id) : []);
					const { results } = await db.prepare(
						`SELECT p.id, p.created_at,
							(SELECT COUNT(*) FROM json_each(p.tags) AS t WHERE t.value IN (SELECT value FROM json_each(?))) AS shared_tags,
							(SELECT COUNT(*) FROM json_each(p.genres) AS g WHERE json_extract(g.value, '$.id') IN (SELECT value FROM json_each(?))) AS shared_genres
						FROM posts p
						WHERE p.reply_to = ?
						ORDER BY ((shared_tags * 2 + shared_genres) * 2
							+ (p.impression_view_count + p.impression_reaction_count + p.impression_detail_count) / 3.0) DESC,
							p.created_at DESC, p.id DESC
						LIMIT ? OFFSET ?`
					).bind(targetTagsJson, targetGenreIdsJson, parentPostId, limit + 1, offset).all();
					const rows = results || [];
					const selectedRows = rows.slice(0, limit);
					return json({
						ids: selectedRows.map((r) => r.id),
						has_more: rows.length > limit,
						next_cursor: null,
					});
				}

				if (popular) {
					// 平均関与ユーザー数は posts の関与カウンタの合計 / 3 と単調なので、合計の降順で並べる。
					const { results } = await db.prepare(
						`SELECT id, created_at FROM posts WHERE reply_to = ?
						 ORDER BY (posts.impression_view_count + posts.impression_reaction_count + posts.impression_detail_count) / 3.0 DESC, created_at DESC, id DESC
						 LIMIT ? OFFSET ?`
					).bind(parentPostId, limit + 1, offset).all();
					const rows = results || [];
					const selectedRows = rows.slice(0, limit);
					return json({
						ids: selectedRows.map((r) => r.id),
						has_more: rows.length > limit,
						next_cursor: null,
					});
				}

				const { results } = decodedCursor
					? await db.prepare(
						'SELECT id, created_at FROM posts WHERE reply_to = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?'
					).bind(parentPostId, decodedCursor.createdAt, decodedCursor.createdAt, decodedCursor.id, limit + 1).all()
					: await db.prepare(
						'SELECT id, created_at FROM posts WHERE reply_to = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?'
					).bind(parentPostId, limit + 1, offset).all();

				const rows = results || [];
				const selectedRows = rows.slice(0, limit);
				const ids = selectedRows.map((r) => r.id);
				const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
				const nextCursor = rows.length > limit && lastRow
					? (encodePostCursor(lastRow) || ids[ids.length - 1])
					: null;
				return json({
					ids,
					has_more: rows.length > limit,
					next_cursor: nextCursor,
				});
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/thread-reply-ids$/)) {
				const parentPostId = Number(pathname.split('/')[2]);
				const limit = Math.min(Number(url.searchParams.get('limit') || 50), 500);
				const offset = Number(url.searchParams.get('offset') || 0);

				const { results } = await db.prepare(
					`WITH RECURSIVE reply_tree(id, reply_to, path) AS (
						SELECT id, reply_to, CAST(id AS TEXT) FROM posts WHERE reply_to = ?
						UNION ALL
						SELECT p.id, p.reply_to, rt.path || ',' || CAST(p.id AS TEXT) FROM posts p
						JOIN reply_tree rt ON p.reply_to = rt.id
						WHERE instr(',' || rt.path || ',', ',' || CAST(p.id AS TEXT) || ',') = 0
					)
					SELECT id FROM reply_tree LIMIT ? OFFSET ?`
				).bind(parentPostId, limit + 1, offset).all();

				const rows = results || [];
				return json({
					ids: rows.slice(0, limit).map((r) => r.id),
					has_more: rows.length > limit,
				});
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/detail$/)) {
				const postId = Number(pathname.split('/')[2]);
				const currentUserId = url.searchParams.get('currentUserId') ? Number(url.searchParams.get('currentUserId')) : null;
				const viewerId = currentUserId ? currentUserId : null;

				// 詳細画面で必要な関連情報を単一クエリへ集約し、WorkerとD1間の逐次往復をなくす。
				const detail = await db.prepare(
					`SELECT p.*,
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
						COALESCE((SELECT COUNT(*) FROM likes WHERE post_id = p.id), 0) AS like_count,
						COALESCE((SELECT COUNT(*) FROM stars WHERE post_id = p.id), 0) AS star_count,
						EXISTS(SELECT 1 FROM likes WHERE user_id = ? AND post_id = p.id) AS liked_by_me,
						EXISTS(SELECT 1 FROM stars WHERE user_id = ? AND post_id = p.id) AS starred_by_me,
						parent.id AS parent_id,
						parent.content AS parent_content,
						parent_author.id AS parent_author_id,
						parent_author.name AS parent_author_name
					 FROM posts p
					 LEFT JOIN users author ON author.id = p.user_id
					 LEFT JOIN posts parent ON parent.id = p.reply_to
					 LEFT JOIN users parent_author ON parent_author.id = parent.user_id
					 WHERE p.id = ?`
				).bind(viewerId, viewerId, postId).first();
				if (!detail) return json(null);

				const parentPost = detail.parent_id == null
					? null
					: {
						id: detail.parent_id,
						content: detail.parent_content ? String(detail.parent_content).substring(0, 100) : '',
						author: detail.parent_author_id == null
							? null
							: { id: detail.parent_author_id, name: detail.parent_author_name || '' },
					};

				const normalized = normalizePostRow(detail);
				return json({
					...normalized,
					author: normalized.author,
					like_count: Number(detail.like_count || 0),
					star_count: Number(detail.star_count || 0),
					liked_by_me: Boolean(detail.liked_by_me),
					starred_by_me: Boolean(detail.starred_by_me),
					parent_post: parentPost,
				});
			}

			if (method === 'GET' && pathname === '/posts/trending') {
				const limit = Math.min(Number(url.searchParams.get('limit') || 20), 100);
				const { results } = await db.prepare(
					`SELECT p.*,
					   (COALESCE(p.like_count, 0) +
					    COALESCE(p.star_count, 0) * 2 +
					    COALESCE(p.repost_count, 0) * 3) as score
					 FROM posts p
					 WHERE p.group_id IS NULL AND p.reply_to IS NULL
					   AND p.created_at >= datetime('now', '-3 days')
					 ORDER BY score DESC, p.created_at DESC
					 LIMIT ?`
				).bind(limit).all();
				return json((results || []).map(normalizePostRow));
			}

			if (method === 'GET' && pathname === '/posts/trending-hashtags') {
				const limit = Math.min(Number(url.searchParams.get('limit') || 10), 50);
				const type = String(url.searchParams.get('type') || '').trim().toLowerCase();
				const isSummary = url.searchParams.get('summary') === 'true' || url.searchParams.get('detailed') === 'true';
				const { results } = await db.prepare(
					`SELECT user_id, content, tags FROM posts
					 WHERE group_id IS NULL
					   AND ${PUBLIC_POST_OPTIONS}
					   AND COALESCE(lock, 0) = 0
					   AND COALESCE(mask, 0) = 0
					   AND scheduled_at IS NULL
					   AND NOT EXISTS (
						 SELECT 1 FROM users
						 WHERE users.id = posts.user_id
						   AND (COALESCE(users.shadow, 0) != 0
							 OR COALESCE(CASE WHEN json_valid(users.settings) THEN json_extract(users.settings, '$.lock') END, 0) NOT IN (0, 'false'))
					   )
					   AND created_at >= datetime('now', '-3 days')
					 ORDER BY created_at DESC LIMIT 500`
				).all();
				const hashtagUsers = new Map();
				const hashtagForms = new Map();
				const tagUsers = new Map();
				const wordUsers = new Map();

				for (const row of results || []) {
					const userId = row.user_id || 'anonymous';
					const content = extractViewContent(row.content || '');
					const hashtagMatches = content.match(/(?:#|＃)([\p{L}\p{N}_-]{1,48})/gu) || [];
					const postHashtagForms = new Map();
					for (const match of hashtagMatches) {
						const rawTag = match.replace(/^[#＃]/, '');
						if (rawTag.length <= 2) continue;
						// 数字だけの # はユーザーIDへのメンションなので、ハッシュタグにしない。
						if (/^\d+$/.test(rawTag)) continue;
						const lowerTag = rawTag.toLowerCase();
						if (!postHashtagForms.has(lowerTag)) postHashtagForms.set(lowerTag, rawTag);
					}
					const postHashtags = new Set(postHashtagForms.keys());

					for (const tag of postHashtags) {
						const fullTag = `#${tag}`;
						if (!hashtagUsers.has(fullTag)) hashtagUsers.set(fullTag, new Set());
						hashtagUsers.get(fullTag).add(userId);
						if (!hashtagForms.has(fullTag)) hashtagForms.set(fullTag, new Map());
						const forms = hashtagForms.get(fullTag);
						const form = `#${postHashtagForms.get(tag)}`;
						forms.set(form, (forms.get(form) || 0) + 1);
					}

					const tags = normalizePostTags(row.tags);
					const postWords = new Set(
						tags
							.map((rawTag) => String(rawTag || '').trim().toLowerCase().replace(/^[#＃]/, ''))
							.filter((tag) => tag.length > 2 && !postHashtags.has(tag))
					);

					for (const word of postWords) {
						if (!wordUsers.has(word)) wordUsers.set(word, new Set());
						wordUsers.get(word).add(userId);
					}

					// tags: 「単語より1段階広い範囲」
					const sanitizedContent = content
						.replace(/https?:\/\/[^\s]+/giu, ' ')
						.replace(/@[\p{L}\p{N}_-]+/giu, ' ')
						.replace(/[#＃][\p{L}\p{N}_-]+/gu, ' ');
					const phraseMatches = sanitizedContent.match(/([\p{Script=Han}\p{Script=Katakana}a-zA-Z0-9_-]{2,10}(?:の[\p{Script=Han}\p{Script=Katakana}a-zA-Z0-9_-]{2,10}|[\p{Script=Han}\p{Script=Katakana}a-zA-Z0-9_-]{2,10}))/gu) || [];
					const postCompoundTags = new Set(
						phraseMatches
							.map((p) => p.trim().toLowerCase().replace(/^[#＃]/, ''))
							.filter((tag) => tag.length >= 3 && tag.length <= 30 && !postHashtags.has(tag) && !postWords.has(tag))
					);

					for (const tag of postCompoundTags) {
						if (!tagUsers.has(tag)) tagUsers.set(tag, new Set());
						tagUsers.get(tag).add(userId);
					}
				}

				const calculateTagSimilarity = (str1, str2) => {
					const s1 = String(str1 || '').trim().toLowerCase().replace(/^[#＃]/, '');
					const s2 = String(str2 || '').trim().toLowerCase().replace(/^[#＃]/, '');
					if (s1 === s2) return 1.0;
					if (!s1 || !s2) return 0.0;

					const len1 = s1.length;
					const len2 = s2.length;
					const maxLen = Math.max(len1, len2);
					const minLen = Math.min(len1, len2);

					const isSubstring = s1.includes(s2) || s2.includes(s1);
					const substringSim = isSubstring ? minLen / maxLen : 0;

					const d = Array.from({ length: len1 + 1 }, () => new Array(len2 + 1).fill(0));
					for (let i = 0; i <= len1; i++) d[i][0] = i;
					for (let j = 0; j <= len2; j++) d[0][j] = j;
					for (let i = 1; i <= len1; i++) {
						for (let j = 1; j <= len2; j++) {
							const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
							d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
						}
					}
					const levSim = 1 - d[len1][len2] / maxLen;

					let diceSim = 0;
					if (len1 >= 2 && len2 >= 2) {
						const bg1 = new Map();
						for (let i = 0; i < len1 - 1; i++) {
							const bg = s1.slice(i, i + 2);
							bg1.set(bg, (bg1.get(bg) || 0) + 1);
						}
						const bg2 = new Map();
						for (let i = 0; i < len2 - 1; i++) {
							const bg = s2.slice(i, i + 2);
							bg2.set(bg, (bg2.get(bg) || 0) + 1);
						}
						let intersection = 0;
						for (const [bg, count1] of bg1.entries()) {
							if (bg2.has(bg)) intersection += Math.min(count1, bg2.get(bg));
						}
						diceSim = (2 * intersection) / ((len1 - 1) + (len2 - 1));
					}

					return Math.max(substringSim, levSim, diceSim);
				};

				const mapToMergedSortedList = (userMap, threshold = 0.75, displayNames = null) => {
					const sorted = Array.from(userMap.entries())
						.sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0], 'ja'));

					const clusters = [];
					for (const [tag, users] of sorted) {
						let merged = false;
						for (const cluster of clusters) {
							const isBothHashtags = cluster.representative.startsWith('#') && tag.startsWith('#');
							const isBothNonHashtags = !cluster.representative.startsWith('#') && !tag.startsWith('#');
							if (isBothHashtags || isBothNonHashtags) {
								const sim = calculateTagSimilarity(cluster.representative, tag);
								if (sim > threshold) {
									for (const u of users) cluster.users.add(u);
									merged = true;
									break;
								}
							}
						}
						if (!merged) {
							clusters.push({ representative: tag, users: new Set(users) });
						}
					}

					return clusters
						.sort((a, b) => b.users.size - a.users.size || a.representative.localeCompare(b.representative, 'ja'))
						.slice(0, limit)
						.map((c) => ({ tag_name: displayNames?.get(c.representative) || c.representative, occurrence_count: c.users.size }));
				};

				const hashtagDisplayNames = new Map();
				for (const [fullTag, forms] of hashtagForms) {
					let bestForm = null;
					let bestCount = -1;
					for (const [form, count] of forms) {
						if (count > bestCount) { bestForm = form; bestCount = count; }
					}
					if (bestForm) hashtagDisplayNames.set(fullTag, bestForm);
				}

				const hashtagsList = mapToMergedSortedList(hashtagUsers, 0.75, hashtagDisplayNames);
				const wordsList = mapToMergedSortedList(wordUsers);
				const tagsList = mapToMergedSortedList(tagUsers);

				if (type === 'hashtags') return json(hashtagsList);
				if (type === 'words') return json(wordsList);
				if (type === 'tags') return json(tagsList.length > 0 ? tagsList : wordsList);

				const mergedUsers = new Map();
				for (const [k, set] of hashtagUsers) {
					if (!mergedUsers.has(k)) mergedUsers.set(k, new Set());
					for (const u of set) mergedUsers.get(k).add(u);
				}
				for (const [k, set] of wordUsers) {
					if (!mergedUsers.has(k)) mergedUsers.set(k, new Set());
					for (const u of set) mergedUsers.get(k).add(u);
				}
				for (const [k, set] of tagUsers) {
					if (!mergedUsers.has(k)) mergedUsers.set(k, new Set());
					for (const u of set) mergedUsers.get(k).add(u);
				}
				const trendsList = mapToMergedSortedList(mergedUsers, 0.75, hashtagDisplayNames);

				if (isSummary) {
					return json({
						trends: trendsList,
						hashtags: hashtagsList,
						tags: tagsList.length > 0 ? tagsList : wordsList,
						words: wordsList,
					});
				}

				return json(trendsList);
			}

			if (method === 'GET' && pathname === '/posts/hashtags/search') {
				const query = isHashtagQuery(String(url.searchParams.get('q') || ''));
				const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 10), 20));
				const viewerId = Number(url.searchParams.get('viewerId') || 0);
				if (!query) return json({ hashtags: [] });
				// Postgres の searchHashtags と同じ窓・同じ除外条件。
				// ブロック関係のある著者の投稿は数えない。
				const blockClauses = viewerId > 0 ? `
				   AND NOT EXISTS (
					 SELECT 1 FROM users vu, json_each(vu.block)
					 WHERE vu.id = ? AND (json_each.value = posts.user_id OR json_each.value = CAST(posts.user_id AS TEXT))
				   )
				   AND NOT EXISTS (
					 SELECT 1 FROM users au, json_each(au.block)
					 WHERE au.id = posts.user_id AND (json_each.value = ? OR json_each.value = CAST(? AS TEXT))
				   )` : '';
				const params = viewerId > 0 ? [viewerId, viewerId, String(viewerId)] : [];
				const { results } = await db.prepare(
					`SELECT user_id,
						CASE WHEN view_content IS NOT NULL AND view_content <> ''
						THEN view_content ELSE content END AS body,
						(view_content IS NULL OR view_content = '') AS needs_extract
					 FROM posts
					 WHERE group_id IS NULL
					   AND ${PUBLIC_POST_OPTIONS}
					   AND COALESCE(lock, 0) = 0
					   AND COALESCE(mask, 0) = 0
					   AND scheduled_at IS NULL
					   AND NOT EXISTS (
						 SELECT 1 FROM users
						 WHERE users.id = posts.user_id
						   AND (COALESCE(users.shadow, 0) != 0
							 OR COALESCE(CASE WHEN json_valid(users.settings) THEN json_extract(users.settings, '$.lock') END, 0) NOT IN (0, 'false'))
					   )${blockClauses}
					   AND created_at >= datetime('now', '-30 days')
					 ORDER BY created_at DESC LIMIT 2000`
				).bind(...params).all();
				const hashtags = searchHashtagsInRows((results || []).map((row) => ({
					userId: row.user_id || 'anonymous',
					content: row.needs_extract ? extractViewContent(row.body || '') : row.body,
				})), query, limit);
				return json({ hashtags });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/posts\/count$/)) {
				const userId = Number(pathname.split('/')[2]);
				const row = await db.prepare('SELECT COUNT(*) as count FROM posts WHERE user_id = ?').bind(userId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/media\/count$/)) {
				const userId = Number(pathname.split('/')[2]);
				const row = await db.prepare(
					`SELECT COUNT(*) AS count FROM posts
					 WHERE user_id = ?
					   AND json_valid(attachments)
					   AND json_type(attachments) = 'array'
					   AND EXISTS (
							SELECT 1 FROM json_each(CASE WHEN json_valid(attachments) = 1 THEN attachments ELSE '[]' END) AS attachment
							WHERE COALESCE(json_extract(attachment.value, '$.type'), 'file') IN ('image', 'video')
					   )`
				).bind(userId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/media$/)) {
				const userId = Number(pathname.split('/')[2]);
				const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 15), 1), 100);
				const decodedCursor = decodePostCursor(url.searchParams.get('cursor'));
				const offset = !decodedCursor ? Math.max(Number(url.searchParams.get('offset') || 0), 0) : 0;
				const type = url.searchParams.get('type');

				const clauses = [
					'p.user_id = ?',
					'json_valid(p.attachments)',
					"json_type(p.attachments) = 'array'",
				];
				const values = [userId];
				if (type && (type === 'image' || type === 'video')) {
					clauses.push("COALESCE(json_extract(attachment.value, '$.type'), 'file') = ?");
					values.push(type);
				} else {
					clauses.push("COALESCE(json_extract(attachment.value, '$.type'), 'file') IN ('image', 'video')");
				}
				if (decodedCursor) {
					if (decodedCursor.position != null) {
						clauses.push('(p.created_at < ? OR (p.created_at = ? AND p.id < ?) OR (p.created_at = ? AND p.id = ? AND CAST(attachment.key AS INTEGER) >= ?))');
						values.push(decodedCursor.createdAt, decodedCursor.createdAt, decodedCursor.id, decodedCursor.createdAt, decodedCursor.id, decodedCursor.position);
					} else {
						clauses.push('(p.created_at < ? OR (p.created_at = ? AND p.id < ?))');
						values.push(decodedCursor.createdAt, decodedCursor.createdAt, decodedCursor.id);
					}
				}

				values.push(limit + 1);
				let offsetSql = '';
				if (!decodedCursor) {
					values.push(offset);
					offsetSql = ' OFFSET ?';
				}

				const { results } = await db.prepare(
					`SELECT p.id AS post_id,
						p.created_at,
						CAST(attachment.key AS INTEGER) AS position,
						COALESCE(json_extract(attachment.value, '$.key'), json_extract(attachment.value, '$.id')) AS file_id,
						COALESCE(json_extract(attachment.value, '$.type'), 'file') AS file_type
					 FROM posts p
					 CROSS JOIN json_each(p.attachments) AS attachment
					 WHERE ${clauses.join(' AND ')}
					 ORDER BY p.created_at DESC, p.id DESC, CAST(attachment.key AS INTEGER) ASC
					 LIMIT ?${offsetSql}`
				).bind(...values).all();

				const rows = results || [];
				const selectedRows = rows.slice(0, limit);
				const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
				const nextCursor = rows.length > limit && lastRow
					? encodePostCursor({ createdAt: lastRow.created_at, id: lastRow.post_id, position: lastRow.position + 1 })
					: null;

				return json(selectedRows.map((row) => ({
					post_id: Number(row.post_id),
					file_id: row.file_id,
					file_type: row.file_type || 'file',
					type: row.file_type || 'file',
				})), 200, nextCursor ? { 'X-Next-Cursor': nextCursor } : {});
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/replies\/count$/)) {
				const postId = Number(pathname.split('/')[2]);
				const row = await db.prepare('SELECT COUNT(*) as count FROM posts WHERE reply_to = ? AND scheduled_at IS NULL').bind(postId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)$/)) {
				const postId = Number(pathname.split('/')[2]);
				const row = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(postId).first();
				return json(normalizePostRow(row));
			}

			if (method === 'POST' && pathname.match(/^\/posts\/(\d+)\/like$/)) {
				const postId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId);

				const existing = await db.prepare('SELECT created_at FROM likes WHERE user_id = ? AND post_id = ?').bind(userId, postId).first();
				if (existing) {
					await db.prepare('DELETE FROM likes WHERE user_id = ? AND post_id = ?').bind(userId, postId).run();
					if (existing.created_at != null) {
						await adjustUserKeywordAffinities(db, userId, postId, -1);
						await adjustUserGenreAffinities(db, userId, postId, -1);
					}
				} else {
					const now = new Date().toISOString();
					await db.prepare('INSERT INTO likes (user_id, post_id, created_at) VALUES (?, ?, ?)').bind(userId, postId, now).run();
					await adjustUserKeywordAffinities(db, userId, postId, 1);
					await adjustUserGenreAffinities(db, userId, postId, 1);
				}
				const countRow = await db.prepare('SELECT COUNT(*) as count FROM likes WHERE post_id = ?').bind(postId).first();
				return json({ liked: !existing, count: Number(countRow?.count || 0) });
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/likes\/count$/)) {
				const postId = Number(pathname.split('/')[2]);
				const row = await db.prepare('SELECT COUNT(*) as count FROM likes WHERE post_id = ?').bind(postId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/likes\/check$/)) {
				const postId = Number(pathname.split('/')[2]);
				const userId = Number(url.searchParams.get('userId'));
				const row = await db.prepare('SELECT 1 FROM likes WHERE user_id = ? AND post_id = ?').bind(userId, postId).first();
				return json({ liked: Boolean(row) });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/likes\/ids$/)) {
				const userId = Number(pathname.split('/')[2]);
				const rawLimit = Number(url.searchParams.get('limit'));
				const paged = Number.isSafeInteger(rawLimit) && rawLimit > 0;
				const rawOffset = Number(url.searchParams.get('offset'));
				const offset = Number.isSafeInteger(rawOffset) && rawOffset > 0 ? rawOffset : 0;
				const { results } = paged
					? await db.prepare('SELECT post_id FROM likes WHERE user_id = ? ORDER BY created_at DESC NULLS LAST, post_id ASC LIMIT ? OFFSET ?').bind(userId, rawLimit, offset).all()
					: await db.prepare('SELECT post_id FROM likes WHERE user_id = ? ORDER BY created_at DESC NULLS LAST, post_id ASC').bind(userId).all();
				return json((results || []).map((r) => r.post_id));
			}

			if (method === 'POST' && pathname.match(/^\/posts\/(\d+)\/star$/)) {
				const postId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId);

				const existing = await db.prepare('SELECT created_at FROM stars WHERE user_id = ? AND post_id = ?').bind(userId, postId).first();
				if (existing) {
					await db.prepare('DELETE FROM stars WHERE user_id = ? AND post_id = ?').bind(userId, postId).run();
					if (existing.created_at != null) {
						await adjustUserKeywordAffinities(db, userId, postId, -3);
						await adjustUserGenreAffinities(db, userId, postId, -3);
					}
				} else {
					const now = new Date().toISOString();
					await db.prepare('INSERT INTO stars (user_id, post_id, created_at) VALUES (?, ?, ?)').bind(userId, postId, now).run();
					await adjustUserKeywordAffinities(db, userId, postId, 3);
					await adjustUserGenreAffinities(db, userId, postId, 3);
				}
				const countRow = await db.prepare('SELECT COUNT(*) as count FROM stars WHERE post_id = ?').bind(postId).first();
				return json({ starred: !existing, count: Number(countRow?.count || 0) });
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/stars\/count$/)) {
				const postId = Number(pathname.split('/')[2]);
				const row = await db.prepare('SELECT COUNT(*) as count FROM stars WHERE post_id = ?').bind(postId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/stars\/check$/)) {
				const postId = Number(pathname.split('/')[2]);
				const userId = Number(url.searchParams.get('userId'));
				const row = await db.prepare('SELECT 1 FROM stars WHERE user_id = ? AND post_id = ?').bind(userId, postId).first();
				return json({ starred: Boolean(row) });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/stars\/ids$/)) {
				const userId = Number(pathname.split('/')[2]);
				const rawLimit = Number(url.searchParams.get('limit'));
				const paged = Number.isSafeInteger(rawLimit) && rawLimit > 0;
				const rawOffset = Number(url.searchParams.get('offset'));
				const offset = Number.isSafeInteger(rawOffset) && rawOffset > 0 ? rawOffset : 0;
				const { results } = paged
					? await db.prepare('SELECT post_id FROM stars WHERE user_id = ? ORDER BY created_at DESC NULLS LAST, post_id ASC LIMIT ? OFFSET ?').bind(userId, rawLimit, offset).all()
					: await db.prepare('SELECT post_id FROM stars WHERE user_id = ? ORDER BY created_at DESC NULLS LAST, post_id ASC').bind(userId).all();
				return json((results || []).map((r) => r.post_id));
			}

			if (method === 'POST' && pathname.match(/^\/posts\/(\d+)\/pin$/)) {
				const postId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId);

				const post = await db.prepare('SELECT user_id FROM posts WHERE id = ?').bind(postId).first();
				if (!post || Number(post.user_id) !== userId) {
					return badRequest('Cannot pin a post you do not own');
				}

				const existing = await db.prepare('SELECT 1 FROM pinned_posts WHERE user_id = ? AND post_id = ?').bind(userId, postId).first();
				if (existing) {
					await db.prepare('DELETE FROM pinned_posts WHERE user_id = ? AND post_id = ?').bind(userId, postId).run();
					return json({ pinned: false });
				}
				const now = new Date().toISOString();
				await db.prepare('INSERT INTO pinned_posts (user_id, post_id, created_at) VALUES (?, ?, ?)').bind(userId, postId, now).run();
				return json({ pinned: true });
			}

			if (method === 'POST' && pathname.match(/^\/posts\/(\d+)\/dislike$/)) {
				const postId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId);
				const post = await db.prepare('SELECT id FROM posts WHERE id = ?').bind(postId).first();
				if (!post) return json({ success: false });
				// 低評価の記録自体を一度だけの印にし、繰り返しで親和度を下げ続けない。
				const claimed = await db.prepare(
					`INSERT INTO post_feedback (user_id, post_id, kind, created_at)
					 VALUES (?, ?, 'not_interested', ?)
					 ON CONFLICT(user_id, post_id, kind) DO NOTHING`,
				).bind(userId, postId, new Date().toISOString()).run();
				if (Number(claimed?.meta?.changes || 0) > 0) {
					await adjustUserKeywordAffinities(db, userId, postId, -15);
					await adjustUserGenreAffinities(db, userId, postId, -15);
				}
				return json({ success: true });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/pinned$/)) {
				const userId = Number(pathname.split('/')[2]);
				const { results } = await db.prepare(
					`SELECT p.* FROM posts p JOIN pinned_posts pp ON pp.post_id = p.id
					 WHERE pp.user_id = ? ORDER BY pp.created_at DESC`
				).bind(userId).all();
				return json((results || []).map(normalizePostRow));
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/pinned\/id$/)) {
				const userId = Number(pathname.split('/')[2]);
				const row = await db.prepare('SELECT post_id FROM pinned_posts WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').bind(userId).first();
				return json({ postId: row?.post_id || null });
			}

			if (method === 'POST' && pathname.match(/^\/posts\/(\d+)\/repost$/)) {
				const postId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId);

				const original = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(postId).first();
				if (!original) return notFound('Post not found');

				const existing = await db.prepare('SELECT 1 FROM reposts WHERE user_id = ? AND post_id = ?').bind(userId, postId).first();
				if (existing) return badRequest('Already reposted');

				const now = new Date().toISOString();
				const legacyInsert = db.prepare('INSERT INTO reposts (user_id, post_id, created_at) VALUES (?, ?, ?)').bind(userId, postId, now);

				// 純粋なリポスト行は content を空文字・attachments を NULL のまま保つ。
				// 元投稿の本文/添付を複製するとクライアントに引用ポストとして扱われるため。
				const lock = body.lock === true ? 1 : original.lock;
				const options = JSON.parse(original.post_options ?? '{}');
				const visibilityTargets = [...new Set([
					...(options.visibility && options.visibility !== 'public' ? [postId] : []),
					...(options.visibilityTargets ?? []),
				])];
				const insertPost = db.prepare(
					`INSERT INTO posts (user_id, content, attachments, mask, mask_reason, lock, repost_to, created_at, group_id, post_options)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
				).bind(userId, '', null, original.mask, original.mask_reason ?? null, lock, postId, now, original.group_id ?? null, JSON.stringify({ visibilityTargets }));
				const [, res] = await db.batch([legacyInsert, insertPost]);

				const created = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(res.meta.last_row_id).first();
				return json(normalizePostRow(created));
			}

			if (method === 'GET' && pathname.match(/^\/users\/(-?\d+)\/reposts$/)) {
				const userId = Number(pathname.split('/')[2]);
				const { results } = await db.prepare(
					`SELECT p.* FROM posts p JOIN reposts r ON r.post_id = p.repost_to
					 WHERE r.user_id = ? ORDER BY r.created_at DESC`
				).bind(userId).all();
				return json((results || []).map(normalizePostRow));
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/reposts$/)) {
				const postId = Number(pathname.split('/')[2]);
				const limit = Math.min(Number(url.searchParams.get('limit') || 50), 100);
				const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
				const { results } = await db.prepare(
					`SELECT u.id AS user_id, u.name, u.handle, u.icon_data, u.verify, u.admin, u.bio, r.created_at AS reposted_at FROM reposts r
					 JOIN users u ON u.id = r.user_id WHERE r.post_id = ? ORDER BY r.created_at DESC LIMIT ? OFFSET ?`
				).bind(postId, limit, offset).all();
				return json((results || []).map((row) => ({
					user_id: Number(row.user_id),
					id: Number(row.user_id),
					name: row.name,
					handle: row.handle,
					icon_data: row.icon_data,
					verify: Boolean(row.verify),
					admin: Boolean(row.admin),
					bio: row.bio,
					reposted_at: row.reposted_at ?? null,
				})));
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/reposts\/check$/)) {
				const postId = Number(pathname.split('/')[2]);
				const userId = Number(url.searchParams.get('userId'));
				const row = await db.prepare('SELECT 1 AS hit FROM reposts WHERE post_id = ? AND user_id = ? LIMIT 1').bind(postId, userId).first();
				return json({ exists: Boolean(row) });
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/reposts\/count$/)) {
				const postId = Number(pathname.split('/')[2]);
				const row = await db.prepare('SELECT COUNT(*) as count FROM posts WHERE repost_to = ? AND scheduled_at IS NULL').bind(postId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname === '/dm/list') {
				const userId = Number(url.searchParams.get('userId'));
				const { results } = await db.prepare(
					`SELECT * FROM dm_channels WHERE EXISTS (
						SELECT 1 FROM json_each(dm_channels.participants)
						WHERE CAST(json_each.value AS INTEGER) = ?
					 )`,
				).bind(userId).all();
				return json(results || []);
			}

			if (method === 'POST' && pathname === '/dm/channel') {
				const body = await request.json();
				const u1 = Math.min(Number(body.userId1), Number(body.userId2));
				const u2 = Math.max(Number(body.userId1), Number(body.userId2));
				const channelId = `${u1}:${u2}`;

				const existing = await db.prepare('SELECT * FROM dm_channels WHERE id = ?').bind(channelId).first();
				if (existing) return json(existing);

				const now = new Date().toISOString();
				await db.prepare('INSERT INTO dm_channels (id, participants, created_at) VALUES (?, ?, ?)').bind(channelId, JSON.stringify([u1, u2]), now).run();
				return json({ id: channelId, participants: [u1, u2], created_at: now });
			}

			if (method === 'GET' && pathname.startsWith('/dm/messages/')) {
				const channelId = decodeURIComponent(pathname.slice('/dm/messages/'.length));
				const limit = Math.min(Number(url.searchParams.get('limit') || 50), 100);
				const offset = Number(url.searchParams.get('offset') || 0);

				const { results } = await db.prepare('SELECT * FROM dm_messages WHERE channel_id = ? ORDER BY sent_at DESC LIMIT ? OFFSET ?').bind(channelId, limit, offset).all();
				return json(results || []);
			}

			if (method === 'POST' && pathname === '/dm/messages') {
				const body = await request.json();
				const channelId = String(body.channelId);
				const senderId = Number(body.senderId);
				const content = String(body.content || '');
				const now = body.sentAt ? new Date(body.sentAt).toISOString() : new Date().toISOString();
				const hasExplicitId = body.id != null && Number.isSafeInteger(Number(body.id)) && Number(body.id) > 0;

				let createdId;
				if (hasExplicitId) {
					createdId = Number(body.id);
					await db.prepare('INSERT INTO dm_messages (id, channel_id, sender_id, content, sent_at) VALUES (?, ?, ?, ?, ?)').bind(createdId, channelId, senderId, content, now).run();
				} else {
					const res = await db.prepare('INSERT INTO dm_messages (channel_id, sender_id, content, sent_at) VALUES (?, ?, ?, ?)').bind(channelId, senderId, content, now).run();
					createdId = res.meta.last_row_id;
				}

				const row = await db.prepare('SELECT * FROM dm_messages WHERE id = ?').bind(createdId).first();
				return json(row ? {
					id: Number(row.id),
					channelId: row.channel_id,
					channel_id: row.channel_id,
					senderId: Number(row.sender_id),
					sender_id: Number(row.sender_id),
					content: row.content,
					sentAt: row.sent_at,
					sent_at: row.sent_at,
					readAt: row.read_at,
					read_at: row.read_at,
				} : null);
			}

			if (method === 'POST' && pathname === '/dm/read') {
				const body = await request.json();
				const channelId = String(body.channelId);
				const userId = Number(body.userId);
				const now = new Date().toISOString();
				await db.prepare('UPDATE dm_messages SET read_at = ? WHERE channel_id = ? AND sender_id != ? AND read_at IS NULL').bind(now, channelId, userId).run();
				return json({ success: true });
			}

			if (method === 'GET' && pathname === '/dm/unread') {
				const userId = Number(url.searchParams.get('userId'));
				const row = await db.prepare(
					`SELECT COUNT(*) AS count FROM dm_messages m
					 JOIN dm_channels c ON c.id = m.channel_id
					 WHERE EXISTS (
						SELECT 1 FROM json_each(c.participants)
						WHERE CAST(json_each.value AS INTEGER) = ?
					 ) AND m.sender_id != ? AND m.read_at IS NULL`
				).bind(userId, userId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/group-dms$/)) {
				const userId = Number(pathname.split('/')[2]);
				const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 50), 100));
				const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
				const { results } = await db.prepare(
					`SELECT * FROM group_dms
					 WHERE host_id = ? OR EXISTS (
						SELECT 1 FROM json_each(group_dms.member)
						WHERE CAST(json_each.value AS INTEGER) = ?
					 )
					 ORDER BY time DESC LIMIT ? OFFSET ?`,
				).bind(userId, userId, limit, offset).all();
				return json((results || []).map((r) => normalizeGroupDmRow(r, userId)));
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/group-dms\/ids$/)) {
				const userId = Number(pathname.split('/')[2]);
				const { results } = await db.prepare(
					`SELECT id FROM group_dms
					 WHERE EXISTS (
						SELECT 1 FROM json_each(group_dms.member)
						WHERE CAST(json_each.value AS INTEGER) = ?
					 )`,
				).bind(userId).all();
				return json((results || []).map((row) => String(row.id)));
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/foryou-relevance-profile$/)) {
				const userId = Number(pathname.split('/')[2]);
				if (!Number.isSafeInteger(userId) || userId <= 0) {
					return json({ follows: [], affinities: [], genreAffinities: [], blockedAuthors: [] });
				}
				const [followsRes, affinityRes, genreAffinityRes, userRow] = await Promise.all([
					db.prepare('SELECT following_id FROM follows WHERE follower_id = ?').bind(userId).all(),
					db.prepare('SELECT keyword, score, updated_at FROM user_keyword_affinities WHERE user_id = ? ORDER BY score DESC LIMIT 200').bind(userId).all(),
					db.prepare('SELECT genre, score, updated_at FROM user_genre_affinities WHERE user_id = ? ORDER BY score DESC LIMIT 200').bind(userId).all().catch(() => ({ results: [] })),
					db.prepare('SELECT block FROM users WHERE id = ? LIMIT 1').bind(userId).first(),
				]);
				return json({
					follows: (followsRes.results || []).map((row) => Number(row.following_id)).filter((id) => Number.isSafeInteger(id) && id > 0),
					affinities: (affinityRes.results || []).map((row) => ({
						keyword: row.keyword,
						score: Number(row.score) || 0,
						updated_at: row.updated_at,
					})),
					genreAffinities: (genreAffinityRes.results || []).map((row) => ({
						genre: row.genre,
						score: Number(row.score) || 0,
						updated_at: row.updated_at,
					})),
					blockedAuthors: normalizeBlockList(parseJsonSafe(userRow?.block, []), userId),
				});
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/group-dms\/visibility$/)) {
				const userId = Number(pathname.split('/')[2]);
				const rawDmIds = url.searchParams.get('dmIds');
				const dmIds = rawDmIds == null ? null : parseJsonSafe(rawDmIds, null);
				if (rawDmIds != null && (!Array.isArray(dmIds) || dmIds.length > 100
					|| dmIds.some((id) => typeof id !== 'string' || !id))) {
					return badRequest('Invalid dmIds');
				}
				if (dmIds?.length === 0) return json([]);
				const { results } = await db.prepare(
					`SELECT id, member, unread,
						(SELECT json_group_array(author_id) FROM (
							SELECT DISTINCT CAST(json_extract(p.value, '$.userid') AS INTEGER) AS author_id
								FROM json_each(group_dms.post) p
							WHERE p.key >= json_array_length(group_dms.post)
								- CAST(COALESCE(json_extract(group_dms.unread, '$.' || ?), 0) AS INTEGER)
								AND json_extract(p.value, '$.userid') IS NOT NULL
						)) AS unread_author_ids
					FROM group_dms
					 WHERE (host_id = ? OR EXISTS (
						SELECT 1 FROM json_each(group_dms.member)
						WHERE CAST(json_each.value AS INTEGER) = ?
					 )) AND CAST(COALESCE(json_extract(unread, '$.' || ?), 0) AS INTEGER) > 0
					 ${dmIds ? 'AND id IN (SELECT value FROM json_each(?))' : ''}`,
				).bind(String(userId), userId, userId, String(userId), ...(dmIds ? [rawDmIds] : [])).all();
				return json((results || []).map((row) => {
					const unread = parseJsonSafe(row.unread, {});
					const member = parseJsonSafe(row.member, []);
					return {
					id: row.id,
					member,
					accepted: Array.isArray(unread._accepted) ? unread._accepted.map(Number) : member.map(Number),
					unread,
					unread_author_ids: parseJsonSafe(row.unread_author_ids, []).map(Number).filter(Number.isInteger),
				};}));
			}

			if (method === 'GET' && pathname.match(/^\/group-dms\/([^/]+)$/)) {
				const dmId = decodeURIComponent(pathname.split('/')[2]);
				const row = await db.prepare('SELECT * FROM group_dms WHERE id = ?').bind(dmId).first();
				return json(normalizeGroupDmRow(row));
			}

			if (method === 'POST' && pathname === '/group-dms') {
				const body = await request.json();
				const id = crypto.randomUUID();
				const hostId = Number(body.hostId);
				const member = Array.isArray(body.member) ? body.member.map(Number) : [hostId];
				const accepted = Array.isArray(body.accepted) ? body.accepted.map(Number) : member;
				const title = String(body.title || '');
				const now = new Date().toISOString();

				await db.prepare(
					`INSERT INTO group_dms (id, host_id, title, member, post, unread, time, created_at)
					 VALUES (?, ?, ?, ?, '[]', ?, ?, ?)`
				).bind(id, hostId, title, JSON.stringify(member), JSON.stringify({ _accepted: accepted }), now, now).run();

				const row = await db.prepare('SELECT * FROM group_dms WHERE id = ?').bind(id).first();
				return json(normalizeGroupDmRow(row, hostId));
			}

			if (method === 'POST' && pathname.match(/^\/group-dms\/([^/]+)\/(update|update-history-guarded)$/)) {
				const dmId = decodeURIComponent(pathname.split('/')[2]);
				const updates = await request.json();
				if (pathname.endsWith('/update-history-guarded') && (!updates._expectedState || !Array.isArray(updates._expectedPost) || !Array.isArray(updates.post))) return badRequest('Expected DM state and history are required');
				const currentRow = await db.prepare('SELECT * FROM group_dms WHERE id = ?').bind(dmId).first();
				if (!currentRow) return notFound('Group DM not found');
				if (updates._expectedState) {
					const member = parseJsonSafe(currentRow.member, []).map(Number);
					const unread = parseJsonSafe(currentRow.unread, {});
					const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : member;
					const expected = updates._expectedState;
					if (String(currentRow.state_version) !== String(expected.state_version) || Number(currentRow.host_id) !== Number(expected.host_id) || JSON.stringify(member) !== JSON.stringify(expected.member) || JSON.stringify(accepted) !== JSON.stringify(expected.accepted)) return json(null);
				}
				const sets = [];
				const values = [];

				if (updates.title !== undefined) { sets.push('title = ?'); values.push(updates.title); }
				if (updates.icon_data !== undefined) { sets.push('icon_data = ?'); values.push(updates.icon_data == null ? null : String(updates.icon_data)); }
				if (updates.host_id !== undefined || updates.hostId !== undefined) { sets.push('host_id = ?'); values.push(Number(updates.host_id ?? updates.hostId)); }
				if (updates.member !== undefined) { sets.push('member = ?'); values.push(JSON.stringify(updates.member.map(Number))); }
				if (updates.post !== undefined) { sets.push('post = ?'); values.push(JSON.stringify(updates.post)); }
				if (updates.unread !== undefined) { sets.push('unread = ?'); values.push(JSON.stringify(updates.unread)); }
				if (updates.accepted !== undefined) {
					const unread = parseJsonSafe(currentRow.unread, {});
					unread._accepted = Array.isArray(updates.accepted) ? updates.accepted.map(Number) : [];
					sets.push('unread = ?'); values.push(JSON.stringify(unread));
				}
				if (updates.time !== undefined) { sets.push('time = ?'); values.push(updates.time); }

				if (sets.length > 0) {
					values.push(dmId);
					let condition = '';
					if (updates._expectedPost !== undefined) {
						condition = ' AND post = ?';
						values.push(JSON.stringify(updates._expectedPost));
					}
					if (updates._expectedState || updates.accepted !== undefined) {
						condition += ' AND host_id = ? AND member = ? AND unread IS ? AND state_version = ?';
						values.push(currentRow.host_id, currentRow.member, currentRow.unread, currentRow.state_version);
					}
					const result = await db.prepare(`UPDATE group_dms SET ${sets.join(', ')} WHERE id = ?${condition}`).bind(...values).run();
					if (!result.meta.changes) return json(null);
				}
				const row = await db.prepare('SELECT * FROM group_dms WHERE id = ?').bind(dmId).first();
				return json(normalizeGroupDmRow(row));
			}

			const readTarget = method === 'GET' && /^\/group-dms\/[^/]+\/read-target$/.test(pathname);
			if (readTarget || ((method === 'GET' || method === 'POST') && /^\/group-dms\/[^/]+\/reaction-target$/.test(pathname))) {
				const dmId = decodeURIComponent(pathname.split('/')[2]);
				const payload = method === 'GET' ? Object.fromEntries(url.searchParams) : await request.json();
				const userId = Number(payload.userId);
				const messageId = payload.messageId;
				const reaction = dmReactions.normalizeDmReaction(payload.reaction);
				if (!Number.isSafeInteger(userId) || userId < 0 || typeof messageId !== 'string' || !messageId) return json(null);
				if (method === 'POST' && (!reaction || typeof payload.add !== 'boolean' || !payload.expected)) return json({ error: 'invalid' });
				for (let attempt = 0; attempt < 8; attempt++) {
					const { results: rows } = await db.prepare(`SELECT d.member, d.unread, m.value AS message, m.fullkey AS path
						FROM group_dms d, json_each(d.post) m WHERE d.id = ? AND json_extract(m.value, '$.id') = ? LIMIT 2`).bind(dmId, messageId).all();
					const row = rows.length === 1 ? rows[0] : null;
					const target = row && dmReactions.dmReactionTarget(parseJsonSafe(row.message, null), parseJsonSafe(row.member, []), parseJsonSafe(row.unread, {})._accepted, userId, { allowSystem: readTarget });
					if (method === 'GET') return json(target);
					if (!target) return json({ error: 'not_found' });
					if (!dmReactions.sameDmReactionTarget(target, payload.expected)) return json({ error: 'conflict' });
					const result = dmReactions.updateDmReactions(target.message, userId, reaction, payload.add, target.audience);
					if (result.error) return json(result);
					if (!result.changed) return json({ ...result, audience: target.audience });
					const write = await db.prepare(`UPDATE group_dms SET post = json_set(post, ?, json(?))
						WHERE id = ? AND member = ? AND unread IS ? AND json_extract(post, ?) = ?`)
						.bind(row.path, JSON.stringify(result.message), dmId, row.member, row.unread, row.path, row.message).run();
					if (write.meta.changes) return json({ ...result, audience: target.audience });
				}
				return json({ error: 'conflict' });
			}

			if (method === 'POST' && pathname.match(/^\/group-dms\/([^/]+)\/edit-message$/)) {
				const dmId = decodeURIComponent(pathname.split('/')[2]);
				const { messageId, userId, content, e2e } = await request.json();
				for (let attempt = 0; attempt < 20; attempt++) {
					const row = await db.prepare('SELECT * FROM group_dms WHERE id = ?').bind(dmId).first();
					if (!row) return json({ error: 'not_found' });
					const member = parseJsonSafe(row.member, []);
					if (!member.map(Number).includes(Number(userId))) return json({ error: 'forbidden' });
					const unread = parseJsonSafe(row.unread, {});
					const accepted = Array.isArray(unread._accepted) ? unread._accepted : member;
					if (!accepted.map(Number).includes(Number(userId))) return json({ error: 'forbidden' });
					const posts = parseJsonSafe(row.post, []);
					const index = posts.findIndex((item) => String(item.id) === String(messageId));
					if (index < 0) return json({ error: 'not_found' });
					const message = posts[index];
					if (Number(message.userid) !== Number(userId) || message.type !== 'user' || message.deleted || message.deleted_at) return json({ error: 'forbidden' });
					if (Boolean(message.e2e) !== Boolean(e2e)) return json({ error: 'forbidden' });
					posts[index] = e2e
						? { ...message, content: '', e2e, edited_at: new Date().toISOString() }
						: { ...message, content, edited_at: new Date().toISOString() };
					const result = await db.prepare('UPDATE group_dms SET post = ? WHERE id = ? AND post = ? AND member = ? AND unread IS ?').bind(JSON.stringify(posts), dmId, row.post, row.member, row.unread).run();
					if (result.meta.changes) return json({ message: posts[index], member: member.filter((id) => accepted.map(Number).includes(Number(id))) });
				}
				throw new Error('DM edit conflict');
			}

			if (method === 'POST' && pathname.match(/^\/group-dms\/([^/]+)\/message-reactions$/)) {
				const dmId = decodeURIComponent(pathname.split('/')[2]);
				const { messageId, userId, emoji, action } = await request.json();
				for (let attempt = 0; attempt < 20; attempt++) {
					const row = await db.prepare('SELECT * FROM group_dms WHERE id = ?').bind(dmId).first();
					if (!row) return json({ error: 'not_found' });
					const member = parseJsonSafe(row.member, []);
					if (!member.map(Number).includes(Number(userId))) return json({ error: 'forbidden' });
					const unread = parseJsonSafe(row.unread, {});
					const accepted = Array.isArray(unread._accepted) ? unread._accepted : member;
					if (!accepted.map(Number).includes(Number(userId))) return json({ error: 'forbidden' });
					const posts = parseJsonSafe(row.post, []);
					const index = posts.findIndex((item) => String(item?.id) === String(messageId));
					if (index < 0) return json({ error: 'not_found' });
					const message = posts[index];
					if (!message || (message.type && message.type !== 'user') || message.deleted || message.deleted_at) return json({ error: 'not_found' });
					const applied = applyDmReaction(message.reactions, { emoji, userId, action });
					if (applied.error) return json({ error: applied.error });
					const reactions = normalizeDmReactions(applied.reactions);
					if (!applied.changed) return json({ message: { ...message, reactions }, reactions });
					posts[index] = { ...message, reactions };
					const result = await db.prepare('UPDATE group_dms SET post = ? WHERE id = ? AND post = ? AND member = ? AND unread IS ?').bind(JSON.stringify(posts), dmId, row.post, row.member, row.unread).run();
					if (result.meta.changes) return json({ message: posts[index], reactions });
				}
				throw new Error('DM reaction conflict');
			}

			if (method === 'POST' && pathname.match(/^\/group-dms\/([^/]+)\/messages-idempotent$/)) {
				const dmId = decodeURIComponent(pathname.split('/')[2]);
				const { message, senderId, expectedState, joinEvent, requestId, requestHash } = await request.json();
				if (!expectedState || senderId == null || !message || typeof requestId !== 'string' || typeof requestHash !== 'string') return json(null);
				const row = await db.prepare('SELECT * FROM group_dms WHERE id = ?').bind(dmId).first();
				if (!row) return json(null);
				const members = parseJsonSafe(row.member, []).map(Number);
				if (!members.includes(Number(senderId))) return json(null);
				const lookup = async () => db.prepare('SELECT request_hash, response_message FROM group_dm_send_requests WHERE dm_id = ? AND sender_id = ? AND request_id = ?').bind(dmId, Number(senderId), requestId).first();
				const replay = async (previous) => {
					if (previous.request_hash !== requestHash) return { idempotencyConflict: true };
					const current = await db.prepare('SELECT * FROM group_dms WHERE id = ?').bind(dmId).first();
					if (!current || !parseJsonSafe(current.member, []).map(Number).includes(Number(senderId))) return null;
					return { ...normalizeGroupDmRow(current, senderId), idempotencyReplay: parseJsonSafe(previous.response_message, null) };
				};
				const previous = await lookup();
				if (previous) return json(await replay(previous));
				const unread = parseJsonSafe(row.unread, {});
				const accepted = (Array.isArray(unread._accepted) ? unread._accepted : members).map(Number);
				if (String(row.state_version) !== String(expectedState.state_version) || Number(row.host_id) !== Number(expectedState.host_id) || JSON.stringify(members) !== JSON.stringify(expectedState.member) || JSON.stringify(accepted) !== JSON.stringify(expectedState.accepted)) return json(null);
				if (!accepted.includes(Number(senderId))) {
					if (!joinEvent) return json(null);
					unread._accepted = [...accepted, Number(senderId)];
				} else if (joinEvent) return json(null);
				const posts = parseJsonSafe(row.post, []);
				if (joinEvent) posts.push(joinEvent);
				posts.push(message);
				unread[String(senderId)] = 0;
				for (const member of members) if (member !== Number(senderId)) unread[String(member)] = Number(unread[String(member)] || 0) + (joinEvent ? 2 : 1);
				const token = crypto.randomUUID();
				const results = await db.batch([
					db.prepare(`INSERT INTO group_dm_send_requests (dm_id, sender_id, request_id, request_hash, response_message, attempt_token, created_at)
						SELECT ?, ?, ?, ?, ?, ?, ? FROM group_dms WHERE id = ? AND post = ? AND unread IS ? AND member = ? AND host_id = ? AND state_version = ?
						ON CONFLICT (dm_id, sender_id, request_id) DO NOTHING`).bind(dmId, Number(senderId), requestId, requestHash, JSON.stringify(message), token, new Date().toISOString(), dmId, row.post, row.unread, row.member, row.host_id, row.state_version),
					db.prepare(`UPDATE group_dms SET post = ?, unread = ?, time = ? WHERE id = ? AND EXISTS
						(SELECT 1 FROM group_dm_send_requests WHERE dm_id = ? AND sender_id = ? AND request_id = ? AND attempt_token = ?)`).bind(JSON.stringify(posts), JSON.stringify(unread), message.time || new Date().toISOString(), dmId, dmId, Number(senderId), requestId, token),
				]);
				if (results[0].meta.changes) {
					const current = await db.prepare('SELECT * FROM group_dms WHERE id = ?').bind(dmId).first();
					return json(normalizeGroupDmRow(current, senderId));
				}
				const raced = await lookup();
				return json(raced ? await replay(raced) : null);
			}

			if (method === 'POST' && pathname.match(/^\/group-dms\/([^/]+)\/messages-guarded$/)) {
				const dmId = decodeURIComponent(pathname.split('/')[2]);
				const { message, senderId, expectedState, joinEvent } = await request.json();
				if (!expectedState || senderId == null || !message) return json(null);
				const row = await db.prepare('SELECT * FROM group_dms WHERE id = ?').bind(dmId).first();
				if (!row) return json(null);
				const members = parseJsonSafe(row.member, []).map(Number);
				const unread = parseJsonSafe(row.unread, {});
				const accepted = (Array.isArray(unread._accepted) ? unread._accepted : members).map(Number);
				if (!members.includes(Number(senderId)) || String(row.state_version) !== String(expectedState.state_version) || Number(row.host_id) !== Number(expectedState.host_id) || JSON.stringify(members) !== JSON.stringify(expectedState.member) || JSON.stringify(accepted) !== JSON.stringify(expectedState.accepted)) return json(null);
				if (!accepted.includes(Number(senderId))) {
					if (!joinEvent) return json(null);
					unread._accepted = [...accepted, Number(senderId)];
				} else if (joinEvent) return json(null);
				const posts = parseJsonSafe(row.post, []);
				if (joinEvent) posts.push(joinEvent);
				posts.push(message);
				unread[String(senderId)] = 0;
				for (const member of members) if (member !== Number(senderId)) unread[String(member)] = Number(unread[String(member)] || 0) + (joinEvent ? 2 : 1);
				const updated = await db.prepare('UPDATE group_dms SET post = ?, unread = ?, time = ? WHERE id = ? AND post = ? AND unread IS ? AND member = ? AND host_id = ? AND state_version = ? RETURNING *').bind(JSON.stringify(posts), JSON.stringify(unread), message.time || new Date().toISOString(), dmId, row.post, row.unread, row.member, row.host_id, row.state_version).first();
				if (updated) updated.state_version = (BigInt(updated.state_version) + 1n).toString();
				return json(normalizeGroupDmRow(updated, senderId));
			}

			if (method === 'POST' && pathname.match(/^\/group-dms\/([^/]+)\/messages$/)) {
				const dmId = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const message = body.message;
				const senderId = body.senderId != null ? Number(body.senderId) : null;

				for (let attempt = 0; attempt < 20; attempt++) {
				const row = await db.prepare('SELECT * FROM group_dms WHERE id = ?').bind(dmId).first();
				if (!row) return notFound('Group DM not found');

				const posts = parseJsonSafe(row.post, []);
				posts.push(message);
				const unread = parseJsonSafe(row.unread, {});
				const members = parseJsonSafe(row.member, []);

				if (senderId != null) {
					unread[String(senderId)] = 0;
					for (const m of members) {
						if (Number(m) !== senderId) {
							const k = String(m);
							unread[k] = Number(unread[k] || 0) + 1;
						}
					}
				}

				const time = message.time || new Date().toISOString();
				const result = await db.prepare('UPDATE group_dms SET post = ?, unread = ?, time = ? WHERE id = ? AND post = ? AND unread = ? AND member = ?').bind(JSON.stringify(posts), JSON.stringify(unread), time, dmId, row.post, row.unread, row.member).run();
				if (!result.meta.changes) continue;

				const updated = await db.prepare('SELECT * FROM group_dms WHERE id = ?').bind(dmId).first();
				return json(normalizeGroupDmRow(updated, senderId));
				}
				throw new Error('DM send conflict');
			}

			if (method === 'POST' && pathname.match(/^\/group-dms\/([^/]+)\/read$/)) {
				const dmId = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId);
				if (body.cursor) {
					const { messageId, senderId } = body.cursor;
					for (let attempt = 0; attempt < 8; attempt++) {
						const { results: rows } = await db.prepare(`SELECT d.member, d.unread, d.state_version, m.value AS message,
							json_array_length(d.post) - CAST(m.key AS INTEGER) - 1 AS trailing
							FROM group_dms d, json_each(d.post) m WHERE d.id = ? AND json_extract(m.value, '$.id') = ? LIMIT 2`).bind(dmId, messageId).all();
						const row = rows.length === 1 ? rows[0] : null;
						if (!row) return json({ error: 'not_found' });
						const unread = parseJsonSafe(row.unread, {});
						const target = dmReactions.dmReactionTarget(parseJsonSafe(row.message, null), parseJsonSafe(row.member, []), unread._accepted, userId, { allowSystem: true });
						if (!target || Number(target.message.userid) !== senderId) return json({ error: 'not_found' });
						const previous = Number(unread[userId] || 0);
						const remaining = Math.min(previous, Number(row.trailing));
						if (remaining === previous) return json({ unread_count: remaining, changed: false });
						const write = await db.prepare("UPDATE group_dms SET unread = json_set(COALESCE(unread, '{}'), '$.' || ?, ?) WHERE id = ? AND state_version = ? AND unread IS ?")
							.bind(String(userId), remaining, dmId, row.state_version, row.unread).run();
						if (write.meta.changes) return json({ unread_count: remaining, changed: true });
					}
					return json({ error: 'conflict' });
				}

				await db.prepare("UPDATE group_dms SET unread = json_set(COALESCE(unread, '{}'), '$.' || ?, 0) WHERE id = ?").bind(String(userId), dmId).run();
				return json({ success: true });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/group-dms\/unread-counts$/)) {
				const userId = Number(pathname.split('/')[2]);
				const { results } = await db.prepare(
					`SELECT id, CAST(COALESCE(json_extract(unread, '$.' || ?), 0) AS INTEGER) AS unread_count FROM group_dms
					 WHERE EXISTS (
						SELECT 1 FROM json_each(group_dms.member)
						WHERE CAST(json_each.value AS INTEGER) = ?
					 )`,
				).bind(String(userId), userId).all();
				return json((results || []).map((r) => ({ dm_id: r.id, unread_count: Number(r.unread_count || 0) })));
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/group-dms\/unread-total$/)) {
				const userId = Number(pathname.split('/')[2]);
				const row = await db.prepare(
					`SELECT COALESCE(SUM(COALESCE(json_extract(unread, '$.' || ?), 0)), 0) AS total
					 FROM group_dms
					 WHERE host_id = ? OR EXISTS (
						SELECT 1 FROM json_each(group_dms.member)
						WHERE CAST(json_each.value AS INTEGER) = ?
					 )`,
				).bind(String(userId), userId, userId).first();
				return json({ total: Number(row?.total || 0) });
			}

			if (method === 'POST' && pathname.match(/^\/group-dms\/([^/]+)\/delete(?:-guarded)?$/)) {
				const dmId = decodeURIComponent(pathname.split('/')[2]);
				const bodyText = await request.text();
				const { expectedState } = bodyText ? (JSON.parse(bodyText) || {}) : {};
				if (pathname.endsWith('/delete-guarded') && !expectedState) return json({ success: false });
				let statement = db.prepare('DELETE FROM group_dms WHERE id = ?');
				let values = [dmId];
				if (expectedState) {
					const row = await db.prepare('SELECT host_id, member, unread, state_version FROM group_dms WHERE id = ?').bind(dmId).first();
					if (!row) return json({ success: false });
					const member = parseJsonSafe(row.member, []).map(Number);
					const unread = parseJsonSafe(row.unread, {});
					const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : member;
					if (String(row.state_version) !== String(expectedState.state_version) || Number(row.host_id) !== Number(expectedState.host_id) || JSON.stringify(member) !== JSON.stringify(expectedState.member) || JSON.stringify(accepted) !== JSON.stringify(expectedState.accepted)) return json({ success: false });
					statement = db.prepare('DELETE FROM group_dms WHERE id = ? AND host_id = ? AND member = ? AND unread IS ? AND state_version = ?');
					values = [dmId, row.host_id, row.member, row.unread, row.state_version];
				}
				const res = await statement.bind(...values).run();
				return json({ success: res.meta.changes > 0 });
			}

			if (method === 'POST' && pathname.match(/^\/group-dms\/([^/]+)\/leave$/)) {
				const dmId = decodeURIComponent(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId);

				const row = await db.prepare('SELECT host_id, member, unread, state_version FROM group_dms WHERE id = ?').bind(dmId).first();
				if (!row) return json({ success: false });

				const currentMembers = parseJsonSafe(row.member, []).map(Number);
				const unread = parseJsonSafe(row.unread, {});
				const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : currentMembers;
				const expected = body.expectedState;
				if (!currentMembers.includes(userId) || (expected && (String(row.state_version) !== String(expected.state_version) || Number(row.host_id) !== Number(expected.host_id) || JSON.stringify(currentMembers) !== JSON.stringify(expected.member) || JSON.stringify(accepted) !== JSON.stringify(expected.accepted)))) return json({ success: false });
				const members = currentMembers.filter((id) => id !== userId);
				unread._accepted = accepted.filter((id) => id !== userId);
				delete unread[String(userId)];

				const casValues = [dmId, row.host_id, row.member, row.unread, row.state_version];
				if (members.length === 0) {
					// 最後の参加者が抜けたらルームごと消す。
					const deleted = await db.prepare('DELETE FROM group_dms WHERE id = ? AND host_id = ? AND member = ? AND unread IS ? AND state_version = ?').bind(...casValues).run();
					return json({ success: deleted.meta.changes > 0 });
				}
				let hostId = Number(row.host_id);
				if (hostId === userId) {
					// ホストの退出では、残りの承認済みメンバーの先頭へ譲る。
					// 承認済みメンバーが誰も残らなければ会話ごと消す。
					const nextHost = members.find((id) => unread._accepted.includes(id));
					if (nextHost === undefined) {
						const deleted = await db.prepare('DELETE FROM group_dms WHERE id = ? AND host_id = ? AND member = ? AND unread IS ? AND state_version = ?').bind(...casValues).run();
						return json({ success: deleted.meta.changes > 0 });
					}
					hostId = nextHost;
				}

				const result = await db.prepare('UPDATE group_dms SET member = ?, unread = ?, host_id = ? WHERE id = ? AND host_id = ? AND member = ? AND unread IS ? AND state_version = ?').bind(JSON.stringify(members), JSON.stringify(unread), hostId, ...casValues).run();
				return json({ success: result.meta.changes > 0 });
			}

			if (method === 'POST' && pathname === '/group-dms/find-by-members') {
				const body = await request.json();
				const target = Array.from(new Set(body.memberIds.map(Number))).sort((a, b) => a - b);
				if (target.length === 0) return json(null);
				const placeholders = target.map(() => '?').join(', ');
				const row = await db.prepare(
					`SELECT * FROM group_dms
					 WHERE json_array_length(member) = ?
					   AND (
						 SELECT COUNT(DISTINCT CAST(value AS INTEGER))
						 FROM json_each(group_dms.member)
						 WHERE CAST(value AS INTEGER) IN (${placeholders})
					   ) = ?
					 LIMIT 1`,
				).bind(target.length, ...target, target.length).first();
				return json(normalizeGroupDmRow(row));
			}

			// DM E2E暗号化用の公開鍵
			if (method === 'GET' && pathname === '/dm-e2e-keys') {
				const raw = String(url.searchParams.get('user_ids') || '');
				const ids = raw.split(',').map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n >= 0);
				if (ids.length === 0) return json([]);
				const placeholders = ids.map(() => '?').join(',');
				const { results } = await db.prepare(
					`SELECT user_id, public_key FROM dm_e2e_keys WHERE user_id IN (${placeholders})`
				).bind(...ids).all();
				return json((results || []).map((r) => ({
					user_id: Number(r.user_id),
					public_key: String(r.public_key),
				})));
			}

			if (method === 'POST' && pathname === '/dm-e2e-keys') {
				const body = await request.json();
				const userId = Number(body.userId);
				const publicKey = String(body.publicKey || '');
				if (!Number.isInteger(userId) || userId < 0 || !publicKey) {
					return badRequest('userId and publicKey are required');
				}
				const now = new Date().toISOString();
				await db.prepare(
					`INSERT INTO dm_e2e_keys (user_id, public_key, created_at, updated_at)
					 VALUES (?, ?, ?, ?)
					 ON CONFLICT (user_id) DO UPDATE SET public_key = excluded.public_key, updated_at = excluded.updated_at`
				).bind(userId, publicKey, now, now).run();
				return json({ success: true });
			}

			if (method === 'GET' && pathname === '/dm-e2e-keys/material') {
				const userId = Number(url.searchParams.get('user_id'));
				if (!Number.isInteger(userId) || userId < 0) return badRequest('user_id is required');
				if (url.searchParams.has('proof_session_hash')) {
					const row = await db.prepare(
						`SELECT k.wrapped_private_key IS NOT NULL AS configured,
						        COALESCE(k.version, 0) AS version,
						        COALESCE(s.proved_version, 0) AS proved_version
						 FROM (SELECT ? AS user_id) u
						 LEFT JOIN dm_e2e_keys k ON k.user_id = u.user_id
						 LEFT JOIN dm_e2e_session_state s
						   ON s.user_id = u.user_id AND s.session_hash = ?`,
					).bind(userId, String(url.searchParams.get('proof_session_hash'))).first();
					return json({
						configured: Number(row?.configured || 0) === 1,
						version: Number(row?.version || 0),
						proved_version: Number(row?.proved_version || 0),
					});
				}
				const row = await db.prepare(
					'SELECT user_id, public_key, wrapped_private_key, salt, kdf_params, version, challenge, verifier, prev_verifier, rotation_expires_at FROM dm_e2e_keys WHERE user_id = ?',
				).bind(userId).first();
				if (!row) return json(null);
				return json({
					user_id: Number(row.user_id),
					public_key: row.public_key ? String(row.public_key) : null,
					wrapped_private_key: row.wrapped_private_key ? String(row.wrapped_private_key) : null,
					salt: row.salt ? String(row.salt) : null,
					version: Number(row.version || 0),
					challenge: row.challenge ? String(row.challenge) : null,
					verifier: row.verifier ? String(row.verifier) : null,
					prev_verifier: row.prev_verifier ? String(row.prev_verifier) : null,
					rotation_expires_at: row.rotation_expires_at ? String(row.rotation_expires_at) : null,
					kdf_params: row.kdf_params ? JSON.parse(row.kdf_params) : null,
				});
			}

			if (method === 'POST' && pathname === '/dm-e2e-keys/material') {
				const body = await request.json();
				const userId = Number(body.userId);
				if (!Number.isInteger(userId) || userId < 0 || !body.wrappedPrivateKey || !body.salt || !body.challenge || !body.verifier) {
					return badRequest('userId and key material are required');
				}
				const now = new Date().toISOString();
				const row = await db.prepare(
					`INSERT INTO dm_e2e_keys (user_id, public_key, wrapped_private_key, salt, kdf_params, version, challenge, verifier, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
					 ON CONFLICT (user_id) DO UPDATE SET
						public_key = COALESCE(excluded.public_key, dm_e2e_keys.public_key),
						wrapped_private_key = excluded.wrapped_private_key,
						salt = excluded.salt,
						kdf_params = excluded.kdf_params,
						version = dm_e2e_keys.version + 1,
						challenge = excluded.challenge,
						verifier = excluded.verifier,
						prev_verifier = NULL,
						rotation_expires_at = NULL,
						updated_at = excluded.updated_at
					 RETURNING version`,
				).bind(
					userId,
					body.publicKey == null ? null : String(body.publicKey),
					String(body.wrappedPrivateKey),
					String(body.salt),
					body.kdfParams ? JSON.stringify(body.kdfParams) : null,
					String(body.challenge),
					String(body.verifier),
					now,
					now,
				).first();
				return json({ success: true, version: Number(row.version) });
			}

			if (method === 'POST' && pathname === '/dm-e2e-keys/challenge') {
				const body = await request.json();
				const userId = Number(body.userId);
				if (!Number.isInteger(userId) || userId < 0) return badRequest('userId is required');
				const columns = {
					challenge: 'challenge',
					verifier: 'verifier',
					prevVerifier: 'prev_verifier',
					rotationExpiresAt: 'rotation_expires_at',
				};
				const sets = [];
				const values = [];
				for (const [key, column] of Object.entries(columns)) {
					if (!(key in body)) continue;
					sets.push(`${column} = ?`);
					values.push(body[key] == null ? null : String(body[key]));
				}
				if (sets.length > 0) {
					await db.prepare(
						`UPDATE dm_e2e_keys SET ${sets.join(', ')}, updated_at = ? WHERE user_id = ?`,
					).bind(...values, new Date().toISOString(), userId).run();
				}
				return json({ success: true });
			}

			if (method === 'GET' && pathname === '/dm-e2e-session-state') {
				const userId = Number(url.searchParams.get('user_id'));
				const sessionHash = String(url.searchParams.get('session_hash') || '');
				if (!Number.isInteger(userId) || userId < 0 || !url.searchParams.has('session_hash')) {
					return badRequest('user_id and session_hash are required');
				}
				const row = await db.prepare(
					'SELECT failures, locked, pending_verifier, pending_expires_at, proved_version FROM dm_e2e_session_state WHERE user_id = ? AND session_hash = ?',
				).bind(userId, sessionHash).first();
				if (!row) return json(null);
				return json({
					failures: Number(row.failures),
					locked: Number(row.locked) === 1,
					pending_verifier: row.pending_verifier ? String(row.pending_verifier) : null,
					pending_expires_at: row.pending_expires_at ? String(row.pending_expires_at) : null,
					proved_version: Number(row.proved_version || 0),
				});
			}

			if (method === 'POST' && pathname === '/dm-e2e-session-state/pending-verifier') {
				const body = await request.json();
				const userId = Number(body.userId);
				if (!Number.isInteger(userId) || userId < 0 || !body.sessionHash) {
					return badRequest('userId, sessionHash and pending_verifier are required');
				}
				await db.prepare(
					`INSERT INTO dm_e2e_session_state (user_id, session_hash, pending_verifier, pending_expires_at, updated_at)
					 VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT (user_id, session_hash) DO UPDATE SET
						pending_verifier = excluded.pending_verifier,
						pending_expires_at = excluded.pending_expires_at,
						updated_at = excluded.updated_at`,
				).bind(userId, String(body.sessionHash), body.pending_verifier == null ? null : String(body.pending_verifier), body.expiresAt || null, new Date().toISOString()).run();
				return json({ success: true });
			}

			if (method === 'POST' && pathname === '/dm-e2e-session-state/failure') {
				const body = await request.json();
				const userId = Number(body.userId);
				const maxFailures = Number(body.maxFailures);
				if (!Number.isInteger(userId) || userId < 0 || !Number.isInteger(maxFailures) || maxFailures < 1
					|| typeof body.sessionHash !== 'string') {
					return badRequest('userId, sessionHash and maxFailures are required');
				}
				const row = await db.prepare(
					`INSERT INTO dm_e2e_session_state (user_id, session_hash, failures, locked, updated_at)
					 VALUES (?, ?, 1, ?, ?)
					 ON CONFLICT (user_id, session_hash) DO UPDATE SET
						failures = dm_e2e_session_state.failures + 1,
						locked = CASE WHEN dm_e2e_session_state.locked = 1
							OR dm_e2e_session_state.failures + 1 >= ? THEN 1 ELSE 0 END,
						updated_at = excluded.updated_at
					 RETURNING failures, locked`,
				).bind(userId, String(body.sessionHash), maxFailures <= 1 ? 1 : 0, new Date().toISOString(), maxFailures).first();
				return json({ failures: Number(row.failures), locked: Number(row.locked) === 1 });
			}

			if (method === 'POST' && pathname === '/dm-e2e-session-state/clear-failures') {
				const body = await request.json();
				const userId = Number(body.userId);
				if (!Number.isInteger(userId) || userId < 0) return badRequest('userId is required');
				if (body.sessionHash == null) {
					await db.prepare(
						'UPDATE dm_e2e_session_state SET failures = 0, locked = 0, updated_at = ? WHERE user_id = ?',
					).bind(new Date().toISOString(), userId).run();
				} else {
					await db.prepare(
						'UPDATE dm_e2e_session_state SET failures = 0, locked = 0, updated_at = ? WHERE user_id = ? AND session_hash = ?',
					).bind(new Date().toISOString(), userId, String(body.sessionHash)).run();
				}
				return json({ success: true });
			}

			if (method === 'POST' && pathname === '/dm-e2e-session-state/proved') {
				const body = await request.json();
				const userId = Number(body.userId);
				if (!Number.isInteger(userId) || userId < 0 || !body.sessionHash || !Number.isInteger(Number(body.version))) {
					return badRequest('userId, sessionHash and version are required');
				}
				await db.prepare(
					`INSERT INTO dm_e2e_session_state (user_id, session_hash, proved_version, updated_at)
					 VALUES (?, ?, ?, ?)
					 ON CONFLICT (user_id, session_hash) DO UPDATE SET
						proved_version = excluded.proved_version,
						updated_at = excluded.updated_at`,
				).bind(userId, String(body.sessionHash), Number(body.version), new Date().toISOString()).run();
				return json({ success: true });
			}

			if (method === 'GET' && pathname === '/dm-conversation-keys/state') {
				const dmId = String(url.searchParams.get('dm_id') || '');
				const userId = Number(url.searchParams.get('user_id'));
				if (!dmId || !Number.isInteger(userId) || userId < 0) return badRequest('dm_id and user_id are required');
				if (url.searchParams.get('current_only') === '1') {
					const { results } = await db.prepare(
						`SELECT version, user_id FROM dm_conversation_keys
						 WHERE dm_id = ?
						   AND version = (SELECT MAX(version) FROM dm_conversation_keys WHERE dm_id = ?)
						 ORDER BY user_id`,
					).bind(dmId, dmId).all();
					return json({
						current_version: results?.length ? Number(results[0].version) : 0,
						member_ids: (results || []).map((row) => Number(row.user_id)),
					});
				}
				const { results } = await db.prepare(
					'SELECT version, user_id, recipient_public_key FROM dm_conversation_keys WHERE dm_id = ? ORDER BY version, user_id',
				).bind(dmId).all();
				const versions = new Map();
				for (const row of results || []) {
					const version = Number(row.version);
					if (!versions.has(version)) versions.set(version, []);
					versions.get(version).push({ user_id: Number(row.user_id), recipient_public_key: String(row.recipient_public_key) });
				}
				const versionList = [...versions.entries()].map(([version, members]) => ({ version, members }));
				const currentVersion = versionList.length ? versionList[versionList.length - 1].version : 0;
				let mine = null;
				if (currentVersion > 0) {
					const row = await db.prepare(
						'SELECT version, wrapped_key, wrapper_public_key FROM dm_conversation_keys WHERE dm_id = ? AND version = ? AND user_id = ?',
					).bind(dmId, currentVersion, userId).first();
					if (row) {
						mine = { version: Number(row.version), wrapped_key: String(row.wrapped_key), wrapper_public_key: String(row.wrapper_public_key) };
					}
				}
				return json({ current_version: currentVersion, versions: versionList, mine });
			}

			if (method === 'GET' && pathname === '/dm-conversation-keys/one') {
				const dmId = String(url.searchParams.get('dm_id') || '');
				const version = Number(url.searchParams.get('version'));
				const userId = Number(url.searchParams.get('user_id'));
				if (!dmId || !Number.isInteger(version) || version < 1 || !Number.isInteger(userId) || userId < 0) {
					return badRequest('dm_id, version and user_id are required');
				}
				const row = await db.prepare(
					'SELECT version, wrapped_key, wrapper_public_key FROM dm_conversation_keys WHERE dm_id = ? AND version = ? AND user_id = ?',
				).bind(dmId, version, userId).first();
				if (!row) return json(null);
				return json({ version: Number(row.version), wrapped_key: String(row.wrapped_key), wrapper_public_key: String(row.wrapper_public_key) });
			}

			if (method === 'POST' && pathname === '/dm-conversation-keys') {
				const body = await request.json();
				const dmId = String(body.dmId || '');
				const version = Number(body.version);
				const entries = Array.isArray(body.entries) ? body.entries : [];
				if (!dmId || !Number.isInteger(version) || version < 1 || entries.length === 0) {
					return badRequest('dmId, version and entries are required');
				}
				const now = new Date().toISOString();
				const statements = [];
				if (body.createVersion === true) {
					const claim = crypto.randomUUID();
					statements.push(db.prepare(
						`INSERT INTO dm_conversation_key_versions (dm_id, version, created_by, claim, created_at)
						 SELECT ?, ?, ?, ?, ?
						 WHERE NOT EXISTS (SELECT 1 FROM dm_conversation_keys WHERE dm_id = ? AND version = ?)
						 ON CONFLICT (dm_id, version) DO NOTHING`,
					).bind(dmId, version, body.createdBy == null ? null : Number(body.createdBy), claim, now, dmId, version));
					for (const entry of entries) {
						statements.push(db.prepare(
							`INSERT INTO dm_conversation_keys (dm_id, version, user_id, wrapped_key, wrapper_public_key, recipient_public_key, created_at)
							 SELECT ?, ?, ?, ?, ?, ?, ?
							 WHERE EXISTS (SELECT 1 FROM dm_conversation_key_versions WHERE dm_id = ? AND version = ? AND claim = ?)
							 ON CONFLICT (dm_id, version, user_id) DO NOTHING`,
						).bind(dmId, version, Number(entry.userId), String(entry.wrappedKey), String(entry.wrapperPublicKey), String(entry.recipientPublicKey), now, dmId, version, claim));
					}
				} else {
					for (const entry of entries) {
						statements.push(db.prepare(
							`INSERT INTO dm_conversation_keys (dm_id, version, user_id, wrapped_key, wrapper_public_key, recipient_public_key, created_at)
							 VALUES (?, ?, ?, ?, ?, ?, ?)
							 ON CONFLICT (dm_id, version, user_id) DO NOTHING`,
						).bind(dmId, version, Number(entry.userId), String(entry.wrappedKey), String(entry.wrapperPublicKey), String(entry.recipientPublicKey), now));
					}
				}
				const results = await db.batch(statements);
				const created = results.slice(body.createVersion === true ? 1 : 0)
					.some((result) => Number(result?.meta?.changes || 0) > 0);
				return json({ created });
			}

			if (method === 'GET' && pathname === '/rewards/notification-epoch') {
				return json(await db.prepare('SELECT started_at FROM reward_badge_notification_epoch WHERE id = 1').first());
			}
			if (method === 'POST' && pathname === '/rewards/tenure-notification') {
				const { userId, months } = await request.json();
				if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isSafeInteger(months) || months < 1 || (months >= 12 && months % 12 !== 0)) {
					return badRequest('Invalid badge progress');
				}
				const result = await db.prepare(`INSERT INTO reward_tenure_notification_progress (user_id, months)
					SELECT u.id, ? FROM users u WHERE u.id = ? AND NOT EXISTS (
						SELECT 1 FROM json_each(u.reward_badges)
						WHERE CASE WHEN type = 'object' THEN json_extract(value, '$.revoked_reward') END = 'reward:months_with_nyaitter')
					ON CONFLICT(user_id) DO UPDATE SET months = excluded.months WHERE months < excluded.months`)
					.bind(months, userId).run();
				return json({ ok: true, recorded: Number(result?.meta?.changes || 0) > 0 });
			}
			if (method === 'POST' && pathname === '/notifications') {
				const body = await request.json();
				const userId = Number(body.userId);
				const type = String(body.type);
				const fromUserId = body.fromUserId != null ? Number(body.fromUserId) : (body.from_user_id != null ? Number(body.from_user_id) : null);
				const postId = body.postId != null ? Number(body.postId) : (body.target?.kind === 'post' ? Number(body.target.id) : null);
				const target = body.target ? JSON.stringify(body.target) : null;
				const message = typeof body.message === 'string' ? body.message : null;
				const now = body.createdAt ? new Date(body.createdAt).toISOString() : new Date().toISOString();
				const hasExplicitId = body.id != null && Number.isSafeInteger(Number(body.id)) && Number(body.id) > 0;

				const mapNotificationRow = (row) => (row ? {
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
					createdAt: row.created_at,
					created_at: row.created_at,
				} : null);

				// いいね通知は同じポストへの既存の行に集約する。
				if (!hasExplicitId && type === 'like' && postId != null && fromUserId != null) {
					const existing = await db.prepare(
						`SELECT * FROM notifications
						 WHERE user_id = ? AND type = 'like' AND post_id = ?
						 ORDER BY created_at DESC, id DESC
						 LIMIT 1`
					).bind(userId, postId).first();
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
						await db.prepare(
							`UPDATE notifications
							 SET from_user_id = ?, actors = ?, actor_count = ?, read = 0, clicked = 0, created_at = ?
							 WHERE id = ?`
						).bind(fromUserId, JSON.stringify(merged.actors), merged.actorCount, now, Number(existing.id)).run();
						const row = await db.prepare('SELECT * FROM notifications WHERE id = ?').bind(Number(existing.id)).first();
						return json(mapNotificationRow(row));
					}
				}

				let actors = null;
				let actorCount = null;
				if (body.actors != null || body.actorCount != null || body.actor_count != null) {
					actors = normalizeNotificationActors(body.actors);
					actorCount = Number(body.actorCount ?? body.actor_count);
					if (!Number.isInteger(actorCount) || actorCount < actors.length) actorCount = actors.length;
				} else if (type === 'like' && fromUserId != null) {
					actors = [fromUserId];
					actorCount = 1;
				}

				let createdId;
				if (hasExplicitId) {
					createdId = Number(body.id);
					await db.prepare(
						`INSERT INTO notifications (id, user_id, type, from_user_id, post_id, target, message, read, clicked, created_at, actors, actor_count)
						 VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`
					).bind(createdId, userId, type, fromUserId, postId, target, message, now, actors ? JSON.stringify(actors) : null, actorCount).run();
				} else {
					const res = await db.prepare(
						`INSERT INTO notifications (user_id, type, from_user_id, post_id, target, message, read, clicked, created_at, actors, actor_count)
						 VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`
					).bind(userId, type, fromUserId, postId, target, message, now, actors ? JSON.stringify(actors) : null, actorCount).run();
					createdId = res.meta.last_row_id;
				}

				const row = await db.prepare('SELECT * FROM notifications WHERE id = ?').bind(createdId).first();
				return json(mapNotificationRow(row));
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/notifications$/)) {
				const userId = Number(pathname.split('/')[2]);
				const limit = Math.min(Number(url.searchParams.get('limit') || 50), 200);
				const offset = Number(url.searchParams.get('offset') || 0);
				const types = String(url.searchParams.get('types') || '').split(',').map((type) => type.trim()).filter(Boolean);
				const fromUserIds = String(url.searchParams.get('from_user_ids') || '').split(',').map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0);
				const conditions = ['user_id = ?', 'NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.user_id = ? AND m.muted_user_id = notifications.from_user_id)'];
				const binds = [userId, userId];
				if (types.length) {
					conditions.push(`type IN (${types.map(() => '?').join(', ')})`);
					binds.push(...types);
				}
				if (fromUserIds.length) {
					conditions.push(`(from_user_id IN (${fromUserIds.map(() => '?').join(', ')})
						OR EXISTS (SELECT 1 FROM json_each(actors) WHERE value IN (${fromUserIds.map(() => '?').join(', ')})))`);
					binds.push(...fromUserIds, ...fromUserIds);
				}
				const sinceParam = url.searchParams.get('since');
				const sinceDate = sinceParam ? new Date(sinceParam) : null;
				if (sinceDate && !Number.isNaN(sinceDate.getTime())) {
					conditions.push('created_at > ?');
					binds.push(sinceDate.toISOString());
				}
				binds.push(limit, offset);

				const { results } = await db.prepare(
					`SELECT * FROM notifications WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
				).bind(...binds).all();

				return json((results || []).map((r) => ({
					...r,
					target: parseJsonSafe(r.target, null),
					actors: normalizeNotificationActors(r.actors),
					actorCount: r.actor_count != null ? Number(r.actor_count) : null,
					actor_count: r.actor_count != null ? Number(r.actor_count) : null,
					read: Boolean(r.read),
					clicked: Boolean(r.clicked),
				})));
			}

			if (method === 'POST' && pathname.match(/^\/notifications\/(\d+)\/read$/)) {
				const id = Number(pathname.split('/')[2]);
				await db.prepare('UPDATE notifications SET read = 1 WHERE id = ?').bind(id).run();
				return json({ success: true });
			}

			if (method === 'POST' && pathname.match(/^\/notifications\/(\d+)\/click$/)) {
				const id = Number(pathname.split('/')[2]);
				await db.prepare('UPDATE notifications SET clicked = 1 WHERE id = ?').bind(id).run();
				return json({ success: true });
			}

			if (method === 'POST' && pathname === '/notifications/unread-counts') {
				const body = await request.json();
				const ids = [...new Set((Array.isArray(body.userIds) ? body.userIds : [])
					.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
				if (ids.length === 0) return json({ counts: {} });
				const placeholders = ids.map(() => '?').join(', ');
				const { results } = await db.prepare(
					`SELECT n.user_id, COUNT(*) as count FROM notifications n
					 WHERE n.user_id IN (${placeholders}) AND n.read = 0
					   AND NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.user_id = n.user_id AND m.muted_user_id = n.from_user_id)
					 GROUP BY n.user_id`,
				).bind(...ids).all();
				const counts = {};
				for (const id of ids) counts[id] = 0;
				for (const row of (results || [])) counts[Number(row.user_id)] = Number(row.count || 0);
				return json({ counts });
			}

			if (method === 'GET' && pathname.match(/^\/notifications\/(\d+)$/)) {
				const id = Number(pathname.split('/')[2]);
				const row = await db.prepare('SELECT * FROM notifications WHERE id = ?').bind(id).first();
				return json(row ? {
					...row,
					target: parseJsonSafe(row.target, null),
					actors: normalizeNotificationActors(row.actors),
					actorCount: row.actor_count != null ? Number(row.actor_count) : null,
					actor_count: row.actor_count != null ? Number(row.actor_count) : null,
					read: Boolean(row.read),
					clicked: Boolean(row.clicked),
				} : null);
			}

			if (method === 'POST' && pathname.match(/^\/notifications\/(\d+)\/delete$/)) {
				const id = Number(pathname.split('/')[2]);
				const res = await db.prepare('DELETE FROM notifications WHERE id = ?').bind(id).run();
				return json({ success: res.meta.changes > 0 });
			}

					if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/notifications\/read-group$/)) {
						const userId = Number(pathname.split('/')[2]);
						const ids = (await request.json())?.notificationIds;
						if (!Array.isArray(ids) || ids.length < 1 || ids.length > 100
							|| ids.some(id => !Number.isSafeInteger(id) || id <= 0)) {
							return json({ error: 'Invalid notificationIds' }, 400);
						}
						await db.prepare('UPDATE notifications SET read = 1 WHERE user_id = ? AND id IN (SELECT value FROM json_each(?)) AND read = 0')
							.bind(userId, JSON.stringify(ids)).run();
						return json({ success: true });
					}

					if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/notifications\/read-all$/)) {
						const userId = Number(pathname.split('/')[2]);
						await db.prepare('UPDATE notifications SET read = 1 WHERE user_id = ? AND read = 0').bind(userId).run();
						return json({ success: true });
					}

					if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/notifications\/click-all$/)) {
						const userId = Number(pathname.split('/')[2]);
						await db.prepare('UPDATE notifications SET read = 1, clicked = 1 WHERE user_id = ? AND (read = 0 OR clicked = 0)').bind(userId).run();
						return json({ success: true });
					}

					if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/notifications\/read-by-post$/)) {
						const userId = Number(pathname.split('/')[2]);
						const body = await request.json();
						const postId = Number(body.postId);
						if (Number.isSafeInteger(postId) && postId > 0) {
							await db.prepare('UPDATE notifications SET read = 1, clicked = 1 WHERE user_id = ? AND (read = 0 OR clicked = 0) AND (post_id = ? OR post_id IN (SELECT id FROM posts WHERE reply_to = ? OR repost_to = ?))').bind(userId, postId, postId, postId).run();
						}
						return json({ success: true });
					}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/notifications\/unread-count$/)) {
				const userId = Number(pathname.split('/')[2]);
				const row = await db.prepare('SELECT COUNT(*) as count FROM notifications WHERE user_id = ? AND read = 0 AND NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.user_id = ? AND m.muted_user_id = notifications.from_user_id)').bind(userId, userId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/push-subscriptions$/)) {
				const userId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const endpoint = String(body.endpoint);
				const expirationTime = body.expirationTime != null ? Number(body.expirationTime) : null;
				const p256dh = String(body.keys?.p256dh || '');
				const auth = String(body.keys?.auth || '');
				const sessionToken = body.sessionToken != null ? String(body.sessionToken) : null;
				const now = new Date().toISOString();

				await db.prepare(
					`INSERT INTO push_subscriptions (user_id, endpoint, expiration_time, p256dh, auth, session_token, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(user_id, endpoint) DO UPDATE SET
					   expiration_time = excluded.expiration_time,
					   p256dh = excluded.p256dh,
					   auth = excluded.auth,
					   session_token = COALESCE(excluded.session_token, push_subscriptions.session_token),
					   updated_at = excluded.updated_at`
				).bind(userId, endpoint, expirationTime, p256dh, auth, sessionToken, now, now).run();

				return json({ userId, endpoint, expirationTime, keys: { p256dh, auth }, sessionToken });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/push-subscriptions\/count$/)) {
				const userId = Number(pathname.split('/')[2]);
				const row = await db.prepare('SELECT COUNT(*) as count FROM push_subscriptions WHERE user_id = ?').bind(userId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/push-subscriptions$/)) {
				const userId = Number(pathname.split('/')[2]);
				const { results } = await db.prepare('SELECT endpoint, expiration_time, p256dh, auth, session_token FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC').bind(userId).all();
				return json((results || []).map((r) => ({
					endpoint: r.endpoint,
					expirationTime: r.expiration_time ? Number(r.expiration_time) : null,
					keys: { p256dh: r.p256dh, auth: r.auth },
					sessionToken: r.session_token || null,
				})));
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/push-subscriptions\/exists$/)) {
				const userId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const row = await db.prepare('SELECT 1 AS found FROM push_subscriptions WHERE user_id = ? AND endpoint = ? LIMIT 1').bind(userId, String(body.endpoint)).first();
				return json({ exists: Boolean(row) });
			}

			if (method === 'POST' && pathname.match(/^\/users\/(\d+)\/push-subscriptions\/delete$/)) {
				const userId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const endpoint = String(body.endpoint);
				const res = await db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').bind(userId, endpoint).run();
				return json({ success: res.meta.changes > 0 });
			}

			if (method === 'POST' && pathname === '/daily-ranking/refresh') {
				const {day,asOf,cutoff}=await request.json();
				if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(asOf))
					|| new Date(asOf).toISOString().slice(0,10)!==day
					|| new Date(Date.parse(asOf)-6*86400000).toISOString().slice(0,10)!==cutoff) return badRequest('Invalid ranking day');
				if (!await db.prepare('SELECT 1 FROM daily_ranking_days WHERE day=?').bind(day).first()) {
					const buildId=dailyRankingSql.RATE_BUILD_PREFIX+crypto.randomUUID();
					await db.batch([
						db.prepare('INSERT INTO daily_ranking_days(day,as_of,build_id) VALUES (?,?,?) ON CONFLICT(day) DO NOTHING').bind(day,asOf,buildId),
						db.prepare(dailyRankingSql.snapshotSql(false)).bind(day,buildId),
						db.prepare('DELETE FROM daily_ranking_days WHERE day<?').bind(cutoff),
					]);
				}
				return json({success:true});
			}
			if (method === 'GET' && pathname === '/daily-ranking/board') {
				const scope=url.searchParams.get('scope'), metric=url.searchParams.get('metric'), id=Number(url.searchParams.get('id'));
				if (!dailyRankingSql.validBoard(scope,metric) || !Number.isSafeInteger(id) || id<0) return badRequest('Invalid ranking');
				return json((await db.prepare(dailyRankingSql.readSql(false,scope)).bind(metric,id).all()).results);
			}
			if (method === 'GET' && pathname === '/daily-ranking/podium') {
				return json((await db.prepare(dailyRankingSql.podiumSql(false)).all()).results);
			}

			if (method === 'GET' && pathname.startsWith('/ranking/')) {
				const type = decodeURIComponent(pathname.slice('/ranking/'.length));
				const limit = Math.min(Number(url.searchParams.get('limit') || 50), 100);

				let sql = '';
				if (type === 'followers') {
					sql = `SELECT u.id AS user_id, u.name, u.scid, u.handle_id, u.icon_data,
						   COUNT(f.follower_id) AS follower_count
						   FROM users u LEFT JOIN follows f ON f.following_id = u.id WHERE u.id > 0 AND (u.shadow IS NULL OR u.shadow = 0) AND (u.freeze IS NULL OR u.freeze = '') AND (u.auth_provider IS NULL OR u.auth_provider <> 'imposter')
						   GROUP BY u.id ORDER BY follower_count DESC, u.id ASC LIMIT ?`;
				} else if (type === 'posts') {
					sql = `SELECT u.id AS user_id, u.name, u.scid, u.handle_id, u.icon_data,
						   COUNT(p.id) AS post_count
						   FROM users u LEFT JOIN posts p ON p.user_id = u.id WHERE u.id > 0 AND (u.shadow IS NULL OR u.shadow = 0) AND (u.freeze IS NULL OR u.freeze = '') AND (u.auth_provider IS NULL OR u.auth_provider <> 'imposter')
						   GROUP BY u.id ORDER BY post_count DESC, u.id ASC LIMIT ?`;
				} else if (type === 'likes') {
					sql = `SELECT u.id AS user_id, u.name, u.scid, u.handle_id, u.icon_data,
						   COALESCE(SUM(p.like_count), 0) AS like_count
						   FROM users u
						   LEFT JOIN posts p ON p.user_id = u.id WHERE u.id > 0 AND (u.shadow IS NULL OR u.shadow = 0) AND (u.freeze IS NULL OR u.freeze = '') AND (u.auth_provider IS NULL OR u.auth_provider <> 'imposter')
						   GROUP BY u.id ORDER BY like_count DESC, u.id ASC LIMIT ?`;
				} else if (type === 'stars') {
					sql = `SELECT u.id AS user_id, u.name, u.scid, u.handle_id, u.icon_data,
						   COALESCE(SUM(p.star_count), 0) AS star_count
						   FROM users u
						   LEFT JOIN posts p ON p.user_id = u.id WHERE u.id > 0 AND (u.shadow IS NULL OR u.shadow = 0) AND (u.freeze IS NULL OR u.freeze = '') AND (u.auth_provider IS NULL OR u.auth_provider <> 'imposter')
						   GROUP BY u.id ORDER BY star_count DESC, u.id ASC LIMIT ?`;
				} else {
					return badRequest('Invalid ranking type');
				}

				const { results } = await db.prepare(sql).bind(limit).all();
				return json(results || []);
			}

			if (method === 'GET' && pathname.match(/^\/users\/(\d+)\/ranking\/([^/]+)$/)) {
				const parts = pathname.split('/');
				const userId = Number(parts[2]);
				const type = decodeURIComponent(parts[4]);

				let sql = '';
				const metricField = type === 'followers' ? 'follower_count' : (type === 'posts' ? 'post_count' : (type === 'likes' ? 'like_count' : 'star_count'));

				if (type === 'followers') {
					sql = `SELECT rank, follower_count FROM (
						   SELECT u.id, COUNT(f.follower_id) AS follower_count,
						     ROW_NUMBER() OVER (ORDER BY COUNT(f.follower_id) DESC, u.id ASC) AS rank
						   FROM users u LEFT JOIN follows f ON f.following_id = u.id WHERE u.id > 0 AND (u.shadow IS NULL OR u.shadow = 0) AND (u.freeze IS NULL OR u.freeze = '') AND (u.auth_provider IS NULL OR u.auth_provider <> 'imposter') GROUP BY u.id
					) WHERE id = ?`;
				} else if (type === 'posts') {
					sql = `SELECT rank, post_count FROM (
						   SELECT u.id, COUNT(p.id) AS post_count,
						     ROW_NUMBER() OVER (ORDER BY COUNT(p.id) DESC, u.id ASC) AS rank
						   FROM users u LEFT JOIN posts p ON p.user_id = u.id WHERE u.id > 0 AND (u.shadow IS NULL OR u.shadow = 0) AND (u.freeze IS NULL OR u.freeze = '') AND (u.auth_provider IS NULL OR u.auth_provider <> 'imposter') GROUP BY u.id
					) WHERE id = ?`;
				} else if (type === 'likes') {
					sql = `SELECT rank, like_count FROM (
						   SELECT u.id, COALESCE(SUM(p.like_count), 0) AS like_count,
						     ROW_NUMBER() OVER (ORDER BY COALESCE(SUM(p.like_count), 0) DESC, u.id ASC) AS rank
						   FROM users u
						   LEFT JOIN posts p ON p.user_id = u.id WHERE u.id > 0 AND (u.shadow IS NULL OR u.shadow = 0) AND (u.freeze IS NULL OR u.freeze = '') AND (u.auth_provider IS NULL OR u.auth_provider <> 'imposter')
						   GROUP BY u.id
					) WHERE id = ?`;
				} else if (type === 'stars') {
					sql = `SELECT rank, star_count FROM (
						   SELECT u.id, COALESCE(SUM(p.star_count), 0) AS star_count,
						     ROW_NUMBER() OVER (ORDER BY COALESCE(SUM(p.star_count), 0) DESC, u.id ASC) AS rank
						   FROM users u
						   LEFT JOIN posts p ON p.user_id = u.id WHERE u.id > 0 AND (u.shadow IS NULL OR u.shadow = 0) AND (u.freeze IS NULL OR u.freeze = '') AND (u.auth_provider IS NULL OR u.auth_provider <> 'imposter')
						   GROUP BY u.id
					) WHERE id = ?`;
				} else {
					return badRequest('Invalid ranking type');
				}

				const row = await db.prepare(sql).bind(userId).first();
				if (row) return json(row);
				// ランキング対象外のユーザーでも、自分の件数だけは返す。
				const ownSql = {
					followers: 'SELECT COUNT(f.follower_id) AS cnt FROM users u LEFT JOIN follows f ON f.following_id = u.id WHERE u.id = ? GROUP BY u.id',
					posts: 'SELECT COUNT(p.id) AS cnt FROM users u LEFT JOIN posts p ON p.user_id = u.id WHERE u.id = ? GROUP BY u.id',
					likes: 'SELECT COALESCE(SUM(p.like_count), 0) AS cnt FROM users u LEFT JOIN posts p ON p.user_id = u.id WHERE u.id = ? GROUP BY u.id',
					stars: 'SELECT COALESCE(SUM(p.star_count), 0) AS cnt FROM users u LEFT JOIN posts p ON p.user_id = u.id WHERE u.id = ? GROUP BY u.id',
				}[type];
				const own = ownSql ? await db.prepare(ownSql).bind(userId).first() : null;
				return json({ rank: null, [metricField]: Number(own?.cnt || 0) });
			}

			if (method === 'POST' && pathname === '/logs') {
				const body = await request.json();
				const scratchId = body.scratch_id || '';
				const nyaitterId = body.nyaitter_id != null ? Number(body.nyaitter_id) : null;
				const maskedIpUuid = body.masked_ip_uuid || '';
				const logTime = new Date().toISOString();

				await db.prepare('INSERT INTO logs (scratch_id, nyaitter_id, masked_ip_uuid, log_time) VALUES (?, ?, ?, ?)').bind(scratchId, nyaitterId, maskedIpUuid, logTime).run();
				return json({ success: true });
			}

			if (method === 'GET' && pathname === '/logs') {
				const limit = Math.min(Number(url.searchParams.get('limit') || 20), 100);
				const offset = Number(url.searchParams.get('offset') || 0);
				const { results } = await db.prepare('SELECT * FROM logs ORDER BY log_time DESC LIMIT ? OFFSET ?').bind(limit, offset).all();
				return json(results || []);
			}

			// ==================== Polls ====================

			if (method === 'POST' && pathname === '/polls') {
				const body = await request.json();
				const pollId = Number(body.id) || Number(`${Date.now() % 1000000000}${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`);
				const postId = Number(body.postId ?? body.post_id);
				const userId = Number(body.userId ?? body.user_id);
				const title = String(body.title || '').trim() || '投票';
				// 選択肢IDは保存時に連番へそろえる。指定値の重複や「その他」との衝突を残さない。
				const normOptions = Array.isArray(body.options)
					? body.options
						.map((opt) => String(opt && typeof opt === 'object' ? (opt.text ?? '') : opt).trim())
						.filter((text) => text.length > 0)
						.map((text, idx) => ({ id: idx + 1, text }))
					: [];
				if (normOptions.length < 2) return badRequest('投票には最低2つの選択肢が必要です');
				const options = JSON.stringify(normOptions);
				const allowMultiple = body.allowMultiple || body.allow_multiple ? 1 : 0;
				const allowOther = body.allowOther || body.allow_other ? 1 : 0;
				const showResultsBeforeVoting = body.showResultsBeforeVoting !== false && body.show_results_before_voting !== false ? 1 : 0;
				const expiresAt = body.expiresAt || body.expires_at || null;
				const now = new Date().toISOString();

				await db.prepare(
					`INSERT INTO polls (id, post_id, user_id, title, options, allow_multiple, allow_other, show_results_before_voting, expires_at, closed, closed_notified, created_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`
				).bind(pollId, postId, userId, title, options, allowMultiple, allowOther, showResultsBeforeVoting, expiresAt, now).run();

				const created = await db.prepare('SELECT * FROM polls WHERE id = ?').bind(pollId).first();
				return json(formatD1PollRow(created, null, userId));
			}

			if (method === 'GET' && pathname.match(/^\/polls\/(\d+)$/)) {
				const pollId = Number(pathname.split('/')[2]);
				if (url.searchParams.get('postIdOnly') === 'true') {
					const poll = await db.prepare('SELECT post_id FROM polls WHERE id = ?').bind(pollId).first();
					return poll ? json(poll) : notFound('Poll not found');
				}
				const currentUserId = url.searchParams.get('currentUserId') != null ? Number(url.searchParams.get('currentUserId')) : null;
				const poll = await db.prepare('SELECT * FROM polls WHERE id = ?').bind(pollId).first();
				if (!poll) return notFound('Poll not found');
				const aggregates = await fetchD1PollVoteAggregates(db, [poll.id], currentUserId);
				return json(formatD1PollRow(poll, aggregates.get(Number(poll.id)), currentUserId));
			}

			if (method === 'GET' && pathname === '/polls/by-ids') {
				const rawPollIds = url.searchParams.get('pollIds') || '';
				const currentUserId = url.searchParams.get('currentUserId') != null ? Number(url.searchParams.get('currentUserId')) : null;
				const pollIds = rawPollIds.split(',').map(Number).filter(Number.isSafeInteger);
				if (pollIds.length === 0) return json([]);

				const placeholders = pollIds.map(() => '?').join(', ');
				const { results: polls } = await db.prepare(`SELECT * FROM polls WHERE id IN (${placeholders})`).bind(...pollIds).all();
				if (!polls || polls.length === 0) return json([]);

				const aggregates = await fetchD1PollVoteAggregates(db, polls.map((p) => p.id), currentUserId);
				const formattedList = polls.map((p) => formatD1PollRow(p, aggregates.get(Number(p.id)), currentUserId)).filter(Boolean);
				return json(formattedList);
			}

			if (method === 'POST' && pathname.match(/^\/polls\/(\d+)\/vote$/)) {
				const pollId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId ?? body.user_id);
				const poll = await db.prepare('SELECT * FROM polls WHERE id = ?').bind(pollId).first();
				if (!poll) return notFound('Poll not found');

				const isExpired = Boolean(poll.expires_at && new Date(poll.expires_at) <= new Date()) || Boolean(poll.closed);
				if (isExpired) return badRequest('この投票は既に終了しています');

				// 他のアダプタと同じく、実在する選択肢だけを重複なく受け付け、
				// 単一選択では先頭の1件だけを残す。有効な選択がない投票で
				// 既存の投票を消さない。
				const rawOptionIds = Array.isArray(body.optionIds) ? body.optionIds : [];
				if (rawOptionIds.length > 50000) return badRequest('投票の選択肢が多すぎます');
				let pollOptions = [];
				try { pollOptions = JSON.parse(poll.options || '[]'); } catch (_) { pollOptions = []; }
				const validOptionIds = new Set(
					(Array.isArray(pollOptions) ? pollOptions : []).map((option) => Number(option?.id)),
				);
				if (poll.allow_other) validOptionIds.add(-1);
				const seenOptionIds = new Set();
				let optionIds = [];
				for (const rawOptionId of rawOptionIds) {
					const optionId = Number(rawOptionId);
					if (!Number.isInteger(optionId) || !validOptionIds.has(optionId) || seenOptionIds.has(optionId)) continue;
					seenOptionIds.add(optionId);
					optionIds.push(optionId);
				}
				if (!poll.allow_multiple) optionIds = optionIds.slice(0, 1);
				if (optionIds.length === 0) return badRequest('有効な選択肢がありません');
				const otherText = optionIds.includes(-1) && body.otherText
					? String(body.otherText).trim().slice(0, 200)
					: null;
				const now = new Date().toISOString();

				// D1Adapter が送る投票行 ID を使う。無ければ12桁の乱数で作る。
				const sentVotes = Array.isArray(body.votes) ? body.votes : [];
				const voteIdByOption = new Map();
				for (const vote of sentVotes) {
					const voteOptionId = Number(vote?.optionId);
					const voteId = Number(vote?.id);
					if (Number.isInteger(voteOptionId) && Number.isInteger(voteId) && voteId > 0) {
						voteIdByOption.set(voteOptionId, voteId);
					}
				}
				const voteIdFor = (optId) => voteIdByOption.get(optId)
					?? 100000000000 + Math.floor(Math.random() * 900000000000);

				// 削除と挿入を1つの batch にまとめる。分けると途中で他の投票が割り込み、票が合成・消失する。
				await db.batch([
					db.prepare('DELETE FROM poll_votes WHERE poll_id = ? AND user_id = ?').bind(poll.id, userId),
					...optionIds.map((optId) => db.prepare(
						'INSERT INTO poll_votes (id, poll_id, user_id, option_id, other_text, created_at) VALUES (?, ?, ?, ?, ?, ?)'
					).bind(voteIdFor(optId), poll.id, userId, optId, optId === -1 ? otherText : null, now)),
				]);

				const aggregates = await fetchD1PollVoteAggregates(db, [poll.id], userId);
				return json(formatD1PollRow(poll, aggregates.get(Number(poll.id)), userId));
			}

			if (method === 'GET' && pathname === '/polls/expired-unnotified') {
				const now = new Date().toISOString();
				const { results } = await db.prepare('SELECT * FROM polls WHERE expires_at IS NOT NULL AND expires_at <= ? AND closed_notified = 0 LIMIT 50').bind(now).all();
				return json(results || []);
			}

			if (method === 'POST' && pathname.match(/^\/polls\/(\d+)\/mark-notified$/)) {
				const pollId = Number(pathname.split('/')[2]);
				await db.prepare('UPDATE polls SET closed_notified = 1 WHERE id = ?').bind(pollId).run();
				return json({ success: true });
			}

			if (method === 'GET' && pathname.match(/^\/polls\/(\d+)\/voters$/)) {
				const pollId = Number(pathname.split('/')[2]);
				const limit = Math.max(1, Math.min(Math.trunc(Number(url.searchParams.get('limit'))) || 500, 1000));
				const offset = Math.max(0, Math.trunc(Number(url.searchParams.get('offset'))) || 0);
				const { results } = await db.prepare(
					`SELECT DISTINCT user_id
					 FROM poll_votes
					 WHERE poll_id = ?
					 ORDER BY user_id LIMIT ? OFFSET ?`
				).bind(pollId, limit, offset).all();
				return json((results || []).map((row) => Number(row.user_id)));
			}

			// ==================== Post Activities ====================

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/stars$/)) {
				const postId = Number(pathname.split('/')[2]);
				const limit = Math.min(Number(url.searchParams.get('limit') || 50), 100);
				const { results } = await db.prepare(
					`SELECT u.id AS user_id, u.name, u.handle, u.icon_data, u.verify, u.admin, u.bio, s.created_at AS starred_at
					 FROM stars s
					 JOIN users u ON u.id = s.user_id
					 WHERE s.post_id = ?
					 ORDER BY s.created_at DESC LIMIT ?`
				).bind(postId, limit).all();
				return json((results || []).map((row) => ({
					user_id: Number(row.user_id),
					id: Number(row.user_id),
					name: row.name,
					handle: row.handle,
					icon_data: row.icon_data,
					verify: Boolean(row.verify),
					admin: Boolean(row.admin),
					bio: row.bio,
					starred_at: row.starred_at ?? null,
				})));
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/quotes$/)) {
				const postId = Number(pathname.split('/')[2]);
				const limit = Math.min(Number(url.searchParams.get('limit') || 50), 100);
				const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
				const { results } = await db.prepare(
					`SELECT p.*
					 FROM posts p
					 WHERE p.repost_to = ? AND p.content != ''
					 ORDER BY p.created_at DESC LIMIT ? OFFSET ?`
				).bind(postId, limit, offset).all();
				return json((results || []).map(normalizePostRow));
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/quotes\/count$/)) {
				const postId = Number(pathname.split('/')[2]);
				const row = await db.prepare(
					`SELECT COUNT(*) as count FROM posts p
					 WHERE p.repost_to = ? AND p.content != ''`
				).bind(postId).first();
				return json({ count: Number(row?.count || 0) });
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/likes$/)) {
				const postId = Number(pathname.split('/')[2]);
				const limit = Math.min(Number(url.searchParams.get('limit') || 50), 100);
				const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
				const { results } = await db.prepare(
					`SELECT u.id AS user_id, u.name, u.handle, u.icon_data, u.verify, u.admin, u.bio, l.created_at AS liked_at
					 FROM likes l
					 JOIN users u ON u.id = l.user_id
					 WHERE l.post_id = ?
					 ORDER BY l.created_at DESC NULLS LAST, l.user_id DESC LIMIT ? OFFSET ?`
				).bind(postId, limit, offset).all();
				return json((results || []).map((row) => ({
					user_id: Number(row.user_id),
					id: Number(row.user_id),
					name: row.name,
					handle: row.handle,
					icon_data: row.icon_data,
					verify: Boolean(row.verify),
					admin: Boolean(row.admin),
					bio: row.bio,
					liked_at: row.liked_at ?? null,
				})));
			}

			// ==================== Community Notes ====================
			if (method==='POST' && pathname==='/reputation/selection-keys') {
				const body=await request.json();const ids=JSON.stringify((body.ids || []).map(Number).filter(id=>Number.isSafeInteger(id)&&id>0).slice(0,2000));
				const result=await db.batch([db.prepare('INSERT OR IGNORE INTO note_selection_identities(user_id,selection_key) SELECT id,lower(hex(randomblob(16))) FROM users WHERE id IN (SELECT value FROM json_each(?))').bind(ids),db.prepare('SELECT user_id,selection_key FROM note_selection_identities WHERE user_id IN (SELECT value FROM json_each(?))').bind(ids)]);
				return json(Object.fromEntries(result[1].results.map(r=>[Number(r.user_id),r.selection_key])));
			}
			if (method==='POST' && pathname==='/reputation/claim-reviewer-outcome') {
				const body=await request.json();const row=await db.prepare('SELECT note_id FROM reviewer_outcome_claims WHERE user_id=? AND author_id=? AND day=?').bind(Number(body.userId),Number(body.authorId),String(body.day)).first();
				return json(Number(row?.note_id)===Number(body.noteId));
			}
			if (method==='POST' && pathname==='/reputation/context') {
				const body=await request.json(); const ids=[...new Set((body.ids || []).map(Number).filter(id=>Number.isSafeInteger(id)&&id>0))].slice(0,502);
				if (!ids.length) return json({users:[],profiles:{},edges:[]});
				const slots='SELECT value FROM json_each(?)'; const encoded=JSON.stringify(ids);
				if (body.displayOnly === true) {
					if (body.profilesOnly === true) {
						const profiles = await db.prepare(reputationStorage.reputationProfileQuery('sqlite',true)).bind(encoded).all();
						const byUser = {};
						for (const row of profiles.results) { byUser[row.user_id] ||= {}; Object.assign(byUser[row.user_id], reputationStorage.profileFromRows([row])); }
						return json({ users: [], profiles: byUser });
					}
					const [users, profiles] = await db.batch([
						db.prepare('SELECT id,settings FROM users WHERE id IN (' + slots + ')').bind(encoded),
						db.prepare(reputationStorage.reputationProfileQuery('sqlite',true)).bind(encoded),
					]);
					const byUser = {};
					for (const row of profiles.results) { byUser[row.user_id] ||= {}; Object.assign(byUser[row.user_id], reputationStorage.profileFromRows([row])); }
					return json({ users: users.results.map(user => ({ ...user, settings: parseJsonMaybe(user.settings, {}) })), profiles: byUser });
				}
				const [users,profiles,edges]=await db.batch([
				 db.prepare(`SELECT * FROM users WHERE id IN (${slots})`).bind(encoded),
				 db.prepare(reputationStorage.reputationProfileQuery('sqlite',true)).bind(encoded),
				 db.prepare(`SELECT follower_id AS a,following_id AS b FROM follows WHERE follower_id IN (${slots}) AND following_id IN (${slots}) UNION SELECT a.user_id,b.user_id FROM group_memberships a JOIN group_memberships b ON a.group_id=b.group_id WHERE a.user_id IN (${slots}) AND b.user_id IN (${slots}) AND a.status='active' AND b.status='active'`).bind(encoded,encoded,encoded,encoded)]);
				const byUser={}; for (const row of profiles.results) {byUser[row.user_id] ||= {};Object.assign(byUser[row.user_id],reputationStorage.profileFromRows([row]));}
				return json({users:users.results.map(u=>({...u,settings:parseJsonMaybe(u.settings,{}),block:parseJsonMaybe(u.block,[])})),profiles:byUser,edges:edges.results.map(r=>[Number(r.a),Number(r.b)])});
			}
			if(method==='POST'&&pathname==='/community-notes/relevance-context'){
				const body=await request.json(),ids=[...new Set((body.userIds||[]).map(Number).filter(id=>Number.isSafeInteger(id)&&id>0))].slice(0,102),authorId=Number(body.authorId);
				if(!Number.isSafeInteger(authorId)||authorId<=0||!ids.length)return json({users:[],followingByUser:{},sharedUserIds:[]});
				const encoded=JSON.stringify([...new Set([...ids,authorId])]),candidateIds=JSON.stringify(ids);
				const [users,relations]=await db.batch([
					db.prepare('SELECT * FROM users WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))').bind(encoded),
					db.prepare(`WITH candidates AS (SELECT CAST(value AS INTEGER) AS user_id FROM json_each(?)), counts AS (
						SELECT follower_id,COUNT(*) AS total FROM follows WHERE follower_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) GROUP BY follower_id
					), overlaps AS (
						SELECT f.follower_id AS user_id,COUNT(*) AS total FROM follows f JOIN follows a ON a.following_id=f.following_id AND a.follower_id=? WHERE f.follower_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?)) GROUP BY f.follower_id
					), shared AS (
						SELECT CAST(c.value AS INTEGER) AS user_id FROM json_each(?) c WHERE
						EXISTS(SELECT 1 FROM group_memberships a JOIN group_memberships b ON a.group_id=b.group_id WHERE a.user_id=CAST(c.value AS INTEGER) AND b.user_id=? AND a.status='active' AND b.status='active') OR
						EXISTS(SELECT 1 FROM dm_channels d WHERE EXISTS(SELECT 1 FROM json_each(d.participants) p WHERE CAST(p.value AS INTEGER)=CAST(c.value AS INTEGER)) AND EXISTS(SELECT 1 FROM json_each(d.participants) p WHERE CAST(p.value AS INTEGER)=?)) OR
						EXISTS(SELECT 1 FROM group_dms d WHERE EXISTS(SELECT 1 FROM json_each(d.member) p WHERE CAST(p.value AS INTEGER)=CAST(c.value AS INTEGER)) AND EXISTS(SELECT 1 FROM json_each(d.member) p WHERE CAST(p.value AS INTEGER)=?))
					), totals AS (SELECT candidates.user_id,COALESCE(user_count.total,0) AS user_total,COALESCE(author_count.total,0) AS author_total,COALESCE(overlaps.total,0) AS overlap,shared.user_id IS NOT NULL AS shared FROM candidates
						LEFT JOIN counts user_count ON user_count.follower_id=candidates.user_id LEFT JOIN counts author_count ON author_count.follower_id=? LEFT JOIN overlaps ON overlaps.user_id=candidates.user_id LEFT JOIN shared ON shared.user_id=candidates.user_id)
					SELECT * FROM totals`).bind(candidateIds,encoded,authorId,candidateIds,candidateIds,authorId,authorId,authorId,authorId),
				]);
				const relevanceByUser={},sharedUserIds=[];for(const row of relations.results||[]){const id=Number(row.user_id),union=Number(row.user_total)+Number(row.author_total)-Number(row.overlap),shared=Boolean(row.shared);if(shared)sharedUserIds.push(id);relevanceByUser[id]=(union?Number(row.overlap)/union:0)+(shared?0.2:0);}
				return json({users:(users.results||[]).map(user=>({...user,settings:parseJsonMaybe(user.settings,{}),block:parseJsonMaybe(user.block,[])})),relevanceByUser,sharedUserIds});
			}
			if(method==='POST' && pathname.startsWith('/note-rating-requests/')) {
				const result=await noteRatingRequests.handleD1(db,pathname.slice('/note-rating-requests/'.length),await request.json());
				return result===undefined?badRequest():json(result);
			}
			if (method==='POST' && pathname==='/reputation/claim-note-notification') {
				const body=await request.json(); const result=await db.prepare('UPDATE note_distribution SET notified=1 WHERE note_id=? AND user_id=? AND notified=0 AND tier<>0').bind(Number(body.noteId),Number(body.userId)).run();
				return json(result.meta.changes>0);
			}
			if (method==='POST' && pathname==='/reputation/claim-notice') {
				const body=await request.json(); const result=await db.prepare('INSERT OR IGNORE INTO reputation_notice_claims(notice_key) VALUES(?)').bind(String(body.key)).run();
				return json(result.meta.changes>0);
			}
			if (method==='POST' && pathname==='/reputation/release-note-notification') {
				const body=await request.json(); const result=await db.prepare('UPDATE note_distribution SET notified=0 WHERE note_id=? AND user_id=? AND notified=1').bind(Number(body.noteId),Number(body.userId)).run();
				return json(result.meta.changes>0);
			}
			if (method==='POST' && pathname==='/reputation/release-notice') {
				const body=await request.json(); const result=await db.prepare('DELETE FROM reputation_notice_claims WHERE notice_key=?').bind(String(body.key)).run();
				return json(result.meta.changes>0);
			}
			if (method==='GET' && /^\/community-notes\/\d+\/negative-reasons$/.test(pathname)) {
				const noteId=Number(pathname.split('/')[2]);
				const userIdsParam=url.searchParams.get('userIds');
				if (userIdsParam===null) {
					const rows=await db.prepare(`SELECT d.label_ja,COUNT(*) AS total FROM note_rating_reasons r JOIN note_reason_tag_defs d ON d.code=r.code JOIN note_ratings v ON v.note_id=r.note_id AND v.user_id=r.user_id WHERE r.note_id=? AND d.side='negative' GROUP BY d.label_ja ORDER BY total DESC,d.label_ja LIMIT 3`).bind(noteId).all();
					return json(rows.results.map(r=>r.label_ja));
				}
				const userIds=(userIdsParam==='' ? [] : userIdsParam.split(',').map(Number).filter(Number.isSafeInteger));
				if (!userIds.length) return json([]);
				const rows=await db.prepare(`SELECT d.label_ja,COUNT(*) AS total FROM note_rating_reasons r JOIN note_reason_tag_defs d ON d.code=r.code JOIN note_ratings v ON v.note_id=r.note_id AND v.user_id=r.user_id WHERE r.note_id=? AND r.user_id IN (${userIds.map(()=>'?').join(',')}) AND d.side='negative' GROUP BY d.label_ja ORDER BY total DESC,d.label_ja LIMIT 3`).bind(noteId,...userIds).all();
				return json(rows.results.map(r=>r.label_ja));
			}
			if (method === 'GET' && /^\/reputation\/\d+\/evidence$/.test(pathname)) {
				const prefix=url.searchParams.get('prefix') || '';
				const rows=await db.prepare('SELECT scope,event_key,dimension,amount,successes,day,metadata FROM reputation_events WHERE user_id=? AND substr(scope,1,?) = ? ORDER BY scope').bind(Number(pathname.split('/')[2]),prefix.length,prefix).all();
				return json(rows.results.map(r=>({...r,metadata:JSON.parse(r.metadata)})));
			}
			if (method === 'POST' && pathname === '/trust/v2/replace-scope') {
				const body = await request.json();
				try {
					const built = await trustV2Storage.buildSqliteReplaceStatements(db, String(body.scope || ''), body.payload || {});
					if (built.statements.length > 1) await db.batch(built.statements); else if (built.statements.length === 1) await built.statements[0].run();
					return json({ ok: true, inserted: built.inserted });
				} catch (error) { return json({ error: error.message }, 400); }
			}
			if (method === 'GET' && pathname === '/trust/v2/state') {
				const userId = Number(url.searchParams.get('userId'));
				if (!Number.isSafeInteger(userId) || userId <= 0) return json({ error: 'invalid userId' }, 400);
				const [axisRows, catRows, rankRows] = await db.batch([
					db.prepare('SELECT axis, value, raw_sum, as_of_day, active_count, version FROM trust_axis_state WHERE user_id=?').bind(userId),
					db.prepare('SELECT axis, category, value, raw_sum, as_of_day, active_count FROM trust_category_state WHERE user_id=? ORDER BY axis, value DESC').bind(userId),
					db.prepare('SELECT trust_score, trust_rank, risk_score, risk_level, banned, version FROM trust_rank_state WHERE user_id=?').bind(userId),
				]);
				const axes = {}; let version = 0;
				for (const row of axisRows.results || []) { const st = trustV2Storage.sqliteStateFromRow(row); axes[row.axis] = st; version = Math.max(version, Number(row.version || 0)); }
				const rankRow = (rankRows.results || [])[0] || null;
				const rank = rankRow ? { trustScore: Number(rankRow.trust_score), trustRank: rankRow.trust_rank, riskScore: Number(rankRow.risk_score), riskLevel: rankRow.risk_level, banned: Boolean(rankRow.banned), version: Number(rankRow.version) } : null;
				if (rank) version = Math.max(version, rank.version);
				return json({ axes, rank, version, categories: (catRows.results || []).map(r => ({ axis: r.axis, category: r.category, ...trustV2Storage.sqliteStateFromRow(r) })) });
			}
			if (method === 'GET' && pathname === '/trust/v2/factors') {
				const userId = Number(url.searchParams.get('userId'));
				if (!Number.isSafeInteger(userId) || userId <= 0) return json({ error: 'invalid userId' }, 400);
				const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 20, 1), 50);
				const params = [userId]; const where = ['user_id=?', "status='active'"];
				const axis = url.searchParams.get('axis'); if (axis) { params.push(axis); where.push('axis=?'); }
				const category = url.searchParams.get('category'); if (category) { params.push(category); where.push('category=?'); }
				const cursorDay = url.searchParams.get('cursorDay'); const cursorId = url.searchParams.get('cursorId');
				if (cursorDay && cursorId != null) { params.push(cursorDay, Number(cursorId)); where.push('(occurred_day, id) < (?, ?)'); }
				params.push(limit + 1);
				const rows = await db.prepare(`SELECT id, axis, category, kind, points, occurred_at, occurred_day, expires_at, visibility, source_type, source_id, source_scope, reason, metadata FROM trust_factors WHERE ${where.join(' AND ')} ORDER BY occurred_day DESC, id DESC LIMIT ?`).bind(...params).all();
				return json((rows.results || []).map(row => ({ id: Number(row.id), axis: row.axis, category: row.category, kind: row.kind, points: Number(row.points), occurredAt: row.occurred_at, occurredDay: row.occurred_day, expiresAt: row.expires_at || null, visibility: row.visibility, sourceType: row.source_type, sourceId: row.source_id == null ? null : Number(row.source_id), sourceScope: row.source_scope, reason: row.reason, metadata: parseJsonMaybe(row.metadata, {}) })));
			}
			if (method === 'GET' && pathname === '/trust/v2/category-factors') {
				const userId = Number(url.searchParams.get('userId')); const category = url.searchParams.get('category');
				if (!Number.isSafeInteger(userId) || userId <= 0 || !category) return json({ error: 'invalid query' }, 400);
				const params = [userId, category]; const where = ['user_id=?', 'category=?', "status='active'"];
				const fromDay = url.searchParams.get('fromDay'); if (fromDay) { params.push(fromDay); where.push('occurred_day >= ?'); }
				const toDay = url.searchParams.get('toDay'); if (toDay) { params.push(toDay); where.push('occurred_day <= ?'); }
				const excludeScope = url.searchParams.get('excludeScope'); if (excludeScope) { params.push(excludeScope); where.push('source_scope <> ?'); }
				params.push(Math.min(Math.max(Number(url.searchParams.get('limit')) || 1000, 1), 5000));
				const rows = await db.prepare(`SELECT id, user_id, axis, category, kind, points, occurred_at, occurred_day, expires_at, visibility, source_type, source_id, source_scope, source_key, reason, metadata FROM trust_factors WHERE ${where.join(' AND ')} ORDER BY occurred_day DESC, id DESC LIMIT ?`).bind(...params).all();
				return json((rows.results || []).map(row => ({ id: Number(row.id), userId: Number(row.user_id), axis: row.axis, category: row.category, kind: row.kind, points: Number(row.points), occurredAt: row.occurred_at, occurredDay: row.occurred_day, expiresAt: row.expires_at || null, visibility: row.visibility, sourceType: row.source_type, sourceId: row.source_id == null ? null : Number(row.source_id), sourceScope: row.source_scope, sourceKey: row.source_key, reason: row.reason, metadata: parseJsonMaybe(row.metadata, {}) })));
			}
			if (method === 'POST' && pathname === '/trust/v2/rank-states') {
				const body = await request.json(); const ids = [...new Set((body.ids || []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
				if (!ids.length) return json({});
				const rows = await db.prepare(`SELECT user_id, trust_score, trust_rank, risk_score, risk_level, banned FROM trust_rank_state WHERE user_id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
				const out = {}; for (const row of rows.results || []) out[Number(row.user_id)] = { rank: row.trust_rank, trustScore: Number(row.trust_score), riskScore: Number(row.risk_score), riskLevel: row.risk_level, banned: Boolean(row.banned) };
				return json(out);
			}
			if (method === 'POST' && pathname === '/trust/v2/graph-snapshot') {
				const body = await request.json(); const ids = [...new Set((body.ids || []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
				if (!ids.length) return json({ follows: [], memberships: [] });
				const ph = ids.map(() => '?').join(',');
				const [follows, memberships] = await db.batch([
					db.prepare(`SELECT follower_id AS a, following_id AS b FROM follows WHERE follower_id IN (${ph}) AND following_id IN (${ph})`).bind(...ids, ...ids),
					db.prepare(`SELECT group_id, user_id FROM group_memberships WHERE user_id IN (${ph}) AND status='active'`).bind(...ids),
				]);
				return json({ follows: (follows.results || []).map(r => [Number(r.a), Number(r.b)]), memberships: (memberships.results || []).map(r => [String(r.group_id), Number(r.user_id)]) });
			}
			if (method === 'POST' && pathname === '/trust/v2/rebuild') {
				return json({ error: 'rebuild is not supported on D1' }, 501);
			}
			if (method === 'GET' && pathname === '/reputation/reviewer-outcome-claim') {
				const userId = Number(url.searchParams.get('userId')); const authorId = Number(url.searchParams.get('authorId')); const day = url.searchParams.get('day');
				const row = await db.prepare('SELECT note_id FROM reviewer_outcome_claims WHERE user_id=? AND author_id=? AND day=?').bind(userId, authorId, day).first();
				return json({ noteId: row ? Number(row.note_id) : null });
			}
			if (method === 'GET' && pathname === '/reputation/reviewer-outcome-groups-for-note') {
				const noteId = Number(url.searchParams.get('noteId'));
				const rows = await db.prepare('SELECT user_id, author_id, day FROM reviewer_outcome_claims WHERE note_id=?').bind(noteId).all();
				return json((rows.results || []).map(r => ({ userId: Number(r.user_id), authorId: Number(r.author_id), day: r.day })));
			}
			if (method === 'POST' && pathname === '/reputation/report') {
				const body=await request.json();
				try {return json(await reportReputation.applySqlite(db,body.reportId,body));}
				catch (error) {if ([400,404,409].includes(error.statusCode)) return json({error:error.message},error.statusCode);throw error;}
			}
			if (method === 'POST' && pathname === '/reputation/stored-rank') {
				const body=await request.json();
				const rank=String(body.rank||'');
				if (!Number.isSafeInteger(Number(body.userId)) || Number(body.userId)<=0 || !['Trusted','Reliable','Credible','Neutral','Nuisance','Banned'].includes(rank)) return json({error:'invalid rank'},400);
				await db.prepare('INSERT INTO trust_ranks(user_id,rank) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET rank=excluded.rank,updated_at=CURRENT_TIMESTAMP').bind(Number(body.userId),rank).run();
				return json(true);
			}
			if (method === 'GET' && /^\/reputation\/\d+$/.test(pathname)) {
				const excludeScope=url.searchParams.get('excludeScope');
				const args=excludeScope===null?[Number(pathname.split('/')[2])]:[Number(pathname.split('/')[2]),excludeScope];
				const qualification=url.searchParams.get('trustBasis')==='1';
				const rows=await db.prepare(qualification?reputationStorage.trustBasisQuery('sqlite'):reputationStorage.reputationProfileQuery('sqlite',false,excludeScope!==null)).bind(...(qualification?[Number(pathname.split('/')[2]),excludeScope]:args)).all();
				return json(reputationStorage.profileFromRows(rows.results));
			}
			if (method === 'POST' && pathname === '/reputation/events') {
				const body=await request.json();
				const results=await db.batch(reputationStorage.sqliteReputationStatements(db,String(body.scope),body.events,body.evaluation));
				return json(body.evaluation ? results[body.evaluation.status==='deleted'?results.length-1:results.length-2].meta.changes>0 : true);
			}
			if (method === 'GET' && /^\/community-notes\/\d+\/review-data$/.test(pathname)) {
				const noteId=Number(pathname.split('/')[2]);
				const rows=await db.prepare('SELECT n.rating_version,r.user_id,r.helpful,r.created_at,r.updated_at,r.weight FROM community_notes n LEFT JOIN note_ratings r ON r.note_id=n.id WHERE n.id=? ORDER BY r.created_at,r.user_id').bind(noteId).all();
				return json(rows.results.length ? {version:Number(rows.results[0].rating_version),ratings:rows.results.filter(r=>r.user_id!=null).map(r=>({userId:Number(r.user_id),helpful:Boolean(r.helpful),createdAt:r.created_at,updatedAt:r.updated_at,weight:Number(r.weight)}))}:null);
			}
			if (method === 'GET' && /^\/community-notes\/\d+\/vote-evidence$/.test(pathname)) {
				const noteId=Number(pathname.split('/')[2]);
				const [ratings,admissions,note]=await db.batch([
					 db.prepare(`SELECT r.user_id,r.helpful,r.created_at,r.updated_at,r.weight,
						(SELECT revision FROM note_vote_admissions WHERE note_id=r.note_id AND user_id=r.user_id ORDER BY revision DESC LIMIT 1) AS revision,
						(SELECT admitted_at FROM note_vote_admissions WHERE note_id=r.note_id AND user_id=r.user_id ORDER BY revision DESC LIMIT 1) AS cast_at,
						(SELECT legacy FROM note_vote_admissions WHERE note_id=r.note_id AND user_id=r.user_id ORDER BY revision DESC LIMIT 1) AS vote_legacy
						FROM note_ratings r WHERE r.note_id=? ORDER BY r.user_id`).bind(noteId),
					db.prepare('SELECT user_id,revision,admitted_at,authorized,weight,evidence_ref,relation_manifest,legacy FROM note_vote_admissions WHERE note_id=? ORDER BY user_id,revision').bind(noteId),
					db.prepare('SELECT rating_version FROM community_notes WHERE id=?').bind(noteId),
				]);
				if (!note.results[0]) return json(null);
				return json({version:Number(note.results[0].rating_version),ratings:ratings.results.map(row=>({userId:Number(row.user_id),helpful:Boolean(row.helpful),weight:Number(row.weight),revision:row.vote_legacy||row.revision==null?null:Number(row.revision),castAt:row.vote_legacy?null:row.cast_at,createdAt:row.created_at,updatedAt:row.updated_at})),admissions:admissions.results.map(row=>({noteId,userId:Number(row.user_id),revision:Number(row.revision),admittedAt:row.admitted_at,authorized:Boolean(row.authorized),weight:Number(row.weight),evidenceRef:row.evidence_ref,relationManifest:parseJsonMaybe(row.relation_manifest,null),legacy:Boolean(row.legacy)}))});
			}
			if (method === 'POST' && pathname === '/community-notes/consensus-history') {
				const body=await request.json();
				let query;
				try { query=noteConsensusHistory.historyQuery(body,'sqlite'); }
				catch (error) { return badRequest(error.message); }
				const rows=await db.prepare(query.sql).bind(...query.values).all();
				return json(noteConsensusHistory.mapHistoryRows(rows.results));
			}

			if (method === 'POST' && pathname === '/community-notes/by-posts') {
				const body=await request.json(); const ids=[...new Set((body.ids || []).map(Number).filter(id=>Number.isSafeInteger(id)&&id>0))];
				const currentUserId=body.currentUserId != null ? Number(body.currentUserId) : null;
				if (!ids.length) return json([]);
				const rows=await db.prepare(`SELECT * FROM community_notes WHERE post_id IN (${ids.map(()=>'?').join(',')}) ORDER BY created_at DESC`).bind(...ids).all();
				return json(await formatCommunityNoteRows(rows.results, currentUserId));
			}
			if (method === 'POST' && pathname === '/reputation/reaction-activity') {
				const body = await request.json();
				if (!Array.isArray(body.ids) || body.ids.length > 32
					|| !Number.isFinite(body.now) || body.now < 0 || !Number.isFinite(new Date(body.now).getTime())) return badRequest('Invalid reaction activity request');
				const args = reactionActivity.reactionActivityArgs(body.ids, body.now, 'sqlite');
				const query = await db.prepare(reactionActivity.reactionActivityQuery('sqlite')).bind(...args).all();
				return json(reactionActivity.reactionActivityFromRows(query.results));
			}
			if (method === 'GET' && /^\/posts\/\d+\/positive-users$/.test(pathname)) {
				const id=Number(pathname.split('/')[2]);
				const authorId=Number(url.searchParams.get('authorId')) || 0;
				const limit=Math.min(Math.max(Math.trunc(Number(url.searchParams.get('limit'))) || 200,1),500);
				const rows=await db.prepare(reputationStorage.positivePostSampleQuery('sqlite'))
					.bind(id,authorId,reputationStorage.positivePostSampleOffset(id),limit).all();
				return json(rows.results.map(r=>Number(r.user_id)));
			}

			function parseJsonMaybe(value, fallback) {
				if (value == null) return fallback;
				if (typeof value === 'object') return value;
				try { return JSON.parse(value); } catch (_) { return fallback; }
			}

			async function communityNoteRatingsSummary(noteId, currentUserId = null) {
				const { results } = await db.prepare('SELECT helpful, user_id FROM note_ratings WHERE note_id = ?').bind(noteId).all();
				let helpfulCount = 0;
				let totalRatingCount = 0;
				let myRating = null;
				for (const r of results || []) {
					totalRatingCount += 1;
					if (Number(r.helpful) === 1 || r.helpful === true) helpfulCount += 1;
					if (currentUserId != null && Number(r.user_id) === Number(currentUserId)) myRating = (Number(r.helpful) === 1 || r.helpful === true);
				}
				return { helpfulCount, totalRatingCount, myRating };
			}

			async function communityNoteTagRows(noteId) {
				const { results } = await db.prepare('SELECT side, code FROM note_reason_tags WHERE note_id = ?').bind(noteId).all();
				return (results || []).map((r) => ({ side: r.side, code: r.code }));
			}

			function shapeCommunityNoteRow(note, summary, tags) {
				const sources = parseJsonMaybe(note.sources, []);
				return {
					id: Number(note.id),
					postId: Number(note.post_id),
					distributionKey: note.distribution_key || `${note.post_id}:${note.user_id}`,
					userId: Number(note.user_id),
					content: note.content,
					sources: Array.isArray(sources) ? sources : [],
					status: note.status || 'limited',
					stage: Number(note.stage ?? 1) || 1,
					publishedAt: note.published_at ?? null,
					createdAt: note.created_at ?? null,
					updatedAt: note.updated_at ?? null,
					helpfulCount: summary.helpfulCount,
					totalRatingCount: summary.totalRatingCount,
					myRating: summary.myRating,
					reasons: tags,
				};
			}

			async function formatCommunityNoteRow(note, currentUserId = null) {
				if (!note) return null;
				const summary = await communityNoteRatingsSummary(Number(note.id), currentUserId);
				const tags = await communityNoteTagRows(Number(note.id));
				return shapeCommunityNoteRow(note, summary, tags);
			}

			async function formatCommunityNoteRows(notes, currentUserId = null) {
				const list = (notes || []).filter(Boolean);
				if (!list.length) return [];
				const noteIds = list.map((n) => Number(n.id));
				const placeholders = noteIds.map(() => '?').join(',');
				const [ratingRows, tagRows] = await db.batch([
					db.prepare(`SELECT note_id, helpful, user_id FROM note_ratings WHERE note_id IN (${placeholders})`).bind(...noteIds),
					db.prepare(`SELECT note_id, side, code FROM note_reason_tags WHERE note_id IN (${placeholders})`).bind(...noteIds),
				]);
				const summaries = new Map(noteIds.map((id) => [id, { helpfulCount: 0, totalRatingCount: 0, myRating: null }]));
				for (const r of ratingRows.results || []) {
					const entry = summaries.get(Number(r.note_id));
					if (!entry) continue;
					entry.totalRatingCount += 1;
					if (Number(r.helpful) === 1 || r.helpful === true) entry.helpfulCount += 1;
					if (currentUserId != null && Number(r.user_id) === Number(currentUserId)) entry.myRating = (Number(r.helpful) === 1 || r.helpful === true);
				}
				const tagsByNote = new Map(noteIds.map((id) => [id, []]));
				for (const r of tagRows.results || []) {
					const entry = tagsByNote.get(Number(r.note_id));
					if (entry) entry.push({ side: r.side, code: r.code });
				}
				return list.map((note) => shapeCommunityNoteRow(note, summaries.get(Number(note.id)), tagsByNote.get(Number(note.id))));
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/engaged-users$/)) {
				const postId = Number(pathname.split('/')[2]);
				const ids = new Set();
				try {
					const { results: likeRows } = await db.prepare('SELECT user_id FROM likes WHERE post_id = ?').bind(postId).all();
					for (const r of likeRows || []) ids.add(Number(r.user_id));
				} catch (_) {}
				try {
					const { results: starRows } = await db.prepare('SELECT user_id FROM stars WHERE post_id = ?').bind(postId).all();
					for (const r of starRows || []) ids.add(Number(r.user_id));
				} catch (_) {}
				try {
					const { results: repostRows } = await db.prepare('SELECT user_id FROM reposts WHERE post_id = ?').bind(postId).all();
					for (const r of repostRows || []) ids.add(Number(r.user_id));
				} catch (_) {}
				try {
					const { results: replyRows } = await db.prepare('SELECT user_id FROM posts WHERE reply_to = ?').bind(postId).all();
					for (const r of replyRows || []) ids.add(Number(r.user_id));
				} catch (_) {}
				return json([...ids].filter(Number.isSafeInteger));
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/engaged-users-page$/)) {
				const postId=Number(pathname.split('/')[2]);
				const afterUserId=Math.max(0,Number(url.searchParams.get('afterUserId'))||0);
				const limit=Math.min(500,Math.max(1,Number(url.searchParams.get('limit'))||500));
				const {results}=await db.prepare(`SELECT user_id FROM (
					SELECT user_id FROM likes WHERE post_id=?
					UNION SELECT user_id FROM stars WHERE post_id=?
					UNION SELECT user_id FROM reposts WHERE post_id=?
					UNION SELECT user_id FROM posts WHERE reply_to=?
				) engaged WHERE user_id>? ORDER BY user_id LIMIT ?`).bind(postId,postId,postId,postId,afterUserId,limit).all();
				return json((results||[]).map(row=>Number(row.user_id)).filter(Number.isSafeInteger));
			}

			if (method === 'GET' && pathname === '/note-reason-tags') {
				const side = url.searchParams.get('side');
				let sql = 'SELECT code, side, label_ja, description, sort_order FROM note_reason_tag_defs WHERE enabled = 1';
				const binds = [];
				if (side) { sql += ' AND side = ?'; binds.push(side); }
				sql += ' ORDER BY sort_order ASC, code ASC';
				const { results } = await db.prepare(sql).bind(...binds).all();
				return json((results || []).map((r) => ({
					code: r.code,
					side: r.side,
					label: r.label_ja,
					description: r.description ?? null,
					sortOrder: Number(r.sort_order) || 0,
				})));
			}

			if (method === 'POST' && pathname === '/community-notes') {
				const body = await request.json();
				const postId = Number(body.postId ?? body.post_id);
				const userId = Number(body.userId ?? body.userId);
				const content = String(body.content || '');
				// sources normalization
				let rawSources = body.sources || [];
				if (!Array.isArray(rawSources)) rawSources = [];
				const sources = [];
				const seen = new Set();
				for (const src of rawSources) {
					const url = String(src?.url || src || '').trim();
					const title = src?.title != null ? String(src.title).trim() : '';
					if (!url) continue;
					let parsed;
					try { parsed = new URL(url); } catch (_) { continue; }
					if (parsed.protocol !== 'https:') continue;
					if (seen.has(url)) continue;
					seen.add(url);
					sources.push({ url, title });
				}
				const status = String(body.status || 'limited');
				const dailyLimit = body.dailyLimit === undefined ? null : body.dailyLimit;
				if (dailyLimit !== null && (!Number.isInteger(dailyLimit) || dailyLimit < 1)) return json({error:'Invalid note daily limit'},400);
				const noteId = body.id != null ? Number(body.id) : Number(BigInt(`0x${crypto.randomUUID().replace(/-/g, '').slice(0, 13)}`) % 9007199254740991n);
				const now = new Date().toISOString();
				const creation = await db.batch([
					db.prepare(`INSERT INTO note_creation_claims(post_id,user_id,created_at) SELECT ?,?,? WHERE
					 NOT EXISTS(SELECT 1 FROM note_creation_claims WHERE post_id=? AND user_id=?) AND
					 (? IS NULL OR (SELECT COUNT(*) FROM note_creation_claims WHERE user_id=? AND created_at>=?)<?) AND
					 (SELECT COUNT(*) FROM community_notes WHERE post_id=?)<?`).bind(postId,userId,now,postId,userId,dailyLimit,userId,`${now.slice(0,10)}T00:00:00.000Z`,dailyLimit,postId,Number(body.postLimit)||20),
					db.prepare(
					`INSERT INTO community_notes (id, post_id, user_id, content, sources, status, created_at, updated_at,distribution_key)
					 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes()>0`
				).bind(noteId, postId, userId, content, JSON.stringify(sources), status, now, now,`${postId}:${userId}`)]);
				if (!creation[1].meta.changes) {
					const existingClaim = await db.prepare('SELECT 1 AS hit FROM note_creation_claims WHERE post_id=? AND user_id=?').bind(postId,userId).first();
					if (existingClaim) return json({error:'同じ投稿には一度だけノートを作成できます',code:'NOTE_ALREADY_EXISTS'},409);
					if (dailyLimit !== null) {
						const daily = await db.prepare('SELECT COUNT(*) AS cnt FROM note_creation_claims WHERE user_id=? AND created_at>=?').bind(userId,`${now.slice(0,10)}T00:00:00.000Z`).first();
						if (Number(daily?.cnt || 0) >= dailyLimit) return json({error:'本日のノート作成上限に達しました',code:'NOTE_DAILY_LIMIT'},429);
					}
					return json({error:'この投稿のノート上限に達しました',code:'NOTE_POST_LIMIT'},429);
				}

				// reasons
				const reasons = Array.isArray(body.reasons) ? body.reasons : [];
				for (const r of reasons) {
					const side = String(r?.side || '').trim();
					const code = String(r?.code || r || '').trim();
					if (!side || !code) continue;
					try {
						await db.prepare('INSERT OR IGNORE INTO note_reason_tag_defs (code, side, label_ja, sort_order, enabled) VALUES (?, ?, ?, 0, 1)').bind(code, side, code).run();
					} catch (_) {}
					try {
						await db.prepare('INSERT OR IGNORE INTO note_reason_tags (note_id, side, code) VALUES (?, ?, ?)').bind(noteId, side, code).run();
					} catch (_) {}
				}

				const note = await db.prepare('SELECT * FROM community_notes WHERE id = ?').bind(noteId).first();
				return json(await formatCommunityNoteRow(note, userId));
			}

			if (method === 'GET' && pathname.match(/^\/posts\/(\d+)\/notes$/)) {
				const postId = Number(pathname.split('/')[2]);
				const currentUserId = url.searchParams.get('currentUserId') != null ? Number(url.searchParams.get('currentUserId')) : null;
				const noteLimit = Math.min(Math.max(Number(url.searchParams.get('limit') || 100), 1), 1000);
				const noteOffset = Math.max(0, Number(url.searchParams.get('offset') || 0));
				const { results: notes } = await db.prepare('SELECT * FROM community_notes WHERE post_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?').bind(postId, noteLimit, noteOffset).all();
				const out = [];
				for (const n of notes || []) {
					out.push(await formatCommunityNoteRow(n, currentUserId));
				}
				return json(out);
			}

			if (method === 'GET' && pathname.match(/^\/community-notes\/(\d+)$/)) {
				const noteId = Number(pathname.split('/')[2]);
				const currentUserId = url.searchParams.get('currentUserId') != null ? Number(url.searchParams.get('currentUserId')) : null;
				const note = await db.prepare('SELECT * FROM community_notes WHERE id = ?').bind(noteId).first();
				if (!note) return notFound('Note not found');
				return json(await formatCommunityNoteRow(note, currentUserId));
			}

			if (method === 'GET' && pathname === '/community-notes/count') {
				const userId = Number(url.searchParams.get('userId'));
				const since = url.searchParams.get('since');
				if (!Number.isFinite(userId)) return badRequest('userId required');
				let sql = 'SELECT COUNT(*) AS cnt FROM community_notes WHERE user_id = ?';
				const binds = [userId];
				if (since) {
					sql += ' AND created_at >= ?';
					binds.push(since);
				}
				const row = await db.prepare(sql).bind(...binds).first();
				return json({ count: Number(row?.cnt || 0) });
			}

			if (method === 'POST' && pathname.match(/^\/community-notes\/(\d+)\/ratings$/)) {
				const noteId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId ?? body.user_id);
				const helpful = (body.helpful === true || body.helpful === 'true' || body.helpful === 1) ? 1 : 0;
				const now = new Date().toISOString();
				const savedWeight=Math.min(1.5,Math.max(1,Number(body.weight)||1));
				let reacceptLegacy=false;
				if (body.expectedRatingVersion != null) {
					const note=await db.prepare('SELECT n.rating_version,n.user_id,p.user_id AS post_author_id FROM community_notes n JOIN posts p ON p.id=n.post_id WHERE n.id=?').bind(noteId).first();
					if (!note || Number(note.rating_version)!==Number(body.expectedRatingVersion)) return json({error:'投票状態が同時に変更されました'},409);
					const manifest=body.relationManifest,covered=new Set(manifest?.coveredUserIds || []);
					if (manifest?.basis!=='admission-evidence'||manifest.complete!==true||!manifest.version||!manifest.evidenceRef||![userId,Number(note.user_id),Number(note.post_author_id)].every(id=>covered.has(id))) return json({error:'関係証跡が不完全です'},400);
					const prior=await db.prepare(`SELECT a.authorized,a.legacy FROM note_vote_admissions a JOIN note_ratings r ON r.note_id=a.note_id AND r.user_id=a.user_id
						WHERE a.note_id=? AND a.user_id=? ORDER BY a.revision DESC LIMIT 1`).bind(noteId,userId).first();
					reacceptLegacy=Boolean(prior&&(Number(prior.legacy)===1||Number(prior.authorized)!==1));
				}
				const results=await db.batch([db.prepare(`INSERT INTO note_ratings(note_id,user_id,helpful,created_at,updated_at,weight)
					 SELECT ?,?,?,?,?,? WHERE (EXISTS(SELECT 1 FROM note_ratings WHERE note_id=? AND user_id=?) OR (SELECT COUNT(*) FROM note_ratings WHERE note_id=?)<?)
					 AND (? IS NULL OR (SELECT rating_version FROM community_notes WHERE id=?)=?)
					 ON CONFLICT(note_id,user_id) DO UPDATE SET helpful=excluded.helpful,updated_at=excluded.updated_at WHERE note_ratings.helpful<>excluded.helpful OR ?`)
					 .bind(noteId,userId,helpful,now,now,savedWeight,noteId,userId,noteId,Number(body.maxRatings)||200,body.expectedRatingVersion ?? null,noteId,body.expectedRatingVersion ?? null,reacceptLegacy?1:0),
					db.prepare(`INSERT INTO note_vote_admissions(note_id,user_id,revision,admitted_at,authorized,weight,evidence_ref,relation_manifest,legacy)
					 SELECT ?,?,COALESCE(MAX(revision),0)+1,?, ?, (SELECT weight FROM note_ratings WHERE note_id=? AND user_id=?),
					 CASE WHEN ? THEN 'note:'||?||':vote:'||?||':revision:'||(COALESCE(MAX(revision),0)+1) ELSE NULL END,?,0
					 FROM note_vote_admissions WHERE note_id=? AND user_id=? HAVING changes()>0`)
					 .bind(noteId,userId,now,Boolean(body.relationManifest&&body.expectedRatingVersion!=null)?1:0,noteId,userId,Boolean(body.relationManifest&&body.expectedRatingVersion!=null)?1:0,noteId,userId,body.relationManifest == null ? null : JSON.stringify(body.relationManifest),noteId,userId)]);
				if (body.expectedRatingVersion!=null && !results[0].meta.changes) {
					const current=await db.prepare('SELECT rating_version FROM community_notes WHERE id=?').bind(noteId).first();
					if (Number(current?.rating_version)!==Number(body.expectedRatingVersion)) return json({error:'投票状態が同時に変更されました'},409);
				}
				const summary = await communityNoteRatingsSummary(noteId, userId);
				return json(summary);
			}

			if (method === 'POST' && pathname.match(/^\/community-notes\/(\d+)\/rating-reasons$/)) {
				const noteId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const userId = Number(body.userId ?? body.user_id);
				if (!Number.isFinite(userId)) return badRequest('userId required');
				const codes = [...new Set((Array.isArray(body.codes) ? body.codes : [])
					.map((c) => String(c || '').trim())
					.filter(Boolean))];
				const now = new Date().toISOString();
				await db.prepare('DELETE FROM note_rating_reasons WHERE note_id = ? AND user_id = ?').bind(noteId, userId).run();
				for (const code of codes) {
					try {
						await db.prepare('INSERT OR IGNORE INTO note_rating_reasons (note_id, user_id, code, created_at) VALUES (?, ?, ?, ?)').bind(noteId, userId, code, now).run();
					} catch (_) {}
				}
				return json({ success: true, codes });
			}

			if (method === 'GET' && pathname.match(/^\/community-notes\/(\d+)\/ratings-summary$/)) {
				const noteId = Number(pathname.split('/')[2]);
				const currentUserId = url.searchParams.get('currentUserId') != null ? Number(url.searchParams.get('currentUserId')) : null;
				const summary = await communityNoteRatingsSummary(noteId, currentUserId);
				return json(summary);
			}



			if (method === 'DELETE' && pathname.match(/^\/community-notes\/(\d+)$/)) {
				const noteId = Number(pathname.split('/')[2]);
				await db.prepare('DELETE FROM note_rating_reasons WHERE note_id = ?').bind(noteId).run();
				await db.prepare('DELETE FROM note_reason_tags WHERE note_id = ?').bind(noteId).run();
				await db.prepare('DELETE FROM note_ratings WHERE note_id = ?').bind(noteId).run();
				await db.prepare('DELETE FROM note_distribution WHERE note_id = ?').bind(noteId).run();
				await db.prepare('DELETE FROM note_vote_admissions WHERE note_id = ?').bind(noteId).run();
				await db.prepare('DELETE FROM note_creation_claims WHERE post_id=(SELECT post_id FROM community_notes WHERE id=?) AND user_id=(SELECT user_id FROM community_notes WHERE id=?)').bind(noteId,noteId).run();
				const removed = await db.prepare('DELETE FROM community_notes WHERE id = ?').bind(noteId).run();
				return json({ success: (removed.meta?.changes || 0) > 0 });
			}

			if (method === 'PATCH' && pathname.match(/^\/community-notes\/(\d+)$/)) {
				const noteId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const sets = [];
				const vals = [];
				if (body.status != null) { sets.push('status = ?'); vals.push(String(body.status)); }
				if (body.stage != null) { sets.push('stage = ?'); vals.push(Number(body.stage)); }
				const pa = body.publishedAt ?? body.published_at;
				if (body.publishedAt !== undefined || body.published_at !== undefined) { sets.push('published_at = ?'); vals.push(pa == null ? null : String(pa)); }
				if (sets.length > 0) {
					sets.push('updated_at = ?');
					vals.push(new Date().toISOString());
					vals.push(noteId);
					await db.prepare(`UPDATE community_notes SET ${sets.join(', ')} WHERE id = ?`).bind(...vals).run();
				}
				const note = await db.prepare('SELECT * FROM community_notes WHERE id = ?').bind(noteId).first();
				if (!note) return notFound('Note not found');
				return json(await formatCommunityNoteRow(note, null));
			}

			// note_distribution
			if (method === 'POST' && pathname === '/community-note-distributions/batch') {
				const body=await request.json(),rows=Array.isArray(body.rows)?body.rows:[];
				for(let offset=0;offset<rows.length;offset+=100){const batch=rows.slice(offset,offset+100).filter(row=>Number.isSafeInteger(Number(row.noteId))&&Number.isSafeInteger(Number(row.userId)));
					if(!batch.length)continue;const now=new Date().toISOString();
					await db.batch(batch.map(row=>db.prepare(`INSERT INTO note_distribution(note_id,user_id,tier,notified,created_at) VALUES(?,?,?,?,?)
						ON CONFLICT(note_id,user_id) DO UPDATE SET tier=excluded.tier,notified=excluded.notified`).bind(Number(row.noteId),Number(row.userId),Number(row.tier??1),row.notified?1:0,now)));
				}return json({ok:true,count:rows.length});
			}
			if (method === 'POST' && pathname === '/community-note-distributions') {
				const body = await request.json();
				const noteId = Number(body.noteId ?? body.note_id);
				const userId = Number(body.userId ?? body.user_id);
				const tier = body.tier != null ? Number(body.tier) : 1;
				const notified = Boolean(body.notified ?? false);
				const existing = await db.prepare('SELECT 1 AS x FROM note_distribution WHERE note_id = ? AND user_id = ?').bind(noteId, userId).first();
				const now = new Date().toISOString();
				if (existing) {
					await db.prepare('UPDATE note_distribution SET tier = ?, notified = ? WHERE note_id = ? AND user_id = ?').bind(tier, notified ? 1 : 0, noteId, userId).run();
				} else {
					await db.prepare('INSERT INTO note_distribution (note_id, user_id, tier, notified, created_at) VALUES (?, ?, ?, ?, ?)').bind(noteId, userId, tier, notified ? 1 : 0, now).run();
				}
				return json({ noteId, userId, tier, notified, createdAt: now });
			}

			if (method === 'GET' && pathname === '/community-note-distributions') {
				const noteId = url.searchParams.get('noteId') != null ? Number(url.searchParams.get('noteId')) : null;
				const userId = url.searchParams.get('userId') != null ? Number(url.searchParams.get('userId')) : null;
				if (noteId != null && userId != null) {
					const row = await db.prepare('SELECT * FROM note_distribution WHERE note_id = ? AND user_id = ?').bind(noteId, userId).first();
					if (!row) return json(null);
					return json({ noteId: Number(row.note_id), userId: Number(row.user_id), tier: Number(row.tier), notified: Boolean(row.notified), createdAt: row.created_at ?? null });
				}
				let sql = 'SELECT * FROM note_distribution WHERE 1=1';
				const binds = [];
				if (noteId != null) { sql += ' AND note_id = ?'; binds.push(noteId); }
				if (userId != null) { sql += ' AND user_id = ?'; binds.push(userId); }
				const noteIdsParam = url.searchParams.get('noteIds');
				if (noteIdsParam) {
					const noteIds = noteIdsParam.split(',').map(Number).filter(Number.isSafeInteger);
					if (noteIds.length) { sql += ` AND note_id IN (${noteIds.map(() => '?').join(',')})`; binds.push(...noteIds); }
				}
				const { results } = await db.prepare(sql).bind(...binds).all();
				const out = (results || []).map((r) => ({ noteId: Number(r.note_id), userId: Number(r.user_id), tier: Number(r.tier), notified: Boolean(r.notified), createdAt: r.created_at ?? null }));
				return json(out);
			}

			if (method === 'GET' && pathname === '/community-note-distributions/batch') {
				const noteId=Number(url.searchParams.get('noteId'));
				const ids=(url.searchParams.get('userIds')||'').split(',').map(Number).filter(Number.isSafeInteger).slice(0,500);
				if(!Number.isSafeInteger(noteId)||noteId<=0||!ids.length)return json([]);
				const {results}=await db.prepare(`SELECT note_id,user_id,tier,notified,created_at FROM note_distribution WHERE note_id=? AND user_id IN (${ids.map(()=>'?').join(',')})`).bind(noteId,...ids).all();
				return json((results||[]).map(row=>({noteId:Number(row.note_id),userId:Number(row.user_id),tier:Number(row.tier),notified:Boolean(row.notified),createdAt:row.created_at??null})));
			}

			if (method === 'DELETE' && pathname.match(/^\/community-note-distributions\/(\d+)(?:\/(\d+))?$/)) {
				const parts = pathname.split('/');
				const noteId = Number(parts[2]);
				const userId = parts[3] != null ? Number(parts[3]) : null;
				if (userId == null) {
					await db.prepare('DELETE FROM note_distribution WHERE note_id = ?').bind(noteId).run();
				} else {
					await db.prepare('DELETE FROM note_distribution WHERE note_id = ? AND user_id = ?').bind(noteId, userId).run();
				}
				return json({ success: true });
			}

			if (method === 'POST' && pathname === '/users/common-follows') {
				const body = await request.json();
				const u1 = Number(body.userId);
				const u2 = Number(body.authorId ?? body.otherUserId);
				const { results } = await db.prepare('SELECT f1.following_id FROM follows f1 JOIN follows f2 ON f2.following_id = f1.following_id AND f2.follower_id = ? WHERE f1.follower_id = ?').bind(u2, u1).all();
				const c1 = await db.prepare('SELECT COUNT(*) AS c FROM follows WHERE follower_id = ?').bind(u1).first();
				const c2 = await db.prepare('SELECT COUNT(*) AS c FROM follows WHERE follower_id = ?').bind(u2).first();
				return json({ commonIds: (results || []).map((r) => Number(r.following_id)).filter(Number.isSafeInteger), userCount: Number(c1?.c || 0), authorCount: Number(c2?.c || 0) });
			}

			if (method === 'GET' && pathname === '/shared-group-membership') {
				const u1 = Number(url.searchParams.get('userId1'));
				const u2 = Number(url.searchParams.get('userId2'));
				let groups = 0;
				try {
					const row = await db.prepare('SELECT COUNT(*) AS c FROM group_memberships a JOIN group_memberships b ON a.group_id = b.group_id WHERE a.user_id = ? AND b.user_id = ? AND a.status = ? AND b.status = ?').bind(u1, u2, 'active', 'active').first();
					groups = Number(row?.c || 0);
				} catch (_) {}
				let dms = 0;
				// 全件を Worker へ運ばず、JSON 配列は json_each で、カンマ区切りの
				// 旧形式は文字列条件で、どちらも DB 側で数える。
				const countShared = async (table, column) => {
					let total = 0;
					const jsonRow = await db.prepare(
						`SELECT COUNT(*) AS c FROM ${table}
						  WHERE ${column} LIKE '[%'
						    AND EXISTS (SELECT 1 FROM json_each(${table}.${column}) WHERE CAST(value AS INTEGER) = ?)
						    AND EXISTS (SELECT 1 FROM json_each(${table}.${column}) WHERE CAST(value AS INTEGER) = ?)`
					).bind(u1, u2).first();
					total += Number(jsonRow?.c || 0);
					const legacyRow = await db.prepare(
						`SELECT COUNT(*) AS c FROM ${table}
						  WHERE ${column} NOT LIKE '[%'
						    AND (',' || REPLACE(${column}, ' ', '') || ',') LIKE ('%,' || CAST(CAST(? AS INTEGER) AS TEXT) || ',%')
						    AND (',' || REPLACE(${column}, ' ', '') || ',') LIKE ('%,' || CAST(CAST(? AS INTEGER) AS TEXT) || ',%')`
					).bind(u1, u2).first();
					total += Number(legacyRow?.c || 0);
					return total;
				};
				try { dms += await countShared('dm_channels', 'participants'); } catch (_) {}
				try { dms += await countShared('group_dms', 'member'); } catch (_) {}
				const total = groups + dms;
				const bonus = total > 0 ? 0.2 : 0;
				return json({ groups, dms, total, bonus });
			}

			if (method === 'POST' && pathname.match(/^\/posts\/(\d+)\/recommendation-penalty$/)) {
				const postId = Number(pathname.split('/')[2]);
				const body = await request.json();
				const delta = Number(body?.delta) || 0;
				const max = Number(body?.max) || 1;
				const row = await db.prepare('SELECT recommendation_penalty FROM posts WHERE id = ?').bind(postId).first();
				const current = Number(row?.recommendation_penalty) || 0;
				const next = Math.min(max, Math.max(0, current + delta));
				await db.prepare('UPDATE posts SET recommendation_penalty = ? WHERE id = ?').bind(next, postId).run();
				return json({ success: true, recommendation_penalty: next });
			}

			return notFound(`Path ${method} ${pathname} not handled`);
		} catch (error) {
			return internalError(error);
		}
	},
};

// Named exports are also used by isolated SQLite-backed migration tests.
export {
	importMigrationSnapshot,
	exportMigrationSnapshot,
	MIGRATION_TABLES,
	MIGRATION_COLUMNS,
	MIGRATION_INSERT_ORDER,
	MIGRATION_EXCLUDED_TABLES,
};
