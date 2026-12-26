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
