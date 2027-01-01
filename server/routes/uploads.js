const api = require('../utils/ApiRegistry');
const express = require('express');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

let sharpModule = null;
function loadSharp() {
	if (!sharpModule) sharpModule = require('sharp');
	return sharpModule;
}
const { requireAuth, optionalAuth, apiCachePolicy } = require('../middleware/auth');
const { requireSignedInForBrowsing } = require('../middleware/guestBrowsing');
const { authorizeAttachmentAccess } = require('../utils/attachmentAccess');
const { parseByteRange, resolveByteRange } = require('../utils/fileRange');
const { attachmentFileUrl, getApiPublicUrl } = require('../utils/nyaitterAddress');
const config = require('../config');
const {
	CONTENT_TYPE_EXTENSIONS,
	getOriginalFileNameFromStorageKey,
	normalizeContentType,
	normalizeStorageKey,
} = require('../adapters/storage/safeStoragePath');
const {
	resolvePostingUser,
	assertPostingUserWritable,
} = require('../services/auth/PostAsUserService');
const { resolveStoragePoolUserIds } = require('../services/ImposterService');
const StorageAdapter = require('../adapters/storage/StorageAdapter');
const {
	resolveAttachmentOwnerIds,
	isAttachmentKeyOwnedBy,
	isDirectUploadKeyOwnedBy,
} = require('../utils/attachmentOwnership');
const {
	appFilterValue,
	attachmentSourceFromPrincipal,
	appKeyForSourceRecord,
	buildStorageApps,
	buildStorageUsageMap,
} = require('../utils/storageUsage');

const router = api.createRouter({
	tag: 'uploads',
	basePath: '/uploads',
	description: 'ファイルアップロード・メディア管理 API',
});

const PREVIEW_CACHE_TTL_MS = 10 * 60 * 1000;
const PREVIEW_CACHE_MAX_ENTRIES = 100;
const PREVIEW_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const previewCache = new Map();
const pendingPreviews = new Map();
const previewStorageIds = new WeakMap();
let nextPreviewStorageId = 0;
// 生成は画像の読み込みと変換を伴うため、アイコン縮小と共通の枠で絞る。
const { runImageGeneration: runPreviewGeneration } = require('../utils/imageGenerationGate');
let previewCacheBytes = 0;

function getCachedPreview(fileId) {
	const entry = previewCache.get(fileId);
	if (!entry) return null;
	if (entry.expiresAt <= Date.now()) {
		previewCache.delete(fileId);
		previewCacheBytes -= entry.buffer.length;
		return null;
	}
	previewCache.delete(fileId);
	previewCache.set(fileId, entry);
	return entry;
}

function setCachedPreview(fileId, preview) {
	const { buffer } = preview;
	if (!Buffer.isBuffer(buffer) || buffer.length > PREVIEW_CACHE_MAX_BYTES) return;
	const existing = previewCache.get(fileId);
	if (existing) {
		previewCache.delete(fileId);
		previewCacheBytes -= existing.buffer.length;
	}
	while (previewCache.size >= PREVIEW_CACHE_MAX_ENTRIES || previewCacheBytes + buffer.length > PREVIEW_CACHE_MAX_BYTES) {
		const oldestKey = previewCache.keys().next().value;
		if (oldestKey === undefined) break;
		previewCacheBytes -= previewCache.get(oldestKey).buffer.length;
		previewCache.delete(oldestKey);
	}
	previewCache.set(fileId, { ...preview, expiresAt: Date.now() + PREVIEW_CACHE_TTL_MS });
	previewCacheBytes += buffer.length;
}

function clearPreviewCache() {
	previewCache.clear();
	pendingPreviews.clear();
	previewCacheBytes = 0;
}

// 同じIDへの置き換えと削除で、古いプレビューが残らないようにする。
// 生成中のものも取り除き、完了後に古い内容が戻らないようにする。
function invalidatePreview(fileId) {
	let key = fileId;
	try {
		key = normalizeStorageKey(fileId);
	} catch (_) {}
	for (const [cacheKey, entry] of previewCache) {
		if (cacheKey.slice(cacheKey.indexOf(':') + 1) !== key) continue;
		previewCache.delete(cacheKey);
		previewCacheBytes -= entry.buffer.length;
	}
	for (const cacheKey of pendingPreviews.keys()) {
		if (cacheKey.slice(cacheKey.indexOf(':') + 1) === key) pendingPreviews.delete(cacheKey);
	}
}

const { createRateLimiter } = require('../middleware/rateLimit');
const uploadLimiter = createRateLimiter(config.rateLimit.upload);
const maxFileUploadSizeMB = config.limits.maxFileUploadSizeMB;
const maxFileUploadSizeBytes = maxFileUploadSizeMB * 1024 * 1024;
// 暗号化添付 (.nye) は元のファイルに上限判定を合わせるため、
// コンテナの膨らみ分だけ受け付け上限を広げる。
const ENCRYPTED_CONTAINER_OVERHEAD_BYTES = 64 * 1024;

function uploadSizeLimitBytes(fileName) {
	return String(fileName || '').toLowerCase().endsWith('.nye')
		? maxFileUploadSizeBytes + ENCRYPTED_CONTAINER_OVERHEAD_BYTES
		: maxFileUploadSizeBytes;
}

function getStorageAdapter(req) {
	return req.app.locals.storageAdapter;
}

const PUBLIC_ATTACHMENT_CACHE = 'public, no-cache, must-revalidate';
// ゲスト閲覧を制限していても、公開添付を認証付きで見る場合は本人用キャッシュに
// 保存し、表示のたびに認可と検証子をサーバーで確かめる。
const PRIVATE_REVALIDATE_ATTACHMENT_CACHE = 'private, no-cache, must-revalidate';
const PRIVATE_ATTACHMENT_CACHE = 'private, no-store';
const FILE_CSP = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'";

function attachmentKey(value) {
	if (typeof value !== 'string') return null;
	try {
		const key = normalizeStorageKey(value);
		return /^attachments\/\d+\/[^/]+$/.test(key) ? key : null;
	} catch (_) {
		return null;
	}
}

function secureUploadResult(req, result) {
	const key = attachmentKey(result?.key || result?.id);
	return key ? { ...result, url: attachmentFileUrl(key, getApiPublicUrl(req)) } : result;
}

// ファイルを保存したアプリ（Nyaitter・APIキー・連携アプリ）を残す。
// 記録できなくても保存そのものは失敗させない。
async function recordAttachmentSourceForUpload(req, storageKey, userId) {
	const db = req.app.locals.dbAdapter;
	if (!storageKey || typeof db?.recordAttachmentSource !== 'function') return;
	try {
		const source = attachmentSourceFromPrincipal(req.user);
		await db.recordAttachmentSource(storageKey, {
			userId,
			kind: source.kind,
			sourceId: source.sourceId,
			sourceName: source.sourceName,
		});
	} catch (error) {
		console.warn('[uploads] attachment source record failed:', error?.code || error?.name);
	}
}

function filePolicyHeaders(res) {
	res.set({
		'Cache-Control': PRIVATE_ATTACHMENT_CACHE,
		'X-Content-Type-Options': 'nosniff',
		'Content-Security-Policy': FILE_CSP,
	});
	res.vary(['Cookie', 'Authorization', 'X-Api-Key']);
}

function decodeBase64File(value) {
	if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) {
		throw new Error('Invalid base64 file data');
	}
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
		throw new Error('Invalid base64 file data');
	}
	return Buffer.from(value, 'base64');
}

async function resolveUploadUser(req, asUserId) {
	return assertPostingUserWritable(
		await resolvePostingUser(req, req.app.locals.dbAdapter, asUserId),
	);
}

router.post({
	path: '/prepare',
	summary: '直接アップロード用のファイルIDを発行',
	auth: 'required',
}, requireAuth, uploadLimiter, async (req, res) => {
	const storage = getStorageAdapter(req);
	if (!storage || typeof storage.createUploadTarget !== 'function') {
		return res.status(501).json({ error: 'Direct upload is not available' });
	}
	const { fileName, contentType, as_user_id, replaceId } = req.body || {};
	if (typeof fileName !== 'string' || !fileName.trim()) {
		return res.status(400).json({ error: 'fileName is required' });
	}
	try {
		const db = req.app.locals.dbAdapter;
		const uploadUser = await resolveUploadUser(req, as_user_id);
		if (replaceId) {
			let normalizedReplaceId;
			try {
				normalizedReplaceId = normalizeStorageKey(replaceId);
			} catch (_) {
				return res.status(400).json({ error: 'Invalid replaceId' });
			}
			if (isDirectUploadKeyOwnedBy(normalizedReplaceId, [uploadUser.id])) {
				// 自分のフォルダのファイルは、他のリソースへ渡っていなければ同じキーのまま差し替える。
				if (await db?.hasPostDraftAttachmentKeys?.([normalizedReplaceId]) || await db?.hasDesignatedImageCustody?.([normalizedReplaceId])) {
					return res.status(409).json({ error: '使用中のファイルは上書きできません' });
				}
				return res.json(secureUploadResult(req, { id: normalizedReplaceId, key: normalizedReplaceId, replaced: true }));
			}
			// インポスターなど同じストレージプールの別アカウントのファイルは上書きしない。
			// 相手のプロフィール画像等を道連れにしないよう、自分のフォルダに新しい保存先を発行する。
			const ownerIds = await resolveAttachmentOwnerIds(db, uploadUser.id);
			if (!isDirectUploadKeyOwnedBy(normalizedReplaceId, ownerIds)) {
				return res.status(403).json({ error: 'You can only replace your own attachments' });
			}
		}
		const target = storage.createUploadTarget({
			fileName,
			contentType: /^image\//i.test(String(contentType || '')) ? 'image/webp' : contentType,
			folder: `attachments/${uploadUser.id}`,
		});
		return res.json(secureUploadResult(req, { id: target.id, key: target.key }));
	} catch (error) {
		if (!error.statusCode) console.error('[uploads] direct upload error:', error);
		return res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'アップロードに失敗しました' });
	}
});

router.put({
	path: '/*',
	summary: '発行済みIDへファイル本体を直接アップロード',
	auth: 'required',
}, requireAuth, uploadLimiter, express.raw({
	type: '*/*',
	limit: maxFileUploadSizeBytes + ENCRYPTED_CONTAINER_OVERHEAD_BYTES,
}), async (req, res) => {
	const storage = getStorageAdapter(req);
	if (!storage || typeof storage.uploadToId !== 'function') {
		return res.status(501).json({ error: 'Direct upload is not available' });
	}
	let uploadId;
	try {
		uploadId = normalizeStorageKey(decodeURIComponent(String(req.params[0] || '')).replace(/^\/+/, ''));
	} catch (_) {
		return res.status(400).json({ error: 'Invalid upload id' });
	}
	try {
		const uploadUser = await resolveUploadUser(req, req.headers['x-as-user-id']);
		// 直接アップロード先は操作中アカウント自身のフォルダに限る（プールの別アカウントの
		// ファイルを上書きしない）。インポスターの差し替えは /prepare が自分のフォルダの
		// 新しい保存先を発行し、そこへアップロードする。
		if (!isDirectUploadKeyOwnedBy(uploadId, [uploadUser.id])) {
			return res.status(403).json({ error: 'You can only upload to your own attachments' });
		}
		const db = req.app.locals.dbAdapter;
		if (await db?.hasPostDraftAttachmentKeys?.([uploadId]) || await db?.hasDesignatedImageCustody?.([uploadId])) {
			return res.status(409).json({ error: '使用中のファイルは上書きできません' });
		}
		if (typeof db?.findAttachmentReferences === 'function') {
			const references = await db.findAttachmentReferences(uploadId, { includePosts: true, includeDms: true, includeGroups: false });
			if (references && ((references.posts || []).length > 0 || (references.groupDms || []).length > 0)) {
				return res.status(409).json({ error: '使用中のファイルは上書きできません' });
			}
		}
		if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
			return res.status(400).json({ error: 'File body is required' });
		}
		if (req.body.length > uploadSizeLimitBytes(uploadId)) return res.status(413).json({ error: `File too large (max ${maxFileUploadSizeMB}MB)` });
		const write = () => storage.uploadToId({
			file: req.body,
			id: uploadId,
			key: uploadId,
			folder: `attachments/${uploadUser.id}`,
			contentType: req.headers['content-type'],
			fileName: uploadId.split('/').pop(),
		});
		const result = typeof db?.withPostDraftAttachmentWrite === 'function'
			? await db.withPostDraftAttachmentWrite(uploadId, write) : await write();
		await recordAttachmentSourceForUpload(req, uploadId, uploadUser.id);
		invalidatePreview(uploadId);
		return res.json(secureUploadResult(req, result));
	} catch (error) {
		if (error?.code === 'STORAGE_QUOTA_EXCEEDED') {
			return res.status(413).json({
				error: 'ストレージの保存上限を超えるため、アップロードできません。',
				limit_bytes: error.limitBytes,
				used_bytes: error.usedBytes,
			});
		}
		if (!error.statusCode) console.error('[uploads] direct upload error:', error);
		return res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'アップロードに失敗しました' });
	}
});

router.get({
	path: '/preview',
	summary: '添付画像ファイルのサムネイル取得',
	auth: 'optional',
}, requireSignedInForBrowsing, optionalAuth, async (req, res) => {
	filePolicyHeaders(res);
	const storage = getStorageAdapter(req);
	if (!storage || typeof storage.read !== 'function') {
		return res.status(501).json({ error: 'Storage adapter not available' });
	}

	const fileId = attachmentKey(req.query.file_id);
	if (!fileId) return res.status(400).json({ error: 'Invalid file_id' });
	const access = await authorizeAttachmentAccess(req.app.locals.dbAdapter, fileId, req.user);
	if (!access.allowed) return res.status(403).json({ error: 'Preview not found' });

	try {
		if (!previewStorageIds.has(storage)) previewStorageIds.set(storage, ++nextPreviewStorageId);
		const cacheKey = `${previewStorageIds.get(storage)}:${fileId}`;
		let preview = access.isPublic ? getCachedPreview(cacheKey) : null;
		if (!preview) {
			if (!pendingPreviews.has(cacheKey)) {
				const task = runPreviewGeneration(async () => {
					const file = await storage.read(fileId);
					const contentType = normalizeContentType(file?.contentType);
					if (!contentType.startsWith('image/')) {
						const error = new Error('Preview is only available for images');
						error.statusCode = 415;
						throw error;
					}
					const generated = await loadSharp()(file.buffer, {
						animated: false,
						limitInputPixels: 40_000_000,
						failOn: 'error',
					})
						.rotate()
						.resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true })
						.webp({ quality: 38, effort: 3, smartSubsample: true })
						.toBuffer();
					const preview = { buffer: generated, etags: new WeakMap() };
					if (access.isPublic && pendingPreviews.get(cacheKey) === task) {
						setCachedPreview(cacheKey, preview);
					}
					return preview;
				});
				pendingPreviews.set(cacheKey, task);
				task.catch(() => {}).finally(() => {
					if (pendingPreviews.get(cacheKey) === task) pendingPreviews.delete(cacheKey);
				});
			}
			preview = await pendingPreviews.get(cacheKey);
		}
		res.set({
			'Content-Type': 'image/webp',
			// 同じIDのファイルは置き換えと削除ができるため、長く固定しない。
			// 非公開の添付は共有キャッシュに残さない。
			'Cache-Control': access.isPublic && !config.server.guestBrowsingDisabled ? PUBLIC_ATTACHMENT_CACHE : PRIVATE_ATTACHMENT_CACHE,
			'X-Content-Type-Options': 'nosniff',
		});
		const etagFn = req.app.get('etag fn');
		if (!res.get('ETag') && typeof etagFn === 'function') {
			if (!preview.etags.has(etagFn)) preview.etags.set(etagFn, etagFn(preview.buffer));
			const etag = preview.etags.get(etagFn);
			if (etag) res.set('ETag', etag);
		}
		res.send(preview.buffer);
	} catch (err) {
		if (err?.statusCode === 415) {
			return res.status(415).json({ error: 'Preview is only available for images' });
		}
		if (err?.code === 'IMAGE_GENERATION_BUSY') {
			return res.status(503).json({ error: 'Preview generation is busy' });
		}
		if (err?.code === 'ENOENT' || err?.name === 'NoSuchKey') {
			return res.status(404).json({ error: 'Preview not found' });
		}
		console.warn('[uploads] preview error:', err.message);
		res.status(404).json({ error: 'Preview not found' });
	}
});

async function openAttachment(storage, fileId, options) {
	if (typeof storage.openRead === 'function') return storage.openRead(fileId, options);
	const file = await storage.read(fileId);
	if (!Buffer.isBuffer(file?.buffer)) return null;
	const selection = resolveByteRange(options.range, file.buffer.length);
	const buffer = selection ? file.buffer.subarray(selection.start, selection.end + 1) : file.buffer;
	return {
		stream: options.head ? null : Readable.from(buffer),
		length: buffer.length, contentType: file.contentType, contentRange: selection?.contentRange,
	};
}

function opaqueEntityTag(value) {
	const text = String(value || '').trim();
	return text.startsWith('W/') ? text.slice(2) : text;
}

function matchesIfNoneMatch(header, etag) {
	if (header == null || !etag) return false;
	for (const part of String(header).split(',')) {
		const candidate = part.trim();
		if (!candidate) continue;
		if (candidate === '*') return true;
		if (opaqueEntityTag(candidate) === opaqueEntityTag(etag)) return true;
	}
	return false;
}

// 画面に入っている同じファイルの再取得は、本文を送らずに変わっていないと答える。
function isNotModifiedRequest(headers, etag, lastModifiedMs) {
	if (headers['if-none-match'] !== undefined) return matchesIfNoneMatch(headers['if-none-match'], etag);
	if (headers['if-modified-since'] === undefined || lastModifiedMs == null) return false;
	const since = Date.parse(String(headers['if-modified-since']));
	if (Number.isNaN(since)) return false;
	return Math.floor(lastModifiedMs / 1000) * 1000 <= since;
}

async function releaseAttachment(file) {
	if (typeof file?.release === 'function') return file.release();
	const stream = file?.stream;
	if (stream && typeof stream.destroy === 'function' && !stream.destroyed) stream.destroy();
	else if (stream && typeof stream.cancel === 'function' && !stream.locked) await stream.cancel();
}

function serveAttachment({ download = false, authorize = (req, key) => authorizeAttachmentAccess(req.app.locals.dbAdapter, key, req.user) } = {}) {
	return async (req, res) => {
		filePolicyHeaders(res);
		const storage = getStorageAdapter(req);
		if (!storage || typeof storage.read !== 'function' && typeof storage.openRead !== 'function') {
			return res.status(501).json({ error: 'Storage adapter not available' });
		}
		const fileId = attachmentKey(req.legacyAttachmentFileId ?? req.query.file_id);
		if (!fileId) return res.status(400).json({ error: 'Invalid file_id' });
		const access = await authorize(req, fileId);
		if (!access.allowed) return res.status(403).json({ error: 'File not found' });

		let file;
		try {
			const head = req.method === 'HEAD';
			const range = head || req.headers['if-range'] ? null : parseByteRange(req.headers.range);
			const openStart = performance.now();
			file = await openAttachment(storage, fileId, { head, range });
			if (res.destroyed) return;
			const openMs = Math.round(performance.now() - openStart);
			if (!file || !head && file.length !== 0 && !file.stream) {
				return res.status(404).json({ error: 'File not found' });
			}
			const etag = typeof file.etag === 'string' && file.etag ? file.etag : null;
			const lastModifiedMs = Number.isFinite(file.lastModifiedMs) ? file.lastModifiedMs : null;
			const cacheControl = !access.isPublic
				? PRIVATE_ATTACHMENT_CACHE
				: (req.legacyAttachmentFileId || !config.server.guestBrowsingDisabled)
					? PUBLIC_ATTACHMENT_CACHE
					: PRIVATE_REVALIDATE_ATTACHMENT_CACHE;
			if (etag) res.set('ETag', etag);
			if (lastModifiedMs != null) res.set('Last-Modified', new Date(lastModifiedMs).toUTCString());
			if (isNotModifiedRequest(req.headers, etag, lastModifiedMs)) {
				res.set('Cache-Control', cacheControl);
				res.append('Server-Timing', `media-open;dur=${openMs}`);
				return res.status(304).end();
			}
			const declaredType = normalizeContentType(file.contentType);
			const type = CONTENT_TYPE_EXTENSIONS.has(declaredType) ? declaredType : 'application/octet-stream';
			const disposition = download || !/^(?:image|audio|video)\//.test(type) ? 'attachment' : 'inline';
			const fileName = getOriginalFileNameFromStorageKey(fileId);
			const asciiFileName = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '_');
			res.set({
				'Cache-Control': cacheControl,
				'Content-Type': type,
				'Content-Disposition': `${disposition}; filename="${asciiFileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
				'Accept-Ranges': 'bytes',
			});
			if (Number.isSafeInteger(file.length)) res.set('Content-Length', String(file.length));
			if (file.contentRange) res.status(206).set('Content-Range', file.contentRange);
			res.append('Server-Timing', `media-open;dur=${openMs}`);
			if (head || !file.stream) return res.end();
			await pipeline(file.stream, res);
		} catch (error) {
			if (res.headersSent || res.destroyed) return;
			if (error.statusCode === 416) {
				if (Number.isSafeInteger(error.size)) res.set('Content-Range', `bytes */${error.size}`);
				return res.status(416).end();
			}
			if (error.code !== 'ENOENT' && error.name !== 'NoSuchKey') {
				console.warn('[uploads] media read failed:', error.code || error.name);
			}
			return res.status(404).json({ error: 'File not found' });
		} finally {
			try {
				await releaseAttachment(file);
			} catch (error) {
				console.warn('[uploads] media release failed:', error.code || error.name);
			}
		}
	};
}

const serveInline = serveAttachment();

router.get({
	path: '/file',
	summary: '添付ファイルの表示',
	auth: 'optional',
}, requireSignedInForBrowsing, optionalAuth, serveInline);

router.get({
	path: '/download',
	summary: '添付ファイルのダウンロード',
	auth: 'optional',
}, requireSignedInForBrowsing, optionalAuth, serveAttachment({ download: true }));

// 旧配信URLの添付だけは静的配信せず、同じ権限判定を通す。
function serveLegacyAttachment(req, res, next) {
	if (req.method !== 'GET' && req.method !== 'HEAD') return next();
	let relative;
	try {
		relative = path.posix.normalize('/' + decodeURIComponent(req.path).replace(/\\/g, '/')).slice(1);
	} catch (_) {
		return next();
	}
	const firstSegment = relative.split('/', 1)[0];
	const folder = process.platform === 'win32' ? firstSegment.replace(/[. ]+$/, '') : firstSegment;
	if (folder.toLowerCase() !== 'attachments') return next();
	req.legacyAttachmentFileId = relative;
	return apiCachePolicy(req, res, () => optionalAuth(req, res, () => serveInline(req, res)));
}

router.post({
	path: '/',
	summary: '画像などのファイルをアップロード',
	auth: 'required',
}, requireAuth, uploadLimiter, async (req, res) => {
	const storage = getStorageAdapter(req);
	if (!storage || typeof storage.upload !== 'function') {
		return res.status(501).json({ error: 'Storage adapter not available' });
	}

	const { file, fileName, contentType, as_user_id } = req.body || {};
	let uploadUser;
	try {
		uploadUser = assertPostingUserWritable(
			await resolvePostingUser(req, req.app.locals.dbAdapter, as_user_id),
		);
	} catch (error) {
		if (!error.statusCode) console.error('[uploads] resolve posting user error:', error);
		return res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'アップロードに失敗しました' });
	}
	if (!file || typeof fileName !== 'string' || !fileName.trim()) {
		return res.status(400).json({ error: 'file and fileName are required' });
	}

	const normalizedContentType = normalizeContentType(contentType);
	let buffer;
	try {
		buffer = decodeBase64File(file);
	} catch (_) {
		return res.status(400).json({ error: 'Invalid base64 file data' });
	}

	const maxSize = uploadSizeLimitBytes(fileName);
	if (buffer.length === 0) {
		return res.status(400).json({ error: 'File must not be empty' });
	}
	if (buffer.length > maxSize) {
		return res.status(413).json({
			error: `File too large (max ${maxFileUploadSizeMB}MB)`,
		});
	}

	try {
		const result = await storage.upload({
			file: buffer,
			fileName,
			contentType: normalizedContentType,
			folder: `attachments/${uploadUser.id}`,
		});
		await recordAttachmentSourceForUpload(req, attachmentKey(result?.key || result?.id), uploadUser.id);
		res.json(secureUploadResult(req, result));
	} catch (err) {
		console.error('[uploads] upload error:', err);
		if (err?.code === 'STORAGE_QUOTA_EXCEEDED') {
			return res.status(413).json({
				error: 'ストレージの保存上限を超えるため、アップロードできません。',
				limit_bytes: err.limitBytes,
				used_bytes: err.usedBytes,
			});
		}
		if (Number.isInteger(err?.statusCode)) {
			return res.status(err.statusCode).json({ error: err.message });
		}
		res.status(500).json({ error: 'ファイルのアップロードに失敗しました' });
	}
});

router.get({
	path: '/storage',
	summary: '自分のストレージ使用状況とファイル一覧の取得',
	auth: 'required',
}, requireAuth, async (req, res) => {
	const storage = getStorageAdapter(req);
	if (!storage || typeof storage.getUsage !== 'function' || typeof storage.listFiles !== 'function') {
		return res.status(501).json({ error: 'Storage inventory is not available' });
	}

	const db = req.app.locals.dbAdapter;
	const folder = `attachments/${req.user.id}`;
	const limitBytes = Math.max(1, Number(config.storage?.userQuotaMB || 1024)) * 1024 * 1024;
	const pageSize = Math.max(1, Number(config.limits.storageListPageSize) || 500);
	const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || pageSize, 1), 1000);
	const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
	const appFilter = appFilterValue(req.query.app);
	try {
		if (req.query.lookup_name !== undefined) {
			const name = req.query.lookup_name;
			if (typeof name !== 'string' || !name || Buffer.byteLength(name, 'utf8') > 512 || name.includes('\0')) {
				return res.status(400).json({ error: 'Invalid file name' });
			}
			const find = storage.findFilesByName || StorageAdapter.prototype.findFilesByName;
			const files = await find.call(storage, folder, name);
			return res.json({ file: files[0] || null });
		}
		const poolIds = await resolveStoragePoolUserIds(db, req.user.id);
		const poolFolders = poolIds.length > 0 ? poolIds.map((id) => `attachments/${id}`) : [folder];
		const readInventory = storage.getInventory || StorageAdapter.prototype.getInventory;
		const [inventory, otherUsage] = await Promise.all([
			readInventory.call(storage, folder, { limit: 5000 }),
			Promise.all(poolFolders.filter(poolFolder => poolFolder !== folder).map(poolFolder => storage.getUsage(poolFolder))),
		]);
		const allFiles = inventory.files;
		const usedBytes = [poolFolders.includes(folder) ? inventory.usedBytes : 0, ...otherUsage]
			.reduce((sum, value) => sum + Math.max(0, Number(value) || 0), 0);
		const fileKeys = allFiles.map((file) => (file && typeof file.id === 'string' ? file.id : null)).filter(Boolean);
		let sources = {};
		if (typeof db?.getAttachmentSources === 'function') {
			try {
				sources = (await db.getAttachmentSources(fileKeys)) || {};
			} catch (error) {
				console.warn('[uploads] attachment source lookup failed:', error?.code || error?.name);
			}
		}
		const apps = await buildStorageApps(db, req.user.id, allFiles, sources);
		const filteredFiles = appFilter === 'all'
			? allFiles
			: allFiles.filter((file) => appKeyForSourceRecord(sources[file.id]) === appFilter);
		const pageFiles = filteredFiles.slice(offset, offset + limit);
		const profileUserIds = [...new Set([req.user.id, ...poolIds])];
		const usageMap = await buildStorageUsageMap(db, req.user, req.user.visibilityUser || null, pageFiles.map((file) => file.id), { profileUserIds });
		const files = pageFiles.map((file) => {
			const source = sources[file.id] || null;
			const usage = usageMap[file.id] || { usage_count: 0, usages: [] };
			return {
				...file,
				source_app: appKeyForSourceRecord(source),
				source_name: source?.sourceName || null,
				usage_count: usage.usage_count,
				usages: usage.usages,
			};
		});
		res.json({
			limit_mb: Number(config.storage?.userQuotaMB || 1024),
			limit_bytes: limitBytes,
			used_bytes: Math.max(0, Number(usedBytes) || 0),
			used_percent: Math.min(100, (Math.max(0, Number(usedBytes) || 0) / limitBytes) * 100),
			app: appFilter,
			apps,
			total_files: filteredFiles.length,
			files,
		});
	} catch (err) {
		console.error('[uploads] storage inventory error:', err);
		res.status(500).json({ error: 'ストレージ情報の取得に失敗しました' });
	}
});

router.delete({
	path: '/',
	summary: 'アップロード済みファイルの削除',
	auth: 'required',
}, requireAuth, uploadLimiter, async (req, res) => {
	const storage = getStorageAdapter(req);
	const { fileIds, as_user_id } = req.body || {};
	let uploadUser;
	try {
		uploadUser = assertPostingUserWritable(
			await resolvePostingUser(req, req.app.locals.dbAdapter, as_user_id),
		);
	} catch (error) {
		if (!error.statusCode) console.error('[uploads] resolve posting user error:', error);
		return res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'アップロードに失敗しました' });
	}
	if (!Array.isArray(fileIds) || fileIds.length === 0) {
		return res.status(400).json({ error: 'fileIds is required' });
	}
	if (!storage || typeof storage.delete !== 'function') {
		return res.status(501).json({ error: 'Storage adapter not available' });
	}

	try {
		// 上限を超える入力は、全件を走査し終える前に打ち切る。
		if (fileIds.length > 50000) {
			return res.status(400).json({
				error: `A maximum of ${config.limits.fileDeleteBatchSize} files can be deleted per request`,
			});
		}
		const seenFileIds = new Set();
		const uniqueFileIds = [];
		// 削除は操作中アカウント自身のフォルダのファイルに限る（プールの別アカウントの
		// ファイルは、相手のプロフィール画像等が参照していても気づけないため消さない）。
		for (const fileId of fileIds) {
			if (typeof fileId !== 'string' || !isAttachmentKeyOwnedBy(fileId, [uploadUser.id])) {
				return res.status(403).json({ error: 'You can only delete your own attachments' });
			}
			const canonicalKey = normalizeStorageKey(fileId);
			if (seenFileIds.has(canonicalKey)) continue;
			seenFileIds.add(canonicalKey);
			uniqueFileIds.push(canonicalKey);
			if (uniqueFileIds.length > config.limits.fileDeleteBatchSize) {
				return res.status(400).json({
					error: `A maximum of ${config.limits.fileDeleteBatchSize} files can be deleted per request`,
				});
			}
		}
		const db = req.app.locals.dbAdapter;
		if (await db?.hasPostDraftAttachmentKeys?.(uniqueFileIds) || await db?.hasDesignatedImageCustody?.(uniqueFileIds)) {
			return res.status(409).json({ error: '使用中のファイルは削除できません' });
		}
		if (typeof db?.findAttachmentReferences === 'function') {
			for (const fileId of uniqueFileIds) {
				const references = await db.findAttachmentReferences(fileId, { includePosts: true, includeDms: true, includeGroups: true });
				if (references && ((references.posts || []).length > 0 || (references.groupDms || []).length > 0 || (references.groups || []).length > 0)) {
					return res.status(409).json({ error: '使用中のファイルは削除できません' });
				}
			}
		}
		const claim = typeof db?.claimPostDraftAttachmentDeletion === 'function'
			? await db.claimPostDraftAttachmentDeletion(uniqueFileIds) : [];
		if (claim === null) return res.status(409).json({ error: '使用中のファイルは削除できません' });
		try {
			if (typeof storage.deleteMany === 'function') {
				await storage.deleteMany(uniqueFileIds);
			} else {
				await Promise.all(uniqueFileIds.map((fileId) => storage.delete(fileId)));
			}
		} catch (error) {
			await db?.finishPostDraftAttachmentDeletion?.(claim, false);
			throw error;
		}
		await db?.finishPostDraftAttachmentDeletion?.(claim, true);
		for (const fileId of uniqueFileIds) invalidatePreview(fileId);
		if (typeof db?.deleteAttachmentSources === 'function') {
			try {
				await db.deleteAttachmentSources(uniqueFileIds);
			} catch (error) {
				console.warn('[uploads] attachment source cleanup failed:', error?.code || error?.name);
			}
		}
		res.json({ success: true, deleted_count: uniqueFileIds.length });
	} catch (err) {
		console.error('[uploads] delete error:', err);
		res.status(500).json({ error: 'ファイル削除に失敗しました' });
	}
});

module.exports = router;
module.exports.clearPreviewCache = clearPreviewCache;
module.exports.invalidatePreview = invalidatePreview;
module.exports.uploadSizeLimitBytes = uploadSizeLimitBytes;
module.exports.maxFileUploadSizeBytes = maxFileUploadSizeBytes;

module.exports.serveLegacyAttachment = serveLegacyAttachment;
module.exports.serveAttachment = serveAttachment;
