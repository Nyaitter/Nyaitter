'use strict';

// 古いポストの本文系（content / tags / genres / attachments）を圧縮して保持する狭い読み書き口。
// 本文は複数件を1ブロックにまとめて圧縮し、post_id からブロック内の位置を引く。
// 保存形式や圧縮方式の差し替えはこの内側で閉じ、呼び出し側は post_id 単位の
// 保存・一括取得・削除だけを使う。
const crypto = require('crypto');
const zlib = require('zlib');

const CODEC_ZSTD = 1;
const ZSTD_LEVEL = 3;
const BLOCK_MAX_POSTS = 100;

function bodyEnvelope(fields) {
	return Buffer.from(JSON.stringify({
		content: fields?.content ?? '',
		tags: fields?.tags ?? null,
		genres: fields?.genres ?? null,
		attachments: fields?.attachments ?? null,
	}), 'utf8');
}

function compressPayload(payload) {
	return zlib.zstdCompressSync(payload, {
		params: { [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL },
	});
}

function decompressPayload(codec, blob) {
	if (Number(codec) !== CODEC_ZSTD || !blob) return null;
	try {
		return zlib.zstdDecompressSync(blob);
	} catch (_) {
		return null;
	}
}

// 壊れている・ハッシュが合わないスライスは null を返し、呼び出し側が PostgreSQL 側へ倒せるようにする。
function decodeSlice(raw, expectedHash) {
	if (!raw) return null;
	if (expectedHash && crypto.createHash('sha256').update(raw).digest('hex') !== expectedHash) {
		return null;
	}
	let parsed;
	try {
		parsed = JSON.parse(raw.toString('utf8'));
	} catch (_) {
		return null;
	}
	if (!parsed || typeof parsed !== 'object') return null;
	return {
		content: typeof parsed.content === 'string' ? parsed.content : '',
		tags: parsed.tags ?? null,
		genres: parsed.genres ?? null,
		attachments: parsed.attachments ?? null,
	};
}

class PostBodyArchiveStore {
	constructor(pool) {
		this.pool = pool;
	}

	// id 群のアーカイブ本文をまとめて引く。無い・壊れている id は null で入る。
	async getMany(ids) {
		const result = new Map();
		const unique = [...new Set((ids || []).map(Number).filter(Number.isSafeInteger))];
		for (const id of unique) result.set(id, null);
		for (let offset = 0; offset < unique.length; offset += 500) {
			const chunk = unique.slice(offset, offset + 500);
			if (chunk.length === 0) break;
			const { rows: indexRows } = await this.pool.query(
				`SELECT post_id, block_id, slice_offset, slice_length, body_hash
				 FROM post_body_archive
				 WHERE post_id = ANY($1::int[])`,
				[chunk],
			);
			if (indexRows.length === 0) continue;
			const blockIds = [...new Set(indexRows.map((row) => row.block_id))];
			const { rows: blockRows } = await this.pool.query(
				'SELECT block_id, codec, blob FROM post_body_archive_blocks WHERE block_id = ANY($1::int[])',
				[blockIds],
			);
			const payloads = new Map();
			for (const block of blockRows) {
				payloads.set(block.block_id, decompressPayload(block.codec, block.blob));
			}
			for (const row of indexRows) {
				const payload = payloads.get(row.block_id);
				if (!payload) continue;
				const slice = payload.subarray(row.slice_offset, row.slice_offset + row.slice_length);
				result.set(Number(row.post_id), decodeSlice(slice, row.body_hash));
			}
		}
		return result;
	}

	// 1ブロック分（最大 BLOCK_MAX_POSTS 件）の本文をまとめて保存する。
	async putBatch(client, entries) {
		const list = (entries || []).slice(0, BLOCK_MAX_POSTS);
		if (list.length === 0) return { stored: 0 };
		const parts = [];
		const metas = [];
		let offset = 0;
		for (const entry of list) {
			const raw = bodyEnvelope(entry);
			const header = Buffer.alloc(4);
			header.writeUInt32BE(raw.length, 0);
			parts.push(header, raw);
			metas.push({
				postId: Number(entry.id),
				sliceOffset: offset + 4,
				sliceLength: raw.length,
				rawBytes: raw.length,
				bodyHash: crypto.createHash('sha256').update(raw).digest('hex'),
			});
			offset += 4 + raw.length;
		}
		const payload = Buffer.concat(parts);
		const blob = compressPayload(payload);
		const { rows } = await client.query(
			`INSERT INTO post_body_archive_blocks (codec, payload_bytes, blob)
			 VALUES ($1, $2, $3) RETURNING block_id`,
			[CODEC_ZSTD, payload.length, blob],
		);
		const blockId = rows[0].block_id;
		let stored = 0;
		for (const meta of metas) {
			const res = await client.query(
				`INSERT INTO post_body_archive (post_id, block_id, slice_offset, slice_length, body_hash, raw_bytes)
				 VALUES ($1, $2, $3, $4, $5, $6)
				 ON CONFLICT (post_id) DO NOTHING`,
				[meta.postId, blockId, meta.sliceOffset, meta.sliceLength, meta.bodyHash, meta.rawBytes],
			);
			stored += res.rowCount;
		}
		return { stored };
	}

	async delete(client, postId) {
		await client.query('DELETE FROM post_body_archive WHERE post_id = $1', [Number(postId)]);
	}
}

module.exports = { PostBodyArchiveStore, bodyEnvelope, decodeSlice, CODEC_ZSTD, BLOCK_MAX_POSTS };
