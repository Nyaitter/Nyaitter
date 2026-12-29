'use strict';

const metrics = { users: ['followers', 'posts', 'likes', 'impressions', 'aneus', 'aneus_rate'], posts: ['likes', 'replies', 'impressions', 'aneus', 'aneus_rate'] };
// Prefix identifies snapshots that actually measured ANEUs, even on an empty site.
const ANEUS_BUILD_PREFIX = 'aneus:';
const RATE_BUILD_PREFIX = ANEUS_BUILD_PREFIX+'rate:';
function engagementCents(pg, encounters, posts) {
  return `CAST(ROUND(CAST(${encounters} AS ${pg?'NUMERIC':'REAL'}) * 100 / (3.0 * ${posts})) AS BIGINT)`;
}
function rateCents(pg, actions, reach) {
  // Basis points preserve two decimal places in the displayed percentage.
  return `CAST(ROUND(CAST(${actions} AS ${pg?'NUMERIC':'REAL'}) * 5000 / NULLIF(${reach},0)) AS BIGINT)`;
}
function validBoard(scope, metric) { return Object.hasOwn(metrics, scope) && metrics[scope].includes(metric); }
function parameter(pg, n) { return (pg ? '$' : '?') + n; }
function profileSetting(pg, alias, key) {
  return pg ? `${alias}.settings->>'${key}'` : `json_extract(${alias}.settings, '$.${key}')`;
}
function publicUser(pg, u) {
  return `${u}.id > 0 AND NOT COALESCE(${u}.shadow,FALSE) AND COALESCE(${u}.freeze,'')=''
    AND COALESCE(${u}.auth_provider,'') <> 'imposter' AND ${u}.account_operation IS NULL
    AND COALESCE(CAST(${profileSetting(pg,u,'lock')} AS TEXT),'false') IN ('false','0')`;
}
function publicPost(p) {
  return `${p}.group_id IS NULL AND NOT COALESCE(${p}.mask,FALSE) AND NOT ${p}.lock
    AND COALESCE(${p}.age_rating,0)=0 AND ${p}.scheduled_at IS NULL`;
}
function snapshotSql(pg) {
  const day = parameter(pg,1), token = parameter(pg,2);
  // Eligible metadata only: no body, attachment, or user profile in the materialized set.
  // Rank per metric, keeping only the top 10 and each user's best post.
  const postRanked = metrics.posts.map(m =>
    `SELECT 'posts' AS scope,'${m}' AS metric,id AS entity_id,user_id AS user_id,id AS post_id,score,pos
      FROM (SELECT id,user_id,${m} AS score,
        ROW_NUMBER() OVER (ORDER BY ${m} DESC,id) AS pos,
        RANK() OVER (PARTITION BY user_id ORDER BY ${m} DESC,id) AS urank
        FROM postscores${m==='aneus_rate'?' WHERE aneus_rate IS NOT NULL':''}) x WHERE pos<=10 OR urank=1`
  ).join(' UNION ALL ');
  const userRanked = metrics.users.map(m =>
    `SELECT 'users' AS scope,'${m}' AS metric,id AS entity_id,id AS user_id,
        CAST(NULL AS INTEGER) AS post_id,${m} AS score,
        ROW_NUMBER() OVER (ORDER BY ${m} DESC,id) AS pos FROM userscores${m==='aneus_rate'?' WHERE aneus_rate IS NOT NULL':''}`
  ).join(' UNION ALL ');
  return `WITH eligible AS MATERIALIZED (SELECT u.id FROM users u WHERE ${publicUser(pg,'u')}),
    candidate AS MATERIALIZED (SELECT p.id,p.user_id,p.reply_to,p.repost_to,p.like_count,${pg?'m':'p'}.impression_raw_count,
      COALESCE(${pg?'m':'p'}.impression_view_count,0) AS reach,
      (CAST(COALESCE(${pg?'m':'p'}.impression_reaction_count,0) AS BIGINT) + COALESCE(${pg?'m':'p'}.impression_detail_count,0)) AS actions
      FROM posts p JOIN eligible e ON e.id=p.user_id ${pg?'JOIN post_impression_metrics m ON m.post_id=p.id':''} WHERE ${publicPost('p')}),
    candidate_ids AS MATERIALIZED (SELECT id FROM candidate),
    visible AS MATERIALIZED (SELECT c.* FROM candidate c
      WHERE (c.repost_to IS NULL OR EXISTS(SELECT 1 FROM candidate_ids r WHERE r.id=c.repost_to))
        AND (c.reply_to IS NULL OR EXISTS(SELECT 1 FROM candidate_ids r WHERE r.id=c.reply_to))),
    replies AS (SELECT reply_to, count(*) AS n FROM visible WHERE reply_to IS NOT NULL GROUP BY reply_to),
    followers AS (SELECT following_id, count(*) AS n FROM follows GROUP BY following_id),
    totals AS (SELECT user_id, count(CASE WHEN reply_to IS NULL THEN 1 END) AS posts,
      sum(like_count) AS likes,sum(impression_raw_count) AS impressions,
      ${engagementCents(pg,'sum(reach+actions)','count(*)')} AS aneus,
      ${rateCents(pg,'sum(actions)','sum(reach)')} AS aneus_rate FROM visible GROUP BY user_id),
    userscores AS MATERIALIZED (SELECT e.id,COALESCE(f.n,0) AS followers,COALESCE(t.posts,0) AS posts,
      COALESCE(t.likes,0) AS likes,COALESCE(t.impressions,0) AS impressions,COALESCE(t.aneus,0) AS aneus,t.aneus_rate FROM eligible e
      LEFT JOIN totals t ON t.user_id=e.id LEFT JOIN followers f ON f.following_id=e.id),
    postscores AS MATERIALIZED (SELECT v.id,v.user_id,COALESCE(v.like_count,0) AS likes,
      COALESCE(r.n,0) AS replies,COALESCE(v.impression_raw_count,0) AS impressions,
      ${engagementCents(pg,'v.reach+v.actions','1')} AS aneus,
      ${rateCents(pg,'v.actions','v.reach')} AS aneus_rate
      FROM visible v LEFT JOIN replies r ON r.reply_to=v.id),
    postranked AS (${postRanked}),
    userranked AS (${userRanked}),
    kept AS (SELECT scope,metric,entity_id,user_id,post_id,score,pos FROM userranked
      UNION ALL SELECT scope,metric,entity_id,user_id,post_id,score,pos FROM postranked)
    INSERT INTO daily_ranking_entries(day,scope,metric,rank,score,entity_id,user_id,post_id)
    SELECT ${day},scope,metric,pos,score,entity_id,user_id,post_id
    FROM kept WHERE EXISTS(SELECT 1 FROM daily_ranking_days WHERE day=${day} AND build_id=${token})`;
}

// Always recheck the current subject before exposing a cached ranking. No post or user text is snapshotted.
function live(pg, posts) {
  const join = ' JOIN users u ON u.id=e.user_id ' +
    (posts ? 'JOIN posts p ON p.id=e.post_id AND p.user_id=e.user_id ' : '');
  const where = publicUser(pg,'u') + (!posts?'':` AND ${publicPost('p')} AND ${['reply_to','repost_to'].map(k=>
    `(p.${k} IS NULL OR EXISTS(SELECT 1 FROM posts parent JOIN users pa ON pa.id=parent.user_id
      WHERE parent.id=p.${k} AND ${publicUser(pg,'pa')} AND ${publicPost('parent')}))`
  ).join(' AND ')}`);
  return { join,where };
}
function readSql(pg, scope) {
  const posts=scope==='posts',{join,where}=live(pg,posts);
  const metric=parameter(pg,1),viewer=parameter(pg,2);
  const snippet=posts ? "substr(COALESCE(NULLIF(p.view_content,''),p.content,''),1,240)" : 'CAST(NULL AS TEXT)';
  const fields=`e.rank,e.score,u.id AS user_id,u.name,u.scid,u.handle_id,u.icon_data,e.post_id,${snippet} AS content`;
  const match=`e.scope='${posts?'posts':'users'}' AND e.metric=${metric}`;
  return `WITH days AS (SELECT * FROM daily_ranking_days
      WHERE (${metric}<>'aneus' OR build_id LIKE '${ANEUS_BUILD_PREFIX}%')
        AND (${metric}<>'aneus_rate' OR build_id LIKE '${RATE_BUILD_PREFIX}%') ORDER BY day DESC LIMIT 7),
    latest AS (SELECT MAX(day) AS day FROM days),
    best AS (SELECT d.day,d.as_of,d.day=(SELECT day FROM latest) AS is_latest,
      (SELECT e.rank FROM daily_ranking_entries e ${join} WHERE e.day=d.day AND ${match}
       AND e.user_id=${viewer} AND ${where} ORDER BY e.rank LIMIT 1) AS my_rank FROM days d)
    SELECT 'top' AS kind,d.day,d.as_of,${fields} FROM daily_ranking_entries e
    JOIN latest l ON l.day=e.day JOIN days d ON d.day=e.day ${join}
    WHERE ${match} AND e.rank <= 10 AND ${where}
    UNION ALL
    SELECT 'own' AS kind,b.day,b.as_of,e.rank,e.score,e.user_id,u.name,u.scid,u.handle_id,u.icon_data,
      e.post_id,CASE WHEN b.is_latest THEN ${snippet} END AS content
    FROM best b LEFT JOIN daily_ranking_entries e ON e.day=b.day AND ${match} AND e.rank=b.my_rank
    -- Older days feed only the rank/score chart. The live checks inside best still apply to every day.
    LEFT JOIN users u ON u.id=CASE WHEN b.is_latest THEN e.user_id END
    ${posts?'LEFT JOIN posts p ON p.id=CASE WHEN b.is_latest THEN e.post_id END':''}`;
}
function podiumSql(pg) {
  return ['users','posts'].map(s=>{
    const {join,where}=live(pg,s==='posts');
    return `SELECT e.scope,e.metric,e.rank,e.user_id FROM daily_ranking_entries e ${join}
      WHERE e.day=(SELECT MAX(day) FROM daily_ranking_days) AND e.scope='${s}' AND e.rank<=3 AND ${where}`;
  }).join(' UNION ALL ');
}
module.exports = { ANEUS_BUILD_PREFIX, RATE_BUILD_PREFIX, metrics,validBoard,snapshotSql,readSql,podiumSql };
