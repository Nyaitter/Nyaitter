const { opportunityBonus } = require('./authorOpportunity');
const { recommendationValue, shareFactor, seenFactor } = require('./recommendationValue');

/**
 * Shared in-memory post recommendation scoring utility.
 * Keeps databases focused purely on data delivery while Node.js performs scoring.
 *
 * Scoring is intentionally additive but each component is normalized to a bounded
 * range so that no single signal (especially recency) can dominate the feed.
 * Interest affinity is now the largest term, which is what makes the "for you"
 * tab feel closer to what the viewer actually cares about.
 */

// Component ceilings (sum ≈ 162 before penalties).
const RECENCY_MAX = 45;
const RECENCY_HALF_LIFE_HOURS = 18;
const ENGAGEMENT_MAX = 20;
const ENGAGEMENT_SCALE = 8;
const FOLLOW_DIRECT = 22;
const FOLLOW_EXTENDED = 9;
const AFFINITY_MAX = 60;
const AFFINITY_SCALE = 0.8;
// 減衰後の興味スコアがこの値なら「その語に Fully 関心がある」とみなす基準。
// (スター ±3 / いいね ±1 / 自分の投稿 +1 なので、スター4件程度で到達する強さ)
const AFFINITY_REFERENCE = 12;
// ジャンル補正: キーワードより粗い一致なので上限は小さめに置く。
// 投稿側の分類スコアはこの値で満点として、一致の強さに反映する。
const GENRE_BONUS_MAX = 24;
const GENRE_BONUS_SCALE = 0.9;
const GENRE_SCORE_REFERENCE = 4;
const GENRE_MINI_WEIGHT = 0.6;
// 先頭タグは投稿者の主トピックであることが多いので、一致時に少しだけ重くする。
const FIRST_TAG_BOOST = 1.25;
// 候補窓の中でありふれたタグは区別力を欠くため、一致の重みを半減させる (IDF-lite)。
// 閾値は候補数の1割。ただし窓が小さいときは最低10件までは対象にしない。
const COMMON_TAG_RATIO = 0.1;
const COMMON_TAG_MIN_COUNT = 10;
const COMMON_TAG_DAMPING = 0.5;

// 年齢近接ボーナス: 閲覧者と投稿者の推定年齢（どちらも投稿内容からの推定）が
// 近いほど大きく、差が開くほど指数的に減る。どちらか不明なら 0。
const AGE_PROXIMITY_MAX = 15;
const AGE_PROXIMITY_SCALE_YEARS = 6;

function ageProximityScore(viewerAgeEstimate, authorAgeEstimate) {
	const viewerAge = viewerAgeEstimate == null ? NaN : Number(viewerAgeEstimate);
	const authorAge = authorAgeEstimate == null ? NaN : Number(authorAgeEstimate);
	if (!Number.isFinite(viewerAge) || !Number.isFinite(authorAge)) return 0;
	if (viewerAge <= 0 || authorAge <= 0) return 0;
	return AGE_PROXIMITY_MAX * Math.exp(-Math.abs(viewerAge - authorAge) / AGE_PROXIMITY_SCALE_YEARS);
}

// Negative signals.
// 「関連性が低いと評価」は候補から外さず、スコアを下げて解決する。
// 評価した投稿自体は乗算で強く沈め、著者ペナルティは評価の回数で強まる。
const DISLIKED_POST_SCORE_FACTOR = 0.2;
const DISLIKED_AUTHOR_PENALTY_BASE = 30;
const DISLIKED_AUTHOR_PENALTY_STEP = 25;
const DISLIKED_AUTHOR_PENALTY_MAX = 105;
// 「興味なし」にした投稿のタグは、その話題への負の興味として最大でこの値まで引く。
// タグごとに評価回数の3分の1ずつ効き、繰り返すほど上限に近づく。
const NEGATIVE_TAG_MAX_PENALTY = 14;
// 反応済みの投稿は加算ペナルティではなく乗算で強く沈める（高い素点でも再浮上しにくくする）。
const REACTED_SCORE_FACTOR = 0.3;
// 表示済み（見たが反応していない）投稿の減点。反応済みより弱い信号なので、
// 減点も反応済み（0.3）より弱く、無減点（1.0）との中間に置く。
const VIEWED_SCORE_FACTOR = 0.7;
// 信頼スコアが負の投稿者は、スコアの下限までの割合に応じて最大でこの割合まで沈める。
const LOW_TRUST_DEMOTION_MAX = 0.5;
const LOW_TRUST_RANGE = 50;

// Diversity caps for a single page.
const AUTHOR_CAP = 2;
const TOPIC_CAP = 4;
// 発見枠: フォロー中著者だけで上位が埋まる場合に、非フォローの最良候補を1件だけ5位へ入れる。
const EXPLORATION_POSITION = 4;
const EXPLORATION_MIN_FOLLOWS = 5;
// 発見枠で低露出の著者を優先するときの品質の下限: 最良候補のスコアのこの割合を
// 下回る投稿は、露出が少なくても救済の対象にしない。
const EXPLORATION_EXPOSURE_SCORE_RATIO = 0.5;

function parseTags(tags) {
	if (Array.isArray(tags)) return tags;
	if (typeof tags === 'string') {
		try {
			const parsed = JSON.parse(tags);
			return Array.isArray(parsed) ? parsed : [];
		} catch (_) {
			return [];
		}
	}
	return [];
}

// 投稿に保存されたジャンル分類 [{ id, score, minis: [{ id, score }] }] を読む。
function parseGenres(genres) {
	const raw = parseTags(genres);
	const parsed = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') continue;
		const id = String(entry.id || '');
		if (!id) continue;
		const score = Number(entry.score);
		const minis = [];
		for (const mini of Array.isArray(entry.minis) ? entry.minis : []) {
			if (!mini || typeof mini !== 'object' || !mini.id) continue;
			const miniScore = Number(mini.score);
			minis.push({ id: String(mini.id), score: Number.isFinite(miniScore) && miniScore > 0 ? miniScore : 0 });
		}
		parsed.push({ id, score: Number.isFinite(score) && score > 0 ? score : 0, minis });
	}
	return parsed;
}

// ジャンル親和度もキーワードと同じ絶対基準で 0..1 に詰める。
function normalizeGenreProfile(genreProfile) {
	const normalized = new Map();
	if (!(genreProfile instanceof Map) || genreProfile.size === 0) return normalized;
	for (const [key, value] of genreProfile.entries()) {
		const numeric = Number(value) || 0;
		if (numeric <= 0) continue;
		const normalizedKey = String(key || '');
		if (!normalizedKey) continue;
		const scaled = Math.min(1, numeric / AFFINITY_REFERENCE);
		if (scaled > (normalized.get(normalizedKey) || 0)) normalized.set(normalizedKey, scaled);
	}
	return normalized;
}

function genreStrength(score) {
	return Math.min(1, (Number(score) || 0) / GENRE_SCORE_REFERENCE);
}

// タグの表記揺れ（全角/半角・大文字小文字）を吸収する正規化。興味プロファイル側と
// 投稿タグ側の両方に同じ正規化をかけることで、保存形式を変えずに一致率を上げる。
function normalizeTag(tag) {
	return String(tag || '').trim().normalize('NFKC').toLowerCase();
}

/**
 * 「単語」より「複合語・句」を重視する。複合語は具体的な関心を表すため、
 * 単語一致の 2 倍の重みを与える。
 */
function tagWeight(normalizedTag) {
	if (normalizedTag.includes('の')) return 2;
	if (normalizedTag.length >= 4 && /^[\p{Script=Han}\p{Script=Katakana}a-zA-Z0-9_-]+$/u.test(normalizedTag)) {
		return 2;
	}
	return 1;
}

/**
 * 生の興味スコアを絶対基準で 0..1 に詰め、利用量に依存しない重みにする。
 * プロファイル内の最大値で割る方式だと、偶発的な1件のいいねだけでも満点になり、
 * 「興味の薄さ」が反映されずフィード全体がその語に傾く。絶対基準で頭打ちにする。
 */
function normalizeProfile(keywordProfile) {
	const normalized = new Map();
	if (!(keywordProfile instanceof Map) || keywordProfile.size === 0) return normalized;
	for (const [keyword, value] of keywordProfile.entries()) {
		const numeric = Number(value) || 0;
		if (numeric <= 0) continue;
		const key = normalizeTag(keyword);
		if (!key) continue;
		const scaled = Math.min(1, numeric / AFFINITY_REFERENCE);
		if (scaled > (normalized.get(key) || 0)) normalized.set(key, scaled);
	}
	return normalized;
}

function toCountMap(source, { numericKeys = false } = {}) {
	if (source instanceof Map) {
		if (!numericKeys) return source;
		let numeric = true;
		for (const [key, value] of source) {
			if (typeof key !== 'number' || typeof value !== 'number') { numeric = false; break; }
		}
		if (numeric) return source;
		return new Map([...source.entries()].map(([key, value]) => [Number(key), Number(value) || 0]));
	}
	if (source && typeof source === 'object') {
		return new Map(Object.entries(source).map(([key, value]) => [numericKeys ? Number(key) : key, Number(value) || 0]));
	}
	return new Map();
}

// 発見枠: 先頭 EXPLORATION_POSITION+1 件が全てフォロー中著者なら、非フォロー著者の
// 最良候補を5位へ入れる。選択済みの中に候補があれば5位と入れ替え、無ければ圏外から
// 挿入して末尾を落とす（件数は維持し、多様性キャップも維持する）。順序の決定性は保つ。
// 発見枠の候補が複数あるときは、露出の少ない著者を優先する。ただし最良候補の
// スコアの半分を下回る投稿は対象にしない（質の下限）。露出の記録が無い著者は
// 低露出として扱わない。露出マップが渡されなければ従来どおりプールの先頭を選ぶ。
function pickExplorationCandidate(candidates, exposureById) {
	if (candidates.length === 0) return null;
	if (!exposureById) return candidates[0];
	const bestScore = candidates[0].score;
	const qualified = candidates.filter(
		(item) => item.score >= bestScore * EXPLORATION_EXPOSURE_SCORE_RATIO,
	);
	const pool = qualified.length > 0 ? qualified : candidates;
	let best = pool[0];
	let bestExposure = exposureById.get(best.authorId) ?? Infinity;
	for (let i = 1; i < pool.length; i += 1) {
		const exposure = exposureById.get(pool[i].authorId) ?? Infinity;
		if (exposure < bestExposure) {
			best = pool[i];
			bestExposure = exposure;
		}
	}
	return best;
}

function applyExploration(selected, pool, followCount, exposureById = null) {
	if (followCount < EXPLORATION_MIN_FOLLOWS) return selected;
	if (selected.length <= EXPLORATION_POSITION) return selected;
	const head = selected.slice(0, EXPLORATION_POSITION + 1);
	if (head.some((item) => !item.directFollowed)) return selected;
	const inSelected = pickExplorationCandidate(
		selected.slice(EXPLORATION_POSITION + 1).filter((item) => !item.directFollowed),
		exposureById,
	);
	if (inSelected) {
		const at = selected.indexOf(inSelected);
		selected[at] = selected[EXPLORATION_POSITION];
		selected[EXPLORATION_POSITION] = inSelected;
		return selected;
	}
	const selectedIds = new Set(selected.map((item) => item.id));
	const authorCounts = new Map();
	const topicCounts = new Map();
	for (const item of selected) {
		if (item.authorId != null) authorCounts.set(item.authorId, (authorCounts.get(item.authorId) || 0) + 1);
		if (item.topTag) topicCounts.set(item.topTag, (topicCounts.get(item.topTag) || 0) + 1);
	}
	const outsider = pickExplorationCandidate(
		pool.filter((item) => {
			if (item.directFollowed || selectedIds.has(item.id)) return false;
			if (item.authorId != null && (authorCounts.get(item.authorId) || 0) >= AUTHOR_CAP) return false;
			if (item.topTag && (topicCounts.get(item.topTag) || 0) >= TOPIC_CAP) return false;
			return true;
		}),
		exposureById,
	);
	if (!outsider) return selected;
	// 挿入で元の5位が落ちてしまう小さいページでは挿入しない。
	if (selected.length <= EXPLORATION_POSITION + 1) return selected;
	selected.splice(EXPLORATION_POSITION, 0, outsider);
	selected.pop();
	return selected;
}

function recommendationTrustScore(profile, qualitySignals = false) {
	const trust = Math.min(0, Number(profile?.trust?.score) || 0);
	const risk = qualitySignals ? Math.max(0, Number(profile?.risk?.score) || 0) : 0;
	return -Math.min(50, Math.max(-trust, risk)) || 0;
}

const NO_KEYWORD_MATCH = Object.freeze({ score: 0, facet: null });

function prepareNegativeFeedback(negativeTagCounts) {
	const negativeTags = new Map();
	for (const [tag, count] of toCountMap(negativeTagCounts).entries()) {
		const key = normalizeTag(tag);
		if (key && count > (negativeTags.get(key) || 0)) negativeTags.set(key, count);
	}
	return tags => {
		if (!negativeTags.size) return 0;
		let mass = 0;
		for (const tag of tags) mass += Math.min(1, (negativeTags.get(tag) || 0) / 3);
		return Math.min(1, mass);
	};
}

function prepareKeywordInterest(posts, keywordProfile) {
	const profile = normalizeProfile(keywordProfile);
	// 事前パス: タグのパースと正規化は候補ごとに1回だけ行い、affinity 照合・
	// トピック判定・出現頻度 (IDF-lite) で使い回す。
	const prepared = new Array(posts.length);
	const tagDocumentFrequency = new Map();
	const normalizedTagCache = new Map();
	for (let i = 0; i < posts.length; i += 1) {
		const post = posts[i];
		const seen = new Set();
		const tags = [];
		if (post) {
			for (const rawTag of parseTags(post.tags)) {
				let normalizedTag = normalizedTagCache.get(rawTag);
				if (normalizedTag === undefined) {
					normalizedTag = normalizeTag(rawTag);
					normalizedTagCache.set(rawTag, normalizedTag);
				}
				if (!normalizedTag || seen.has(normalizedTag)) continue;
				seen.add(normalizedTag);
				tags.push(normalizedTag);
				tagDocumentFrequency.set(normalizedTag, (tagDocumentFrequency.get(normalizedTag) || 0) + 1);
			}
		}
		prepared[i] = tags;
	}
	const commonTagThreshold = Math.max(COMMON_TAG_MIN_COUNT, Math.ceil(posts.length * COMMON_TAG_RATIO));
	const tagWeightCache = new Map();
	const weightOf = (normalizedTag) => {
		let weight = tagWeightCache.get(normalizedTag);
		if (weight === undefined) {
			weight = tagWeight(normalizedTag);
			if ((tagDocumentFrequency.get(normalizedTag) || 0) >= commonTagThreshold) weight *= COMMON_TAG_DAMPING;
			tagWeightCache.set(normalizedTag, weight);
		}
		return weight;
	};

	const match = i => {
		if (!profile.size) return NO_KEYWORD_MATCH;
		const tags = prepared[i];
		let mass = 0;
		let hits = 0;
		let strongest = 0;
		let facet = null;
		for (let k = 0; k < tags.length; k += 1) {
			const tag = tags[k];
			const affinity = profile.get(tag);
			if (!affinity) continue;
			const signal = affinity * weightOf(tag) * (k === 0 ? FIRST_TAG_BOOST : 1);
			mass += signal;
			hits += 1;
			if (signal > strongest || (signal === strongest && tag < facet)) {
				strongest = signal;
				facet = tag;
			}
		}
		if (!hits) return NO_KEYWORD_MATCH;
		// Unrelated tags dilute, but never erase, a genuine topic match.
		const focus = Math.sqrt((hits + 2) / (tags.length + 2));
		return { score: -Math.expm1(-mass * AFFINITY_SCALE) * (0.75 + 0.25 * focus), facet };
	};
	return { tags: prepared, match };
}

function scoreRecommendedPosts(candidatePosts, {
	viewerId = null,
	keywordProfile = new Map(),
	genreProfile = new Map(),
	directFollows = new Set(),
	extendedFollows = new Set(),
	reactedPostIds = new Set(),
	dislikedPostIds = new Set(),
	dislikedAuthors = new Set(),
	dislikedAuthorCounts = null,
	negativeTagCounts = null,
	blockedAuthors = new Set(),
	viewerAgeEstimate = null,
	authorAgeEstimates = null,
	authorTrustScores = null,
	now = Date.now(),
	limit = 30,
	affinityHalfLifeHours = null,
	genreHalfLifeHours = null,
	likeWeights = null,
	valueEvidence = null,
	engagementScale = null,
	viewedPostIds = null,
	recommendationHead = null,
	authorDecayPerExtra = null,
	authorDecayFloor = null,
	authorExposureCounts = null,
	opportunityAuthorIds = null,
	authorOpportunityExposureCounts = null,
	opportunityViewedPostIds = null,
} = {}) {
	const normalizedLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
	const parsedViewerId = Number(viewerId);
	const validViewerId = Number.isSafeInteger(parsedViewerId) && parsedViewerId > 0 ? parsedViewerId : null;
	const genreAffinityProfile = normalizeGenreProfile(genreProfile);
	const authorAgeById = Number.isFinite(Number(viewerAgeEstimate)) && viewerAgeEstimate != null
		? toCountMap(authorAgeEstimates, { numericKeys: true })
		: new Map();
	const authorTrustById = toCountMap(authorTrustScores, { numericKeys: true });
	const likeWeightById = toCountMap(likeWeights, { numericKeys: true });
	const exposureById = authorExposureCounts == null
		? null
		: toCountMap(authorExposureCounts, { numericKeys: true });
	const effectiveEngagementScale = engagementScale != null && Number(engagementScale) > 0
		? Number(engagementScale)
		: ENGAGEMENT_SCALE;
	const dislikedCounts = toCountMap(dislikedAuthorCounts, { numericKeys: true });
	const negativeTopicStrength = prepareNegativeFeedback(negativeTagCounts);

	const posts = Array.isArray(candidatePosts) ? candidatePosts : [];
	const interest = prepareKeywordInterest(posts, keywordProfile);
	const prepared = interest.tags;
	const hasGenreAffinity = genreAffinityProfile.size > 0;

	const scored = [];
	const opportunities = new Map();

	for (let i = 0; i < posts.length; i += 1) {
		const post = posts[i];
		if (!post) continue;
		const postId = Number(post.id);
		if (recommendationHead?.presentIds.has(postId)) continue;
		const authorId = Number(post.userId ?? post.user_id);
		if (validViewerId != null && authorId === validViewerId) continue;
		if (blockedAuthors?.has(authorId)) continue;
		// dislikedAuthors は、呼び出し側が著者単位の除外を明示した場合だけ渡される。
		// 投稿のおすすめでは渡されず、評価は回数ベースのペナルティで扱う。
		if (dislikedAuthors?.has(authorId)) continue;
		const dislikeCount = dislikedCounts.get(authorId) || 0;

		const rawCreatedAt = post.createdAt || post.created_at || now;
		const rawCreatedAtMs = rawCreatedAt instanceof Date ? rawCreatedAt.getTime() : new Date(rawCreatedAt).getTime();
		const createdAtMs = Number.isFinite(rawCreatedAtMs) ? rawCreatedAtMs : now;
		const ageHours = Math.max(0, (now - createdAtMs) / (1000 * 3600));
		const recencyScore = RECENCY_MAX * Math.pow(2, -ageHours / RECENCY_HALF_LIFE_HOURS);

		const evidence = valueEvidence?.get(postId);
		if (evidence?.sourceId && recommendationHead?.presentIds.has(evidence.sourceId)) continue;
		const engagementScore = ENGAGEMENT_MAX * recommendationValue(post, evidence,
			{ viewerId: validViewerId, authorId, blockedAuthors, directFollows },
			{ likeWeight: likeWeightById.get(postId), scale: effectiveEngagementScale });

		let followScore = 0;
		let affinityScore = 0;
		let facet = null;
		let genreBonus = 0;
		let ageProximity = 0;
		let penalty = 0;
		let followed = false;
		let directFollowed = false;

		if (validViewerId != null) {
			if (directFollows?.has(authorId)) { followScore = FOLLOW_DIRECT; followed = true; directFollowed = true; }
			else if (extendedFollows?.has(authorId)) { followScore = FOLLOW_EXTENDED; followed = true; }

			if (dislikeCount > 0) {
				penalty += Math.min(
					DISLIKED_AUTHOR_PENALTY_MAX,
					DISLIKED_AUTHOR_PENALTY_BASE + (dislikeCount - 1) * DISLIKED_AUTHOR_PENALTY_STEP,
				);
			}

			const tags = prepared[i];
			if (tags.length > 0) {
				const matched = interest.match(i);
				affinityScore = AFFINITY_MAX * matched.score;
				facet = matched.facet;
				if (affinityHalfLifeHours > 0) affinityScore *= Math.pow(2, -ageHours / affinityHalfLifeHours);

				penalty += NEGATIVE_TAG_MAX_PENALTY * negativeTopicStrength(tags);
			}

			if (hasGenreAffinity) {
				let genreMatched = 0;
				for (const genre of parseGenres(post.genres)) {
					const genreAffinity = genreAffinityProfile.get(genre.id);
					if (genreAffinity) genreMatched += genreAffinity * genreStrength(genre.score);
					for (const mini of genre.minis) {
						const miniAffinity = genreAffinityProfile.get(`${genre.id}/${mini.id}`);
						if (miniAffinity) genreMatched += miniAffinity * genreStrength(mini.score) * GENRE_MINI_WEIGHT;
					}
				}
				if (genreMatched > 0) {
					genreBonus = GENRE_BONUS_MAX * (1 - Math.exp(-genreMatched * GENRE_BONUS_SCALE));
					if (genreHalfLifeHours != null && genreHalfLifeHours > 0) {
						genreBonus *= Math.pow(2, -ageHours / genreHalfLifeHours);
					}
				}
			}

			const authorAge = authorAgeById.get(authorId);
			ageProximity = ageProximityScore(viewerAgeEstimate, authorAge);
		}

		let totalScoreRaw = Math.max(0, recencyScore + engagementScore + followScore + affinityScore + genreBonus + ageProximity - penalty);
		// 表示範囲に入った投稿と、API が返しただけの投稿を区別する。
		const viewFactor = recommendationHead
			? seenFactor(recommendationHead, postId, evidence)
			: validViewerId != null && viewedPostIds?.has(postId) ? VIEWED_SCORE_FACTOR : 1;
		const reactionFactor = validViewerId != null && reactedPostIds?.has(postId) ? REACTED_SCORE_FACTOR : 1;
		totalScoreRaw *= Math.min(viewFactor, reactionFactor) * shareFactor(evidence);
		if (validViewerId != null && dislikedPostIds?.has(postId)) totalScoreRaw *= DISLIKED_POST_SCORE_FACTOR;
		const recommendationPenalty = Math.max(0, Math.min(1, Number(post?.recommendation_penalty ?? post?.recommendationPenalty) || 0));
		const authorTrust = authorTrustById.get(authorId);
		const trustDemotion = authorTrust != null && authorTrust < 0
			? LOW_TRUST_DEMOTION_MAX * Math.min(1, -authorTrust / LOW_TRUST_RANGE)
			: 0;
		const totalScore = totalScoreRaw * (1 - recommendationPenalty) * (1 - trustDemotion);
		scored.push({
			id: Number.isSafeInteger(postId) ? postId : null,
			authorId: Number.isSafeInteger(authorId) ? authorId : null,
			score: totalScore,
			createdAt: createdAtMs,
			topTag: prepared[i].length > 0 ? prepared[i][0] : null,
			facet,
			followed,
			directFollowed,
			post,
		});
		const bonus = validViewerId != null && opportunityAuthorIds?.has(authorId) && !directFollowed
				&& penalty === 0 && viewFactor === 1 && reactionFactor === 1 && recommendationPenalty === 0
				&& trustDemotion === 0 && !dislikedPostIds?.has(postId) && !post.repost_to && !post.repostTo
				&& !post.private && !post.lock && !post.group_id && !post.groupId
				&& opportunityViewedPostIds instanceof Set && !opportunityViewedPostIds.has(postId)
				? opportunityBonus(authorOpportunityExposureCounts?.get(authorId), affinityScore, genreBonus, followed)
				: 0;
		if (bonus > 0) opportunities.set(postId, bonus);
	}

	// Deterministic ordering: score, then recency, then id. This keeps pagination
	// stable when two posts have the same score.
	const compare = (a, b) => b.score - a.score || b.createdAt - a.createdAt || (b.id || 0) - (a.id || 0);
	scored.sort(compare);
	// One opportunity per author in a candidate window, not a bonus for posting more often.
	if (opportunities.size) {
		const boosted = new Set();
		for (const item of scored) {
			const bonus = opportunities.get(item.id);
			if (bonus > 0 && !boosted.has(item.authorId)) {
				item.score += bonus;
				boosted.add(item.authorId);
			}
		}
		scored.sort(compare);
	}
	// 発見枠の発動条件は直接フォローの数だけで数える（拡張フォローは含めない）。
	const followCount = validViewerId == null ? 0 : (directFollows?.size || 0);

	if (authorDecayPerExtra != null && Number(authorDecayPerExtra) > 0 && Number(authorDecayPerExtra) < 1) {
		return applyExploration(
			selectWithAuthorDecay(scored, normalizedLimit, Number(authorDecayPerExtra), Number(authorDecayFloor) || 0),
			scored,
			followCount,
			exposureById,
		);
	}

	// Diversity: avoid a single prolific account or a single topic filling the page.
	const selected = [];
	const deferred = [];
	const authorCounts = new Map();
	const topicCounts = new Map();
	for (const item of scored) {
		const authorId = item.authorId;
		const authorCount = authorId == null ? 0 : (authorCounts.get(authorId) || 0);
		const topicCount = item.topTag ? (topicCounts.get(item.topTag) || 0) : 0;
		if ((authorId != null && authorCount >= AUTHOR_CAP) || (item.topTag && topicCount >= TOPIC_CAP)) {
			deferred.push(item);
			continue;
		}
		selected.push(item);
		if (authorId != null) authorCounts.set(authorId, authorCount + 1);
		if (item.topTag) topicCounts.set(item.topTag, topicCount + 1);
		if (selected.length >= normalizedLimit) return applyExploration(selected, scored, followCount, exposureById);
	}
	for (const item of deferred) {
		selected.push(item);
		if (selected.length >= normalizedLimit) break;
	}
	return applyExploration(selected, scored, followCount, exposureById);
}

// 著者多様性のソフト化: 著者の k 件目（0始まり）はスコアに decay^k（下限つき）を
// 掛けた実効スコアで競わせる。ハードキャップと違い、十分に強い投稿は3件目以降も
// 上位に残れる。話題キャップは従来どおり上限として働き、上限で残った分は
// スコア順に末尾へ足す（従来の後回し分と同じ扱い）。
function selectWithAuthorDecay(scored, normalizedLimit, decayPerExtra, decayFloor) {
	const remaining = scored.slice();
	const selected = [];
	const authorCounts = new Map();
	const topicCounts = new Map();
	const decayFactors = [Math.max(decayFloor, 1)];
	const facets = new Map();
	const factorOf = (item) => {
		if (item.authorId == null) return 1;
		const count = authorCounts.get(item.authorId) || 0;
		while (decayFactors.length <= count) {
			decayFactors.push(Math.max(decayFloor, Math.pow(decayPerExtra, decayFactors.length)));
		}
		return decayFactors[count];
	};
	while (selected.length < normalizedLimit && remaining.length > 0) {
		let bestIndex = -1;
		let bestEffective = -Infinity;
		for (let i = 0; i < remaining.length; i += 1) {
			const item = remaining[i];
			// 素点順で、著者係数は初回が最大、話題係数は1以下。同点は先着を優先する。
			if (bestEffective >= 0 && item.score * decayFactors[0] <= bestEffective) break;
			if (item.topTag && (topicCounts.get(item.topTag) || 0) >= TOPIC_CAP) continue;
			// Give another established interest a turn without promoting unrelated posts.
			const repetitions = item.facet ? facets.get(item.facet) || 0 : 0;
			const effective = item.score * factorOf(item) * (1 - 0.20 * repetitions / (2 + repetitions));
			if (effective > bestEffective) {
				bestEffective = effective;
				bestIndex = i;
			}
		}
		if (bestIndex < 0) break;
		const [item] = remaining.splice(bestIndex, 1);
		selected.push(item);
		if (item.facet) facets.set(item.facet, (facets.get(item.facet) || 0) + 1);
		if (item.authorId != null) authorCounts.set(item.authorId, (authorCounts.get(item.authorId) || 0) + 1);
		if (item.topTag) topicCounts.set(item.topTag, (topicCounts.get(item.topTag) || 0) + 1);
	}
	for (const item of remaining) {
		if (selected.length >= normalizedLimit) break;
		selected.push(item);
	}
	return selected;
}

/**
 * 生の興味スコア行を時間減衰（既定 半減期14日）し、減衰後の上位だけを返す。
 * これにより「昔に貯めた興味」が最近の興味を締め出さなくなる。
 */
function buildAffinityProfile(rows, { now = Date.now(), halfLifeDays = 14, limit = 25 } = {}) {
	const map = new Map();
	for (const row of rows || []) {
		const keyword = String(row?.keyword || '').trim().toLowerCase();
		if (!keyword) continue;
		const updatedAt = new Date(row?.updated_at ?? now).getTime();
		const days = Number.isFinite(updatedAt) ? Math.max(0, (now - updatedAt) / 86400000) : 0;
		const score = (Number(row?.score) || 0) * Math.pow(0.5, days / halfLifeDays);
		if (score <= 0) continue;
		map.set(keyword, score);
	}
	return new Map(
		[...map.entries()]
			.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
			.slice(0, Math.max(1, Number(limit) || 25)),
	);
}

function interestOptions(profile, now = Date.now()) {
	return {
		keywordProfile: buildAffinityProfile(profile.affinities, { now }),
		genreProfile: buildAffinityProfile((profile.genreAffinities || []).map(({ genre, score, updated_at }) =>
			({ keyword: genre, score, updated_at })), { now, limit: 40 }),
	};
}

module.exports = {
	toCountMap,
	prepareNegativeFeedback,
	interestOptions,
	recommendationTrustScore,
	scoreRecommendedPosts,
	buildAffinityProfile,
	prepareKeywordInterest,
	ageProximityScore,
	AGE_PROXIMITY_MAX,
	DISLIKED_POST_SCORE_FACTOR,
	NEGATIVE_TAG_MAX_PENALTY,
	REACTED_SCORE_FACTOR,
	VIEWED_SCORE_FACTOR,
	GENRE_BONUS_MAX,
	parseGenres,
};
