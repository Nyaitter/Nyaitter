#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  TABLES,
  normalizeAdapterName,
  createAdapter,
  writeSnapshot,
  readSnapshot,
} = require('../services/DataMigrationService');
const {
  exportPostgresSnapshotToFile,
  importPostgresSnapshotFromFile,
  summarizeNdjsonSnapshotFile,
} = require('../services/DataMigrationSql');
const { isNdjsonHeader, collectNdjsonSnapshot } = require('../services/DataMigrationStream');
const { requestOperatorCommand } = require('../utils/operatorControl');

function usage() {
  console.log(`Nyaitter Data Migration

Usage:
  npm run migrate:data -- --from <adapter> --to <adapter> --replace --output <snapshot.json>
  npm run migrate:data -- --from <adapter> --output <snapshot.json>
  npm run migrate:data -- --to <adapter> --input <snapshot.json> --replace

Adapters:
  memory, postgres, d1

Connection settings:
  NYAITTER_DATA_SOURCE_DATABASE_URL
  NYAITTER_DATA_SOURCE_D1_WORKER_URL
  NYAITTER_DATA_SOURCE_D1_WORKER_TOKEN
  NYAITTER_DATA_DESTINATION_DATABASE_URL
  NYAITTER_DATA_DESTINATION_D1_WORKER_URL
  NYAITTER_DATA_DESTINATION_D1_WORKER_TOKEN

InMemory source or destination:
  NYAITTER_DATA_SOURCE_OPERATOR_SOCKET
  NYAITTER_DATA_DESTINATION_OPERATOR_SOCKET

The destination is replaced only when --replace is supplied. Keep the output snapshot until the new database is verified.`);
}

function parseArguments(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') values.help = true;
    else if (argument === '--replace') values.replace = true;
    else if (argument.startsWith('--')) {
      const key = argument.slice(2);
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`${argument} requires a value`);
      values[key] = value;
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return values;
}

function countTables(snapshot) {
  const counts = Object.fromEntries(Object.entries(snapshot.tables).map(([table, rows]) => [table, rows.length]));
  // スナップショットに含まれないテーブルは宛先で保持される。「0件になる」と誤解しないよう比較対象から外す。
  const included = Array.isArray(snapshot.tables_present) ? snapshot.tables_present : null;
  if (included) {
    for (const table of Object.keys(counts)) if (!included.includes(table)) delete counts[table];
  } else if (snapshot.mod_logs_present === false) {
    delete counts.mod_logs;
  }
  return counts;
}

function sameCounts(left, right) {
  return Object.keys(left).every((table) => Number(left[table] || 0) === Number(right[table] || 0));
}

// 件数比較の詳細。不一致になったテーブルと、比較しなかったテーブルを分けて返す。
function compareCounts(sourceCounts, destinationCounts, snapshot) {
  const mismatched = [];
  const compared = [];
  for (const [table, count] of Object.entries(sourceCounts)) {
    compared.push(table);
    if (Number(count || 0) !== Number(destinationCounts[table] || 0)) {
      mismatched.push({ table, source: Number(count || 0), destination: Number(destinationCounts[table] || 0) });
    }
  }
  const included = Array.isArray(snapshot?.tables_present) ? snapshot.tables_present : null;
  const preserved = included ? Object.keys(destinationCounts).filter((table) => !included.includes(table)) : [];
  return { mismatched, compared, preserved };
}

function socketFor(prefix) {
  return process.env[`NYAITTER_DATA_${prefix}_OPERATOR_SOCKET`] || undefined;
}

// 従来形式のスナップショットから、CLI が必要とする要約だけを取り出す。
function summarizeSnapshot(snapshot) {
  return {
    format: 'json',
    snapshot,
    source_adapter: snapshot.source_adapter || null,
    tables_present: Array.isArray(snapshot.tables_present) ? snapshot.tables_present : null,
    preserved_tables: snapshot.tables_present
      ? Object.keys(snapshot.tables).filter((table) => !snapshot.tables_present.includes(table))
      : [],
    excluded_tables: snapshot.excluded_tables || [],
    skipped_columns: snapshot.skipped_columns || {},
    counts: countTables(snapshot),
  };
}

function summarizeNdjson(header, counts, tablesPresent) {
  return {
    format: 'ndjson',
    snapshot: null,
    source_adapter: header.source_adapter || null,
    tables_present: tablesPresent,
    preserved_tables: TABLES.filter((table) => !tablesPresent.includes(table)),
    excluded_tables: header.excluded_tables || [],
    skipped_columns: header.skipped_columns || {},
    counts: Object.fromEntries(TABLES.map((table) => [table, counts[table] || 0])),
  };
}

async function summarizeSnapshotFile(snapshotFile) {
  const firstLine = await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(snapshotFile, { encoding: 'utf8' });
    let buffer = '';
    stream.on('data', (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf('\n');
      if (index >= 0) {
        stream.destroy();
        resolve(buffer.slice(0, index));
      }
    });
    stream.on('end', () => resolve(buffer));
    stream.on('error', reject);
  });
  let header = null;
  try { header = JSON.parse(firstLine); } catch { header = null; }
  if (isNdjsonHeader(header)) {
    const { header: scanned, counts, tablesPresent } = await summarizeNdjsonSnapshotFile(snapshotFile);
    return summarizeNdjson(scanned, counts, tablesPresent);
  }
  return summarizeSnapshot(await readSnapshot(snapshotFile));
}

async function exportFromAdapter(adapterName, snapshotFile) {
  if (adapterName === 'memory') {
    const response = await requestOperatorCommand(
      { action: 'export-data', filePath: snapshotFile },
      { socketPath: socketFor('SOURCE') },
    );
    if (!response?.ok) throw new Error(response?.error || 'Unable to export InMemory data');
    return summarizeSnapshot(await readSnapshot(snapshotFile));
  }
  const adapter = createAdapter(adapterName, 'NYAITTER_DATA_SOURCE');
  await adapter.connect();
  try {
    if (adapterName === 'postgres') {
      // 大規模データでは全件をメモリに載せられないため、ファイルへ直接書き出す。
      const exported = await exportPostgresSnapshotToFile(adapter.pool, 'postgres', snapshotFile);
      return summarizeNdjson(
        { source_adapter: exported.source_adapter, excluded_tables: exported.excluded_tables, skipped_columns: exported.skipped_columns },
        exported.counts,
        exported.tables_present,
      );
    }
    const snapshot = await adapter.exportDataSnapshot();
    await writeSnapshot(snapshotFile, snapshot);
    return summarizeSnapshot(await readSnapshot(snapshotFile));
  } finally {
    await adapter.disconnect();
  }
}

async function importToAdapter(adapterName, summary, snapshotFile) {
  if (adapterName === 'memory') {
    const response = await requestOperatorCommand(
      { action: 'import-data', filePath: snapshotFile, replace: true },
      { socketPath: socketFor('DESTINATION') },
    );
    if (!response?.ok) throw new Error(response?.error || 'Unable to import InMemory data');
    return response.counts || {};
  }
  const adapter = createAdapter(adapterName, 'NYAITTER_DATA_DESTINATION');
  await adapter.connect();
  try {
    if (adapterName === 'postgres' && summary.format === 'ndjson') {
      return await importPostgresSnapshotFromFile(adapter.pool, snapshotFile, { replace: true });
    }
    const snapshot = summary.snapshot || await readSnapshot(snapshotFile);
    return await adapter.importDataSnapshot(snapshot, { replace: true });
  } finally {
    await adapter.disconnect();
  }
}

// 検証用の再エクスポート。件数だけを返す。
async function exportCountsFromDestination(adapterName, snapshotFile) {
  if (adapterName === 'memory') {
    const response = await requestOperatorCommand(
      { action: 'export-data', filePath: snapshotFile },
      { socketPath: socketFor('DESTINATION') },
    );
    if (!response?.ok) throw new Error(response?.error || 'Unable to verify InMemory data');
    return countTables(await readSnapshot(snapshotFile));
  }
  const adapter = createAdapter(adapterName, 'NYAITTER_DATA_DESTINATION');
  await adapter.connect();
  try {
    if (adapterName === 'postgres') {
      const exported = await exportPostgresSnapshotToFile(adapter.pool, 'postgres', snapshotFile);
      return Object.fromEntries(TABLES.map((table) => [table, exported.counts[table] || 0]));
    }
    const snapshot = await adapter.exportDataSnapshot();
    await writeSnapshot(snapshotFile, snapshot);
    return countTables(await readSnapshot(snapshotFile));
  } finally {
    await adapter.disconnect();
  }
}

// 行指向形式は PostgreSQL 宛先だけが直接読める。他の宛先では
// 従来形式へ集め直してから渡す。
async function materializeJsonSnapshot(summary, snapshotFile) {
  if (summary.format !== 'ndjson') return { summary, snapshotFile };
  const collected = await collectNdjsonSnapshot(snapshotFile);
  const jsonFile = `${snapshotFile}.json`;
  await writeSnapshot(jsonFile, collected);
  return { summary: summarizeSnapshot(await readSnapshot(jsonFile)), snapshotFile: jsonFile };
}

async function main() {
  const args = parseArguments(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }

  const from = args.from ? normalizeAdapterName(args.from) : null;
  const to = args.to ? normalizeAdapterName(args.to) : null;
  const input = args.input ? path.resolve(args.input) : null;
  const output = args.output ? path.resolve(args.output) : null;

  if (!from && !input) throw new Error('Specify --from or --input');
  if (!to && !output) throw new Error('Specify --to or --output');
  if (to && args.replace !== true) throw new Error('Destination replacement requires --replace');
  if (input && output && input === output) throw new Error('--input and --output must use different files');

  const snapshotFile = output || input || path.join(os.tmpdir(), `nyaitter-data-migration-${Date.now()}.json`);
  let summary = input ? await summarizeSnapshotFile(input) : await exportFromAdapter(from, snapshotFile);
  let effectiveSnapshotFile = snapshotFile;
  if (to && to !== 'postgres' && summary.format === 'ndjson') {
    const materialized = await materializeJsonSnapshot(summary, snapshotFile);
    summary = materialized.summary;
    effectiveSnapshotFile = materialized.snapshotFile;
  }
  const sourceCounts = summary.counts;
  const preserved = summary.preserved_tables;
  const excludedTables = (summary.excluded_tables || []).map((entry) => entry.table);
  const skippedColumns = summary.skipped_columns || {};

  if (!to) {
    console.log(JSON.stringify({
      action: 'export',
      snapshot: snapshotFile,
      counts: sourceCounts,
      preserved,
      excluded_tables: excludedTables,
      skipped_columns: skippedColumns,
    }, null, 2));
    return;
  }

  const importReport = await importToAdapter(to, summary, effectiveSnapshotFile);
  const verificationFile = path.join(os.tmpdir(), `nyaitter-data-migration-verify-${Date.now()}.json`);
  const destinationCounts = await exportCountsFromDestination(to, verificationFile);
  const comparison = compareCounts(sourceCounts, destinationCounts, summary);
  if (comparison.mismatched.length) {
    throw new Error(`Destination row-count verification failed: ${JSON.stringify({
      mismatched: comparison.mismatched,
      sourceCounts,
      destinationCounts,
    })}`);
  }
  console.log(JSON.stringify({
    action: 'migrate',
    from: from || summary.source_adapter,
    to,
    snapshot: snapshotFile,
    counts: destinationCounts,
    compared_tables: comparison.compared.length,
    // スナップショットに含めず宛先に残したテーブル。件数比較の対象外であることを明示する。
    preserved_tables: preserved,
    // 置換で親行が消えたため CASCADE で連鎖削除されたテーブル。
		cascaded_tables: importReport?.cascaded_tables || [],
		// 置換/CASCADE とは独立した移行処理で空にしたテーブル。
		cleared_tables: importReport?.cleared_tables || [],
    // 移行対象外と決めたテーブル（理由付き）。黙って落ちていないことを示す。
    excluded_tables: excludedTables,
    skipped_columns: skippedColumns,
    import_report: importReport,
  }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Data migration failed: ${error.message}`);
    process.exit(1);
  });
}

module.exports = { countTables, sameCounts, compareCounts };
