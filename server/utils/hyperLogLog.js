'use strict';

// HyperLogLog (p=8、レジスタ 256 バイト)。ハッシュは splitmix32 で、
// 移行 SQL と同じ式を使う。推定値は標準の補正式で求める。

const P = 8;
const M = 1 << P;
const ALPHA = 0.7213 / (1 + 1.079 / M);

function mulmod32(a, b) {
	const aLo = a & 0xffff;
	const aHi = a >>> 16;
	const bLo = b & 0xffff;
	const bHi = b >>> 16;
	return (aLo * bLo + 65536 * (aLo * bHi + aHi * bLo)) % 4294967296;
}

function hashUserId(userId) {
	const value = Math.trunc(Number(userId)) % 4294967296;
	let z = (value + 0x9e3779b9) % 4294967296;
	z = mulmod32(z ^ (z >>> 16), 0x85ebca6b);
	z = mulmod32(z ^ (z >>> 13), 0xc2b2ae35);
	z ^= z >>> 16;
	return z >>> 0;
}

class HyperLogLog {
	constructor(registers) {
		this.registers = registers instanceof Uint8Array && registers.length === M
			? Uint8Array.from(registers)
			: new Uint8Array(M);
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
		let estimate = ALPHA * M * M / sum;
		if (estimate <= 2.5 * M && zeros > 0) {
			estimate = M * Math.log(M / zeros);
		} else if (estimate > 4294967296 / 30) {
			estimate = -4294967296 * Math.log(1 - estimate / 4294967296);
		}
		return estimate;
	}

	serialize() {
		return Buffer.from(this.registers);
	}

	static deserialize(input) {
		const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
		if (bytes.length !== M) return new HyperLogLog();
		return new HyperLogLog(new Uint8Array(bytes));
	}
}

module.exports = HyperLogLog;
module.exports.hashUserId = hashUserId;
module.exports.P = P;
module.exports.M = M;
