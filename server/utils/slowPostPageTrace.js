'use strict';

const { performance } = require('node:perf_hooks');
const { TIMELINE_TABS } = require('./timelineTabs');

const TRACE = Symbol('slowPostPageTrace');
const RELATED_ROUTE = '/posts/:id/related';
let nextRelatedTraceAt = 0;
const MODES = ['timeline', 'recommended', 'search', 'profile', 'ids'];
const CACHE_STATES = ['miss', 'payload_hit', 'ids_hit', 'bypass'];
const Stage = Object.freeze({
	middleware: 0,
	setup: 1,
	discovery: 2,
	candidate_retrieval: 3,
	hydration: 4,
	context: 5,
	extras: 6,
	cached_reactions: 7,
	serialization: 8,
	response: 9,
});
const STAGE_NAMES = Object.keys(Stage);
// Exclusive wall-clock phases partition each adapter invocation. Waits are
// separate overlapping promise-settlement times (including cache/shared waits
// and pool queueing): do not sum them or call them database execution time.
const RECOMMENDATION_PHASES = Object.freeze([
	'initial', 'affinity_flush', 'viewer_profile', 'candidate_windows',
	'relationship_evidence', 'author_exposure', 'metadata_wait', 'head_views', 'scoring',
]);
const RECOMMENDATION_WAITS = Object.freeze([
	'viewer_keyword', 'viewer_genre', 'viewer_follow', 'viewer_feedback', 'viewer_block', 'viewer_mute',
	'main_window', 'supplemental_channels', 'popularity', 'follow_channel', 'affinity_primary', 'affinity_probe', 'affinity_projection', 'affinity_legacy',
	'value_evidence', 'reactions', 'age', 'trust', 'like_weights', 'views', 'extended_follow',
]);
function roundTimings(names, timings) {
	return Object.fromEntries(names.map((name, index) => [name, Math.round(timings[index])]));
}
class RecommendationCandidateTrace {
	constructor(parent) {
		this.parent = parent;
		this.phase = 0;
		this.last = performance.now();
		this.used = false;
		this.phases = new Float64Array(RECOMMENDATION_PHASES.length);
		this.waits = new Float64Array(RECOMMENDATION_WAITS.length);
		this.waitCalls = new Uint32Array(RECOMMENDATION_WAITS.length);
	}
	step(name) {
		const index = RECOMMENDATION_PHASES.indexOf(name);
		if (!this.parent || index < 0) return;
		const now = performance.now();
		this.used = true;
		this.phases[this.phase] += now - this.last;
		this.phase = index;
		this.last = now;
	}
	observe(name, task) {
		const index = RECOMMENDATION_WAITS.indexOf(name);
		if (!this.parent || index < 0 || !task || typeof task.then !== 'function') return task;
		const started = performance.now();
		// Observe the existing promise, never wrap/change its result, and never
		// attribute a detached refresh or a settlement after this invocation.
		const settled = () => {
			if (this.parent) {
				this.waits[index] += performance.now() - started;
				this.waitCalls[index]++;
			}
		};
		task.then(settled, settled);
		return task;
	}
	finish() {
		const parent = this.parent;
		if (!parent) return;
		this.parent = null;
		if (!this.used) return; // adapters without instrumentation stay unchanged
		this.phases[this.phase] += performance.now() - this.last;
		parent.addRecommendationCandidate(this.phases, this.waits, this.waitCalls);
	}
}

class PostPageTrace {
	constructor(route, thresholdMs) {
		this.route = route;
		this.thresholdMs = thresholdMs;
		this.started = this.last = performance.now();
		this.current = Stage.middleware;
		this.elapsed = new Float64Array(STAGE_NAMES.length);
		this.mode = 'not_reached';
		this.tab = 'not_applicable';
		this.cache = 'not_reached';
		this.candidateRetrievals = 0;
	}

	begin(mode) {
		this.step(Stage.setup);
		this.mode = this.route === RELATED_ROUTE ? 'related' : MODES.includes(mode) ? mode : 'other';
	}

	setTab(tab) {
		if (this.mode === 'timeline') this.tab = TIMELINE_TABS.includes(tab) ? tab : 'other';
	}

	setCache(state) {
		if (CACHE_STATES.includes(state)) this.cache = state;
	}

	step(stage) {
		const now = performance.now();
		this.elapsed[this.current] += now - this.last;
		this.last = now;
		this.current = stage;
		if (stage === Stage.candidate_retrieval) this.candidateRetrievals++;
	}

	beginRecommendationCandidate() {
		return new RecommendationCandidateTrace(this);
	}

	addRecommendationCandidate(phases, waits, waitCalls) {
		const candidate = this.recommendationCandidate ||= {
			invocations: 0,
			phases: new Float64Array(RECOMMENDATION_PHASES.length),
			waits: new Float64Array(RECOMMENDATION_WAITS.length),
			waitCalls: new Uint32Array(RECOMMENDATION_WAITS.length),
		};
		candidate.invocations++;
		for (let i = 0; i < phases.length; i++) candidate.phases[i] += phases[i];
		for (let i = 0; i < waits.length; i++) {
			candidate.waits[i] += waits[i];
			candidate.waitCalls[i] += waitCalls[i];
		}
	}

	finish(status) {
		const now = performance.now();
		const total = now - this.started;
		if (total < this.thresholdMs) return null;
		if (this.route === RELATED_ROUTE) {
			if (now < nextRelatedTraceAt) return null;
			nextRelatedTraceAt = now + 10_000;
		}
		this.elapsed[this.current] += now - this.last;
		const stages = {};
		for (const [index, name] of STAGE_NAMES.entries()) {
			stages[name] = Math.round(this.elapsed[index]);
		}
		return {
			timestamp: new Date().toISOString(),
			route: this.route,
			status,
			mode: this.mode,
			tab: this.tab,
			cache: this.cache,
			total_ms: Math.round(total),
			candidate_retrievals: this.candidateRetrievals,
			stages_ms: stages,
			...(this.recommendationCandidate && {
				recommendation_candidate: {
					invocations: this.recommendationCandidate.invocations,
					phases_ms: roundTimings(RECOMMENDATION_PHASES, this.recommendationCandidate.phases),
					parallel_wait_ms: roundTimings(RECOMMENDATION_WAITS, this.recommendationCandidate.waits),
					parallel_wait_calls: roundTimings(RECOMMENDATION_WAITS, this.recommendationCandidate.waitCalls),
				},
			}),
		};
	}
}

// Only these fixed route labels are emitted. Never store query strings or identifiers.
function startPostPageTrace(req, thresholdMs) {
	if (!(thresholdMs > 0)) return null;
	const path = req.path;
	let route;
	if (req.method === 'GET' && /^\/posts\/page\/?$/i.test(path)) route = '/posts/page';
	else if (req.method === 'POST' && /^\/posts\/recommended\/head\/?$/i.test(path)) route = '/posts/recommended/head';
	else if (req.method === 'GET' && /^\/posts\/\d+\/related\/?$/i.test(path)) route = RELATED_ROUTE;
	else return null;
	const trace = new PostPageTrace(route, thresholdMs);
	req[TRACE] = trace;
	return trace;
}

function getPostPageTrace(req) {
	return req[TRACE];
}

// Candidate adapters may await their own caches or several queries. Measure their
// elapsed retrieval time, not presumed database execution time.
function traceCandidateRetriever(trace, retrieve) {
	if (!trace) return retrieve;
	return async (params) => {
		trace.step(Stage.candidate_retrieval);
		try {
			return await retrieve(params);
		} finally {
			trace.step(Stage.discovery);
		}
	};
}

module.exports = { Stage, startPostPageTrace, getPostPageTrace, traceCandidateRetriever };
