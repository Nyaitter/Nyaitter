'use strict';

// 直近のポストからトレンドのタグ一覧を作る。rows は
// { userId, content, tags } の配列で、content は表示本文。

function normalizeTagString(value) {
	return String(value || '').trim().toLowerCase().replace(/^[#＃]/, '');
}

// 類似判定に使う文字列の情報。同じタグが複数の代表・一覧に繰り返し
// 現れるため、呼び出しの間だけ使い回す。
function buildTagInfo(tag, cache) {
	let info = cache.get(tag);
	if (info) return info;
	const norm = normalizeTagString(tag);
	// 文字と bigram はコード単位の数値で持つ。並び順は文字列のときと
	// 同じで、共通部分の数え上げが速くなる。
	const bigrams = [];
	for (let i = 0; i < norm.length - 1; i++) {
		bigrams.push(norm.charCodeAt(i) * 65536 + norm.charCodeAt(i + 1));
	}
	bigrams.sort((a, b) => a - b);
	const distinctBigrams = [];
	for (let i = 0; i < bigrams.length; i++) {
		if (i === 0 || bigrams[i] !== bigrams[i - 1]) distinctBigrams.push(bigrams[i]);
	}
	const sortedChars = [];
	for (let i = 0; i < norm.length; i++) sortedChars.push(norm.charCodeAt(i));
	sortedChars.sort((a, b) => a - b);
	info = {
		tag,
		norm,
		len: norm.length,
		isHashtag: tag.startsWith('#'),
		sortedChars,
		bigrams,
		distinctBigrams,
	};
	cache.set(tag, info);
	return info;
}

// 並び替えた文字コード列同士の多重集合の共通部分の大きさ。
function sortedCharIntersectionSize(a, b) {
	let i = 0;
	let j = 0;
	let total = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) { total++; i++; j++; }
		else if (a[i] < b[j]) i++;
		else j++;
	}
	return total;
}

// 並び替えた bigram のコード列同士の多重集合の共通部分の大きさ。
function sortedBigramIntersectionSize(a, b) {
	let i = 0;
	let j = 0;
	let total = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) { total++; i++; j++; }
		else if (a[i] < b[j]) i++;
		else j++;
	}
	return total;
}

// 共通部分が need 以上かどうかだけを判定し、確定した時点で打ち切る。
function sortedBigramIntersectionAtLeast(a, b, need) {
	if (need <= 0) return true;
	let i = 0;
	let j = 0;
	let total = 0;
	while (i < a.length && j < b.length) {
		if (total + Math.min(a.length - i, b.length - j) < need) return false;
		if (a[i] === b[j]) { total++; i++; j++; if (total >= need) return true; }
		else if (a[i] < b[j]) i++;
		else j++;
	}
	return total >= need;
}

// 判定は「類似度が閾値を超えるか」だけを使う。各成分の上限が閾値以下の
// ときは厳密な計算を省いても判定は変わらない。
function isSimilarAboveThreshold(a, b, threshold) {
	const s1 = a.norm;
	const s2 = b.norm;
	if (s1 === s2) return 1.0 > threshold;
	if (!s1 || !s2) return false;

	const len1 = a.len;
	const len2 = b.len;
	const maxLen = Math.max(len1, len2);
	const minLen = Math.min(len1, len2);

	// 長さ比と bigram 類似度の上限がどちらも閾値以下なら、包含・
	// bigram・編集距離の全成分が閾値を超えないため不一致で確定する。
	if (minLen / maxLen <= threshold
		&& (minLen < 2 || (2 * (minLen - 1)) / ((len1 - 1) + (len2 - 1)) <= threshold)) {
		return false;
	}

	// 編集距離が閾値を超えるために許される上限。
	const maxDist = Math.ceil((1 - threshold) * maxLen) - 1;

	// どの成分で閾値を超える場合も、文字の多重集合の共通部分は
	// 一定以上になる。包含なら短い方の長さ、編集距離なら
	// maxLen - maxDist、bigram なら共通 bigram の数以上である。
	const charIntersection = sortedCharIntersectionSize(a.sortedChars, b.sortedChars);
	const charLowerBound = Math.min(
		minLen,
		maxLen - maxDist,
		Math.floor((threshold / 2) * (len1 + len2 - 2)) + 1,
	);
	if (charIntersection < charLowerBound) return false;

	if ((s1.includes(s2) || s2.includes(s1)) && minLen / maxLen > threshold) return true;

	if (len1 >= 2 && len2 >= 2) {
		const intersection = sortedBigramIntersectionSize(a.bigrams, b.bigrams);
		if ((2 * intersection) / ((len1 - 1) + (len2 - 1)) > threshold) return true;
		// 編集距離が maxDist 以下なら、短い方の bigram は少なくとも
		// (minLen - 1) - 2 * maxDist 個が相手にも現れる。それ未満なら
		// 編集距離でも閾値を超えないため、距離計算を省ける。
		if (intersection < (minLen - 1) - 2 * maxDist) return false;
	}

	if (1 - Math.abs(len1 - len2) / maxLen > threshold) {
		// 編集距離は、文字の多重集合で共通する分を除いた長さ以上になる。
		if (maxLen - charIntersection > maxDist) return false;
		if (maxDist >= 0) {
			// 行の最小値が上限を超えた時点で、最終的な距離も超えるため打ち切る。
			let prev = new Array(len2 + 1);
			for (let j = 0; j <= len2; j++) prev[j] = j;
			for (let i = 1; i <= len1; i++) {
				const cur = new Array(len2 + 1);
				cur[0] = i;
				let rowMin = Infinity;
				for (let j = 1; j <= len2; j++) {
					const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
					cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
					if (cur[j] < rowMin) rowMin = cur[j];
				}
				if (rowMin > maxDist) return false;
				prev = cur;
			}
			if (1 - prev[len2] / maxLen > threshold) return true;
		}
	}

	return false;
}

function buildTrendingTags(rows, limit = 10, options = {}) {
	const normalizedLimit = Math.max(1, Math.min(Number(limit) || 10, 50));
	const type = typeof options === 'string' ? options : options?.type;
	// 返す一覧に必要な集計だけを行う。
	const needHashtags = type !== 'words' && type !== 'tags';
	const needWords = type !== 'hashtags';
	const needPhrases = type !== 'hashtags' && type !== 'words';

	const hashtagUsers = new Map(); // tag -> Set<userId>
	const hashtagForms = new Map(); // tag -> Map<元の表記, 投稿数>
	const tagUsers = new Map();     // tag -> Set<userId>
	const wordUsers = new Map();    // word -> Set<userId>

	for (const row of rows) {
		const userId = row.userId || 'anonymous';
		const content = row.content || '';
		const hashtagMatches = (content.includes('#') || content.includes('＃'))
			? content.match(/(?:#|＃)([\p{L}\p{N}_-]{1,48})/gu) || []
			: [];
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

		if (needHashtags) {
			for (const tag of postHashtags) {
				const fullTag = `#${tag}`;
				if (!hashtagUsers.has(fullTag)) hashtagUsers.set(fullTag, new Set());
				hashtagUsers.get(fullTag).add(userId);
				if (!hashtagForms.has(fullTag)) hashtagForms.set(fullTag, new Map());
				const forms = hashtagForms.get(fullTag);
				const form = `#${postHashtagForms.get(tag)}`;
				forms.set(form, (forms.get(form) || 0) + 1);
			}
		}

		let postWords = new Set();
		if (needWords) {
			const rawTags = Array.isArray(row.tags) ? row.tags : [];
			for (const rawTag of rawTags) {
				const tag = String(rawTag || '').trim().toLowerCase().replace(/^[#＃]/, '');
				if (tag.length > 2 && !postHashtags.has(tag)) postWords.add(tag);
			}

			for (const word of postWords) {
				if (!wordUsers.has(word)) wordUsers.set(word, new Set());
				wordUsers.get(word).add(userId);
			}
		}

		if (!needPhrases) continue;

		// tags: 「単語より1段階広い範囲」
		let sanitizedContent = content;
		if (sanitizedContent.includes('://')) sanitizedContent = sanitizedContent.replace(/https?:\/\/[^\s]+/giu, ' ');
		if (sanitizedContent.includes('@')) sanitizedContent = sanitizedContent.replace(/@[\p{L}\p{N}_-]+/giu, ' ');
		if (sanitizedContent.includes('#') || sanitizedContent.includes('＃')) {
			sanitizedContent = sanitizedContent.replace(/[#＃][\p{L}\p{N}_-]+/gu, ' ');
		}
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

	const tagInfoCache = new Map();
	const collator = new Intl.Collator('ja');
	// 類似と判定されるペアでは、共通する bigram の数が各成分の必要量の
	// 最小値以上になる。包含なら短い方の bigram 全部、bigram 類似度なら
	// 閾値を超える分、編集距離なら距離で壊れる分を引いた残りである。
	// 閾値 0.75 以上ではこの最小値は 1 以上になるため、bigram を1つも
	// 共有しない代表は類似になり得ず、索引で候補を絞っても結果は変わらない。
	const minSharedBigrams = (len1, len2, threshold) => {
		const minLen = Math.min(len1, len2);
		const maxLen = Math.max(len1, len2);
		let bound = Math.floor((threshold / 2) * (len1 + len2 - 2)) + 1;
		if (minLen / maxLen > threshold) {
			const maxDist = Math.ceil((1 - threshold) * maxLen) - 1;
			bound = Math.min(bound, minLen - 1, (minLen - 1) - 2 * maxDist);
		}
		return bound;
	};
	const mapToMergedSortedList = (userMap, threshold = 0.75, displayNames = null) => {
		const sorted = Array.from(userMap.entries())
			.sort((a, b) => b[1].size - a[1].size || collator.compare(a[0], b[0]));

		const clusters = [];
		const bigramIndexes = [new Map(), new Map()];
		const unindexedClusters = [[], []];
		const useIndex = threshold >= 0.75;
		// bigram の出現頻度。候補を引くときは珍しい bigram から引く。
		const bigramFreq = [new Map(), new Map()];
		const infos = sorted.map(([tag]) => buildTagInfo(tag, tagInfoCache));
		// 候補を引く順序は出現頻度で決まるため、一覧の最初に並べておく。
		const probeOrders = new Array(infos.length);
		if (useIndex) {
			for (const info of infos) {
				const freq = bigramFreq[info.isHashtag ? 1 : 0];
				for (const bigram of info.distinctBigrams) {
					freq.set(bigram, (freq.get(bigram) || 0) + 1);
				}
			}
			for (let i = 0; i < infos.length; i++) {
				const info = infos[i];
				const freq = bigramFreq[info.isHashtag ? 1 : 0];
				probeOrders[i] = info.distinctBigrams.slice()
					.sort((a, b) => (freq.get(a) || 0) - (freq.get(b) || 0));
			}
		}
		const clusterInfos = [];
		const clusterLens = [];
		const addToIndex = (clusterIndex, info) => {
			const side = info.isHashtag ? 1 : 0;
			if (info.bigrams.length === 0) {
				unindexedClusters[side].push(clusterIndex);
				return;
			}
			const bigramIndex = bigramIndexes[side];
			for (const bigram of info.distinctBigrams) {
				if (!bigramIndex.has(bigram)) bigramIndex.set(bigram, []);
				bigramIndex.get(bigram).push(clusterIndex);
			}
		};
		// 長さの組だけで決まる下限は、一覧の間だけ使い回す。
		const boundMinByLen = new Map();
		const minSharedByPair = new Map();
		const minShared = (len1, len2) => {
			if (len1 >= 256 || len2 >= 256) return minSharedBigrams(len1, len2, threshold);
			const key = len1 * 256 + len2;
			let value = minSharedByPair.get(key);
			if (value === undefined) {
				value = minSharedBigrams(len1, len2, threshold);
				minSharedByPair.set(key, value);
			}
			return value;
		};
		const seenStamp = new Int32Array(sorted.length);
		for (let entryIndex = 0; entryIndex < sorted.length; entryIndex++) {
			const [tag, users] = sorted[entryIndex];
			const info = infos[entryIndex];
			let merged = false;
			let candidateIndexes = null;
			if (useIndex && info.bigrams.length > 0) {
				const side = info.isHashtag ? 1 : 0;
				const distinct = info.distinctBigrams;
				// 類似なら、重複を除いた bigram も一定数以上を共有する。
				// その数から逆算すると、珍しい順に並べた先頭のいくつかは
				// 必ず相手と重なるため、引くのはその分だけでよい。
				let boundMin = boundMinByLen.get(info.len);
				if (boundMin === undefined) {
					boundMin = Infinity;
					for (let repLen = 2; repLen <= Math.max(2, info.len * 2); repLen++) {
						boundMin = Math.min(boundMin, minShared(repLen, info.len));
					}
					boundMinByLen.set(info.len, boundMin);
				}
				const need = boundMin - (info.bigrams.length - distinct.length);
				const probeCount = need <= 1 ? distinct.length : Math.max(1, distinct.length - need + 1);
				const probes = probeOrders[entryIndex];
				const mark = entryIndex + 1;
				candidateIndexes = [];
				for (let i = 0; i < probeCount; i++) {
					const entries = bigramIndexes[side].get(probes[i]);
					if (!entries) continue;
					for (const clusterIndex of entries) {
						if (seenStamp[clusterIndex] === mark) continue;
						seenStamp[clusterIndex] = mark;
						// 長さの上限で類似度が閾値を超えない組は、共通部分を
						// 数える前に除く。
						const repLen = clusterLens[clusterIndex];
						const minLen = repLen < info.len ? repLen : info.len;
						const maxLen = repLen < info.len ? info.len : repLen;
						if (minLen / maxLen <= threshold
							&& (minLen < 2 || (2 * (minLen - 1)) / ((repLen - 1) + (info.len - 1)) <= threshold)) {
							continue;
						}
						const repInfo = clusterInfos[clusterIndex];
						if (sortedBigramIntersectionAtLeast(repInfo.bigrams, info.bigrams,
							minShared(repLen, info.len))) {
							candidateIndexes.push(clusterIndex);
						}
					}
				}
				for (const clusterIndex of unindexedClusters[side]) candidateIndexes.push(clusterIndex);
				candidateIndexes.sort((a, b) => a - b);
			}
			for (let targetIndex = 0; targetIndex < (candidateIndexes ? candidateIndexes.length : clusters.length); targetIndex++) {
				const cluster = candidateIndexes ? clusters[candidateIndexes[targetIndex]] : clusters[targetIndex];
				if (cluster.info.isHashtag !== info.isHashtag) continue;
				// 長さの上限で類似度が閾値を超えないペアは判定を省く（結果は変わらない）。
				const repInfo = cluster.info;
				const minLen = Math.min(repInfo.len, info.len);
				const maxLen = Math.max(repInfo.len, info.len);
				if (minLen / maxLen <= threshold
					&& (minLen < 2 || (2 * (minLen - 1)) / ((repInfo.len - 1) + (info.len - 1)) <= threshold)) {
					continue;
				}
				if (isSimilarAboveThreshold(repInfo, info, threshold)) {
					for (const u of users) cluster.users.add(u);
					merged = true;
					break;
				}
			}
			if (!merged) {
				clusters.push({ representative: tag, info, users: new Set(users) });
				clusterInfos.push(info);
				clusterLens.push(info.len);
				if (useIndex) addToIndex(clusters.length - 1, info);
			}
		}

		return clusters
			.sort((a, b) => b.users.size - a.users.size || collator.compare(a.representative, b.representative))
			.slice(0, normalizedLimit)
			.map((c) => ({
				tag_name: displayNames?.get(c.representative) || c.representative,
				occurrence_count: c.users.size,
			}));
	};

	const hashtagDisplayNames = () => {
		const displayNames = new Map();
		for (const [fullTag, forms] of hashtagForms) {
			let bestForm = null;
			let bestCount = -1;
			for (const [form, count] of forms) {
				if (count > bestCount) { bestForm = form; bestCount = count; }
			}
			if (bestForm) displayNames.set(fullTag, bestForm);
		}
		return displayNames;
	};

	if (type === 'hashtags') return mapToMergedSortedList(hashtagUsers, 0.75, hashtagDisplayNames());
	if (type === 'words') return mapToMergedSortedList(wordUsers);
	if (type === 'tags') {
		const tagsList = mapToMergedSortedList(tagUsers);
		return tagsList.length > 0 ? tagsList : mapToMergedSortedList(wordUsers);
	}

	// 一覧同士で重なる語だけ利用者の集合を合わせる。重ならない語は
	// 元の集合をそのまま使い、集計側は写しを作ってから足すため元は変わらない。
	const mergedUsers = new Map();
	const borrowedKeys = new Set();
	for (const userMap of [hashtagUsers, wordUsers, tagUsers]) {
		for (const [k, set] of userMap) {
			const existing = mergedUsers.get(k);
			if (!existing) {
				mergedUsers.set(k, set);
				borrowedKeys.add(k);
			} else if (borrowedKeys.has(k)) {
				mergedUsers.set(k, new Set([...existing, ...set]));
				borrowedKeys.delete(k);
			} else {
				for (const u of set) existing.add(u);
			}
		}
	}
	const displayNames = hashtagDisplayNames();
	const trendsList = mapToMergedSortedList(mergedUsers, 0.75, displayNames);

	if (options?.summary || options?.detailed) {
		const hashtagsList = mapToMergedSortedList(hashtagUsers, 0.75, displayNames);
		const wordsList = mapToMergedSortedList(wordUsers);
		const tagsList = mapToMergedSortedList(tagUsers);
		return {
			trends: trendsList,
			hashtags: hashtagsList,
			tags: tagsList.length > 0 ? tagsList : wordsList,
			words: wordsList,
		};
	}

	return trendsList;
}

module.exports = { buildTrendingTags };
