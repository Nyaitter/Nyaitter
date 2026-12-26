'use strict';

const path = require('path');
const kuromoji = require('kuromoji');

const { extractViewContent } = require('../utils/viewContent');
const config = require('../config');

const MAX_POST_TAGS = config.limits.postMaxTags;
const MAX_CANDIDATE_LENGTH = config.limits.postTagMaxLength;

// 内容を持たない一般語・時間語・汎用動詞/形容詞と、英語の機能語
const STOP_WORDS = new Set([
  'これ', 'それ', 'あれ', 'ここ', 'そこ', 'どこ', 'こと', 'もの', 'ため', 'よう',
  'さん', 'ちゃん', 'くん', 'する', 'いる', 'ある', 'なる', 'できる', '思う', '見る',
  '今日', '昨日', '明日', '今回', '自分', '私', '僕', '俺', 'あなた', 'みんな',
  '観る', '聴く', '読む', '分かる', '行く', '来る', '言う', '知る', '出る', '入る',
  '会う', '買う', '教える', 'やる', 'しまう', 'すぎる', '過ぎる', '作る', '取る', '置く', '持つ',
  'つける', '付ける', 'かける', '掛ける', '感じる', '見直す', '超える', '入れる',
  'すごい', 'やばい', '早い', '多い', '少ない', '大きい', '小さい', '新しい', '古い',
  '高い', '安い', '重い', '軽い', '難しい', '嬉しい', '楽しい', '悲しい', '忙しい',
  '赤い', '白い', '黒い', '暑い', '寒い', '近い', '遠い', '長い', '短い', '強い', '弱い', '良い', '悪い',
  '午後', '午前', '夕方', '早朝', '深夜', '夜中', '毎朝', '毎日', '毎週', '毎月', '毎年',
  '今年', '去年', '来年', '今年度', '来年度', '今週', '今月', '先週', '先月', '来週', '来月',
  '今朝', '今夜', '今晩', '昨夜', '現在', '平日', '週末', '最近', '最初', '最後', '当日', '翌日', '前日',
  'のち', '時', '次', '他', 'うち', '感じ', '確認', '予定', '最高', 'あと', 'まま', 'そう',
  '今期', '楽しみ', '早め', '人', 'ひどい',
  '話題', '原因', '焦点', '成果', '印象', '案内', '頻度', '合間', '本番', '周辺',
  '追加', '見頃', '駅前', '食感', '感動', '後悔', '久しぶり', '大満足',
  '達成', '納得', '解決', '調整',
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'have', 'will', 'just', 'about',
  'are', 'was', 'were', 'been', 'being', 'has', 'had', 'did', 'does', 'can', 'could',
  'would', 'should', 'shall', 'may', 'might', 'must', 'not', 'very', 'much', 'really',
  'all', 'any', 'some', 'more', 'most', 'other', 'another', 'same', 'such', 'only',
  'own', 'new', 'now', 'then', 'than', 'when', 'while', 'where', 'why', 'how', 'what',
  'which', 'who', 'whom', 'your', 'yours', 'you', 'they', 'them', 'their', 'theirs',
  'our', 'ours', 'his', 'her', 'hers', 'its', 'get', 'got', 'one', 'two', 'into',
  'over', 'under', 'after', 'before', 'between', 'because', 'but', 'again', 'once',
  'here', 'there',
]);

// 「名詞の名詞」の後項になると意味の薄い語
const GENERIC_PHRASE_HEADS = new Set([
  'ところ', '感じ', '気', '方', '点', '面', '側', '形', '色', '音', '声',
  '物', '事', '人', '他', '自分', '誰', '何', '頃', 'はず', 'わけ', 'つもり',
  '中', '後', '前', '上', '下', '内', '外', '間',
]);

const NON_CONTENT_NOUN_DETAILS = new Set(['非自立', '代名詞', '数', '接尾', '副詞可能']);

const TOKENIZER_IDLE_MS = Math.max(30 * 1000, Number(process.env.NYAITTER_TOKENIZER_IDLE_MS) || 5 * 60 * 1000);

let tokenizerPromise = null;
let tokenizerReady = false;
let tokenizerFailed = false;
let tokenizerIdleTimer = null;

function scheduleTokenizerRelease() {
  if (tokenizerIdleTimer) clearTimeout(tokenizerIdleTimer);
  tokenizerIdleTimer = setTimeout(() => {
    tokenizerIdleTimer = null;
    if (!tokenizerFailed) {
      tokenizerPromise = null;
      tokenizerReady = false;
    }
  }, TOKENIZER_IDLE_MS);
  tokenizerIdleTimer.unref?.();
}

function buildTokenizer() {
  scheduleTokenizerRelease();
  if (!tokenizerPromise) {
    tokenizerPromise = new Promise((resolve, reject) => {
      kuromoji.builder({ dicPath: path.join(__dirname, '../../node_modules/kuromoji/dict') })
        .build((error, tokenizer) => {
          if (error) reject(error);
          else resolve(tokenizer);
        });
    }).then((tokenizer) => {
      tokenizerReady = true;
      scheduleTokenizerRelease();
      return tokenizer;
    }).catch((error) => {
      tokenizerFailed = true;
      console.error('[post-keywords] tokenizer initialization failed:', error.message);
      return null;
    });
  }
  return tokenizerPromise;
}

// 辞書構築は数秒かかるため、投稿を待たせず背景で先に済ませる。
function warmUpTokenizer() {
  return buildTokenizer();
}

function normalizeKeyword(value) {
  const normalized = String(value || '')
    .normalize('NFKC')
    .trim()
    .replace(/^[#＃]+/, '')
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/[^\p{L}\p{N}]+$/u, '')
    .toLocaleLowerCase('ja-JP');
  if (!normalized || normalized.length > MAX_CANDIDATE_LENGTH) return null;
  if (!/[\p{L}\p{N}]/u.test(normalized)) return null;
  if (/^\d+$/u.test(normalized) || STOP_WORDS.has(normalized)) return null;
  if (/^[a-z]+$/u.test(normalized) && normalized.length < 3) return null;
  // 1文字のかなは形態素の断片でしかない
  if (/^[ぁ-んァ-ヶー]$/u.test(normalized)) return null;
  return normalized;
}

function stripNonContentSegments(content) {
  return String(content || '')
    .replace(/https?:\/\/[^\s]+/giu, ' ')
    .replace(/@[\p{L}\p{N}_-]+/giu, ' ');
}

function fallbackKeywords(content) {
  const scores = new Map();
  const add = (raw, boost = 1) => {
    const keyword = normalizeKeyword(raw);
    if (!keyword) return;
    scores.set(keyword, (scores.get(keyword) || 0) + boost + Math.min(2, keyword.length / 12));
  };

  const sanitized = stripNonContentSegments(content);
  for (const hashtag of sanitized.matchAll(/(?:#|＃)([\p{L}\p{N}_-]{1,48})/gu)) add(hashtag[1], 5);
  for (const word of sanitized.matchAll(/[a-zA-Z][a-zA-Z0-9_-]{2,47}/g)) add(word[0], 2);

  return [...scores.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0], 'ja'))
    .slice(0, MAX_POST_TAGS)
    .map(([keyword]) => keyword);
}

function fallbackTags(content) {
  const scores = new Map();
  const add = (raw, boost = 1) => {
    const keyword = normalizeKeyword(raw);
    if (!keyword) return;
    scores.set(keyword, (scores.get(keyword) || 0) + boost + Math.min(2, keyword.length / 12));
  };

  const sanitized = stripNonContentSegments(content);
  // ハッシュタグや複数単語フレーズ
  for (const hashtag of sanitized.matchAll(/(?:#|＃)([\p{L}\p{N}_-]{1,48})/gu)) add(hashtag[1], 5);
  for (const phrase of sanitized.matchAll(/[\p{L}\p{N}_-]{3,20}の[\p{L}\p{N}_-]{2,20}/gu)) add(phrase[0], 4);

  return [...scores.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0], 'ja'))
    .slice(0, MAX_POST_TAGS)
    .map(([keyword]) => keyword);
}

// 複合語の部品になれる名詞（形容動詞語幹を含む）
function isRunNoun(token) {
  return token.pos === '名詞' && !NON_CONTENT_NOUN_DETAILS.has(token.pos_detail_1);
}

// 単独のキーワードや「名詞の名詞」の要素になれる名詞
function isContentNoun(token) {
  return isRunNoun(token) && token.pos_detail_1 !== '形容動詞語幹';
}

// 漢字の接頭詞（過学習・前処理・新メニューなど）は複合語の先頭になれる
function isRunPrefix(token) {
  return token.pos === '接頭詞'
    && token.pos_detail_1 === '名詞接続'
    && /\p{Script=Han}/u.test(token.surface_form);
}

// 一般の接尾名詞（屋・費・案・室・骨など）は複合語の後部になれる。助数詞は除く
function isRunSuffix(token) {
  return token.pos === '名詞' && token.pos_detail_1 === '接尾' && token.pos_detail_2 === '一般';
}

// 名詞化した動詞連用形（水やり・猫飼いなど）は複合語の末尾になれる
function isRunVerbTail(token) {
  return token.pos === '動詞'
    && token.pos_detail_1 === '自立'
    && token.conjugated_form === '連用形'
    && token.surface_form.length >= 2;
}

// 単独キーワードとしてのトークンのキー。対象外は null
function tokenWordKey(token) {
  if (token.pos === '名詞') {
    if (!isContentNoun(token)) return null;
    return normalizeKeyword(token.surface_form);
  }
  if ((token.pos === '動詞' || token.pos === '形容詞') && token.pos_detail_1 === '自立') {
    const basicForm = token.basic_form && token.basic_form !== '*' ? token.basic_form : token.surface_form;
    // かなだけの短い語幹は文法的な断片（づく・ある等）
    if (/^[ぁ-んァ-ヶ]+$/u.test(basicForm) && basicForm.length <= 2) return null;
    return normalizeKeyword(basicForm);
  }
  return null;
}

function extractRuns(tokens) {
  const runs = [];
  let run = [];
  const flush = () => {
    if (run.length >= 2) runs.push(run);
    run = [];
  };

  tokens.forEach((token, index) => {
    if (isRunPrefix(token) || isRunNoun(token)) {
      // 時間語などのストップワードは複合語の先頭にしない
      if (run.length === 0 && normalizeKeyword(token.surface_form) === null) {
        return;
      }
      run.push(index);
    } else if (isRunSuffix(token)) {
      if (run.length > 0) run.push(index);
    } else if (isRunVerbTail(token)) {
      // 「人教え」のような汎用名詞＋動詞の断片は複合語にしない
      const head = run.map((i) => tokens[i].surface_form).join('');
      if (run.length > 0 && !GENERIC_PHRASE_HEADS.has(head)) {
        run.push(index);
      }
      flush();
    } else {
      flush();
    }
  });
  flush();
  return runs;
}

function analyzeTokens(tokens, sanitized) {
  const wordScores = new Map();
  const phraseScores = new Map();
  const hashtagKeys = new Set();
  const addWord = (keyword, weight) => {
    if (!keyword) return;
    wordScores.set(keyword, (wordScores.get(keyword) || 0) + weight + Math.min(2, keyword.length / 10));
  };
  const addPhrase = (keyword, weight, noPhrase, parts = null) => {
    if (!keyword) return;
    const current = phraseScores.get(keyword);
    const score = weight + Math.min(2, keyword.length / 10);
    if (current) current.score += score;
    else phraseScores.set(keyword, { score, noPhrase, parts });
  };

  for (const hashtag of sanitized.matchAll(/(?:#|＃)([\p{L}\p{N}_-]{1,48})/gu)) {
    const keyword = normalizeKeyword(hashtag[1]);
    if (!keyword) continue;
    hashtagKeys.add(keyword);
    addWord(keyword, 8);
    addPhrase(keyword, 8, false);
  }

  // 複合語: 連続する名詞句を1語として拾い、部品の単独出現を消費済みにする
  const consumed = new Set();
  const runs = extractRuns(tokens);
  const runStarts = new Set(runs.map((run) => run[0]));
  for (const run of runs) {
    for (const index of run) consumed.add(index);
    addPhrase(normalizeKeyword(run.map((index) => tokens[index].surface_form).join('')), 6, false);
    if (run.length >= 3) {
      // 先頭と末尾を落とした形も候補にする（機械学習モデル→機械学習、濃厚豚骨スープ→豚骨スープ）
      const dropLast = run.slice(0, -1);
      const dropFirst = run.slice(1);
      if (!isRunSuffix(tokens[dropFirst[0]]) && !isRunPrefix(tokens[dropFirst[0]])) {
        const keyword = normalizeKeyword(dropFirst.map((index) => tokens[index].surface_form).join(''));
        if (keyword && keyword.length >= 3) addPhrase(keyword, 3, false);
      }
      if (!isRunPrefix(tokens[dropLast[dropLast.length - 1]])) {
        const keyword = normalizeKeyword(dropLast.map((index) => tokens[index].surface_form).join(''));
        if (keyword && keyword.length >= 3) addPhrase(keyword, 3, false);
      }
    }
  }

  // 「名詞 + の + 名詞」: 両側が内容名詞のときだけ候補にし、構成要素は単独語としても残す
  for (let i = 0; i < tokens.length - 2; i++) {
    const left = tokens[i];
    const right = tokens[i + 2];
    if (tokens[i + 1].surface_form !== 'の' || tokens[i + 1].pos !== '助詞') continue;
    if (!isContentNoun(left) || !isContentNoun(right)) continue;
    // 左辺が複合語の途中、右辺が複合語の先頭のときは断片のフレーズを作らない
    if ((consumed.has(i) && !runStarts.has(i)) || runStarts.has(i + 2)) continue;
    const leftKeyword = normalizeKeyword(left.surface_form);
    const rightKeyword = normalizeKeyword(right.surface_form);
    if (!leftKeyword || !rightKeyword || GENERIC_PHRASE_HEADS.has(rightKeyword)) continue;
    const phrase = left.surface_form + 'の' + right.surface_form;
    if (phrase.length > 14) continue;
    addPhrase(normalizeKeyword(phrase), 4, true, [leftKeyword, rightKeyword]);
  }

  // 単独語: 複合語の部品としてしか現れない語は断片なので落とす
  const occurrences = new Map();
  tokens.forEach((token, index) => {
    const keyword = tokenWordKey(token);
    if (!keyword) return;
    const entry = occurrences.get(keyword) || { total: 0, consumed: 0, nounOrigin: false };
    entry.total += 1;
    if (consumed.has(index)) entry.consumed += 1;
    if (token.pos === '名詞') entry.nounOrigin = true;
    occurrences.set(keyword, entry);
    const weight = token.pos === '名詞'
      ? (token.pos_detail_1 === '固有名詞' ? 7 : 4)
      : 2;
    addWord(keyword, weight);
  });
  for (const [keyword, entry] of occurrences) {
    if (entry.total === entry.consumed && !hashtagKeys.has(keyword)) {
      wordScores.delete(keyword);
    }
  }

  // 動詞・形容詞からしか得られていない単独語
  const verbOnlyWords = new Set();
  for (const [keyword, entry] of occurrences) {
    if (!entry.nounOrigin && !hashtagKeys.has(keyword) && wordScores.has(keyword)) {
      verbOnlyWords.add(keyword);
    }
  }

  return { wordScores, phraseScores, verbOnlyWords };
}

function sortByScore(entries) {
  return entries.sort((left, right) =>
    right.score - left.score
    || right.keyword.length - left.keyword.length
    || left.keyword.localeCompare(right.keyword, 'ja'));
}

function pickWords(wordScores, limit) {
  return sortByScore([...wordScores.entries()].map(([keyword, score]) => ({ keyword, score })))
    .slice(0, limit);
}

function pickPhrases(phraseScores, limit, noPhraseCap) {
  const picked = [];
  let noPhraseCount = 0;
  const sorted = sortByScore([...phraseScores.entries()]
    .map(([keyword, entry]) => ({ keyword, score: entry.score, noPhrase: entry.noPhrase })));
  for (const entry of sorted) {
    if (picked.length >= limit) break;
    if (entry.noPhrase) {
      if (noPhraseCount >= noPhraseCap) continue;
      noPhraseCount += 1;
    }
    picked.push(entry);
  }
  return picked;
}

async function tokenizePost(content, { deferIfTokenizerNotReady = false } = {}) {
  const viewContent = extractViewContent(content);
  const sanitized = stripNonContentSegments(viewContent);
  if (!sanitized.trim()) return null;
  if (deferIfTokenizerNotReady && !tokenizerReady && !tokenizerFailed) {
    void buildTokenizer();
    return { deferred: true };
  }
  const tokenizer = await buildTokenizer();
  if (!tokenizer) return { fallback: sanitized };
  return { tokens: tokenizer.tokenize(sanitized), sanitized };
}

async function extractPostWords(content) {
  const analyzed = await tokenizePost(content);
  if (!analyzed) return [];
  if (analyzed.fallback) return fallbackKeywords(analyzed.fallback);
  const { wordScores } = analyzeTokens(analyzed.tokens, analyzed.sanitized);
  return pickWords(wordScores, MAX_POST_TAGS).map((entry) => entry.keyword);
}

async function extractPostTags(content) {
  const analyzed = await tokenizePost(content);
  if (!analyzed) return [];
  if (analyzed.fallback) return fallbackTags(analyzed.fallback);
  const { phraseScores } = analyzeTokens(analyzed.tokens, analyzed.sanitized);
  return pickPhrases(phraseScores, MAX_POST_TAGS, 3).map((entry) => entry.keyword);
}

async function extractPostTagsAndWords(content, options) {
  const analyzed = await tokenizePost(content, options);
  if (!analyzed) return { words: [], tags: [], combined: [] };
  if (analyzed.deferred) return null;
  if (analyzed.fallback) {
    const words = fallbackKeywords(analyzed.fallback);
    const tags = fallbackTags(analyzed.fallback);
    const combined = [...new Set([...tags, ...words])].slice(0, 10);
    return { words, tags, combined };
  }

  const { wordScores, phraseScores, verbOnlyWords } = analyzeTokens(analyzed.tokens, analyzed.sanitized);
  const tags = pickPhrases(phraseScores, 5, 2).map((entry) => entry.keyword);
  const words = pickWords(wordScores, 5).map((entry) => entry.keyword);

  // combined は全候補をスコア順に統合し、「の」フレーズの数だけ上限を設ける
  const pool = new Map();
  const offer = (keyword, score, noPhrase, parts = null) => {
    const current = pool.get(keyword);
    if (!current) {
      pool.set(keyword, { keyword, score, noPhrase, parts });
      return;
    }
    current.score = Math.max(current.score, score);
    current.noPhrase = current.noPhrase && noPhrase;
    if (!current.parts && parts) current.parts = parts;
  };
  for (const [keyword, entry] of phraseScores) offer(keyword, entry.score, entry.noPhrase, entry.parts);
  for (const [keyword, score] of wordScores) offer(keyword, score, false);
  // 話題の候補が十分にある投稿では、動詞・形容詞だけの単独語はノイズになりやすい
  const topicCount = [...pool.keys()].filter((keyword) => !verbOnlyWords.has(keyword)).length;
  if (topicCount >= 4) {
    for (const keyword of verbOnlyWords) pool.delete(keyword);
  }
  const sortedPool = sortByScore([...pool.values()]);
  const pickCombined = (coveredParts) => {
    const picked = [];
    let noPhraseCount = 0;
    for (const entry of sortedPool) {
      if (picked.length >= 10) break;
      if (entry.noPhrase) {
        if (noPhraseCount >= 3) continue;
        // 構成要素が両方とも選ばれるフレーズは意味が重なるので落とす
        if (coveredParts && entry.parts && entry.parts.every((part) => coveredParts.has(part))) continue;
        noPhraseCount += 1;
      }
      picked.push(entry.keyword);
    }
    return picked;
  };
  // backfill で入った要素が別のフレーズを冗長にすることもあるため、安定するまで繰り返す
  let combined = pickCombined(null);
  for (let i = 0; i < 3; i++) {
    const next = pickCombined(new Set(combined));
    if (next.join('\n') === combined.join('\n')) break;
    combined = next;
  }
  return { words, tags, combined };
}

// 投稿に保存するキーワード。辞書が未構築で defer 指定時は null を返し、
// 呼び出し側が後追いの補完へ回す。
async function extractPostKeywords(content, options) {
  const result = await extractPostTagsAndWords(content, options);
  return result ? result.combined : null;
}

module.exports = {
  extractPostKeywords,
  warmUpTokenizer,
  extractPostWords,
  extractPostTags,
  extractPostTagsAndWords,
  MAX_POST_TAGS,
};
