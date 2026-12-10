'use strict';

// 同じキーへの処理を直列化する。キーごとに前の処理の完了を待ってから実行し、
// 終わったキーは保持しない。
function createKeyedLock() {
	const chains = new Map();
	return async function runKeyed(key, fn) {
		const prev = chains.get(key) || Promise.resolve();
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		const chain = prev.then(() => gate);
		chains.set(key, chain);
		await prev;
		try {
			return await fn();
		} finally {
			release();
			if (chains.get(key) === chain) chains.delete(key);
		}
	};
}

module.exports = { createKeyedLock };
