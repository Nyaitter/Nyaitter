'use strict';

// 画像の読み込みと変換はメモリとCPUを多く使うため、同時実行と
// 待ち行列の両方に上限を持つ。待ち行列が満杯の要求は待たせない。
function createImageGenerationGate({ concurrency = 8, maxQueue = 64 } = {}) {
  let active = 0;
  const waiters = [];

  return async function runImageGeneration(fn) {
    if (active >= concurrency) {
      if (waiters.length >= maxQueue) {
        const error = new Error('画像の生成が混み合っています');
        error.statusCode = 503;
        error.code = 'IMAGE_GENERATION_BUSY';
        throw error;
      }
      await new Promise((resolve) => waiters.push(resolve));
    } else {
      active += 1;
    }
    try {
      return await fn();
    } finally {
      const next = waiters.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

const runImageGeneration = createImageGenerationGate();

module.exports = { createImageGenerationGate, runImageGeneration };
