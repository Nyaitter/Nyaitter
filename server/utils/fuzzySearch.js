'use strict';

/**
 * 類似度および80%許容のあいまい検索ユーティリティ
 *
 * 判定結果は従来の全行列 Levenshtein と同じ値を返す。計算は
 * バイグラムの共通数による下限判定と、帯幅を絞った距離計算、
 * 長い文字列向けのビット並列距離計算で済ませ、窓ごとに
 * 二次元の表を作らない。
 */

function normalizeForSimilarity(value) {
	return String(value || '').trim().toLowerCase().replace(/^[#＃]/, '');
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

function editLimit(length, threshold) {
	return Math.floor((1 - threshold) * length + 1e-9);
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
	const limit = editLimit(maxLen, goal);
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

// A target window is a contiguous substring even after trim/leading '#' removal.
// Its multiset of bigrams cannot contain more of any query bigram than the
// target as a whole. Derive the smallest overlap that could pass ANY of the
// existing exact-window, substring, Dice or edit-distance branches; using the
// maximum number of occurrences whenever a gram simply exists is conservative.
// Keep this optimization to the production 0.8 threshold and nontrivial words.
function minimumWindowBigrams(qLen, similarityLen, threshold) {
	if (threshold !== 0.8 || similarityLen < 5) return 0;
	let minimum = Infinity;
	for (let lenS = 1; lenS <= qLen + 1; lenS++) {
		const maxLen = Math.max(lenS, similarityLen);
		const minLen = Math.min(lenS, similarityLen);
		if (minLen / maxLen >= threshold) minimum = Math.min(minimum, minLen - 1);
		if (lenS >= 2) {
			const diceRequired = Math.ceil(threshold * (lenS + similarityLen - 2) / 2 - 1e-9);
			if (diceRequired <= minLen - 1) minimum = Math.min(minimum, diceRequired);
		}
		const limit = editLimit(maxLen, threshold);
		if (Math.abs(lenS - similarityLen) <= limit) {
			// Same conservative overlap bound as below, before Levenshtein.
			minimum = Math.min(minimum, lenS >= 2 ? Math.max(0, maxLen - 2 - 2 * limit) : 0);
		}
	}
	return Number.isFinite(minimum) ? minimum : 0;
}

function hasPossibleWindow(target, counts, minimum) {
	if (minimum <= 0) return true;
	let possible = 0;
	for (const [gram, count] of counts) {
		if (target.includes(gram)) possible += count;
		if (possible >= minimum) return true;
	}
	return false;
}

function createFuzzyMatcher(query, threshold = 0.8) {
	const q = String(query || '').trim().toLowerCase().replace(/^[#＃]/, '');
	let prepared;
	return text => {
		const target = String(text || '').trim().toLowerCase();
		if (!target || !q) return false;
		if (target.includes(q)) return true;
		if (q.length <= 1 || threshold > 1 || target.length < q.length - 1) return false;
		if (!prepared) {
			const qSim = normalizeForSimilarity(q);
			prepared = {
				qSim, qBigrams: bigramCounts(qSim),
				minimum: minimumWindowBigrams(q.length, qSim.length, threshold),
			};
		}
		if (!hasPossibleWindow(target, prepared.qBigrams, prepared.minimum)) return false;
		return fuzzyMatchWindows(target, q, threshold, prepared);
	};
}

/**
 * テキスト中に対象クエリが80%以上の類似度であいまい一致するか判定する
 * @param {string} text - 検索対象テキスト
 * @param {string} query - 検索クエリ
 * @param {number} threshold - 許容閾値
 * @returns {boolean}
 */
function isFuzzyMatch(text, query, threshold = 0.8) {
	return createFuzzyMatcher(query, threshold)(text);
}

function fuzzyMatchWindows(target, q, threshold, prepared) {
	const qLen = q.length;
	// 窓ごとの類似度計算では、クエリ側にもう一度先頭の # 除去が掛かる。
	const { qSim, qBigrams } = prepared;
	// 2文字の語に対する窓は最長3文字。完全一致以外は各指標とも最大2/3。
	if (qLen === 2 && qSim === q && editLimit(qLen + 1, threshold) === 0) return false;
	if (!qSim) {
		for (const windowLen of [qLen, qLen - 1, qLen + 1]) {
			if (windowLen <= 0 || windowLen > target.length) continue;
			for (let i = 0; i <= target.length - windowLen; i += 1) {
				if (calculateStringSimilarity(target.slice(i, i + windowLen), q) >= threshold) return true;
			}
		}
		return false;
	}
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
			// The same overlap bound also applies to the raw window itself.
			// Normalizing the window only removes leading/trailing code units,
			// so its shared bigram multiset cannot grow. Skip all expensive
			// similarity work for dispersed query grams which never co-occur.
			if (windowIntersection < prepared.minimum) continue;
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
			const limit = editLimit(maxLen, threshold);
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

module.exports = {
	calculateStringSimilarity,
	boundedStringSimilarity,
	isFuzzyMatch,
	createFuzzyMatcher,
};
