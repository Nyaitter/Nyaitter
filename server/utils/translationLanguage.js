'use strict';

const { protectTranslationMarkup } = require('./translationMarkup');

function scriptProfile(text) {
  const profile = { kana: 0, hangul: 0, kanji: 0, latin: 0, cyrillic: 0, arabic: 0, thai: 0, devanagari: 0 };
  for (const ch of String(text || '')) {
    const cp = ch.codePointAt(0);
    if ((cp >= 0x3040 && cp <= 0x30FF) || (cp >= 0x31F0 && cp <= 0x31FF)) profile.kana += 1;
    else if ((cp >= 0xAC00 && cp <= 0xD7AF) || (cp >= 0x1100 && cp <= 0x11FF) || (cp >= 0x3130 && cp <= 0x318F)) profile.hangul += 1;
    else if ((cp >= 0x4E00 && cp <= 0x9FFF) || (cp >= 0x3400 && cp <= 0x4DBF)) profile.kanji += 1;
    else if ((cp >= 0x41 && cp <= 0x5A) || (cp >= 0x61 && cp <= 0x7A) || (cp >= 0xC0 && cp <= 0x24F) || (cp >= 0x1E00 && cp <= 0x1EFF)) profile.latin += 1;
    else if (cp >= 0x400 && cp <= 0x4FF) profile.cyrillic += 1;
    else if ((cp >= 0x600 && cp <= 0x6FF) || (cp >= 0x750 && cp <= 0x77F)) profile.arabic += 1;
    else if (cp >= 0xE00 && cp <= 0xE7F) profile.thai += 1;
    else if (cp >= 0x900 && cp <= 0x97F) profile.devanagari += 1;
  }
  return profile;
}

// 翻訳後もそのまま残る URL・メンション・ハッシュタグ・プレースホルダは、言語判定の数え方から外す。
function stripPreservedTokens(text) {
  return String(text || '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\bwww\.\S+/gi, ' ')
    .replace(/\{[^{}]*\}/g, ' ')
    .replace(/@[A-Za-z0-9_.-]+(?:#[A-Za-z0-9_-]+)?/g, ' ')
    .replace(/#[^\s#]+/g, ' ');
}

// 生成結果が翻訳先の言語で書かれているかを、文字種から判定する。
function looksLikeTargetLanguage(text, targetLanguage) {
  const profile = scriptProfile(stripPreservedTokens(text));
  const letters = profile.kana + profile.hangul + profile.kanji + profile.latin + profile.cyrillic + profile.arabic + profile.thai + profile.devanagari;
  if (letters < 2) return true;
  const base = String(targetLanguage || '').split('-')[0];
  if (base === 'ja') {
    if (profile.kana > 0) return true;
    return profile.kanji > 0 && profile.hangul === 0 && profile.latin <= profile.kanji;
  }
  if (base === 'ko') return profile.hangul > 0;
  if (base === 'zh') return profile.kanji > 0 && profile.kana === 0 && profile.hangul === 0;
  if (base === 'ru' || base === 'uk' || base === 'bg' || base === 'sr') {
    return profile.cyrillic > 0 && profile.cyrillic >= profile.latin;
  }
  if (base === 'ar' || base === 'fa' || base === 'ur') return profile.arabic > 0;
  if (base === 'th') return profile.thai > 0;
  if (base === 'hi') return profile.devanagari > 0;
  return profile.latin > 0 && profile.latin >= profile.kana + profile.hangul + profile.kanji + profile.thai + profile.devanagari;
}

// かな・ハングルを含む文は、英単語が混じっていてもその言語の文として扱う。
// 生成側が英単語の存在だけで英語と判定する誤りを、文字種で正す。
function detectScriptLanguage(text) {
  const profile = scriptProfile(stripPreservedTokens(text).replace(/\[\/?[a-zA-Z][^\]]*\]/g, ' '));
  const japanese = profile.kana + profile.kanji;
  if (profile.kana >= 2 && japanese * 4 >= profile.latin) return 'ja';
  if (profile.hangul >= 2 && profile.hangul * 4 >= profile.latin) return 'ko';
  return null;
}

function correctSourceLanguage(text, detected) {
  return detectScriptLanguage(text) || detected;
}

// 翻訳対象に含まれない記法を除いた上で、既存の確定的な文字種判定だけを使う。
function deterministicTranslationSource(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  try {
    const protectedSource = protectTranslationMarkup(text);
    return detectScriptLanguage(protectedSource ? protectedSource.text : text);
  } catch {
    // 不正・未対応の記法には判定を付けず、本来の翻訳処理に任せる。
    return null;
  }
}

// 返却する本文そのものがClientの翻訳入力と一致するときだけヒントを付ける。
// URLカードのマーカーはClientが除去するため、含む本文は判定しない。
function translationNoopHints(content, visibleMaskReason) {
  // 明示nullで古い投稿オブジェクトへのマージ時にも以前のヒントを消す。
  const fields = { translation_noop_language: null, translation_noop_mask_language: null };
  if (typeof content === 'string' && content.length <= 5000 && !content.includes('[attach=@url')) {
    const language = deterministicTranslationSource(content);
    if (language) fields.translation_noop_language = language;
  }
  if (typeof visibleMaskReason === 'string' && visibleMaskReason.length <= 5000) {
    const language = deterministicTranslationSource(visibleMaskReason.trim());
    if (language) fields.translation_noop_mask_language = language;
  }
  return fields;
}

module.exports = { looksLikeTargetLanguage, correctSourceLanguage, deterministicTranslationSource, translationNoopHints };
