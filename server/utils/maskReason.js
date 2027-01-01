'use strict';

const MASK_REASON_MAX_LENGTH = 100;

function normalizeMaskReason(value) {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	if (trimmed.length <= MASK_REASON_MAX_LENGTH) return trimmed;
	let head = '';
	for (const char of trimmed) {
		if (head.length + char.length > MASK_REASON_MAX_LENGTH - 1) break;
		head += char;
	}
	// 英文の途中で単語を切らず、省略を表示する。
	if (/[A-Za-z0-9]$/.test(head) && /^[A-Za-z0-9]/.test(trimmed.slice(head.length))) {
		const boundary = head.search(/\s+[^\s]*$/);
		if (boundary >= 60) head = head.slice(0, boundary);
	}
	return head.trimEnd() + '…';
}

module.exports = { normalizeMaskReason, MASK_REASON_MAX_LENGTH };
