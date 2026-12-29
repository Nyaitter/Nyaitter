'use strict';

const crypto = require('crypto');

const methods = {
	async findTranslationByHash(sourceHash, targetLanguage) {
		const { rows } = await this.pool.query(
			'SELECT source_text AS "sourceText", source_normalized AS "sourceNormalized", source_language AS "sourceLanguage", target_language AS "targetLanguage", translated_text AS "translatedText" FROM translations WHERE source_hash = $1 AND target_language = $2 LIMIT 1',
			[String(sourceHash), String(targetLanguage)],
		);
		return rows[0] || null;
	},

	async findTranslationCandidates({ targetLanguage, sourceLanguage = null, terms = [], termCount = 0, minLength = 0, maxLength = Number.MAX_SAFE_INTEGER } = {}) {
		if (!terms.length) return [];
		// 先に term 索引だけで translation_id ごとの一致数を集約する。
		// 同じ翻訳行を一致語ごとに読み直さず、閾値・順序・取得上限は変えない。
		const { rows } = await this.pool.query(
			`WITH candidates AS MATERIALIZED (
			   SELECT t.id, s.shared
			   FROM (
			     SELECT translation_id, COUNT(*)::int AS shared
			     FROM translation_terms
			     WHERE term IN (SELECT unnest($1::text[]))
			     GROUP BY translation_id
			   ) s
			   JOIN translations t ON t.id = s.translation_id
			   WHERE t.target_language = $2
			     AND ($3::text IS NULL OR t.source_language = $3)
			     AND t.norm_length BETWEEN $4 AND $5
			     AND s.shared * 10 >= 3 * ($6 + t.bigram_count)
			   ORDER BY shared DESC, t.id
			   LIMIT 50
			 )
			 SELECT t.source_text AS "sourceText", t.source_normalized AS "sourceNormalized", t.source_language AS "sourceLanguage", t.target_language AS "targetLanguage", t.translated_text AS "translatedText", c.shared
			 FROM candidates c
			 CROSS JOIN LATERAL (
			   SELECT source_text, source_normalized, source_language, target_language, translated_text
			   FROM translations WHERE id = c.id LIMIT 1
			 ) t
			 ORDER BY c.shared DESC, c.id`,
			[terms, String(targetLanguage), sourceLanguage ? String(sourceLanguage) : null, Number(minLength) || 0, Number(maxLength) || Number.MAX_SAFE_INTEGER, Number(termCount) || 0],
		);
		return rows;
	},

	async saveTranslation(record) {
		const row = {
			id: crypto.randomUUID(),
			sourceHash: String(record.sourceHash),
			sourceText: String(record.sourceText),
			sourceNormalized: String(record.sourceNormalized || ''),
			normLength: String(record.sourceNormalized || '').length,
			bigramCount: Number(record.bigramCount) || 0,
			sourceLanguage: String(record.sourceLanguage),
			targetLanguage: String(record.targetLanguage),
			translatedText: String(record.translatedText),
			createdAt: Date.now(),
		};
		const upserted = await this.pool.query(
			`INSERT INTO translations (id, source_hash, source_text, source_normalized, norm_length, bigram_count, source_language, target_language, translated_text, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
			 ON CONFLICT (source_hash, target_language) DO UPDATE SET source_text = EXCLUDED.source_text, source_normalized = EXCLUDED.source_normalized, norm_length = EXCLUDED.norm_length, bigram_count = EXCLUDED.bigram_count, source_language = EXCLUDED.source_language, translated_text = EXCLUDED.translated_text
			 RETURNING id`,
			[row.id, row.sourceHash, row.sourceText, row.sourceNormalized, row.normLength, row.bigramCount, row.sourceLanguage, row.targetLanguage, row.translatedText, row.createdAt],
		);
		const terms = Array.isArray(record.terms) ? record.terms : [];
		const translationId = upserted.rows[0]?.id || row.id;
		if (terms.length) {
			await this.pool.query(
				'INSERT INTO translation_terms (translation_id, term) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING',
				[translationId, terms],
			);
		}
		return row;
	},
};

module.exports = { methods };
