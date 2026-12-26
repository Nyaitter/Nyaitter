#!/usr/bin/env node
'use strict';

// 親和度（キーワード・ジャンル）を現在の投稿・反応から再導出する運用スクリプト。
// 使い方: node server/recompute-affinities.js [--dry-run]
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const { createDatabaseAdapter } = require('./adapters');

(async () => {
	const dryRun = process.argv.includes('--dry-run');
	const dbAdapter = createDatabaseAdapter();
	if (typeof dbAdapter.connect === 'function') await dbAdapter.connect();
	if (typeof dbAdapter.recomputeUserAffinities !== 'function') {
		console.error('[affinity] recomputeUserAffinities is not available for this adapter');
		process.exit(1);
	}
	const summary = await dbAdapter.recomputeUserAffinities({ dryRun });
	console.log(JSON.stringify(summary, null, 2));
	process.exit(0);
})().catch((error) => {
	console.error('[affinity] recompute failed:', error);
	process.exit(1);
});
