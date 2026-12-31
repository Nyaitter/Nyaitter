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
