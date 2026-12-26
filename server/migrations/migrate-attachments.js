#!/usr/bin/env node
'use strict';

// 保存済みポストのアタッチメント形式を新形へ変換する移行コマンド。
// 変換対象を全件列挙し、変換できないデータが1件でもあれば書き込まずに終了する。
//
// Usage:
//   node server/migrations/migrate-attachments.js --file <input.json> [--out <output.json>] [--apply]
//   node server/migrations/migrate-attachments.js --adapter postgres [--apply]
//
// --apply を付けない場合は監査のみ（dry-run）。
// input.json / output.json の形: { "posts": [...], "polls": [...] }

const fs = require('fs');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '../.env') });
const config = require('../config');
const {
  auditDataset,
  convertDataset,
  verifyDataset,
} = require('../services/AttachmentIdMigration');

function parseArguments(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--apply') values.apply = true;
    else if (argument.startsWith('--')) {
      const key = argument.slice(2);
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`${argument} requires a value`);
      values[key] = value;
      index += 1;
    }
  }
  return values;
}

function printReport(title, { stats, unconvertible }) {
  console.log(title);
  console.log(`  posts scanned:            ${stats.postsScanned}`);
  console.log(`  posts targeted:           ${stats.postsTargeted}`);
  console.log(`  posts converted:          ${stats.postsConverted}`);
  console.log(`  attachments converted:    ${stats.attachmentsConverted}`);
  console.log(`  poll attachments added:   ${stats.pollAttachmentsAdded}`);
  console.log(`  references rewritten:     ${stats.referencesRewritten}`);
  console.log(`  view contents recomputed: ${stats.viewContentsRecomputed}`);
  console.log(`  url fields dropped:       ${stats.urlFieldsDropped}`);
  if (unconvertible.length > 0) {
    console.log(`  UNCONVERTIBLE: ${unconvertible.length} item(s)`);
    for (const item of unconvertible) {
      console.log(`    - ${JSON.stringify(item)}`);
    }
  }
}

async function loadFromFile(file) {
  const data = JSON.parse(await fs.promises.readFile(path.resolve(file), 'utf8'));
  return {
    posts: Array.isArray(data.posts) ? data.posts : [],
    polls: Array.isArray(data.polls) ? data.polls : [],
  };
}

async function loadFromPostgres(pool) {
  const { rows: posts } = await pool.query(
    'SELECT id, content, attachments, view_content FROM posts ORDER BY id',
  );
  const { rows: polls } = await pool.query('SELECT id, post_id FROM polls ORDER BY id');
  return { posts, polls };
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const apply = Boolean(options.apply);

  let dataset;
  let pool = null;
  let writeBack = null;

  if (options.file) {
    dataset = await loadFromFile(options.file);
    writeBack = async (convertedPosts) => {
      const byId = new Map(convertedPosts.map((post) => [String(post.id), post]));
      const output = {
        posts: dataset.posts.map((post) => byId.get(String(post.id)) || post),
        polls: dataset.polls,
      };
      const target = path.resolve(options.out || options.file);
      await fs.promises.writeFile(target, `${JSON.stringify(output, null, 2)}\n`);
      return target;
    };
  } else if (options.adapter === 'postgres') {
    const connectionString = process.env.DATABASE_URL
      || config.database.postgres.connectionString
      || process.env.POSTGRES_URL;
    if (!connectionString) {
      throw new Error('PostgreSQL connection is not configured (DATABASE_URL)');
    }
    const { Pool } = require('pg');
    pool = new Pool({ connectionString });
    dataset = await loadFromPostgres(pool);
    writeBack = async (convertedPosts) => {
      const changed = convertedPosts.filter((post) => {
        const original = dataset.posts.find((entry) => String(entry.id) === String(post.id));
        return original && JSON.stringify(original) !== JSON.stringify(post);
      });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const post of changed) {
          await client.query(
            'UPDATE posts SET attachments = $1::jsonb, content = $2, view_content = $3 WHERE id = $4',
            [JSON.stringify(post.attachments), post.content, post.view_content, post.id],
          );
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      return `${changed.length} post(s) updated`;
    };
  } else {
    console.error('Specify --file <input.json> or --adapter postgres');
    process.exit(2);
  }

  try {
    const audit = auditDataset(dataset.posts, dataset.polls);
    printReport(apply ? 'Audit before conversion:' : 'Audit (dry-run):', audit);

    if (audit.unconvertible.length > 0) {
      console.error('Migration aborted: unconvertible data exists. Nothing was written.');
      process.exitCode = 1;
      return;
    }
    if (audit.converted.size === 0) {
      console.log('No conversion targets. Stored data is already in the new form.');
      return;
    }
    if (!apply) {
      console.log('Dry-run only. Re-run with --apply to write the conversion.');
      return;
    }

    const { posts: convertedPosts } = convertDataset(dataset.posts, dataset.polls);
    const destination = await writeBack(convertedPosts);
    console.log(`Conversion written: ${destination}`);

    const after = options.file
      ? { posts: convertedPosts, polls: dataset.polls }
      : await loadFromPostgres(pool);
    const verification = verifyDataset(after.posts, after.polls);
    console.log('Verification after conversion:');
    console.log(`  posts scanned: ${verification.stats.postsScanned}`);
    console.log(`  attachments in posts: ${after.posts.reduce((sum, post) => sum + (Array.isArray(post.attachments) ? post.attachments.length : 0), 0)}`);
    if (!verification.ok) {
      console.error(`  FAILED: ${JSON.stringify(verification.problems)}`);
      process.exitCode = 1;
      return;
    }
    console.log('  OK: no conversion targets remain; all attachments and references are in the new form.');
  } finally {
    if (pool) await pool.end();
  }
}

main().catch((error) => {
  console.error('Migration failed:', error.message);
  if (Array.isArray(error.unconvertible)) {
    for (const item of error.unconvertible) console.error(`  - ${JSON.stringify(item)}`);
  }
  process.exit(1);
});
