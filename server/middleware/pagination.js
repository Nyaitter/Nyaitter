'use strict';

const MAX_LIST_OFFSET = 10_000;

/**
 * 一覧取得の limit / offset を入口で正規化する。
 * 各ルートは parseInt で読むため、負の値がそのまま SQL の LIMIT / OFFSET や
 * 配列の slice へ渡るとエラーや想定外の範囲になる。負の値は、ルート側で
 * 既定値として扱われる 0 に寄せる。深い offset は、parseInt で読んだ値でも
 * 上限を超えるもの（例: "10001abc"）を弾く。
 */
function normalizePaginationParams(req, res, next) {
    const query = req.query;
    if (!query || typeof query !== 'object') return next();

    if (query.limit !== undefined && parseInt(query.limit, 10) < 0) {
        query.limit = '0';
    }

    if (query.offset !== undefined) {
        const values = Array.isArray(query.offset) ? query.offset : [query.offset];
        for (const value of values) {
            const numeric = Number(value);
            if (numeric === Number.POSITIVE_INFINITY
                || (Number.isFinite(numeric) && numeric > MAX_LIST_OFFSET)
                || parseInt(value, 10) > MAX_LIST_OFFSET) {
                return res.status(400).json({
                    error: `offset exceeds the maximum supported value (${MAX_LIST_OFFSET}); use cursor pagination where available.`,
                    max_offset: MAX_LIST_OFFSET,
                });
            }
        }
        if (parseInt(query.offset, 10) < 0) {
            query.offset = '0';
        }
    }
    return next();
}

module.exports = { MAX_LIST_OFFSET, normalizePaginationParams };
