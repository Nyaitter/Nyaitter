'use strict';

const { readResponseJson } = require('../utils/boundedResponse');
const timeline = require('../utils/TimelineCacheManager');

const GITHUB_API = 'https://api.github.com';
// オリジナルの公開リポジトリを固定する。移譲や同名での再作成を引き継がない。
const REPOSITORIES = Object.freeze({
  'Nyaitter/Nyaitter': 1334214526,
  'Nyaitter/Client': 1335740507,
  'Nyaitter/Nyaitter.js': 1342072275,
  'Nyaitter/Nyaitter-CLI': 1346578779,
  'Nyaitter/NyaitterIME': 1408271037,
  'Nyaitter/NditorServer': 1413029656,
  'Nyaitter/NyaitterUI': 1426781979,
  'Nyaitter/NyaitterHuman': 1449478802,
  'Nyaitter/NAP': 1455454107,
  'Nyaitter/NeConnect-Bridge': 1459774284,
  'Nyaitter/NyarkDown': 1478822713,
});
const REPOSITORY_SELECTION = Object.keys(REPOSITORIES).map(repo => `repo:${repo}`).join(' ');
const BADGE_ID = 'role:contributor';
const AUTH_RECHECK_MS = 12 * 60 * 60_000;
const FAILED_RECHECK_MS = 10 * 60_000;
const MANUAL_RECHECK_MS = 5 * 60_000;
const SNAPSHOT_EXPIRY_MS = 7 * 24 * 60 * 60_000;
const ACTOR_PATTERN = /^[1-9]\d{0,19}$/;
const attached = new WeakSet();

function enabled(config) {
  const { contributorBadge, clientId, clientSecret, redirectUri } = config?.auth?.methods?.github || {};
  if (!(contributorBadge && clientId && clientSecret && redirectUri)) return false;
  try {
    const url = new URL(redirectUri);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash
      && url.searchParams.get('oauth') === 'github';
  } catch (_) {
    return false;
  }
}

async function github(path, fetcher) {
  const result = await fetcher(GITHUB_API + path, {
    redirect: 'error',
    signal: AbortSignal.timeout(3500),
    headers: {
      'User-Agent': 'Nyaitter-Contributor-Badge',
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (result.status === 404) return null;
  if (!result.ok) throw new Error('GitHub contribution data is unavailable');
  return readResponseJson(result, 524_288);
}

async function verifyContribution(actor, fetcher = globalThis.fetch) {
  if (typeof actor !== 'string' || !ACTOR_PATTERN.test(actor)) return false;
  const identity = await github(`/user/${actor}`, fetcher);
  if (!identity) return false;
  if (String(identity.id) !== actor || identity.type !== 'User') return false;
  if (typeof identity.login !== 'string' || !/^[a-zA-Z0-9-]{1,39}$/.test(identity.login)) {
    throw new Error('GitHub returned an invalid username');
  }

  const q = `is:pr is:merged author:${identity.login} ${REPOSITORY_SELECTION}`;
  const search = await github('/search/issues?' + new URLSearchParams({ q, per_page: '20' }), fetcher);
  if (!Array.isArray(search?.items) || search.incomplete_results !== false || !Number.isSafeInteger(search.total_count)) {
    throw new Error('GitHub search returned an incomplete result');
  }
  const item = search.items.find(row => {
    const repo = String(row?.repository_url || '').slice((GITHUB_API + '/repos/').length);
    return row.repository_url === GITHUB_API + '/repos/' + repo && Object.hasOwn(REPOSITORIES, repo)
      && String(row.user?.id) === actor && Number.isSafeInteger(row.number) && row.number > 0 && row.pull_request;
  });
  if (!item) {
    if (search.total_count > search.items.length || search.items.length > 0) {
      throw new Error('GitHub search has results that could not be verified');
    }
    return false;
  }

  const repo = item.repository_url.slice((GITHUB_API + '/repos/').length);
  const pull = await github(`/repos/${repo}/pulls/${item.number}`, fetcher);
  if (!pull) throw new Error('GitHub could not provide the merged pull request');
  return String(pull.user?.id) === actor && pull.merged === true
    && pull.base?.repo?.id === REPOSITORIES[repo] && pull.base.repo.private === false
    && pull.base.repo.fork === false && pull.base.repo.full_name === repo;
}

function attachKnownContributor(user, eligible) {
  if (!user || typeof user !== 'object') return;
  if (eligible) attached.add(user);
  else attached.delete(user);
}

async function attachContributorBadges(db, users, config, now = Date.now()) {
  if (!enabled(config) || typeof db.getGithubContributorFlags !== 'function') return;
  const ids = [...new Set(users.filter(Boolean).map(u => Number(u.id)).filter(id => Number.isSafeInteger(id) && id > 0))];
  if (!ids.length) return;
  const flags = new Set(await db.getGithubContributorFlags(ids, now - SNAPSHOT_EXPIRY_MS));
  for (const user of users) attachKnownContributor(user, flags.has(Number(user?.id)));
}

function statusFromRows(rows, now) {
  return {
    enabled: true,
    linked: rows.length > 0,
    eligible: rows.some(row => row.eligible === true && Number(row.checkedAt) > now - SNAPSHOT_EXPIRY_MS),
    stale: rows.some(row => Number(row.checkedAt) <= now - AUTH_RECHECK_MS || !row.checkedAt),
  };
}

function createContributorBadgeService({ config, now = Date.now, verify = verifyContribution, invalidate = id => timeline.invalidateAuthorPayloads(id) } = {}) {
  let active = null;
  let nextRequestAt = 0;

  async function check(db, targetId, actorId, { manual = false } = {}) {
    if (active) return active;
    if (nextRequestAt > now()) return;
    const checkedAt = now();
    // 一回の照合で最大三リクエスト。公開API用に十分余裕を持たせる。
    nextRequestAt = checkedAt + 4 * 60_000;
    active = (async () => {
      const lease = await db.claimGithubContributorCheck(actorId, checkedAt,
        checkedAt - (manual ? MANUAL_RECHECK_MS : AUTH_RECHECK_MS), checkedAt + FAILED_RECHECK_MS);
      if (!lease) {
        nextRequestAt = 0;
        return;
      }
      let eligible;
      try {
        eligible = await verify(actorId);
      } catch (error) {
        // API 障害・部分応答では「対象外」を記録しない。最後に確認できた結果を利用する。
        console.warn('[contributor-badge] GitHub contribution check unavailable:', error.name);
        return;
      }
      await db.finishGithubContributorCheck(actorId, lease, eligible, now());
      invalidate?.(targetId);
    })().finally(() => { active = null; });
    return active;
  }

  async function getStatus(db, userId, { refresh = false, manual = false } = {}) {
    if (!enabled(config)) return { enabled: false, linked: false, eligible: false, stale: false };
    const rows = await db.getGithubContributorLinks(userId);
    const state = statusFromRows(rows, now());
    if (!refresh || !state.linked) return state;
    const minCheckAge = manual ? MANUAL_RECHECK_MS : AUTH_RECHECK_MS;
    const next = rows.filter(row => ACTOR_PATTERN.test(row.actorId) && Number(row.retryAfter || 0) <= now())
      .filter(row => !row.checkedAt || Number(row.checkedAt) <= now() - minCheckAge)
      .sort((a, b) => Number(a.checkedAt || 0) - Number(b.checkedAt || 0))[0];
    if (next) await check(db, userId, next.actorId, { manual });
    const result = statusFromRows(await db.getGithubContributorLinks(userId), now());
    if (result.stale && nextRequestAt > now()) result.retry_after = Math.ceil((nextRequestAt - now()) / 1000);
    return result;
  }

  async function checkNext(db) {
    if (!enabled(config) || active || nextRequestAt > now()) return;
    const candidate = await db.getDueGithubContributor(now() - AUTH_RECHECK_MS, now());
    if (candidate && ACTOR_PATTERN.test(candidate.actorId)) await check(db, candidate.userId, candidate.actorId);
  }

  return { getStatus, checkNext, isEnabled: () => enabled(config) };
}

module.exports = { BADGE_ID, enabled, verifyContribution, attachContributorBadges, createContributorBadgeService, hasContributor: user => attached.has(user) };
