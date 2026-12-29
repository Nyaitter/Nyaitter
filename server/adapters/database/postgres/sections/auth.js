'use strict';
const { assertOrdinaryUserId } = require('../../../../utils/userIds');


const crypto = require('crypto');
const appConfig = require('../../../../config');
const { isImposter } = require('../../../../services/ImposterService');
const { parseJsonSafe, toIsoString } = require('./rowUtils');
const { normalizeUserRow } = require('./userRows');

function isSignupInviteHash(value) {
	return typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value);
}

function signupInviteIssueError(code, details = {}) {
	return Object.assign(new Error(code), { code, ...details });
}

function authProviderAlreadyLinkedError() {
	return Object.assign(new Error('この認証情報は既に他のアカウントに紐付けられています。'), {
		status: 409, code: 'auth_provider_already_linked',
	});
}

function mapSession(session) {
	if (!session) return null;
	const id = String(session.session_id || session.id);
	const userId = Number(session.user_id ?? session.userId);
	const expiresAt = toIsoString(session.expires_at || session.expiresAt);
	const createdAt = toIsoString(session.created_at || session.createdAt);
	const ipHash = session.ip_hash ?? session.ipHash ?? null;
	const ipMasked = session.ip_masked ?? session.ipMasked ?? '旧セッション';
	const userAgent = session.user_agent ?? session.userAgent ?? '不明な端末';

	return {
		id,
		session_id: id,
		token: session.token,
		userId,
		user_id: userId,
		expiresAt,
		expires_at: expiresAt,
		createdAt,
		created_at: createdAt,
		ipHash,
		ip_hash: ipHash,
		ipMasked,
		ip_masked: ipMasked,
		userAgent,
		user_agent: userAgent,
	};
}

function mapLoginApproval(approval) {
	if (!approval) return null;
	return {
		id: String(approval.id),
		userId: Number(approval.user_id ?? approval.userId),
		ipHash: approval.ip_hash ?? approval.ipHash ?? null,
		ipMasked: approval.ip_masked ?? approval.ipMasked ?? '不明なIPアドレス',
		userAgent: approval.user_agent ?? approval.userAgent ?? '不明な端末',
		authProvider: approval.auth_provider ?? approval.authProvider ?? null,
		pollTokenHash: String(approval.poll_token_hash ?? approval.pollTokenHash ?? ''),
		status: String(approval.status || 'pending'),
		createdAt: toIsoString(approval.created_at ?? approval.createdAt),
		expiresAt: toIsoString(approval.expires_at ?? approval.expiresAt),
		decidedAt: toIsoString(approval.decided_at ?? approval.decidedAt),
		consumedAt: toIsoString(approval.consumed_at ?? approval.consumedAt),
	};
}

function mapDeviceLoginRequest(request) {
	if (!request) return null;
	return {
		id: String(request.id),
		codeHash: String(request.code_hash ?? request.codeHash ?? ''),
		userId: request.user_id ?? request.userId ?? null,
		ipHash: request.ip_hash ?? request.ipHash ?? null,
		ipMasked: request.ip_masked ?? request.ipMasked ?? '不明なIPアドレス',
		userAgent: request.user_agent ?? request.userAgent ?? '不明な端末',
		pollTokenHash: String(request.poll_token_hash ?? request.pollTokenHash ?? ''),
		status: String(request.status || 'pending'),
		createdAt: toIsoString(request.created_at ?? request.createdAt),
		expiresAt: toIsoString(request.expires_at ?? request.expiresAt),
		decidedAt: toIsoString(request.decided_at ?? request.decidedAt),
		consumedAt: toIsoString(request.consumed_at ?? request.consumedAt),
	};
}

function mapAccountRecovery(row) {
	if (!row) return null;
	return {
		id: String(row.id),
		userId: Number(row.user_id ?? row.userId),
		ipHash: row.ip_hash ?? row.ipHash ?? null,
		ipMasked: row.ip_masked ?? row.ipMasked ?? '不明なIPアドレス',
		userAgent: row.user_agent ?? row.userAgent ?? '不明な端末',
		authProvider: row.auth_provider ?? row.authProvider ?? null,
		requestTokenHash: String(row.request_token_hash ?? row.requestTokenHash ?? ''),
		status: String(row.status || 'waiting'),
		trustScore: Number(row.trust_score ?? row.trustScore ?? 0),
		waitUntil: toIsoString(row.wait_until ?? row.waitUntil),
		startedAt: toIsoString(row.started_at ?? row.startedAt),
		lastNotifiedAt: toIsoString(row.last_notified_at ?? row.lastNotifiedAt),
		notifiedCount: Number(row.notified_count ?? row.notifiedCount ?? 0),
		decidedAt: toIsoString(row.decided_at ?? row.decidedAt),
		decidedBy: row.decided_by ?? row.decidedBy ?? null,
		consumedAt: toIsoString(row.consumed_at ?? row.consumedAt),
	};
}

function mapBlockedLoginIp(row) {
	if (!row) return null;
	return {
		userId: Number(row.user_id ?? row.userId),
		ipHash: row.ip_hash ?? row.ipHash ?? null,
		ipMasked: row.ip_masked ?? row.ipMasked ?? '不明なIPアドレス',
		reason: row.reason ?? null,
		sourceRecoveryId: row.source_recovery_id ?? row.sourceRecoveryId ?? null,
		createdAt: toIsoString(row.created_at ?? row.createdAt),
	};
}

const methods = {
	async getUserByExternalId(authProvider, externalId) {
		if (!authProvider || externalId == null) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM users WHERE auth_provider = $1 AND external_id = $2 LIMIT 1',
			[String(authProvider), String(externalId)],
		);
		const user = normalizeUserRow(rows[0]);
		if (user) this._setCachedUser(user);
		return user;
	},

	async getUserAuthProviders(userId) {
		const targetId = Number(userId);
		const user = await this.getUserById(targetId);
		if (!user) return [];

		const { rows } = await this.pool.query(
			'SELECT id, user_id AS "userId", provider, provider_user_id AS "providerUserId", provider_profile AS "providerProfile", created_at AS "createdAt" FROM user_auth_providers WHERE user_id = $1 ORDER BY id ASC',
			[targetId],
		);

		const records = rows.map((r) => ({
			id: r.id,
			userId: r.userId,
			provider: r.provider,
			providerUserId: r.providerUserId,
			providerProfile: typeof r.providerProfile === 'string' ? JSON.parse(r.providerProfile) : (r.providerProfile || {}),
			createdAt: r.createdAt,
		}));

		const hasScratch = records.some((r) => String(r.provider).toLowerCase() === 'scratch');
		if (!hasScratch && user.scid) {
			records.unshift({
				id: 0,
				userId: targetId,
				provider: 'scratch',
				providerUserId: user.scid,
				providerProfile: { username: user.scid },
				isPrimary: records.length === 0,
				createdAt: user.created_at || new Date(),
			});
		}
		// users の auth_provider/external_id も、紐づけ行が無い場合の有効なログイン方法として一覧に含める。
		// 一覧から消すと、解除ガードや設定画面の表示が実態とズレる。
		const hasExternal = records.some((r) => String(r.provider).toLowerCase() === String(user.auth_provider || '').toLowerCase()
			&& String(r.providerUserId) === String(user.external_id));
		if (!hasExternal && user.auth_provider && user.external_id) {
			records.push({
				id: 0,
				userId: targetId,
				provider: user.auth_provider,
				providerUserId: user.external_id,
				providerProfile: user.external_profile || {},
				isPrimary: records.length === 0,
				createdAt: user.created_at || new Date(),
			});
		}

		return records;
	},

	// 認証プロバイダの紐づけ行そのものを返す（保存済みプロファイルが必要な
	// 検証フロー用）。紐づけ行が無い場合は users 側の主方式としての保存分も見る。
	async getAuthProviderRecord(provider, providerUserId) {
		if (!provider || providerUserId == null) return null;
		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();

		const { rows } = await this.pool.query(
			`SELECT user_id, provider_profile FROM user_auth_providers
			 WHERE LOWER(provider) = $1 AND LOWER(provider_user_id) = $2
			 LIMIT 1`,
			[normProvider, normUserId.toLowerCase()],
		);
		if (rows[0]) {
			const profile = typeof rows[0].provider_profile === 'string'
				? parseJsonSafe(rows[0].provider_profile, {})
				: (rows[0].provider_profile || {});
			return { userId: Number(rows[0].user_id), providerProfile: profile };
		}

		const { rows: userRows } = await this.pool.query(
			'SELECT id, external_profile FROM users WHERE auth_provider = $1 AND external_id = $2 LIMIT 1',
			[normProvider, normUserId],
		);
		if (userRows[0]) {
			const profile = typeof userRows[0].external_profile === 'string'
				? parseJsonSafe(userRows[0].external_profile, {})
				: (userRows[0].external_profile || {});
			return { userId: Number(userRows[0].id), providerProfile: profile };
		}
		return null;
	},

	async updateAuthProviderProfile(provider, providerUserId, providerProfile) {
		if (!provider || providerUserId == null) return;
		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();
		const profileJson = JSON.stringify(providerProfile || {});

		const { rowCount } = await this.pool.query(
			`UPDATE user_auth_providers SET provider_profile = $3::jsonb
			 WHERE LOWER(provider) = $1 AND LOWER(provider_user_id) = $2`,
			[normProvider, normUserId.toLowerCase(), profileJson],
		);
		if (!rowCount) {
			const { rows } = await this.pool.query(
				`UPDATE users SET external_profile = $3::jsonb
				 WHERE auth_provider = $1 AND external_id = $2
				 RETURNING id`,
				[normProvider, normUserId, profileJson],
			);
			if (rows[0]) this._updateCachedUser(rows[0].id, { external_profile: providerProfile || {} });
		}
	},

	async findUserByAuthProvider(provider, providerUserId) {
		if (!provider || providerUserId == null) return null;
		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();

		const { rows } = await this.pool.query(
			`SELECT u.* FROM users u
			 JOIN user_auth_providers p ON u.id = p.user_id
			 WHERE LOWER(p.provider) = $1 AND LOWER(p.provider_user_id) = $2
			 LIMIT 1`,
			[normProvider, normUserId.toLowerCase()],
		);

		if (rows.length > 0) return normalizeUserRow(rows[0]);

		if (normProvider === 'scratch' || normProvider === 'local') {
			const userByScid = await this.getUserByScid(normUserId);
			if (userByScid) return userByScid;
		}

		const userByExt = await this.getUserByExternalId(normProvider, normUserId);
		if (userByExt) return userByExt;

		return null;
	},

	async linkAuthProvider(userId, provider, providerUserId, providerProfile = {}) {
		const targetId = Number(userId);
		const normProvider = String(provider).toLowerCase();
		const normUserId = String(providerUserId).trim();

		const existingUser = await this.findUserByAuthProvider(normProvider, normUserId);
		if (existingUser && existingUser.id !== targetId) {
			throw authProviderAlreadyLinkedError();
		}

		const profileJson = JSON.stringify(providerProfile || {});
		const { rows } = await this.pool.query(
			`INSERT INTO user_auth_providers (user_id, provider, provider_user_id, provider_profile, created_at)
			 VALUES ($1, $2, $3, $4::jsonb, NOW())
			 ON CONFLICT (provider, provider_user_id) DO UPDATE SET provider_profile = EXCLUDED.provider_profile
			 WHERE user_auth_providers.user_id = EXCLUDED.user_id
			 RETURNING id, user_id AS "userId", provider, provider_user_id AS "providerUserId", provider_profile AS "providerProfile", created_at AS "createdAt"`,
			[targetId, normProvider, normUserId, profileJson],
		);

		if (!rows.length) {
			throw authProviderAlreadyLinkedError();
		}
		if (normProvider === 'scratch') {
			await this.pool.query(
				'UPDATE users SET scid = COALESCE(scid, $1) WHERE id = $2',
				[normUserId, targetId],
			);
		}
		if (normProvider === 'scratch') this._updateCachedUser(targetId, { scid: normUserId });

		const r = rows[0];
		return {
			id: r.id,
			userId: r.userId,
			provider: r.provider,
			providerUserId: r.providerUserId,
			providerProfile: typeof r.providerProfile === 'string' ? JSON.parse(r.providerProfile) : (r.providerProfile || {}),
			createdAt: r.createdAt,
		};
	},

	async unlinkAuthProvider(userId, provider, providerUserId = null) {
		const targetId = Number(userId);
		const normProvider = String(provider).toLowerCase();
		const linkedProviders = await this.getUserAuthProviders(targetId);

		if (linkedProviders.length <= 1) {
			const err = new Error('最後のログイン方法を解除することはできません。アカウントには最低1つのログイン方法が必要です。');
			err.status = 400;
			err.code = 'cannot_unlink_last_provider';
			throw err;
		}

		if (providerUserId != null) {
			await this.pool.query(
				'DELETE FROM user_auth_providers WHERE user_id = $1 AND LOWER(provider) = $2 AND LOWER(provider_user_id) = $3',
				[targetId, normProvider, String(providerUserId).toLowerCase()],
			);
		} else {
			await this.pool.query(
				'DELETE FROM user_auth_providers WHERE user_id = $1 AND LOWER(provider) = $2',
				[targetId, normProvider],
			);
		}

		if (normProvider === 'scratch') {
			await this.pool.query(
				'UPDATE users SET scid = NULL WHERE id = $1',
				[targetId],
			);
		}
		if (normProvider === 'scratch') this._updateCachedUser(targetId, { scid: null });

		return { success: true };
	},

	async revokeAuthProvider(userId, provider) {
		const targetId = Number(userId);
		const normProvider = String(provider || '').toLowerCase();
		if (!normProvider) return { revoked: false, reason: 'invalid_provider' };

		const linkedProviders = await this.getUserAuthProviders(targetId);
		const remaining = linkedProviders.filter((p) => String(p.provider).toLowerCase() !== normProvider);
		if (linkedProviders.length <= 1 || remaining.length < 1) {
			return { revoked: false, reason: 'last_provider' };
		}

		await this.pool.query(
			'DELETE FROM user_auth_providers WHERE user_id = $1 AND LOWER(provider) = $2',
			[targetId, normProvider],
		);

		const user = await this.getUserById(targetId);
		const fallback = remaining[0];
		const sets = [];
		const values = [];
		let idx = 1;
		if (normProvider === 'scratch' && user?.scid) {
			sets.push('scid = NULL');
		}
		// primaryの外部IDが残ると、連携解除後も同じプロバイダーで再ログインできてしまうため無効化する。
		if (user && String(user.auth_provider || '').toLowerCase() === normProvider) {
			sets.push(`auth_provider = $${idx++}`);
			values.push(String(fallback.provider).toLowerCase());
			sets.push('external_id = NULL');
			sets.push('provider_domain = NULL');
			sets.push(`external_profile = $${idx++}::jsonb`);
			values.push(JSON.stringify(fallback.providerProfile || {}));
		}
		if (sets.length > 0) {
			values.push(targetId);
			await this.pool.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${idx}`, values);
			const cacheUpdate = {};
			if (normProvider === 'scratch' && user?.scid) {
				cacheUpdate.scid = null;
			}
			if (user && String(user.auth_provider || '').toLowerCase() === normProvider) {
				cacheUpdate.auth_provider = String(fallback.provider).toLowerCase();
				cacheUpdate.external_id = null;
				cacheUpdate.provider_domain = null;
				cacheUpdate.external_profile = fallback.providerProfile || {};
			}
			if (Object.keys(cacheUpdate).length > 0) this._updateCachedUser(targetId, cacheUpdate);
			this._invalidateImposterCache?.();
		}

		return {
			revoked: true,
			provider: normProvider,
			remainingProviders: remaining.map((p) => p.provider),
		};
	},

	async issueSignupInvite({ codeHash, issuerUserId, expiresInSeconds, verifiedLimit = 3 }) {
		if (!isSignupInviteHash(codeHash)) throw new TypeError('Invalid signup invite hash');
		if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds < 1) {
			throw new TypeError('Invalid signup invite expiry');
		}
		if (!Number.isSafeInteger(verifiedLimit) || verifiedLimit < 0) {
			throw new TypeError('Invalid verified signup invite limit');
		}
		const issuerId = issuerUserId === null ? null : Number(issuerUserId);
		if (issuerId !== null && (
			!['number', 'string'].includes(typeof issuerUserId)
			|| !Number.isInteger(issuerId) || issuerId < 1 || issuerId > 2147483647
		)) {
			throw signupInviteIssueError('invite_issue_forbidden');
		}

		return this._withTransaction(async (client) => {
			if (issuerId !== null) {
				// ロック待機中に確定した発行も、次の照会で数える。
				await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
				const { rows: [issuer] } = await client.query(
					`SELECT admin, verify, "freeze", account_operation, auth_provider, settings
					 FROM users WHERE id = $1 FOR NO KEY UPDATE`,
					[issuerId],
				);
				if (!issuer || issuer.freeze || issuer.account_operation || isImposter(issuer)
					|| (!issuer.admin && !issuer.verify)) {
					throw signupInviteIssueError('invite_issue_forbidden');
				}
				if (!issuer.admin) {
					if (verifiedLimit === 0) throw signupInviteIssueError('invite_issue_limit');
					const { rows: [blocked] } = await client.query(
						`SELECT CEIL(EXTRACT(EPOCH FROM issued_at + INTERVAL '24 hours' - statement_timestamp()))::int
						        AS "retryAfterSeconds"
						 FROM signup_invites
						 WHERE issuer_user_id = $1 AND issued_at > statement_timestamp() - INTERVAL '24 hours'
						 ORDER BY issued_at DESC OFFSET ($2::bigint - 1) LIMIT 1`,
						[issuerId, verifiedLimit],
					);
					if (blocked) throw signupInviteIssueError('invite_issue_limit', blocked);
				}
			}
			const { rows: [invite] } = await client.query(
				`INSERT INTO signup_invites (code_hash, issuer_user_id, issued_at, expires_at)
				 VALUES ($1, $2, statement_timestamp(), statement_timestamp() + $3::double precision * INTERVAL '1 second')
				 ON CONFLICT (code_hash) DO NOTHING RETURNING expires_at`,
				[codeHash, issuerId, expiresInSeconds],
			);
			if (!invite) throw signupInviteIssueError('invite_code_conflict');
			return { expiresAt: toIsoString(invite.expires_at) };
		});
	},

	async createUserWithSignupInvite(userData, codeHash, initialAuthProvider = null) {
		if (!isSignupInviteHash(codeHash)) return null;
		const user = await this._withTransaction(async (client) => {
			await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
			const { rowCount: available } = await client.query(
				`SELECT 1 FROM signup_invites WHERE code_hash = $1 AND redeemed_at IS NULL FOR UPDATE`,
				[codeHash],
			);
			if (!available) return null;
			// 有効期限はロックの取得後に確認する。
			const { rowCount: claimed } = await client.query(
				`UPDATE signup_invites SET redeemed_at = statement_timestamp()
				 WHERE code_hash = $1 AND expires_at > statement_timestamp()`,
				[codeHash],
			);
			if (!claimed) return null;
			if (!initialAuthProvider) return this._insertUser(userData, client, true);
			return this._insertSignupUserWithProvider(client, userData, initialAuthProvider);
		});
		if (user) this._setCachedUser(user);
		return user;
	},

	async _insertSignupUserWithProvider(client, userData, { provider, providerUserId, profile }) {
		const providerName = String(provider || '').toLowerCase();
		const userId = String(providerUserId ?? '').trim();
		if (!providerName || !userId) throw new TypeError('Invalid initial auth provider');
		const lookupId = userId.toLowerCase();

		// 同じ認証情報を別の招待で同時登録する場合も、大文字小文字を区別しない。
		await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
			JSON.stringify(['signup-invite-provider', providerName, lookupId]),
		]);
		const { rowCount: exists } = await client.query(
			`SELECT 1 FROM user_auth_providers WHERE LOWER(provider) = $1 AND LOWER(provider_user_id) = $2
			 UNION ALL
			 SELECT 1 FROM users WHERE (auth_provider = $1 AND external_id = $3)
			    OR ($1 IN ('scratch', 'local') AND LOWER(scid) = LOWER($3))
			 LIMIT 1`,
			[providerName, lookupId, userId],
		);
		if (exists) throw authProviderAlreadyLinkedError();
		const signupData = providerName === 'scratch' && !userData.scid ? { ...userData, scid: userId } : userData;
		const user = await this._insertUser(signupData, client, true);
		const { rowCount: linked } = await client.query(
			`INSERT INTO user_auth_providers (user_id, provider, provider_user_id, provider_profile, created_at)
			 VALUES ($1, $2, $3, $4::jsonb, NOW()) ON CONFLICT (provider, provider_user_id) DO NOTHING`,
			[user.id, providerName, userId, JSON.stringify(profile || {})],
		);
		if (!linked) throw authProviderAlreadyLinkedError();
		return user;
	},

	async createSession(userId, meta = {}) {
		assertOrdinaryUserId(userId);
		const token = typeof meta.token === 'string' && meta.token
			? meta.token
			: crypto.randomBytes(appConfig.auth.sessionTokenBytes).toString('hex');
		const sessionId = typeof meta.sessionId === 'string' && meta.sessionId
			? meta.sessionId
			: crypto.randomBytes(16).toString('base64url');
		const expiresAt = meta.expiresAt
			? toIsoString(meta.expiresAt)
			: new Date(Date.now() + appConfig.auth.sessionExpiryDays * 24 * 60 * 60 * 1000).toISOString();
		const createdAt = new Date().toISOString();
		const ipHash = meta.ipHash || null;
		const ipMasked = meta.ipMasked || '不明なIPアドレス';
		const userAgent = meta.userAgent || '不明な端末';

		const { rows } = await this.pool.query(
			`INSERT INTO sessions (session_id, token, user_id, expires_at, created_at, ip_hash, ip_masked, user_agent)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
			 RETURNING *`,
			[sessionId, token, Number(userId), expiresAt, createdAt, ipHash, ipMasked, userAgent],
		);
		return mapSession(rows[0]);
	},

	async getSessionByToken(token) {
		if (!token) return null;
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`SELECT * FROM sessions WHERE token = $1 AND expires_at > $2 LIMIT 1`,
			[String(token), now],
		);
		if (!rows[0]) {
			await this.pool.query('DELETE FROM sessions WHERE token = $1 AND expires_at <= $2', [String(token), now]);
			return null;
		}
		return mapSession(rows[0]);
	},

	async getUserBySessionToken(token) {
		if (!token) return null;
		const now = new Date().toISOString();
		// users のワイド行（settings などの JSONB を含む）を毎回結合して読まず、
		// 軽いセッション行だけで有効性を確かめ、ユーザー本体はプロセス内
		// キャッシュ付きの getUserById から取る。凍結・アカウント操作・削除・
		// プロフィール更新は書き込み側でキャッシュを更新/破棄するため、ここで
		// 古い行が認証に使われることはない。
		const { rows } = await this.pool.query(
			'SELECT token, expires_at, session_id, user_id FROM sessions WHERE token = $1 AND expires_at > $2 LIMIT 1',
			[String(token), now],
		);
		if (!rows[0]) return null;
		return (await this.getUserById(rows[0].user_id)) || null;
	},

	async getUsersAndSessionsByTokens(tokens) {
		const safeTokens = [...new Set((tokens || []).map(String).filter(Boolean))];
		if (safeTokens.length === 0) return [];
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`SELECT u.*, s.token AS session_token, s.expires_at AS session_expires_at, s.session_id, s.ip_hash, s.ip_masked, s.user_agent
			 FROM sessions AS s
			 INNER JOIN users AS u ON u.id = s.user_id
			 WHERE s.token = ANY($1::text[]) AND s.expires_at > $2`,
			[safeTokens, now],
		);
		return rows.map((row) => ({
			session: {
				id: row.session_id,
				token: row.session_token,
				userId: Number(row.id),
				expiresAt: toIsoString(row.session_expires_at),
				ipHash: row.ip_hash || null,
				ipMasked: row.ip_masked || '不明なIPアドレス',
				userAgent: row.user_agent || '不明な端末',
			},
			user: normalizeUserRow(row),
		}));
	},

	async invalidateSession(token) {
		if (!token) return false;
		const { rowCount } = await this.pool.query('DELETE FROM sessions WHERE token = $1', [String(token)]);
		return rowCount > 0;
	},

	async invalidateUserSessionById(userId, sessionId) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`DELETE FROM sessions
			 WHERE user_id = $1 AND session_id = $2 AND expires_at > $3
			 RETURNING token`,
			[Number(userId), String(sessionId), now],
		);
		return rows[0]?.token || null;
	},

	async revokeUserSessionsBySessionId(userId, sessionId) {
		return this._withTransaction(async (client) => {
			const now = new Date().toISOString();
			const { rows: targetRows } = await client.query(
				`SELECT ip_hash FROM sessions WHERE user_id = $1 AND session_id = $2 AND expires_at > $3`,
				[Number(userId), String(sessionId), now],
			);
			const target = targetRows[0];
			if (!target) {
				return { found: false, ipHash: null, tokens: [], invalidated: 0, trustRevoked: false };
			}
			const ipHash = target.ip_hash;
			let trustRevoked = false;
			let tokens = [];
			let invalidated = 0;

			if (ipHash) {
				const revokedResult = await client.query(
					'DELETE FROM trusted_login_ips WHERE user_id = $1 AND ip_hash = $2',
					[Number(userId), ipHash],
				);
				trustRevoked = revokedResult.rowCount > 0;

				const invalidatedResult = await client.query(
					'DELETE FROM sessions WHERE user_id = $1 AND ip_hash = $2 RETURNING token',
					[Number(userId), ipHash],
				);
				tokens = invalidatedResult.rows.map((r) => r.token);
				invalidated = invalidatedResult.rowCount;
			} else {
				const singleDel = await client.query(
					'DELETE FROM sessions WHERE user_id = $1 AND session_id = $2 RETURNING token',
					[Number(userId), String(sessionId)],
				);
				tokens = singleDel.rows.map((r) => r.token);
				invalidated = singleDel.rowCount;
			}

			return {
				found: true,
				ipHash,
				tokens,
				invalidated,
				trustRevoked,
			};
		});
	},

	async getUserSessions(userId) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`SELECT * FROM sessions WHERE user_id = $1 AND expires_at > $2 ORDER BY created_at DESC LIMIT 200`,
			[Number(userId), now],
		);
		return rows.map(mapSession);
	},

	async invalidateAllSessions(userId) {
		const { rowCount } = await this.pool.query('DELETE FROM sessions WHERE user_id = $1', [Number(userId)]);
		return Number(rowCount || 0);
	},

	async invalidateSessionsByIp(userId, ipHash) {
		const { rowCount } = await this.pool.query(
			'DELETE FROM sessions WHERE user_id = $1 AND ip_hash = $2',
			[Number(userId), String(ipHash)],
		);
		return Number(rowCount || 0);
	},

	async trustLoginIp(userId, { ipHash, ipMasked }) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO trusted_login_ips (user_id, ip_hash, ip_masked, created_at, last_used_at)
			 VALUES ($1, $2, $3, $4, $4)
			 ON CONFLICT (user_id, ip_hash) DO UPDATE SET ip_masked = EXCLUDED.ip_masked, last_used_at = EXCLUDED.last_used_at
			 RETURNING *`,
			[Number(userId), String(ipHash), ipMasked || '不明なIPアドレス', now],
		);
		return {
			userId: Number(rows[0].user_id),
			ipHash: rows[0].ip_hash,
			ipMasked: rows[0].ip_masked,
			createdAt: toIsoString(rows[0].created_at),
			lastUsedAt: toIsoString(rows[0].last_used_at),
		};
	},

	async getTrustedLoginIp(userId, ipHash) {
		const { rows } = await this.pool.query(
			'SELECT * FROM trusted_login_ips WHERE user_id = $1 AND ip_hash = $2',
			[Number(userId), String(ipHash)],
		);
		if (!rows[0]) return null;
		return {
			userId: Number(rows[0].user_id),
			ipHash: rows[0].ip_hash,
			ipMasked: rows[0].ip_masked,
			createdAt: toIsoString(rows[0].created_at),
			lastUsedAt: toIsoString(rows[0].last_used_at),
		};
	},

	async countTrustedLoginIps(userId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS count FROM trusted_login_ips WHERE user_id = $1',
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	},

	async revokeTrustedLoginIp(userId, ipHash) {
		const { rowCount } = await this.pool.query(
			'DELETE FROM trusted_login_ips WHERE user_id = $1 AND ip_hash = $2',
			[Number(userId), String(ipHash)],
		);
		return rowCount > 0;
	},

	async listTrustedLoginIps(userId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM trusted_login_ips WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200',
			[Number(userId)],
		);
		return rows.map((row) => ({
			userId: Number(row.user_id),
			ipHash: row.ip_hash,
			ipMasked: row.ip_masked,
			createdAt: toIsoString(row.created_at),
			lastUsedAt: toIsoString(row.last_used_at),
		}));
	},

	async createLoginApproval(approvalData) {
		const id = approvalData.id || crypto.randomUUID();
		const now = new Date().toISOString();
		const expiresAt = approvalData.expiresAt ? toIsoString(approvalData.expiresAt) : new Date(Date.now() + 10 * 60000).toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO login_approvals (id, user_id, ip_hash, ip_masked, user_agent, auth_provider, poll_token_hash, status, expires_at, created_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9)
			 RETURNING *`,
			[
				id,
				Number(approvalData.userId),
				approvalData.ipHash || null,
				approvalData.ipMasked || '不明なIPアドレス',
				approvalData.userAgent || '不明な端末',
				approvalData.authProvider ? String(approvalData.authProvider).toLowerCase() : null,
				String(approvalData.pollTokenHash),
				expiresAt,
				now,
			],
		);
		return mapLoginApproval(rows[0]);
	},

	async getLoginApproval(id) {
		if (!id) return null;
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`WITH expired AS (
				UPDATE login_approvals SET status = 'expired'
				WHERE id = $1 AND status = 'pending' AND expires_at <= $2
				RETURNING *
			), current_row AS (
				SELECT * FROM login_approvals WHERE id = $1
			)
			SELECT * FROM expired
			UNION ALL
			SELECT * FROM current_row WHERE NOT EXISTS (SELECT 1 FROM expired)`,
			[String(id), now],
		);
		return mapLoginApproval(rows[0]);
	},

	async getLoginApprovalByPollToken(id, pollTokenHash) {
		if (!id || !pollTokenHash) return null;
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`WITH expired AS (
				UPDATE login_approvals SET status = 'expired'
				WHERE id = $1 AND status = 'pending' AND expires_at <= $2
				RETURNING *
			), current_row AS (
				SELECT * FROM login_approvals WHERE id = $1 AND poll_token_hash = $3
			)
			SELECT * FROM expired WHERE poll_token_hash = $3
			UNION ALL
			SELECT * FROM current_row WHERE NOT EXISTS (SELECT 1 FROM expired)`,
			[String(id), now, String(pollTokenHash)],
		);
		return mapLoginApproval(rows[0]);
	},

	async decideLoginApproval(userId, id, decision) {
		const status = (decision === 'approve' || decision === 'approved') ? 'approved' : 'denied';
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE login_approvals SET status = $3, decided_at = $4
			 WHERE id = $1 AND user_id = $2 AND status = 'pending' AND expires_at > $4
			 RETURNING *`,
			[String(id), Number(userId), status, now],
		);
		if (rows[0]) return mapLoginApproval(rows[0]);
		const existing = await this.getLoginApproval(id);
		return existing && Number(existing.userId) === Number(userId) ? existing : null;
	},

	async getPendingLoginApproval(userId, ipHash) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`SELECT * FROM login_approvals
			 WHERE user_id = $1 AND ip_hash = $2 AND status = 'pending' AND expires_at > $3
			 ORDER BY created_at ASC LIMIT 1`,
			[Number(userId), String(ipHash), now],
		);
		return mapLoginApproval(rows[0]);
	},

	async rotateLoginApprovalPollToken(id, pollTokenHash) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE login_approvals SET poll_token_hash = $2
			 WHERE id = $1 AND status = 'pending' AND expires_at > $3
			 RETURNING *`,
			[String(id), String(pollTokenHash), now],
		);
		return mapLoginApproval(rows[0]);
	},

	async consumeLoginApproval(id, pollTokenHash) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE login_approvals SET status = 'consumed', consumed_at = $3
			 WHERE id = $1 AND poll_token_hash = $2 AND status = 'approved' AND expires_at > $3
			 RETURNING *`,
			[String(id), String(pollTokenHash), now],
		);
		return mapLoginApproval(rows[0]);
	},

	async createDeviceLoginRequest(requestData) {
		const id = requestData.id || crypto.randomUUID();
		const now = new Date().toISOString();
		const expiresAt = requestData.expiresAt ? toIsoString(requestData.expiresAt) : new Date(Date.now() + 10 * 60000).toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO device_login_requests (id, code_hash, ip_hash, ip_masked, user_agent, poll_token_hash, status, expires_at, created_at)
			 VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8)
			 RETURNING *`,
			[
				id,
				String(requestData.codeHash),
				requestData.ipHash || null,
				requestData.ipMasked || '不明なIPアドレス',
				requestData.userAgent || '不明な端末',
				String(requestData.pollTokenHash),
				expiresAt,
				now,
			],
		);
		return mapDeviceLoginRequest(rows[0]);
	},

	async getDeviceLoginRequest(id) {
		if (!id) return null;
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`WITH expired AS (
				UPDATE device_login_requests SET status = 'expired'
				WHERE id = $1 AND status = 'pending' AND expires_at <= $2
				RETURNING *
			), current_row AS (
				SELECT * FROM device_login_requests WHERE id = $1
			)
			SELECT * FROM expired
			UNION ALL
			SELECT * FROM current_row WHERE NOT EXISTS (SELECT 1 FROM expired)`,
			[String(id), now],
		);
		return mapDeviceLoginRequest(rows[0]);
	},

	async getDeviceLoginRequestByPollToken(id, pollTokenHash) {
		if (!id || !pollTokenHash) return null;
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`WITH expired AS (
				UPDATE device_login_requests SET status = 'expired'
				WHERE id = $1 AND status = 'pending' AND expires_at <= $2
				RETURNING *
			), current_row AS (
				SELECT * FROM device_login_requests WHERE id = $1 AND poll_token_hash = $3
			)
			SELECT * FROM expired WHERE poll_token_hash = $3
			UNION ALL
			SELECT * FROM current_row WHERE NOT EXISTS (SELECT 1 FROM expired)`,
			[String(id), now, String(pollTokenHash)],
		);
		return mapDeviceLoginRequest(rows[0]);
	},

	async getDeviceLoginRequestByCodeHash(codeHash) {
		if (!codeHash) return null;
		const now = new Date().toISOString();
		await this.pool.query(
			`UPDATE device_login_requests SET status = 'expired'
			 WHERE code_hash = $1 AND status = 'pending' AND expires_at <= $2`,
			[String(codeHash), now],
		);
		const { rows } = await this.pool.query(
			`SELECT * FROM device_login_requests
			 WHERE code_hash = $1 AND status = 'pending'
			 ORDER BY created_at DESC
			 LIMIT 1`,
			[String(codeHash)],
		);
		return mapDeviceLoginRequest(rows[0]);
	},

	async decideDeviceLoginRequest(userId, id, decision) {
		const status = (decision === 'approve' || decision === 'approved') ? 'approved' : 'denied';
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE device_login_requests SET status = $3, user_id = $2, decided_at = $4
			 WHERE id = $1 AND status = 'pending' AND expires_at > $4
			 RETURNING *`,
			[String(id), Number(userId), status, now],
		);
		if (rows[0]) return mapDeviceLoginRequest(rows[0]);
		return await this.getDeviceLoginRequest(id);
	},

	async consumeDeviceLoginRequest(id, pollTokenHash) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE device_login_requests SET status = 'consumed', consumed_at = $3
			 WHERE id = $1 AND poll_token_hash = $2 AND status = 'approved' AND expires_at > $3
			 RETURNING *`,
			[String(id), String(pollTokenHash), now],
		);
		return mapDeviceLoginRequest(rows[0]);
	},

	async createAccountRecoveryRequest(data) {
		const id = data.id || crypto.randomUUID();
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO account_recovery_requests
			 (id, user_id, ip_hash, ip_masked, user_agent, auth_provider, request_token_hash, status, trust_score, wait_until, started_at, last_notified_at, notified_count)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, 'waiting', $8, $9, $10, $10, 1)
			 RETURNING *`,
			[
				id,
				Number(data.userId),
				String(data.ipHash),
				data.ipMasked || '不明なIPアドレス',
				data.userAgent || '不明な端末',
				String(data.authProvider || '').toLowerCase(),
				String(data.requestTokenHash),
				Number(data.trustScore || 0),
				toIsoString(data.waitUntil),
				now,
			],
		);
		return mapAccountRecovery(rows[0]);
	},

	async getAccountRecoveryRequest(id) {
		if (!id) return null;
		const { rows } = await this.pool.query('SELECT * FROM account_recovery_requests WHERE id = $1', [String(id)]);
		return mapAccountRecovery(rows[0]);
	},

	async getAccountRecoveryRequestByToken(id, tokenHash) {
		if (!id || !tokenHash) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM account_recovery_requests WHERE id = $1 AND request_token_hash = $2',
			[String(id), String(tokenHash)],
		);
		return mapAccountRecovery(rows[0]);
	},

	async getActiveAccountRecoveryRequest(userId, ipHash) {
		if (!ipHash) return null;
		const { rows } = await this.pool.query(
			`SELECT * FROM account_recovery_requests
			 WHERE user_id = $1 AND ip_hash = $2 AND status = 'waiting'
			 ORDER BY started_at DESC LIMIT 1`,
			[Number(userId), String(ipHash)],
		);
		return mapAccountRecovery(rows[0]);
	},

	async getOpenAccountRecoveryRequest(userId) {
		const { rows } = await this.pool.query(
			`SELECT * FROM account_recovery_requests
			 WHERE user_id = $1 AND status IN ('waiting', 'approved')
			 ORDER BY started_at DESC LIMIT 1`,
			[Number(userId)],
		);
		return mapAccountRecovery(rows[0]);
	},

	async rotateAccountRecoveryToken(id, tokenHash) {
		const { rows } = await this.pool.query(
			`UPDATE account_recovery_requests SET request_token_hash = $2
			 WHERE id = $1 AND status = 'waiting'
			 RETURNING *`,
			[String(id), String(tokenHash)],
		);
		return mapAccountRecovery(rows[0]);
	},

	// 待機行の処理は 1 サイクル 50 件まで。D1 proxy と同じ上限にして、バックエンドごとに
	// 自動承認の速さを変えない。
	async listAccountRecoveryRequestsToNotify(cutoff, maxNotifications = null) {
		const max = Number(maxNotifications);
		const hasMax = Number.isFinite(max) && max > 0;
		const { rows } = await this.pool.query(
			`SELECT * FROM account_recovery_requests
			 WHERE status = 'waiting' AND (last_notified_at IS NULL OR last_notified_at <= $1)${hasMax ? ' AND notified_count < $2' : ''}
			 ORDER BY started_at ASC
			 LIMIT 50`,
			hasMax ? [toIsoString(cutoff), Math.trunc(max)] : [toIsoString(cutoff)],
		);
		return rows.map(mapAccountRecovery);
	},

	async markAccountRecoveryNotified(id, notifiedAt) {
		await this.pool.query(
			`UPDATE account_recovery_requests
			 SET last_notified_at = $2, notified_count = notified_count + 1
			 WHERE id = $1`,
			[String(id), toIsoString(notifiedAt || new Date())],
		);
	},

	async listDueAccountRecoveryRequests(now) {
		const { rows } = await this.pool.query(
			`SELECT * FROM account_recovery_requests
			 WHERE status = 'waiting' AND wait_until <= $1
			 ORDER BY wait_until ASC
			 LIMIT 50`,
			[toIsoString(now)],
		);
		return rows.map(mapAccountRecovery);
	},

	async decideAccountRecoveryRequest(userId, id, decision) {
		if (decision !== 'approve' && decision !== 'block') return null;
		const status = decision === 'approve' ? 'approved' : 'blocked';
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE account_recovery_requests SET status = $3, decided_at = $4, decided_by = 'user'
			 WHERE id = $1 AND user_id = $2
			   AND (status = 'waiting' OR (status = 'approved' AND $3 = 'blocked'))
			 RETURNING *`,
			[String(id), Number(userId), status, now],
		);
		if (rows[0]) return mapAccountRecovery(rows[0]);
		const existing = await this.getAccountRecoveryRequest(id);
		return existing && Number(existing.userId) === Number(userId) ? existing : null;
	},

	async expireAccountRecoveryRequest(id) {
		const { rows } = await this.pool.query(
			`UPDATE account_recovery_requests
			 SET status = 'expired', decided_at = COALESCE(decided_at, NOW())
			 WHERE id = $1 AND status = 'approved'
			 RETURNING *`,
			[String(id)],
		);
		return mapAccountRecovery(rows[0]);
	},

	async approveDueAccountRecoveryRequest(id, decidedBy = 'timeout') {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE account_recovery_requests SET status = 'approved', decided_at = $2, decided_by = $3
			 WHERE id = $1 AND status = 'waiting' AND wait_until <= $2
			 RETURNING *`,
			[String(id), now, String(decidedBy)],
		);
		return mapAccountRecovery(rows[0]);
	},

	async consumeAccountRecoveryRequest(id, tokenHash) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE account_recovery_requests SET status = 'consumed', consumed_at = $3
			 WHERE id = $1 AND request_token_hash = $2 AND status = 'approved'
			 RETURNING *`,
			[String(id), String(tokenHash), now],
		);
		return mapAccountRecovery(rows[0]);
	},

	async blockLoginIp(userId, { ipHash, ipMasked, reason = null, sourceRecoveryId = null } = {}) {
		if (!ipHash) throw new Error('ipHash is required');
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO blocked_login_ips (user_id, ip_hash, ip_masked, reason, source_recovery_id, created_at)
			 VALUES ($1, $2, $3, $4, $5, $6)
			 ON CONFLICT (user_id, ip_hash) DO UPDATE
			   SET ip_masked = EXCLUDED.ip_masked, reason = EXCLUDED.reason, source_recovery_id = EXCLUDED.source_recovery_id
			 RETURNING *`,
			[Number(userId), String(ipHash), ipMasked || '不明なIPアドレス', reason, sourceRecoveryId, now],
		);
		return mapBlockedLoginIp(rows[0]);
	},

	async getBlockedLoginIp(userId, ipHash) {
		if (!ipHash) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM blocked_login_ips WHERE user_id = $1 AND ip_hash = $2',
			[Number(userId), String(ipHash)],
		);
		return mapBlockedLoginIp(rows[0]);
	},

	async listBlockedLoginIps(userId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM blocked_login_ips WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200',
			[Number(userId)],
		);
		return rows.map(mapBlockedLoginIp);
	},

	// 恒久ブロックは誤操作だと自己ロックアウトになり得るため、所有者が自分で解除できる経路を保つ。
	async unblockLoginIp(userId, ipHash) {
		if (!ipHash) return false;
		const { rowCount } = await this.pool.query(
			'DELETE FROM blocked_login_ips WHERE user_id = $1 AND ip_hash = $2',
			[Number(userId), String(ipHash)],
		);
		return rowCount > 0;
	},

	async createBotToken(userId, tokenId, tokenHash, name) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO bot_tokens (token_id, user_id, token_hash, name, created_at)
			 VALUES ($1, $2, $3, $4, $5)
			 RETURNING *`,
			[String(tokenId), Number(userId), String(tokenHash), String(name || ''), now],
		);
		return {
			tokenId: rows[0].token_id,
			userId: Number(rows[0].user_id),
			tokenHash: rows[0].token_hash,
			name: rows[0].name,
			createdAt: toIsoString(rows[0].created_at),
			lastUsedAt: toIsoString(rows[0].last_used_at),
		};
	},

	async getBotTokenById(tokenId) {
		if (!tokenId) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM bot_tokens WHERE token_id = $1',
			[String(tokenId)],
		);
		if (!rows[0]) return null;
		return {
			tokenId: rows[0].token_id,
			userId: Number(rows[0].user_id),
			tokenHash: rows[0].token_hash,
			name: rows[0].name,
			createdAt: toIsoString(rows[0].created_at),
			lastUsedAt: toIsoString(rows[0].last_used_at),
		};
	},

	async getUserBotTokens(userId) {
		const { rows } = await this.pool.query(
			'SELECT token_id, name, created_at, last_used_at FROM bot_tokens WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200',
			[Number(userId)],
		);
		return rows.map((r) => ({
			tokenId: r.token_id,
			name: r.name,
			createdAt: toIsoString(r.created_at),
			lastUsedAt: toIsoString(r.last_used_at),
		}));
	},

	async revokeBotToken(userId, tokenId) {
		const { rowCount } = await this.pool.query(
			'DELETE FROM bot_tokens WHERE user_id = $1 AND token_id = $2',
			[Number(userId), String(tokenId)],
		);
		return rowCount > 0;
	},

	async updateBotTokenLastUsed(tokenId) {
		if (!tokenId) return;
		const now = new Date().toISOString();
		await this.pool.query(
			'UPDATE bot_tokens SET last_used_at = $2 WHERE token_id = $1',
			[String(tokenId), now],
		);
	},

	async createAuthorizedApp(userId, appId, appTokenHash, appName, appIconUrl, scopes, accessTokenId = null, accessTokenHash = null, executor = this.pool) {
		const now = new Date().toISOString();
		const scopesJson = JSON.stringify(Array.isArray(scopes) ? scopes : []);
		const { rows } = await executor.query(
			`INSERT INTO authorized_apps (user_id, app_id, app_token_hash, app_name, app_icon_url, scopes, access_token_id, access_token_hash, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $9)
			 ON CONFLICT (user_id, app_id, app_token_hash)
			 DO UPDATE SET
			   app_name = EXCLUDED.app_name,
			   app_icon_url = EXCLUDED.app_icon_url,
			   scopes = EXCLUDED.scopes,
			   access_token_id = EXCLUDED.access_token_id,
			   access_token_hash = EXCLUDED.access_token_hash,
			   updated_at = EXCLUDED.updated_at
			 RETURNING *`,
			[Number(userId), String(appId), String(appTokenHash), String(appName), appIconUrl ? String(appIconUrl) : null, scopesJson, accessTokenId, accessTokenHash, now],
		);
		return this._mapAuthorizedApp(rows[0]);
	},

	async getAuthorizedAppByUserAndAppToken(userId, appId, appTokenHash) {
		const { rows } = await this.pool.query(
			'SELECT * FROM authorized_apps WHERE user_id = $1 AND app_id = $2 AND app_token_hash = $3',
			[Number(userId), String(appId), String(appTokenHash)],
		);
		return this._mapAuthorizedApp(rows[0]);
	},

	async getAuthorizedAppByAccessTokenId(accessTokenId) {
		if (!accessTokenId) return null;
		const { rows } = await this.pool.query(
			'SELECT * FROM authorized_apps WHERE access_token_id = $1',
			[String(accessTokenId)],
		);
		return this._mapAuthorizedApp(rows[0]);
	},

	async getUserAuthorizedApps(userId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM authorized_apps WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200',
			[Number(userId)],
		);
		return rows.map((r) => this._mapAuthorizedApp(r));
	},

	async getAuthorizedAppById(id, userId = null) {
		const query = userId !== null
			? 'SELECT * FROM authorized_apps WHERE id = $1 AND user_id = $2'
			: 'SELECT * FROM authorized_apps WHERE id = $1';
		const params = userId !== null ? [String(id), Number(userId)] : [String(id)];
		const { rows } = await this.pool.query(query, params);
		return this._mapAuthorizedApp(rows[0]);
	},

	async updateAuthorizedAppScopes(id, userId, scopes, accessTokenId = null, accessTokenHash = null) {
		const now = new Date().toISOString();
		const scopesJson = JSON.stringify(Array.isArray(scopes) ? scopes : []);
		const query = userId !== null
			? `UPDATE authorized_apps
			   SET scopes = $3::jsonb, access_token_id = $4, access_token_hash = $5, updated_at = $6
			   WHERE id = $1 AND user_id = $2
			   RETURNING *`
			: `UPDATE authorized_apps
			   SET scopes = $2::jsonb, access_token_id = $3, access_token_hash = $4, updated_at = $5
			   WHERE id = $1
			   RETURNING *`;
		const params = userId !== null
			? [String(id), Number(userId), scopesJson, accessTokenId, accessTokenHash, now]
			: [String(id), scopesJson, accessTokenId, accessTokenHash, now];
		const { rows } = await this.pool.query(query, params);
		return this._mapAuthorizedApp(rows[0]);
	},

	async updateAuthorizedAppLastUsed(id) {
		const now = new Date().toISOString();
		await this.pool.query(
			'UPDATE authorized_apps SET last_used_at = $2 WHERE id = $1',
			[String(id), now],
		);
		return true;
	},

	async deleteAuthorizedApp(id, userId = null) {
		const query = userId !== null
			? 'DELETE FROM authorized_apps WHERE id = $1 AND user_id = $2'
			: 'DELETE FROM authorized_apps WHERE id = $1';
		const params = userId !== null ? [String(id), Number(userId)] : [String(id)];
		const { rowCount } = await this.pool.query(query, params);
		return (rowCount || 0) > 0;
	},

	_mapAuthorizedApp(row) {
		if (!row) return null;
		let parsedScopes = [];
		if (Array.isArray(row.scopes)) {
			parsedScopes = row.scopes;
		} else if (typeof row.scopes === 'string') {
			try { parsedScopes = JSON.parse(row.scopes); } catch (_) { parsedScopes = []; }
		}
		return {
			id: row.id,
			userId: Number(row.user_id),
			appId: row.app_id,
			appTokenHash: row.app_token_hash,
			appName: row.app_name,
			appIconUrl: row.app_icon_url || null,
			scopes: Array.isArray(parsedScopes) ? parsedScopes : [],
			accessTokenId: row.access_token_id || null,
			accessTokenHash: row.access_token_hash || null,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
			lastUsedAt: row.last_used_at || null,
		};
	},
};

module.exports = { methods };
