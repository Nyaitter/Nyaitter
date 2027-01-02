'use strict';

const path = require('node:path');
const { open } = require('node:fs/promises');
const { Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createGunzip } = require('node:zlib');
const { isUtf8 } = require('node:buffer');
const DictionaryLoader = require('kuromoji/src/loader/DictionaryLoader');
const Tokenizer = require('kuromoji/src/Tokenizer');
const ByteBuffer = require('kuromoji/src/util/ByteBuffer');

const DICTIONARY_PATH = path.join(path.dirname(require.resolve('kuromoji/package.json')), 'dict');
const MAX_DICTIONARY_FILE_BYTES = 128 * 1024 * 1024;
const MAX_DICTIONARY_BYTES = 256 * 1024 * 1024;
const READ_CONCURRENCY = 2;
const GZIP_CHUNK_BYTES = 64 * 1024;
const POSITION_PAGE_BYTES = 64 * 1024;
const POSITION_INDEX_ROWS = 8192;
const POSITION_HEADER_BYTES = 7;
const RAW_POSITION = 4;
const SAME_BASE = 1;
const SAME_READING = 2;
const PADDED_UNKNOWN_FILES = new Set(['unk.dat.gz', 'unk_pos.dat.gz', 'unk_map.dat.gz', 'unk_invoke.dat.gz']);

// Kuromoji's installed dictionaries are single-member gzip files. Verify
// the declared final length and gzip integrity before accepting their
// streamed representation; do not hold a whole compressed staging buffer.
async function readDictionary(file, reserve, createWriter) {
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
    const writer = createWriter(length);
    let offset = 0;
    await pipeline(handle.createReadStream({ autoClose: false, start: 0 }), createGunzip({ chunkSize: GZIP_CHUNK_BYTES }), new Writable({
      write(chunk, encoding, callback) {
        if (offset + chunk.length > length) return callback(new Error('Tokenizer dictionary exceeds declared length'));
        try {
          writer.write(chunk, offset);
          offset += chunk.length;
        } catch (error) {
          return callback(error);
        }
        callback();
      },
    }));
    if (offset !== length) throw new Error('Tokenizer dictionary length mismatch');
    return writer.finish();
  } finally {
    await handle.close();
  }
}

function readDictionaryArrayBuffer(file, reserve = () => {}, recordDeferredPadding = null) {
  return readDictionary(file, reserve, length => {
    // Only tiny unknown dictionaries defer materializing trailing zero padding.
    let result = recordDeferredPadding ? null : new Uint8Array(length);
    const chunks = [];
    let meaningfulEnd = 0;
    return {
      write(chunk, offset) {
        if (result) result.set(chunk, offset);
        else {
          let end = chunk.length;
          while (end > 0 && chunk[end - 1] === 0) end--;
          if (end && offset + end > GZIP_CHUNK_BYTES) {
            result = new Uint8Array(length);
            for (const [at, bytes] of chunks) result.set(bytes, at);
            chunks.length = 0;
            result.set(chunk, offset);
          } else if (end) {
            chunks.push([offset, Buffer.from(chunk.subarray(0, end))]);
            meaningfulEnd = offset + end;
          }
        }
      },
      finish() {
        if (!result) {
          // Retain trailing record fields/NUL delimiters and align the target map.
          const retained = Math.min(length, Math.ceil((meaningfulEnd + 16) / 4) * 4);
          result = new Uint8Array(retained);
          for (const [at, bytes] of chunks) result.set(bytes, at);
          recordDeferredPadding(result.buffer, length);
        }
        return result.buffer;
      },
    };
  });
}

// Feature records share six POS/conjugation fields, and often repeat the
// surface form as the base form and the reading as the pronunciation. Pack
// these fields once without decompression or a lookup cache on the hot path.
// Keep the original byte offsets, including lookups inside a record.
class PackedPositionBuffer {
  constructor(length) {
    this.length = length;
    this.pages = [];
    this.index = [];
    this.metadata = [];
    this.metadataBytes = 0;
    this.used = POSITION_PAGE_BYTES;
    this.count = 0;
    this.position = 0;
  }

  append(offset, raw, meta, flags, payload) {
    const size = POSITION_HEADER_BYTES + payload.length;
    if (raw.length >= POSITION_PAGE_BYTES || size > POSITION_PAGE_BYTES) throw new UnsupportedPositions();
    const newPage = this.used + size > POSITION_PAGE_BYTES;
    const slot = this.count % POSITION_INDEX_ROWS;
    const pages = this.pages.length + Number(newPage);
    const indexes = this.index.length + Number(slot === 0);
    if (pages * POSITION_PAGE_BYTES + indexes * POSITION_INDEX_ROWS * 8 + this.metadataBytes > this.length) {
      throw new UnsupportedPositions();
    }
    if (newPage) {
      this.pages.push(Buffer.allocUnsafeSlow(POSITION_PAGE_BYTES));
      this.used = 0;
    }
    const pageIndex = this.pages.length - 1;
    const page = this.pages[pageIndex];
    const at = this.used;
    page.writeUInt16LE(payload.length, at);
    page.writeUInt16LE(raw.length, at + 2);
    page.writeUInt16LE(meta, at + 4);
    page[at + 6] = flags;
    payload.copy(page, at + POSITION_HEADER_BYTES);
    this.used += size;
    if (slot === 0) this.index.push(new Uint32Array(POSITION_INDEX_ROWS * 2));
    const entries = this.index[this.index.length - 1];
    entries[slot * 2] = offset;
    entries[slot * 2 + 1] = pageIndex * POSITION_PAGE_BYTES + at;
    this.count++;
  }

  offset(row, packed = false) {
    return this.index[Math.floor(row / POSITION_INDEX_ROWS)][(row % POSITION_INDEX_ROWS) * 2 + (packed ? 1 : 0)];
  }

  getString(index = this.position, rowHint = -1) {
    if (index < 0 || index >= this.length) {
      this.position = index;
      return '';
    }
    let row = rowHint;
    if (!Number.isInteger(row) || row < 0 || row >= this.count || this.offset(row) !== index) {
      let low = 0, high = this.count;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (this.offset(middle) <= index) low = middle + 1;
        else high = middle;
      }
      row = low - 1;
    }
    if (row < 0) {
      this.position = index + 1;
      return '';
    }
    const start = this.offset(row);
    const packed = this.offset(row, true);
    const page = this.pages[Math.floor(packed / POSITION_PAGE_BYTES)];
    const at = packed % POSITION_PAGE_BYTES;
    const rawLength = page.readUInt16LE(at + 2);
    if (index >= start + rawLength) {
      this.position = index + 1;
      return '';
    }
    const payload = page.subarray(at + POSITION_HEADER_BYTES, at + POSITION_HEADER_BYTES + page.readUInt16LE(at));
    const flags = page[at + 6];
    this.position = Math.min(this.length, start + rawLength + 1);
    if (flags === RAW_POSITION) return new ByteBuffer(payload).getString(index - start);
    const fields = payload.toString('utf8').split(',');
    let field = 0;
    const surface = fields[field++];
    const base = flags & SAME_BASE ? surface : fields[field++];
    const reading = fields[field++];
    const pronunciation = flags & SAME_READING ? reading : fields[field];
    const meta = this.metadata[page.readUInt16LE(at + 4)];
    const result = [surface, meta, base, reading, pronunciation].join(',');
    return index === start ? result : new ByteBuffer(Buffer.from(result)).getString(index - start);
  }
}

class UnsupportedPositions extends Error {}

async function readPackedPositions(file, reserve = () => {}) {
  try {
    return await readDictionary(file, reserve, length => {
      const positions = new PackedPositionBuffer(length);
      const metadataIds = new Map();
      let pending = null;
      const push = (raw, offset) => {
        if (!raw.length) return;
        if (raw.length >= POSITION_PAGE_BYTES) throw new UnsupportedPositions();
        const fields = isUtf8(raw) ? raw.toString('utf8').split(',') : [];
        if (fields.length !== 10) {
          positions.append(offset, raw, 0, RAW_POSITION, raw);
          return;
        }
        const metadata = fields.slice(1, 7).join(',');
        let meta = metadataIds.get(metadata);
        if (meta === undefined) {
          meta = positions.metadata.length;
          if (meta > 65535) throw new UnsupportedPositions();
          metadataIds.set(metadata, meta);
          positions.metadata.push(metadata);
          positions.metadataBytes += metadata.length * 2 + 32;
        }
        const baseSame = fields[0] === fields[7];
        const readingSame = fields[8] === fields[9];
        const packed = [fields[0]];
        if (!baseSame) packed.push(fields[7]);
        packed.push(fields[8]);
        if (!readingSame) packed.push(fields[9]);
        const flags = (baseSame ? SAME_BASE : 0) | (readingSame ? SAME_READING : 0);
        positions.append(offset, raw, meta, flags, Buffer.from(packed.join(',')));
      };
      return {
        write(chunk, offset) {
          let start = 0;
          if (pending) {
            const end = chunk.indexOf(0);
            const part = end < 0 ? chunk : chunk.subarray(0, end);
            if (pending.length + part.length >= POSITION_PAGE_BYTES) throw new UnsupportedPositions();
            const previousLength = pending.length;
            pending = Buffer.concat([pending, part]);
            if (end < 0) return;
            push(pending, offset - previousLength);
            pending = null;
            start = end + 1;
          }
          while (start < chunk.length) {
            while (start < chunk.length && chunk[start] === 0) start++;
            if (start === chunk.length) break;
            const end = chunk.indexOf(0, start);
            if (end < 0) {
              pending = Buffer.from(chunk.subarray(start));
              break;
            }
            push(chunk.subarray(start, end), offset + start);
            start = end + 1;
          }
        },
        finish() {
          if (pending) push(pending, length - pending.length);
          return positions;
        },
      };
    });
  } catch (error) {
    if (!(error instanceof UnsupportedPositions)) throw error;
    // Large or unusual layouts retain the ordinary parser and full bytes.
    return readDictionaryArrayBuffer(file);
  }
}

// A serialized target map is an index from integer trie/class IDs to lists of
// integer token offsets. The pinned dictionary has 325,871 entries, so the
// standard loader expands it to hundreds of thousands of boxed JS arrays.
// Keep the packed values and a dense offset index instead. A view is materialized
// only when kuromoji's Viterbi builder accesses a particular ID.
function inspectTargetMap(buffer) {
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
  return { packed, offsets };
}

function compactTargetMap(buffer) {
  const inspected = inspectTargetMap(buffer);
  if (!inspected) return null;
  const { packed, offsets } = inspected;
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

// The distributed unknown dictionary is heavily zero-padded. In particular,
// the stock invoke-definition reader treats every seven padding bytes as a
// CharacterClass with an empty name. Compact only a verified semantic prefix:
// all real classes and their referenced token/feature offsets must survive.
function zeroTail(buffer, start) {
  for (let i = start; i < buffer.length; i++) if (buffer[i] !== 0) return false;
  return true;
}

function compactUnknownDictionary(unk, pos, map, categories, compatible, invoke) {
  const names = new Set();
  const invokeView = new DataView(invoke.buffer, invoke.byteOffset, invoke.byteLength);
  let invokeEnd = 0;
  while (invokeEnd < invoke.length) {
    if (invoke.length - invokeEnd < 7 || invoke[invokeEnd + 6] === 0) {
      if (!zeroTail(invoke, invokeEnd)) return null;
      break;
    }
    const end = invoke.indexOf(0, invokeEnd + 6);
    if (end === -1 || invoke[invokeEnd] > 1 || invoke[invokeEnd + 1] > 1 ||
        invokeView.getInt32(invokeEnd + 2, true) < 0 || names.size >= 32) return null;
    const name = Buffer.from(invoke.subarray(invokeEnd + 6, end)).toString('ascii');
    if (!/^[A-Z][A-Z0-9_]*$/.test(name) ||
        invoke.subarray(invokeEnd + 6, end).some(byte => byte > 127) || names.has(name)) return null;
    names.add(name);
    invokeEnd = end + 1;
  }
  const classes = names.size;
  if (!names.has('DEFAULT') || categories.length !== 65536 || compatible.length !== 65536) return null;
  // The category byte and the compatibility bitset are the only class IDs
  // reachable via CharacterDefinition's lookup methods.
  for (const id of categories) if (id >= classes) return null;
  if (classes < 32) for (const bits of compatible) if ((bits >>> classes) !== 0) return null;

  const inspected = inspectTargetMap(map);
  if (!inspected || inspected.offsets.length !== classes || inspected.offsets.some(offset => !offset)) return null;
  const { packed, offsets } = inspected;
  const data = new DataView(unk.buffer, unk.byteOffset, unk.byteLength);
  let mapEnd = 0, unkEnd = 0, posEnd = 0;
  for (const offset of offsets) {
    const count = packed[offset - 1];
    mapEnd = Math.max(mapEnd, (offset + count) * 4);
    for (const tokenOffset of packed.subarray(offset, offset + count)) {
      if (tokenOffset < 0 || tokenOffset % 10 || tokenOffset + 10 > unk.length) return null;
      const feature = data.getInt32(tokenOffset + 6, true);
      if (feature < 0 || feature >= pos.length) return null;
      const end = pos.indexOf(0, feature);
      if (end === -1) return null;
      unkEnd = Math.max(unkEnd, tokenOffset + 10);
      posEnd = Math.max(posEnd, end + 1);
    }
  }
  // A nonzero byte outside the proven ranges may describe a different
  // dictionary layout; retain the complete original buffers in that case.
  if (!unkEnd || !posEnd || !zeroTail(unk, unkEnd) ||
      !zeroTail(pos, posEnd) || !zeroTail(map, mapEnd)) return null;
  return [unk.slice(0, unkEnd), pos.slice(0, posEnd), map.slice(0, mapEnd),
    categories, compatible, invoke.slice(0, invokeEnd)];
}

function useCompactUnknownDictionary(dictionary, deferredPadding) {
  const original = dictionary.loadUnknownDictionaries;
  dictionary.loadUnknownDictionaries = function (...buffers) {
    const compact = compactUnknownDictionary(...buffers);
    if (compact) return original.apply(this, compact);
    // Unrecognized layouts retain exactly the existing full-buffer parser.
    const restored = buffers.map(buffer => {
      const length = deferredPadding.get(buffer.buffer);
      if (!length || length === buffer.byteLength) return buffer;
      const complete = new Uint8Array(length);
      complete.set(buffer);
      return complete;
    });
    return original.apply(this, restored);
  };
}

// Keep kuromoji's existing dictionary grouping, views and construction. Only
// its Node loader's concurrent whole-buffer gunzip/copy is replaced, locally
// on this loader instance (not by altering the module or its global prototype).
function buildTokenizer({ dictionaryPath = DICTIONARY_PATH } = {}) {
  return new Promise((resolve, reject) => {
    const loader = new DictionaryLoader(dictionaryPath);
    const tokenInfo = loader.dic.token_info_dictionary;
    const originalLoadPositions = tokenInfo.loadPosVector;
    let packedPositions;
    tokenInfo.loadPosVector = function (buffer) {
      const positions = packedPositions;
      packedPositions = null;
      delete this.loadPosVector;
      if (!positions) return originalLoadPositions.call(this, buffer);
      this.pos_buffer = positions;
      // Known token records usually follow the same order as feature rows.
      // The original POS offset validates this fast path for other layouts.
      this.getFeatures = function (id) {
        const token = parseInt(id);
        if (isNaN(token)) return '';
        return this.pos_buffer.getString(this.dictionary.getInt(token + 6), token / 10);
      };
      return this;
    };
    useCompactTargetMap(tokenInfo);
    useCompactTargetMap(loader.dic.unknown_dictionary);
    const deferredPadding = new WeakMap();
    useCompactUnknownDictionary(loader.dic.unknown_dictionary, deferredPadding);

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
        const recordPadding = PADDED_UNKNOWN_FILES.has(path.basename(file))
          ? (buffer, length) => deferredPadding.set(buffer, length)
          : null;
        const load = path.basename(file) === 'tid_pos.dat.gz'
          ? readPackedPositions(file, reserve).then(positions => {
            if (positions instanceof ArrayBuffer) return positions;
            packedPositions = positions;
            return new ArrayBuffer(0);
          })
          : readDictionaryArrayBuffer(file, reserve, recordPadding);
        load.then((buffer) => {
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

module.exports = { buildTokenizer, readDictionaryArrayBuffer, compactUnknownDictionary, readPackedPositions };
