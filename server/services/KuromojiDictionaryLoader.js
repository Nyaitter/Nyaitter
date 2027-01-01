'use strict';

const path = require('node:path');
const { open } = require('node:fs/promises');
const { Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createGunzip } = require('node:zlib');
const DictionaryLoader = require('kuromoji/src/loader/DictionaryLoader');
const Tokenizer = require('kuromoji/src/Tokenizer');

const DICTIONARY_PATH = path.join(path.dirname(require.resolve('kuromoji/package.json')), 'dict');
const MAX_DICTIONARY_FILE_BYTES = 128 * 1024 * 1024;
const MAX_DICTIONARY_BYTES = 256 * 1024 * 1024;
const READ_CONCURRENCY = 2;

// Kuromoji's installed dictionaries are single-member gzip files. ISIZE
// tells us the final byte length, so inflate into one exact-size buffer;
// pipeline also verifies gzip integrity. Do not hold whole compressed or
// decompressed staging buffers, or create an additional typed-array copy.
async function readDictionaryArrayBuffer(file, reserve = () => {}) {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (size < 18) throw new Error('Truncated tokenizer dictionary');
    const trailer = Buffer.allocUnsafe(4);
    const { bytesRead } = await handle.read(trailer, 0, 4, size - 4);
    if (bytesRead !== 4) throw new Error('Truncated tokenizer dictionary trailer');
    const length = trailer.readUInt32LE(0);
    if (!length || length > MAX_DICTIONARY_FILE_BYTES) throw new Error('Invalid tokenizer dictionary length');
    reserve(length);
    const result = new Uint8Array(length);
    let offset = 0;
    await pipeline(handle.createReadStream({ autoClose: false, start: 0 }), createGunzip({ chunkSize: 64 * 1024 }), new Writable({
      write(chunk, encoding, callback) {
        if (offset + chunk.length > length) return callback(new Error('Tokenizer dictionary exceeds declared length'));
        result.set(chunk, offset);
        offset += chunk.length;
        callback();
      },
    }));
    if (offset !== length) throw new Error('Tokenizer dictionary length mismatch');
    return result.buffer;
  } finally {
    await handle.close();
  }
}

// A serialized target map is an index from integer trie/class IDs to lists of
// integer token offsets. The pinned dictionary has 325,871 entries, so the
// standard loader expands it to hundreds of thousands of boxed JS arrays.
// Keep the packed values and a dense offset index instead. A view is materialized
// only when kuromoji's Viterbi builder accesses a particular ID.
function compactTargetMap(buffer) {
  if (buffer.byteLength % 4) return null;
  const packed = new Int32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);
  const count = packed[0];
  if (count < 0 || count > packed.length / 3) return null;
  let maximum = -1, entries = 0;
  for (let i = 1; i + 1 < packed.length;) {
    const key = packed[i++], length = packed[i++];
    if (length < 0 || length > packed.length - i || key < 0) return null;
    if (length) {
      maximum = Math.max(maximum, key);
      entries++;
    } else if (key !== 0) return null;
    i += length;
  }
  // Unsupported sparse/duplicate formats retain kuromoji's ordinary parser.
  if (entries !== count || maximum < 0 || maximum >= count * 2) return null;
  const offsets = new Int32Array(maximum + 1);
  for (let i = 1; i + 1 < packed.length;) {
    const key = packed[i++], length = packed[i++];
    if (length) {
      if (offsets[key]) return null;
      offsets[key] = i;
    }
    i += length;
  }
  const views = new Map();
  return new Proxy(Object.create(null), {
    get(_object, property) {
      // Integer-indexed typed array lookup already excludes non-canonical keys.
      if (typeof property !== 'string' || property.charCodeAt(0) < 48 || property.charCodeAt(0) > 57) return undefined;
      const existing = views.get(property);
      if (existing) return existing;
      const offset = offsets[property];
      if (!offset) return undefined;
      const view = packed.subarray(offset, offset + packed[offset - 1]);
      if (views.size >= 4096) views.clear();
      views.set(property, view);
      return view;
    },
  });
}

function useCompactTargetMap(dictionary) {
  const original = dictionary.loadTargetMap;
  dictionary.loadTargetMap = function (buffer) {
    const compact = compactTargetMap(buffer);
    if (!compact) return original.call(this, buffer);
    this.target_map = compact;
    return this;
  };
}

// Keep kuromoji's existing dictionary grouping, views and construction. Only
// its Node loader's concurrent whole-buffer gunzip/copy is replaced, locally
// on this loader instance (not by altering the module or its global prototype).
function buildTokenizer({ dictionaryPath = DICTIONARY_PATH } = {}) {
  return new Promise((resolve, reject) => {
    const loader = new DictionaryLoader(dictionaryPath);
    useCompactTargetMap(loader.dic.token_info_dictionary);
    useCompactTargetMap(loader.dic.unknown_dictionary);

    let active = 0;
    let reserved = 0;
    let settled = false;
    const queue = [];
    const fail = (error) => {
      if (settled) return;
      settled = true;
      queue.length = 0;
      reject(error);
    };
    const reserve = (length) => {
      reserved += length;
      if (reserved > MAX_DICTIONARY_BYTES) throw new Error('Tokenizer dictionary budget exceeded');
    };
    const pump = () => {
      while (!settled && active < READ_CONCURRENCY && queue.length) {
        const { file, callback } = queue.shift();
        active++;
        readDictionaryArrayBuffer(file, reserve).then((buffer) => {
          active--;
          if (settled) return;
          try {
            callback(null, buffer);
            pump();
          } catch (error) {
            fail(error);
          }
        }, (error) => {
          active--;
          fail(error);
        });
      }
    };
    loader.loadArrayBuffer = (file, callback) => {
      if (settled) return;
      queue.push({ file, callback });
      pump();
    };
    try {
      loader.load((error, dic) => {
        if (error) return fail(error);
        if (settled) return;
        const tokenizer = new Tokenizer(dic);
        settled = true;
        resolve(tokenizer);
      });
    } catch (error) {
      fail(error);
    }
  });
}

module.exports = { buildTokenizer, readDictionaryArrayBuffer };
