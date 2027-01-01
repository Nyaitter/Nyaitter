'use strict';

const { buildTokenizer } = require('./KuromojiDictionaryLoader');
const { createPostKeywordAnalysis } = require('./PostKeywordAnalysis');

let tokenizer = null;
let analysis = null;
let initializing = false;

function memorySnapshot() {
  const { rss, heapUsed, arrayBuffers } = process.memoryUsage();
  return { rss, heapUsed, arrayBuffers, maxRss: process.resourceUsage().maxRSS * 1024 };
}

function send(message, exit = false) {
  if (!process.connected) return process.exit(0);
  process.send(message, (error) => { if (error || exit) process.exit(error ? 1 : 0); });
}

// The subprocess owns the dictionary and all analysis allocations. It has no
// independent data source and terminates when the parent's IPC channel closes.
process.on('disconnect', () => process.exit(0));
process.on('message', async (message) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'initialize' && !initializing) {
    initializing = true;
    try {
      analysis = createPostKeywordAnalysis(message.limits);
      tokenizer = await buildTokenizer();
      send({ type: 'ready', memory: memorySnapshot() });
    } catch (error) {
      // A missing/corrupt installed dictionary is different from a temporary
      // descriptor, allocation or filesystem failure.
      const transient = ['EAGAIN', 'ENOMEM', 'EMFILE', 'ENFILE', 'EBUSY', 'EIO', 'ETIMEDOUT'].includes(error?.code)
        || error instanceof RangeError;
      send({ type: 'init-error', permanent: !transient });
    }
    return;
  }
  if (message.type === 'retire') return send({ type: 'stopped', memory: memorySnapshot() }, true);
  if (message.type !== 'analyze' || !tokenizer || !Number.isSafeInteger(message.id)) return;
  try {
    const { kind, text } = message;
    if (typeof text !== 'string' || !['words', 'tags', 'combined'].includes(kind)) throw new Error('Invalid tokenizer request');
    send({ type: 'result', id: message.id, result: analysis.analyze(kind, tokenizer.tokenize(text), text) });
  } catch (_) {
    send({ type: 'job-error', id: message.id });
  }
});
