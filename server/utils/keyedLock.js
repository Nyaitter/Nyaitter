'use strict';

// 同じキーへの処理を直列化する。キーごとに前の処理の完了を待ってから実行し、
// 終わったキーは保持しない。待ち行列にも上限を持ち、超えた要求は待たせない。
function createKeyedLock({ maxWaitersPerKey = 128, maxKeys = 8192, maxWaiters = 8192 } = {}) {
	const chains = new Map();
	let totalWaiters = 0;
	return async function runKeyed(key, fn) {
		let entry = chains.get(key);
		if (!entry && chains.size >= maxKeys) throw busyError();
		if (entry && entry.count >= maxWaitersPerKey) throw busyError();
		if (totalWaiters >= maxWaiters) throw busyError();
		if (!entry) {
			entry = { chain: Promise.resolve(), count: 0 };
			chains.set(key, entry);
		}
		const prev = entry.chain;
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		entry.chain = prev.then(() => gate);
		entry.count += 1;
		totalWaiters += 1;
		try {
			await prev;
			return await fn();
		} finally {
			release();
			entry.count -= 1;
			totalWaiters -= 1;
			if (entry.count === 0 && chains.get(key) === entry) chains.delete(key);
		}
	};
}

function busyError() {
	const error = new Error('混み合っています。しばらく待ってから再度お試しください。');
	error.statusCode = 503;
	error.code = 'KEYED_LOCK_BUSY';
	return error;
}

module.exports = { createKeyedLock };
