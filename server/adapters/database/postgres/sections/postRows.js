'use strict';

const { readPostOptions } = require('../../../../utils/postOptions');

const { normalizePostGenres } = require('../../../../services/PostGenreService');
const { extractViewContent } = require('../../../../utils/viewContent');
const { normalizeScheduledOrigin } = require('../../../../utils/scheduledPostOrigin');
const { parseJsonSafe, toIsoString } = require('./rowUtils');
const { normalizeUserRow } = require('./userRows');

function normalizePostTags(value) {
	const rawTags = parseJsonSafe(value, Array.isArray(value) ? value : []);
	if (!Array.isArray(rawTags)) return [];
	return [...new Set(rawTags
		.map((tag) => String(tag || '').trim().toLocaleLowerCase('ja-JP'))
		.filter((tag) => tag.length > 0 && tag.length <= 48))]
		.slice(0, 10);
}

// 投稿本体の取得で読む列。正規化と本文アーカイブが使う列だけに絞り、
// 検索用の生成列は読まない。
const POST_ROW_COLUMNS = [
	'id', 'user_id', 'content', 'view_content', 'tags', 'genres',
	'tags_generated_at', 'extraction_version', 'attachments', 'mask',
	'mask_reason', 'language', 'lock', 'age_rating', 'announcement',
	'group_id', 'group_announcement', 'scheduled_at', 'reply_control',
	'reply_to', 'repost_to', 'like_count', 'star_count', 'repost_count',
	'reply_count',
	'recommendation_penalty', 'created_at', 'post_options',
];

function postImpressionProjection(alias = 'posts') {
	return `(SELECT ARRAY[m.impression_view_count,m.impression_reaction_count,m.impression_detail_count,m.impression_raw_count]
		FROM post_impression_metrics m WHERE m.post_id=${alias}.id) AS impression_counts`;
}

function postRowColumns(alias = null) {
	const columns = alias ? POST_ROW_COLUMNS.map(column => `${alias}.${column}`).join(', ') : POST_ROW_COLUMNS.join(', ');
	return `${columns}, ${postImpressionProjection(alias || 'posts')}`;
}

function normalizePostRow(row) {
	if (!row) return null;
	const id = Number(row.id);
	const userId = Number(row.user_id ?? row.userId);
	const replyTo = row.reply_to ?? row.replyTo;
	const repostTo = row.repost_to ?? row.repostTo;
	const createdAt = toIsoString(row.created_at ?? row.createdAt);
	const tagsGeneratedAt = toIsoString(row.tags_generated_at ?? row.tagsGeneratedAt);
	const rawAttachments = parseJsonSafe(row.attachments, []);
	const attachments = Array.isArray(rawAttachments)
		? rawAttachments
		: (rawAttachments ? [rawAttachments] : []);
	const tags = normalizePostTags(row.tags);
	const genres = normalizePostGenres(row.genres);
	const extractionVersion = Math.max(0, Math.trunc(Number(row.extraction_version ?? row.extractionVersion)) || 0);
	const groupId = row.group_id ?? row.groupId ?? null;
	const groupAnnouncement = Boolean(row.group_announcement ?? row.groupAnnouncement);
	const scheduledOrigin = normalizeScheduledOrigin(row.scheduled_origin ?? row.scheduledOrigin);
	const viewContent = row.view_content ?? row.viewContent ?? extractViewContent(row.content || '');
	const replyControl = row.reply_control ?? row.replyControl ?? 'everyone';

	let author = null;
	if (row.author_id != null) {
		author = normalizeUserRow({
			id: row.author_id,
			name: row.author_name,
			scid: row.author_scid,
			handle: row.author_handle,
			handle_id: row.author_handle_id,
			icon_data: row.author_icon_data,
			bio: row.author_bio,
			header_image: row.author_header_image,
			settings: row.author_settings,
			reward_badges: row.author_reward_badges,
			block: row.author_block,
			verify: row.author_verify,
			admin: row.author_admin,
			shadow: row.author_shadow,
			created_at: row.author_created_at,
		});
	} else if (row.author && typeof row.author === 'object') {
		author = normalizeUserRow(row.author);
	}

	return {
		id,
		userId,
		user_id: userId,
		content: row.content || '',
		viewContent,
		view_content: viewContent,
		tags,
		genres,
		tagsGeneratedAt,
		tags_generated_at: tagsGeneratedAt,
		extractionVersion,
		extraction_version: extractionVersion,
		attachments,
		...readPostOptions(parseJsonSafe(row.post_options, row)),
		mask: Boolean(row.mask),
		maskReason: row.mask_reason ?? row.maskReason ?? null,
		mask_reason: row.mask_reason ?? row.maskReason ?? null,
		language: row.language ?? null,
		lock: Boolean(row.lock),
		ageRating: Number(row.age_rating ?? row.ageRating ?? 0) || 0,
		age_rating: Number(row.age_rating ?? row.ageRating ?? 0) || 0,
		announcement: Boolean(row.announcement),
		groupId: groupId == null ? null : String(groupId),
		group_id: groupId == null ? null : String(groupId),
		groupAnnouncement,
		scheduledAt: toIsoString(row.scheduled_at ?? row.scheduledAt),
		scheduledOrigin,
		scheduled_origin: scheduledOrigin,
		group_announcement: groupAnnouncement,
		replyControl,
		reply_control: replyControl,
		replyTo: replyTo == null ? null : Number(replyTo),
		reply_to: replyTo == null ? null : Number(replyTo),
		repostTo: repostTo == null ? null : Number(repostTo),
		repost_to: repostTo == null ? null : Number(repostTo),
		like_count: Math.max(0, Number(row.like_count ?? row.likeCount) || 0),
		likeCount: Math.max(0, Number(row.like_count ?? row.likeCount) || 0),
		star_count: Math.max(0, Number(row.star_count ?? row.starCount) || 0),
		starCount: Math.max(0, Number(row.star_count ?? row.starCount) || 0),
		repost_count: Math.max(0, Number(row.repost_count ?? row.repostCount) || 0),
		repostCount: Math.max(0, Number(row.repost_count ?? row.repostCount) || 0),
		reply_count: Math.max(0, Number(row.reply_count ?? row.replyCount) || 0),
		replyCount: Math.max(0, Number(row.reply_count ?? row.replyCount) || 0),
		impression_view_count: Math.max(0, Number(row.impression_counts?.[0] ?? row.impression_view_count ?? row.impressionViewCount) || 0),
		impressionViewCount: Math.max(0, Number(row.impression_counts?.[0] ?? row.impression_view_count ?? row.impressionViewCount) || 0),
		impression_reaction_count: Math.max(0, Number(row.impression_counts?.[1] ?? row.impression_reaction_count ?? row.impressionReactionCount) || 0),
		impressionReactionCount: Math.max(0, Number(row.impression_counts?.[1] ?? row.impression_reaction_count ?? row.impressionReactionCount) || 0),
		impression_detail_count: Math.max(0, Number(row.impression_counts?.[2] ?? row.impression_detail_count ?? row.impressionDetailCount) || 0),
		impressionDetailCount: Math.max(0, Number(row.impression_counts?.[2] ?? row.impression_detail_count ?? row.impressionDetailCount) || 0),
		impression_raw_count: Math.max(0, Number(row.impression_counts?.[3] ?? row.impression_raw_count ?? row.impressionRawCount) || 0),
		impressionRawCount: Math.max(0, Number(row.impression_counts?.[3] ?? row.impression_raw_count ?? row.impressionRawCount) || 0),
		recommendation_penalty: Number(row.recommendation_penalty ?? row.recommendationPenalty ?? 0) || 0,
		recommendationPenalty: Number(row.recommendation_penalty ?? row.recommendationPenalty ?? 0) || 0,
		...(row.liked_by_me !== undefined ? { liked_by_me: Boolean(row.liked_by_me) } : {}),
		...(row.starred_by_me !== undefined ? { starred_by_me: Boolean(row.starred_by_me) } : {}),
		...(row.reposted_by_me !== undefined ? { reposted_by_me: Boolean(row.reposted_by_me) } : {}),
		...(author ? { author } : {}),
		createdAt,
		created_at: createdAt,
	};
}

function publishedRepostScope(viewerId) {
	return `own_repost.user_id = ${viewerId} AND own_repost.scheduled_at IS NULL`;
}

function publishedRepostSql(postId, viewerId) {
	return `EXISTS (SELECT 1 FROM posts own_repost WHERE own_repost.repost_to = ${postId}
		AND ${publishedRepostScope(viewerId)})`;
}

module.exports = { normalizePostTags, postRowColumns, postImpressionProjection, normalizePostRow, publishedRepostSql, publishedRepostScope };
