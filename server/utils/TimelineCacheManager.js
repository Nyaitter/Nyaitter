'use strict';

const { encodePostCursor } = require('./postCursor');

// 件数だけを現地で書き換える対象。payload の形は経路で変わるため、
// 存在する件数項目だけを書き換え、無い項目は作らない。
const PAYLOAD_COUNT_KEYS = [
	'like_count', 'likeCount',
	'star_count', 'starCount',
	'repost_count', 'repostCount',
	'reply_count', 'replyCount',
	'impression_count', 'impression_raw_count',
];

/**
 * High-performance Timeline ID Cache Manager.
 * 
 * Design Principles:
 * 1. O(1) post ingestion using Array.prototype.push() instead of unshift().
 *    Posts are appended chronologically and returned in reverse (newest first).
 * 2. Strict per-tab and per-viewer timeline mapping so new posts appear instantly
 *    on relevant timelines (all, foryou, following, groups) without stale reads.
 * 3. Bounded memory with LRU cleanup and TTL support.
 */

class TimelineCacheManager {
	constructor(options = {}) {
		this.ttlMs = options.ttlMs ?? 600000;
		this.maxEntries = options.maxEntries ?? 300;
		this.maxTimelineSize = options.maxTimelineSize ?? 60;
		this.ringBufferSize = options.ringBufferSize ?? 500;
		// Hard byte budget for cached payloads/post bodies. Entry-count caps
		// alone cannot bound memory: one entry can hold up to
		// maxTimelineSize fully serialized posts. Eviction is LRU (the Map
		// is re-inserted on read), and evicted entries are simply re-fetched
		// from the database on demand, so responses never change.
		this.maxTotalBytes = options.maxTotalBytes ?? 32 * 1024 * 1024;
		this.totalBytes = 0;
		// Map<string, { idsAsc: number[], idsSet: Set<number>, postsById: Map, has_more: boolean, next_cursor: string|null, expiresAt: number, meta: EntryMeta|null }>
		this.cache = new Map();
		// Reverse indexes for payload entries: postId/authorId -> cache keys.
		// Metric updates and post/author updates run per reaction, so they must
		// reach only the entries that actually contain the post or author
		// instead of walking every post of every cached payload.
		this.payloadPostIndex = new Map();
		this.payloadAuthorIndex = new Map();
		// Reverse indexes for ID entries (postsById holders), same purpose:
		// post/author updates must not walk every post of every entry.
		this.idsPostIndex = new Map();
		this.idsAuthorIndex = new Map();
		// In-Memory Ring Buffer for Zero-Latency Public Timeline
		this.publicRingBuffer = []; // array of { id: number, created_at: string }
		this.publicRingSet = new Set();
	}

	_isPublicRingPost(post, author = null) {
		if (!post || typeof post !== 'object') return false;
		if (post.groupId ?? post.group_id) return false;
		if (post.replyTo ?? post.reply_to) return false;
		if (post.lock || post.private) return false;
		if (post.scheduledAt ?? post.scheduled_at) return false;
		const knownAuthor = author || post.author || post.user || null;
		if (knownAuthor?.shadow || knownAuthor?.settings?.lock) return false;
		return true;
	}

	_removeFromPublicRing(postId) {
		const id = Number(postId);
		if (!this.publicRingSet.delete(id)) return;
		this.publicRingBuffer = this.publicRingBuffer.filter((entry) => entry.id !== id);
	}

	_collectPayloadRefs(payload) {
		const postIds = new Set();
		const authorIds = new Set();
		const visited = new Set();
		const visit = (post) => {
			if (!post || typeof post !== 'object') return;
			const id = Number(post.id);
			if (!Number.isInteger(id) || visited.has(id)) return;
			visited.add(id);
			postIds.add(id);
			const authorId = Number(post.author?.id ?? post.user?.id ?? post.userid ?? post.userId ?? post.user_id);
			if (Number.isInteger(authorId) && authorId > 0) authorIds.add(authorId);
			visit(post.reply_to_post);
			visit(post.reposted_post);
		};
		for (const post of payload?.posts || []) visit(post);
		return { postIds, authorIds };
	}

	_indexPayloadEntry(key, entry) {
		if (!entry?.payloadRefs) return;
		for (const postId of entry.payloadRefs.postIds) {
			let keys = this.payloadPostIndex.get(postId);
			if (!keys) { keys = new Set(); this.payloadPostIndex.set(postId, keys); }
			keys.add(key);
		}
		for (const authorId of entry.payloadRefs.authorIds) {
			let keys = this.payloadAuthorIndex.get(authorId);
			if (!keys) { keys = new Set(); this.payloadAuthorIndex.set(authorId, keys); }
			keys.add(key);
		}
	}

	_deindexPayloadEntry(key, entry) {
		if (!entry?.payloadRefs) return;
		for (const postId of entry.payloadRefs.postIds) {
			const keys = this.payloadPostIndex.get(postId);
			if (keys) {
				keys.delete(key);
				if (keys.size === 0) this.payloadPostIndex.delete(postId);
			}
		}
		for (const authorId of entry.payloadRefs.authorIds) {
			const keys = this.payloadAuthorIndex.get(authorId);
			if (keys) {
				keys.delete(key);
				if (keys.size === 0) this.payloadAuthorIndex.delete(authorId);
			}
		}
	}

	_deletePayloadEntriesIndexedAt(index, id) {
		const keys = index.get(id);
		if (!keys) return;
		for (const key of [...keys]) this._deleteTracked(key);
	}

	_authorIdOf(post) {
		const authorId = Number(post?.userId ?? post?.user_id ?? post?.userid ?? post?.author?.id ?? post?.user?.id);
		return Number.isInteger(authorId) && authorId > 0 ? authorId : null;
	}

	_indexIdsEntry(key, entry) {
		if (!entry || !Array.isArray(entry.idsAsc)) return;
		const postIds = new Set(entry.idsSet || []);
		const authorIds = new Set();
		if (entry.postsById) {
			for (const [postId, post] of entry.postsById) {
				postIds.add(postId);
				const authorId = this._authorIdOf(post);
				if (authorId != null) authorIds.add(authorId);
			}
		}
		entry.idsRefs = { postIds, authorIds };
		for (const postId of postIds) {
			let keys = this.idsPostIndex.get(postId);
			if (!keys) { keys = new Set(); this.idsPostIndex.set(postId, keys); }
			keys.add(key);
		}
		for (const authorId of authorIds) {
			let keys = this.idsAuthorIndex.get(authorId);
			if (!keys) { keys = new Set(); this.idsAuthorIndex.set(authorId, keys); }
			keys.add(key);
		}
	}

	_deindexIdsEntry(key, entry) {
		if (!entry?.idsRefs) return;
		for (const postId of entry.idsRefs.postIds) {
			const keys = this.idsPostIndex.get(postId);
			if (keys) {
				keys.delete(key);
				if (keys.size === 0) this.idsPostIndex.delete(postId);
			}
		}
		for (const authorId of entry.idsRefs.authorIds) {
			const keys = this.idsAuthorIndex.get(authorId);
			if (keys) {
				keys.delete(key);
				if (keys.size === 0) this.idsAuthorIndex.delete(authorId);
			}
		}
		entry.idsRefs = null;
	}

	_indexIdsPost(key, entry, postId, post) {
		if (!entry?.idsRefs) return;
		if (!entry.idsRefs.postIds.has(postId)) {
			entry.idsRefs.postIds.add(postId);
			let keys = this.idsPostIndex.get(postId);
			if (!keys) { keys = new Set(); this.idsPostIndex.set(postId, keys); }
			keys.add(key);
		}
		const authorId = this._authorIdOf(post);
		if (authorId != null && !entry.idsRefs.authorIds.has(authorId)) {
			entry.idsRefs.authorIds.add(authorId);
			let keys = this.idsAuthorIndex.get(authorId);
			if (!keys) { keys = new Set(); this.idsAuthorIndex.set(authorId, keys); }
			keys.add(key);
		}
	}

	// entry.postsById から対象投稿を取り除いた後に呼ぶ。著者は同じ著者の
	// 投稿がエントリ内に残っていれば索引に残す。
	_deindexIdsPost(key, entry, postId, removedPost) {
		if (!entry?.idsRefs) return;
		if (entry.idsRefs.postIds.delete(postId)) {
			const keys = this.idsPostIndex.get(postId);
			if (keys) {
				keys.delete(key);
				if (keys.size === 0) this.idsPostIndex.delete(postId);
			}
		}
		const authorId = this._authorIdOf(removedPost);
		if (authorId != null && entry.idsRefs.authorIds.has(authorId)) {
			let stillPresent = false;
			if (entry.postsById) {
				for (const post of entry.postsById.values()) {
					if (this._authorIdOf(post) === authorId) { stillPresent = true; break; }
				}
			}
			if (!stillPresent) {
				entry.idsRefs.authorIds.delete(authorId);
				const keys = this.idsAuthorIndex.get(authorId);
				if (keys) {
					keys.delete(key);
					if (keys.size === 0) this.idsAuthorIndex.delete(authorId);
				}
			}
		}
	}

	_idsEntriesIndexedAt(index, id) {
		const keys = index.get(id);
		if (!keys) return [];
		const entries = [];
		for (const key of [...keys]) {
			const entry = this.cache.get(key);
			if (entry && !entry.payload) entries.push([key, entry]);
		}
		return entries;
	}

	seedPublicRingBuffer(posts) {
		if (!Array.isArray(posts) || posts.length === 0) return;
		for (const item of posts) {
			if (!this._isPublicRingPost(item)) continue;
			const id = Number(item.id);
			if (!Number.isSafeInteger(id) || id <= 0 || this.publicRingSet.has(id)) continue;
			this.publicRingBuffer.push({
				id,
				authorId: Number(item.userId ?? item.user_id ?? item.author?.id) || null,
				created_at: item.createdAt || item.created_at || new Date().toISOString(),
			});
			this.publicRingSet.add(id);
		}
		// Sort newest first
		this.publicRingBuffer.sort((a, b) => b.id - a.id);
		while (this.publicRingBuffer.length > this.ringBufferSize) {
			const removed = this.publicRingBuffer.pop();
			if (removed) this.publicRingSet.delete(removed.id);
		}
	}

	getPublicRingBufferPage(limit = 30, beforeId = null) {
		if (this.publicRingBuffer.length === 0) return null;
		let list = this.publicRingBuffer;
		if (beforeId != null) {
			const idx = list.findIndex((p) => p.id === beforeId);
			if (idx === -1) {
				// beforeId is older than ring buffer
				if (list.length > 0 && list[list.length - 1].id >= beforeId) return null;
				list = list.filter((p) => p.id < beforeId);
			} else {
				list = list.slice(idx + 1);
			}
		}
		// Only return from ring buffer if we have enough items to fulfill the requested limit,
		// or if we have accumulated a substantial buffer.
		if (list.length < limit && this.publicRingBuffer.length < this.ringBufferSize) {
			return null;
		}
		if (list.length === 0) return null;
		const sliced = list.slice(0, limit);
		const hasMore = list.length > limit || this.publicRingBuffer.length >= this.ringBufferSize;
		return {
			ids: sliced.map((p) => p.id),
			has_more: hasMore,
			next_cursor: sliced.length > 0 ? String(sliced[sliced.length - 1].id) : null,
		};
	}

	getPayload(key) {
		const entry = this.cache.get(key);
		if (!entry || !entry.payload) return null;
		if (entry.expiresAt <= Date.now()) {
			this._deleteTracked(key);
			return null;
		}
		this.cache.delete(key);
		this.cache.set(key, entry);
		return entry.payload;
	}

	// Invalidation matches on these structured fields rather than on the cache key,
	// because the key embeds the raw search query and a query containing ':' would
	// shift every subsequent field of any index-based parse.
	_normalizeMeta(meta) {
		if (!meta || typeof meta !== 'object') return null;
		return {
			mode: String(meta.mode ?? ''),
			tab: String(meta.tab ?? ''),
			order: String(meta.order ?? ''),
			query: String(meta.query ?? ''),
			profileUserId: Number(meta.profileUserId) || 0,
			subType: String(meta.subType || 'all'),
			viewerId: Number(meta.viewerId) || 0,
		};
	}

	_estimateBytes(value) {
		try {
			return Buffer.byteLength(JSON.stringify(value) || '');
		} catch (_) {
			return 0;
		}
	}

	_trackReplace(key, bytes) {
		const existing = this.cache.get(key);
		if (existing?.bytes) this.totalBytes -= existing.bytes;
		this.totalBytes += bytes;
	}

	_deleteTracked(key) {
		const existing = this.cache.get(key);
		if (existing?.bytes) this.totalBytes -= existing.bytes;
		if (existing) {
			this._deindexPayloadEntry(key, existing);
			this._deindexIdsEntry(key, existing);
		}
		this.cache.delete(key);
	}

	_evictToByteCap(protectedKey) {
		while (this.totalBytes > this.maxTotalBytes && this.cache.size > 1) {
			const oldestKey = this.cache.keys().next().value;
			if (oldestKey === undefined || oldestKey === protectedKey) break;
			this._deleteTracked(oldestKey);
		}
	}

	setPayload(key, payload, customTtlMs = null, meta = null, knownBytes = null) {
		if (!payload) return;
		if (this.cache.size >= this.maxEntries && !this.cache.has(key)) {
			const oldestKey = this.cache.keys().next().value;
			if (oldestKey) this._deleteTracked(oldestKey);
		}
		const ttl = customTtlMs ?? this.ttlMs;
		// 呼び出し側が応答本文を既に文字列化している場合は、そのバイト数を
		// 再利用し、見積もりのための二重の文字列化を避ける。
		const bytes = Number.isSafeInteger(knownBytes) && knownBytes >= 0
			? knownBytes
			: this._estimateBytes(payload);
		this._trackReplace(key, bytes);
		const previous = this.cache.get(key);
		if (previous) {
			this._deindexPayloadEntry(key, previous);
			this._deindexIdsEntry(key, previous);
		}
		const entry = {
			payload,
			bytes,
			expiresAt: Date.now() + ttl,
			meta: this._normalizeMeta(meta),
			payloadRefs: this._collectPayloadRefs(payload),
		};
		this.cache.set(key, entry);
		this._indexPayloadEntry(key, entry);
		this._evictToByteCap(key);
	}

	getIds(key) {
		const entry = this.cache.get(key);
		if (!entry || !Array.isArray(entry.idsAsc)) return null;

		if (entry.expiresAt <= Date.now()) {
			this._deleteTracked(key);
			return null;
		}
		this.cache.delete(key);
		this.cache.set(key, entry);

		// Return copy of IDs in descending order (newest first)
		const idsDesc = [];
		const len = entry.idsAsc.length;
		for (let i = len - 1; i >= 0; i--) {
			idsDesc.push(entry.idsAsc[i]);
		}

		return {
			ids: idsDesc,
			posts: entry.postsById
				? idsDesc.map((id) => entry.postsById.get(id)).filter(Boolean)
				: undefined,
			has_more: entry.has_more,
			next_cursor: entry.next_cursor || null,
		};
	}

	/**
	 * Stores timeline IDs in internal ascending order (chronological) to allow
	 * efficient push() for new incoming posts.
	 */
	setIds(key, { ids = [], posts = [], has_more = false, next_cursor = null }, customTtlMs = null, meta = null) {
		if (!Array.isArray(ids)) return;

		// Input IDs from DB are in descending order (newest first).
		// We store them internally in ascending order (oldest first) so that new posts can be push()ed to the end!
		const idsAsc = [];
		for (let i = ids.length - 1; i >= 0; i--) {
			const id = Number(ids[i]);
			if (Number.isInteger(id) && id > 0) {
				idsAsc.push(id);
			}
		}
		const postsById = new Map((Array.isArray(posts) ? posts : [])
			.filter((post) => post && Number.isInteger(Number(post.id)))
			.map((post) => [Number(post.id), post]));

		// Enforce LRU cap
		if (this.cache.size >= this.maxEntries && !this.cache.has(key)) {
			const oldestKey = this.cache.keys().next().value;
			if (oldestKey) this._deleteTracked(oldestKey);
		}

		const ttl = customTtlMs ?? this.ttlMs;
		const bytes = this._estimateBytes([...postsById.values()]) + idsAsc.length * 8;
		this._trackReplace(key, bytes);
		const previous = this.cache.get(key);
		if (previous) {
			this._deindexPayloadEntry(key, previous);
			this._deindexIdsEntry(key, previous);
		}
		const entry = {
			idsAsc,
			idsSet: new Set(idsAsc),
			postsById,
			bytes,
			has_more: Boolean(has_more),
			next_cursor: next_cursor == null || next_cursor === '' ? null : String(next_cursor),
			expiresAt: Date.now() + ttl,
			meta: this._normalizeMeta(meta),
		};
		this.cache.set(key, entry);
		this._indexIdsEntry(key, entry);
		this._evictToByteCap(key);

		// Auto seed ring buffer for public timelines
		if (key.startsWith('timeline:all:') || key.startsWith('timeline:foryou:')) {
			this.seedPublicRingBuffer(posts);
		}
	}

	_appendPost(key, entry, postId, post, maxSize = this.maxTimelineSize) {
		if (entry.idsSet.has(postId)) return false;
		entry.idsAsc.push(postId);
		entry.idsSet.add(postId);
		entry.postsById?.set(postId, post);
		this._indexIdsPost(key, entry, postId, post);
		if (entry.idsAsc.length > maxSize) {
			const removed = entry.idsAsc.splice(0, entry.idsAsc.length - maxSize);
			for (const id of removed) {
				entry.idsSet.delete(id);
				const removedPost = entry.postsById?.get(id);
				entry.postsById?.delete(id);
				this._deindexIdsPost(key, entry, id, removedPost);
			}
			entry.has_more = true;
		}
		const boundaryPost = entry.postsById?.get(entry.idsAsc[0]);
		entry.next_cursor = boundaryPost
			? (encodePostCursor(boundaryPost) || String(entry.idsAsc[0]))
			: String(entry.idsAsc[0] || '');
		return true;
	}

	updatePost(post) {
		if (!post || post.id == null) return;
		const postId = Number(post.id);
		if (!Number.isInteger(postId) || postId <= 0) return;
		if (!this._isPublicRingPost(post)) this._removeFromPublicRing(postId);
		// Payload entries cannot be patched reliably because their shape varies by
		// endpoint/viewer. Drop only the entries that contain the post, including
		// nested reply/repost targets, so the next read is rebuilt from the DB.
		this._deletePayloadEntriesIndexedAt(this.payloadPostIndex, postId);
		for (const [key, entry] of this._idsEntriesIndexedAt(this.idsPostIndex, postId)) {
			const cached = entry.postsById?.get(postId);
			if (cached) {
				const merged = { ...cached, ...post };
				entry.postsById.set(postId, merged);
				if (this._authorIdOf(cached) !== this._authorIdOf(merged)) {
					this._deindexIdsPost(key, entry, postId, cached);
					this._indexIdsPost(key, entry, postId, merged);
				}
			}
		}
	}

	_patchPayloadCounts(payload, postId, metrics, keys) {
		const visited = new Set();
		const visit = (post) => {
			if (!post || typeof post !== 'object' || visited.has(post)) return;
			visited.add(post);
			if (Number(post.id) === postId) {
				for (const key of keys) {
					if (Object.prototype.hasOwnProperty.call(post, key)) post[key] = metrics[key];
				}
			}
			visit(post.reply_to_post);
			visit(post.reposted_post);
		};
		for (const post of payload?.posts || []) visit(post);
	}

	updatePostMetrics(postId, metrics = {}) {
		const normalizedId = Number(postId);
		if (!Number.isInteger(normalizedId) || normalizedId <= 0) return;
		// Payload は全文シリアライズ済みだが、件数は現地で書き換える。
		// 削除すると含まれる投稿への反応1件でページ全体が落ちる。
		const patchableKeys = PAYLOAD_COUNT_KEYS.filter((key) => metrics[key] !== undefined);
		if (patchableKeys.length > 0) {
			const keys = this.payloadPostIndex.get(normalizedId);
			if (keys) {
				for (const key of [...keys]) {
					const entry = this.cache.get(key);
					if (entry?.payload) this._patchPayloadCounts(entry.payload, normalizedId, metrics, patchableKeys);
				}
			}
		}
		for (const [key, entry] of this._idsEntriesIndexedAt(this.idsPostIndex, normalizedId)) {
			const cached = entry.postsById?.get(normalizedId);
			if (cached) entry.postsById.set(normalizedId, { ...cached, ...metrics });
		}
	}

	/**
	 * Drops cached entries that contain the given post, for changes to
	 * data embedded in the serialized post (e.g. poll tallies, community
	 * notes) that the post row itself does not carry.
	 */
	invalidatePostEntries(postId) {
		const targetPostId = Number(postId);
		if (!Number.isInteger(targetPostId) || targetPostId <= 0) return;
		this._deletePayloadEntriesIndexedAt(this.payloadPostIndex, targetPostId);
		for (const [key, entry] of this._idsEntriesIndexedAt(this.idsPostIndex, targetPostId)) {
			if (entry.postsById?.has(targetPostId)) this._deleteTracked(key);
		}
	}

	/**
	 * Drops cached entries that contain the given author's posts, so a
	 * visibility change for that author (e.g. search exclusion) takes
	 * effect immediately instead of at TTL expiry. Entries whose posts
	 * cannot be attributed are left to expire.
	 */
	invalidateAuthorEntries(userId) {
		const targetUserId = Number(userId);
		if (!Number.isInteger(targetUserId) || targetUserId <= 0) return;
		for (const entry of [...this.publicRingBuffer]) {
			if (entry.authorId === targetUserId) this._removeFromPublicRing(entry.id);
		}
		this._deletePayloadEntriesIndexedAt(this.payloadAuthorIndex, targetUserId);
		const keys = this.idsAuthorIndex.get(targetUserId);
		if (keys) {
			for (const key of [...keys]) this._deleteTracked(key);
		}
	}

	/**
	 * Drops cached entries computed for the given viewer, so a change in the
	 * viewer's own recommendation signals (e.g. a low-relevance rating) is
	 * reflected on the next read instead of at TTL expiry.
	 */
	invalidateViewerEntries(viewerId) {
		const targetViewerId = Number(viewerId);
		if (!Number.isInteger(targetViewerId) || targetViewerId <= 0) return;
		for (const [key, entry] of this.cache.entries()) {
			if (entry.meta && entry.meta.viewerId === targetViewerId) {
				this._deleteTracked(key);
			}
		}
	}

	/**
	 * Drops cached entries whose content depends on the relationship
	 * between two users (e.g. a block toggle). Cached payloads have
	 * per-viewer visibility filtering baked in, so entries where either
	 * user is the viewer and the other is the profile owner or an author
	 * of a contained post must be rebuilt after a relationship change.
	 * Entries that cannot be attributed to an author are dropped too.
	 */
	invalidateRelationshipEntries(userIdA, userIdB) {
		const a = Number(userIdA);
		const b = Number(userIdB);
		if (!Number.isInteger(a) || a <= 0 || !Number.isInteger(b) || b <= 0 || a === b) return;
		const authorOf = (post) => Number(post?.userId ?? post?.user_id ?? post?.userid ?? post?.author?.id ?? post?.user?.id);
		for (const [key, entry] of this.cache.entries()) {
			const meta = entry.meta;
			if (!meta) {
				this._deleteTracked(key);
				continue;
			}
			const viewerId = meta.viewerId;
			if (viewerId !== a && viewerId !== b) continue;
			const otherId = viewerId === a ? b : a;
			let affected = meta.profileUserId === otherId;
			if (!affected) {
				const posts = entry.payload
					? (entry.payload.posts || [])
					: entry.postsById
						? [...entry.postsById.values()]
						: null;
				affected = !posts || posts.length === 0
					? true
					: posts.some((post) => authorOf(post) === otherId);
			}
			if (affected) this._deleteTracked(key);
		}
	}

	invalidateAuthorPayloads(userId = null) {
		const ids = userId == null ? this.payloadAuthorIndex.keys() : [Number(userId)];
		for (const id of ids) this._deletePayloadEntriesIndexedAt(this.payloadAuthorIndex, id);
	}

	updatePostAuthor(userId, authorPatch = {}) {
		const targetUserId = Number(userId);
		if (!Number.isInteger(targetUserId) || targetUserId <= 0 || !authorPatch) return;
		// Payload entries embed the author's brief, so they cannot be patched
		// in place. Drop only entries that contain the author's posts,
		// including nested reply/repost targets.
		this._deletePayloadEntriesIndexedAt(this.payloadAuthorIndex, targetUserId);
		for (const [key, entry] of this._idsEntriesIndexedAt(this.idsAuthorIndex, targetUserId)) {
			if (entry.postsById) {
				for (const [postId, post] of entry.postsById) {
					const authorId = Number(post.userId ?? post.user_id ?? post.author?.id ?? post.user?.id);
					if (authorId === targetUserId) {
						const updatedAuthor = post.author ? { ...post.author, ...authorPatch } : undefined;
						const updatedUser = post.user ? { ...post.user, ...authorPatch } : undefined;
						entry.postsById.set(postId, {
							...post,
							...(updatedAuthor ? { author: updatedAuthor } : {}),
							...(updatedUser ? { user: updatedUser } : {}),
						});
					}
				}
			}
		}
	}

	/**
	 * Appends new post ID to top-page timeline caches using push() - O(1) complexity.
	 */
	onPostCreated(post, author = null) {
		if (!post || !post.id) return;
		if (post.scheduledAt ?? post.scheduled_at) { this.invalidateByUserId?.(post.userId); return; }
		const postId = Number(post.id);
		const postAuthorId = Number(post.userId ?? post.user_id);
		const groupId = post.groupId ?? post.group_id ?? null;
		const isReply = Boolean(post.replyTo ?? post.reply_to);
		const now = Date.now();

		// Add to public Ring Buffer
		if (this._isPublicRingPost(post, author)) {
			if (!this.publicRingSet.has(postId)) {
				this.publicRingBuffer.unshift({
					id: postId,
					authorId: postAuthorId || null,
					created_at: post.createdAt || new Date(now).toISOString(),
				});
				this.publicRingSet.add(postId);
				if (this.publicRingBuffer.length > this.ringBufferSize) {
					const removed = this.publicRingBuffer.pop();
					if (removed) this.publicRingSet.delete(removed.id);
				}
			}
		}

		const replyTargetId = Number(post.replyTo ?? post.reply_to);
		if (isReply && Number.isInteger(replyTargetId) && replyTargetId > 0) {
			const parentEntries = this._idsEntriesIndexedAt(this.idsPostIndex, replyTargetId)
				.filter(([, entry]) => entry.postsById?.has(replyTargetId));
			let targetCount = null;
			for (const [, entry] of parentEntries) {
				const cachedParent = entry.postsById.get(replyTargetId);
				targetCount = (Number(cachedParent.reply_count ?? cachedParent.replyCount) || 0) + 1;
				break;
			}
			if (targetCount !== null) {
				for (const [, entry] of parentEntries) {
					const cachedParent = entry.postsById.get(replyTargetId);
					entry.postsById.set(replyTargetId, {
						...cachedParent,
						reply_count: targetCount,
						replyCount: targetCount,
					});
				}
			}
		}

		for (const [key, entry] of this.cache.entries()) {
			if (entry.expiresAt <= now) {
				this._deleteTracked(key);
				continue;
			}

			const meta = entry.meta;
			// Entries written without discriminators cannot be classified: drop them
			// rather than risk serving a stale timeline.
			if (!meta) {
				this._deleteTracked(key);
				continue;
			}
			const { mode, tab, query, profileUserId, subType, viewerId } = meta;

			// If it's a search query cache, invalidate it
			if (query.length > 0) {
				this._deleteTracked(key);
				continue;
			}

			// Profile posts cache
			if (mode === 'profile') {
				if (profileUserId === postAuthorId) {
					if (subType === 'replies_only' && !isReply) continue;
					if (subType === 'posts_only' && isReply) continue;
					if (entry.payload) this._deleteTracked(key);
					else this._appendPost(key, entry, postId, post);
				}
				continue;
			}

			if (mode === 'timeline') {
				// Replies only show if viewing replies or thread
				if (isReply) {
					continue;
				}

				if (groupId) {
					// Group post: only update matching group caches or invalidate
					if (tab === `group:${groupId}`) {
						if (entry.payload) this._deleteTracked(key);
						else this._appendPost(key, entry, postId, post);
					}
					continue;
				}

				// Public post
				if (tab === 'all' || tab === 'foryou' || tab === 'friends') {
					// Discoverable timelines are filtered per viewer (search
					// exclusion, NG words) when they are computed. A newly
					// appended post has not passed that filter, so drop the
					// entry and let the next read recompute it, as with
					// recommended timelines.
					this._deleteTracked(key);
				} else if (tab === 'following') {
					// If author matches viewer
					if (viewerId === postAuthorId) {
						if (entry.payload) this._deleteTracked(key);
						else this._appendPost(key, entry, postId, post);
					} else {
						// For other viewers' following tabs, invalidate so next fetch queries DB
						this._deleteTracked(key);
					}
				}
			} else if (mode === 'recommended') {
				if (!isReply && !groupId) {
					// Recommendation order is score based. A newly created post has not been
					// scored for this viewer yet, so force a rebuild instead of appending it.
					this._deleteTracked(key);
				}
			}
		}
	}

	/**
	 * Removes deleted post ID from timeline caches.
	 */
	onPostDeleted(postId) {
		const pId = Number(postId);
		const now = Date.now();
		this._removeFromPublicRing(pId);

		// Payload entries that contain the deleted post (including nested
		// reply/repost targets) cannot be patched; drop just those.
		this._deletePayloadEntriesIndexedAt(this.payloadPostIndex, pId);
		for (const [key, entry] of this._idsEntriesIndexedAt(this.idsPostIndex, pId)) {
			if (entry.expiresAt <= now) {
				this._deleteTracked(key);
				continue;
			}
			const idx = entry.idsAsc.indexOf(pId);
			if (idx !== -1) {
				entry.idsAsc.splice(idx, 1);
				entry.idsSet.delete(pId);
			}
			const removedPost = entry.postsById?.get(pId);
			entry.postsById?.delete(pId);
			this._deindexIdsPost(key, entry, pId, removedPost);
		}
	}

	/**
	 * Invalidate all cached timeline keys.
	 */
	clear() {
		this.publicRingBuffer = [];
		this.publicRingSet.clear();
		this.cache.clear();
		this.payloadPostIndex.clear();
		this.payloadAuthorIndex.clear();
		this.idsPostIndex.clear();
		this.idsAuthorIndex.clear();
		this.totalBytes = 0;
	}
}

const timelineCacheManager = new TimelineCacheManager({
	ttlMs: 600000,
	maxEntries: 500,
	maxTimelineSize: 100,
});

module.exports = timelineCacheManager;
