'use strict';

// 外部応答は上限までだけ読み、超えたら読み取りを打ち切る。
async function readResponseText(response, maxBytes) {
  const limit = Math.max(1, Math.trunc(Number(maxBytes)) || 0);
  const declared = Number(response?.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error('External response is too large');
  }
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > limit) {
      throw new Error('External response is too large');
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new Error('External response is too large');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

async function readResponseJson(response, maxBytes) {
  return JSON.parse(await readResponseText(response, maxBytes));
}

module.exports = { readResponseText, readResponseJson };
