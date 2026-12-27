'use strict';

const DatabaseAdapter = require('../DatabaseAdapter');
const { Pool } = require('pg');
const { AttachmentCleanup } = require('./AttachmentCleanup');

const sections = [
	require('./sections/analytics').methods,
	require('./sections/attachments').methods,
	require('./sections/auth').methods,
	require('./sections/calls').methods,
	require('./sections/connect').methods,
	require('./sections/dm').methods,
	require('./sections/extensions').methods,
	require('./sections/groups').methods,
	require('./sections/hub').methods,
	require('./sections/impressions').methods,
	require('./sections/maintenance').methods,
	require('./sections/moderation').methods,
	require('./sections/notes').methods,
	require('./sections/notifications').methods,
	require('./sections/polls').methods,
	require('./sections/postArchive').methods,
	require('./sections/postEvents').methods,
	require('./sections/posts').methods,
	require('./sections/rankings').methods,
	require('./sections/reactions').methods,
	require('./sections/recommendations').methods,
	require('./sections/search').methods,
	require('./sections/social').methods,
	require('./sections/spaces').methods,
	require('./sections/timelines').methods,
	require('./sections/translations').methods,
	require('./sections/trending').methods,
	require('./sections/users').methods,
	require('./sections/visibility').methods,
];

class PostgresAdapter extends DatabaseAdapter {
	supportsNotificationCursor = true;

	constructor(options = {}) {
		super();
		this.attachmentCleanup = new AttachmentCleanup(this);
		this.config = options;
		this.pool = null;
		this.transactionRetries = Math.max(
			0,
			Math.min(10, Math.floor(Number(options.transactionRetries) || 5)),
		);
		this.retryBaseDelayMs = Math.max(
			10,
			Math.min(5000, Math.floor(Number(options.retryBaseDelayMs) || 50)),
		);
		this.groupDmReadCache = new Map();
		this.groupDmReadCacheGeneration = 0;
		this.foryouRelationshipBatchRetryAt = 0;
		this.foryouRelationshipBatchProbePending = false;
		this.supportsGroupDmSendIdempotency = true;
		this.postArchiveStats = {
			shadowChecks: 0,
			shadowMismatches: 0,
			archiveServed: 0,
		};
		this._postBodyArchiveStore = null;
		this._postArchiveUnavailable = false;
	}

	async connect() {
		const connectionString = String(
			this.config.connectionString || process.env.DATABASE_URL || '',
		).trim();

		if (!connectionString) {
			throw new Error('PostgreSQL connection string is required (DATABASE_URL or config.database.postgres.connectionString)');
		}

		let parsedConnectionString;
		try {
			parsedConnectionString = new URL(connectionString);
		} catch (_) {
			throw new Error('Invalid PostgreSQL connection string. Set DATABASE_URL to a complete postgres:// or postgresql:// URL.');
		}
		if (!['postgres:', 'postgresql:'].includes(parsedConnectionString.protocol)) {
			throw new Error('Invalid PostgreSQL connection string protocol. DATABASE_URL must start with postgres:// or postgresql://.');
		}
		if (!parsedConnectionString.hostname && !parsedConnectionString.searchParams.get('host')) {
			throw new Error('Invalid PostgreSQL connection string host. Set a hostname in DATABASE_URL, or use the host query parameter for a local Unix socket.');
		}
		const sslMode = parsedConnectionString.searchParams.get('sslmode');
		if (
			sslMode &&
			!['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full', 'no-verify'].includes(sslMode)
		) {
			throw new Error('Invalid PostgreSQL sslmode. Use disable, allow, prefer, require, verify-ca, verify-full, or no-verify.');
		}

		// poolMax は config 側で安全上限に丸め済み。アダプターを直接構築した場合も
		// 明示指定がなければ 10 を上限にして migration 等の接続枠を残す。
		const explicitPoolMax = Math.floor(Number(this.config.poolMax));
		const requestedPoolMax = Number.isFinite(explicitPoolMax) && explicitPoolMax > 0
			? explicitPoolMax
			: Math.min(Math.floor(Number(this.config.poolSize)) || 10, 10);
		const poolMax = Math.max(1, Math.min(100, requestedPoolMax));
		const poolMin = Math.min(poolMax, Math.max(1, Number(this.config.poolMin) || 2));
		const poolOptions = {
			connectionString,
			max: poolMax,
			min: poolMin,
			idleTimeoutMillis: this.config.poolIdleTimeoutMs || 300000,
			connectionTimeoutMillis: this.config.connectionTimeoutMs || 10000,
			maxLifetimeSeconds: this.config.poolMaxLifetimeSeconds || 1800,
			keepAlive: true,
			keepAliveInitialDelayMillis: 10000,
		};
		if (this.config.sslCa) {
			poolOptions.ssl = { ca: this.config.sslCa, rejectUnauthorized: true };
		} else if (this.config.ssl === true) {
			poolOptions.ssl = { rejectUnauthorized: false };
		} else if (sslMode && ['verify-full', 'verify-ca', 'require', 'prefer', 'allow'].includes(sslMode)) {
			// verify-full/verify-ca では明示的なCA証明書なしに pg v8 がハングするため、
			// システムのCA束を優先し、なければ Node.js のデフォルトに委ねる。
			const fs = require('fs');
			const SYSTEM_CA_PATHS = [
				'/etc/ssl/certs/ca-certificates.crt',   // Debian/Ubuntu
				'/etc/pki/tls/certs/ca-bundle.crt',     // RHEL/CentOS
				'/etc/ssl/ca-bundle.pem',                // OpenSUSE
			];
			let systemCa = null;
			for (const caPath of SYSTEM_CA_PATHS) {
				try { systemCa = fs.readFileSync(caPath); break; } catch (_) {}
			}
			poolOptions.ssl = systemCa
				? { ca: systemCa, rejectUnauthorized: ['verify-full', 'verify-ca'].includes(sslMode) }
				: { rejectUnauthorized: false };
		}
		this.pool = new Pool(poolOptions);

		let client;
		const warmupClients = [];
		try {
			client = await this.pool.connect();
			await client.query('SELECT 1');
			client.release();
			client = null;

			await Promise.all(Array.from({ length: poolMin }, async () => {
				const warmupClient = await this.pool.connect();
				warmupClients.push(warmupClient);
			}));
			for (const warmupClient of warmupClients.splice(0)) warmupClient.release();
		} catch (error) {
			await this.pool.end();
			this.pool = null;
			if (['EAI_AGAIN', 'ENOTFOUND'].includes(error?.code)) {
				throw new Error(`PostgreSQL host "${error.hostname || 'unknown'}" could not be resolved. Check DATABASE_URL and set the complete database connection URL, not a name such as "base".`);
			}
			throw error;
		} finally {
			client?.release();
			for (const warmupClient of warmupClients.splice(0)) warmupClient.release();
		}

		console.log(`[PostgresAdapter] Connected to PostgreSQL (pool ${poolMin}-${poolMax})`);
	}

	async disconnect() {
		if (this.pool) {
			await this.pool.end();
			this.pool = null;
			console.log('[PostgresAdapter] Disconnected from PostgreSQL');
		}
	}

	_isRetryableTransactionError(error) {
		if (!error) return false;
		if (error.code === '40001' || error.code === '40P01') return true;
		const msg = String(error.message || '');
		return /restart transaction|transaction retry|retry transaction|could not serialize|deadlock detected/i.test(msg);
	}

	async _waitForTransactionRetry(attempt) {
		const jitter = Math.floor(Math.random() * 50);
		const delay = Math.min(
			2000,
			this.retryBaseDelayMs * (2 ** Math.max(0, attempt - 1)) + jitter,
		);
		await new Promise((resolve) => setTimeout(resolve, delay));
	}

	async _withTransaction(operation) {
		let lastError;
		for (let attempt = 0; attempt <= this.transactionRetries; attempt += 1) {
			const client = await this.pool.connect();
			let started = false;
			try {
				await client.query('BEGIN');
				started = true;
				const result = await operation(client);
				await client.query('COMMIT');
				return result;
			} catch (error) {
				lastError = error;
				if (started) {
					try {
						await client.query('ROLLBACK');
					} catch (_) {
						// Ignored to preserve original error
					}
				}
				if (
					!this._isRetryableTransactionError(error) ||
					attempt >= this.transactionRetries
				) {
					throw error;
				}
				await this._waitForTransactionRetry(attempt + 1);
			} finally {
				client.release();
			}
		}
		throw lastError;
	}
	async queryCollection(operation, ...values) {
		const { collectionQuery } = require('../collectionQueries');
		const { rows } = await this.pool.query(collectionQuery(operation), values);
		return rows;
	}

}

for (const methods of sections) {
	const descriptors = Object.getOwnPropertyDescriptors(methods);
	for (const descriptor of Object.values(descriptors)) {
		descriptor.enumerable = false;
	}
	Object.defineProperties(PostgresAdapter.prototype, descriptors);
}

require('../reputation').installPostgres(PostgresAdapter);
require('../trustV2').installPostgres(PostgresAdapter);
module.exports = PostgresAdapter;
