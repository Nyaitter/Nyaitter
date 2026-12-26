'use strict';

const { randomUUID } = require('node:crypto');

const minute = 60000;
const day = 86400000;

class RecommendationRuntime {
  constructor(settings, pool, now) {
    this.settings = settings;
    this.pool = pool;
    this.now = now;
    this.memory = {};
  }

  async update(change) {
    if (!this.pool) return change(this.memory, this.now());
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '500ms'");
      const { rows: [row] } = await client.query(
        'SELECT state, clock_timestamp() AS now FROM ai_recommendation_runtime WHERE id FOR UPDATE',
      );
      const result = change(row.state, +row.now);
      await client.query('UPDATE ai_recommendation_runtime SET state = $1 WHERE id', [row.state]);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  normalize(state, now) {
    const date = Math.floor(now / day);
    if (state.date !== date) Object.assign(state, { date, tokens: 0, cost: 0, exhausted: false });
    state.requests = (state.requests || []).filter(time => time > now - minute);
    state.leases = (state.leases || []).filter(lease => lease.until > now);
    const key = JSON.stringify([this.settings.provider, this.settings.model]);
    if (key !== state.circuitKey) Object.assign(state, { circuitKey: key, circuit: {} });
    state.circuit.failures = (state.circuit.failures || []).filter(entry => entry.time > now - minute);
  }

  blocked(state, now) {
    const circuit = state.circuit;
    if (circuit.halted || circuit.until > now || (circuit.trial && state.leases.some(lease => lease.id === circuit.trial))) {
      return 'breaker';
    }
    if (state.exhausted || state.tokens >= this.settings.dailyTokens || state.cost >= this.settings.dailyBudgetMicroUsd) {
      return 'budget';
    }
    return null;
  }

  reserve(input, output) {
    const cost = this.estimate(input, output);
    return this.update((state, now) => {
      this.normalize(state, now);
      const blocked = this.blocked(state, now);
      if (blocked) return { blocked };
      if (state.requests.length >= this.settings.requestsPerMinute) {
        return { blocked: 'rate_limit', retryMs: Math.max(1, state.requests[0] + minute - now) };
      }
      if (state.leases.length >= this.settings.maxConcurrent) {
        return { blocked: 'rate_limit', retryMs: 1000 };
      }
      if (state.tokens + input + output > this.settings.dailyTokens ||
        state.cost + cost > this.settings.dailyBudgetMicroUsd) {
        state.exhausted = true;
        return { blocked: 'budget' };
      }
      const lease = { id: randomUUID(), until: now + this.settings.timeoutMs + 5000,
        date: state.date, time: now, tokens: input + output, cost };
      state.requests.push(now);
      state.leases.push(lease);
      state.tokens += lease.tokens;
      state.cost += cost;
      if (state.circuit.until) state.circuit.trial = lease.id;
      return { lease };
    });
  }

  estimate(input, output) {
    return Math.ceil((input * this.settings.inputPrice + output * this.settings.outputPrice) / 1000000);
  }

  finish(lease, { sent, usage, error }) {
    return this.update((state, now) => {
      this.normalize(state, now);
      if (!state.leases.some(entry => entry.id === lease.id)) return;
      state.leases = state.leases.filter(entry => entry.id !== lease.id);
      if (!sent) {
        const index = state.requests.indexOf(lease.time);
        if (index >= 0) state.requests.splice(index, 1);
      }
      if (state.date === lease.date) {
        if (!sent) {
          state.tokens -= lease.tokens;
          state.cost -= lease.cost;
        } else if ([usage?.prompt_tokens, usage?.completion_tokens].every(
          value => Number.isSafeInteger(value) && value >= 0 && value <= 1e9,
        )) {
          state.tokens += usage.prompt_tokens + usage.completion_tokens - lease.tokens;
          state.cost += this.estimate(usage.prompt_tokens, usage.completion_tokens) - lease.cost;
          if (state.tokens >= this.settings.dailyTokens || state.cost >= this.settings.dailyBudgetMicroUsd) state.exhausted = true;
        }
      }
      const circuit = state.circuit;
      const trial = circuit.trial === lease.id;
      if (trial) delete circuit.trial;
      if (!sent) return;
      circuit.failures.push({ time: now, failed: Boolean(error) });
      if (!error) {
        circuit.consecutive = 0;
        if (trial) state.circuit = { failures: [] };
        return;
      }
      circuit.consecutive = (circuit.consecutive || 0) + 1;
      if ([401, 403, 404].includes(error.statusCode) || error.code === 'AI_MODEL_UNAVAILABLE') circuit.halted = true;
      if (trial || error.statusCode === 429 || circuit.consecutive >= 5 ||
        (circuit.failures.length >= 10 && circuit.failures.filter(entry => entry.failed).length * 2 >= circuit.failures.length)) {
        const delay = trial ? Math.min((circuit.delay || minute) * 2, 900000) : minute;
        circuit.delay = delay;
        circuit.until = Math.max(circuit.until || 0, now + Math.max(delay, error.retryAfterMs || 0));
      }
    });
  }

  async status({ includeCacheCount = false } = {}) {
    const row = this.pool ? (await this.pool.query(
      `SELECT state, clock_timestamp() AS now
        ${includeCacheCount ? ', (SELECT count(*)::int FROM post_recommendation_features WHERE expires_at > now()) AS cached_posts' : ''}
        FROM ai_recommendation_runtime WHERE id`,
    )).rows[0] : { state: structuredClone(this.memory), now: this.now() };
    const now = +row.now;
    const state = row.state;
    this.normalize(state, now);
    const circuit = state.circuit;
    return {
      blocked: this.blocked(state, now),
      circuit: circuit.halted ? 'halted' : circuit.until > now ? 'open' : circuit.until ? 'half_open' : 'closed',
      tokens: state.tokens,
      estimatedCostMicroUsd: state.cost,
      requestsLastMinute: state.requests.length,
      inFlight: state.leases.length,
      ...(this.pool && { cachedPosts: row.cached_posts }),
    };
  }
}

module.exports = RecommendationRuntime;
