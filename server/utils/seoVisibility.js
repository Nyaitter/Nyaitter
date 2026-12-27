'use strict';

const { hasRestrictedVisibility } = require('./postOptions');

function isIndexableUser(user) {
	return Boolean(user && !user.settings?.lock && !user.freeze && !user.shadow);
}

function isIndexablePost(post, author) {
	return Boolean(post && isIndexableUser(author) && !post.lock && !post.mask && !hasRestrictedVisibility(post)
		&& Number(post.age_rating ?? post.ageRating ?? 0) <= 0
		&& !(post.group_id ?? post.groupId) && !(post.scheduled_at ?? post.scheduledAt));
}

module.exports = { isIndexableUser, isIndexablePost };
