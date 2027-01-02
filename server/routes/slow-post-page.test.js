'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const config = require('../config');
const { requestLogger, requestId } = require('../middleware/system');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const timelineCache = require('../utils/TimelineCacheManager');

test('slow post pages record only fixed route labels and elapsed stages, including real cache paths', async t => {
	const db = new InMemoryAdapter();
	const viewer = await db.createUser({ name: 'Fixture_private_viewer' });
	const author = await db.createUser({ name: 'Fixture_private_author' });
	await db.toggleFollow(viewer.id, author.id);
	const post = await db.createPost({ userId: author.id, content: 'Fixture_secret_post_content' });
	const { token } = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
	const marker = 'INFO [slow-post-page] ';
	const records = [];
	t.mock.method(console, 'log', (...args) => {
		if (typeof args[0] === 'string' && args[0].startsWith(marker)) records.push(args[0].slice(marker.length));
	});
	const savedThreshold = config.logging.slowPostPageMs;
	t.after(() => { config.logging.slowPostPageMs = savedThreshold; timelineCache.clear(); });
	timelineCache.clear();
	const app = express();
	app.locals.dbAdapter = db;
	app.use(express.json());
	app.use('/api', requestId, requestLogger, async (req, res, next) => {
		if (req.headers['x-fixture-pause']) await delay(70);
		next();
	});
	app.get('/api/unrelated', (req, res) => res.json({ ok: true }));
	app.use('/api/posts', require('./posts'));
	const server = await new Promise(resolve => {
		const s = app.listen(0, '127.0.0.1', () => resolve(s));
	});
	t.after(() => { server.closeAllConnections(); server.close(); });
	const base = 'http://127.0.0.1:' + server.address().port + '/api';
	async function get(path, { pause = false, signedIn = true, accept, method = 'GET', body } = {}) {
		const response = await fetch(base + path, {
			method,
			headers: {
				...(signedIn ? { authorization: 'Bearer ' + token } : {}),
				'x-request-id': 'Fixture_sensitive_request_token',
				...(pause ? { 'x-fixture-pause': '1' } : {}),
				...(accept ? { accept } : {}),
				...(body ? { 'content-type': 'application/json' } : {}),
			},
			...(body ? { body: JSON.stringify(body) } : {}),
		});
		return { status: response.status, body: accept ? await response.text() : await response.json() };
	}
	const readRecords = count => {
		assert.equal(records.length, count, records.join('\n'));
		const rows = records.splice(0).map(raw => {
			// Any field or value outside this fixed schema fails the privacy gate.
			for (const secret of [
				token, 'Fixture_private_viewer', 'Fixture_private_author', 'Fixture_secret_post_content',
				'Fixture_sensitive_request_token', 'Fixture_secret_query', 'Fixture_secret_mode', 'Fixture_secret_tab',
			]) assert.ok(!raw.includes(secret));
			const row = JSON.parse(raw);
			assert.deepEqual(Object.keys(row), ['timestamp', 'route', 'status', 'mode', 'tab', 'cache', 'total_ms', 'candidate_retrievals', 'stages_ms']);
			assert.equal(new Date(row.timestamp).toISOString(), row.timestamp);
			assert.ok(['/posts/page', '/posts/recommended/head', '/posts/:id/related'].includes(row.route));
			assert.ok(['timeline', 'recommended', 'search', 'profile', 'ids', 'related', 'other', 'not_reached'].includes(row.mode));
			assert.ok(['foryou', 'following', 'friends', 'announce', 'other', 'not_applicable'].includes(row.tab));
			assert.ok(['miss', 'payload_hit', 'ids_hit', 'bypass', 'not_reached'].includes(row.cache));
			assert.deepEqual(Object.keys(row.stages_ms), [
				'middleware', 'setup', 'discovery', 'candidate_retrieval', 'hydration', 'context',
				'extras', 'cached_reactions', 'serialization', 'response',
			]);
			assert.ok(Number.isSafeInteger(row.total_ms) && row.total_ms >= 0);
			assert.ok(Number.isSafeInteger(row.candidate_retrievals) && row.candidate_retrievals >= 0);
			const stages = Object.values(row.stages_ms);
			assert.ok(stages.every(ms => Number.isSafeInteger(ms) && ms >= 0));
			assert.ok(Math.abs(row.total_ms - stages.reduce((a, b) => a + b, 0)) <= stages.length);
			return row;
		});
		return rows;
	};
	let candidateCalls = 0;
	let candidateDelay = 0;
	let emptyWindows = 0;
	const getTimeline = db.getTimelinePostIds.bind(db);
	t.mock.method(db, 'getTimelinePostIds', async (...args) => {
		candidateCalls++;
		if (candidateDelay) await delay(candidateDelay);
		if (emptyWindows > 0) {
			emptyWindows--;
			return { ids: [], has_more: true, next_offset: args[0].offset + 1 };
		}
		return getTimeline(...args);
	});
	let cacheKey;
	const getIds = timelineCache.getIds.bind(timelineCache);
	t.mock.method(timelineCache, 'getIds', key => { cacheKey = key; return getIds(key); });
	const pathname = '/posts/page?mode=timeline&tab=following&q=Fixture_secret_query';
	// Disabled and fast requests do not emit additional logs. Enabling timing
	// adds neither a candidate query nor changes to the response.
	config.logging.slowPostPageMs = 0;
	const baseline = await get(pathname);
	assert.equal(baseline.status, 200);
	assert.ok(baseline.body.posts.some(p => Number(p.id) === Number(post.id)));
	readRecords(0);
	const baselineCalls = candidateCalls;
	timelineCache.clear();
	config.logging.slowPostPageMs = 10_000;
	assert.deepEqual(await get(pathname), baseline);
	assert.equal(candidateCalls, baselineCalls * 2);
	readRecords(0);
	timelineCache.clear();

	config.logging.slowPostPageMs = 30;
	candidateDelay = 75;
	const cold = await get(pathname);
	assert.deepEqual(cold, baseline);
	const [miss] = readRecords(1);
	assert.equal(miss.route, '/posts/page');
	assert.equal(miss.mode, 'timeline');
	assert.equal(miss.tab, 'following');
	assert.equal(miss.cache, 'miss');
	assert.ok(miss.stages_ms.candidate_retrieval >= 65);
	const afterMiss = candidateCalls;
	const reactionMethod = db.getViewerPostReactions.bind(db);
	t.mock.method(db, 'getViewerPostReactions', async (...args) => {
		await delay(75);
		return reactionMethod(...args);
	});
	candidateDelay = 0;
	assert.deepEqual(await get(pathname), baseline);
	const [hit] = readRecords(1);
	assert.equal(hit.cache, 'payload_hit');
	assert.equal(hit.candidate_retrievals, 0);
	assert.equal(hit.stages_ms.candidate_retrieval, 0);
	assert.equal(hit.stages_ms.discovery, 0);
	assert.equal(hit.stages_ms.hydration, 0);
	assert.ok(hit.stages_ms.cached_reactions >= 65);
	assert.equal(candidateCalls, afterMiss);

	timelineCache.clear();
	timelineCache.setIds(cacheKey, { ids: [post.id], has_more: false });
	const fromIds = await get(pathname, { pause: true });
	assert.equal(fromIds.status, 200);
	assert.deepEqual(fromIds.body.posts.map(p => p.id), [post.id]);
	const [idsHit] = readRecords(1);
	assert.equal(idsHit.cache, 'ids_hit');
	assert.equal(idsHit.stages_ms.candidate_retrieval, 0);
	assert.equal(candidateCalls, afterMiss);

	const listSpaces = db.listSpaces.bind(db);
	t.mock.method(db, 'listSpaces', async (...args) => { await delay(75); return listSpaces(...args); });
	const withExtras = await get(pathname + '&include_stages=1');
	assert.equal(withExtras.status, 200);
	const [bypass] = readRecords(1);
	assert.equal(bypass.cache, 'bypass');
	assert.ok(bypass.stages_ms.extras >= 65);
	assert.ok(candidateCalls > afterMiss);

	const denied = await get('/posts/page?include_notes=1', { signedIn: false, pause: true });
	assert.equal(denied.status, 401);
	const [beforeHandler] = readRecords(1);
	assert.equal(beforeHandler.mode, 'not_reached');
	assert.equal(beforeHandler.cache, 'not_reached');
	assert.ok(beforeHandler.stages_ms.middleware >= 60);
	assert.equal((await get('/posts/page?mode=Fixture_secret_mode&tab=Fixture_secret_tab&q=Fixture_secret_query', { pause: true })).status, 400);
	const [invalidMode] = readRecords(1);
	assert.equal(invalidMode.mode, 'other');
	assert.equal(invalidMode.tab, 'not_applicable');
	assert.equal((await get('/POSTS/PAGE/?tab=Fixture_secret_tab', { pause: true })).status, 400);
	const [invalidTab] = readRecords(1);
	assert.equal(invalidTab.mode, 'timeline');
	assert.equal(invalidTab.tab, 'other');
	assert.ok((await get('/unrelated', { pause: true })).body.ok);
	readRecords(0);

	timelineCache.clear();
	// Independent in-flight requests: hold a profile query while a different
	// page completes. The held elapsed time must never appear on the other page.
	let enterProfile, releaseProfile;
	const entered = new Promise(resolve => { enterProfile = resolve; });
	const gate = new Promise(resolve => { releaseProfile = resolve; });
	const getProfile = db.getProfilePostIds.bind(db);
	t.mock.method(db, 'getProfilePostIds', async (...args) => {
		enterProfile();
		await gate;
		return getProfile(...args);
	});
	const pendingProfile = get('/posts/page?mode=profile&user_id=' + author.id);
	await entered;
	let concurrentIds;
	try {
		concurrentIds = await get('/posts/page?mode=ids&ids=' + post.id + '&stream=1', {
			pause: true, accept: 'application/x-ndjson',
		});
	} finally {
		releaseProfile();
	}
	const profile = await pendingProfile;
	assert.equal(concurrentIds.status, 200);
	assert.ok(concurrentIds.body.includes('Fixture_secret_post_content'));
	assert.equal(profile.status, 200);
	const overlapping = readRecords(2);
	const profileTrace = overlapping.find(row => row.mode === 'profile');
	const idsTrace = overlapping.find(row => row.mode === 'ids');
	assert.ok(profileTrace.stages_ms.candidate_retrieval >= 60);
	assert.equal(idsTrace.candidate_retrievals, 0);
	assert.equal(idsTrace.stages_ms.candidate_retrieval, 0);
	assert.ok(idsTrace.stages_ms.middleware >= 60);
	assert.equal(idsTrace.tab, 'not_applicable');

	// A sparse timeline may retrieve several windows in one request. Both the
	// retrieval count and the separate awaited intervals accumulate.
	timelineCache.clear();
	emptyWindows = 2;
	candidateDelay = 40;
	const beforeSparse = candidateCalls;
	assert.equal((await get(pathname)).status, 200);
	const [sparse] = readRecords(1);
	assert.equal(sparse.candidate_retrievals, 3);
	assert.equal(candidateCalls - beforeSparse, 3);
	assert.ok(sparse.stages_ms.candidate_retrieval >= 105);
	candidateDelay = 0;

	// The refresh-head route reuses servePostPage but never reuses a normal page cache.
	const refreshHead = await get('/posts/recommended/head', { method: 'POST', pause: true, body: { limit: 1, present_ids: [], seen: [] } });
	assert.equal(refreshHead.status, 200, JSON.stringify(refreshHead.body));
	const [head] = readRecords(1);
	assert.equal(head.route, '/posts/recommended/head');
	assert.equal(head.mode, 'recommended');
	assert.equal(head.cache, 'bypass');
	const relatedPath = '/posts/' + post.id + '/related?q=Fixture_private_query';
	const originalRelated = db.getRelatedPostIds.bind(db);
	let relatedCalls = 0;
	t.mock.method(db, 'getRelatedPostIds', async (...args) => {
		relatedCalls++;
		await delay(60);
		return originalRelated(...args);
	});
	config.logging.slowPostPageMs = 0;
	const baselineRelated = await get(relatedPath);
	readRecords(0);
	config.logging.slowPostPageMs = 10000;
	assert.deepEqual(await get(relatedPath), baselineRelated);
	readRecords(0);
	config.logging.slowPostPageMs = 30;
	assert.deepEqual(await get(relatedPath), baselineRelated);
	const [related] = readRecords(1);
	assert.equal(related.route, '/posts/:id/related');
	assert.equal(related.mode, 'related');
	assert.equal(related.status, 200);
	assert.equal(related.candidate_retrievals, 1);
	assert.ok(related.stages_ms.candidate_retrieval >= 45);
	assert.equal(relatedCalls, 3);
	// A burst must keep the original API behavior without emitting a trace per request.
	await Promise.all([get(relatedPath), get(relatedPath)]);
	assert.equal(relatedCalls, 5);
	readRecords(0);

});

test('related sample budget reopens after ten seconds and is shared across post IDs', t => {
	const { performance } = require('node:perf_hooks');
	const { startPostPageTrace } = require('../utils/slowPostPageTrace');
	let clock = performance.now() + 60_000;
	t.mock.method(performance, 'now', () => clock);
	function measured(id, duration = 50) {
		const trace = startPostPageTrace({ method: 'GET', path: '/posts/' + id + '/related' }, 30);
		trace.begin('related');
		clock += duration;
		return trace.finish(200);
	}
	assert.equal(measured(101, 10), null);
	assert.equal(measured(101).route, '/posts/:id/related');
	assert.equal(measured(202), null);
	clock += 10_000;
	assert.equal(measured(202).route, '/posts/:id/related');
	assert.equal(startPostPageTrace({method:'GET',path:'/posts/non-numeric/related'},30),null);
});

test('HTTP recommendation head uses actual Postgres candidate substage instrumentation without changing results or database calls', async t => {
	const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
	const db = new InMemoryAdapter();
	const viewer = await db.createUser({ name: 'Fixture_private_viewer' });
	const author = await db.createUser({ name: 'Fixture_private_author' });
	const post = await db.createPost({ userId: author.id, content: 'Fixture_secret_post_content' });
	const { token } = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
	const calls = [];
	let tracePassed = false;
	let failMain = false;
	function fixture() {
		const pg = Object.create(PostgresAdapter.prototype);
		pg._flushPendingAffinityForUser = async () => { await delay(25); };
		pg._getTopAffinityRows = async (_, kind) => {
			await delay(kind === 'keyword' ? 30 : 5);
			return {rows: kind === 'keyword' ? [{keyword:'Fixture_private_keyword',score:10,updated_at:new Date().toISOString()}] : []};
		};
		pg._getAllFollowIdRows = async () => [];
		pg.getPostFeedbackForUser = async () => ({});
		pg.getUserById = async () => ({block:[]});
		pg.getMuteIds = async () => [];
		pg._likeTotalsReady = async () => true;
		pg.getRecommendationValueEvidence = async () => new Map();
		pg.getViewedPostIds = async () => new Set();
		pg.getReputationProfiles = async () => ({});
		pg.pool = { query: async (sql, params) => {
			calls.push([sql, params]);
			if (sql.includes('p.created_at::text AS created_at')) {
				await delay(65);
				if (failMain) throw new Error('fixture query failed');
				return {rows: [{id:post.id,user_id:author.id,created_at:new Date().toISOString(), tags:[], genres:[]}]};
			}
			if (sql.includes('to_regclass(\'post_affinity_features\')')) return {rows:[{available:true}]};
			if (sql.includes('WITH RECURSIVE state AS MATERIALIZED')) {
				await delay(20);
				return {rows:[{projection_ready:false,id:null}]};
			}
			if (sql.includes('p.tags ?|')) await delay(20);
			return {rows:[]};
		}};
		return pg;
	}
	let pg = fixture();
	db.getRecommendedPostIds = opts => {
		tracePassed ||= !!opts.candidateTrace;
		return pg.getRecommendedPostIds(opts);
	};
	const originalThreshold = config.logging.slowPostPageMs;
	t.after(() => { config.logging.slowPostPageMs = originalThreshold; timelineCache.clear(); });
	const records = [];
	t.mock.method(console, 'log', (...args) => {
		if (typeof args[0] === 'string' && args[0].startsWith('INFO [slow-post-page] ')) records.push(args[0].slice('INFO [slow-post-page] '.length));
	});
	const app = express();
	app.locals.dbAdapter = db;
	app.use(express.json());
	app.use('/api', requestId, requestLogger);
	app.use('/api/posts', require('./posts'));
	const server = await new Promise(resolve => {
		const s = app.listen(0, '127.0.0.1', () => resolve(s));
	});
	t.after(() => { server.closeAllConnections(); server.close(); });
	async function request() {
		const r = await fetch('http://127.0.0.1:' + server.address().port + '/api/posts/recommended/head', {
			method:'POST', headers:{authorization:'Bearer '+token,'content-type':'application/json','x-request-id':'Fixture_sensitive_request_token'},
			body:JSON.stringify({limit:1,present_ids:[],seen:[]}),
		});
		return {status:r.status,body:await r.json()};
	}
	config.logging.slowPostPageMs = 0;
	const baseline = await request();
	assert.equal(baseline.status,200,JSON.stringify(baseline.body));
	assert.deepEqual(baseline.body.posts.map(p=>Number(p.id)),[Number(post.id)]);
	assert.equal(tracePassed,false);
	assert.equal(records.length,0);
	const baseCalls = calls.splice(0).map(([sql])=>sql).sort();

	pg = fixture();
	config.logging.slowPostPageMs = 10_000;
	assert.deepEqual(await request(),baseline);
	assert.equal(records.length,0);
	assert.deepEqual(calls.splice(0).map(([sql])=>sql).sort(),baseCalls);

	pg = fixture();
	config.logging.slowPostPageMs = 30;
	const traced = await request();
	assert.deepEqual(traced,baseline);
	assert.equal(tracePassed,true);
	assert.deepEqual(calls.splice(0).map(([sql])=>sql).sort(),baseCalls);
	assert.equal(records.length,1);
	const raw = records.shift(), row = JSON.parse(raw);
	for (const secret of [token,'Fixture_private_viewer','Fixture_private_author','Fixture_secret_post_content','Fixture_private_keyword','Fixture_sensitive_request_token','to_regclass']) assert.ok(!raw.includes(secret),secret);
	assert.equal(row.route,'/posts/recommended/head');
	assert.equal(row.mode,'recommended');
	assert.equal(row.candidate_retrievals,1);
	const c = row.recommendation_candidate;
	assert.equal(c.invocations,1);
	assert.deepEqual(Object.keys(c),['invocations','phases_ms','parallel_wait_ms','parallel_wait_calls']);
	assert.deepEqual(Object.keys(c.phases_ms),['initial','affinity_flush','viewer_profile','candidate_windows','relationship_evidence','author_exposure','metadata_wait','head_views','scoring']);
	assert.ok(Object.values(c.phases_ms).every(n=>Number.isSafeInteger(n)&&n>=0));
	const lanes = ['viewer_keyword','viewer_genre','viewer_follow','viewer_feedback','viewer_block','viewer_mute',
		'main_window','supplemental_channels','popularity','follow_channel','affinity_primary','affinity_probe',
		'affinity_projection','affinity_legacy','value_evidence','reactions','age','trust','like_weights','views','extended_follow'];
	assert.deepEqual(Object.keys(c.parallel_wait_ms),lanes);
	assert.deepEqual(Object.keys(c.parallel_wait_calls),lanes);
	assert.ok(Object.values(c.parallel_wait_ms).every(n=>Number.isSafeInteger(n)&&n>=0));
	assert.ok(Object.values(c.parallel_wait_calls).every(n=>Number.isSafeInteger(n)&&n>=0));
	assert.ok(Math.abs(Object.values(c.phases_ms).reduce((a,b)=>a+b,0)-row.stages_ms.candidate_retrieval)<=15);
	assert.ok(c.phases_ms.affinity_flush>=20,JSON.stringify(c));
	assert.ok(c.parallel_wait_ms.viewer_keyword>=25,JSON.stringify(c));
	assert.ok(c.parallel_wait_ms.main_window>=55,JSON.stringify(c));
	assert.equal(c.parallel_wait_calls.affinity_projection,1);
	assert.equal(c.parallel_wait_calls.affinity_legacy,1);
	assert.ok(c.parallel_wait_ms.affinity_projection>=15);
	assert.ok(c.parallel_wait_ms.affinity_legacy>=15);
	assert.ok(c.parallel_wait_ms.affinity_primary>=30);

	// Reusable channel cache must not fabricate cold per-channel work.
	assert.deepEqual(await request(),baseline);
	const warm = JSON.parse(records.shift()).recommendation_candidate;
	assert.equal(warm.parallel_wait_calls.affinity_projection,0);
	assert.equal(warm.parallel_wait_calls.affinity_legacy,0);
	// Expired-but-usable shared channel refresh runs in the background, even if
	// it finishes before this main-window wait. Never attribute it to this call.
	for (const entry of pg._channelRowsCache.values()) entry.expiresAt = Date.now() - 1;
	assert.deepEqual(await request(),baseline);
	const stale = JSON.parse(records.shift()).recommendation_candidate;
	assert.equal(stale.parallel_wait_calls.supplemental_channels,0);
	assert.equal(stale.parallel_wait_calls.affinity_primary,0);
	assert.equal(stale.parallel_wait_calls.affinity_projection,0);
	assert.equal(stale.parallel_wait_calls.affinity_legacy,0);
	// The adapter's failed main query is still timed and propagates normally.
	pg = fixture();
	failMain = true;
	const failed = await request();
	assert.equal(failed.status,500);
	const failedTrace = JSON.parse(records.shift()).recommendation_candidate;
	assert.equal(failedTrace.invocations,1);
	assert.ok(failedTrace.parallel_wait_ms.main_window>=55);
	assert.equal(records.length,0);
});

test('recommendation invocation traces accumulate separately and ignore late settlement', async t => {
	const { performance } = require('node:perf_hooks');
	const { startPostPageTrace } = require('../utils/slowPostPageTrace');
	let clock = 1;
	t.mock.method(performance,'now',()=>clock);
	const a = startPostPageTrace({method:'POST',path:'/posts/recommended/head'},1);
	const b = startPostPageTrace({method:'POST',path:'/posts/recommended/head'},1);
	a.begin('recommended'); b.begin('recommended');
	const x = a.beginRecommendationCandidate(), y = b.beginRecommendationCandidate();
	x.step('candidate_windows'); y.step('affinity_flush');
	const delayed = Promise.withResolvers();
	x.observe('supplemental_channels',delayed.promise);
	clock += 30;
	y.finish();
	x.finish();
	const again = a.beginRecommendationCandidate();
	again.step('scoring');
	clock += 10;
	again.finish();
	clock += 100;
	delayed.resolve();
	await delayed.promise;
	const ar = a.finish(200).recommendation_candidate;
	const br = b.finish(200).recommendation_candidate;
	assert.equal(ar.invocations,2);
	assert.equal(ar.phases_ms.candidate_windows,30);
	assert.equal(ar.phases_ms.scoring,10);
	assert.equal(ar.parallel_wait_ms.supplemental_channels,0);
	assert.equal(ar.parallel_wait_calls.supplemental_channels,0);
	assert.equal(br.invocations,1);
	assert.equal(br.phases_ms.affinity_flush,30);
	assert.equal(br.phases_ms.candidate_windows,0);
});
