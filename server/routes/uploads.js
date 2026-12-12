const api = require('../utils/ApiRegistry');
const express = require('express');

let sharpModule = null;
function loadSharp() {
	if (!sharpModule) sharpModule = require('sharp');
	return sharpModule;
}
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { canViewPost } = require('../utils/postVisibility');
const config = require('../config');
const {
	getOriginalFileNameFromStorageKey,
	isDirectUploadKey,
	isOwnedAttachmentKey,
	normalizeContentType,
	normalizeStorageKey,
} = require('../adapters/storage/safeStoragePath');
const {
	resolvePostingUser,
	assertPostingUserWritable,
} = require('../services/auth/PostAsUserService');
const { resolveStoragePoolUserIds } = require('../services/ImposterService');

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
// 生成は画像の読み込みと変換を伴うため、アイコン縮小と共通の枠で絞る。
const { runImageGeneration: runPreviewGeneration } = require('../utils/imageGenerationGate');
const previewGenerations = new Map();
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
	return entry.buffer;
}

function setCachedPreview(fileId, buffer) {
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
	previewCache.set(fileId, { buffer, expiresAt: Date.now() + PREVIEW_CACHE_TTL_MS });
	previewCacheBytes += buffer.length;
}

function clearPreviewCache() {
	previewCache.clear();
	pendingPreviews.clear();
	previewCacheBytes = 0;
}

// 同じIDへの置き換えと削除で、古いプレビューが残らないようにする。
// 生成中のものが後から古い内容を書き戻さないよう世代も進める。
function invalidatePreview(fileId) {
	let key = fileId;
	try {
		key = normalizeStorageKey(fileId);
	} catch (_) {}
	previewGenerations.set(key, (previewGenerations.get(key) || 0) + 1);
	while (previewGenerations.size > 4096) {
		const oldest = previewGenerations.keys().next().value;
		if (oldest === key || pendingPreviews.has(oldest)) break;
		previewGenerations.delete(oldest);
	}
	const entry = previewCache.get(key);
	if (entry) {
		previewCache.delete(key);
		previewCacheBytes -= entry.buffer.length;
	}
	pendingPreviews.delete(key);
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

// attachments/<所有者ID>/... の形から所有者を引く。形が違うキーは null。
function ownerIdFromAttachmentKey(fileId) {
	const parts = String(fileId || '').split('/');
	if (parts.length !== 3 || parts[0] !== 'attachments') return null;
	const id = Number(parts[1]);
	return Number.isInteger(id) && id > 0 ? id : null;
}

function isAcceptedDmMember(dm, userId) {
	if (!dm || userId == null) return false;
	const accepted = Array.isArray(dm.accepted)
		? dm.accepted
		: (dm.unread && Array.isArray(dm.unread._accepted) ? dm.unread._accepted : dm.member);
	return (Array.isArray(accepted) ? accepted : []).map(Number).includes(Number(userId));
}

// 添付の閲覧可否。公開投稿の添付はゲストにも見える。
// 逆引きできないファイルは所有者だけが取得できる。
// isPublic はゲストにも見える添付かどうかで、プレビューのキャッシュ可否に使う。
async function authorizeAttachmentAccess(req, fileId) {
	const db = req.app.locals.dbAdapter;
	const viewerId = req.user?.id != null ? Number(req.user.id) : null;
	const ownerId = ownerIdFromAttachmentKey(fileId);
	if (viewerId != null && ownerId != null && viewerId === ownerId) {
		return { allowed: true, isPublic: false };
	}
	let references = null;
	try {
		references = typeof db?.findAttachmentReferences === 'function'
			? await db.findAttachmentReferences(fileId)
			: null;
	} catch (_) {
		references = null;
	}
	if (!references) return { allowed: false, isPublic: false };
	let allowed = false;
	let isPublic = false;
	for (const post of references.posts || []) {
		if (!isPublic && await canViewPost(db, post, null)) isPublic = true;
		if (!allowed && viewerId != null && await canViewPost(db, post, viewerId)) allowed = true;
		if (allowed && isPublic) break;
	}
	if (viewerId == null) allowed = isPublic;
	if (!allowed) {
		for (const dm of references.groupDms || []) {
			if (isAcceptedDmMember(dm, viewerId)) {
				allowed = true;
				break;
			}
		}
	}
	return { allowed, isPublic };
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
		const uploadUser = await resolveUploadUser(req, as_user_id);
		if (replaceId) {
			let normalizedReplaceId;
			try {
				normalizedReplaceId = normalizeStorageKey(replaceId);
			} catch (_) {
				return res.status(400).json({ error: 'Invalid replaceId' });
			}
			if (!isDirectUploadKey(normalizedReplaceId, uploadUser.id)) {
				return res.status(403).json({ error: 'You can only replace your own attachments' });
			}
			const url = typeof storage.getPublicUrl === 'function'
				? await storage.getPublicUrl(normalizedReplaceId)
				: null;
			return res.json({ id: normalizedReplaceId, url, key: normalizedReplaceId, replaced: true });
		}
		const target = storage.createUploadTarget({
			fileName,
			contentType: /^image\//i.test(String(contentType || '')) ? 'image/webp' : contentType,
			folder: `attachments/${uploadUser.id}`,
		});
		return res.json({ id: target.id, url: target.url, key: target.key });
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
		uploadId = decodeURIComponent(String(req.params[0] || '')).replace(/^\/+/, '');
	} catch (_) {
		return res.status(400).json({ error: 'Invalid upload id' });
	}
	try {
		const uploadUser = await resolveUploadUser(req, req.headers['x-as-user-id']);
		if (!isDirectUploadKey(uploadId, uploadUser.id)) {
			return res.status(403).json({ error: 'You can only upload to your own attachments' });
		}
		if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
			return res.status(400).json({ error: 'File body is required' });
		}
		if (req.body.length > uploadSizeLimitBytes(uploadId)) return res.status(413).json({ error: `File too large (max ${maxFileUploadSizeMB}MB)` });
		const result = await storage.uploadToId({
			file: req.body,
			id: uploadId,
			key: uploadId,
			folder: `attachments/${uploadUser.id}`,
			contentType: req.headers['content-type'],
			fileName: uploadId.split('/').pop(),
		});
		invalidatePreview(uploadId);
		return res.json(result);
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
}, optionalAuth, async (req, res) => {
	const storage = getStorageAdapter(req);
	if (!storage || typeof storage.read !== 'function') {
		return res.status(501).json({ error: 'Storage adapter not available' });
	}

	let fileId;
	try {
		fileId = normalizeStorageKey(req.query.file_id);
	} catch (_) {
		return res.status(400).json({ error: 'Invalid file_id' });
	}
	if (!fileId.startsWith('attachments/')) {
		return res.status(404).json({ error: 'Preview not found' });
	}

	const access = await authorizeAttachmentAccess(req, fileId);
	if (!access.allowed) {
		return res.status(403).json({ error: 'Preview not found' });
	}

	try {
		let preview = access.isPublic ? getCachedPreview(fileId) : null;
		if (!preview) {
			if (!pendingPreviews.has(fileId)) {
				const generation = previewGenerations.get(fileId) || 0;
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
					if (access.isPublic && (previewGenerations.get(fileId) || 0) === generation) {
						setCachedPreview(fileId, generated);
					}
					return generated;
				});
				pendingPreviews.set(fileId, task);
				task.catch(() => {}).finally(() => {
					if (pendingPreviews.get(fileId) === task) pendingPreviews.delete(fileId);
				});
			}
			preview = await pendingPreviews.get(fileId);
		}
		res.set({
			'Content-Type': 'image/webp',
			// 同じIDのファイルは置き換えと削除ができるため、長く固定しない。
			// 非公開の添付は共有キャッシュに残さない。
			'Cache-Control': access.isPublic ? 'public, max-age=300' : 'private, no-store',
			'X-Content-Type-Options': 'nosniff',
		});
		res.send(preview);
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

router.get({
	path: '/download',
	summary: '添付ファイルのダウンロード',
	auth: 'optional',
}, optionalAuth, async (req, res) => {
	const storage = getStorageAdapter(req);
	if (!storage || typeof storage.read !== 'function') {
		return res.status(501).json({ error: 'Storage adapter not available' });
	}

	let fileId;
	try {
		fileId = normalizeStorageKey(req.query.file_id);
	} catch (_) {
		return res.status(400).json({ error: 'Invalid file_id' });
	}
	if (!fileId.startsWith('attachments/')) {
		return res.status(404).json({ error: 'File not found' });
	}

	const access = await authorizeAttachmentAccess(req, fileId);
	if (!access.allowed) {
		return res.status(403).json({ error: 'File not found' });
	}

	try {
		const file = await storage.read(fileId);
		if (!file?.buffer) {
			return res.status(404).json({ error: 'File not found' });
		}
		const fileName = getOriginalFileNameFromStorageKey(fileId);
		const asciiFileName = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '_');
		res.set({
			'Content-Type': normalizeContentType(file.contentType),
			'Content-Disposition': `attachment; filename="${asciiFileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
			'Content-Length': file.buffer.length,
			...(access.isPublic ? {} : { 'Cache-Control': 'private, no-store' }),
			'X-Content-Type-Options': 'nosniff',
		});
		return res.send(file.buffer);
	} catch (err) {
		if (err?.code === 'ENOENT' || err?.name === 'NoSuchKey') {
			return res.status(404).json({ error: 'File not found' });
		}
		console.warn('[uploads] download error:', err.message);
		return res.status(404).json({ error: 'File not found' });
	}
});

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
		res.json(result);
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

	const folder = `attachments/${req.user.id}`;
	const limitBytes = Math.max(1, Number(config.storage?.userQuotaMB || 1024)) * 1024 * 1024;
	const pageSize = Math.max(1, Number(config.limits.storageListPageSize) || 500);
	const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || pageSize, 1), 1000);
	const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
	try {
		const poolIds = await resolveStoragePoolUserIds(req.app.locals.dbAdapter, req.user.id);
		const poolFolders = poolIds.length > 0 ? poolIds.map((id) => `attachments/${id}`) : [folder];
		const [poolUsage, files] = await Promise.all([
			Promise.all(poolFolders.map((poolFolder) => storage.getUsage(poolFolder))),
			storage.listFiles(folder, { limit, offset }),
		]);
		const usedBytes = poolUsage.reduce((sum, value) => sum + Math.max(0, Number(value) || 0), 0);
		res.json({
			limit_mb: Number(config.storage?.userQuotaMB || 1024),
			limit_bytes: limitBytes,
			used_bytes: Math.max(0, Number(usedBytes) || 0),
			used_percent: Math.min(100, (Math.max(0, Number(usedBytes) || 0) / limitBytes) * 100),
			files: Array.isArray(files) ? files : [],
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
		for (const fileId of fileIds) {
			if (typeof fileId === 'string' && seenFileIds.has(fileId)) continue;
			if (typeof fileId !== 'string' || !isOwnedAttachmentKey(fileId, uploadUser.id)) {
				return res.status(403).json({ error: 'You can only delete your own attachments' });
			}
			seenFileIds.add(fileId);
			uniqueFileIds.push(fileId);
			if (uniqueFileIds.length > config.limits.fileDeleteBatchSize) {
				return res.status(400).json({
					error: `A maximum of ${config.limits.fileDeleteBatchSize} files can be deleted per request`,
				});
			}
		}
		if (typeof storage.deleteMany === 'function') {
			await storage.deleteMany(uniqueFileIds);
		} else {
			await Promise.all(uniqueFileIds.map((fileId) => storage.delete(fileId)));
		}
		for (const fileId of uniqueFileIds) invalidatePreview(fileId);
		res.json({ success: true, deleted_count: uniqueFileIds.length });
	} catch (err) {
		console.error('[uploads] delete error:', err);
		res.status(500).json({ error: 'ファイル削除に失敗しました' });
	}
});

module.exports = router;
module.exports.clearPreviewCache = clearPreviewCache;
module.exports.uploadSizeLimitBytes = uploadSizeLimitBytes;
module.exports.maxFileUploadSizeBytes = maxFileUploadSizeBytes;
