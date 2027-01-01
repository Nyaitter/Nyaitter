'use strict';

const path = require('node:path');
const { fork } = require('node:child_process');

const TOKENIZER_UNAVAILABLE = 'TOKENIZER_UNAVAILABLE';
function unavailable(message) {
  return Object.assign(new Error(message), { code: TOKENIZER_UNAVAILABLE, statusCode: 503 });
}

function workerEnvironment() {
  const result = {};
  // The local dictionary process does not need database/service credentials.
  for (const key of ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'TMP', 'TEMP', 'TMPDIR', 'NODE_PATH', 'LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH', 'LANG', 'LC_ALL', 'TZ']) {
    if (process.env[key] !== undefined) result[key] = process.env[key];
  }
  return result;
}

function createKeywordTokenizerWorker({ limits, idleMs, startupTimeoutMs = 30_000, jobTimeoutMs = 60_000,
  maxPendingJobs = 2000, maxPendingBytes = 16 * 1024 * 1024, restartBaseDelayMs = 1000, restartMaxDelayMs = 30_000,
  forkProcess = fork, workerPath = path.join(__dirname, 'PostKeywordTokenizerProcess.js'), logger = console } = {}) {
  let current = null;
  let stopped = false;
  let initializationFailed = false;
  let nextId = 0;
  let restartAfter = 0;
  let consecutiveFailures = 0;
  let pendingCount = 0;
  let pendingBytes = 0;
  let overloads = 0;

  function retryLater() {
    const delay = Math.min(restartMaxDelayMs, restartBaseDelayMs * 2 ** Math.min(consecutiveFailures++, 15));
    restartAfter = Date.now() + delay;
  }

  const ref = (record) => {
    record.child.ref();
    record.child.channel?.ref();
  };
  const unref = (record) => {
    record.child.unref();
    record.child.channel?.unref();
  };
  const clearIdle = (record) => {
    clearTimeout(record.idleTimer);
    record.idleTimer = null;
  };

  function memoryFields(value) {
    if (!value || typeof value !== 'object') return {};
    return Object.fromEntries(['rss', 'heapUsed', 'arrayBuffers', 'maxRss']
      .filter((key) => Number.isSafeInteger(value[key]) && value[key] >= 0)
      .map((key) => [key, value[key]]));
  }

  function diagnostic(record, event, extra = {}) {
    logger.info?.('[post-keywords] tokenizer lifecycle', {
      event, pid: record.child.pid, elapsedMs: Date.now() - record.startedAt,
      completed: record.completed, failed: record.failed, pendingCount, pendingBytes, overloads, ...extra,
    });
  }

  function retire(record, error = null, alreadyClosed = false, permanent = false) {
    if (record.stopping) return;
    const idle = !error && !stopped && record.ready && !record.active && !record.queue.length;
    record.stopping = true;
    record.reason = stopped ? 'shutdown' : idle ? 'idle' : record.ready ? 'runtime-error' : 'initialization-error';
    clearIdle(record);
    clearTimeout(record.startupTimer);
    clearTimeout(record.jobTimer);
    const rejection = error || unavailable('Tokenizer process stopped');
    if (!record.ready) {
      if (stopped) record.rejectReady(rejection);
      else if (permanent) {
        initializationFailed = true;
        logger.error('[post-keywords] tokenizer initialization failed');
        record.resolveReady(null);
      } else {
        retryLater();
        record.rejectReady(rejection);
      }
    } else if (error && !stopped) retryLater();
    record.failed += record.queue.length + (record.active ? 1 : 0);
    record.active?.reject(rejection);
    record.active = null;
    for (const job of record.queue.splice(0)) job.reject(rejection);
    if (!alreadyClosed) {
      // Keep a fresh worker from starting until this process has exited.
      const terminate = () => { try { record.child.kill('SIGTERM'); } catch (_) {} };
      if (idle && record.child.connected) {
        try { record.child.send({ type: 'retire' }, (sendError) => { if (sendError) terminate(); }); }
        catch (_) { terminate(); }
      } else terminate();
      record.killTimer = setTimeout(() => {
        try { record.child.kill('SIGKILL'); } catch (_) {}
      }, 2000);
      record.killTimer.unref?.();
    }
  }

  function scheduleIdle(record) {
    if (record.stopping || !record.ready || record.active || record.queue.length) return;
    clearIdle(record);
    record.idleTimer = setTimeout(() => retire(record), idleMs);
    record.idleTimer.unref?.();
    unref(record);
  }

  function pump(record) {
    if (!record.ready || record.stopping || record.active) return;
    const job = record.queue.shift();
    if (!job) return scheduleIdle(record);
    clearIdle(record);
    ref(record);
    record.active = job;
    record.jobTimer = setTimeout(() => retire(record, unavailable('Tokenizer request timed out')), jobTimeoutMs);
    try {
      record.child.send({ type: 'analyze', id: job.id, kind: job.kind, text: job.text }, (error) => {
        if (error && record.active === job) retire(record, unavailable('Tokenizer process unavailable'));
      });
    } catch (_) {
      retire(record, unavailable('Tokenizer process unavailable'));
    }
  }

  function start() {
    let child;
    try {
      child = forkProcess(workerPath, [], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        execArgv: [],
        env: workerEnvironment(),
        serialization: 'advanced',
      });
    } catch (_) {
      retryLater();
      logger.warn?.('[post-keywords] tokenizer process spawn failed');
      throw unavailable('Tokenizer process unavailable');
    }
    const ready = Promise.withResolvers();
    const exited = Promise.withResolvers();
    const record = { child, ready: false, stopping: false, readyPromise: ready.promise, resolveReady: ready.resolve, rejectReady: ready.reject,
      exited: exited.promise, active: null, queue: [], idleTimer: null, startupTimer: null, jobTimer: null, killTimer: null,
      startedAt: Date.now(), completed: 0, failed: 0, lastMemory: {}, memoryStage: null, reason: null };
    current = record;
    ref(record);
    child.on('message', (message) => {
      if (!message || typeof message !== 'object') return;
      if (record.stopping) {
        if (record.reason === 'idle' && message.type === 'stopped') {
          record.lastMemory = memoryFields(message.memory);
          record.memoryStage = 'before-exit';
        }
        return;
      }
      if (!record.ready) {
        if (message.type !== 'ready') {
          if (message.type === 'init-error') retire(record, unavailable('Tokenizer initialization failed'), false, message.permanent === true);
          return;
        }
        clearTimeout(record.startupTimer);
        record.ready = true;
        record.lastMemory = memoryFields(message.memory);
        record.memoryStage = 'ready';
        diagnostic(record, 'ready', { memory: record.lastMemory });
        ready.resolve(record);
        scheduleIdle(record);
        return;
      }
      const job = record.active;
      if (!job || message.id !== job.id) return;
      const validResult = message.type === 'result' && (job.kind === 'combined'
        ? message.result && ['words', 'tags', 'combined'].every((key) => Array.isArray(message.result[key]))
        : Array.isArray(message.result));
      if (!validResult && message.type !== 'job-error') return retire(record, unavailable('Invalid tokenizer response'));
      clearTimeout(record.jobTimer);
      record.active = null;
      if (validResult) {
        record.completed++;
        consecutiveFailures = 0;
        restartAfter = 0;
        job.resolve(message.result);
      } else {
        record.failed++;
        job.reject(new Error('Tokenizer extraction failed'));
      }
      pump(record);
    });
    child.on('error', () => retire(record, unavailable('Tokenizer process unavailable')));
    child.on('disconnect', () => retire(record, unavailable('Tokenizer process disconnected')));
    const finishExit = () => {
      if (record.exitedAlready) return;
      record.exitedAlready = true;
      if (!record.stopping) retire(record, unavailable('Tokenizer process exited'), true);
      clearTimeout(record.killTimer);
      diagnostic(record, 'exit', { reason: record.reason, memoryStage: record.memoryStage, memory: record.lastMemory });
      if (current === record) current = null;
      exited.resolve();
    };
    // Actual OS exit releases the dictionary. IPC can disappear without a
    // subsequent close event; failed spawn can emit close without exit.
    child.once('exit', finishExit);
    child.once('close', finishExit);
    record.startupTimer = setTimeout(() => retire(record, unavailable('Tokenizer initialization timed out')), startupTimeoutMs);
    try {
      child.send({ type: 'initialize', limits }, (error) => {
        if (error && !record.ready) retire(record, unavailable('Tokenizer process unavailable'));
      });
    } catch (_) {
      retire(record, unavailable('Tokenizer process unavailable'));
    }
    return record;
  }

  async function acquire() {
    if (stopped) throw unavailable('Tokenizer process stopped');
    if (initializationFailed) return null;
    if (current?.stopping) {
      ref(current);
      await current.exited;
      return acquire();
    }
    if (!current && restartAfter > Date.now()) throw unavailable('Tokenizer process temporarily unavailable');
    const record = current || start();
    if (!record) return null;
    const ready = await record.readyPromise;
    if (ready?.stopping && !initializationFailed && !stopped) return acquire();
    return ready;
  }

  return {
    isReady: () => Boolean(current?.ready && !current.stopping),
    hasInitializationFailed: () => initializationFailed,
    async warmUp() {
      try {
        const record = await acquire();
        if (record) scheduleIdle(record);
        return Boolean(record);
      } catch (error) {
        if (error.code !== TOKENIZER_UNAVAILABLE) throw error;
        return false;
      }
    },
    async analyze(kind, text) {
      const bytes = Buffer.byteLength(text);
      // Bound queued work before waiting for a dictionary. One active input is
      // still allowed regardless of size; this is not a post-content limit.
      if (pendingCount >= maxPendingJobs || (pendingCount && pendingBytes + bytes > maxPendingBytes)) {
        overloads++;
        throw unavailable('Tokenizer queue is full');
      }
      pendingCount++;
      pendingBytes += bytes;
      try {
        const record = await acquire();
        if (!record) return null;
        if (record.stopping) throw unavailable('Tokenizer process unavailable');
        return await new Promise((resolve, reject) => {
          record.queue.push({ id: ++nextId, kind, text, resolve, reject });
          pump(record);
        });
      } finally {
        pendingCount--;
        pendingBytes -= bytes;
      }
    },
    stop() {
      stopped = true;
      const record = current;
      if (!record) return Promise.resolve();
      ref(record);
      retire(record);
      return record.exited;
    },
  };
}

module.exports = { createKeywordTokenizerWorker, TOKENIZER_UNAVAILABLE };
