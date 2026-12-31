'use strict';

// Keep relevance, concentration and then audience response in separate integer bands.
// Repeated views never add relevance; positive reactions only break topical ties.
const BAND = 16;
const weights = { tag: 4, mini: 3, genre: 1, lead: 1 };
const bounds = { minis: 2, genres: 1, precision: 8, likes: 4, stars: 3 };
function targetFeatures(tags, genres) {
  return {
    tags,
    genres: genres.map(g => g.id),
    minis: genres.flatMap(g => g.minis.map(m => ({ genre: g.id, mini: m.id }))),
  };
}
// Signed cursors and the in-memory comparator both use JavaScript milliseconds.
function rankTimeSql(column, dialect) {
  if (dialect === 'postgres') return `date_trunc('milliseconds', ${column})`;
  // SQLite rounds fractional seconds; discard the extra digits before converting offsets to UTC.
  const stamp = `CASE WHEN length(${column})>24 AND substr(${column},20,1)='.' AND substr(${column},24,1) BETWEEN '0' AND '9'
    THEN substr(${column},1,23)||ltrim(substr(${column},24),'0123456789') ELSE ${column} END`;
  return `CAST(round((julianday(${stamp})-julianday('1970-01-01'))*86400000) AS INTEGER)`;
}
function rankValue({ tags, minis, genres, lead, breadth, likes, stars }) {
  const topic = weights.tag * tags + weights.mini * Math.min(bounds.minis, minis) +
    weights.genre * Math.min(bounds.genres, genres) + weights.lead * Number(lead);
  const precision = Math.floor(bounds.precision * tags / Math.max(1, breadth));
  const positive = Math.min(bounds.likes, Math.max(0, likes || 0)) + 2 * Math.min(bounds.stars, Math.max(0, stars || 0));
  return (topic * BAND + precision) * BAND + positive;
}
// The highest possible score of a same-mini candidate with no shared tag.
// A full exact-tag window strictly above this bound cannot be displaced.
function maxWithoutTags(target) {
  return rankValue({ tags: 0, minis: target.minis.length, genres: target.genres.length,
    lead: false, breadth: 0, likes: bounds.likes, stars: bounds.stars });
}
async function relatedWindow(target, cursorScore, limit, fetchRows) {
  const ceiling = maxWithoutTags(target);
  if (target.tags.length && target.minis.length && (cursorScore == null || cursorScore > ceiling)) {
    const exact = await fetchRows(false);
    if (exact.length === limit + 1 && Number(exact.at(-1).related_score) > ceiling) return exact;
  }
  return fetchRows(true);
}
// Only trusted column expressions are supplied by adapters; all topic values are bound.
function rankSql({ tags, minis, genres, lead, breadth, likes, stars }, dialect) {
  const min = dialect === 'postgres' ? 'LEAST' : 'min';
  const max = dialect === 'postgres' ? 'GREATEST' : 'max';
  // Fold tag credit and concentration into one integer quotient: this evaluates
  // the tag-overlap expression just once per row, including in SQLite.
  const n = `${max}(1,COALESCE(${breadth},0))`;
  const tagBand = `((${tags})*(${weights.tag * BAND}*${n}+${bounds.precision})/${n})`;
  const other = `(${weights.mini}*${min}(${bounds.minis},(${minis}))+${weights.genre}*${min}(${bounds.genres},(${genres}))+${weights.lead}*(${lead}))`;
  const positive = `${min}(${bounds.likes},${max}(0,COALESCE(${likes},0)))+2*${min}(${bounds.stars},${max}(0,COALESCE(${stars},0)))`;
  return `((${other}*${BAND}+${tagBand})*${BAND}+${positive})`;
}
module.exports = { targetFeatures, rankValue, rankSql, rankTimeSql, maxWithoutTags, relatedWindow };
