'use strict';

const { canViewPostWithContext, createPostVisibilityContext } = require('./postVisibility');
const { hasAppScope } = require('./appScope');
const { resolveGroupMembership, hasPermission } = require('../services/GroupService');
const HubService = require('../services/HubService');

const STORAGE_APP_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/;
const MAX_USAGES_PER_FILE = 5;

// 連携アプリのトークンは、許可されたスコープの範囲でだけストレージを扱う。
// セッションと Bot トークン（APIキー）はスコープの制限がない。
function appFilterValue(value) {
	const raw = typeof value === 'string' ? value.trim() : '';
	if (!raw || raw === 'all') return 'all';
	if (!STORAGE_APP_ID_PATTERN.test(raw)) return 'all';
	return raw;
}

function attachmentSourceFromPrincipal(principal) {
	if (principal?.tokenType === 'bot' && principal.botTokenId) {
		return {
			kind: 'bot',
			sourceId: String(principal.botTokenId),
			sourceName: principal.name ? String(principal.name) : null,
		};
	}
	if (principal?.tokenType === 'app' && principal.appId) {
		return {
			kind: 'app',
			sourceId: String(principal.appId),
			sourceName: principal.appName ? String(principal.appName) : String(principal.appId),
		};
	}
	return { kind: 'nyaitter', sourceId: null, sourceName: 'Nyaitter' };
}

function storageAppKey(kind, sourceId) {
	if (kind === 'bot' && sourceId) return `bot:${sourceId}`;
	if (kind === 'app' && sourceId) return `app:${sourceId}`;
	return 'nyaitter';
}

function appKeyForSourceRecord(record) {
	if (!record) return 'nyaitter';
	return storageAppKey(record.kind, record.sourceId);
}

async function buildStorageApps(db, userId, files, sources) {
	const entries = new Map();
	const ensure = (id, name, kind) => {
		if (!entries.has(id)) entries.set(id, { id, name, kind, file_count: 0, total_bytes: 0 });
		return entries.get(id);
	};
	ensure('nyaitter', 'Nyaitter', 'nyaitter');

	// ストレージへのアクセス権限がある連携アプリ。
	try {
		if (typeof db?.getUserAuthorizedApps === 'function') {
			const apps = await db.getUserAuthorizedApps(userId);
			for (const app of Array.isArray(apps) ? apps : []) {
				const scopes = Array.isArray(app.scopes) ? app.scopes : [];
				if (!scopes.includes('storage:access') && !scopes.includes('*')) continue;
				const appId = String(app.appId ?? app.app_id ?? '').trim();
				if (!appId) continue;
				ensure(storageAppKey('app', appId), String(app.appName ?? app.app_name ?? appId), 'app');
			}
		}
	} catch (_) {}

	// APIキー（Botトークン）はすべてストレージへアクセスできる。
	try {
		if (typeof db?.getUserBotTokens === 'function') {
			const tokens = await db.getUserBotTokens(userId);
			for (const token of Array.isArray(tokens) ? tokens : []) {
				const tokenId = String(token.tokenId ?? token.token_id ?? '').trim();
				if (!tokenId) continue;
				ensure(storageAppKey('bot', tokenId), String(token.name || 'API'), 'bot');
			}
		}
	} catch (_) {}

	for (const file of Array.isArray(files) ? files : []) {
		if (!file || typeof file.id !== 'string') continue;
		const sourceRecord = sources?.[file.id] || null;
		const key = appKeyForSourceRecord(sourceRecord);
		if (sourceRecord && key !== 'nyaitter' && !entries.has(key)) {
			ensure(key, String(sourceRecord.sourceName || sourceRecord.sourceId || key), sourceRecord.kind === 'app' ? 'app' : 'bot');
		}
		const entry = entries.get(key) || entries.get('nyaitter');
		entry.file_count += 1;
		entry.total_bytes += Math.max(0, Number(file.size) || 0);
	}

	const list = [...entries.values()];
	const nyaitter = list.filter((entry) => entry.id === 'nyaitter');
	const others = list
		.filter((entry) => entry.id !== 'nyaitter')
		.sort((left, right) => (right.file_count - left.file_count) || left.name.localeCompare(right.name, 'ja'));
	return [...nyaitter, ...others];
}

function dmVisibleTo(dm, viewerId) {
	if (!dm || viewerId == null) return false;
	const member = Array.isArray(dm.member) ? dm.member.map(Number) : [];
	const accepted = Array.isArray(dm.accepted) ? dm.accepted.map(Number) : member;
	return member.includes(viewerId) && accepted.includes(viewerId);
}

async function groupVisibleTo(db, group, viewerId) {
	if (!group) return false;
	if (group.deletedAt || group.deleted_at) return false;
	if (['open', 'invite', 'open_invite'].includes(group.visibility)) return true;
	if (viewerId == null) return false;
	if (Number(group.ownerId ?? group.owner_id) === Number(viewerId)) return true;
	try {
		const state = await resolveGroupMembership(db, group, viewerId);
		return hasPermission(group, state.membership, state.role, 'profile');
	} catch (_) {
		return false;
	}
}

async function hubSetVisibleTo(db, set, viewerId) {
	if (!set || viewerId == null) return false;
	const ownerId = Number(set.ownerId ?? set.owner_id);
	if (!Number.isSafeInteger(ownerId) || ownerId <= 0) return false;
	try {
		return await HubService.isHubRecordVisibleToViewer(db, { id: set.id, ownerId }, viewerId);
	} catch (_) {
		return false;
	}
}

function spaceVisibleTo(space, viewerId) {
	if (!space) return false;
	if (space.visibility === 'public') return true;
	return viewerId != null && Number(space.ownerId ?? space.owner_id) === Number(viewerId);
}

function emptyUsageBucket() {
	return { posts: [], groupDms: [], groupDmIcons: [], groups: [], profiles: [], spaces: [], hubEmojiSets: [] };
}

async function loadUsageBatch(db, keys, profileUserIds) {
	let batch = null;
	if (typeof db?.findAttachmentUsageBatch === 'function') {
		try {
			batch = await db.findAttachmentUsageBatch(keys, { profileUserIds });
		} catch (error) {
			console.warn('[uploads] attachment usage batch failed:', error?.code || error?.name);
			batch = null;
		}
	}
	if (batch) return { batch, unknownKeys: new Set() };

	// 一括取得に対応しないアダプタは個別の参照取得へ後退する。判定できないキーは孤立扱いにしない。
	batch = {};
	const unknownKeys = new Set();
	const canLookup = typeof db?.findAttachmentReferences === 'function';
	for (const key of keys) {
		batch[key] = emptyUsageBucket();
		if (!canLookup) {
			unknownKeys.add(key);
			continue;
		}
		try {
			const refs = await db.findAttachmentReferences(key, { includePosts: true, includeDms: true, includeGroups: true });
			if (!refs) {
				unknownKeys.add(key);
				continue;
			}
			batch[key].posts = Array.isArray(refs.posts) ? refs.posts.slice(0, 10) : [];
			batch[key].groupDms = Array.isArray(refs.groupDms) ? refs.groupDms.slice(0, 10) : [];
			batch[key].groups = Array.isArray(refs.groups) ? refs.groups.slice(0, 10) : [];
		} catch (_) {
			unknownKeys.add(key);
		}
	}
	return { batch, unknownKeys };
}

// ファイルごとの参照先を、閲覧者が開けるものだけに絞って返す。
// usage_count は閲覧権限に関係なく存在する参照の件数（0 のときだけ孤立ファイル）。
async function buildStorageUsageMap(db, principal, viewer, keys, { profileUserIds = [] } = {}) {
	const uniqueKeys = [...new Set((Array.isArray(keys) ? keys : []).filter((key) => typeof key === 'string' && key))];
	const output = {};
	if (uniqueKeys.length === 0) return output;

	const viewerId = Number(principal?.id ?? viewer?.id);
	const viewerIdValid = Number.isSafeInteger(viewerId) && viewerId > 0 ? viewerId : null;
	const { batch, unknownKeys } = await loadUsageBatch(db, uniqueKeys, profileUserIds);

	const allPosts = new Map();
	for (const key of uniqueKeys) {
		for (const post of batch[key]?.posts || []) {
			if (post && post.id != null) allPosts.set(String(post.id), post);
		}
	}
	const allowPosts = hasAppScope(principal, ['posts:read', 'read:posts']);
	const allowDm = hasAppScope(principal, ['dm:read', 'read:dm']);
	const allowProfile = hasAppScope(principal, ['profile:read', 'read:profile', 'users:read', 'read:users']);
	const allowGroup = hasAppScope(principal, ['groups:read', 'read:groups']);
	const allowHub = hasAppScope(principal, ['hub:read', 'read:hub']);
	const allowSpace = hasAppScope(principal, ['spaces:read', 'read:spaces', 'spaces:use']);

	const visiblePostIds = new Set();
	if (allowPosts && viewerIdValid != null && allPosts.size > 0) {
		try {
			const context = await createPostVisibilityContext(db, [...allPosts.values()], viewerIdValid, null, viewer);
			for (const [id, post] of allPosts) {
				if (canViewPostWithContext(post, context)) visiblePostIds.add(id);
			}
		} catch (error) {
			console.warn('[uploads] attachment usage visibility check failed:', error?.code || error?.name);
		}
	}

	const groupVisibility = new Map();
	const hubVisibility = new Map();

	for (const key of uniqueKeys) {
		if (unknownKeys.has(key)) {
			output[key] = { usage_count: null, usages: [] };
			continue;
		}
		const refs = batch[key] || emptyUsageBucket();
		const usageCount = ['posts', 'groupDms', 'groupDmIcons', 'groups', 'profiles', 'spaces', 'hubEmojiSets']
			.reduce((sum, field) => sum + (Array.isArray(refs[field]) ? refs[field].length : 0), 0);
		const usages = [];
		const addUsage = (usage) => {
			if (usages.length >= MAX_USAGES_PER_FILE) return;
			if (usages.some((entry) => entry.type === usage.type && entry.id === usage.id)) return;
			usages.push(usage);
		};

		if (allowPosts) {
			for (const post of refs.posts || []) {
				if (post?.id != null && visiblePostIds.has(String(post.id))) addUsage({ type: 'post', id: String(post.id) });
			}
		}
		if (allowDm) {
			for (const dm of refs.groupDms || []) {
				if (dmVisibleTo(dm, viewerIdValid)) addUsage({ type: 'dm', id: String(dm.id) });
			}
			for (const dm of refs.groupDmIcons || []) {
				if (dmVisibleTo(dm, viewerIdValid)) addUsage({ type: 'dm', id: String(dm.id) });
			}
		}
		if (allowProfile) {
			for (const profile of refs.profiles || []) {
				if (profile?.id != null) addUsage({ type: 'profile', id: String(profile.id), name: profile.name || null });
			}
		}
		if (allowGroup) {
			for (const group of refs.groups || []) {
				if (!group?.id) continue;
				const id = String(group.id);
				if (!groupVisibility.has(id)) groupVisibility.set(id, await groupVisibleTo(db, group, viewerIdValid));
				if (groupVisibility.get(id)) addUsage({ type: 'group', id, name: group.name || null });
			}
		}
		if (allowHub) {
			for (const set of refs.hubEmojiSets || []) {
				if (!set?.id) continue;
				const id = String(set.id);
				if (!hubVisibility.has(id)) hubVisibility.set(id, await hubSetVisibleTo(db, set, viewerIdValid));
				if (hubVisibility.get(id)) addUsage({ type: 'hub_emoji', id });
			}
		}
		if (allowSpace) {
			for (const space of refs.spaces || []) {
				if (space?.id && spaceVisibleTo(space, viewerIdValid)) addUsage({ type: 'space', id: String(space.id), name: space.name || null });
			}
		}
		output[key] = { usage_count: usageCount, usages };
	}
	return output;
}

module.exports = {
	appFilterValue,
	attachmentSourceFromPrincipal,
	storageAppKey,
	appKeyForSourceRecord,
	buildStorageApps,
	buildStorageUsageMap,
};
