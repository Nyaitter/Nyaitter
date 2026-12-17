'use strict';

const crypto = require('crypto');
const fs = require('fs');
const readline = require('readline');
const { once } = require('node:events');
const { finished } = require('node:stream/promises');
const { createPrivateOutputFile } = require('../utils/privateOutputFile');

// スナップショット v3 の行指向形式。1行目がヘッダー、続く行が
// { table, row }、最終行が { checksum }。チェックサムは最終行より前の
// 全行（改行込み）に対する sha256 で、読み書きしながら逐次計算する。
const NDJSON_FORMAT = 'nyaitter-snapshot-ndjson';

function isNdjsonHeader(value) {
  return Boolean(value) && typeof value === 'object' && value.format === NDJSON_FORMAT;
}

async function createNdjsonWriter(filePath) {
  const output = await createPrivateOutputFile(filePath);
  const stream = fs.createWriteStream(output.temporaryPath, { flags: 'wx', mode: 0o600 });
  const hash = crypto.createHash('sha256');
  let failure = null;
  stream.on('error', (error) => { failure = error; });
  try {
    await once(stream, 'open');
  } catch (error) {
    await output.discard();
    throw error;
  }

  async function writeLine(value) {
    if (failure) throw failure;
    const line = `${JSON.stringify(value)}\n`;
    hash.update(line);
    if (!stream.write(line)) {
      await new Promise((resolve, reject) => {
        const onDrain = () => { stream.removeListener('error', onError); resolve(); };
        const onError = (error) => { stream.removeListener('drain', onDrain); reject(error); };
        stream.once('drain', onDrain);
        stream.once('error', onError);
      });
    }
    if (failure) throw failure;
  }

  return {
    writeHeader: (header) => writeLine({ format: NDJSON_FORMAT, ...header }),
    writeRow: (table, row) => writeLine({ table, row }),
    async finish() {
      if (failure) throw failure;
      const checksum = hash.digest('hex');
      const closed = finished(stream, { cleanup: true });
      stream.end(`${JSON.stringify({ checksum })}\n`);
      await closed;
      await output.publish();
      await output.discard();
      return checksum;
    },
    async abort() {
      const closed = finished(stream, { cleanup: true }).catch(() => {});
      stream.destroy();
      await closed;
      await output.discard();
    },
  };
}

// ファイルを1行ずつ読み、ヘッダーと行をコールバックへ渡す。
// チェックサムは読みながら検証し、不一致なら例外にする。
async function scanNdjsonSnapshot(filePath, { onHeader, onRow } = {}) {
  const input = fs.createReadStream(filePath, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const hash = crypto.createHash('sha256');
  let header = null;
  let checksum = null;
  let rowCount = 0;
  for await (const line of lines) {
    if (!line) continue;
    if (checksum !== null) throw new Error('Migration snapshot has content after the checksum line');
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error('Migration snapshot contains an invalid JSON line');
    }
    if (!header) {
      if (!isNdjsonHeader(parsed)) throw new Error('Migration snapshot is not in NDJSON format');
      header = parsed;
      hash.update(`${line}\n`);
      if (onHeader) await onHeader(header);
      continue;
    }
    if (typeof parsed.checksum === 'string' && !parsed.table) {
      checksum = parsed.checksum;
      continue;
    }
    if (typeof parsed.table !== 'string' || !('row' in parsed)) {
      throw new Error('Migration snapshot contains an invalid row line');
    }
    hash.update(`${line}\n`);
    rowCount += 1;
    if (onRow) await onRow(parsed.table, parsed.row);
  }
  if (!header) throw new Error('Migration snapshot is empty');
  if (checksum === null) throw new Error('Migration snapshot is missing its checksum');
  if (hash.digest('hex') !== checksum) throw new Error('Migration snapshot checksum does not match');
  return { header, rowCount };
}

// NDJSON を従来のオブジェクト形式へ集め直す。小規模な宛先
// （InMemory / D1）向けで、大規模な PostgreSQL 宛先では使わない。
async function collectNdjsonSnapshot(filePath) {
  const tables = {};
  const { header } = await scanNdjsonSnapshot(filePath, {
    onRow: (table, row) => {
      if (!tables[table]) tables[table] = [];
      tables[table].push(row);
    },
  });
  return {
    // オブジェクト形式としての版は2。3は行指向の伝送形式の版。
    version: 2,
    created_at: header.created_at,
    source_adapter: header.source_adapter,
    tables_present: header.tables_present,
    mod_logs_present: header.mod_logs_present,
    excluded_tables: header.excluded_tables,
    ...(header.skipped_columns ? { skipped_columns: header.skipped_columns } : {}),
    tables,
  };
}

module.exports = {
  NDJSON_FORMAT,
  isNdjsonHeader,
  createNdjsonWriter,
  scanNdjsonSnapshot,
  collectNdjsonSnapshot,
};
