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
	// 英小文字・数字・_・-・# だけのタグは、ja の照合順が
	// _ < - < # < 数字 < 英小文字の辞書順と一致するため、置き換えた
	// 文字列の単純比較で並び替えられる。それ以外は照合に任せる。
	let sortKey = tag;
	for (let i = 0; i < tag.length; i++) {
		const code = tag.charCodeAt(i);
		if (code === 95 || code === 45 || code === 35) {
			sortKey = tag.replace(/_/g, '\x01').replace(/-/g, '\x02').replace(/#/g, '\x03');
			// 置き換え対象以外の文字が混ざる場合は照合に任せる。
			for (let j = 0; j < tag.length; j++) {
				const c = tag.charCodeAt(j);
				if (!(c === 95 || c === 45 || c === 35
					|| (c >= 48 && c <= 57) || (c >= 97 && c <= 122))) { sortKey = null; break; }
			}
			break;
		}
		if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 122))) { sortKey = null; break; }
	}
	info = {
		id: cache.size,
		tag,
		norm,
		len: norm.length,
		isHashtag: tag.startsWith('#'),
		sortedChars,
		bigrams,
		distinctBigrams,
		sortKey,
	};
	cache.set(tag, info);
	return info;
}

// 並び替えたコード列同士の多重集合の共通部分の大きさ。
// cap に達した時点で打ち切り、cap 以上の値は cap として返す。
function sortedIntersectionCapped(a, b, cap) {
	let i = 0;
	let j = 0;
	let total = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) {
			total++; i++; j++;
			if (total >= cap) return cap;
		} else if (a[i] < b[j]) i++;
		else j++;
	}
	return total;
}

// 共通部分が need 以上かどうかだけを判定し、確定した時点で打ち切る。
function sortedIntersectionAtLeast(a, b, need) {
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
function isSimilarAboveThresholdRaw(a, b, threshold) {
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
	// 後段の判定でも maxLen - maxDist 未満かどうかだけを使うため、
	// 共通部分はその値で打ち切って数えれば足りる。
	const charCap = maxLen - maxDist;
	const charIntersection = sortedIntersectionCapped(a.sortedChars, b.sortedChars, charCap > 0 ? charCap : Infinity);
	const charLowerBound = Math.min(
		minLen,
		maxLen - maxDist,
		Math.floor((threshold / 2) * (len1 + len2 - 2)) + 1,
	);
	if (charIntersection < charLowerBound) return false;

	if ((s1.includes(s2) || s2.includes(s1)) && minLen / maxLen > threshold) return true;

	if (len1 >= 2 && len2 >= 2) {
		// bigram 類似度が閾値を超える共通数で打ち切る。超えない場合は
		// 打ち切られていないため、そのまま下の判定に使える。
		const bigramNeed = Math.floor((threshold / 2) * ((len1 - 1) + (len2 - 1))) + 1;
		const intersection = sortedIntersectionCapped(a.bigrams, b.bigrams, bigramNeed);
		if (intersection >= bigramNeed) return true;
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
	// 詳細表示では同じタグの組を一覧ごとに判定し直すため、結果を使い回す。
	const simCache = (options?.detailed || options?.summary) ? new Map() : null;
	const isSimilarAboveThreshold = (a, b, threshold) => {
		if (!simCache || threshold !== 0.75 || a.id >= 1048576 || b.id >= 1048576) {
			return isSimilarAboveThresholdRaw(a, b, threshold);
		}
		const key = a.id < b.id ? a.id * 1048576 + b.id : b.id * 1048576 + a.id;
		let value = simCache.get(key);
		if (value === undefined) {
			value = isSimilarAboveThresholdRaw(a, b, threshold);
			simCache.set(key, value);
		}
		return value;
	};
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
		let postHashtagForms = null;
		for (const match of hashtagMatches) {
			const rawTag = match.slice(1);
			if (rawTag.length <= 2) continue;
			// 数字だけの # はユーザーIDへのメンションなので、ハッシュタグにしない。
			let allDigits = true;
			for (let i = 0; i < rawTag.length; i++) {
				const code = rawTag.charCodeAt(i);
				if (code < 48 || code > 57) { allDigits = false; break; }
			}
			if (allDigits) continue;
			const lowerTag = rawTag.toLowerCase();
			if (!postHashtagForms) postHashtagForms = new Map();
			if (!postHashtagForms.has(lowerTag)) postHashtagForms.set(lowerTag, rawTag);
		}
		const postHashtags = postHashtagForms ? new Set(postHashtagForms.keys()) : null;

		if (needHashtags && postHashtags) {
			for (const tag of postHashtags) {
				const fullTag = `#${tag}`;
				let users = hashtagUsers.get(fullTag);
				if (!users) { users = new Set(); hashtagUsers.set(fullTag, users); }
				users.add(userId);
				let forms = hashtagForms.get(fullTag);
				if (!forms) { forms = new Map(); hashtagForms.set(fullTag, forms); }
				const form = `#${postHashtagForms.get(tag)}`;
				forms.set(form, (forms.get(form) || 0) + 1);
			}
		}

		let postWords = null;
		if (needWords) {
			const rawTags = Array.isArray(row.tags) ? row.tags : [];
			for (const rawTag of rawTags) {
				const tag = String(rawTag || '').trim().toLowerCase().replace(/^[#＃]/, '');
				if (tag.length > 2 && !(postHashtags && postHashtags.has(tag))) {
					if (!postWords) postWords = new Set();
					postWords.add(tag);
				}
			}

			if (postWords) {
				for (const word of postWords) {
					let users = wordUsers.get(word);
					if (!users) { users = new Set(); wordUsers.set(word, users); }
					users.add(userId);
				}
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
		// 一致部分に空白や # は含まれないため、小文字化だけが要る。
		let postCompoundTags = null;
		for (const phrase of phraseMatches) {
			if (phrase.length < 3 || phrase.length > 30) continue;
			const tag = phrase.toLowerCase();
			if (!(postHashtags && postHashtags.has(tag)) && !(postWords && postWords.has(tag))) {
				if (!postCompoundTags) postCompoundTags = new Set();
				postCompoundTags.add(tag);
			}
		}

		if (postCompoundTags) {
			for (const tag of postCompoundTags) {
				let users = tagUsers.get(tag);
				if (!users) { users = new Set(); tagUsers.set(tag, users); }
				users.add(userId);
			}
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
	const compareTags = (a, b) => {
		if (a.sortKey !== null && b.sortKey !== null) {
			return a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0;
		}
		return collator.compare(a.tag, b.tag);
	};
	const mapToMergedSortedList = (userMap, threshold = 0.75, displayNames = null) => {
		const items = [];
		for (const [tag, users] of userMap) {
			items.push({ tag, users, info: buildTagInfo(tag, tagInfoCache), probes: null, probeCount: 0 });
		}
		items.sort((a, b) => b.users.size - a.users.size || compareTags(a.info, b.info));

		const clusters = [];
		const bigramIndexes = [new Map(), new Map()];
		const unindexedClusters = [[], []];
		const useIndex = threshold >= 0.75;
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
		// 長さの上限で類似度が閾値を超えない組かどうかと、共通 bigram の
		// 下限は長さの組だけで決まるため、長さごとに表へ残す。
		const tablesByLen = new Map();
		const tablesFor = (len) => {
			let tables = tablesByLen.get(len);
			if (!tables) {
				tables = { blocked: [], need: [] };
				tablesByLen.set(len, tables);
			}
			return tables;
		};
		const lengthBlocked = (tables, len, repLen) => {
			let value = tables.blocked[repLen];
			if (value === undefined) {
				const minLen = Math.min(len, repLen);
				const maxLen = Math.max(len, repLen);
				value = minLen / maxLen <= threshold
					&& (minLen < 2 || (2 * (minLen - 1)) / ((len - 1) + (repLen - 1)) <= threshold);
				tables.blocked[repLen] = value;
			}
			return value;
		};
		if (useIndex) {
			let needsProbeOrder = false;
			for (const item of items) {
				const info = item.info;
				const distinct = info.distinctBigrams;
				item.probes = distinct;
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
				item.probeCount = need <= 1 ? distinct.length : Math.max(1, distinct.length - need + 1);
				if (item.probeCount < distinct.length) needsProbeOrder = true;
			}
			// 一部だけ引く項目がある場合だけ、珍しい bigram から引く順に並べる。
			// 全部引く項目は順序によらない。
			if (needsProbeOrder) {
				const bigramFreq = [new Map(), new Map()];
				for (const item of items) {
					const freq = bigramFreq[item.info.isHashtag ? 1 : 0];
					for (const bigram of item.info.distinctBigrams) {
						freq.set(bigram, (freq.get(bigram) || 0) + 1);
					}
				}
				const freqs = [];
				for (const item of items) {
					const distinct = item.info.distinctBigrams;
					if (item.probeCount >= distinct.length) continue;
					const freq = bigramFreq[item.info.isHashtag ? 1 : 0];
					const probes = distinct.slice();
					freqs.length = distinct.length;
					for (let i = 0; i < distinct.length; i++) freqs[i] = freq.get(distinct[i]) || 0;
					for (let i = 1; i < probes.length; i++) {
						const bigram = probes[i];
						const f = freqs[i];
						let j = i - 1;
						while (j >= 0 && (freqs[j] > f || (freqs[j] === f && probes[j] > bigram))) {
							probes[j + 1] = probes[j];
							freqs[j + 1] = freqs[j];
							j--;
						}
						probes[j + 1] = bigram;
						freqs[j + 1] = f;
					}
					item.probes = probes;
				}
			}
		}
		const clusterInfos = [];
		const clusterLens = [];
		const addToIndex = (clusterIndex, item) => {
			const info = item.info;
			const side = info.isHashtag ? 1 : 0;
			if (info.bigrams.length === 0) {
				unindexedClusters[side].push(clusterIndex);
				return;
			}
			const bigramIndex = bigramIndexes[side];
			for (let i = 0; i < info.distinctBigrams.length; i++) {
				const bigram = info.distinctBigrams[i];
				if (!bigramIndex.has(bigram)) bigramIndex.set(bigram, []);
				bigramIndex.get(bigram).push(clusterIndex);
			}
		};
		const seenStamp = new Int32Array(items.length);
		const probeHits = new Int32Array(items.length);
		const touched = [];
		const candidateScratch = new Int32Array(items.length);
		for (let entryIndex = 0; entryIndex < items.length; entryIndex++) {
			const item = items[entryIndex];
			const info = item.info;
			const tables = tablesFor(info.len);
			let merged = false;
			let candidateIndexes = null;
			if (useIndex && info.bigrams.length > 0) {
				const side = info.isHashtag ? 1 : 0;
				const distinct = info.distinctBigrams;
				const mark = entryIndex + 1;
				touched.length = 0;
				for (let i = 0; i < item.probeCount; i++) {
					const entries = bigramIndexes[side].get(item.probes[i]);
					if (!entries) continue;
					for (let e = 0; e < entries.length; e++) {
						const clusterIndex = entries[e];
						if (seenStamp[clusterIndex] !== mark) {
							seenStamp[clusterIndex] = mark;
							probeHits[clusterIndex] = 1;
							touched.push(clusterIndex);
						} else {
							probeHits[clusterIndex]++;
						}
					}
				}
				// 引いた分で重なった数に、引いていない分を足したものが
				// 共有数の上限になる。上限が必要量に届かない代表は除き、
				// 重なった数だけで必要量に達する代表は数え直さない。
				const excess = info.bigrams.length - distinct.length;
				const unprobed = distinct.length - item.probeCount;
				let candidateCount = 0;
				for (let t = 0; t < touched.length; t++) {
					const clusterIndex = touched[t];
					const repLen = clusterLens[clusterIndex];
					let blocked = tables.blocked[repLen];
					if (blocked === undefined) blocked = lengthBlocked(tables, info.len, repLen);
					if (blocked) continue;
					let needPair = tables.need[repLen];
					if (needPair === undefined) {
						needPair = minShared(repLen, info.len);
						tables.need[repLen] = needPair;
					}
					const hits = probeHits[clusterIndex];
					if (hits + unprobed < needPair - excess) continue;
					if (hits >= needPair
						|| sortedIntersectionAtLeast(clusterInfos[clusterIndex].bigrams, info.bigrams, needPair)) {
						candidateScratch[candidateCount++] = clusterIndex;
					}
				}
				for (const clusterIndex of unindexedClusters[side]) {
					candidateScratch[candidateCount++] = clusterIndex;
				}
				candidateIndexes = candidateScratch.subarray(0, candidateCount);
				candidateIndexes.sort();
			}
			for (let targetIndex = 0; targetIndex < (candidateIndexes ? candidateIndexes.length : clusters.length); targetIndex++) {
				const cluster = candidateIndexes ? clusters[candidateIndexes[targetIndex]] : clusters[targetIndex];
				if (cluster.info.isHashtag !== info.isHashtag) continue;
				if (lengthBlocked(tables, info.len, cluster.info.len)) continue;
				if (isSimilarAboveThreshold(cluster.info, info, threshold)) {
					if (cluster.borrowedUsers) {
						cluster.users = new Set(cluster.users);
						cluster.borrowedUsers = false;
					}
					for (const u of item.users) cluster.users.add(u);
					merged = true;
					break;
				}
			}
			if (!merged) {
				// 利用者の集合は他の一覧と共有されるため、合流するまでは写さない。
				clusters.push({ representative: item.tag, info, users: item.users, borrowedUsers: true });
				clusterInfos.push(info);
				clusterLens.push(info.len);
				if (useIndex) addToIndex(clusters.length - 1, item);
			}
		}

		return clusters
			.sort((a, b) => b.users.size - a.users.size || compareTags(a.info, b.info))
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
