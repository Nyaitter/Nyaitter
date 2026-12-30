'use strict';

const crypto=require('crypto');
const {canViewPost}=require('../utils/postVisibility');
const {hasBlockRelationship,blocksUser,findBlockedTargetIds}=require('../utils/blockRelationship');
const {trustRank}=require('../utils/reputationPolicy');
const {createNotificationIfAllowed}=require('./NotificationDeliveryService');
const reputation=require('./ReputationService');
const trustFactors=require('./TrustFactorService');
const {policy,event,serialized}=reputation;
const { attachDisplayRanks, publicDisplayRanks } = require('../utils/rankDisplay');
const noteEvaluation=require('../utils/noteEvaluation');
const {analyzeConsensus}=require('../utils/noteConsensus');
const sharedGroupRelevance=0.2;

function batchRelevance(userId,authorId,context) {
  if(context.relevanceByUser?.has(Number(userId)))return Number(context.relevanceByUser.get(Number(userId)));
  const first=new Set(context.followingByUser.get(Number(userId))||[]);
  const second=new Set(context.followingByUser.get(Number(authorId))||[]);
  const union=new Set([...first,...second]);
  return (union.size?[...first].filter(id=>second.has(id)).length/union.size:0)
    +(context.sharedUserIds.has(Number(userId))?sharedGroupRelevance:0);
}

function sample(note,userId,selectionKey=String(userId)) {
  const bytes=crypto.createHash('sha256').update(`notes-v1:${note.distributionKey || `${note.postId}:${note.userId}`}:${selectionKey}`).digest();
  return bytes.readUInt32BE(0)/0x100000000;
}

async function commonFollowScore(db,userId,authorId) {
  if (typeof db.getCommonFollowData==='function') {
    const data=await db.getCommonFollowData(userId,authorId);
    const common=data.commonCount!=null&&Number.isSafeInteger(Number(data.commonCount))
      ? Number(data.commonCount)
      : (data.commonIds||[]).map(Number).filter(Number.isSafeInteger).length;
    const union=Number(data.userCount||0)+Number(data.authorCount||0)-common;
    return union>0?common/union:0;
  }
  if (typeof db.getCommonFollowIds==='function') {
    const [common,a,b]=await Promise.all([db.getCommonFollowIds(userId,authorId),db.getUserFollows(userId),db.getUserFollows(authorId)]);
    const union=new Set([...a.map(Number),...b.map(Number)]).size;
    return union?common.map(Number).filter(Number.isSafeInteger).length/union:0;
  }
  const [a,b]=await Promise.all([db.getUserFollows(userId),db.getUserFollows(authorId)]);
  const first=new Set(a.map(Number)); const second=new Set(b.map(Number)); const union=new Set([...first,...second]);
  return union.size?[...first].filter(id=>second.has(id)).length/union.size:0;
}

async function isUserEngagedWithPost(db,postId,userId) {
  if (typeof db.hasUserEngagedWithPost==='function') return db.hasUserEngagedWithPost(postId,userId);
  if (typeof db.listEngagedUsersByPostPage==='function') {
    let afterUserId=0;
    while (true) {
      const page=await db.listEngagedUsersByPostPage(postId,{afterUserId,limit:500});
      if (!Array.isArray(page)||page.length===0) return false;
      if (page.map(Number).includes(Number(userId))) return true;
      afterUserId=Number(page[page.length-1]);
      if (page.length<500) return false;
    }
  }
  return (await db.listEngagedUsersByPost(postId)).map(Number).includes(Number(userId));
}

async function relevance(db,userId,authorId) {
  const [score,shared]=await Promise.all([commonFollowScore(db,userId,authorId),db.getSharedGroupMembership(userId,authorId)]);
  return score+(shared.total>0?sharedGroupRelevance:0);
}

async function writeDistributions(db,rows) {
  if(!rows.length)return;
  if(typeof db.upsertNoteDistributions==='function')return db.upsertNoteDistributions(rows);
  for(const row of rows)await db.upsertNoteDistribution(row);
}

async function cachedValue(cache,key,load) {
  if(!cache)return load();
  if(!cache.has(key))cache.set(key,Promise.resolve().then(load));
  return cache.get(key);
}

function postAuthorIdOf(post) {
  const id=Number(post?.userId ?? post?.user_id);
  return Number.isSafeInteger(id) && id>0 ? id : null;
}

// 閲覧判定・関連度判定のどちらでも、投稿の作者は他人の非公開ノートを読めない。
// 投稿オブジェクトが無い経路（直接呼び出し）では投稿IDから引き、取得はキャッシュする。
async function resolvePostAuthorId(db,note,cache,post=null) {
  if (post) return postAuthorIdOf(post);
  const postId=Number(note?.postId);
  if (!Number.isSafeInteger(postId) || postId<=0) return null;
  let posts=cache?.posts;
  if (cache && !posts) { posts=new Map(); cache.posts=posts; }
  const loaded=posts
    ? await cachedValue(posts,postId,()=>db.getPostById(postId))
    : await db.getPostById(postId);
  return postAuthorIdOf(loaded);
}

// 1リクエスト内の canRead 群で共有する取得キャッシュを作る。
// 閲覧者・投稿・ノート著者はリクエスト中は不変として、重複取得だけを省く。
function createReadCache() {
  return {users:new Map(),viewable:new Map(),blocks:new Map(),engaged:new Map(),profiles:new Map(),follows:new Map(),shared:new Map(),selectionKeys:new Map(),ratings:new Map(),posts:new Map()};
}

// 閲覧者向けに取得済みのノート群について、判定材料を先に束ねて入れる。
// myRating は取得時の閲覧者の評価であり、ブロック関係は著者全員分を
// 1回の取得で判定する。canRead の個別取得をノート件数分繰り返さない。
async function primeReadCache(db,cache,userId,notes,viewablePostIds=null) {
  const uid=Number(userId);
  if (!cache || !Number.isSafeInteger(uid) || uid<=0 || !Array.isArray(notes) || notes.length===0) return;
  cache.blocks ||= new Map();
  cache.ratings ||= new Map();
  cache.viewable ||= new Map();
  // 呼び出し元で閲覧可と判定済みの投稿は、その判定をそのまま使う。
  for (const postId of viewablePostIds || []) {
    const pid=Number(postId);
    if (Number.isSafeInteger(pid) && pid>0) cache.viewable.set(`${pid}:${uid}`,true);
  }
  cache.engaged ||= new Map();
  const authorIds=new Set();
  // エンゲージ判定が要るのは、未評価の limited／review ノートだけ。
  const engagedCandidates=new Map();
  for (const note of notes) {
    if (!note) continue;
    const noteId=Number(note.id);
    if (Number.isSafeInteger(noteId) && note.myRating!==undefined && !cache.ratings.has(noteId)) {
      cache.ratings.set(noteId,note.myRating!==null);
    }
    const authorId=Number(note.userId);
    if (Number.isSafeInteger(authorId) && authorId>0 && authorId!==uid
      && !cache.blocks.has(`${Math.min(uid,authorId)}:${Math.max(uid,authorId)}`)) {
      authorIds.add(authorId);
    }
    const postId=Number(note.postId);
    if (['limited','review'].includes(note.status) && authorId!==uid
      && note.myRating===null && Number.isSafeInteger(postId) && postId>0
      && !cache.engaged.has(`${postId}:${uid}`)) {
      if (!engagedCandidates.has(postId)) engagedCandidates.set(postId,new Set());
      engagedCandidates.get(postId).add(authorId);
    }
  }
  if (authorIds.size>0) {
    const blockedIds=await findBlockedTargetIds(db,uid,[...authorIds]);
    for (const authorId of authorIds) {
      cache.blocks.set(`${Math.min(uid,authorId)}:${Math.max(uid,authorId)}`,blockedIds.has(authorId));
    }
  }
  // ブロック相手のノートだけの投稿は判定自体が要らないため除く。
  const engagedPostIds=[...engagedCandidates.entries()]
    .filter(([,authors])=>[...authors].some((authorId)=>
      !cache.blocks.get(`${Math.min(uid,authorId)}:${Math.max(uid,authorId)}`)))
    .map(([postId])=>postId);
  if (engagedPostIds.length>0 && typeof db.hasUserEngagedWithPosts==='function') {
    const engagedIds=await db.hasUserEngagedWithPosts(engagedPostIds,uid);
    for (const postId of engagedPostIds) {
      cache.engaged.set(`${postId}:${uid}`,engagedIds.has(postId));
    }
  }
  // 関連度判定に進み得る著者を控える。実際の一括取得は、サンプル判定の
  // 通過が3件目に達した時点で1回だけ行う。
  cache.relevanceAuthorIds ||= new Set();
  cache.relevanceViewerId = uid;
  for (const note of notes) {
    if (!note || !['limited','review'].includes(note.status)) continue;
    if (note.myRating!==null && note.myRating!==undefined) continue;
    const authorId=Number(note.userId);
    if (!Number.isSafeInteger(authorId) || authorId<=0 || authorId===uid) continue;
    if (cache.blocks.get(`${Math.min(uid,authorId)}:${Math.max(uid,authorId)}`)) continue;
    cache.relevanceAuthorIds.add(authorId);
  }
}

// 控えた著者全員分の関連度材料を1回で取り、著者ごとのキャッシュへ入れる。
// 失敗した場合は何も入れず、著者ごとの取得へ戻る。
async function loadRelevanceBulk(db,cache,userId) {
  if (!cache.relevanceBulkPromise) {
    const authorIds=[...(cache.relevanceAuthorIds||[])];
    cache.relevanceBulkPromise=(async()=>{
      const data=await db.getNoteRelevanceData(userId,authorIds);
      cache.shared ||= new Map();
      cache.follows ||= new Map();
      for (const authorId of authorIds) {
        const row=data.get(authorId);
        if (!row) continue;
        const common=Number(row.commonCount)||0;
        const union=(Number(row.userCount)||0)+(Number(row.authorCount)||0)-common;
        const sharedKey=`${Number(userId)}:${authorId}`;
        if (!cache.shared.has(sharedKey)) cache.shared.set(sharedKey,Promise.resolve({total:Number(row.sharedTotal)||0}));
        const followsKey=`common:${Number(userId)}:${authorId}`;
        if (!cache.follows.has(followsKey)) cache.follows.set(followsKey,Promise.resolve(union>0?common/union:0));
      }
    })().catch(()=>{ cache.relevanceBulkPromise=null; });
  }
  await cache.relevanceBulkPromise;
}

async function canRead(db,note,userId,post=null,cache=null) {
  const uid=Number(userId);
  if (!note || !Number.isSafeInteger(uid) || uid<=0) return false;
  if (cache) for (const key of ['users','viewable','blocks','engaged']) cache[key] ||= new Map();
  post ||= await db.getPostById(note.postId);
  if (!await cachedValue(cache?.users,uid,()=>db.getUserById(uid))) return false;
  if (!post) return false;
  const postId=Number(note.postId);
  const viewable=Number.isSafeInteger(postId)
    ? await cachedValue(cache?.viewable,`${postId}:${uid}`,()=>canViewPost(db,post,userId))
    : await canViewPost(db,post,userId);
  if (!viewable) return false;
  const authorId=Number(note.userId);
  const blocked=Number.isSafeInteger(authorId)
    ? await cachedValue(cache?.blocks,`${Math.min(uid,authorId)}:${Math.max(uid,authorId)}`,()=>hasBlockRelationship(db,userId,note.userId))
    : await hasBlockRelationship(db,userId,note.userId);
  if (blocked) return false;
  if (Number(note.userId)===Number(userId) || note.status==='public') return true;
  // 投稿の作者は、自分の投稿に付いた他人の非公開ノート（limited/review/rejected）を
  // 閲覧できない。公開済み（public）は上の行で通し、自分のノートも上の行で通る。
  if (postAuthorIdOf(post)===uid) return false;
  if (!['rejected','limited','review'].includes(note.status)) return false;
  const noteId=Number(note.id);
  const rated=cache?.ratings?.has(noteId)
    ? cache.ratings.get(noteId)
    : (await db.getRatingsSummary(note.id,userId)).myRating!==null;
  if (note.status==='rejected') return rated;
  if (rated) return true;
  const engaged=Number.isSafeInteger(postId)
    ? await cachedValue(cache?.engaged,`${postId}:${uid}`,()=>isUserEngagedWithPost(db,note.postId,uid))
    : await isUserEngagedWithPost(db,note.postId,uid);
  if (await computeNoteRelevance(db,note,uid,engaged,null,null,cache,post)) return true;
  // 通知の最低一人選択も、保存済みシードではなく現在の閲覧条件から再計算する。
  if (!engaged) return false;
  if(cache?.engagedFallback?.has(Number(note.id)))return cache.engagedFallback.get(Number(note.id)).has(uid);
  try {
    return (await selectEngagedCandidates(db,note,post)).some(candidate=>candidate.uid===uid);
  } catch (error) {
    // 選択キーが未設定なら候補を判定できないため、安全側（閲覧不可）に倒す。
    if (error.code==='NOTE_EVALUATION_KEY_MISSING') return false;
    throw error;
  }
}

async function computeNoteRelevance(db,note,userId,engaged=false,review=null,selectionKey=null,cache=null,post=null) {
  if (review == null) review = ['review','public'].includes(note.status);
  if (Number(userId)===Number(note.userId)) return false;
  // 投稿の作者は関連度に関係なく他人の非公開ノートを閲覧できない（canRead と同じ境界）。
  if (await resolvePostAuthorId(db,note,cache,post)===Number(userId)) return false;
  const profile=await cachedValue(cache?.profiles,Number(userId),()=>db.getReputationProfile(userId));
  const coverage=policy.trust[trustRank(profile,policy)].noteVisibility;
  const baseRate=engaged?(review?policy.notes.reviewEngagedRate:policy.notes.engagedRate):(review?policy.notes.reviewIncidentalRate:policy.notes.incidentalRate);
  const rate=baseRate+(1-baseRate)*coverage;
  if (!selectionKey) selectionKey=await cachedValue(cache?.selectionKeys,Number(userId),async()=>(await db.getNoteSelectionKeys([userId]))[userId]);
  if (!selectionKey || sample(note,userId,selectionKey)>=rate) return false;
  const limit=review?policy.notes.reviewRelevanceLimit:policy.notes.relevanceLimit;
  const maxRelevance=1+sharedGroupRelevance;
  const authorId=Number(note.userId);
  // 通過が少ない間は著者ごとの取得の方が軽いため、3件目から一括へ切り替える。
  if (cache) cache.relevanceSamplePasses=(cache.relevanceSamplePasses||0)+1;
  if (cache?.relevanceAuthorIds?.has(authorId)
    && cache.relevanceAuthorIds.size>=2
    && cache.relevanceSamplePasses>=3
    && Number(cache.relevanceViewerId)===Number(userId)
    && typeof db.getNoteRelevanceData==='function') {
    await loadRelevanceBulk(db,cache,userId);
  }
  const [shared,commonScore]=await Promise.all([
    cachedValue(cache?.shared,`${Number(userId)}:${authorId}`,()=>db.getSharedGroupMembership(userId,authorId)),
    cachedValue(cache?.follows,`common:${Number(userId)}:${authorId}`,()=>commonFollowScore(db,userId,authorId)),
  ]);
  const score=commonScore+(shared.total>0?sharedGroupRelevance:0);
  return score<=limit+(maxRelevance-limit)*coverage;
}

const selected = computeNoteRelevance;

async function selectEngagedCandidates(db,note,post) {
  const postAuthor=Number(post.userId ?? post.user_id);
  const review=note.status==='review';
  const rate=review?policy.notes.reviewEngagedRate:policy.notes.engagedRate;
  const relevanceLimit=review?policy.notes.reviewRelevanceLimit:policy.notes.relevanceLimit;
  const candidateKey=process.env.NOTE_EVALUATION_HMAC_SECRET;
  if (typeof candidateKey!=='string'||Buffer.byteLength(candidateKey)<32) {
    const error=new Error('NOTE_EVALUATION_HMAC_SECRET は32バイト以上で設定してください');error.code='NOTE_EVALUATION_KEY_MISSING';throw error;
  }
  const selectionKey=crypto.createHmac('sha256',candidateKey).update('nyaitter:community-note-distribution-candidates:v1').digest();
  const excluded=[postAuthor,Number(note.userId)];
  let ids=[];
  if (typeof db.listEngagedUsersByPostPage==='function') {
    let afterUserId=0;
    while (true) {
      const page=await db.listEngagedUsersByPostPage(note.postId,{afterUserId,limit:500});
      if (!Array.isArray(page)||page.length===0) break;
      const eligible=page.map(Number).filter(id=>id!==postAuthor&&id!==Number(note.userId));
      const pageSample=noteEvaluation.sampleNoteCandidates({candidateIds:eligible,excludedIds:excluded,limit:policy.notes.maxCandidates,selectionKey,noteKey:`note:${Number(note.id)}:engaged-distribution`});
      ids=noteEvaluation.sampleNoteCandidates({candidateIds:[...ids,...pageSample],excludedIds:excluded,limit:policy.notes.maxCandidates,selectionKey,noteKey:`note:${Number(note.id)}:engaged-distribution`});
      afterUserId=Number(page[page.length-1]);
      if (page.length<500) break;
    }
  } else if (typeof db.listEngagedUsersByPost==='function') {
    const all=(await db.listEngagedUsersByPost(note.postId)).map(Number).filter(id=>id!==postAuthor&&id!==Number(note.userId));
    ids=noteEvaluation.sampleNoteCandidates({candidateIds:all,excludedIds:excluded,limit:policy.notes.maxCandidates,selectionKey,noteKey:`note:${Number(note.id)}:engaged-distribution`});
  }
  const keys=await db.getNoteSelectionKeys(ids);
  const candidates=[];
  const pageSize=100;
  for(let offset=0;offset<ids.length;offset+=pageSize){
    const batch=ids.slice(offset,offset+pageSize);
    const context=typeof db.getNoteRelevanceContext==='function'?await db.getNoteRelevanceContext([...batch,postAuthor],Number(note.userId)):null;
    const usersById=new Map((context?.users||[]).map(user=>[Number(user.id),user]));
    const postAuthorUser=usersById.get(postAuthor);
    const simplePublicPost=!post.groupId&&!post.group_id&&!post.lock&&!post.scheduledAt&&!post.scheduled_at&&!postAuthorUser?.settings?.lock;
    for (const uid of batch) {
      const user=usersById.get(uid);
      let viewable=false,blockedFromNoteAuthor=false,rel;
      if(context&&user){
        blockedFromNoteAuthor=blocksUser(user,note.userId)||blocksUser(usersById.get(Number(note.userId)),uid);
        if(simplePublicPost)viewable=!blocksUser(user,postAuthor)&&!blocksUser(postAuthorUser,uid);
        else viewable=await canViewPost(db,post,uid);
        rel=batchRelevance(uid,Number(note.userId),context);
      }else{
        viewable=await canViewPost(db,post,uid);
        blockedFromNoteAuthor=await hasBlockRelationship(db,uid,note.userId);
        rel=await relevance(db,uid,note.userId);
      }
      if (!user && context || !viewable || blockedFromNoteAuthor) continue;
      const selectionKey=keys[uid];if(!selectionKey)continue;
      const sampleScore=sample(note,uid,selectionKey);
      candidates.push({uid,selectionKey,sampleScore,rel,pass:sampleScore<rate&&rel<=relevanceLimit});
    }
  }
  // 候補が1人でもいる場合、0人配布にならないように安定選択で少なくとも1人を選ぶ。
  // ただしフォールバックでも関連度上限は尊重し、上限内の候補がいなければ配布しない。
  let chosen=candidates.filter(c=>c.pass);
  if (chosen.length===0) {
    const withinLimit=candidates.filter(c=>c.rel<=relevanceLimit)
      .sort((a,b)=>a.rel-b.rel || a.sampleScore-b.sampleScore || a.uid-b.uid);
    chosen=withinLimit.slice(0,1);
  } else {
    // deterministic stable ordering
    chosen=chosen.sort((a,b)=>a.sampleScore-b.sampleScore || a.rel-b.rel || a.uid-b.uid);
    const k=Math.max(1,Math.ceil(candidates.length*rate));
    chosen=chosen.slice(0,k);
  }
  return chosen;
}

async function captureVoteRelations(db,note,userId,post) {
  const initialReview=await db.getNoteReviewData(note.id);
  if (!initialReview) throw new Error('投票状態が取得できません');
  const postAuthorId=Number(post.userId ?? post.user_id);
  const user=Number(userId);
  const evidence=await db.getNoteVoteEvidence(note.id);
  if (!evidence || evidence.version!==initialReview.version) { const error=new Error('投票状態が同時に変更されました');error.code='NOTE_VOTE_CONFLICT';throw error; }
  const admissions=evidence.admissions.map(row=>({
    userId:Number(row.userId ?? row.user_id), revision:Number(row.revision), admittedAt:row.admittedAt ?? row.admitted_at, legacy:Boolean(row.legacy),
    relationManifest:row.relationManifest ?? row.relation_manifest ?? null,
  }));
  const own=admissions.filter(row=>row.userId===user&&!row.legacy).sort((a,b)=>b.revision-a.revision)[0];
  const previousManifest=admissions.filter(row=>row.relationManifest).sort((a,b)=>(b.relationManifest.coveredUserIds?.length||0)-(a.relationManifest.coveredUserIds?.length||0)||String(b.admittedAt||'').localeCompare(String(a.admittedAt||'')))[0]?.relationManifest;
  if (own?.relationManifest&&previousManifest) return {ratingVersion:initialReview.version,relationManifest:previousManifest};

  const previousUsers=[...new Set(admissions.filter(row=>!row.legacy&&row.relationManifest).map(row=>row.userId))];
  const covered=new Set([Number(note.userId),postAuthorId,...previousUsers,user]);
  const ids=[...covered].sort((a,b)=>a-b);
  const context=await reputation.independenceContext(db,ids);
  if (ids.some(id=>!context.byId.has(id))) throw new Error('関係情報の完全性を確認できません');
  const edges=new Map();
  for (const [a,b] of previousManifest?.edges || []) edges.set(`${Math.min(a,b)}:${Math.max(a,b)}`,[Math.min(a,b),Math.max(a,b)]);
  const isNewUser=!previousManifest || !previousManifest.coveredUserIds.includes(user);
  if (isNewUser) {
    for (const other of ids) {
      if (other===user) continue;
      const first=context.byId.get(user),second=context.byId.get(other);
      const related=context.edges.has(`${user}:${other}`)||context.edges.has(`${other}:${user}`)
        ||(first.block||[]).map(Number).includes(other)||(second.block||[]).map(Number).includes(user);
      if (related) edges.set(`${Math.min(user,other)}:${Math.max(user,other)}`,[Math.min(user,other),Math.max(user,other)]);
    }
  }
  const normalizedEdges=[...edges.values()].sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
  const version=crypto.createHash('sha256').update(JSON.stringify([Number(note.id),ids,normalizedEdges])).digest('hex');
  const finalReview=await db.getNoteReviewData(note.id);
  if (!finalReview || finalReview.version!==initialReview.version) {
    const error=new Error('投票状態が同時に変更されました');error.code='NOTE_VOTE_CONFLICT';throw error;
  }
  return {ratingVersion:initialReview.version,relationManifest:{basis:'admission-evidence',complete:true,version,evidenceRef:`note:${Number(note.id)}:relations:${version}`,coveredUserIds:ids,edges:normalizedEdges}};
}

function evidenceError(message) {
  const error=new Error(message);error.code='NOTE_VOTE_EVIDENCE_INCOMPLETE';return error;
}

function noteEvaluationKey() {
  const secret=process.env.NOTE_EVALUATION_HMAC_SECRET;
  if (typeof secret!=='string'||Buffer.byteLength(secret)<32) {
    const error=new Error('NOTE_EVALUATION_HMAC_SECRET は32バイト以上で設定してください');error.code='NOTE_EVALUATION_KEY_MISSING';throw error;
  }
  return crypto.createHmac('sha256',secret).update('nyaitter:community-note-independent-voters:v1').digest();
}

async function summarizeNoteEvidence(db,note,post) {
  const data=await db.getNoteVoteEvidence(note.id);
  if (!data || !Number.isSafeInteger(data.version) || !Array.isArray(data.ratings) || !Array.isArray(data.admissions)) throw evidenceError('投票証跡を一括取得できません');
  if (!data.ratings.length) {
    // 票が0件でも過去の reputation イベントを巻き戻せるよう、空の集計として扱う。
    return {data,summary:{count:0,helpfulCount:0,ratio:0,weightedRatio:0,selectedUserIds:[]},snapshot:{votes:[]},empty:true};
  }
  if (data.ratings.length>policy.notes.maxRatings) throw evidenceError('受付票数が設定上限を超えています');
  const noteAuthorId=Number(note.userId),postAuthorId=Number(post.userId ?? post.user_id);
  const latestAdmissions=new Map();
  for (const row of data.admissions) {
    const userId=Number(row.userId ?? row.user_id),revision=Number(row.revision);
    if (!Number.isSafeInteger(userId)||!Number.isSafeInteger(revision)||revision<1) throw evidenceError('受付証跡の改訂番号が不正です');
    const previous=latestAdmissions.get(userId);
    if (!previous||revision>previous.revision) latestAdmissions.set(userId,{...row,userId,revision});
    else if (revision===previous.revision) throw evidenceError('受付証跡の改訂番号が重複しています');
  }
  const ratings=[...data.ratings].sort((a,b)=>Number(a.userId)-Number(b.userId));
  const admissions=[];
  for (const row of ratings) {
    const userId=Number(row.userId),admission=latestAdmissions.get(userId);
    if (!admission||admission.legacy||admission.authorized!==true||!admission.evidenceRef
      || Number(row.revision)!==admission.revision||row.castAt!==admission.admittedAt
      || Number(row.weight)!==Number(admission.weight)) throw evidenceError('legacy票または不足・不一致の受付証跡があります');
    admissions.push({userId,noteId:Number(note.id),revision:admission.revision,authorized:true,admittedAt:admission.admittedAt,evidenceRef:admission.evidenceRef});
  }
  const coveredIds=[...ratings.map(row=>Number(row.userId)),noteAuthorId,postAuthorId];
  const relationRows=data.admissions.map(row=>({manifest:row.relationManifest ?? row.relation_manifest,admittedAt:row.admittedAt ?? row.admitted_at})).filter(row=>row.manifest)
    .sort((a,b)=>(b.manifest.coveredUserIds?.length||0)-(a.manifest.coveredUserIds?.length||0)||String(b.admittedAt||'').localeCompare(String(a.admittedAt||'')));
  const relations=relationRows[0]?.manifest;
  if (!relations||relations.basis!=='admission-evidence'||relations.complete!==true||!Array.isArray(relations.coveredUserIds)
    || coveredIds.some(id=>!relations.coveredUserIds.includes(id))) throw evidenceError('関係manifestのcoverageが現行票を網羅していません');
  const sourceVersion=crypto.createHash('sha256').update(JSON.stringify([data.version,relations.version,admissions.map(row=>[row.userId,row.revision,row.evidenceRef])])).digest('hex');
  let snapshot,summary;
  try {
    snapshot=noteEvaluation.createVoteSnapshot({noteId:Number(note.id),noteAuthorId,postAuthorId,ratingVersion:data.version,sourceVersion,capturedAt:new Date().toISOString(),
      ratings:ratings.map(row=>({userId:Number(row.userId),helpful:row.helpful,weight:Number(row.weight),revision:Number(row.revision),castAt:row.castAt})),
      admissions,relations,revocations:[]});
    summary=noteEvaluation.summarizeIndependentVotes(snapshot,{selectionKey:noteEvaluationKey(),noteKey:`note:${Number(note.id)}`,maxWeight:policy.notes.maxWeight});
  } catch (error) {
    if (error.code==='NOTE_EVALUATION_KEY_MISSING') throw error;
    throw evidenceError('受付証跡snapshotの検証に失敗しました');
  }
  return {data,summary,snapshot};
}

// claim は通知作成の直前に取得する。作成に失敗したら claim を解放し、次回の評価で再送できるようにする。
// 解放はアダプタが release 系メソッドを持つ場合に限られるため、無い場合は失敗をログに残す。
async function notifyWithClaim(db,{claim,release,payload}) {
  if (!await claim()) return false;
  try {
    await createNotificationIfAllowed(db,payload);
    return true;
  } catch (error) {
    console.error('[notes] notification failed:',error.message);
    if (release) {
      try { await release(); } catch (releaseError) { console.error('[notes] notification claim release failed:',releaseError.message); }
    }
    return false;
  }
}

async function distributeEngaged(db,note) {
  const post=await db.getPostById(note.postId); if (!post) return;
  const review=note.status==='review';
  const candidates=await selectEngagedCandidates(db,note,post);
  const existingRows=typeof db.getNoteDistributionStates==='function'
    ? await db.getNoteDistributionStates(note.id,candidates.map(candidate=>candidate.uid))
    : await db.listNoteDistributionsByNote(note.id);
  const existing=new Set(existingRows.map(row=>Number(row.userId??row.user_id)));
  const fresh=candidates.filter(candidate=>!existing.has(candidate.uid));
  const distributions=fresh.map(candidate=>({noteId:Number(note.id),userId:candidate.uid,tier:review?2:1,notified:false}));
  await writeDistributions(db,distributions);
  return candidates;
}

// タイムライン表示のたびに呼ばれる配布では、対象投稿のノート有無を毎回
// DBへ問い合わせると表示回数に比例した往復になる。投稿単位で短時間だけ
// 結果を保持し、未確認の投稿だけを問い合わせる。ノートの作成・評価・
// 削除では該当投稿分を即座に捨てるため、保持が配布を遅らせるのは
// 他経路で変わった場合の TTL 内に限られる。
const TIMELINE_NOTE_CACHE_TTL_MS=60*1000;
const TIMELINE_NOTE_CACHE_MAX=5000;
const timelineNoteCache=new Map();
// 配布されなかったノートは、同じ閲覧者のタイムライン取得のたびに
// 可視性・ブロック・関与・関連度を判定し直すことになる。判定材料は
// 短時間では大きく変わらないため、同じ組み合わせの再判定を間引く。
// ノートの作成・評価・削除では該当投稿分を捨てるため、遅れは
// 判定材料が変わってから最大でこの時間に限られる。
const DISTRIBUTION_RECHECK_TTL_MS=60*1000;
const DISTRIBUTION_RECHECK_MAX=20000;
const distributionRecheckUntil=new Map();

function invalidateTimelineNoteCache(postId) {
  const id=Number(postId);
  if (!Number.isSafeInteger(id) || id<=0) return;
  timelineNoteCache.delete(id);
  for (const [key,entry] of distributionRecheckUntil) {
    if (entry.postId===id) distributionRecheckUntil.delete(key);
  }
}

async function listNotesForPostsCached(db,postIds) {
  const now=Date.now();
  const notes=[];
  const uncachedIds=[];
  for (const postId of [...new Set(postIds)]) {
    const entry=timelineNoteCache.get(postId);
    if (entry && entry.expiresAt>now) notes.push(...entry.notes);
    else uncachedIds.push(postId);
  }
  if (uncachedIds.length===0) return notes;
  const fetched=await db.listNotesForPosts(uncachedIds);
  const byPostId=new Map(uncachedIds.map(postId=>[postId,[]]));
  for (const note of fetched||[]) {
    const postId=Number(note?.postId ?? note?.post_id);
    if (byPostId.has(postId)) byPostId.get(postId).push(note);
  }
  for (const [postId,postNotes] of byPostId) {
    if (timelineNoteCache.size>=TIMELINE_NOTE_CACHE_MAX) {
      const oldestKey=timelineNoteCache.keys().next().value;
      if (oldestKey!==undefined) timelineNoteCache.delete(oldestKey);
    }
    timelineNoteCache.set(postId,{notes:postNotes,expiresAt:now+TIMELINE_NOTE_CACHE_TTL_MS});
    notes.push(...postNotes);
  }
  return notes;
}

// 配布はタイムライン応答の内容に影響しない副作用だけを持つため、応答を待たせず裏で進める。
function distributeTimelineInBackground(db,postIds,userId) {
  void distributeTimeline(db,postIds,userId).catch((error) => {
    console.warn('[community-notes] timeline distribution failed:', error.message);
  });
}

async function distributeTimeline(db,postIdsOrPosts,userId) {
  if (!userId || !postIdsOrPosts.length) return;
  const providedPosts=(postIdsOrPosts || []).filter(p=>p && typeof p==='object');
  const hasProvidedPosts=providedPosts.length>0 && providedPosts.length===postIdsOrPosts.length;
  const postIds=hasProvidedPosts ? providedPosts.map(p=>Number(p.id)) : postIdsOrPosts;
  const notes=await listNotesForPostsCached(db,postIds.slice(0,100).map(Number).filter(id=>Number.isSafeInteger(id)&&id>0));
  if (!notes.length) return;
  const noteIdsForExisting=notes.map(n=>Number(n.id)).filter(Number.isSafeInteger);
  const bulkExisting=typeof db.listNoteDistributionsByUserForNotes==='function';
  const existing=new Set(bulkExisting
    ? (await db.listNoteDistributionsByUserForNotes(userId,noteIdsForExisting)).map(row=>Number(row.noteId??row.note_id))
    : (typeof db.listNoteDistributionsByUser==='function'
      ? (await db.listNoteDistributionsByUser(userId)).map(row=>Number(row.noteId??row.note_id))
      : []));
  const recheckNow=Date.now();
  const targetNotes=[];
  for (const note of notes) {
    if (!['limited','review'].includes(note.status) || Number(note.userId)===Number(userId)) continue;
    if (existing.has(Number(note.id))) continue;
    const recheckKey=`${Number(userId)}:${Number(note.id)}`;
    const recheckEntry=distributionRecheckUntil.get(recheckKey);
    if (recheckEntry && recheckEntry.until>recheckNow) continue;
    if (distributionRecheckUntil.size>=DISTRIBUTION_RECHECK_MAX) {
      const oldestKey=distributionRecheckUntil.keys().next().value;
      if (oldestKey!==undefined) distributionRecheckUntil.delete(oldestKey);
    }
    distributionRecheckUntil.set(recheckKey,{until:recheckNow+DISTRIBUTION_RECHECK_TTL_MS,postId:Number(note.postId)});
    targetNotes.push(note);
  }
  if (!targetNotes.length) return;
  const key=(await db.getNoteSelectionKeys([userId]))[userId];
  const posts=hasProvidedPosts
    ? new Map(providedPosts.map(p=>[Number(p.id),p]))
    : new Map((await db.getPostsByIds(postIds)).map(p=>[Number(p.id),p]));
  const engaged=new Map();
  const relevanceCache={
    profiles:new Map(),follows:new Map(),shared:new Map(),
    relevanceAuthorIds:new Set(targetNotes.map(note=>Number(note.userId)).filter(id=>Number.isSafeInteger(id)&&id>0)),
    relevanceViewerId:Number(userId),
  };
  const additions=[];
  const distribute=async()=>{
    const rows=additions.splice(0,additions.length);
    await writeDistributions(db,rows);
  };
  const viewableByPostId=new Map();
  const blockedByAuthorId=new Map();
  for (const note of targetNotes) {
    const post=posts.get(Number(note.postId));
    if (!post) continue;
    if (!viewableByPostId.has(Number(note.postId))) viewableByPostId.set(Number(note.postId),await canViewPost(db,post,userId));
    if (!viewableByPostId.get(Number(note.postId))) continue;
    if (!blockedByAuthorId.has(Number(note.userId))) blockedByAuthorId.set(Number(note.userId),await hasBlockRelationship(db,userId,note.userId));
    if (blockedByAuthorId.get(Number(note.userId))) continue;
    if (!bulkExisting && await db.getNoteDistribution(note.id,userId)) continue;
    if (!engaged.has(note.postId)) engaged.set(note.postId,await isUserEngagedWithPost(db,note.postId,userId));
    const isEngaged=engaged.get(note.postId);
    if (Number(post.userId ?? post.user_id)===Number(userId)) continue;
    if (await computeNoteRelevance(db,note,userId,isEngaged,note.status==='review',key,relevanceCache,post)) {
      additions.push({noteId:Number(note.id),userId:Number(userId),tier:isEngaged?1:0,notified:false});existing.add(Number(note.id));
      if(additions.length>=500)await distribute();
    }
  }
  await distribute();
}

async function evaluate(noteId,db,audit=null) {
  return serialized(db,`note:${noteId}`,async()=>{
    for (let attempt=0;attempt<3;attempt++) {
      const note=await db.getNote(noteId); if (!note) return null;
      const post=await db.getPostById(note.postId); if (!post) return null;
      const postAuthor=Number(post.userId ?? post.user_id);
      // 証跡集計・配布集計・信頼プロフィールは互いに独立しているため並行に読む。
      // 失敗した場合は従来の順序で投げ直し、エラーが変わらないようにする。
      const reads=await Promise.allSettled([
        summarizeNoteEvidence(db,note,post),
        typeof db.getNoteDistributionSummaryByNote==='function'
          ? db.getNoteDistributionSummaryByNote(noteId)
          : db.listNoteDistributionsByNote(noteId).then(rows=>({ count:rows.length, userIds:[] })),
        db.getReputationProfile(note.userId,{excludeScope:`note:${note.id}`}),
        db.getTrustBasisProfile(note.userId,{excludeScope:`note:${note.id}`}),
      ]);
      for (const read of reads) if (read.status==='rejected') throw read.reason;
      const [{data,summary,snapshot,empty=false},distSummary,profile,basis]=reads.map(read=>read.value);
      const count=summary.count,helpful=summary.helpfulCount,ratio=summary.ratio,weighted=summary.weightedRatio;
      const voters=new Set(summary.selectedUserIds);
      const votes=snapshot.votes.filter(vote=>voters.has(vote.userId));
      const histories=count>=Math.min(policy.notes.minPublicSample,policy.notes.minReviewVotes,policy.notes.minLaterVotes)
        ? await db.getNoteConsensusHistories({noteId:Number(note.id),postId:Number(note.postId),before:note.createdAt,userIds:summary.selectedUserIds})
        : [];
      const consensus=analyzeConsensus(votes,histories,policy.notes.maxWeight,[note.userId,postAuthor]);
      const distCount=Number(distSummary.count ?? (distSummary.userIds||[]).length ?? 0);
      const quorum=Math.max(policy.notes.minReviewVotes,Math.ceil(distCount*policy.notes.quorumRate));
      const basisRank=trustRank({...profile,trust:basis.trust},policy);
      const publicRatio=policy.notes.publicRatio-policy.trust[basisRank].publicRatioReduction;
      let status='limited';
      // 公開は割合優先の仕様に基づき、quorum ではなく minPublicSample を最低標本とする意図的な非対称（却下・審査は quorum 必須）。
      if (consensus.overall.negative && count>=quorum && (1-ratio)>=policy.notes.rejectRatio && (1-weighted)>=policy.notes.rejectRatio) status='rejected';
      else if (consensus.overall.positive && count>=policy.notes.minPublicSample && ratio>=publicRatio && weighted>=publicRatio) status='public';
      else if (count>=quorum && ratio>=policy.notes.reviewRatio && weighted>=policy.notes.reviewRatio) status='review';
      else if (note.status==='review' || note.status==='public') status='review';
      // 票が全て消えた場合は根拠がないため、公開・審査の状態を保持しない。
      if (empty) status='limited';
      const day=new Date(note.createdAt).toISOString().slice(0,10);
      const events=[];
      if (status==='public') events.push(event('writer',note.userId,'trust',2+policy.trust[basisRank].publicBonus,1,day,{independentWriter:consensus.overall.positive && count>=policy.notes.minPublicSample && ratio>=policy.notes.publicRatio && weighted>=policy.notes.publicRatio}));
      if (status==='rejected') {
        events.push(event('writer',note.userId,'trust',-2,0,day));
        events.push(event('rejected',note.userId,'trust',policy.penalties.rejectedNote,0,day));
      }
      const reviewerGroups=[];
      for (const rating of votes) {
        const uid=Number(rating.userId);
        const later=consensus.laterByUser.get(uid);
        if (!later || later.count<policy.notes.minLaterVotes) continue;
        const agreement=later.weightedRatio;
        const positive=later.positive&&agreement>=policy.notes.laterRatio;
        const negative=later.negative&&(1-agreement)>=policy.notes.laterRatio;
        if (!positive&&!negative) continue;
        const correct=Boolean(rating.helpful)===positive;
        const ratingDay=new Date(rating.castAt).toISOString().slice(0,10);
        reviewerGroups.push({userId:uid,authorId:Number(note.userId),day:ratingDay});
        events.push(event(`reviewer:${uid}`,uid,'trust',correct?1:-1,correct?1:0,ratingDay,{authorId:Number(note.userId),noteId:Number(note.id),day:ratingDay,ratedAt:rating.castAt,wd:Math.round((0.25+0.75*Math.abs(2*agreement-1))*10000)/10000}));
      }
      const priorGroups=trustFactors.supportsTrustV2(db) && typeof db.listReviewerOutcomeGroupsForNote==='function'
        ? await db.listReviewerOutcomeGroupsForNote(Number(noteId)).catch(() => []) : [];
      let applied;
      try {
        applied=await db.replaceReputationEvents(`note:${noteId}`,events,{noteId:Number(noteId),version:data.version,status,stage:status==='public'?3:status==='review'?2:1,penalty:policy.notes.penalty});
      } catch (error) {
        if (audit) await require('./ModLogService').record(db,'admin',audit.adminId,'note_re_evaluate','note',noteId,'failure');
        throw error;
      }
      if (!applied) continue;
      if (audit) await require('./ModLogService').record(db,'admin',audit.adminId,'note_re_evaluate','note',noteId,'success');
      for (const uid of new Set([note.userId,...events.map(e=>e.userId)])) await reputation.refreshStoredRank(db,uid);
      await trustFactors.shadowNoteEvaluation(db,{note,status,basisRank,count,ratio,weighted,reviewerGroups,priorGroups});
      // 評価の確定後は配布・通知の失敗を評価自体の失敗にしない。
      if (status==='public') {
        const ids=[...new Set(snapshot.votes.map(r=>Number(r.userId)))];
        const existing=new Set((distSummary.userIds||[]).map(Number));
        const rows=ids.filter(uid=>!existing.has(uid)).map(uid=>({noteId:Number(noteId),userId:uid,tier:0,notified:false}));
        try { await writeDistributions(db,rows); } catch (error) { console.error('[notes] public distribution failed:',error.message); }
      }
      if (status==='review' && note.status!=='review') {
        try { await distributeEngaged(db,{...note,status}); } catch (error) { console.error('[notes] distribution failed:',error.message); }
      }
      if (status==='rejected') {
        // 理由の集計は claim の前に行い、集計の失敗で claim だけが消費されないようにする。
        // 集計対象は独立集合に揃える（アダプタ側が第2引数に対応する場合に有効）。
        let reasons=null;
        try { reasons=await db.listNoteNegativeReasons(note.id,summary.selectedUserIds); }
        catch (error) { console.error('[notes] negative reasons failed:',error.message); }
        if (reasons) {
          const reasonList=Array.isArray(reasons)?reasons:[];
          await notifyWithClaim(db,{
            claim:()=>db.claimReputationNotice(`note-rejected:${note.id}`),
            release:typeof db.releaseReputationNotice==='function'?()=>db.releaseReputationNotice(`note-rejected:${note.id}`):null,
            payload:{userId:note.userId,type:'note_rate',fromUserId:null,postId:note.postId,message:`ノートは独立した評価により却下されました。${reasonList.length?`主な理由: ${reasonList.join('・')}`:'評価理由の指定はありません。'}`},
          });
        }
      }
      await reputation.syncPostTrust(db,note.postId);
      invalidateTimelineNoteCache(note.postId);
      require('../utils/serialize').invalidateImmutablePostCache(note.postId);
      require('../utils/TimelineCacheManager').clear();
      return await db.getNote(noteId);
    }
    throw new Error('評価が同時に変更されました。再度お試しください');
  });
}

async function deleteNote(db,note,{retract=false,adminId=null}={}) {
  const day=new Date(note.createdAt).toISOString().slice(0,10);
  const retained=note.status==='rejected' && !retract?[event('writer',note.userId,'trust',-2,0,day),event('rejected',note.userId,'trust',policy.penalties.rejectedNote,0,day)]:[];
  const priorGroups=trustFactors.supportsTrustV2(db) && typeof db.listReviewerOutcomeGroupsForNote==='function'
    ? await db.listReviewerOutcomeGroupsForNote(Number(note.id)).catch(() => []) : [];
  let removed=false;
  for (let attempt=0;attempt<3;attempt++) {
    const data=await db.getNoteReviewData(note.id);if (!data) {
      if (adminId != null) await require('./ModLogService').record(db,'admin',adminId,'delete_note','note',note.id,'skipped');
      return false;
    }
    let applied;
    try {
      applied=await db.replaceReputationEvents(`note:${note.id}`,retained,{noteId:Number(note.id),version:data.version,status:'deleted',stage:1,penalty:policy.notes.penalty});
    } catch (error) {
      if (adminId != null) await require('./ModLogService').record(db,'admin',adminId,'delete_note','note',note.id,'failure');
      throw error;
    }
    if (applied) {removed=true;break;}
  }
  if (!removed) {
    if (adminId != null) await require('./ModLogService').record(db,'admin',adminId,'delete_note','note',note.id,'failure');
    throw new Error('評価が同時に変更されました。再度お試しください');
  }
  if (adminId != null) await require('./ModLogService').record(db,'admin',adminId,'delete_note','note',note.id,'success');
  await reputation.refreshStoredRank(db,note.userId);
  await trustFactors.shadowNoteDeleted(db,{note,retainedRejected:note.status==='rejected' && !retract,priorGroups});
  await db.deleteNoteDistribution(note.id);
  await reputation.syncPostTrust(db,note.postId);
  invalidateTimelineNoteCache(note.postId);
  require('../utils/serialize').invalidateImmutablePostCache(note.postId);
  require('../utils/TimelineCacheManager').clear();
  return true;
}

function publicNote(note) {
  if (!note) return note;
  const {distributionKey,...value}=note;
  return value;
}

async function attachPublishedNotes(db, posts) {
  const attachments = posts.filter(post => !post.scheduled_at).map(post => ({
    post,
    notes: (post.community_notes || []).filter(note => note.status === 'public').slice(0, 3),
  }));
  const authorIds = [...new Set(attachments.flatMap(({ notes }) => notes.map(note => Number(note.userId))))];
  const authors = authorIds.length ? await db.getUsersByIds(authorIds) : [];
  await attachDisplayRanks(db, authors);
  const byAuthor = new Map(authors.filter(Boolean).map(author => [Number(author.id), author]));
  for (const { post, notes } of attachments) {
    post.published_community_notes = notes.filter(note => byAuthor.has(Number(note.userId)))
      .map(note => ({ ...note, author_display_ranks: publicDisplayRanks(byAuthor.get(Number(note.userId))) }));
  }
}

module.exports={attachPublishedNotes,sample,relevance,canRead,createReadCache,primeReadCache,selected,computeNoteRelevance,captureVoteRelations,summarizeNoteEvidence,selectEngagedCandidates,distributeEngaged,distributeTimeline,distributeTimelineInBackground,invalidateTimelineNoteCache,evaluate,deleteNote,publicNote};
