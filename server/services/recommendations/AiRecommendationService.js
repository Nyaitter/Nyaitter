'use strict';

const { readValueEvidence } = require('../../utils/recommendationValue');
const config = require('../../config');
const { getAiService } = require('../ai/AiService');
const RecommendationRuntime = require('./RecommendationRuntime');
const { eligible, revision, localSignals, parseFeatures, system } = require('./PostAnalysis');
const { authorId, rank, localFeature } = require('./RecommendationRanker');

const services = new WeakMap();
const maxOutputTokens = 1024;

function withDeadline(work, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'AI_TIMEOUT' })), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

class AiRecommendationService {
  constructor(db, { settings = config.aiRecommendations, ai, now = Date.now } = {}) {
    this.db = db;
    this.settings = settings;
    this.ai = ai;
    this.now = now;
    this.runtime = new RecommendationRuntime(settings, db.pool, now);
    this.cache = new Map();
    this.pending = new Map();
    this.active = new Set();
    this.running = 0;
    this.metrics = { lookups: 0, hits: 0, features: 0, ranked: 0, shadow: 0, failures: 0, fallback: {}, shadowFallback: {} };
  }

  readPosts(ids, consume, lock = false) {
    return this.db.withRecommendationPosts(ids, consume, {
      lock, generation: JSON.stringify([1, this.settings.provider, this.settings.model]),
    });
  }

  get configured() {
    return this.settings.enabled || this.settings.shadow;
  }

  get ready() {
    return this.configured && !this.settings.errors.length && typeof this.db.withRecommendationPosts === 'function';
  }

  invalidate(id) {
    this.cache.delete(Number(id));
    this.pending.delete(Number(id));
  }

  enqueue(postId, { priority = false, expected, attempt = 0, after = 0 } = {}) {
    const id = Number(postId);
    if (!this.ready || !Number.isSafeInteger(id) || id <= 0 || this.active.has(id)) return;
    if (priority) this.pending.delete(id);
    if (this.pending.has(id)) return;
    if (this.pending.size >= this.settings.maxPendingJobs) {
      if (!priority) return;
      const evict = [...this.pending].find(([, job]) => !job.priority);
      if (!evict) return;
      this.pending.delete(evict[0]);
    }
    this.pending.set(id, { id, priority, expected, attempt, after, since: this.now() });
    this.schedule(10);
  }

  schedule(delay) {
    if (this.running >= this.settings.maxConcurrent || !this.pending.size) return;
    const at = this.now() + delay;
    if (this.timer && at >= this.nextDrain) return;
    clearTimeout(this.timer);
    this.nextDrain = at;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.drain();
    }, delay);
    this.timer.unref();
  }

  async drain() {
    if (!this.ready || this.running >= this.settings.maxConcurrent || !this.pending.size) return;
    const now = this.now();
    const available = [...this.pending.values()].filter(job => job.after <= now)
      .sort((a, b) => Number(b.priority) - Number(a.priority));
    const jobs = available[0]?.attempt ? available.slice(0, 1) : available.slice(0, this.settings.batchSize);
    if (!jobs.length) {
      this.schedule(Math.max(10, Math.min(...[...this.pending.values()].map(job => job.after - now))));
      return;
    }
    for (const job of jobs) {
      this.pending.delete(job.id);
      this.active.add(job.id);
    }
    this.running++;
    this.schedule(10);
    let retry = false;
    try {
      retry = await this.analyze(jobs);
    } catch {
      this.metrics.failures++;
    } finally {
      this.running--;
      for (const job of jobs) {
        this.active.delete(job.id);
        if (retry?.deferMs) {
          this.enqueue(job.id, { ...job, after: this.now() + retry.deferMs });
        } else if (retry && job.attempt < 2) {
          this.enqueue(job.id, {
            ...job, attempt: job.attempt + 1, after: this.now() + 1000 * 2 ** job.attempt + Math.random() * 250,
          });
        }
      }
      this.schedule(10);
    }
  }

  cacheEntry(id, expected, stored) {
    if (stored?.revision === expected) {
      const feature = stored.feature;
      return { feature: feature && { ...feature, vector: new Map(feature.vector) } };
    }
    const entry = this.cache.get(id);
    if (!entry || entry.expires <= this.now() || entry.revision !== expected) return null;
    return entry;
  }

  store(id, expected, feature) {
    this.cache.delete(id);
    if (this.cache.size >= this.settings.cacheSize) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(id, { revision: expected, feature, expires: this.now() + this.settings.cacheTtlMs });
  }

  async analyze(jobs) {
    const byId = new Map(jobs.map(job => [job.id, job]));
    const prepare = rows => rows.flatMap(({ post, author, stored }) => {
      if (!eligible(post, author)) return [];
      const id = Number(post.id);
      const expected = revision(post);
      const job = byId.get(id);
      if (!job || (job.expected && job.expected !== expected) || this.cacheEntry(id, expected, stored)) return [];
      const hints = localSignals(post);
      if (!hints.topics.length && !hints.genres.length) {
        this.store(id, expected, null);
        return [];
      }
      return [{ id, expected, hints }];
    });
    const prepared = await this.readPosts([...byId.keys()], prepare);
    if (!prepared.length) return false;
    const inputsFor = rows => rows.map(({ hints }, index) => ({ index, ...hints }));
    const inputTokens = Buffer.byteLength(system + JSON.stringify(inputsFor(prepared))) + 128;
    const { lease, blocked, retryMs } = await this.runtime.reserve(inputTokens, maxOutputTokens);
    if (blocked) return retryMs ? { deferMs: retryMs } : false;
    let sent = false;
    let response;
    let error;
    let completed;
    try {
      const expectedById = new Map(prepared.map(entry => [entry.id, entry.expected]));
      completed = await this.readPosts([...expectedById.keys()], async (rows, persist) => {
        const current = prepare(rows).filter(entry => expectedById.get(entry.id) === entry.expected);
        if (!current.length || this.now() >= lease.until - this.settings.timeoutMs) return [];
        const inputs = inputsFor(current);
        sent = true;
        response = await withDeadline((this.ai || getAiService()).generate({
          provider: this.settings.provider, model: this.settings.model, singleAttempt: true,
          system, text: JSON.stringify(inputs), maxOutputTokens, timeoutMs: this.settings.timeoutMs,
        }), this.settings.timeoutMs);
        const features = parseFeatures(response, inputs);
        const entries = current.map((entry, index) => ({ ...entry, feature: features[index] }));
        if (persist) await persist(entries.map(({ id, expected, feature }) => ({
          id, revision: expected, feature: feature && { ...feature, vector: [...feature.vector] },
        })), this.settings.cacheTtlMs, this.settings.cacheSize);
        return entries;
      }, true);
      if (!this.db.pool) {
        for (const { id, expected, feature } of completed) this.store(id, expected, feature);
      }
    } catch (failure) {
      error = failure;
      this.metrics.failures++;
    } finally {
      await this.runtime.finish(lease, { sent, usage: response?.usage, error });
    }
    return Boolean(error && ![401, 403, 404, 429].includes(error.statusCode));
  }

  fallback(page, reason) {
    const counts = this.settings.enabled ? this.metrics.fallback : this.metrics.shadowFallback;
    counts[reason] = (counts[reason] || 0) + 1;
    return page;
  }

  async rerank(page, viewerId, recommendationHead = null) {
    if (!this.configured) return page;
    if (!this.ready) return this.fallback(page, 'configuration');
    try {
      const result = await withDeadline(this.rankPage(page, viewerId, recommendationHead), 100);
      if (typeof result === 'string') return this.fallback(page, result);
      if (this.settings.shadow) {
        this.metrics.shadow++;
        return page;
      }
      this.metrics.ranked++;
      return result;
    } catch (error) {
      return this.fallback(page, error.code === 'AI_TIMEOUT' ? 'deadline' : 'unavailable');
    }
  }

  async rankPage(page, viewerId, recommendationHead = null) {
    const posts = page.posts || [];
    if (!posts.length) return 'empty';
    const features = new Map();
    let hits = 0;
    let analyzed = 0;
    const candidateRevisions = new Map(posts.filter(post => typeof post.content === 'string')
      .map(post => [Number(post.id), revision(post)]));
    const rows = await this.readPosts(posts.map(post => Number(post.id)), rows => rows);
    for (const { post, author, stored } of rows) {
      if (!post) continue;
      const id = Number(post.id);
      if (!eligible(post, author)) {
        this.invalidate(id);
        continue;
      }
      const expected = revision(post);
      const entry = this.cacheEntry(id, expected, stored);
      if (candidateRevisions.get(id) !== expected) continue;
      if (entry) hits++;
      if (entry?.feature) {
        analyzed++;
        features.set(id, entry.feature);
      } else {
        features.set(id, localFeature(post));
        if (!entry) this.enqueue(id, { expected });
      }
    }
    this.metrics.lookups += posts.length;
    this.metrics.hits += hits;
    this.metrics.features += analyzed;
    if (analyzed / posts.length < 0.3) return 'coverage';
    const status = await this.runtime.status();
    if (status.blocked) return status.blocked;
    const authors = [...new Set(posts.map(authorId))];
    const [profile, trust, valueEvidence] = await Promise.all([
      viewerId == null ? {} : this.db.getUserRecommendationProfile(viewerId, { extendedCandidateIds: authors }),
      this.db.getReputationProfiles(authors),
      readValueEvidence(this.db, posts),
    ]);
    const negative = new Set((profile.dislikedPostIds || []).slice(0, 40).map(Number));
    const historyIds = [...new Set([...(profile.reacted || []).slice(0, 60).map(Number), ...negative])]
      .filter(id => this.db.pool || this.cache.has(id));
    const excluded = new Set([...(profile.mutedAuthors || []), ...(profile.blockedAuthors || [])]);
    const observations = historyIds.length ? await this.readPosts(historyIds, rows =>
      rows.flatMap(({ post, author, stored }) => {
        if (!eligible(post, author) || excluded.has(authorId(post))) return [];
        const feature = this.cacheEntry(Number(post.id), revision(post), stored)?.feature;
        return feature ? [{ vector: feature.vector, weight: negative.has(Number(post.id)) ? -6 : 1 }] : [];
      })) : [];
    const ranked = rank(posts, features, profile, trust, this.now(), observations, recommendationHead, valueEvidence, viewerId);
    return {
      ...page, posts: ranked.map(entry => entry.post), ids: ranked.map(entry => Number(entry.post.id)),
      recommendationReasons: new Map(ranked.map(entry => [Number(entry.post.id), entry.reasons])),
    };
  }

  async status() {
    const { enabled, shadow, provider, model, errors } = this.settings;
    let runtime = null;
    if (this.ready) {
      try {
        runtime = await withDeadline(this.runtime.status({ includeCacheCount: true }), 500);
      } catch {
        runtime = { blocked: 'unavailable' };
      }
    }
    const effectiveMode = runtime && !runtime.blocked ? (shadow ? 'shadow' : 'ai') : 'rules';
    const count = this.metrics.ranked + Object.values(this.metrics.fallback).reduce((sum, value) => sum + value, 0);
    return {
      mode: enabled ? 'ai' : shadow ? 'shadow' : 'off', effectiveMode,
      provider: this.ready ? provider : null, model: this.ready ? model : null, errors,
      pendingJobs: this.pending.size,
      oldestWaitMs: Math.max(0, ...[...this.pending.values()].map(job => this.now() - job.since)),
      cachedPosts: this.db.pool ? runtime?.cachedPosts ?? 0 : this.cache.size,
      cacheHitRate: this.metrics.hits / (this.metrics.lookups || 1),
      coverage: this.metrics.features / (this.metrics.lookups || 1),
      fallbackRates: Object.fromEntries(Object.entries(this.metrics.fallback).map(([key, value]) => [key, value / (count || 1)])),
      metrics: this.metrics, runtime,
    };
  }
}

function getRecommendationService(db) {
  if (!services.has(db)) services.set(db, new AiRecommendationService(db));
  return services.get(db);
}

module.exports = { AiRecommendationService, getRecommendationService };
