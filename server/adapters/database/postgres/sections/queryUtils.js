'use strict';

// LIKE パターン内のワイルドカード（% と _）とエスケープ文字自体を無効化する。
function escapeLikePattern(value) {
	return String(value).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

module.exports = { escapeLikePattern };
