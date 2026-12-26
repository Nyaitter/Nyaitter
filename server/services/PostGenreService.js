'use strict';

// 投稿ジャンルの分類定義と分類器。分類は投稿の抽出キーワード（tags）だけを
// 入力にする軽量なキーワードマッチで、外部モデルや追加の形態素解析は使わない。
// ジャンルは大分類12件、各大分類の中にミニジャンルを持つ。投稿には
// スコア付きで複数付与され、おすすめの補正とカスタムタイムラインの
// 絞り込みに使う。

const MAX_POST_GENRES = 3;
const MAX_GENRE_MINIS = 3;
// 付与の最低スコア。先頭タグの一致（1.5）か、2件の一致で届く水準。
const GENRE_SCORE_THRESHOLD = 1.5;

function seedKeywords(...groups) {
  return [...new Set(groups.flat().map((keyword) => String(keyword).normalize('NFKC').trim().toLocaleLowerCase('ja-JP')))]
    .filter(Boolean);
}

const GENRE_TAXONOMY = [
  {
    id: 'daily',
    name: '日常',
    keywords: seedKeywords(['日常', '日記', 'つぶやき', 'ひとりごと', '近況']),
    minis: [
      { id: 'family', name: '家族・子育て', keywords: seedKeywords(['家族', '子育て', '育児', '子ども', '子供', '赤ちゃん', '息子', '娘', '親子', 'パパ', 'ママ', '妊娠', '出産']) },
      { id: 'pets', name: 'ペット', keywords: seedKeywords(['ペット', '猫', '犬', '愛犬', '愛猫', 'うさぎ', 'ハムスター', 'インコ', '熱帯魚', '爬虫類', '猫のいる暮らし']) },
      { id: 'love', name: '恋愛', keywords: seedKeywords(['恋愛', '彼氏', '彼女', 'デート', '結婚', '婚活', '片思い', '失恋', 'プロポーズ']) },
      { id: 'home', name: '住まい・インテリア', keywords: seedKeywords(['インテリア', '引っ越し', '一人暮らし', '家具', '収納', '賃貸', 'マイホーム', '模様替え']) },
    ],
  },
  {
    id: 'gourmet',
    name: 'グルメ・料理',
    keywords: seedKeywords(['グルメ', 'ごはん', '食レポ']),
    minis: [
      { id: 'eating-out', name: '外食', keywords: seedKeywords(['外食', 'レストラン', '居酒屋', '食堂', '定食屋', 'ファミレス']) },
      { id: 'cooking', name: '自炊・レシピ', keywords: seedKeywords(['自炊', 'レシピ', '手料理', 'お弁当', '作り置き', '料理記録']) },
      { id: 'ramen', name: 'ラーメン', keywords: seedKeywords(['ラーメン', 'つけ麺', '油そば', 'まぜそば', '家系ラーメン', '二郎系']) },
      { id: 'sweets-cafe', name: 'スイーツ・カフェ', keywords: seedKeywords(['スイーツ', 'カフェ', 'ケーキ', 'パフェ', 'パンケーキ', 'コーヒー', '喫茶店', 'アフタヌーンティー', 'かき氷']) },
      { id: 'drinks', name: 'お酒', keywords: seedKeywords(['ビール', '日本酒', 'ワイン', 'ウイスキー', '晩酌', 'ハイボール', '焼酎', 'クラフトビール']) },
    ],
  },
  {
    id: 'game',
    name: 'ゲーム',
    keywords: seedKeywords(['ゲーム', 'ゲーマー']),
    minis: [
      { id: 'console-games', name: '家庭用ゲーム', keywords: seedKeywords(['ps5', 'プレイステーション', 'switch', 'ニンテンドー', 'xbox', 'steam', 'ゲーム実況']) },
      { id: 'mobile-games', name: 'スマホゲーム', keywords: seedKeywords(['スマホゲーム', 'ソシャゲ', 'ガチャ', 'アプリゲーム']) },
      { id: 'esports', name: 'eスポーツ', keywords: seedKeywords(['eスポーツ', 'esports', 'ゲーミング', 'プロゲーマー']) },
      { id: 'retro-games', name: 'レトロゲーム', keywords: seedKeywords(['レトロゲーム', 'ファミコン', 'スーパーファミコン', 'ゲームボーイ', 'セガサターン', 'ドリームキャスト', 'pcエンジン']) },
      { id: 'tabletop', name: 'ボードゲーム・カード', keywords: seedKeywords(['ボードゲーム', 'trpg', 'カードゲーム', 'ポケモンカード', '遊戯王', '麻雀', '将棋', '囲碁', 'チェス']) },
    ],
  },
  {
    id: 'anime-manga',
    name: 'アニメ・マンガ',
    keywords: seedKeywords(['オタク', 'アニメグッズ']),
    minis: [
      { id: 'anime', name: 'アニメ', keywords: seedKeywords(['アニメ', '深夜アニメ', 'アニメ映画', '作画']) },
      { id: 'manga', name: 'マンガ', keywords: seedKeywords(['マンガ', '漫画', 'コミック', '週刊少年ジャンプ', 'ジャンプ']) },
      { id: 'light-novel', name: 'ライトノベル', keywords: seedKeywords(['ラノベ', 'ライトノベル', '小説家になろう', 'なろう']) },
      { id: 'cosplay', name: 'コスプレ', keywords: seedKeywords(['コスプレ', 'コスプレイヤー', 'コミケ', 'コミックマーケット']) },
      { id: 'voice-actors', name: '声優', keywords: seedKeywords(['声優', 'アニソン']) },
    ],
  },
  {
    id: 'music',
    name: '音楽',
    keywords: seedKeywords(['音楽', '曲', 'プレイリスト']),
    minis: [
      { id: 'jpop', name: '邦楽', keywords: seedKeywords(['邦楽', 'j-pop', 'jpop', '歌謡曲']) },
      { id: 'world-music', name: '洋楽・K-POP', keywords: seedKeywords(['洋楽', 'k-pop', 'kpop', 'ビルボード']) },
      { id: 'live', name: 'ライブ・フェス', keywords: seedKeywords(['ライブ', 'フェス', 'コンサート', 'ライブハウス', 'ワンマン']) },
      { id: 'instruments', name: '楽器・演奏', keywords: seedKeywords(['ギター', 'ピアノ', 'ベース', 'ドラム', 'バンド', '演奏', '弾き語り', '楽器', '作曲', 'dtm']) },
      { id: 'vocaloid', name: 'ボーカロイド', keywords: seedKeywords(['ボカロ', 'ボーカロイド', '初音ミク', '歌ってみた', '歌い手']) },
    ],
  },
  {
    id: 'entertainment',
    name: 'エンタメ',
    keywords: seedKeywords(['エンタメ', '推し活']),
    minis: [
      { id: 'movies', name: '映画', keywords: seedKeywords(['映画', 'シネマ', '映画館', '映画レビュー']) },
      { id: 'drama', name: 'ドラマ', keywords: seedKeywords(['ドラマ', '韓ドラ', '韓国ドラマ', '朝ドラ', '大河ドラマ']) },
      { id: 'tv', name: 'テレビ・お笑い', keywords: seedKeywords(['テレビ', 'バラエティ', 'お笑い', '芸人', 'コント', '漫才']) },
      { id: 'streaming', name: '動画・配信', keywords: seedKeywords(['youtube', 'ユーチューブ', '配信', '生配信', 'vtuber', '動画投稿', 'netflix', 'ネットフリックス']) },
      { id: 'idols', name: 'アイドル・芸能', keywords: seedKeywords(['アイドル', '芸能', '俳優', '女優', 'タレント']) },
    ],
  },
  {
    id: 'sports',
    name: 'スポーツ',
    keywords: seedKeywords(['スポーツ', '観戦']),
    minis: [
      { id: 'baseball', name: '野球', keywords: seedKeywords(['野球', 'プロ野球', '高校野球', '甲子園', 'mlb', '大谷翔平']) },
      { id: 'soccer', name: 'サッカー', keywords: seedKeywords(['サッカー', 'jリーグ', 'ワールドカップ', 'フットサル', 'プレミアリーグ']) },
      { id: 'combat', name: '格闘技', keywords: seedKeywords(['格闘技', 'ボクシング', 'mma', 'プロレス', '柔道', '空手', '総合格闘技']) },
      { id: 'fitness', name: '筋トレ・フィットネス', keywords: seedKeywords(['筋トレ', 'フィットネス', 'ジム', 'ダイエット', 'ヨガ', 'プロテイン', 'トレーニング']) },
      { id: 'running', name: 'ランニング', keywords: seedKeywords(['ランニング', 'マラソン', 'ジョギング', '駅伝', 'ラン']) },
    ],
  },
  {
    id: 'travel',
    name: '旅行・おでかけ',
    keywords: seedKeywords(['旅行', '観光', 'おでかけ']),
    minis: [
      { id: 'domestic-travel', name: '国内旅行', keywords: seedKeywords(['国内旅行', '一人旅', '女子旅', 'ドライブ', '観光地']) },
      { id: 'overseas-travel', name: '海外旅行', keywords: seedKeywords(['海外旅行', 'ハワイ', '韓国旅行', '台湾旅行', 'パスポート', '海外']) },
      { id: 'onsen', name: '温泉・サウナ', keywords: seedKeywords(['温泉', '銭湯', 'サウナ', '露天風呂']) },
      { id: 'outdoor', name: 'キャンプ・アウトドア', keywords: seedKeywords(['キャンプ', 'アウトドア', '登山', '釣り', 'バーベキュー', 'bbq', 'グランピング']) },
      { id: 'railway', name: '鉄道', keywords: seedKeywords(['鉄道', '新幹線', '乗り鉄', '撮り鉄', '駅弁', '寝台列車']) },
    ],
  },
  {
    id: 'beauty',
    name: 'ファッション・美容',
    keywords: seedKeywords(['美容', 'おしゃれ']),
    minis: [
      { id: 'fashion', name: 'ファッション', keywords: seedKeywords(['ファッション', 'コーデ', 'スニーカー', '古着', '全身コーデ']) },
      { id: 'cosmetics', name: 'コスメ・メイク', keywords: seedKeywords(['コスメ', 'メイク', '化粧品', 'リップ', 'ファンデーション', 'デパコス', 'プチプラコスメ']) },
      { id: 'skincare', name: 'スキンケア', keywords: seedKeywords(['スキンケア', '美容液', '化粧水', '美肌', 'エステ', '美容皮膚科']) },
      { id: 'hair', name: 'ヘア', keywords: seedKeywords(['美容院', 'ヘアカラー', '髪型', 'パーマ', '縮毛矯正', 'ヘアスタイル']) },
      { id: 'nails', name: 'ネイル', keywords: seedKeywords(['ネイル', 'ジェルネイル', 'セルフネイル', 'ネイルデザイン']) },
    ],
  },
  {
    id: 'tech',
    name: 'テクノロジー',
    keywords: seedKeywords(['テクノロジー', 'デジタル']),
    minis: [
      { id: 'gadgets', name: 'ガジェット', keywords: seedKeywords(['ガジェット', 'イヤホン', 'スマートウォッチ', 'タブレット', 'モニター', 'キーボード']) },
      { id: 'smartphone-pc', name: 'スマホ・PC', keywords: seedKeywords(['スマホ', 'iphone', 'android', 'パソコン', '自作pc', 'macbook', 'windows']) },
      { id: 'ai', name: 'AI', keywords: seedKeywords(['ai', '人工知能', '生成ai', 'chatgpt', '機械学習', 'llm', '深層学習']) },
      { id: 'programming', name: 'プログラミング', keywords: seedKeywords(['プログラミング', 'エンジニア', 'javascript', 'python', 'rust', 'プログラマー', 'コーディング']) },
      { id: 'internet', name: 'インターネット', keywords: seedKeywords(['インターネット', 'sns', 'wifi', 'サーバー', '回線', 'ブログ']) },
    ],
  },
  {
    id: 'work-study',
    name: '仕事・学び',
    keywords: seedKeywords(['仕事', '働く']),
    minis: [
      { id: 'business', name: 'ビジネス', keywords: seedKeywords(['ビジネス', '会社', '会議', '副業', '起業', 'フリーランス', '残業']) },
      { id: 'study', name: '勉強・資格', keywords: seedKeywords(['勉強', '資格', '試験', '受験', '英語学習', 'toeic', '勉強記録']) },
      { id: 'career', name: '就活・転職', keywords: seedKeywords(['就活', '転職', '面接', '履歴書', '新卒', 'キャリア']) },
      { id: 'money', name: 'お金・投資', keywords: seedKeywords(['投資', '株式', '株式投資', 'nisa', '貯金', '家計', '仮想通貨', 'fx', '節約']) },
    ],
  },
  {
    id: 'news-society',
    name: 'ニュース・社会',
    keywords: seedKeywords(['ニュース', '速報']),
    minis: [
      { id: 'politics-economy', name: '政治・経済', keywords: seedKeywords(['政治', '経済', '選挙', '国会', '物価', '円安', '株価', '内閣']) },
      { id: 'society', name: '社会', keywords: seedKeywords(['事件', '事故', '裁判', '警察', '社会問題']) },
      { id: 'weather-disaster', name: '天気・災害', keywords: seedKeywords(['天気', '台風', '地震', '大雨', '災害', '大雪', '猛暑']) },
      { id: 'science', name: '科学', keywords: seedKeywords(['科学', '宇宙', '研究', '論文', 'ノーベル賞', '天文']) },
      { id: 'local', name: '地域', keywords: seedKeywords(['地域', '地元', '商店街', '地域活性化', 'ふるさと納税']) },
    ],
  },
];

const GENRE_BY_ID = new Map(GENRE_TAXONOMY.map((genre) => [genre.id, genre]));
const MINI_BY_KEY = new Map();
for (const genre of GENRE_TAXONOMY) {
  for (const mini of genre.minis) MINI_BY_KEY.set(`${genre.id}/${mini.id}`, mini);
}

// タグとシードキーワードの一致。複合語タグ（濃厚豚骨ラーメン等）は内包で拾い、
// シード側は接頭辞一致（温泉→温泉旅行）だけを認める。
function keywordMatchesTag(tag, keyword) {
  if (!tag || !keyword) return false;
  if (tag === keyword) return true;
  if (keyword.length >= 2 && tag.includes(keyword)) return true;
  if (tag.length >= 2 && keyword.startsWith(tag)) return true;
  return false;
}

function roundScore(score) {
  return Math.round(score * 100) / 100;
}

// 抽出キーワード（tags）からジャンルとミニジャンルをスコア付けする。
// 先頭タグは投稿の主トピックであることが多いため重みを増やす。
function classifyPostGenres(tags) {
  const normalizedTags = (Array.isArray(tags) ? tags : [])
    .map((tag) => String(tag || '').normalize('NFKC').trim().toLocaleLowerCase('ja-JP'))
    .filter(Boolean);
  if (normalizedTags.length === 0) return [];

  const results = [];
  for (const genre of GENRE_TAXONOMY) {
    let directScore = 0;
    normalizedTags.forEach((tag, index) => {
      if (genre.keywords.some((keyword) => keywordMatchesTag(tag, keyword))) {
        directScore += index === 0 ? 1.5 : 1;
      }
    });

    const minis = [];
    let miniTotal = 0;
    for (const mini of genre.minis) {
      let score = 0;
      normalizedTags.forEach((tag, index) => {
        if (mini.keywords.some((keyword) => keywordMatchesTag(tag, keyword))) {
          score += index === 0 ? 1.5 : 1;
        }
      });
      if (score >= GENRE_SCORE_THRESHOLD) minis.push({ id: mini.id, score: roundScore(score) });
      miniTotal += score;
    }

    const total = directScore + miniTotal;
    if (total < GENRE_SCORE_THRESHOLD) continue;
    if (minis.length === 0 && directScore < GENRE_SCORE_THRESHOLD) continue;
    minis.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    results.push({
      id: genre.id,
      score: roundScore(total),
      minis: minis.slice(0, MAX_GENRE_MINIS),
    });
  }

  results.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return results.slice(0, MAX_POST_GENRES);
}

// 保存済みジャンルを正規の形に戻す。定義に無いIDは落とす。
function normalizePostGenres(value) {
  const raw = typeof value === 'string'
    ? (() => { try { return JSON.parse(value); } catch (_) { return []; } })()
    : value;
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const genres = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const genre = GENRE_BY_ID.get(String(entry.id || ''));
    if (!genre || seen.has(genre.id)) continue;
    seen.add(genre.id);
    const score = Number(entry.score);
    const minis = [];
    const seenMinis = new Set();
    for (const rawMini of Array.isArray(entry.minis) ? entry.minis : []) {
      if (!rawMini || typeof rawMini !== 'object') continue;
      const miniId = String(rawMini.id || '');
      if (!genre.minis.some((mini) => mini.id === miniId) || seenMinis.has(miniId)) continue;
      seenMinis.add(miniId);
      const miniScore = Number(rawMini.score);
      minis.push({ id: miniId, score: Number.isFinite(miniScore) && miniScore > 0 ? roundScore(miniScore) : 0 });
    }
    minis.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    genres.push({
      id: genre.id,
      score: Number.isFinite(score) && score > 0 ? roundScore(score) : 0,
      minis: minis.slice(0, MAX_GENRE_MINIS),
    });
  }
  genres.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return genres.slice(0, MAX_POST_GENRES);
}

// 親和度のキー一覧。大分類はIDそのもの、ミニは「大分類ID/ミニID」。
function genreAffinityKeys(genres) {
  const keys = [];
  for (const genre of normalizePostGenres(genres)) {
    keys.push(genre.id);
    for (const mini of genre.minis) keys.push(`${genre.id}/${mini.id}`);
  }
  return [...new Set(keys)];
}

module.exports = {
  GENRE_TAXONOMY,
  GENRE_BY_ID,
  MINI_BY_KEY,
  MAX_POST_GENRES,
  MAX_GENRE_MINIS,
  classifyPostGenres,
  normalizePostGenres,
  genreAffinityKeys,
};
