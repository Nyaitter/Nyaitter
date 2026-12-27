'use strict';

const { extractViewContent } = require('./viewContent');

const ARTICLE_LIMIT = 20_000;
const ARTICLE_PREVIEW_LENGTH = 300;
const ALT_LIMIT = 1000;
const VISIBILITIES = ['public', 'followers', 'mutual', 'private'];

function plainText(value, limit, field) {
	if (typeof value !== 'string' || [...value].length > limit) {
		throw Object.assign(new Error(`${field} must be a string of at most ${limit} characters`), { statusCode: 400 });
	}
	return value.replace(/[\p{Cc}\p{Cs}]/gu, ' ').replace(/<[^<>]*>/g, '').replace(/[<>]/g, '').trim();
}

function normalizeAlt(value) {
	return value === undefined ? undefined : plainText(value, ALT_LIMIT, 'alt');
}

function readPostOptions(post = {}) {
	return {
		visibility: post.visibility ?? 'public',
		isArticle: post.isArticle === true,
		articleTitle: post.articleTitle ?? null,
		visibilityTargets: post.visibilityTargets ?? [],
	};
}

function validatePostOptions(input, previous = {}) {
	const { visibility, isArticle, articleTitle } = input;
	const options = readPostOptions(previous);
	if (visibility !== undefined && !VISIBILITIES.includes(visibility)) {
		throw Object.assign(new Error('Invalid visibility'), { statusCode: 400 });
	}
	if (isArticle !== undefined && typeof isArticle !== 'boolean') {
		throw Object.assign(new Error('isArticle must be a boolean'), { statusCode: 400 });
	}
	if (visibility !== undefined) options.visibility = visibility;
	if (isArticle !== undefined) options.isArticle = isArticle;
	if (articleTitle !== undefined) {
		options.articleTitle = articleTitle === null ? null : plainText(articleTitle, 200, 'articleTitle');
	}
	if (!options.isArticle) options.articleTitle = null;
	return options;
}

function visibilityDependencies(posts) {
	return [...new Set(posts.flatMap((post) => [
		...(post.visibility && post.visibility !== 'public' ? [Number(post.id)] : []),
		...(post.visibilityTargets ?? []),
	]))];
}

function hasRestrictedVisibility(post) {
	return Boolean((post?.visibility && post.visibility !== 'public') || post?.visibilityTargets?.length);
}

function articlePreview(post) {
	const text = post.view_content ?? post.viewContent ?? extractViewContent(post.content || '');
	const characters = [...text];
	return characters.length > ARTICLE_PREVIEW_LENGTH
		? characters.slice(0, ARTICLE_PREVIEW_LENGTH).join('') + '…'
		: text;
}

module.exports = {
	ARTICLE_LIMIT, normalizeAlt, readPostOptions, validatePostOptions,
	visibilityDependencies, hasRestrictedVisibility, articlePreview,
};
