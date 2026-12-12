// Roaring bitmap と HyperLogLog の Worker 用の最小実装。
// 直列化の形はサーバー側と同じで、ビッグエンディアン。
// Roaring はコンテナ数(u16)、コンテナごとに high(u16)、要素数-1(u16)、
// 種別(u8)、配列なら low 値(u16)の並び、ビットマップなら 2048 個の u32。
// HyperLogLog は p=8、レジスタ 256 バイト、ハッシュは splitmix32。

const BITMAP_WORDS = 2048;
const ARRAY_TO_BITMAP_THRESHOLD = 4096;

function popcount32(word) {
	let x = word >>> 0;
	x -= (x >>> 1) & 0x55555555;
	x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
	x = (x + (x >>> 4)) & 0x0f0f0f0f;
	x += x >>> 8;
	x += x >>> 16;
	return x & 0x3f;
}

function arrayToBitmap(values) {
	const words = new Uint32Array(BITMAP_WORDS);
	for (const value of values) words[value >>> 5] |= 1 << (value & 31);
	return { kind: 'bitmap', words };
}

function binarySearch(values, target) {
	let low = 0;
	let high = values.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (values[mid] < target) low = mid + 1;
		else high = mid;
	}
	return low;
}

function toBytes(input) {
	if (input instanceof Uint8Array) return input;
	if (input instanceof ArrayBuffer) return new Uint8Array(input);
	return new Uint8Array(0);
}

export class RoaringBitmap {
	constructor() {
		this.containers = new Map();
	}

	add(id) {
		const value = Number(id);
		if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) return false;
		const high = value >>> 16;
		const low = value & 0xffff;
		let container = this.containers.get(high);
		if (!container) {
			container = { kind: 'array', values: [] };
			this.containers.set(high, container);
		}
		if (container.kind === 'bitmap') {
			const word = container.words[low >>> 5];
			const bit = 1 << (low & 31);
			if (word & bit) return false;
			container.words[low >>> 5] = word | bit;
			return true;
		}
		const index = binarySearch(container.values, low);
		if (container.values[index] === low) return false;
		container.values.splice(index, 0, low);
		if (container.values.length >= ARRAY_TO_BITMAP_THRESHOLD) {
			this.containers.set(high, arrayToBitmap(container.values));
		}
		return true;
	}

	has(id) {
		const value = Number(id);
		if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) return false;
		const container = this.containers.get(value >>> 16);
		if (!container) return false;
		const low = value & 0xffff;
		if (container.kind === 'bitmap') return (container.words[low >>> 5] & (1 << (low & 31))) !== 0;
		return container.values[binarySearch(container.values, low)] === low;
	}

	cardinality() {
		let total = 0;
		for (const container of this.containers.values()) {
			if (container.kind === 'bitmap') {
				for (const word of container.words) total += popcount32(word);
			} else {
				total += container.values.length;
			}
		}
		return total;
	}

	serialize() {
		const highs = [...this.containers.keys()].sort((a, b) => a - b);
		let size = 2;
		const encoded = [];
		for (const high of highs) {
			const container = this.containers.get(high);
			if (container.kind === 'bitmap' || container.values.length >= ARRAY_TO_BITMAP_THRESHOLD) {
				size += 5 + BITMAP_WORDS * 4;
				encoded.push({ high, kind: 1, container });
			} else {
				size += 5 + container.values.length * 2;
				encoded.push({ high, kind: 0, container });
			}
		}
		const bytes = new Uint8Array(size);
		const view = new DataView(bytes.buffer);
		view.setUint16(0, highs.length, false);
		let offset = 2;
		for (const { high, kind, container } of encoded) {
			const count = container.kind === 'bitmap'
				? [...container.words].reduce((sum, word) => sum + popcount32(word), 0)
				: container.values.length;
			view.setUint16(offset, high, false);
			view.setUint16(offset + 2, count - 1, false);
			view.setUint8(offset + 4, kind);
			offset += 5;
			if (kind === 1) {
				const words = container.kind === 'bitmap'
					? container.words
					: arrayToBitmap(container.values).words;
				for (let i = 0; i < BITMAP_WORDS; i += 1) view.setUint32(offset + i * 4, words[i] >>> 0, false);
				offset += BITMAP_WORDS * 4;
			} else {
				for (const low of container.values) {
					view.setUint16(offset, low, false);
					offset += 2;
				}
			}
		}
		return bytes;
	}

	static deserialize(input) {
		const bitmap = new RoaringBitmap();
		const bytes = toBytes(input);
		if (bytes.length < 2) return bitmap;
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const count = view.getUint16(0, false);
		let offset = 2;
		for (let i = 0; i < count; i += 1) {
			if (offset + 5 > bytes.length) break;
			const high = view.getUint16(offset, false);
			const cardinality = view.getUint16(offset + 2, false) + 1;
			const kind = view.getUint8(offset + 4);
			offset += 5;
			if (kind === 1) {
				if (offset + BITMAP_WORDS * 4 > bytes.length) break;
				const words = new Uint32Array(BITMAP_WORDS);
				for (let j = 0; j < BITMAP_WORDS; j += 1) words[j] = view.getUint32(offset + j * 4, false);
				offset += BITMAP_WORDS * 4;
				bitmap.containers.set(high, { kind: 'bitmap', words });
			} else {
				if (offset + cardinality * 2 > bytes.length) break;
				const values = [];
				for (let j = 0; j < cardinality; j += 1) values.push(view.getUint16(offset + j * 2, false));
				offset += cardinality * 2;
				bitmap.containers.set(high, cardinality >= ARRAY_TO_BITMAP_THRESHOLD
					? arrayToBitmap(values)
					: { kind: 'array', values });
			}
		}
		return bitmap;
	}
}

function mulmod32(a, b) {
	const aLo = a & 0xffff;
	const aHi = a >>> 16;
	const bLo = b & 0xffff;
	const bHi = b >>> 16;
	return (aLo * bLo + 65536 * (aLo * bHi + aHi * bLo)) % 4294967296;
}

export function hashUserId(userId) {
	const value = Math.trunc(Number(userId)) % 4294967296;
	let z = (value + 0x9e3779b9) % 4294967296;
	z = mulmod32(z ^ (z >>> 16), 0x85ebca6b);
	z = mulmod32(z ^ (z >>> 13), 0xc2b2ae35);
	z ^= z >>> 16;
	return z >>> 0;
}

const HLL_P = 8;
const HLL_M = 1 << HLL_P;
const HLL_ALPHA = 0.7213 / (1 + 1.079 / HLL_M);

export class HyperLogLog {
	constructor(registers) {
		this.registers = registers instanceof Uint8Array && registers.length === HLL_M
			? Uint8Array.from(registers)
			: new Uint8Array(HLL_M);
	}

	add(userId) {
		const hash = hashUserId(userId);
		const register = hash >>> 24;
		const rest = hash & 0xffffff;
		const rank = rest === 0 ? 25 : Math.clz32(rest) - 7;
		if (rank > this.registers[register]) this.registers[register] = rank;
		return this;
	}

	estimate() {
		let sum = 0;
		let zeros = 0;
		for (const register of this.registers) {
			sum += 2 ** -register;
			if (register === 0) zeros += 1;
		}
		let estimate = HLL_ALPHA * HLL_M * HLL_M / sum;
		if (estimate <= 2.5 * HLL_M && zeros > 0) {
			estimate = HLL_M * Math.log(HLL_M / zeros);
		} else if (estimate > 4294967296 / 30) {
			estimate = -4294967296 * Math.log(1 - estimate / 4294967296);
		}
		return estimate;
	}

	serialize() {
		return Uint8Array.from(this.registers);
	}

	static deserialize(input) {
		const bytes = toBytes(input);
		if (bytes.length !== HLL_M) return new HyperLogLog();
		return new HyperLogLog(bytes);
	}
}
