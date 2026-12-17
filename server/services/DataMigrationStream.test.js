'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { TABLES, writeSnapshot } = require('./DataMigrationService');
const { TABLE_COLUMNS } = require('./DataMigrationSchema');
const {
  exportPostgresSnapshotToFile,
  importPostgresSnapshotFromFile,
  summarizeNdjsonSnapshotFile,
} = require('./DataMigrationSql');
const { collectNdjsonSnapshot, createNdjsonWriter } = require('./DataMigrationStream');

function schemaRows() {
  const rows = [];
  for (const table of TABLES) {
    for (const column of TABLE_COLUMNS[table] || []) rows.push({ table_name: table, column_name: column });
  }
  return rows;
}

// ソース側は DECLARE/FETCH で行を返し、宛先側は INSERT を蓄積するフェイク。
function fakePool(source, destination) {
  const client = {
    cursorTable: null,
    cursorOffset: 0,
    async query(sql, params) {
      if (sql.includes('information_schema.columns')) {
        const wanted = new Set(params?.[0] || []);
        return { rows: schemaRows().filter((row) => wanted.has(row.table_name)) };
      }
      if (sql.includes('information_schema.table_constraints')) return { rows: [] };
      if (sql.startsWith('SELECT to_regclass')) return { rows: [{ name: 'x' }] };
      const declare = sql.match(/DECLARE \w+ CURSOR FOR SELECT .* FROM "(\w+)"/);
      if (declare) {
        this.cursorTable = declare[1];
        this.cursorOffset = 0;
        return { rows: [] };
      }
      const fetch = sql.match(/FETCH (\d+) FROM/);
      if (fetch) {
        const size = Number(fetch[1]);
        const all = source[this.cursorTable] || [];
        const rows = all.slice(this.cursorOffset, this.cursorOffset + size);
        this.cursorOffset += rows.length;
        return { rows };
      }
      if (sql.startsWith('CLOSE')) return { rows: [] };
      const deletion = sql.match(/DELETE FROM "(\w+)"/);
      if (deletion) {
        destination[deletion[1]] = [];
        return { rows: [] };
      }
      const insertion = sql.match(/INSERT INTO "(\w+)" \(([^)]+)\) VALUES/);
      if (insertion) {
        const table = insertion[1];
        const columns = insertion[2].split(',').map((part) => part.trim().replaceAll('"', ''));
        if (!destination[table]) destination[table] = [];
        for (let offset = 0; offset < params.length; offset += columns.length) {
          const row = {};
          columns.forEach((column, index) => { row[column] = params[offset + index]; });
          destination[table].push(row);
        }
        return { rows: [] };
      }
      if (sql.includes('unnest')) {
        const [ids, replyTos, repostTos] = params;
        ids.forEach((id, index) => {
          const row = (destination.posts || []).find((post) => Number(post.id) === Number(id));
          if (row) {
            row.reply_to = replyTos[index];
            row.repost_to = repostTos[index];
          }
        });
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {},
  };
  return {
    async connect() { return client; },
    async query(sql, params) {
      if (sql.includes('COALESCE(MAX(id)')) {
        const table = sql.match(/FROM "(\w+)"/)?.[1];
        const maxId = Math.max(0, ...(destination[table] || []).map((row) => Number(row.id) || 0));
        return { rows: [{ max_id: maxId }] };
      }
      return { rows: [] };
    },
  };
}

test('行指向スナップショットの往復で件数と参照が一致する', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ndjson-migration-'));
  const file = path.join(directory, 'snapshot.ndjson');
  try {
    const source = {
      users: [
        { id: 1, name: 'alice' },
        { id: 2, name: 'bob' },
      ],
      posts: [
        { id: 10, user_id: 1, content: '最初の投稿' },
        { id: 11, user_id: 2, content: '返信です', reply_to: 10 },
      ],
      mod_logs: [
        {
          id: 'log-1', created_at: '2026-01-01T00:00:00.000Z', actor_type: 'admin', actor_id: '1',
          action: 'ban', target_type: 'user', target_id: '2', result: 'success',
        },
      ],
    };
    const destination = {};
    const pool = fakePool(source, destination);

    const exported = await exportPostgresSnapshotToFile(pool, 'postgres', file);
    assert.equal(exported.counts.users, 2);
    assert.equal(exported.counts.posts, 2);
    assert.equal(exported.counts.mod_logs, 1);
    assert.ok(exported.tables_present.includes('users'));

    const summary = await summarizeNdjsonSnapshotFile(file);
    assert.equal(summary.counts.posts, 2);
    assert.ok(summary.tablesPresent.includes('posts'));

    const collected = await collectNdjsonSnapshot(file);
    assert.equal(collected.version, 2);
    assert.equal(collected.tables.users.length, 2);

    const report = await importPostgresSnapshotFromFile(pool, file, { replace: true });
    assert.equal(report.imported.users, 2);
    assert.equal(report.imported.posts, 2);
    assert.equal(destination.users.length, 2);
    assert.equal(destination.posts.length, 2);
    const reply = destination.posts.find((post) => Number(post.id) === 11);
    assert.equal(Number(reply.reply_to), 10);
    assert.equal(fs.existsSync(`${file}.post-refs.tmp`), false);

    // チェックサムが合わないファイルは検証で弾かれる。
    const tampered = path.join(directory, 'tampered.ndjson');
    const content = fs.readFileSync(file, 'utf8').replace('alice', 'carol');
    fs.writeFileSync(tampered, content);
    await assert.rejects(summarizeNdjsonSnapshotFile(tampered), /checksum does not match/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('行指向インポートも replace=true が必須', async () => {
  const pool = fakePool({}, {});
  await assert.rejects(
    importPostgresSnapshotFromFile(pool, '/nonexistent/snapshot.ndjson', { replace: false }),
    /replace=true/,
  );
});

test('同じ出力先の JSON と NDJSON を入れ替えても新しいファイルは私的なまま', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'private-snapshot-'));
  try {
    const json = path.join(directory, 'snapshot.json');
    const ndjson = path.join(directory, 'snapshot.ndjson');
    for (const file of [json, ndjson]) {
      fs.writeFileSync(file, 'previous backup\n');
      if (process.platform !== 'win32') fs.chmodSync(file, 0o644);
    }
    await writeSnapshot(json, { version: 2 });
    assert.equal(fs.readFileSync(json, 'utf8'), '{"version":2}\n');
    const writer = await createNdjsonWriter(ndjson);
    await writer.writeHeader({ version: 3 });
    assert.equal(fs.readFileSync(ndjson, 'utf8'), 'previous backup\n');
    await writer.writeRow('users', { id: 1, name: 'fixture' });
    await writer.finish();
    assert.deepEqual((await collectNdjsonSnapshot(ndjson)).tables.users, [{ id: 1, name: 'fixture' }]);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(json).mode & 0o777, 0o600);
      assert.equal(fs.statSync(ndjson).mode & 0o777, 0o600);
    }
    assert.deepEqual(fs.readdirSync(directory).sort(), ['snapshot.json', 'snapshot.ndjson']);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('行指向エクスポートが完了できなければ既存のバックアップを保持する', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aborted-snapshot-'));
  try {
    const file = path.join(directory, 'snapshot.ndjson');
    fs.writeFileSync(file, 'previous backup\n', { mode: 0o600 });
    const pool = fakePool({ users: [{ id: 1, name: 'fixture' }] }, {});
    const fakeConnect = pool.connect.bind(pool);
    pool.connect = async () => {
      const client = await fakeConnect();
      const fakeQuery = client.query.bind(client);
      client.query = (query, params) => query === 'COMMIT'
        ? Promise.reject(new Error('fixture database disconnected'))
        : fakeQuery(query, params);
      return client;
    };
    await assert.rejects(exportPostgresSnapshotToFile(pool, 'postgres', file), /fixture database disconnected/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'previous backup\n');
    assert.deepEqual(fs.readdirSync(directory), ['snapshot.ndjson']);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
