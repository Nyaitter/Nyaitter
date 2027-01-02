'use strict';

function exactFromAuthorIds(filters) {
	return [...new Set((filters?.tokens || [])
		.filter(token => token.type === 'from' && !token.negative && token.userId)
		.map(token => token.userId))];
}

function withAuthorTier(filters, ids, negative) {
	const tier = { type: 'authorTier', value: '', ids, negative };
	return { ...filters, tokens: [tier, ...filters.tokens.flatMap(token => token.type === 'or' ? [token, tier] : [token])] };
}

module.exports = { exactFromAuthorIds, withAuthorTier };
