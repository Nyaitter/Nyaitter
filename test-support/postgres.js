'use strict';

const { randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Client } = require('pg');
const PostgresAdapter = require('../server/adapters/database/postgres/PostgresAdapter');

async function createTestDatabase(t, port) {
  const base = `postgresql://test@127.0.0.1:${port}/`;
  const name = 'ny_test_' + randomBytes(8).toString('hex');
  const connectionString = base + name;
  const admin = new Client({ connectionString: base + 'postgres' });
  const db = new PostgresAdapter({ connectionString });
  let created = false;
  await admin.connect();
  t.after(async () => {
    try {
      db.attachmentCleanup.stop();
      await db.disconnect();
      if (created) await admin.query('DROP DATABASE ' + name);
    } finally {
      await admin.end();
    }
  });
  await admin.query('CREATE DATABASE ' + name);
  created = true;
  const migrate = (...args) => execFileSync(process.execPath, [require.resolve('../server/migrations/migrate'), ...args], {
    env: { ...process.env, DB_ADAPTER: 'postgres', DATABASE_URL: connectionString },
    stdio: 'pipe',
  });
  return { db, migrate };
}

module.exports = { createTestDatabase };
