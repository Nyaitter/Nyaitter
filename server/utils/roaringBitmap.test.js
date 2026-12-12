'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const RoaringBitmap = require('./roaringBitmap');

test('追加した分だけ正確に数え、重複は数えない', () => {
	const bitmap = new RoaringBitmap();
	assert.equal(bitmap.add(1), true);
	assert.equal(bitmap.add(1), false);
	assert.equal(bitmap.add(70000), true);
	assert.equal(bitmap.add(131071), true);
	assert.equal(bitmap.cardinality(), 3);
	assert.equal(bitmap.has(1), true);
	assert.equal(bitmap.has(2), false);
	assert.equal(bitmap.has(70000), true);
	assert.deepEqual(bitmap.toArray(), [1, 70000, 131071]);
});

test('直列化と復元で集合が変わらない', () => {
	const bitmap = new RoaringBitmap();
	for (let id = 0; id < 1000; id += 3) bitmap.add(id);
	bitmap.add(200000);
	const restored = RoaringBitmap.deserialize(bitmap.serialize());
	assert.equal(restored.cardinality(), bitmap.cardinality());
	assert.deepEqual(restored.toArray(), bitmap.toArray());
});

test('4096 件を超えるとビットマップコンテナになり、数えは正確なまま', () => {
	const bitmap = new RoaringBitmap();
	for (let id = 1; id <= 5000; id += 1) bitmap.add(id);
	assert.equal(bitmap.cardinality(), 5000);
	const restored = RoaringBitmap.deserialize(bitmap.serialize());
	assert.equal(restored.cardinality(), 5000);
	assert.equal(restored.has(4096), true);
	assert.equal(restored.has(5001), false);
	assert.equal(restored.add(5001), true);
	assert.equal(restored.cardinality(), 5001);
});

test('high が違う値は別コンテナになる', () => {
	const bitmap = new RoaringBitmap();
	bitmap.add(1);
	bitmap.add(65536);
	bitmap.add(131072);
	const restored = RoaringBitmap.deserialize(bitmap.serialize());
	assert.equal(restored.cardinality(), 3);
	assert.deepEqual(restored.toArray(), [1, 65536, 131072]);
});
