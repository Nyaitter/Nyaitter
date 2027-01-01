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
