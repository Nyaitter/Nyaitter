const { AsyncLocalStorage } = require('node:async_hooks');

// Nyaitter.js が申告するバージョン。削減対応版以上では、重複する
// フィールドを省いた軽い応答の形を返す。申告が無い・古い場合は
// 従来どおりの完全な形を返す。
const LIGHT_PAYLOAD_MIN_VERSION = [0, 3, 0];
const SDK_VERSION_HEADER = 'x-nyaitter-js-version';

const storage = new AsyncLocalStorage();

function parseSdkVersion(value) {
	if (typeof value !== 'string') return null;
	const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
	if (!match) return null;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isLightPayloadVersion(value) {
	const version = parseSdkVersion(value);
	if (!version) return false;
	for (let i = 0; i < 3; i += 1) {
		if (version[i] !== LIGHT_PAYLOAD_MIN_VERSION[i]) {
			return version[i] > LIGHT_PAYLOAD_MIN_VERSION[i];
		}
	}
	return true;
}

function sdkVersionContext(req, res, next) {
	storage.run({ lightPayload: isLightPayloadVersion(req.get(SDK_VERSION_HEADER)) }, next);
}

function isLightPayload() {
	return storage.getStore()?.lightPayload === true;
}

module.exports = {
	LIGHT_PAYLOAD_MIN_VERSION: LIGHT_PAYLOAD_MIN_VERSION.join('.'),
	SDK_VERSION_HEADER,
	isLightPayloadVersion,
	sdkVersionContext,
	isLightPayload,
};
