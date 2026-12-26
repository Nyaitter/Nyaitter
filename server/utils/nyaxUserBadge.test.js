'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { serializeNotifications } = require('./serialize');
const { badgeFields, validRewardName, isCustomRewardId, validateBadgeSelection } = require('./accountBadges');
const { NYAX_USER_BADGE, nyaxUserBadgeEnabled } = require('./nyaxUserBadge');
const runtime = require('../config');
const fixture = {
	badges: { nyaxUserEnabled: true },
	client: { publicUrl: 'https://nyaitter.jp' },
};

test('NyaXUser は既定で無効であり、明示有効化された Nyaitter.JP でのみ使える', () => {
	assert.equal(nyaxUserBadgeEnabled(fixture), true);
	for (const config of [
		{},
		{ ...fixture, badges: { nyaxUserEnabled: false } },
		{ ...fixture, client: { publicUrl: 'https://elsewhere.invalid' } },
		{ ...fixture, client: { publicUrl: 'https://nyaitter.jp.elsewhere.invalid' } },
		{ ...fixture, client: { publicUrl: 'http://nyaitter.jp' } },
		{ ...fixture, client: { publicUrl: 'https://nyaitter.jp:8443' } },
	]) assert.equal(nyaxUserBadgeEnabled(config), false);
	assert.equal(isCustomRewardId(NYAX_USER_BADGE.id), false);
	assert.equal(validRewardName(NYAX_USER_BADGE.name), false);
});

test('NyaXUser は所持者の任意装着と公開カタログにだけ固定表示する', t => {
	const previous = { badges: runtime.badges, client: runtime.client };
	Object.assign(runtime, fixture);
	t.after(() => Object.assign(runtime, previous));
	const id = NYAX_USER_BADGE.id;
	const user = { name: 'NyaX', created_at: '2020-01-01Z', settings: { display_badges: [id] } };
	assert.deepEqual(badgeFields(user, []), { badges: [] });
	assert.ok(validateBadgeSelection([id], user, []));
	user.reward_badges = [{ id, type: 'reward', name: 'edited', summary: 'edited', proof: 'private' }];
	assert.deepEqual(badgeFields(user, [], true).badges, [NYAX_USER_BADGE]);
	assert.ok(badgeFields(user, [], true).available_badges.includes(NYAX_USER_BADGE));
	assert.ok(!badgeFields(user, [], true).default_badges.includes(id));
	assert.equal(validateBadgeSelection([id], user, []), null);
	runtime.badges = { nyaxUserEnabled: false };
	assert.deepEqual(badgeFields(user, []), { badges: [] });
});

test('権限保持者により付与された NyaXUser は報酬通知に一度だけ載る', async () => {
	const db = new InMemoryAdapter();
	const owner = await db.createUser({ name: 'recipient' });
	const other = await db.createUser({ name: 'NyaX' });
	const { id, name, summary, flavor } = NYAX_USER_BADGE;
	await db.createExtensionBadge({ id, name, summary, flavor, keyId: 'synthetic-operator' });
	await Promise.all(Array.from({ length: 5 }, () =>
		db.grantExtensionBadge({ id, userId: owner.id, keyId: 'synthetic-operator' })));
	assert.equal(db.extensionBadgeGrants.length, 1);
	assert.deepEqual((await db.getUserById(other.id)).reward_badges || [], []);
	const notices = await serializeNotifications(db, await db.getNotifications(owner.id));
	assert.equal(notices.length, 1);
	assert.equal(notices[0].badge_name, 'NyaXUser');
	assert.equal(notices[0].message, '「NyaXUser」を獲得しました!');
});
