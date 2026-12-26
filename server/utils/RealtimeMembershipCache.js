'use strict';

// スペース・Connect の参加確認を短い TTL でキャッシュする。
// 同じキーへの同時ミスは取得を1回に集約し、無効化された取得結果は保存しない。
class RealtimeMembershipCache {
	constructor({ ttlMs = 10000, negativeTtlMs = 2000, maxEntries = 5000, now = Date.now } = {}) {
		this.ttlMs = ttlMs;
		this.negativeTtlMs = negativeTtlMs;
		this.maxEntries = maxEntries;
		this.now = now;
		this.entries = new Map();
		this.inflight = new Map();
	}

	async lookup(key, loader) {
		// 形式の違う長いキーを保持すると、件数上限の内側でもメモリを圧迫する。
		if (typeof key !== 'string' || key.length > 256) return loader();
		const startedAt = this.now();
		const entry = this.entries.get(key);
		if (entry && entry.expiresAt > startedAt) return entry.value;
		const pending = this.inflight.get(key);
		if (pending) return pending;
		const promise = (async () => {
			try {
				const value = await loader();
				if (this.inflight.get(key) === promise) {
					if (this.entries.size > this.maxEntries) this.entries.clear();
					this.entries.set(key, {
						value,
						expiresAt: startedAt + (value ? this.ttlMs : this.negativeTtlMs),
					});
				}
				return value;
			} finally {
				if (this.inflight.get(key) === promise) this.inflight.delete(key);
			}
		})();
		this.inflight.set(key, promise);
		return promise;
	}

	invalidate(key) {
		this.entries.delete(key);
		this.inflight.delete(key);
	}

	invalidateByPrefix(prefix) {
		for (const key of this.entries.keys()) {
			if (key.startsWith(prefix)) this.entries.delete(key);
		}
		for (const key of this.inflight.keys()) {
			if (key.startsWith(prefix)) this.inflight.delete(key);
		}
	}
}

module.exports = RealtimeMembershipCache;
