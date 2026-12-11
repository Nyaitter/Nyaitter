'use strict';

// SMTP のコマンド行やヘッダーへ入る値から改行を取り除く。
// 改行が残ると、値の後ろが別のコマンドやヘッダーとして解釈される。
function sanitizeSmtpHeaderValue(value) {
	return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function sanitizeSmtpAddress(value) {
	return sanitizeSmtpHeaderValue(value).replace(/[<>\s]/g, '');
}

// 本文の行頭のドットは送信側で重ねる決まり。重ねないと、ドットだけの
// 行で本文が終わったことになり、残りがコマンドとして解釈される。
function dotStuffSmtpText(text) {
	return String(text ?? '')
		.replace(/\r\n|\r|\n/g, '\r\n')
		.split('\r\n')
		.map((line) => (line.startsWith('.') ? `.${line}` : line))
		.join('\r\n');
}

function buildSmtpMessage({ from, to, subject, text, date = null }) {
	const lines = [
		`From: ${sanitizeSmtpHeaderValue(from)}`,
		`To: ${sanitizeSmtpHeaderValue(to)}`,
		`Subject: =?UTF-8?B?${Buffer.from(String(subject ?? '')).toString('base64')}?=`,
	];
	if (date) lines.push(`Date: ${sanitizeSmtpHeaderValue(date)}`);
	lines.push(
		'MIME-Version: 1.0',
		'Content-Type: text/plain; charset=UTF-8',
		'',
		dotStuffSmtpText(text),
		'.',
	);
	return lines.join('\r\n');
}

module.exports = {
	sanitizeSmtpHeaderValue,
	sanitizeSmtpAddress,
	dotStuffSmtpText,
	buildSmtpMessage,
};
