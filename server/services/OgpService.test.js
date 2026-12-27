'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isCrawler, generatePostOgpTags, generatePostHtml, generateGroupHtml, generateStageHtml, renderDecoratedContentHtml } = require('./OgpService');

test('OGP装飾: URL中のメンション・絵文字コードでリンクが壊れない', () => {
	const url = 'https://example.com/@123';
	const html = renderDecoratedContentHtml(`see ${url} ok`, 'https://example.com');
	assert.ok(html.includes(`<a href="${url}"`), 'URLがそのままリンクになる');
	assert.ok(!html.includes('#profile/123'), 'URLの中身がメンションに置き換わらない');
	assert.equal((html.match(/<a /g) || []).length, 1, 'リンクは1つだけ');

	const emojiHtml = renderDecoratedContentHtml('see https://example.com/_smile_ ok', 'https://example.com');
	assert.ok(emojiHtml.includes('<a href="https://example.com/_smile_"'), '絵文字コード入りのURLがそのままリンクになる');
	assert.ok(!emojiHtml.includes('emoji/smile.svg'), 'URLの中身が絵文字に置き換わらない');

	const mdHtml = renderDecoratedContentHtml('[x](https://example.com/@123)', 'https://example.com');
	assert.ok(mdHtml.includes('<a href="https://example.com/@123"'), 'MarkdownリンクのURLが壊れない');
	assert.ok(!mdHtml.includes('#profile/123'), 'Markdownリンクの中身がメンションに置き換わらない');
});

test('OGP装飾: 通常のメンション・絵文字・ハッシュタグは従来どおり変換される', () => {
	const html = renderDecoratedContentHtml('hi @123 and _smile_ #tag', 'https://example.com');
	assert.ok(html.includes('#profile/123'), 'メンションがリンクになる');
	assert.ok(html.includes('emoji/smile.svg'), '絵文字が画像になる');
	assert.ok(html.includes('onerror="this.replaceWith(this.alt)"'), '読み込めない絵文字は代替テキストになる');
	assert.ok(html.includes('#explore?q=%23tag'), 'ハッシュタグがリンクになる');
});

test('OGP装飾: リンクの URL 内にコードの HTML を展開しない', () => {
	const html = renderDecoratedContentHtml('[link](https://example.com/`code`)');
	assert.doesNotMatch(html, /href="[^"]*<code/);
	assert.match(html, /<\/a><code[^>]*>code<\/code>/);
});

test('OGP装飾: 偽のコードプレースホルダが本物の表示位置を奪わない', () => {
	const html = renderDecoratedContentHtml('first \u0000CODEBLOCK0\u0000 then\n```\nREALCODE\n```', 'https://example.com');
	assert.ok(html.indexOf('REALCODE') > html.indexOf('first'), '本物のコードブロックが偽物の後ろに表示される');
	assert.ok(html.indexOf('<pre') > html.indexOf('CODEBLOCK0'), '偽物の位置に<pre>が入らない');
	assert.ok(html.includes('\u0000CODEBLOCK0\u0000'), '偽物は文字として残る');

	const inlineHtml = renderDecoratedContentHtml('first \u0000INLINECODE0\u0000 then `REAL` end', 'https://example.com');
	assert.ok(inlineHtml.indexOf('REAL') > inlineHtml.indexOf('first'), '本物のインラインコードが偽物の後ろに表示される');
	assert.ok(inlineHtml.indexOf('<code') > inlineHtml.indexOf('INLINECODE0'), '偽物の位置に<code>が入らない');
});

test('OGP: 対象年齢が付いた投稿は本文も添付も OGP に出ない', () => {
	const post = {
		id: 42,
		content: '秘密の本文テキスト',
		age_rating: 18,
		attachments: [{ url: '/files/secret.png', type: 'image/png' }],
	};
	const author = { name: 'author', external_id: 1 };
	const tags = generatePostOgpTags({ post, author, publicUrl: 'https://example.com' });
	assert.ok(!tags.includes('秘密の本文テキスト'), '本文が description に出ない');
	assert.ok(!tags.includes('secret.png'), '添付が og:image に出ない');
	const html = generatePostHtml({ post, author, publicUrl: 'https://example.com' });
	assert.ok(!html.includes('秘密の本文テキスト'), '本文が HTML に出ない');
	assert.ok(!html.includes('secret.png'), '添付が HTML に出ない');

	const plain = { ...post, age_rating: 0 };
	const plainTags = generatePostOgpTags({ post: plain, author, publicUrl: 'https://example.com' });
	assert.ok(plainTags.includes('秘密の本文テキスト'), '対象年齢が無ければ従来どおり出る');
});

test('OGP: フロントエンド URL を script 要素内でエスケープする', () => {
	const frontendUrl = 'https://example.com/</script>';
	const html = generatePostHtml({ post: { id: 42 }, publicUrl: 'https://example.com', frontendUrl });
	assert.equal((html.match(/<\/script>/g) || []).length, 1);
	const encodedUrl = html.match(/var explicitFrontend = (.+);/)[1];
	assert.equal(JSON.parse(encodedUrl), frontendUrl);
});

test('isCrawler: 通常のブラウザはクローラーではない', () => {
	assert.equal(isCrawler('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6422.66 Mobile Safari/537.36'), false);
	assert.equal(isCrawler('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:126.0) Gecko/20100101 Firefox/126.0'), false);
	assert.equal(isCrawler(''), false);
	assert.equal(isCrawler(null), false);
	assert.equal(isCrawler(undefined), false);
});

test('isCrawler: アプリ内ブラウザ（ブラウザUA＋アプリ名）はクローラーではない', () => {
	assert.equal(isCrawler('Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0.0.0 Mobile Safari/537.36 WhatsApp/2.23.10.76'), false);
	assert.equal(isCrawler('Mozilla/5.0 (iPhone; CPU iPhone OS 16_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 WhatsApp/2.23.9.79'), false);
	assert.equal(isCrawler('Mozilla/5.0 (Linux; Android 12; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.0.0 Mobile Safari/537.36 Pinterest/12.5'), false);
});

test('isCrawler: プレビュー取得・検索クローラーはクローラー', () => {
	assert.equal(isCrawler('Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'), true);
	assert.equal(isCrawler('Twitterbot/1.0'), true);
	assert.equal(isCrawler('facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)'), true);
	assert.equal(isCrawler('Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)'), true);
	assert.equal(isCrawler('TelegramBot (like TwitterBot)'), true);
	assert.equal(isCrawler('Mastodon/4.2.0 (+https://example.social)'), true);
	assert.equal(isCrawler('Misskey/2023.12.2 (https://example.tld)'), true);
	assert.equal(isCrawler('Pleroma/2.5.0; https://example.tld (Pleroma::Instance)'), true);
	assert.equal(isCrawler('WhatsApp/2.23.10.76'), true);
	// 検索クローラーはブラウザ署名を持つUAでもクローラーとして扱う
	assert.equal(isCrawler('Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'), true);
	assert.equal(isCrawler('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)'), true);
});

test('oEmbed の発見先だけを API に向け、共有 URL と画像はそのまま', () => {
	const publicUrl = 'https://client.example';
	const oembedBaseUrl = 'https://api.example/base/';
	const cases = [
		{
			html: generatePostHtml({
				post: { id: 42, attachments: ['/files/post.png'] },
				publicUrl, oembedBaseUrl,
			}),
			canonical: publicUrl + '/posts/42',
			image: publicUrl + '/files/post.png',
		},
		{
			html: generateGroupHtml({
				group: { id: 'g', header_image: '/files/group.png' },
				shareUrl: 'https://link.example/groups/g', publicUrl, oembedBaseUrl,
			}),
			canonical: 'https://link.example/groups/g',
			image: publicUrl + '/files/group.png',
		},
		{
			html: generateStageHtml({
				stage: { id: 's' }, host: { icon_data: '/files/host.png' },
				shareUrl: 'https://link.example/stages/s', publicUrl, oembedBaseUrl,
			}),
			canonical: 'https://link.example/stages/s',
			image: publicUrl + '/files/host.png',
		},
	];
	for (const { html, canonical, image } of cases) {
		const discovery = new URL(/type="application\/json\+oembed" href="([^"]+)"/.exec(html)?.[1]);
		assert.equal(discovery.origin + discovery.pathname, 'https://api.example/base/api/oembed');
		assert.equal(discovery.searchParams.get('url'), canonical);
		assert.ok(html.includes(`property="og:url" content="${canonical}"`));
		assert.ok(html.includes(`property="og:image" content="${image}"`));
	}
});

test('共有プレビューは日本語、結合文字、絵文字を文字の途中で切らない', () => {
	const { generateOembedJson, generateUserHtml, generateListHtml } = require('./OgpService');
	const publicUrl = 'https://client.example.test';
	const grapheme = 'か\u3099👩‍👩‍👧‍👦';
	const prefix = '雪'.repeat(295) + grapheme;
	const description = prefix + '続'.repeat(10);
	const expected = prefix + '...';
	const tags = generatePostOgpTags({ post: { id: 7, content: description }, publicUrl });
	assert.ok(tags.includes('property="og:description" content="' + expected + '"'));
	assert.ok(tags.includes('name="twitter:description" content="' + expected + '"'));

	const user = { id: 42, name: '雪', bio: description, handle_id: 'snow' };
	const userHtml = generateUserHtml({ user, publicUrl });
	assert.ok(userHtml.includes('property="og:description" content="' + expected + '"'));
	assert.match(userHtml, /property="og:type" content="profile"/);
	assert.match(userHtml, /property="profile:username" content="snow"/);
	assert.match(userHtml, /name="twitter:title" content="雪 - Nyaitter"/);
	assert.match(userHtml, /name="twitter:card" content="summary_large_image"/);

	const stageHtml = generateStageHtml({ stage: { id: 'live', description }, publicUrl });
	assert.ok(stageHtml.includes('property="og:description" content="ステージ · ' + '雪'.repeat(290) + '..."'));
	const listHtml = generateListHtml({
		list: { id: 'list', name: '雪国' }, owner: { ...user, name: description },
		shareUrl: 'https://share.example.test/share/lists/list', publicUrl,
	});
	assert.ok(listHtml.includes('name="twitter:description" content="' + expected + '"'));

	const shortPrefix = '雪'.repeat(96) + '🏳️‍🌈';
	const embed = generateOembedJson({ post: { id: 7, content: shortPrefix + '続'.repeat(5) }, publicUrl });
	assert.equal(embed.title, shortPrefix + '...');
});

test('共有プレビューは保存済みアバターと添付の元の URL を使う', () => {
	const config = require('../config');
	const { generateUserHtml, generateStageHtml, generateListHtml } = require('./OgpService');
	const publicUrl = 'https://nyaitter.jp';
	const storedAvatar = 'attachments/3412/5cd99512374baa883ef646e1a5ac9598--n-dXBsb2FkLnBuZw.webp';
	const author = { id: 3412, name: '雪', icon_data: storedAvatar };
	const avatarUrl = publicUrl + '/' + storedAvatar;
	const endpoint = config.server.apiEndpoint === '/' ? '' : config.server.apiEndpoint;
	const attachmentBase = (config.server.publicUrl || publicUrl).replace(/\/+$/, '');
	const post = {
		id: 9182,
		content: 'Image post',
		attachments: [{ key: 'attachments/3412/image.webp', type: 'image', name: 'upload.png' }],
	};
	const tags = generatePostOgpTags({ post, author, publicUrl });
	assert.match(tags, new RegExp('property="og:image" content="' + attachmentBase + endpoint + '/uploads/file\\?file_id=attachments%2F3412%2Fimage\\.webp"'));
	assert.doesNotMatch(tags, /preview-media|\/api\/users\/3412\/icon/);

	const textTags = generatePostOgpTags({ post: { id: 9182, content: 'Text post' }, author, publicUrl });
	assert.match(textTags, new RegExp('property="og:image" content="' + avatarUrl + '"'));
	assert.match(textTags, /name="twitter:card" content="summary"/);

	const profile = generateUserHtml({ user: author, publicUrl });
	assert.match(profile, new RegExp('property="og:image" content="' + avatarUrl + '"'));
	assert.match(profile, /name="twitter:title" content="雪 - Nyaitter"/);
	assert.match(profile, /name="twitter:card" content="summary_large_image"/);
	assert.doesNotMatch(profile, /preview-media|\/api\/users\/3412\/icon/);

	const fallback = generateUserHtml({ user: { id: 6244, name: '怪しいユーザー' }, publicUrl });
	assert.match(fallback, /property="og:image" content="https:\/\/nyaitter\.jp\/server\/api\/users\/6244\/icon"/);

	const stage = generateStageHtml({ stage: { id: 's' }, host: author, publicUrl });
	assert.match(stage, new RegExp('property="og:image" content="' + avatarUrl + '"'));
	const list = generateListHtml({
		list: { id: 'list', name: '公開リスト' }, owner: author,
		shareUrl: 'https://link.nyaitter.jp/share/lists/list', publicUrl,
	});
	assert.match(list, new RegExp('property="og:image" content="' + avatarUrl + '"'));
});

test('共有ページと oEmbed は安全でないメディア URL を出力しない', () => {
	const { generateOembedJson, generateUserHtml } = require('./OgpService');
	const publicUrl = 'https://client.example.test';
	const badUrls = [
		'javascript:alert(1)', 'data:image/svg+xml,<svg onload=alert(1)>',
		'//invalid.example/path', '/\\invalid.example/path',
		'https://username:password@invalid.example/image.png', 'https://exa\nmple.test/secret.png',
		'http://0x7f000001/image.png', 'http://[::1]/image.png', 'http://internal.localhost/image.png',
	];
	const safeImage = 'https://media.example.test/image.png?a=1&b=2';
	const post = { id: 7, attachments: [...badUrls, safeImage] };
	const author = { id: 8, icon_data: badUrls[1] };
	const tags = generatePostHtml({ post, author, publicUrl });
	const data = generateOembedJson({ post, author, publicUrl });
	assert.equal(data.thumbnail_url, safeImage);
	assert.match(tags, /property="og:image" content="https:\/\/media\.example\.test\/image\.png\?a=1&amp;b=2"/);
	for (const value of badUrls) {
		assert.ok(!tags.includes(value));
		assert.ok(!data.html.includes(value));
		const profile = generateUserHtml({ user: { ...author, icon_data: value }, publicUrl });
		assert.ok(!profile.includes(value));
	}
	const text = renderDecoratedContentHtml(
		'[unsafe](https://username:password@invalid.example/) [safe](https://media.example.test/?value=https://another.example/)',
		publicUrl,
	);
	assert.doesNotMatch(text, /href="[^"]*username/);
	assert.equal((text.match(/<a /g) || []).length, 1);
});

test('投稿の公開日時は Open Graph と oEmbed に同じ ISO 形式で出る', () => {
	const { generateOembedJson } = require('./OgpService');
	const publicUrl = 'https://client.example.test';
	const created_at = '2026-12-02T12:04:05.000+09:00';
	const post = { id: 7, created_at };
	const author = { id: 8, name: '雪' };
	const html = generatePostHtml({ post, author, publicUrl });
	assert.match(html, /property="article:published_time" content="2026-12-02T03:04:05.000Z"/);
	assert.match(html, /property="article:author" content="https:\/\/client\.example\.test\/#profile\/8"/);
	assert.equal(generateOembedJson({ post, author, publicUrl }).published_time, '2026-12-02T03:04:05.000Z');
	const undated = { ...post, created_at: 'invalid' };
	assert.doesNotMatch(generatePostOgpTags({ post: undated, publicUrl }), /article:published_time/);
	assert.equal(generateOembedJson({ post: undated, publicUrl }).published_time, undefined);
});
