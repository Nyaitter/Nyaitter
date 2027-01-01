'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fork } = require('node:child_process');
const { once, EventEmitter } = require('node:events');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const { readDictionaryArrayBuffer } = require('./KuromojiDictionaryLoader');
const { createKeywordTokenizerWorker, TOKENIZER_UNAVAILABLE } = require('./PostKeywordTokenizerWorker');

const limits = { maxPostTags: 10, maxCandidateLength: 48 };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const isUnavailable = error => error.code === TOKENIZER_UNAVAILABLE && error.statusCode === 503;
const logger = { info() {}, error() {}, warn() {} };

async function withTimeout(promise, ms = 10_000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Test timed out')), ms); })]);
  } finally { clearTimeout(timer); }
}

function observedFork(children, filenameForCall = file => file, argsForCall = () => []) {
  return (file, args, opts) => {
    const i = children.length;
    const child = fork(filenameForCall(file, i), argsForCall(i), opts);
    children.push({ child, closed: once(child, 'exit') });
    return child;
  };
}

async function fixtureProcess(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'keyword-worker-fixture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'worker.js');
  await writeFile(file, `
    const mode=process.argv[2];
    process.on('disconnect',()=>process.exit(0));
    process.on('message',m=>{
      if(m.type==='initialize'){
        if(mode==='silent-init')return;
        if(mode==='permanent'||mode==='transient')return process.send({type:'init-error',permanent:mode==='permanent'});
        return process.send({type:'ready'});
      }
      if(m.type==='retire')return process.send({type:'stopped'},()=>process.exit(0));
      if(m.type!=='analyze')return;
      if(mode==='crash')return process.exit(1);
      if(mode==='hold'){process.send({type:'job-started'});return;}
      process.send({type:'result',id:m.id,result:[m.text]});
    });
  `);
  return file;
}

test('streamed dictionary buffers match the original gzip bytes; corruption and invalid size reject', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'keyword-dict-fixture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sample.gz');
  const bytes = Buffer.from(Array.from({ length: 200_000 }, (_, index) => index % 256));
  const gzip = gzipSync(bytes);
  await writeFile(file, gzip);
  assert.deepEqual(Buffer.from(await readDictionaryArrayBuffer(file)), bytes);
  const invalid = Buffer.from(gzip);
  invalid[invalid.length - 8] ^= 1; // CRC
  await writeFile(file, invalid);
  await assert.rejects(readDictionaryArrayBuffer(file));
  const oversized = Buffer.from(gzip);
  oversized.writeUInt32LE(128 * 1024 * 1024 + 1, oversized.length - 4);
  await writeFile(file, oversized);
  await assert.rejects(readDictionaryArrayBuffer(file), /dictionary length/);
  await writeFile(file, gzip.subarray(0, 8));
  await assert.rejects(readDictionaryArrayBuffer(file), /Truncated/);
});

test('actual tokenizer reuses one process across concurrent callers, exact results and idle child exit across two cycles', async t => {
  const children = [], diagnostics = [];
  const worker = createKeywordTokenizerWorker({ limits, idleMs: 150, forkProcess: observedFork(children),
    logger: { ...logger, info(_label, fields) { diagnostics.push(fields); } } });
  t.after(() => worker.stop());
  const content = '機械学習モデルの学習記録と豚骨スープのラーメン';
  const expected = { words: ['ラーメン'], tags: ['機械学習モデル', '豚骨スープ', '学習記録', '学習モデル', '機械学習'],
    combined: ['機械学習モデル', '豚骨スープ', '学習記録', 'ラーメン', '学習モデル', '機械学習'] };
  let prior;
  for (let cycle = 0; cycle < 2; cycle++) {
    const results = await Promise.all([worker.analyze('combined', content), worker.analyze('words', content),
      worker.analyze('tags', content), worker.analyze('combined', '水やり・猫飼い・ラーメン屋')]);
    assert.deepEqual(results, [expected, expected.words, expected.tags, {
      words: [], tags: ['ラーメン屋', '水やり', '猫飼い'], combined: ['ラーメン屋', '水やり', '猫飼い'],
    }]);
    assert.equal(children.length, cycle + 1, 'concurrent requests reuse one child');
    if (prior) assert.notEqual(children[cycle].child.pid, prior);
    prior = children[cycle].child.pid;
    assert.equal(worker.isReady(), true);
    await withTimeout(children[cycle].closed);
    assert.equal(children[cycle].child.exitCode, 0);
    assert.equal(worker.isReady(), false);
  }
  assert.equal(diagnostics.filter(d => d.event === 'ready').length, 2);
  const exits = diagnostics.filter(d => d.event === 'exit');
  assert.equal(exits.length, 2);
  for (const exit of exits) {
    assert.equal(exit.reason, 'idle');
    assert.equal(exit.memoryStage, 'before-exit');
    assert.equal(exit.completed, 4);
    assert.ok(exit.memory.rss > 0 && exit.memory.maxRss >= exit.memory.rss);
  }
  assert.ok(!JSON.stringify(diagnostics).includes(content), 'diagnostics contain no post content');
});

test('admission bounds counts and bytes while the first dictionary is loading, not the post length', async t => {
  const file = await fixtureProcess(t), children = [];
  const worker = createKeywordTokenizerWorker({ limits, idleMs: 1000, maxPendingJobs: 2, maxPendingBytes: 10,
    forkProcess: observedFork(children, () => file, () => ['echo']), logger });
  t.after(() => worker.stop());
  const first = worker.analyze('words', '12345678');
  await assert.rejects(worker.analyze('words', 'abc'), isUnavailable); // 8 + 3 > byte budget
  const second = worker.analyze('words', 'x');
  await assert.rejects(worker.analyze('words', 'y'), isUnavailable); // active and queued count
  assert.deepEqual(await Promise.all([first, second]), [['12345678'], ['x']]);
  assert.deepEqual(await worker.analyze('words', 'larger than the queue budget'), ['larger than the queue budget']);
  assert.equal(children.length, 1);
  await withTimeout(worker.stop());
  assert.equal(worker.isReady(), false);
});

test('permanent dictionary initialization failure uses fallback without repeated child creation', async t => {
  const file = await fixtureProcess(t), children = [];
  const worker = createKeywordTokenizerWorker({ limits, idleMs: 1000,
    forkProcess: observedFork(children, () => file, () => ['permanent']), logger });
  t.after(() => worker.stop());
  assert.equal(await worker.analyze('words', 'example'), null);
  assert.equal(worker.hasInitializationFailed(), true);
  await withTimeout(children[0].closed);
  assert.equal(await worker.warmUp(), false);
  assert.equal(await worker.analyze('words', 'example'), null);
  assert.equal(children.length, 1);
});

for (const failure of ['transient', 'silent-init', 'crash', 'hold']) test(`transient ${failure} rejects unfinished work and recovers after bounded backoff`, async t => {
  const file = await fixtureProcess(t), children = [];
  const worker = createKeywordTokenizerWorker({ limits, idleMs: 1000, startupTimeoutMs: 1000, jobTimeoutMs: 150,
    restartBaseDelayMs: 200, restartMaxDelayMs: 400,
    forkProcess: observedFork(children, () => file, index => [index ? 'echo' : failure]), logger });
  t.after(() => worker.stop());
  const first = worker.analyze('words', 'first');
  const second = worker.analyze('words', 'second');
  await Promise.all([assert.rejects(first, isUnavailable), assert.rejects(second, isUnavailable)]);
  assert.equal(worker.hasInitializationFailed(), false);
  assert.equal(await worker.warmUp(), false); // no restart storm
  assert.equal(children.length, 1);
  await withTimeout(children[0].closed);
  await sleep(220);
  assert.deepEqual(await worker.analyze('words', 'third'), ['third']);
  assert.equal(children.length, 2);
  await withTimeout(worker.stop());
});

test('graceful stop cancels in-flight extraction, waits actual child exit and never creates another worker', async t => {
  const file = await fixtureProcess(t), children = [];
  const worker = createKeywordTokenizerWorker({ limits, idleMs: 1000, jobTimeoutMs: 60_000,
    forkProcess: observedFork(children, () => file, () => ['hold']), logger });
  t.after(() => worker.stop());
  assert.equal(await worker.warmUp(), true);
  const started = new Promise(resolve => children[0].child.on('message', m => { if (m.type === 'job-started') resolve(); }));
  const pending = worker.analyze('words', 'pending');
  const rejected = assert.rejects(pending, isUnavailable);
  await withTimeout(started);
  await withTimeout(worker.stop());
  await rejected;
  assert.equal(worker.isReady(), false);
  assert.equal(await worker.warmUp(), false);
  await assert.rejects(worker.analyze('words', 'after stop'), isUnavailable);
  assert.equal(children.length, 1);
});

test('a spawn failure is transient, with no immediate restart storm', async t => {
  const file = await fixtureProcess(t);
  let attempts = 0;
  const worker = createKeywordTokenizerWorker({ limits, idleMs: 1000, restartBaseDelayMs: 100,
    forkProcess(_file, _args, options) {
      if (++attempts === 1) throw new Error('fixture spawn failure');
      return fork(file, ['echo'], options);
    }, logger });
  t.after(() => worker.stop());
  assert.equal(await worker.warmUp(), false);
  assert.equal(worker.hasInitializationFailed(), false);
  await assert.rejects(worker.analyze('words', 'first'), isUnavailable);
  assert.equal(attempts, 1);
  await sleep(120);
  assert.deepEqual(await worker.analyze('words', 'second'), ['second']);
  assert.equal(attempts, 2);
});

test('actual tokenizer subprocess exits when the parent IPC channel disappears', async t => {
  const child = fork(path.join(__dirname, 'PostKeywordTokenizerProcess.js'), [], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced', execArgv: [],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const exited = once(child, 'exit');
  const ready = new Promise(resolve => child.on('message', m => { if (m.type === 'ready') resolve(); }));
  child.send({ type: 'initialize', limits });
  await withTimeout(ready);
  child.disconnect();
  await withTimeout(exited);
  assert.equal(child.exitCode, 0);
  assert.equal(child.connected, false);
  if (process.platform !== 'win32') assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
});


test('failed spawn close without an exit event also releases the coordinator for a retry', async t => {
  const file = await fixtureProcess(t);
  let attempts = 0;
  const worker = createKeywordTokenizerWorker({ limits, idleMs: 1000, restartBaseDelayMs: 100,
    forkProcess(_file, _args, options) {
      if (++attempts > 1) return fork(file, ['echo'], options);
      const child = new EventEmitter();
      Object.assign(child, { connected: false, ref() {}, unref() {}, kill() {}, send() {
        queueMicrotask(() => { child.emit('error', new Error('fixture spawn error')); child.emit('close', -2, null); });
      } });
      return child;
    }, logger });
  t.after(() => worker.stop());
  assert.equal(await worker.warmUp(), false);
  assert.equal(worker.hasInitializationFailed(), false);
  await sleep(120);
  assert.deepEqual(await worker.analyze('words', 'retry'), ['retry']);
  assert.equal(attempts, 2);
});
