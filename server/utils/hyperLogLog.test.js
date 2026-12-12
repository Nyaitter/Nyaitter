'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const HyperLogLog = require('./hyperLogLog');
const { hashUserId } = HyperLogLog;

test('ハッシュは移行 SQL と同じ splitmix32', () => {
	const mulmod = (a, b) => {
		const aLo = a & 0xffffn;
		const aHi = a >> 16n;
		const bLo = b & 0xffffn;
		const bHi = b >> 16n;
		return (aLo * bLo + 65536n * (aLo * bHi + aHi * bLo)) % 4294967296n;
	};
	const splitmix = (x) => {
		let z = (BigInt(x) + 0x9e3779b9n) % 4294967296n;
		z = mulmod(z ^ (z >> 16n), 0x85ebca6bn);
		z = mulmod(z ^ (z >> 13n), 0xc2b2ae35n);
		z ^= z >> 16n;
		return Number(z);
	};
	for (const id of [1, 2, 3, 123456789, 2000000000]) {
		assert.equal(hashUserId(id), splitmix(id));
	}
});

test('重複を足しても推定値は増えない', () => {
	const hll = new HyperLogLog();
	for (let id = 1; id <= 100; id += 1) hll.add(id);
	const first = hll.estimate();
	for (let id = 1; id <= 100; id += 1) hll.add(id);
	assert.equal(hll.estimate(), first);
});

test('1000 件の推定誤差は 6% 前後に収まる', () => {
	const hll = new HyperLogLog();
	for (let id = 1; id <= 1000; id += 1) hll.add(id);
	const estimate = hll.estimate();
	assert.ok(Math.abs(estimate - 1000) / 1000 < 0.12, `estimate ${estimate}`);
});

test('10000 件の推定誤差は 6% 前後に収まる', () => {
	const hll = new HyperLogLog();
	for (let id = 1; id <= 10000; id += 1) hll.add(id);
	const estimate = hll.estimate();
	assert.ok(Math.abs(estimate - 10000) / 10000 < 0.12, `estimate ${estimate}`);
});

test('直列化は 256 バイトで、復元しても推定値が変わらない', () => {
	const hll = new HyperLogLog();
	for (let id = 1; id <= 500; id += 1) hll.add(id);
	const bytes = hll.serialize();
	assert.equal(bytes.length, 256);
	const restored = HyperLogLog.deserialize(bytes);
	assert.equal(restored.estimate(), hll.estimate());
});
