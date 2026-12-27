'use strict';

/**
 * Service for generating Open Graph Protocol (OGP) tags, HTML meta embeds,
 * and oEmbed responses for Discord, Twitter/X, Mastodon, Slack, and other platforms.
 */

const { extractViewContent } = require('../utils/viewContent');
const crypto = require('node:crypto');
const { isIP } = require('node:net');
const config = require('../config');
const { attachmentFileUrl, getConfiguredApiPublicUrl, getShareUrl } = require('../utils/nyaitterAddress');
const { isPublicAddress } = require('../utils/publicAddress');
const { getPostPreviewAttachments } = require('./EmbedService');

const BOT_USER_AGENTS = [
	'discordbot',
	'twitterbot',
	'facebookexternalhit',
	'slackbot',
	'telegrambot',
	'linespider',
	'applebot',
	'linkedinbot',
	'googlebot',
	'bingbot',
	'yandexbot',
	'baiduspider',
	'duckduckbot',
	'embedly',
	'quora link preview',
	'outbrain',
	'vkshare',
	'w3c_validator',
];

// アプリ名のトークンはプレビュー取得（素のUA）とアプリ内ブラウザ（ブラウザUA＋アプリ名）の
// 両方に現れるため、エンジン署名のないUAのときだけクローラーとみなす。
const APP_NAME_USER_AGENTS = [
	'mastodon',
	'misskey',
	'pleroma',
	'whatsapp',
	'pinterest',
];

function isCrawler(userAgent) {
	if (!userAgent || typeof userAgent !== 'string') return false;
	const lower = userAgent.toLowerCase();
	if (BOT_USER_AGENTS.some((bot) => lower.includes(bot))) return true;
	if (!APP_NAME_USER_AGENTS.some((app) => lower.includes(app))) return false;
	return !(lower.includes('applewebkit') || lower.includes('gecko'));
}

function escapeHtml(str) {
	if (!str) return '';
	return String(str)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function parseHttpUrl(value) {
	if (!/^https?:\/\/[^/]/i.test(value) || /[\\\x00-\x20\x7f]/.test(value)) return null;
	try {
		const url = new URL(value);
		return url.hostname && !url.username && !url.password ? url : null;
	} catch (_) {
		return null;
	}
}

function resolveMediaUrl(raw, publicUrl) {
	if (!raw || typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (!trimmed || /[\\\x00-\x20\x7f]/.test(trimmed) || trimmed.startsWith('//')) return null;
	if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
		const url = parseHttpUrl(trimmed);
		if (!url) return null;
		if (url.origin === parseHttpUrl(publicUrl)?.origin || url.origin === parseHttpUrl(getConfiguredApiPublicUrl())?.origin) {
			return trimmed;
		}
		const host = url.hostname.replace(/^\[|\]$|\.$/g, '');
		if (host === 'localhost' || host.endsWith('.localhost') || (isIP(host) && !isPublicAddress(host))) return null;
		return trimmed;
	}

	const base = (publicUrl || '').replace(/\/+$/, '');
	if (/^[a-zA-Z0-9_-]+$/.test(trimmed)) {
		return `${base}/user_files/${encodeURIComponent(trimmed)}`;
	}
	const path = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
	return `${base}${path}`;
}

function resolveAuthorAvatar(author, publicUrl) {
	if (!author) return null;
	const base = (publicUrl || '').replace(/\/+$/, '');
	const iconData = author.icon_data || author.iconData || author.avatar;
	if (iconData && typeof iconData === 'string') {
		const raw = iconData.trim();
		const resolved = /^\/|^https?:\/\//i.test(raw) ? resolveMediaUrl(raw, publicUrl) : null;
		if (resolved) return resolved;
	}
	if (author.id != null) {
		if (config.server.guestBrowsingDisabled) {
			return iconData
				? `${getShareUrl()}/preview-media/users/${encodeURIComponent(String(author.id))}/icon`
				: `${base}/emoji/neko.svg`;
		}
		const apiBase = iconData ? getConfiguredApiPublicUrl() || base : base;
		const endpoint = config.server.apiEndpoint === '/' ? '' : config.server.apiEndpoint;
		return `${apiBase}${endpoint}/api/users/${encodeURIComponent(String(author.id))}/icon`;
	}
	return `${base}/logo.png`;
}

function formatUserDisplayId(author) {
	if (!author) return '';
	let base = '';
	if (author.nyaitter_id) {
		const raw = String(author.nyaitter_id);
		base = raw.startsWith('#') ? raw : `#${raw}`;
	} else if (author.id != null) {
		base = `#${author.id}`;
	}
	if (author.handle_id && base) return `@${author.handle_id}${base}`;
	return base;
}

function isVideoAttachment(att) {
	if (!att) return false;
	const type = String(att.type || att.contentType || '').toLowerCase();
	const name = String(att.name || '').toLowerCase();
	return (
		type.startsWith('video/') ||
		type === 'video' ||
		/\.(mp4|webm|mov|mkv|avi|m4v)$/i.test(name)
	);
}

function isAudioAttachment(att) {
	if (!att) return false;
	const type = String(att.type || att.contentType || '').toLowerCase();
	const name = String(att.name || '').toLowerCase();
	return (
		type.startsWith('audio/') ||
		type === 'audio' ||
		/\.(mp3|ogg|wav|m4a|aac|flac|opus)$/i.test(name)
	);
}

function isImageAttachment(att) {
	if (!att) return false;
	const type = String(att.type || att.contentType || '').toLowerCase();
	const name = String(att.name || '').toLowerCase();
	return (
		type.startsWith('image/') ||
		type === 'image' ||
		/\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(name)
	);
}

function extractMediaAttachments(post, publicUrl) {
	const images = [];
	const videos = [];
	const audios = [];
	for (const att of getPostPreviewAttachments(post)) {
		if (!att) continue;
		let fullUrl = null;
		if (typeof att === 'string') {
			fullUrl = resolveMediaUrl(att, publicUrl);
		} else if (typeof att.key === 'string' && att.key) {
			fullUrl = config.server.guestBrowsingDisabled
				? `${getShareUrl()}/preview-media/posts/${encodeURIComponent(post.id)}?file_id=${encodeURIComponent(att.key)}`
				: attachmentFileUrl(att.key, getConfiguredApiPublicUrl() || publicUrl);
		}
		if (!fullUrl) continue;

		if (isVideoAttachment(att)) {
			videos.push({
				url: fullUrl,
				contentType: (att && typeof att === 'object' && att.contentType) || (fullUrl.endsWith('.webm') ? 'video/webm' : 'video/mp4'),
				name: (att && typeof att === 'object' && (att.name)) || 'video',
			});
		} else if (isAudioAttachment(att)) {
			audios.push({
				url: fullUrl,
				contentType: (att && typeof att === 'object' && att.contentType) || 'audio/mpeg',
				name: (att && typeof att === 'object' && (att.name)) || 'audio',
			});
		} else if (isImageAttachment(att) || (!att.type && !att.contentType)) {
			images.push({
				url: fullUrl,
				contentType: (att && typeof att === 'object' && att.contentType) || 'image/jpeg',
				name: (att && typeof att === 'object' && (att.name)) || 'image',
				alt: att?.alt,
			});
		}
	}
	return { images, videos, audios };
}

const NAMED_COLORS = new Set([
	'black', 'white', 'red', 'green', 'blue', 'yellow', 'orange',
	'purple', 'pink', 'gray', 'grey', 'brown', 'cyan', 'magenta',
	'lime', 'navy', 'teal', 'silver', 'maroon', 'olive', 'aqua',
	'fuchsia',
]);

// 生成済みタグの中身には置換をかけない。リンクの中へ別のリンクが入るのを防ぐ。
function replaceOutsideGeneratedTags(text, pattern, replacer) {
	const source = `(?:<a\\b[^>]*>[\\s\\S]*?</a>|<[^>]*>)|(?:${pattern.source})`;
	const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
	return String(text).replace(new RegExp(source, flags), (match, ...rest) => {
		if (match.startsWith('<')) return match;
		return replacer(match, ...rest);
	});
}

const ESCAPED_URL_CHARACTERS = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };

function isSafeEscapedLink(url) {
	return Boolean(parseHttpUrl(url.replace(/&(amp|lt|gt|quot|#39);/g, (_, entity) => ESCAPED_URL_CHARACTERS[entity])));
}

/**
 * NyarkDown 及び Markdown の装飾を安全な HTML へ変換する。
 *
 * @param {string} content 元のポストテキスト
 * @param {string} publicUrl サーバーのベースURL
 * @returns {string} 装飾適用済みの安全なHTML文字列
 */
function renderDecoratedContentHtml(content, publicUrl = '') {
	if (!content) return '';
	let text = String(content);

	// 描画ごとに変わる合言葉でコード片を保護する。本文中の偽物と被らない。
	const placeholderNonce = crypto.randomBytes(8).toString('hex');
	const codeBlockPlaceholder = (idx) => `\u0000CODEBLOCK${placeholderNonce}-${idx}\u0000`;
	const inlineCodePlaceholder = (idx) => `\u0000INLINECODE${placeholderNonce}-${idx}\u0000`;

	// 1. コードブロックの保護
	const codeBlocks = [];
	text = text.replace(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g, (_, lang, code) => {
		const idx = codeBlocks.length;
		codeBlocks.push(`<pre style="background:#282c34;color:#abb2bf;padding:12px;border-radius:8px;overflow-x:auto;font-family:monospace;font-size:0.9em;margin:8px 0;"><code>${escapeHtml(code.trim())}</code></pre>`);
		return codeBlockPlaceholder(idx);
	});

	// 2. インラインコードの保護
	const inlineCodes = [];
	text = text.replace(/`([^`\r\n]+)`/g, (_, code) => {
		const idx = inlineCodes.length;
		inlineCodes.push(`<code style="background:rgba(0,0,0,0.06);padding:2px 5px;border-radius:4px;font-family:monospace;font-size:0.9em;color:#e06c75;">${escapeHtml(code)}</code>`);
		return inlineCodePlaceholder(idx);
	});

	// 3. HTMLエスケープ
	text = escapeHtml(text);

	// 4. NyarkDown 装飾タグのパース
	// [c=color]...[/c], [color=color]...[/color], [c=color]...[/]
	text = text.replace(/\[(?:c|color)=([#a-zA-Z0-9]+)\]([\s\S]*?)\[\/(?:c|color)?\]/gi, (match, color, inner) => {
		const clr = color.toLowerCase();
		const validColor = /^#[0-9a-f]{3,8}$/i.test(clr) || NAMED_COLORS.has(clr);
		if (validColor) {
			return `<span style="color:${clr};">${inner}</span>`;
		}
		return inner;
	});

	// [s=size]...[/s], [size=size]...[/size], [s=size]...[/] (0.5 〜 3)
	text = text.replace(/\[(?:s|size)=([0-9.]+)\]([\s\S]*?)\[\/(?:s|size)?\]/gi, (match, size, inner) => {
		const num = parseFloat(size);
		if (Number.isFinite(num) && num >= 0.5 && num <= 3) {
			return `<span style="font-size:${num}em;">${inner}</span>`;
		}
		return inner;
	});

	// [r=rotate]...[/r], [rotate=rotate]...[/rotate] (-180 〜 180 deg)
	text = text.replace(/\[(?:r|rotate)=(-?[0-9.]+)\]([\s\S]*?)\[\/(?:r|rotate)?\]/gi, (match, deg, inner) => {
		const num = parseFloat(deg);
		if (Number.isFinite(num) && num >= -180 && num <= 180) {
			return `<span style="display:inline-block;transform:rotate(${num}deg);">${inner}</span>`;
		}
		return inner;
	});

	// [x=val]...[/x], [y=val]...[/y] (-2 〜 2 em)
	text = text.replace(/\[x=(-?[0-9.]+)\]([\s\S]*?)\[\/x?\]/gi, (match, val, inner) => {
		const num = parseFloat(val);
		if (Number.isFinite(num) && num >= -2 && num <= 2) {
			return `<span style="display:inline-block;transform:translateX(${num}em);">${inner}</span>`;
		}
		return inner;
	});
	text = text.replace(/\[y=(-?[0-9.]+)\]([\s\S]*?)\[\/y?\]/gi, (match, val, inner) => {
		const num = parseFloat(val);
		if (Number.isFinite(num) && num >= -2 && num <= 2) {
			return `<span style="display:inline-block;transform:translateY(${num}em);">${inner}</span>`;
		}
		return inner;
	});

	// [ruby=rt]...[/ruby], [rb=rt]...[/rb]
	text = text.replace(/\[(?:ruby|rb)=([^\]\r\n]+)\]([\s\S]*?)\[\/(?:ruby|rb)?\]/gi, (_, rt, inner) => {
		return `<ruby>${inner}<rp>(</rp><rt>${rt}</rt><rp>)</rp></ruby>`;
	});

	// 5. Markdown インライン装飾
	// ***太字斜体***
	text = text.replace(/\*\*\*([^*\r\n]+)\*\*\*/g, '<strong><em>$1</em></strong>');
	// **太字** / __太字__
	text = text.replace(/\*\*([^*\r\n]+)\*\*/g, '<strong>$1</strong>');
	text = text.replace(/__([^_\r\n]+)__/g, '<strong>$1</strong>');
	// *斜体*
	text = text.replace(/\*([^*\r\n]+)\*/g, '<em>$1</em>');
	// ~~取り消し線~~
	text = text.replace(/~~([^~\r\n]+)~~/g, '<s>$1</s>');
	// ==ハイライト==
	text = text.replace(/==([^=\r\n]+)==/g, '<mark style="background:#ffeb3b;color:#222;padding:0 2px;border-radius:2px;">$1</mark>');
	// ++下線++
	text = text.replace(/\+\+([^+・\r\n]+)\+\+/g, '<u>$1</u>');
	// ||ネタバレ||
	text = text.replace(/\|\|([^|\r\n]+)\|\|/g, '<span style="background:#4a4a4a;color:#4a4a4a;border-radius:4px;padding:0 4px;cursor:pointer;" title="クリックして表示" onclick="this.style.color=\'inherit\';this.style.background=\'rgba(0,0,0,0.08)\';">$1</span>');
	// ^上付き^ / ~下付き~
	text = text.replace(/\^([^\^\r\n]+)\^/g, '<sup>$1</sup>');
	text = text.replace(/~([^~\r\n]+)~/g, '<sub>$1</sub>');

	// 6. リンク・メンション・ハッシュタグ・カスタム絵文字
	// Markdown リンク [ラベル](URL)
	text = text.replace(/\[([^\]\r\n]+)\]\(((?:https?:\/\/)[^\s)<>"\x00]+)\)/gi, (_, label, url) => {
		if (!isSafeEscapedLink(url)) return label;
		return `<a href="${url}" target="_blank" rel="noopener noreferrer" style="color:#79529c;text-decoration:underline;">${label}</a>`;
	});

	// 自動URLリンク
	text = replaceOutsideGeneratedTags(text, /https?:\/\/[a-zA-Z0-9\-._~:/?#[\]@!$&'()*+,;=]+/gi, (url) => {
		if (!isSafeEscapedLink(url)) return url;
		return `<a href="${url}" target="_blank" rel="noopener noreferrer" style="color:#79529c;text-decoration:underline;word-break:break-all;">${url}</a>`;
	});

	// メンション @123 または @name
	text = replaceOutsideGeneratedTags(text, /@(\d+)/g, (_, userId) => {
		return `<a href="${escapeHtml(publicUrl)}/#profile/${userId}" style="color:#79529c;font-weight:600;text-decoration:none;">@#${userId.padStart(4, '0')}</a>`;
	});

	// ハッシュタグ #tag
	text = replaceOutsideGeneratedTags(text, /(?:^|\s)#([a-zA-Z0-9_\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+)/g, (match, tag) => {
		return ` <a href="${escapeHtml(publicUrl)}/#explore?q=%23${encodeURIComponent(tag)}" style="color:#79529c;font-weight:500;text-decoration:none;">#${tag}</a>`;
	});

	// カスタム絵文字 _emoji_
	text = replaceOutsideGeneratedTags(text, /_([A-Za-z0-9_-]{1,80})_/g, (_, emojiId) => {
		return `<img src="${escapeHtml(publicUrl)}/emoji/${encodeURIComponent(emojiId)}.svg" alt="_${emojiId}_" style="height:1.2em;vertical-align:-0.2em;margin:0 0.05em;" onerror="this.replaceWith(this.alt)" />`;
	});

	// 7. 見出しと引用
	text = text.split('\n').map((line) => {
		if (/^###\s+(.*)$/.test(line)) {
			return line.replace(/^###\s+(.*)$/, '<h4 style="margin:12px 0 6px 0;font-size:1.1em;font-weight:bold;">$1</h4>');
		}
		if (/^##\s+(.*)$/.test(line)) {
			return line.replace(/^##\s+(.*)$/, '<h3 style="margin:14px 0 6px 0;font-size:1.2em;font-weight:bold;">$1</h3>');
		}
		if (/^#\s+(.*)$/.test(line)) {
			return line.replace(/^#\s+(.*)$/, '<h2 style="margin:16px 0 8px 0;font-size:1.3em;font-weight:bold;">$1</h2>');
		}
		if (/^&gt;\s*(.*)$/.test(line)) {
			return line.replace(/^&gt;\s*(.*)$/, '<blockquote style="border-left:4px solid #79529c;padding-left:10px;margin:6px 0;color:#555;font-style:italic;">$1</blockquote>');
		}
		return line;
	}).join('\n');

	// 8. 改行を <br> に変換
	text = text.replace(/\r?\n/g, '<br />');

	// 9. 保護していたコードブロックとインラインコードの復元
	inlineCodes.forEach((html, idx) => {
		text = text.replace(inlineCodePlaceholder(idx), () => html);
	});
	codeBlocks.forEach((html, idx) => {
		text = text.replace(codeBlockPlaceholder(idx), () => html);
	});

	return text;
}

function getOembedDiscoveryUrl(baseUrl, targetUrl) {
	return `${baseUrl.replace(/\/+$/, '')}/api/oembed?url=${encodeURIComponent(targetUrl)}`;
}

const graphemes = new Intl.Segmenter('ja', { granularity: 'grapheme' });

function truncateText(value, limit, suffix = '...') {
	const text = String(value ?? '').toWellFormed();
	if (text.length <= limit) return text;
	const segments = graphemes.segment(text)[Symbol.iterator]();
	let cut = 0;
	for (let count = 0; count <= limit; count++) {
		const { value: segment, done } = segments.next();
		if (done) return text;
		if (count === limit - suffix.length) cut = segment.index;
	}
	return text.slice(0, cut) + suffix;
}

function isoDate(value) {
	if (value == null || value === '') return null;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function postPublishedTime(post) {
	return isoDate(post?.createdAt ?? post?.created_at);
}

function postPreviewText(post) {
	const content = extractViewContent(post?.content || '');
	return post?.isArticle ? (post.view_content ?? post.viewContent ?? content) : content;
}

function generatePostOgpTags({ post, author, publicUrl, oembedBaseUrl = publicUrl }) {
	const authorName = author?.name || 'Unknown User';
	const userDisplayId = formatUserDisplayId(author);
	const title = userDisplayId ? `${authorName} (${userDisplayId}) on Nyaitter` : `${authorName} on Nyaitter`;

	const cleanContent = postPreviewText(post);
	// 対象年齢が付いた投稿は、OGP でも本文・添付を出さない。
	const ageRestricted = Number(post?.age_rating ?? post?.ageRating ?? 0) > 0;
	let description = cleanContent;
	if (post?.mask || ageRestricted) {
		description = '🔒 [この投稿はマスクされています]';
	} else if (!description && post?.attachments?.length > 0) {
		description = `[添付ファイル ${post.attachments.length}件]`;
	}
	if (!description) {
		description = 'Nyaitterのポスト';
	}
	description = truncateText(description, 300);

	const postUrl = `${publicUrl}/posts/${post?.id}`;
	const avatarUrl = resolveAuthorAvatar(author, publicUrl);
	const { images, videos, audios } = extractMediaAttachments(post, publicUrl);

	const firstImage = images[0]?.url || null;
	const firstVideo = videos[0] || null;
	const firstAudio = audios[0] || null;

	let twitterCard = 'summary';
	if (firstVideo) {
		twitterCard = 'player';
	} else if (firstImage) {
		twitterCard = 'summary_large_image';
	}

	const themeColor = '#79529c';
	const oEmbedUrl = getOembedDiscoveryUrl(oembedBaseUrl, postUrl);

	let videoTags = '';
	if (firstVideo) {
		videoTags = `
    <!-- Video Player for Discord/Twitter -->
    <meta property="og:video" content="${escapeHtml(firstVideo.url)}" />
    <meta property="og:video:secure_url" content="${escapeHtml(firstVideo.url)}" />
    <meta property="og:video:type" content="${escapeHtml(firstVideo.contentType)}" />
    <meta property="og:video:width" content="1280" />
    <meta property="og:video:height" content="720" />
    <meta name="twitter:player" content="${escapeHtml(firstVideo.url)}" />
    <meta name="twitter:player:width" content="1280" />
    <meta name="twitter:player:height" content="720" />
`;
	}

	let audioTags = '';
	if (firstAudio) {
		audioTags = `
    <!-- Audio Player -->
    <meta property="og:audio" content="${escapeHtml(firstAudio.url)}" />
    <meta property="og:audio:secure_url" content="${escapeHtml(firstAudio.url)}" />
    <meta property="og:audio:type" content="${escapeHtml(firstAudio.contentType)}" />
`;
	}

	// 複数画像がある場合は複数の og:image タグを出力
	let imageTags = '';
	if (images.length > 0) {
		imageTags = images.slice(0, 4).map((img) => `    <meta property="og:image" content="${escapeHtml(img.url)}" />${img.alt === undefined ? '' : `<meta property="og:image:alt" content="${escapeHtml(img.alt)}" />`}`).join('\n');
	} else if (avatarUrl) {
		imageTags = `    <meta property="og:image" content="${escapeHtml(avatarUrl)}" />`;
	} else {
		imageTags = `    <meta property="og:image" content="${escapeHtml(publicUrl)}/logo.png" />`;
	}

	const twitterImage = firstImage || avatarUrl || `${publicUrl}/logo.png`;
	const publishedTime = postPublishedTime(post);
	const authorUrl = author?.id == null ? null : `${publicUrl}/#profile/${encodeURIComponent(author.id)}`;

	return `
    <title>${escapeHtml(title)}</title>
    <meta name="description" content="${escapeHtml(description)}" />
    <meta name="theme-color" content="${themeColor}" />

    <!-- Open Graph / Facebook / Discord -->
    <meta property="og:type" content="${firstVideo ? 'video.other' : (firstAudio ? 'music.song' : 'article')}" />
    <meta property="og:site_name" content="Nyaitter" />
    <meta property="og:title" content="${escapeHtml(title)}" />
    <meta property="og:description" content="${escapeHtml(description)}" />
    <meta property="og:url" content="${escapeHtml(postUrl)}" />
    ${authorUrl ? `<meta property="article:author" content="${escapeHtml(authorUrl)}" />` : ''}
    ${publishedTime ? `<meta property="article:published_time" content="${escapeHtml(publishedTime)}" />` : ''}
${imageTags}
${videoTags}${audioTags}
    <!-- Twitter / X -->
    <meta name="twitter:card" content="${twitterCard}" />
    <meta name="twitter:site" content="@Nyaitter" />
    <meta name="twitter:title" content="${escapeHtml(title)}" />
    <meta name="twitter:description" content="${escapeHtml(description)}" />
    <meta name="twitter:image" content="${escapeHtml(twitterImage)}" />
    ${images[0]?.alt ? `<meta name="twitter:image:alt" content="${escapeHtml(images[0].alt)}" />` : ''}

    <!-- oEmbed -->
    <link rel="alternate" type="application/json+oembed" href="${escapeHtml(oEmbedUrl)}" title="${escapeHtml(title)}" />
`;
}

function generateOembedJson({ post, author, publicUrl, postUrl }) {
	const authorName = author ? author.name : 'Nyaitter User';
	const userDisplayId = formatUserDisplayId(author);
	const fullAuthorTitle = userDisplayId ? `${authorName} (${userDisplayId})` : authorName;
	const authorUrl = author?.id == null ? publicUrl : `${publicUrl}/#profile/${encodeURIComponent(author.id)}`;
	const avatarUrl = resolveAuthorAvatar(author, publicUrl);

	// マスク・対象年齢付きの投稿は、埋め込みでも本文・添付を出さない
	// （OGP タグ側の抑制と揃える。title にも生の本文を使わない）。
	const ageRestricted = Number(post?.age_rating ?? post?.ageRating ?? 0) > 0;
	const suppressed = Boolean(post?.mask) || ageRestricted;
	const { images, videos, audios } = extractMediaAttachments(post, publicUrl);
	const firstImage = images[0]?.url || null;
	const firstVideo = videos[0] || null;

	const cleanContent = postPreviewText(post);
	const publishedTime = postPublishedTime(post);
	const decoratedHtml = renderDecoratedContentHtml(
		suppressed ? '🔒 [この投稿はマスクされています]' : post?.isArticle
			? truncateText(cleanContent, 300)
			: post?.content || '',
		publicUrl,
	);

	const json = {
		version: '1.0',
		type: 'rich',
		provider_name: 'Nyaitter',
		provider_url: publicUrl,
		author_name: fullAuthorTitle,
		author_url: authorUrl,
		author_icon_url: avatarUrl,
		title: suppressed ? '🔒 [この投稿はマスクされています]' : truncateText(post?.articleTitle || cleanContent || 'Nyaitter Post', 100),
		...(publishedTime && { published_time: publishedTime }),
	};

	if (firstImage) {
		json.thumbnail_url = firstImage;
		json.thumbnail_width = 1200;
		json.thumbnail_height = 630;
	} else if (avatarUrl) {
		json.thumbnail_url = avatarUrl;
	}

	let mediaEmbedHtml = '';
	if (images.length === 1) {
		mediaEmbedHtml = `<div style="margin-top:10px;"><img src="${escapeHtml(images[0].url)}" alt="${escapeHtml(images[0].alt ?? 'image')}" style="max-width:100%;max-height:400px;border-radius:8px;object-fit:cover;" /></div>`;
	} else if (images.length > 1) {
		const imgItems = images.slice(0, 4).map((img) => `<img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.alt ?? 'image')}" style="width:100%;height:140px;object-fit:cover;border-radius:6px;" />`).join('');
		mediaEmbedHtml = `<div style="display:grid;grid-template-columns:repeat(2,1fr);gap:6px;margin-top:10px;">${imgItems}</div>`;
	} else if (firstVideo) {
		mediaEmbedHtml = `<div style="margin-top:10px;"><video controls width="100%" style="max-height:400px;border-radius:8px;background:#000;" poster="${escapeHtml(avatarUrl || '')}"><source src="${escapeHtml(firstVideo.url)}" type="${escapeHtml(firstVideo.contentType)}"></video></div>`;
	} else if (audios.length > 0) {
		mediaEmbedHtml = `<div style="margin-top:10px;"><audio controls style="width:100%;" src="${escapeHtml(audios[0].url)}"></audio></div>`;
	}

	json.html = `<blockquote class="nyaitter-embed" style="max-width:540px;margin:12px auto;padding:16px;background:#ffffff;border:1px solid #e1e8ed;border-radius:12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#222;box-shadow:0 2px 8px rgba(0,0,0,0.06);">
    <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;">
        ${avatarUrl ? `<img src="${escapeHtml(avatarUrl)}" alt="${escapeHtml(authorName)}" style="width:40px;height:40px;border-radius:50%;object-fit:cover;" />` : ''}
        <div>
            <div style="font-weight:700;font-size:15px;color:#111;"><a href="${escapeHtml(authorUrl)}" style="color:inherit;text-decoration:none;">${escapeHtml(authorName)}</a></div>
            ${userDisplayId ? `<div style="font-size:13px;color:#657786;">${escapeHtml(userDisplayId)}</div>` : ''}
        </div>
    </div>
    <div style="font-size:15px;line-height:1.5;word-break:break-word;">${decoratedHtml}</div>
    ${mediaEmbedHtml}
    <div style="margin-top:12px;padding-top:8px;border-top:1px solid #f0f3f5;font-size:12px;color:#888;display:flex;justify-content:space-between;align-items:center;">
        ${publishedTime ? `<time datetime="${escapeHtml(publishedTime)}">${escapeHtml(publishedTime)}</time>` : '<span>Nyaitter</span>'}
        <a href="${escapeHtml(postUrl || publicUrl)}" target="_blank" rel="noopener noreferrer" style="color:#79529c;text-decoration:none;font-weight:600;">Nyaitterで表示</a>
    </div>
</blockquote>`;

	return json;
}

function generatePostHtml({ post, author, publicUrl, oembedBaseUrl = publicUrl, frontendUrl = null }) {
	const ogpTags = generatePostOgpTags({ post, author, publicUrl, oembedBaseUrl });
	const authorName = author?.name || 'Unknown User';
	const userDisplayId = formatUserDisplayId(author);
	const avatarUrl = resolveAuthorAvatar(author, publicUrl);
	const ageRestricted = Number(post?.age_rating ?? post?.ageRating ?? 0) > 0;
	const { images, videos, audios } = extractMediaAttachments(post, publicUrl);

	const content = post?.mask || ageRestricted ? '🔒 [この投稿はマスクされています]' : (post?.content || '');
	const decoratedContentHtml = renderDecoratedContentHtml(content, publicUrl);
	const safeAuthor = escapeHtml(authorName);
	const safeDisplayId = escapeHtml(userDisplayId);
	const postId = Number(post?.id);

	let mediaHtml = '';
	if (images.length === 1) {
		mediaHtml = `
        <div class="media-single" style="margin-top:14px;">
            <img src="${escapeHtml(images[0].url)}" alt="attachment" style="max-width:100%;max-height:520px;border-radius:10px;object-fit:contain;background:#f3f4f6;" />
        </div>`;
	} else if (images.length > 1) {
		const gridImages = images.map((img) => `
            <div style="position:relative;width:100%;padding-top:75%;overflow:hidden;border-radius:8px;background:#f3f4f6;">
                <img src="${escapeHtml(img.url)}" alt="attachment" style="position:absolute;top:0;left:0;width:100%;height:100%;object-fit:cover;" />
            </div>`).join('');
		mediaHtml = `
        <div class="media-grid" style="display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin-top:14px;">
            ${gridImages}
        </div>`;
	}

	for (const vid of videos) {
		mediaHtml += `
        <div class="media-video" style="margin-top:14px;">
            <video controls preload="metadata" style="max-width:100%;max-height:500px;border-radius:10px;background:#000;" src="${escapeHtml(vid.url)}"></video>
        </div>`;
	}

	for (const aud of audios) {
		mediaHtml += `
        <div class="media-audio" style="margin-top:12px;">
            <audio controls style="width:100%;" src="${escapeHtml(aud.url)}"></audio>
        </div>`;
	}

	return `<!DOCTYPE html>
<html lang="ja">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    ${ogpTags}
    <script>
        (function() {
            var postId = ${JSON.stringify(postId)};
            var explicitFrontend = ${JSON.stringify(frontendUrl || '').replace(/</g, '\\u003c')};
            var targetUrl = '';
            if (explicitFrontend) {
                targetUrl = explicitFrontend.replace(/\\/+$/, '') + '/#post/' + postId;
            } else {
                var hostname = window.location.hostname.replace(/^(?:link|api)\\./i, '');
                var portSuffix = (window.location.port && window.location.port !== '80' && window.location.port !== '443' && window.location.port !== '3005') ? (':' + window.location.port) : '';
                targetUrl = window.location.protocol + '//' + hostname + portSuffix + '/#post/' + postId;
            }
            if (targetUrl) {
                window.location.replace(targetUrl);
            }
        })();
    </script>
    <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; max-width: 600px; margin: 30px auto; padding: 16px; color: #222; line-height: 1.6; background-color: #f7f9fa; }
        .card { border: 1px solid #e1e8ed; border-radius: 16px; padding: 24px; background: #fff; box-shadow: 0 4px 14px rgba(0,0,0,0.06); }
        .header { display: flex; align-items: center; gap: 14px; margin-bottom: 14px; }
        .avatar { width: 48px; height: 48px; border-radius: 50%; object-fit: cover; background: #eee; flex-shrink: 0; }
        .user-info { display: flex; flex-direction: column; overflow: hidden; }
        .author { font-weight: 700; font-size: 1.1em; color: #111; text-decoration: none; }
        .handle { color: #657786; font-size: 0.9em; margin-top: 1px; }
        .content { font-size: 1.05em; line-height: 1.6; word-break: break-word; margin-top: 10px; }
        .content a { color: #79529c; text-decoration: none; }
        .content a:hover { text-decoration: underline; }
        .footer { margin-top: 22px; font-size: 0.9em; color: #888; border-top: 1px solid #f0f3f5; padding-top: 14px; display: flex; justify-content: space-between; align-items: center; }
        .footer a { color: #79529c; text-decoration: none; font-weight: 600; }
        .footer a:hover { text-decoration: underline; }
    </style>
</head>
<body>
    <div class="card">
        <div class="header">
            ${avatarUrl ? `<img class="avatar" src="${escapeHtml(avatarUrl)}" alt="${safeAuthor}" />` : ''}
            <div class="user-info">
                <div class="author">${safeAuthor}</div>
                ${safeDisplayId ? `<div class="handle">${safeDisplayId}</div>` : ''}
            </div>
        </div>
        <div class="content">${decoratedContentHtml}</div>
        ${mediaHtml}
        <div class="footer">
            <span>Nyaitter</span>
            <a id="redirectLink" href="${escapeHtml(publicUrl || '')}/#post/${postId}">Nyaitterで開く</a>
        </div>
    </div>
</body>
</html>`;
}

const GROUP_VISIBILITY_LABELS = {
	open: '公開',
	open_invite: '承認制',
	private: '限定公開',
	invite: '招待制',
};

const STAGE_STATUS_LABELS = {
	live: '配信中',
	scheduled: '配信予定',
	ended: '終了',
};

function truncateDescription(value, fallback, maxLength = 300) {
	return truncateText(String(value || '').trim() || fallback, maxLength);
}

function groupImageUrl(group, publicUrl) {
	return resolveMediaUrl(group?.header_image || group?.headerImage, publicUrl)
		|| resolveMediaUrl(group?.icon_data || group?.iconData, publicUrl);
}

function stageImageUrl(stage, host, publicUrl) {
	return resolveMediaUrl(stage?.header_image, publicUrl)
		|| resolveMediaUrl(stage?.icon_data, publicUrl)
		|| resolveAuthorAvatar(host, publicUrl);
}

function generateEntityOgpTags({
	title, description, imageUrl, shareUrl, publicUrl, oembedBaseUrl = publicUrl,
	type = 'website', username, card = 'summary_large_image',
}) {
	const image = imageUrl || `${publicUrl}/logo.png`;
	const oEmbedUrl = getOembedDiscoveryUrl(oembedBaseUrl, shareUrl);
	return `
    <title>${escapeHtml(title)}</title>
    <meta name="description" content="${escapeHtml(description)}" />
    <meta name="theme-color" content="#79529c" />

    <!-- Open Graph / Facebook / Discord -->
    <meta property="og:type" content="${escapeHtml(type)}" />
    ${username ? `<meta property="profile:username" content="${escapeHtml(username)}" />` : ''}
    <meta property="og:site_name" content="Nyaitter" />
    <meta property="og:title" content="${escapeHtml(title)}" />
    <meta property="og:description" content="${escapeHtml(description)}" />
    <meta property="og:url" content="${escapeHtml(shareUrl)}" />
    <meta property="og:image" content="${escapeHtml(image)}" />

    <!-- Twitter / X -->
    <meta name="twitter:card" content="${escapeHtml(card)}" />
    <meta name="twitter:site" content="@Nyaitter" />
    <meta name="twitter:title" content="${escapeHtml(title)}" />
    <meta name="twitter:description" content="${escapeHtml(description)}" />
    <meta name="twitter:image" content="${escapeHtml(image)}" />

    <!-- oEmbed -->
    <link rel="alternate" type="application/json+oembed" href="${escapeHtml(oEmbedUrl)}" title="${escapeHtml(title)}" />
`;
}

function generateGroupOgpTags({ group, publicUrl, shareUrl, oembedBaseUrl }) {
	const name = group?.name || 'グループ';
	const title = `${name} - Nyaitter`;
	const description = truncateDescription(group?.description, 'Nyaitterのグループ');
	const url = shareUrl || `${publicUrl}/groups/${encodeURIComponent(group?.id ?? '')}`;
	return generateEntityOgpTags({
		title,
		description,
		imageUrl: groupImageUrl(group, publicUrl),
		shareUrl: url,
		publicUrl,
		oembedBaseUrl,
	});
}

function generateStageOgpTags({ stage, host, publicUrl, shareUrl, oembedBaseUrl }) {
	const name = stage?.name || 'ステージ';
	const title = `${name} - Nyaitter ステージ`;
	const { meta, description } = stageDetails(stage, host);
	const url = shareUrl || `${publicUrl}/stages/${encodeURIComponent(stage?.id ?? '')}`;
	return generateEntityOgpTags({
		title,
		description: truncateText(`${meta} · ${description}`, 300),
		imageUrl: stageImageUrl(stage, host, publicUrl),
		shareUrl: url,
		publicUrl,
		oembedBaseUrl,
	});
}

function stageDetails(stage, host) {
	const status = STAGE_STATUS_LABELS[stage?.status] || 'ステージ';
	return {
		meta: host?.name ? `${status} · ${host.name}` : status,
		description: truncateDescription(stage?.description, 'Nyaitterのステージ', 1000),
	};
}

function generateEntityHtml({
	ogpTags, heading, meta, description, imageUrl, targetUrl, linkLabel = 'Nyaitterで開く', accent = '#79529c',
}) {
	return `<!DOCTYPE html>
<html lang="ja">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    ${ogpTags}
    <style>
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; max-width: 600px; margin: 30px auto; padding: 16px; color: #222; line-height: 1.6; background-color: #f7f9fa; }
        .card { border: 1px solid #e1e8ed; border-radius: 16px; overflow: hidden; background: #fff; box-shadow: 0 4px 14px rgba(0,0,0,0.06); }
        .cover { width: 100%; max-height: 220px; object-fit: cover; display: block; background: #f3f4f6; }
        .body { padding: 24px; }
        .badge { display: inline-block; margin-bottom: 8px; padding: 2px 10px; border-radius: 999px; background: ${escapeHtml(accent)}1a; color: ${escapeHtml(accent)}; font-size: 0.78em; font-weight: 700; }
        h1 { margin: 0 0 8px; font-size: 1.4em; color: #111; word-break: break-word; }
        .meta { margin: 0 0 12px; color: #657786; font-size: 0.9em; }
        .description { margin: 0; font-size: 1.02em; word-break: break-word; white-space: pre-wrap; }
        .footer { margin-top: 22px; padding-top: 14px; border-top: 1px solid #f0f3f5; display: flex; justify-content: space-between; align-items: center; font-size: 0.9em; color: #888; }
        .footer a { color: ${escapeHtml(accent)}; text-decoration: none; font-weight: 600; }
    </style>
</head>
<body>
    <div class="card">
        ${imageUrl ? `<img class="cover" src="${escapeHtml(imageUrl)}" alt="" />` : ''}
        <div class="body">
            ${meta ? `<span class="badge">${escapeHtml(meta)}</span>` : ''}
            <h1>${escapeHtml(heading)}</h1>
            <p class="description">${escapeHtml(description)}</p>
            <div class="footer">
                <span>Nyaitter</span>
                <a href="${escapeHtml(targetUrl)}">${escapeHtml(linkLabel)}</a>
            </div>
        </div>
    </div>
</body>
</html>`;
}

function generateGroupHtml({ group, publicUrl, frontendUrl = null, shareUrl = null, oembedBaseUrl }) {
	const name = group?.name || 'グループ';
	const url = (shareUrl || `${publicUrl}/groups/${encodeURIComponent(group?.id ?? '')}`).replace(/\/+$/, '');
	const targetUrl = `${String(frontendUrl || publicUrl).replace(/\/+$/, '')}/#group/${encodeURIComponent(group?.id ?? '')}`;
	return generateEntityHtml({
		ogpTags: generateGroupOgpTags({ group, publicUrl, shareUrl: url, oembedBaseUrl }),
		heading: name,
		meta: GROUP_VISIBILITY_LABELS[group?.visibility] || '公開',
		description: truncateDescription(group?.description, '説明はありません。', 1000),
		imageUrl: groupImageUrl(group, publicUrl),
		targetUrl,
	});
}

function generateStageHtml({ stage, host, publicUrl, frontendUrl = null, shareUrl = null, oembedBaseUrl }) {
	const name = stage?.name || 'ステージ';
	const url = (shareUrl || `${publicUrl}/stages/${encodeURIComponent(stage?.id ?? '')}`).replace(/\/+$/, '');
	const targetUrl = `${String(frontendUrl || publicUrl).replace(/\/+$/, '')}/#stage/${encodeURIComponent(stage?.id ?? '')}`;
	return generateEntityHtml({
		ogpTags: generateStageOgpTags({ stage, host, publicUrl, shareUrl: url, oembedBaseUrl }),
		heading: name,
		...stageDetails(stage, host),
		imageUrl: stageImageUrl(stage, host, publicUrl),
		targetUrl,
	});
}

function generateUserOgpTags({ user, publicUrl, shareUrl, oembedBaseUrl }) {
	const name = user?.name || 'ユーザー';
	const title = `${name} - Nyaitter`;
	const description = truncateDescription(user?.me || user?.bio, 'Nyaitterのユーザー');
	const url = shareUrl || `${publicUrl}/users/${encodeURIComponent(user?.handle_id || user?.id || '')}`;
	return generateEntityOgpTags({
		title,
		description,
		imageUrl: resolveAuthorAvatar(user, publicUrl),
		shareUrl: url,
		publicUrl,
		oembedBaseUrl,
		type: 'profile',
		username: user?.handle_id,
	});
}

function generateUserHtml({ user, publicUrl, frontendUrl = null, shareUrl = null, oembedBaseUrl }) {
	const name = user?.name || 'ユーザー';
	const url = (shareUrl || `${publicUrl}/users/${encodeURIComponent(user?.handle_id || user?.id || '')}`).replace(/\/+$/, '');
	const targetUrl = `${String(frontendUrl || publicUrl).replace(/\/+$/, '')}/#profile/${encodeURIComponent(user?.id ?? '')}`;
	return generateEntityHtml({
		ogpTags: generateUserOgpTags({ user, publicUrl, shareUrl: url, oembedBaseUrl }),
		heading: name,
		meta: formatUserDisplayId(user),
		description: truncateDescription(user?.me || user?.bio, 'Nyaitterのユーザー', 1000),
		imageUrl: resolveAuthorAvatar(user, publicUrl),
		targetUrl,
	});
}

function listDetails(list, owner, publicUrl) {
	const name = list.name;
	const handle = owner.handle_id ? ` (@${owner.handle_id})` : '';
	return {
		heading: name,
		meta: '公開リスト',
		description: truncateDescription(`${owner.name}${handle}の公開リスト`, 'Nyaitterの公開リスト'),
		imageUrl: resolveAuthorAvatar(owner, publicUrl),
	};
}

function generateListHtml({ list, owner, publicUrl, frontendUrl = publicUrl, shareUrl, oembedBaseUrl }) {
	const details = listDetails(list, owner, publicUrl);
	return generateEntityHtml({
		ogpTags: generateEntityOgpTags({
			...details,
			title: `${details.heading} - Nyaitter リスト`,
			shareUrl,
			publicUrl,
			oembedBaseUrl,
			card: 'summary',
		}),
		...details,
		targetUrl: `${frontendUrl}/#profile/${encodeURIComponent(owner.id)}`,
		linkLabel: 'プロフィールを開く',
	});
}

function generateEntityOembed({ title, meta, description, imageUrl, targetUrl, publicUrl }) {
	const html = `<blockquote class="nyaitter-embed" style="max-width:540px;margin:12px auto;padding:16px;background:#ffffff;border:1px solid #e1e8ed;border-radius:12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#222;box-shadow:0 2px 8px rgba(0,0,0,0.06);">
    ${imageUrl ? `<img src="${escapeHtml(imageUrl)}" alt="" style="width:100%;max-height:220px;object-fit:cover;border-radius:8px;margin-bottom:12px;" />` : ''}
    ${meta ? `<div style="font-size:12px;font-weight:700;letter-spacing:0.04em;color:#79529c;margin-bottom:4px;">${escapeHtml(meta)}</div>` : ''}
    <div style="font-weight:700;font-size:18px;color:#111;word-break:break-word;">${escapeHtml(title)}</div>
    <div style="margin-top:8px;font-size:15px;line-height:1.5;word-break:break-word;white-space:pre-wrap;">${escapeHtml(description)}</div>
    <div style="margin-top:12px;padding-top:8px;border-top:1px solid #f0f3f5;font-size:12px;color:#888;display:flex;justify-content:space-between;align-items:center;">
        <span>Nyaitter</span>
        <a href="${escapeHtml(targetUrl)}" target="_blank" rel="noopener noreferrer" style="color:#79529c;text-decoration:none;font-weight:600;">Nyaitterで表示</a>
    </div>
</blockquote>`;

	return {
		version: '1.0',
		type: 'rich',
		provider_name: 'Nyaitter',
		provider_url: publicUrl,
		title,
		html,
		...(imageUrl && { thumbnail_url: imageUrl }),
		width: 540,
		height: imageUrl ? 300 : 200,
	};
}

function generateGroupOembedJson({ group, publicUrl, groupUrl }) {
	const name = group?.name || 'グループ';
	return generateEntityOembed({
		title: name,
		meta: `グループ・${GROUP_VISIBILITY_LABELS[group?.visibility] || '公開'}`,
		description: truncateDescription(group?.description, '説明はありません。', 1000),
		imageUrl: groupImageUrl(group, publicUrl),
		targetUrl: groupUrl,
		publicUrl,
	});
}

function generateStageOembedJson({ stage, host, publicUrl, stageUrl }) {
	const name = stage?.name || 'ステージ';
	return {
		...generateEntityOembed({
			title: name,
			...stageDetails(stage, host),
			imageUrl: stageImageUrl(stage, host, publicUrl),
			targetUrl: stageUrl,
			publicUrl,
		}),
		...(host?.id != null && {
			author_name: host.name,
			author_url: `${publicUrl}/#profile/${encodeURIComponent(host.id)}`,
		}),
	};
}

function generateUserOembedJson({ user, publicUrl, userUrl }) {
	return {
		...generateEntityOembed({
			title: user.name || 'ユーザー',
			meta: formatUserDisplayId(user),
			description: truncateDescription(user.me || user.bio, 'Nyaitterのユーザー', 1000),
			imageUrl: resolveAuthorAvatar(user, publicUrl),
			targetUrl: userUrl,
			publicUrl,
		}),
		author_name: user.name || 'ユーザー',
		author_url: userUrl,
	};
}

function generateListOembedJson({ list, owner, publicUrl, listUrl }) {
	const details = listDetails(list, owner, publicUrl);
	return {
		...generateEntityOembed({ ...details, title: details.heading, targetUrl: listUrl, publicUrl }),
		author_name: owner.name,
		author_url: `${publicUrl}/#profile/${encodeURIComponent(owner.id)}`,
	};
}

module.exports = {
	isCrawler,
	generatePostOgpTags,
	generatePostHtml,
	generateOembedJson,
	generateGroupOgpTags,
	generateGroupHtml,
	generateGroupOembedJson,
	generateStageOgpTags,
	generateStageHtml,
	generateStageOembedJson,
	generateUserOgpTags,
	generateUserHtml,
	generateUserOembedJson,
	generateListHtml,
	generateListOembedJson,
	renderDecoratedContentHtml,
	resolveAuthorAvatar,
	resolveMediaUrl,
	formatUserDisplayId,
	extractMediaAttachments,
	escapeHtml,
};
