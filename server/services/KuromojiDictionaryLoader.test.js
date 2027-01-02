'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { gzipSync, gunzipSync } = require('node:zlib');
const UnknownDictionary = require('kuromoji/src/dict/UnknownDictionary');
const { buildTokenizer, readDictionaryArrayBuffer, compactUnknownDictionary } = require('./KuromojiDictionaryLoader');

const dict = path.join(path.dirname(require.resolve('kuromoji/package.json')), 'dict');
const names = ['unk.dat.gz', 'unk_pos.dat.gz', 'unk_map.dat.gz', 'unk_char.dat.gz', 'unk_compat.dat.gz', 'unk_invoke.dat.gz'];
async function originalBuffers() {
  const bytes = await Promise.all(names.map(async name => Uint8Array.from(gunzipSync(await fs.readFile(path.join(dict, name))))));
  bytes[4] = new Uint32Array(bytes[4].buffer);
  return bytes;
}

test('zero padding is deferred without losing nonzero bytes, integrity or allocation bounds', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keyword-padding-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'dict.gz');
  const padded = Buffer.alloc(1024 * 1024);
  padded.set([1, 0, 2, 3], 5);
  await fs.writeFile(file, gzipSync(padded));
  let originalLength;
  const small = new Uint8Array(await readDictionaryArrayBuffer(file, n => assert.equal(n, padded.length), (_buffer, n) => { originalLength = n; }));
  assert.equal(originalLength, padded.length);
  assert.ok(small.byteLength < 64);
  const recreated = Buffer.alloc(originalLength);
  recreated.set(small);
  assert.deepEqual(recreated, padded);
  padded[128 * 1024] = 7;
  await fs.writeFile(file, gzipSync(padded));
  const full = await readDictionaryArrayBuffer(file, () => {}, () => assert.fail('large meaningful prefix must use direct buffer'));
  assert.deepEqual(Buffer.from(full), padded);
  const broken = gzipSync(padded);
  broken[broken.length - 8] ^= 1;
  await fs.writeFile(file, broken);
  await assert.rejects(readDictionaryArrayBuffer(file, () => {}, () => {}));
});

test('unknown dictionary compaction preserves every reachable class, token and feature', async () => {
  const original = await originalBuffers();
  const compact = compactUnknownDictionary(...original);
  assert.ok(compact);
  assert.equal(compact[0].length, 400);
  assert.equal(compact[1].length, 1596);
  assert.equal(compact[2].length, 252);
  assert.ok(compact[5].length < 200);
  const reference = new UnknownDictionary();
  reference.loadUnknownDictionaries(...original);
  const tokenizer = await buildTokenizer();
  const actual = tokenizer.unknown_dictionary;
  assert.equal(actual.character_definition.invoke_definition_map.map.length, 11);
  assert.equal(actual.dictionary.buffer.length, compact[0].length);
  assert.equal(actual.pos_buffer.buffer.length, compact[1].length);
  for (let code = 0; code < 65536; code++) {
    const ch = String.fromCharCode(code);
    assert.deepEqual(actual.lookup(ch), reference.lookup(ch), 'class at '+code);
    assert.deepEqual(actual.lookupCompatibleCategory(ch), reference.lookupCompatibleCategory(ch), 'compatible at '+code);
  }
  for (let id = 0; id < 11; id++) {
    const offsets = Array.from(actual.target_map[id]);
    assert.deepEqual(offsets, reference.target_map[id]);
    for (const offset of offsets) {
      assert.equal(actual.getFeatures(offset), reference.getFeatures(offset));
      for (const rel of [0, 2, 4]) assert.equal(actual.dictionary.getShort(offset+rel), reference.dictionary.getShort(offset+rel));
    }
  }
  assert.deepEqual(actual.lookup('𠮷'), reference.lookup('𠮷'));
  // All padded unknown dictionary classes are unreachable by the classifier.
  assert.equal(reference.character_definition.invoke_definition_map.map.filter(c => c.class_name).length, 11);
});

test('unexpected class references or nonzero bytes retain the original full format', async t => {
  const buffers = await originalBuffers();
  for (const [index, mutation] of [
    [0, b => { b[b.length-1] = 1; }],
    [1, b => { b[b.length-1] = 1; }],
    [2, b => { b[b.length-1] = 1; }],
    [3, b => { b[0] = 99; }],
    [4, b => { b[0] = 1 << 20; }],
    [5, b => { b[b.length-1] = 1; }],
    [2, b => { new DataView(b.buffer).setInt32(12, 15000000, true); }],
  ]) {
    const changed = buffers.slice();
    changed[index] = buffers[index].slice();
    mutation(changed[index]);
    assert.ok(compactUnknownDictionary(...changed)===null, 'buffer '+index);
  }
  // A valid gzip but unsupported category reference forces full restoration
  // of all four deferred buffers instead of handing a truncated dictionary
  // to the upstream parser.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keyword-unknown-fallback-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const name of await fs.readdir(dict)) {
    if (name === 'unk_char.dat.gz') {
      const changed = buffers[3].slice();
      changed[0] = 12;
      await fs.writeFile(path.join(root, name), gzipSync(changed));
    } else await fs.copyFile(path.join(dict, name), path.join(root, name));
  }
  const token = await buildTokenizer({ dictionaryPath: root });
  assert.equal(token.unknown_dictionary.dictionary.buffer.length, buffers[0].length);
  assert.equal(token.unknown_dictionary.pos_buffer.buffer.length, buffers[1].length);
  assert.equal(token.unknown_dictionary.character_definition.invoke_definition_map.map.length, 149786);
});

test('known POS packing preserves feature text at every referenced token and original byte offset', async t => {
  const ByteBuffer = require('kuromoji/src/util/ByteBuffer');
  const [tokens, positions, targets] = await Promise.all(
    ['tid.dat.gz', 'tid_pos.dat.gz', 'tid_map.dat.gz']
      .map(async name => gunzipSync(await fs.readFile(path.join(dict, name)))),
  );
  const originalTokens = new ByteBuffer(tokens);
  const originalPositions = new ByteBuffer(positions);
  const tokenizer = await buildTokenizer();
  const dictionary = tokenizer.token_info_dictionary;
  const packed = dictionary.pos_buffer;
  let count = 0;
  let address = 4;
  for (let entry = 0; entry < targets.readInt32LE(0); entry++) {
    const members = targets.readInt32LE(address + 4);
    address += 8;
    for (let i = 0; i < members; i++) {
      const token = targets.readInt32LE(address);
      const offset = originalTokens.getInt(token + 6);
      assert.equal(dictionary.dictionary.getInt(token + 6), offset, 'offset at ' + token);
      assert.equal(dictionary.getFeatures(token), originalPositions.getString(offset), 'features at ' + token);
      address += 4;
      count++;
    }
  }
  assert.equal(count, 392126);
  assert.equal(packed.metadata.length, 667);
  const packedBytes = packed.pages.reduce((n, page) => n + page.byteLength, 0)
    + packed.index.reduce((n, group) => n + group.byteLength, 0);
  assert.ok(packedBytes < positions.byteLength / 2, 'features and original-offset index use less than half the bytes');
  const ordinary = new ByteBuffer(positions);
  for (const offset of [0, 1, 7, 65535, 65536, positions.length - 1, positions.length]) {
    assert.equal(packed.getString(offset), ordinary.getString(offset), 'raw offset ' + offset);
  }
  t.diagnostic(`Verified ${count} known token feature lookups; ${positions.length} -> ${packedBytes} bytes (plus metadata).`);
});

test('feature packing preserves boundary, duplicate, unusual and invalid byte layouts with lossless fallback', async t => {
  const ByteBuffer = require('kuromoji/src/util/ByteBuffer');
  const { readPackedPositions } = require('./KuromojiDictionaryLoader');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keyword-packed-pos-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const archive = path.join(root, 'positions.gz');
  const repeated = Buffer.from('猫,名詞,一般,*,*,*,*,猫,ネコ,ネコ\0');
  const varied = Buffer.from('書いて,動詞,自立,*,*,五段,連用形,書く,カイテ,カイテ\0');
  const raw = Buffer.concat([
    Buffer.alloc(65524), repeated, varied, Buffer.from('weird,layout,unmodified\0'),
    Buffer.from([0xff, 0x82, 0x20, 0]), Buffer.alloc(131070), repeated,
    Buffer.from('no closing nul'),
  ]);
  await fs.writeFile(archive, gzipSync(raw));
  const packed = await readPackedPositions(archive, n => assert.equal(n, raw.length));
  const baseline = new ByteBuffer(raw);
  for (let offset = 65520; offset < 65524 + repeated.length + varied.length + 30; offset++) {
    assert.equal(packed.getString(offset), baseline.getString(offset), 'boundary offset '+offset);
    assert.equal(packed.position, baseline.position, 'position '+offset);
  }
  for (let offset = raw.length - repeated.length - 16; offset <= raw.length; offset++) {
    assert.equal(packed.getString(offset), baseline.getString(offset), 'tail offset '+offset);
    assert.equal(packed.position, baseline.position, 'position at tail '+offset);
  }
  // The fallback remains exact for a feature larger than a packed page.
  const long = Buffer.concat([Buffer.alloc(130000, 65), Buffer.from([0, 0, 0])]);
  let reserved = 0;
  await fs.writeFile(archive, gzipSync(long));
  const direct = await readPackedPositions(archive, n => { reserved += n; });
  assert.equal(reserved, long.length);
  assert.deepEqual(Buffer.from(direct), long);
  const denseTiny = Buffer.from('x\0'.repeat(100000));
  await fs.writeFile(archive, gzipSync(denseTiny));
  assert.deepEqual(Buffer.from(await readPackedPositions(archive)), denseTiny, 'do not expand tiny records');
  const broken = gzipSync(raw);
  broken[broken.length - 8] ^= 1;
  await fs.writeFile(archive, broken);
  await assert.rejects(readPackedPositions(archive, () => {}));
});
