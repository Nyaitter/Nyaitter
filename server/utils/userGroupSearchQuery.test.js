'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const {
    parseUserSearchQuery,
    parseGroupSearchQuery,
    resolveGroupSearchQuery,
    matchesUserSearch,
    matchesGroupSearch,
    buildUserSearchSql,
    buildGroupSearchSql,
    groupSortOrder,
} = require('./userGroupSearchQuery');

const makeUser = (overrides = {}) => ({
    id: 1,
    name: 'Alice',
    handle: '#0001',
    handle_id: 'alice',
    bio: '猫と写真が好き',
    icon_data: 'icon.png',
    header_image: null,
    verify: false,
    admin: false,
    settings: {},
    created_at: '2026-01-15T00:00:00.000Z',
    ...overrides,
});

const makeGroup = (overrides = {}) => ({
    id: '123e4567-e89b-42d3-a456-426614174000',
    owner_id: 1,
    name: '猫グループ',
    description: '猫のための場所',
    icon_data: 'icon.png',
    header_image: null,
    visibility: 'open',
    member_count: 2,
    created_at: '2026-01-15T00:00:00.000Z',
    ...overrides,
});

test('1語の通常検索は従来の検索のまま', () => {
    assert.equal(parseUserSearchQuery('猫').advanced, false);
    assert.equal(parseUserSearchQuery('').advanced, false);
    assert.equal(parseGroupSearchQuery('猫').advanced, false);
    assert.equal(parseGroupSearchQuery('').advanced, false);
});

test('複数語は AND、OR は最も弱い結合になる', () => {
    const and = parseUserSearchQuery('猫 写真');
    assert.equal(and.advanced, true);
    assert.equal(matchesUserSearch(makeUser(), and), true);
    assert.equal(matchesUserSearch(makeUser({ bio: '猫だけ' }), and), false);
    assert.equal(matchesUserSearch(makeUser({ bio: '写真だけ' }), and), false);

    const or = parseUserSearchQuery('猫 写真 OR 犬');
    assert.equal(matchesUserSearch(makeUser({ bio: '猫の写真' }), or), true);
    assert.equal(matchesUserSearch(makeUser({ bio: '猫' }), or), false);
    assert.equal(matchesUserSearch(makeUser({ bio: '犬' }), or), true);
});

test('引用符フレーズと除外語と OR を組み合わせられる', () => {
    const phrase = parseUserSearchQuery('"猫 写真" OR 犬');
    assert.equal(matchesUserSearch(makeUser({ bio: '今日の猫 写真です' }), phrase), true);
    assert.equal(matchesUserSearch(makeUser({ bio: '猫の写真' }), phrase), false);
    assert.equal(matchesUserSearch(makeUser({ bio: '犬' }), phrase), true);

    const excluded = parseUserSearchQuery('猫 -写真');
    assert.equal(matchesUserSearch(makeUser({ bio: '猫' }), excluded), true);
    assert.equal(matchesUserSearch(makeUser({ bio: '猫と写真' }), excluded), false);

    const excludedPhrase = parseUserSearchQuery('猫 -"猫 写真"');
    assert.equal(matchesUserSearch(makeUser({ bio: '猫と犬' }), excludedPhrase), true);
    assert.equal(matchesUserSearch(makeUser({ bio: '猫 写真' }), excludedPhrase), false);
});

test('未対応の演算子は検索語として扱い、値が不正な演算子は 400 にする', () => {
    assert.equal(parseUserSearchQuery('foo:bar').advanced, false);
    assert.equal(parseUserSearchQuery('foo:bar').tokens[0].type, 'text');
    assert.throws(() => parseUserSearchQuery('is:bot'), { statusCode: 400 });
    assert.throws(() => parseUserSearchQuery('has:unknown'), { statusCode: 400 });
    assert.throws(() => parseUserSearchQuery('since:2026-13-01'), { statusCode: 400 });
    assert.throws(() => parseUserSearchQuery('-since:2026-01-01'), { statusCode: 400 });
    assert.throws(() => parseUserSearchQuery('id:abc'), { statusCode: 400 });
    assert.throws(() => parseUserSearchQuery('sort:name'), { statusCode: 400 });
    assert.throws(() => parseUserSearchQuery('"閉じない'), { statusCode: 400 });
    assert.throws(() => parseGroupSearchQuery('is:verified'), { statusCode: 400 });
    assert.throws(() => parseGroupSearchQuery('min_members:abc'), { statusCode: 400 });
    assert.throws(() => parseGroupSearchQuery('id:not-a-uuid'), { statusCode: 400 });
    assert.throws(() => parseGroupSearchQuery('sort:unknown'), { statusCode: 400 });
});

test('ユーザー検索の属性フィルターと否定を判定できる', () => {
    const alice = makeUser({ verify: true, icon_data: 'i.png', header_image: 'h.png', settings: { lock: true } });
    const bob = makeUser({
        id: 2, name: 'Bob', handle: '#0002', handle_id: 'bob', bio: '',
        icon_data: null, header_image: null, admin: true,
        settings: { imposter: { parent_id: 1 } },
    });
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('id:1')), true);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('id:#0001')), true);
    assert.equal(matchesUserSearch(bob, parseUserSearchQuery('id:#0001')), false);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('handle:alice')), true);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('handle:@alice')), true);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('handle:#0001')), true);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('name:alice')), true);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('bio:写真')), true);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('is:verified')), true);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('is:locked')), true);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('is:imposter')), false);
    assert.equal(matchesUserSearch(bob, parseUserSearchQuery('is:imposter')), true);
    assert.equal(matchesUserSearch(bob, parseUserSearchQuery('is:admin')), true);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('has:bio')), true);
    assert.equal(matchesUserSearch(bob, parseUserSearchQuery('has:bio')), false);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('has:icon has:header')), true);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('-is:verified')), false);
    assert.equal(matchesUserSearch(bob, parseUserSearchQuery('-is:verified')), true);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('since:2026-01-01 until:2026-02-01')), true);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('since:2026-02-01')), false);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('at:2026-01-15')), true);
    assert.equal(matchesUserSearch(alice, parseUserSearchQuery('sort:newest')), true);
});

test('グループ検索の属性フィルターと公開範囲を判定できる', () => {
    const open = makeGroup();
    const openInvite = makeGroup({ id: '123e4567-e89b-42d3-a456-426614174001', name: '犬グループ', description: '', icon_data: null, visibility: 'open_invite', owner_id: 2, member_count: 1 });
    const hidden = makeGroup({ id: '123e4567-e89b-42d3-a456-426614174002', visibility: 'private' });
    assert.equal(matchesGroupSearch(open, parseGroupSearchQuery('name:猫')), true);
    assert.equal(matchesGroupSearch(open, parseGroupSearchQuery('description:場所')), true);
    assert.equal(matchesGroupSearch(openInvite, parseGroupSearchQuery('description:場所')), false);
    assert.equal(matchesGroupSearch(open, parseGroupSearchQuery('has:description has:icon')), true);
    assert.equal(matchesGroupSearch(openInvite, parseGroupSearchQuery('has:description')), false);
    assert.equal(matchesGroupSearch(open, parseGroupSearchQuery('is:open')), true);
    assert.equal(matchesGroupSearch(openInvite, parseGroupSearchQuery('is:open')), false);
    assert.equal(matchesGroupSearch(openInvite, parseGroupSearchQuery('is:open_invite')), true);
    assert.equal(matchesGroupSearch(open, parseGroupSearchQuery('is:public')), true);
    assert.equal(matchesGroupSearch(openInvite, parseGroupSearchQuery('is:public')), true);
    assert.equal(matchesGroupSearch(hidden, parseGroupSearchQuery('is:private')), true);
    assert.equal(matchesGroupSearch(open, parseGroupSearchQuery('is:private')), false);
    assert.equal(matchesGroupSearch(open, parseGroupSearchQuery('min_members:2')), true);
    assert.equal(matchesGroupSearch(open, parseGroupSearchQuery('min_members:3')), false);
    assert.equal(matchesGroupSearch(open, parseGroupSearchQuery('-min_members:3')), true);
    assert.equal(matchesGroupSearch(open, parseGroupSearchQuery('owner:@alice')), false);
    const ownerSearch = parseGroupSearchQuery('owner:@alice');
    ownerSearch.tokens[0].userId = 1;
    assert.equal(matchesGroupSearch(open, ownerSearch), true);
    assert.equal(matchesGroupSearch(open, parseGroupSearchQuery('since:2026-01-01 at:2026-01-15')), true);
    assert.equal(matchesGroupSearch(open, parseGroupSearchQuery('until:2026-01-15')), false);
    assert.equal(matchesGroupSearch(open, parseGroupSearchQuery('sort:members')), true);
});

test('グループの owner: はユーザーID・Nyaitter ID・ハンドルから解決する', async () => {
    const db = {
        getUserById: async (id) => (id === 7 ? { id: 7 } : null),
        getUserByScid: async (scid) => (scid === 'scratcher' ? { id: 8 } : null),
        getUserByHandleId: async (handleId) => (handleId === 'alice' ? { id: 9 } : null),
    };
    const search = await resolveGroupSearchQuery(db, 'owner:@alice owner:7 owner:scratcher owner:missing');
    const owners = search.tokens.filter((token) => token.type === 'owner').map((token) => token.userId);
    assert.deepEqual(owners, [9, 7, 8, -1]);
});

test('SQLite でユーザー演算子の SQL が実際の行を絞り込める', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
        CREATE TABLE users (
            id INTEGER PRIMARY KEY, name TEXT, handle TEXT, handle_id TEXT, bio TEXT,
            icon_data TEXT, header_image TEXT, verify INTEGER DEFAULT 0, admin INTEGER DEFAULT 0,
            settings TEXT DEFAULT '{}', created_at TEXT
        );
        INSERT INTO users VALUES (1, 'Alice 猫', '#0001', 'alice', '猫と写真が好き', 'i.png', NULL, 1, 0, '{"lock":true}', '2026-01-01T00:00:00.000Z');
        INSERT INTO users VALUES (2, 'Bob 犬', '#0002', 'bob', '犬とゲーム', '', 'h.png', 0, 1, '{"imposter":{"parent_id":1}}', '2026-02-01T00:00:00.000Z');
        INSERT INTO users VALUES (3, 'Carol cat', '#0003', 'carol', '100% cat', NULL, NULL, 0, 0, '{}', '2026-03-01T00:00:00.000Z');
    `);
    const search = (query) => {
        const parsed = parseUserSearchQuery(query);
        const values = [];
        const clauses = buildUserSearchSql(parsed, { dialect: 'sqlite', values });
        const where = clauses.length > 0 ? clauses.map((clause) => `(${clause})`).join(' AND ') : '1';
        const order = parsed.sort === 'newest' ? 'created_at DESC, id DESC' : parsed.sort === 'oldest' ? 'created_at ASC, id ASC' : 'id ASC';
        return db.prepare(`SELECT id FROM users WHERE ${where} ORDER BY ${order}`).all(...values).map((row) => row.id);
    };
    assert.deepEqual(search('猫 写真'), [1]);
    assert.deepEqual(search('Alice OR Carol'), [1, 3]);
    assert.deepEqual(search('"猫と"'), [1]);
    assert.deepEqual(search('-犬'), [1, 3]);
    assert.deepEqual(search('is:verified'), [1]);
    assert.deepEqual(search('is:admin'), [2]);
    assert.deepEqual(search('is:locked'), [1]);
    assert.deepEqual(search('is:imposter'), [2]);
    assert.deepEqual(search('has:bio'), [1, 2, 3]);
    assert.deepEqual(search('has:icon'), [1]);
    assert.deepEqual(search('has:header'), [2]);
    assert.deepEqual(search('id:#0002'), [2]);
    assert.deepEqual(search('handle:@alice'), [1]);
    assert.deepEqual(search('handle:#0003'), [3]);
    assert.deepEqual(search('name:carol'), [3]);
    assert.deepEqual(search('bio:100%'), [3]);
    assert.deepEqual(search('since:2026-02-01'), [2, 3]);
    assert.deepEqual(search('until:2026-02-15'), [1, 2]);
    assert.deepEqual(search('at:2026-01-01'), [1]);
    assert.deepEqual(search('sort:newest'), [3, 2, 1]);
    assert.deepEqual(search('sort:oldest'), [1, 2, 3]);
});

test('SQLite でグループ演算子の SQL が実際の行を絞り込める', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
        CREATE TABLE groups (
            id TEXT PRIMARY KEY, owner_id INTEGER, name TEXT, description TEXT,
            icon_data TEXT, header_image TEXT, visibility TEXT, deleted_at TEXT, created_at TEXT
        );
        CREATE TABLE group_memberships (group_id TEXT, user_id INTEGER, status TEXT);
        INSERT INTO groups VALUES ('123e4567-e89b-42d3-a456-426614174000', 1, '猫グループ', '猫のための場所', 'i.png', NULL, 'open', NULL, '2026-01-01T00:00:00.000Z');
        INSERT INTO groups VALUES ('123e4567-e89b-42d3-a456-426614174001', 2, '犬グループ', '', NULL, NULL, 'open_invite', NULL, '2026-02-01T00:00:00.000Z');
        INSERT INTO groups VALUES ('123e4567-e89b-42d3-a456-426614174002', 1, '猫秘密', '猫', 'i.png', NULL, 'private', NULL, '2026-03-01T00:00:00.000Z');
        INSERT INTO group_memberships VALUES
            ('123e4567-e89b-42d3-a456-426614174000', 1, 'active'),
            ('123e4567-e89b-42d3-a456-426614174000', 2, 'active'),
            ('123e4567-e89b-42d3-a456-426614174001', 2, 'active');
    `);
    const search = (query) => {
        const parsed = parseGroupSearchQuery(query);
        const values = [];
        const clauses = buildGroupSearchSql(parsed, { dialect: 'sqlite', values });
        const sql = `SELECT g.name, (SELECT COUNT(*) FROM group_memberships gm WHERE gm.group_id = g.id AND gm.status = 'active') AS member_count
            FROM groups g
            WHERE g.deleted_at IS NULL AND g.visibility IN (?, ?) ${clauses.map((clause) => `AND (${clause})`).join(' ')}
            ORDER BY ${groupSortOrder(parsed.sort)}`;
        return db.prepare(sql).all('open', 'open_invite', ...values).map((row) => row.name);
    };
    assert.deepEqual(search('猫'), ['猫グループ']);
    assert.deepEqual(search('猫 場所'), ['猫グループ']);
    assert.deepEqual(search('"猫の"'), ['猫グループ']);
    assert.deepEqual(search('猫 OR 犬'), ['犬グループ', '猫グループ']);
    assert.deepEqual(search('-猫'), ['犬グループ']);
    assert.deepEqual(search('name:犬'), ['犬グループ']);
    assert.deepEqual(search('description:場所'), ['猫グループ']);
    assert.deepEqual(search('has:description'), ['猫グループ']);
    assert.deepEqual(search('has:icon'), ['猫グループ']);
    assert.deepEqual(search('is:open'), ['猫グループ']);
    assert.deepEqual(search('is:open_invite'), ['犬グループ']);
    assert.deepEqual(search('is:public'), ['犬グループ', '猫グループ']);
    assert.deepEqual(search('is:private'), []);
    assert.deepEqual(search('min_members:2'), ['猫グループ']);
    assert.deepEqual(search('-min_members:2'), ['犬グループ']);
    assert.deepEqual(search('id:123e4567-e89b-42d3-a456-426614174001'), ['犬グループ']);
    assert.deepEqual(search('since:2026-02-01'), ['犬グループ']);
    assert.deepEqual(search('sort:name'), ['犬グループ', '猫グループ']);
    assert.deepEqual(search('sort:members'), ['猫グループ', '犬グループ']);
    assert.deepEqual(search('sort:oldest'), ['猫グループ', '犬グループ']);
});

test('PostgreSQL の SQL はバインド変数のみを使い、OR を1つの条件にまとめる', () => {
    const userSearch = parseUserSearchQuery('猫 写真');
    const userValues = [];
    const userClauses = buildUserSearchSql(userSearch, { dialect: 'postgres', values: userValues });
    assert.equal(userClauses.length, 2);
    assert.equal(userValues.length, 8);
    assert.ok(userClauses.every((clause) => !clause.includes('?')));
    assert.ok(userClauses[0].includes('$1') && userClauses[0].includes('$4'));
    assert.ok(userClauses[1].includes('$5') && userClauses[1].includes('$8'));

    const orSearch = parseUserSearchQuery('猫 OR 犬');
    const orValues = [];
    const orClauses = buildUserSearchSql(orSearch, { dialect: 'postgres', values: orValues });
    assert.equal(orClauses.length, 1);
    assert.ok(orClauses[0].includes(' OR '));

    const groupSearch = parseGroupSearchQuery('name:猫 owner:3 is:public min_members:2');
    const groupSearchResolved = { ...groupSearch, tokens: groupSearch.tokens.map((token) => token.type === 'owner' ? { ...token, userId: 3 } : token) };
    const groupValues = ['open,open_invite'];
    const groupClauses = buildGroupSearchSql(groupSearchResolved, { dialect: 'postgres', values: groupValues });
    assert.equal(groupClauses.length, 4);
    assert.deepEqual(groupValues, ['open,open_invite', '%猫%', 3, 'open', 'open_invite', 2]);
    assert.ok(groupClauses[0].includes('$2'));
    assert.ok(groupClauses[2].includes('$4') && groupClauses[2].includes('$5'));
    assert.ok(groupClauses[3].includes('$6'));
    assert.equal(groupSortOrder('members'), 'member_count DESC, g.created_at DESC, g.id DESC');
    assert.equal(groupSortOrder('oldest'), 'g.created_at ASC, g.id ASC');
});
