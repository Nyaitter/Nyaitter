'use strict';

const config = require('../config');
const { trustRank } = require('../utils/reputationPolicy');
const { v2ReadEnabled, v2ProfileFromState } = require('../adapters/database/trustV2');
const { canViewPost, canViewPostWithContext, isPrivatePost } = require('../utils/postVisibility');
const { identityIdsOf } = require('../utils/blockRelationship');
const { normalizeBlockList } = require('../utils/blockList');
const { isImposter, getImposterMetadata } = require('./ImposterService');
const policy = config.reputation;
const trustFactors = require('./TrustFactorService');
const locks = new WeakMap();

async function serialized(db,key,run) {
  let map=locks.get(db); if (!map) { map=new Map(); locks.set(db,map); }
  const previous=map.get(key) || Promise.resolve();
  const task=previous.catch(()=>{}).then(run); map.set(key,task);
  try { return await task; } finally { if (map.get(key)===task) map.delete(key); }
}

// スコープのイベントが前回と同じなら置換のトランザクション自体を省く。
const SCOPE_SIGNATURE_MAX=5000;
const scopeSignatures=new WeakMap();
function scopeSignatureMap(db){
  let map=scopeSignatures.get(db);
  if(!map){ map=new Map(); scopeSignatures.set(db,map); }
  return map;
}
function reputationEventsSignature(events){
  return JSON.stringify((events||[]).map(e=>[
    e.key,Number(e.userId),e.dimension,Number(e.amount),Number(e.successes||0),e.day,
    e.cap===null||e.cap===undefined?null:Number(e.cap),JSON.stringify(e.metadata||{}),
  ]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
}
async function replaceScopeEvents(db,scope,events){
  const map=scopeSignatureMap(db);
  const signature=reputationEventsSignature(events);
  if(map.get(scope)===signature) return false;
  await db.replaceReputationEvents(scope,events);
  if(map.size>=SCOPE_SIGNATURE_MAX && !map.has(scope)){
    const oldest=map.keys().next().value;
    if(oldest!==undefined) map.delete(oldest);
  }
  map.set(scope,signature);
  return true;
}
function forgetScopeSignatures(db,postId){
  const map=scopeSignatures.get(db);
  if(!map) return;
  map.delete(`post-trust:${postId}`);
  map.delete(`post-trust-penalty:${postId}`);
}

// 同じ投稿への連続した反応をまとめ、短い窓のうちに1回だけ計算する。
const POST_TRUST_DEBOUNCE_MS=2500;
const postTrustSchedulers=new WeakMap();
function postTrustScheduler(db){
  let state=postTrustSchedulers.get(db);
  if(!state){ state={timers:new Map(),running:new Set()}; postTrustSchedulers.set(db,state); }
  return state;
}
function cancelPendingPostTrust(db,postId){
  const state=postTrustSchedulers.get(db);
  const key=String(postId);
  const timer=state?.timers.get(key);
  if(!timer) return false;
  clearTimeout(timer);
  state.timers.delete(key);
  return true;
}
function trackPostTrustRun(db,promise){
  const state=postTrustScheduler(db);
  state.running.add(promise);
  return promise.finally(()=>state.running.delete(promise));
}

function event(key,userId,dimension,amount,successes=0,day=new Date().toISOString().slice(0,10),metadata={}) {
  return {key,userId:Number(userId),dimension,amount,successes,day,cap:policy.dailyCaps[dimension],metadata};
}

// 認証済みリクエストのたびに走る実効ポリシー解決を、プロセス内で短く
// キャッシュする。信頼ランクの反映は最大でこの TTL 分遅れるが、ランクは
// 日単位の集計で動くため利用者への影響は小さい。自プロセスで信頼イベントを
// 書き換えた場合は invalidateEffectivePolicy で即時に落とす。
const EFFECTIVE_POLICY_TTL_MS = 30000;
const EFFECTIVE_POLICY_CACHE_MAX = 2000;
const EFFECTIVE_POLICY_EVICT_BATCH = 200;
const effectivePolicyCaches = new WeakMap();

function storeEffectivePolicyEntry(cache, key, entry) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, entry);
  if (cache.size > EFFECTIVE_POLICY_CACHE_MAX) {
    // 上限を超えたら古い順（Map の挿入順）に一部だけ追い出し、全消しでの
    // ヒット率急落と DB 読みの集中を避ける。
    for (const oldest of cache.keys()) {
      if (cache.size <= EFFECTIVE_POLICY_CACHE_MAX - EFFECTIVE_POLICY_EVICT_BATCH) break;
      cache.delete(oldest);
    }
  }
}

function effectivePolicyCacheFor(db) {
  let state=effectivePolicyCaches.get(db);
  if (!state) { state={cache:new Map(),pending:new Map()}; effectivePolicyCaches.set(db,state); }
  return state;
}

function invalidateEffectivePolicy(db, userId) {
  const state=effectivePolicyCaches.get(db);
  if (!state) return;
  const matches=key=>userId==null || key.startsWith(`${Number(userId)}:`);
  for (const key of state.cache.keys()) {
    if (matches(key)) state.cache.delete(key);
  }
  for (const [key,read] of state.pending) {
    if (matches(key)) { read.invalidated=true; state.pending.delete(key); }
  }
}

async function effectivePolicy(db,principal) {
  const {cache,pending}=effectivePolicyCacheFor(db);
  const admin=principal.admin===true,guest=principal.guest===true,bot=principal.isBot===true,app=principal.isApp===true;
  const userId=principal.id;
  const key=`${Number(userId)}:${Number(admin)}${Number(guest)}${Number(bot)}${Number(app)}`;
  for (;;) {
    const cached=cache.get(key);
    if (cached && cached.expiresAt>Date.now()) {
      // 参照した項目を新しい順へ移す（LRU風）。
      if (cache.get(key)===cached && cache.size>1) { cache.delete(key); cache.set(key,cached); }
      return cached.value;
    }
    let read=pending.get(key);
    if (!read) {
      read={invalidated:false};
      read.result=Promise.resolve().then(()=>db.getReputationProfile(userId)).then(profile=>{
        const rank=trustRank(profile,policy);
        const value={rank,...policy.trust[rank],profile,exempt:admin||guest||bot||app};
        if (!read.invalidated) {
          storeEffectivePolicyEntry(cache,key,{value,expiresAt:Date.now()+EFFECTIVE_POLICY_TTL_MS});
        }
        return value;
      }).finally(()=>{
        if (pending.get(key)===read) pending.delete(key);
      });
      pending.set(key,read);
    }
    try {
      const value=await read.result;
      if (!read.invalidated) return value;
    } catch (error) {
      if (!read.invalidated) throw error;
    }
  }
}

async function enforceAccess(req,res,principal) {
  // The general rate limiter may already have resolved the effective policy
  // for this principal earlier in the same request; reuse it instead of
  // issuing a second identical reputation profile lookup.
  const cached = req.trustPolicy && req.trustPolicyPrincipalId === principal.id ? req.trustPolicy : null;
  const effective=cached || await effectivePolicy(req.app.locals.dbAdapter,principal);
  req.trustPolicy=effective;
  req.trustPolicyPrincipalId=principal.id;
  if (principal.admin === true) return true;
  const { requestFeatures, hasFeatureAccess } = require('../utils/featureAccess');
  const features = requestFeatures(req, config.server.apiEndpoint);
  if (!hasFeatureAccess(policy, effective.rank, features)) {
    res.status(403).json({ error: '現在のアカウント状態ではこの機能を利用できません' });
    return false;
  }
  return true;
}

const trustDescriptions = {
  Trusted:'継続して信頼できる活動が確認されています。',Reliable:'安定した良い活動が確認されています。',
  Credible:'信頼できる活動が増えています。',Neutral:'標準の状態です。新しい利用者もここから始まります。',
  Nuisance:'迷惑行為が繰り返し確認されています。',
  Banned:'閲覧のみ利用できます。',
};
const featureLabels={write:'投稿・反応',posts:'投稿',polls:'アンケート',notes:'ノート作成・評価',uploads:'アップロード',dm:'メッセージ送信',call:'通話',spaces:'スペース',groups:'グループ'};
const publicSupportPercent=rules=>Number(((policy.notes.publicRatio-rules.publicRatioReduction)*100).toFixed(2));
const noteBenefits=rules=>rules.disabledFeatures.includes('notes')?[]:[
  `公開時の「参考になる」評価の基準は${publicSupportPercent(rules)}%です`,
  rules.dailyNotes===null?'ノートは1日に何件でも作成できます':`ノートは1日${rules.dailyNotes}件まで作成できます`,
  `ノートの評価が${rules.ratingWeight}倍の重みで反映されます`,
  rules.noteVisibility===1?'閲覧できる投稿の公開前のノートをすべて確認できます':rules.noteVisibility>0?'公開前に見られるノートの範囲が広がります':'公開前のノートは一部が表示されます',
  ...(rules.publicBonus>0?['作成したノートが公開されると、信頼スコアが上がります']:[]),
];
const noteRestrictions=['自分のノートは評価できません','同じ投稿にノートを作成できるのは一度だけです',`1つの投稿に作成できるノートは全員で${policy.notes.maxNotesPerPost}件までです`,'公開前のノートの閲覧範囲は、見る人の信頼ランクで広がります','公開後も、投稿の公開範囲やブロックによる閲覧制限は変わりません','反応していない投稿の公開前のノートは通知されません'];
const rateLimitLabels={general:'全体の操作',auth:'ログイン・認証',authAttempt:'ログイン試行',postWrite:'投稿',profileUpdate:'プロフィールの変更',dmSend:'メッセージ送信',upload:'アップロード',notification:'通知の確認',reportCreate:'通報',reportAction:'通報への対応',verificationApplication:'認証の申請'};

async function getStatus(db,userId,{includeReputation=false}={}) {
  let profile;
  let snapshot;
  if (includeReputation && v2ReadEnabled(policy)) {
    snapshot = await trustFactors.readStatusSnapshot(db,userId);
    profile = v2ProfileFromState(snapshot.state, { today: snapshot.today, policy }) || {};
  } else {
    [profile,snapshot] = await Promise.all([
      db.getReputationProfile(userId),
      includeReputation ? trustFactors.readStatusSnapshot(db,userId).catch(() => null) : null,
    ]);
  }
  const trustRanks=['Trusted','Reliable','Credible','Neutral','Nuisance','Banned'].map(rank=>{
    const rules=policy.trust[rank];
    const { hasFeatureAccess } = require('../utils/featureAccess');
    const features=Object.entries(featureLabels).map(([feature,label])=>({label,allowed:hasFeatureAccess(policy,rank,feature==='write'?['write']:['write',feature])}));
    const limits=config.rateLimit.enabled?Object.entries(rateLimitLabels).filter(([name])=>Number.isFinite(config.rateLimit[name]?.max)).map(([name,label])=>{
      const limit=config.rateLimit[name];
      const max=(name==='auth'||name==='authAttempt')?limit.max:rules.rateLimits?.[name] ?? Math.max(1,Math.floor(limit.max*rules.rateMultiplier));
      const seconds=Math.round(limit.windowMs/1000);
      return `${label}: ${seconds%60===0?`${seconds/60}分`:`${seconds}秒`}あたり${max}回まで`;
    }):[];
    const queue=features.find(f=>f.label===featureLabels.write).allowed?[rules.queuePriority>0?'混雑時も投稿が優先して送信されます':rules.queuePriority<0?'混雑時は投稿の送信をお待ちいただくことがあります':'投稿は通常の順番で送信されます']:[];
    return {rank,label:`${rank} User`,description:trustDescriptions[rank],benefits:[...features.filter(f=>f.allowed).map(f=>`${f.label}を利用できます`),...queue, ...limits, ...noteBenefits(rules)],restrictions:[...features.filter(f=>!f.allowed).map(f=>`${f.label}は利用できません`),...noteRestrictions,'短時間に操作が集中すると、一時的に利用が制限されることがあります']};
  });
  const category=(ranks,rank)=>({...ranks.find(r=>r.rank===rank),ranks});
  const status = {trust:category(trustRanks,trustRank(profile,policy))};
  if (snapshot) status.reputation = trustFactors.statusReputationFromSnapshot(snapshot);
  return status;
}

async function independenceContext(db,ids) {
  const wanted=new Set(ids.map(Number));
  const imposterUsers = typeof db.getImpostersRelatedToUserIds === 'function'
    ? db.getImpostersRelatedToUserIds([...wanted])
    : db.getImposterUsers();
  const [snapshot,imposters]=await Promise.all([db.getReputationContext([...wanted]),imposterUsers]);
  const edges=new Set(snapshot.edges.flatMap(([a,b])=>[`${a}:${b}`,`${b}:${a}`]));
  for (const user of imposters) {
    const metadata=getImposterMetadata(user);if (!metadata) continue;
    const operators=[...new Set([Number(user.id),metadata.parent_id,...metadata.members.map(m=>m.user_id)].filter(id=>wanted.has(id)))];
    for (const a of operators) for (const b of operators) if (a!==b) edges.add(`${a}:${b}`);
  }
  return {byId:new Map(snapshot.users.filter(Boolean).map(u=>[Number(u.id),u])),profiles:snapshot.profiles,edges};
}

// 信頼スコアによる割引は重み 0.25 で止める。
const REACTOR_TRUST_SPAN=50;

function reactorWeight(user,profile,rules,now) {
  const ageDays=(now-new Date(user.created_at || user.createdAt).getTime())/86400000;
  if (!Number.isFinite(ageDays)) return 0;
  const ageFactor=rules.minAgeDays>0?Math.min(1,Math.max(0,ageDays)/rules.minAgeDays):1;
  const score=Number(profile?.trust?.score || 0);
  const trustFactor=Math.min(1,Math.max(0.25,1+(score-rules.minTrust)/REACTOR_TRUST_SPAN));
  return ageFactor*trustFactor;
}

// 反応の証拠量。関係のある反応者はひとかたまりとして数え、人数に対する増分を逓減させる。
async function positivePostEvidence(db,post,authorId,ids) {
  if (ids.length===0) return 0;
  const {byId,profiles,edges}=await independenceContext(db,[...ids,authorId]);
  const author=byId.get(authorId);
  if (!author) return 0;
  const authorIdentities=identityIdsOf(author);
  const needsRelationships=isPrivatePost(post,author) || authorIdentities.size>1;
  const authorsById=new Map([[authorId,author]]);
  const blockSets=new Map();
  const authorBlocks=new Set(normalizeBlockList(author.block,authorId));
  const weights=new Map();
  const now=Date.now();
  for (const uid of ids) {
    const user=byId.get(uid);
    if (!user || user.freeze || isImposter(user) || authorIdentities.has(uid)) continue;
    if (trustRank(profiles[uid] || {},policy)==='Banned') continue;
    const blocks=new Set(normalizeBlockList(user.block,uid));
    if (blocks.has(authorId) || authorBlocks.has(uid)) continue;
    const weight=reactorWeight(user,profiles[uid] || {},policy.positivePost,now);
    if (weight<=0) continue;
    blockSets.set(uid,blocks);
    weights.set(uid,weight);
  }
  const candidates=[...weights.keys()];
  if (needsRelationships) {
    for (let offset=0;offset<candidates.length;offset+=8) {
      const batch=candidates.slice(offset,offset+8);
      const visible=await Promise.all(batch.map(uid=>canViewPost(db,post,uid,author,null,byId.get(uid))));
      batch.forEach((uid,index)=>{if (!visible[index]) weights.delete(uid);});
    }
  } else {
    for (const uid of candidates) {
      if (!canViewPostWithContext(post,{authorsById,viewerId:uid,viewer:byId.get(uid),viewerBlockedIds:blockSets.get(uid)})) weights.delete(uid);
    }
  }
  const parent=new Map([...weights.keys()].map(uid=>[uid,uid]));
  const find=(x)=>{while (parent.get(x)!==x) {parent.set(x,parent.get(parent.get(x)));x=parent.get(x);} return x;};
  const link=(a,b)=>{if (weights.has(a) && weights.has(b)) parent.set(find(a),find(b));};
  for (const pair of edges) {const [a,b]=pair.split(':').map(Number); link(a,b);}
  for (const uid of weights.keys()) for (const blockedId of blockSets.get(uid)) link(uid,blockedId);
  const clusters=new Map();
  for (const [uid,weight] of weights) {
    const root=find(uid);
    if (!clusters.has(root)) clusters.set(root,[]);
    clusters.get(root).push(weight);
  }
  let evidence=0;
  for (const members of clusters.values()) {
    members.sort((a,b)=>b-a);
    members.forEach((weight,index)=>{evidence+=weight/(index+1);});
  }
  return evidence;
}

async function computePostTrust(db,postId) {
  const [post,notes]=await Promise.all([db.getPostById(postId),db.listNotesByPost(postId)]);
  if (!post) return null;
  const authorId=Number(post.userId ?? post.user_id);
  const day=new Date(post.createdAt || post.created_at || Date.now()).toISOString().slice(0,10);
  let positive=0;
  const visible=[];
  const {award,halfSaturation}=policy.positivePost;
  if (award>0 && !post.lock && !post.groupId && !post.group_id && !(post.scheduledAt ?? post.scheduled_at)) {
    const sampled=await db.listPositivePostUsers(postId,policy.notes.maxRatings,authorId);
    const ids=[...new Set(sampled.map(Number).filter(uid=>Number.isSafeInteger(uid) && uid>0 && uid!==authorId))];
    visible.push(...ids);
    const evidence=await positivePostEvidence(db,post,authorId,ids);
    positive=award*evidence/(evidence+halfSaturation);
  }
  const penalty=notes.some(n=>n.status==='public')?policy.penalties.publicNote:0;
  return {authorId,day,positive,penalty,post,notes,visibleReactorIds:visible};
}

async function runPostTrust(db,postId) {
  return serialized(db,`post:${postId}`,async()=>{
    const computed=await computePostTrust(db,postId);
    if (!computed) {
      await replaceScopeEvents(db,`post-trust:${postId}`,[]);
      await replaceScopeEvents(db,`post-trust-penalty:${postId}`,[]);
      await trustFactors.shadowClearPostScopes(db, postId);
      return;
    }
    const {authorId,day,positive,penalty}=computed;
    await replaceScopeEvents(db,`post-trust:${postId}`,positive?[event('post',authorId,'trust',positive,0,day)]:[]);
    await replaceScopeEvents(db,`post-trust-penalty:${postId}`,penalty?[event('post-penalty',authorId,'trust',penalty,0,day)]:[]);
    const shadow=await trustFactors.shadowPostTrust(db, postId, { post: computed.post, notes: computed.notes, reactorIds: computed.visibleReactorIds });
    invalidateEffectivePolicy(db, authorId);
    // v2 台帳が計算済みのランクを持っていれば、保存ランクの再取得は省く。
    const knownRank=policy.v2?.enabled?shadow?.ranks?.[authorId]:null;
    await refreshStoredRank(db,authorId,knownRank?{knownRank}:{});
  });
}

function syncPostTrust(db,postId,{immediate=false}={}) {
  if (immediate) {
    cancelPendingPostTrust(db,postId);
    return trackPostTrustRun(db,runPostTrust(db,postId));
  }
  const state=postTrustScheduler(db);
  const key=String(postId);
  if (!state.timers.has(key)) {
    const timer=setTimeout(()=>{
      state.timers.delete(key);
      trackPostTrustRun(db,runPostTrust(db,postId)).catch(error=>console.warn('[reputation] post trust sync failed:',error.message));
    },POST_TRUST_DEBOUNCE_MS);
    timer.unref?.();
    state.timers.set(key,timer);
  }
  return Promise.resolve();
}

async function flushPostTrust(db,postId=null) {
  const state=postTrustSchedulers.get(db);
  if (!state) return;
  const keys=postId==null?[...state.timers.keys()]:[String(postId)];
  const runs=[];
  for (const key of keys) {
    const timer=state.timers.get(key);
    if (!timer) continue;
    clearTimeout(timer);
    state.timers.delete(key);
    runs.push(trackPostTrustRun(db,runPostTrust(db,Number(key))));
  }
  await Promise.allSettled([...runs,...state.running]);
}

// 保存ランクはスコア変更のたびに更新する。読み取り経路では書き戻さない。
async function refreshStoredRankLocked(db,userId,{knownRank=null}={}) {
  const uid=Number(userId);
  if (!Number.isSafeInteger(uid) || uid<=0) return null;
  if (typeof knownRank==='string' && knownRank) return knownRank;
  const profile=await db.getReputationProfile(uid);
  const next=trustRank(profile,policy);
  if (next!==(profile?.trust?.rank ?? null)) await db.setStoredTrustRank(uid,next);
  return next;
}

async function refreshStoredRank(db,userId,options={}) {
  const uid=Number(userId);
  if (!Number.isSafeInteger(uid) || uid<=0) return null;
  return serialized(db,`trust-rank:${uid}`,()=>refreshStoredRankLocked(db,uid,options));
}

function reportRules() {
  return {...policy.penalties,cap:policy.dailyCaps.trust};
}

async function syncReport(db,report) {
  const result=await db.syncReportReputation(Number(report.id),{rules:reportRules()});
  invalidateEffectivePolicy(db, null);
  if (result.subjectId) await refreshStoredRank(db,result.subjectId);
  if (result.reporterId) await refreshStoredRank(db,result.reporterId);
  if (result.postId) await syncPostTrust(db,result.postId);
  await trustFactors.shadowReport(db, report.id);
}

async function cancelPostEvents(db,postId,notes=[]) {
  cancelPendingPostTrust(db,postId);
  for (const note of notes) {
    const priorGroups = trustFactors.supportsTrustV2(db) && typeof db.listReviewerOutcomeGroupsForNote==='function'
      ? await db.listReviewerOutcomeGroupsForNote(Number(note.id)).catch(() => []) : [];
    await db.replaceReputationEvents(`note:${note.id}`,note.status==='rejected'?[event('writer',note.userId,'trust',-2,0,new Date(note.createdAt).toISOString().slice(0,10)),event('rejected',note.userId,'trust',policy.penalties.rejectedNote,0,new Date(note.createdAt).toISOString().slice(0,10))]:[]);
    invalidateEffectivePolicy(db, Number(note.userId));
    await refreshStoredRank(db,note.userId);
    await trustFactors.shadowNoteDeleted(db, { note, retainedRejected: note.status==='rejected', priorGroups });
  }
  await db.replaceReputationEvents(`post-trust:${postId}`,[]);
  await db.replaceReputationEvents(`post-trust-penalty:${postId}`,[]);
  forgetScopeSignatures(db, postId);
  await trustFactors.shadowClearPostScopes(db, postId);
  const post = await db.getPostById(postId).catch(() => null);
  if (post) {
    invalidateEffectivePolicy(db, Number(post.userId ?? post.user_id));
    await refreshStoredRank(db,Number(post.userId ?? post.user_id));
  }
}

async function retractReportTrust(db,{reportId,userId,targetKind,targetId,reporterId,adminId,reason}) {
  const result=await require('./ModLogService').operation(db,'admin',adminId,'report_trust_retract','report',reportId,()=>db.syncReportReputation(Number(reportId),{rules:reportRules(),retract:true,expected:{userId,targetKind,targetId,reporterId},adminId:Number(adminId),reason}),'failure');
  invalidateEffectivePolicy(db, null);
  if (result.subjectId) await refreshStoredRank(db,result.subjectId);
  if (result.reporterId) await refreshStoredRank(db,result.reporterId);
  if (result.postId) await syncPostTrust(db,result.postId);
  await trustFactors.shadowReport(db, reportId, { retract: true });
}

const TRUST_RANK_ORDER=['Trusted','Reliable','Credible','Neutral','Nuisance'];
const OPERATOR_TRUST_RANK_SCOPE_PREFIX='operator-trust-rank:';

// ランク帯はポリシーの閾値から導く。最上位は自帯の幅だけ上へ広げる。最下位の下限はスコアの下限と一致する。
function trustRankBand(rank) {
  const index=TRUST_RANK_ORDER.indexOf(rank);
  if (index===-1) return null;
  if (policy.v2.enabled) {
    const t=policy.v2.trustThresholds;
    if (rank==='Trusted') return {lo:t.Trusted,hi:t.Trusted+(t.Trusted-t.Reliable)};
    if (rank==='Reliable') return {lo:t.Reliable,hi:t.Trusted};
    if (rank==='Credible') return {lo:t.Credible,hi:t.Reliable};
    if (rank==='Neutral') return {lo:t.Neutral,hi:t.Credible};
  }
  const lo=policy.trust[rank].minScore;
  if (index===0) return {lo,hi:lo+(lo-policy.trust[TRUST_RANK_ORDER[1]].minScore)};
  const hi=policy.trust[rank].maxScore ?? policy.trust[TRUST_RANK_ORDER[index-1]].minScore;
  return {lo,hi};
}

function resolveTrustRankName(value) {
  const name=String(value ?? '').trim().toLowerCase();
  if (name==='banned') throw new Error('Banned はこのコマンドでは変更できません');
  const rank=TRUST_RANK_ORDER.find(candidate=>candidate.toLowerCase()===name);
  if (!rank) throw new Error(`ランクは ${TRUST_RANK_ORDER.join(' / ')} のいずれかで指定してください`);
  return rank;
}

async function getTrustRank(db,userId) {
  const profile=await db.getReputationProfile(Number(userId));
  return {rank:trustRank(profile,policy),score:Number(profile?.trust?.score || 0)};
}

const TRUST_RANK_POSITIONS={low:0.25,medium:0.5,high:0.75};

function resolveTrustRankPosition(value) {
  if (value===undefined || value===null || value==='') return null;
  const position=TRUST_RANK_POSITIONS[String(value).trim().toLowerCase()];
  if (position===undefined) throw new Error('位置は high / medium / low のいずれかで指定してください');
  return position;
}

async function setTrustRank(db,userId,targetRank,positionValue) {
  const uid=Number(userId);
  const target=resolveTrustRankName(targetRank);
  const specifiedPosition=resolveTrustRankPosition(positionValue);
  return serialized(db,`trust-rank:${uid}`,async()=>{
    const profile=await db.getReputationProfile(uid);
    if (Number(profile?.ban?.score || 0)>0) throw new Error('Banned のユーザーにはTrustRankを変更できません');
    const previousRank=trustRank(profile,policy);
    const previousScore=Number(profile?.trust?.score || 0);
    if (previousRank===target && specifiedPosition===null) return {rank:previousRank,score:previousScore,previousRank,previousScore,changed:false};
    const from=trustRankBand(previousRank);
    const to=trustRankBand(target);
    const position=specifiedPosition ?? Math.min(1,Math.max(0,(previousScore-from.lo)/(from.hi-from.lo)));
    let targetScore=Math.round((to.lo+position*(to.hi-to.lo))*100)/100;
    if (target!==TRUST_RANK_ORDER[0] && targetScore>=to.hi) targetScore=to.hi-0.01;
    if (targetScore<to.lo) targetScore=to.lo;
    const scope=`${OPERATOR_TRUST_RANK_SCOPE_PREFIX}${uid}`;
    const metadata={fromRank:previousRank,toRank:target,fromScore:previousScore,toScore:targetScore};
    if (policy.v2.enabled) {
      // v2 読み替え中は v2 台帳の運営調整だけを更新し、v1 テーブルには触れない。
      if (Math.abs(targetScore-previousScore)<0.005 && previousRank===target) return {rank:previousRank,score:previousScore,previousRank,previousScore,changed:false};
      await trustFactors.shadowOperatorAdjustment(db, uid, targetScore, metadata);
      invalidateEffectivePolicy(db, uid);
      const updated=await db.getReputationProfile(uid);
      return {rank:trustRank(updated,policy),score:Number(updated?.trust?.score || 0),previousRank,previousScore,changed:true};
    }
    const day=new Date().toISOString().slice(0,10);
    // スコアの下限で見えている値と保存上の合計がずれることがあるため、目標のランクに到達するまで差分を足し直す。
    let updated=profile;
    for (let attempt=0; attempt<3; attempt++) {
      const currentScore=Number(updated?.trust?.score || 0);
      const shortfall=Math.round((targetScore-currentScore)*100)/100;
      if (attempt>0 && Math.abs(shortfall)<0.005) break;
      const evidence=await db.getReputationEvidence(uid,OPERATOR_TRUST_RANK_SCOPE_PREFIX);
      const previousAdjustment=evidence.filter(e=>e.dimension==='trust').reduce((sum,e)=>sum+Number(e.amount || 0),0);
      const total=previousAdjustment+shortfall;
      const events=[];
      let remaining=Math.abs(total)<1e-9?0:total;
      let index=0;
      while (Math.abs(remaining)>100) {
        const amount=Math.sign(remaining)*100;
        events.push({key:`adjust:${index++}`,userId:uid,dimension:'trust',amount,successes:0,day,cap:null,metadata});
        remaining-=amount;
      }
      if (remaining!==0) events.push({key:`adjust:${index}`,userId:uid,dimension:'trust',amount:remaining,successes:0,day,cap:null,metadata});
      await db.replaceReputationEvents(scope,events);
      updated=await db.getReputationProfile(uid);
      if (await refreshStoredRankLocked(db,uid)===target) break;
    }
    invalidateEffectivePolicy(db, uid);
    await trustFactors.shadowOperatorAdjustment(db, uid, targetScore, metadata);
    return {rank:trustRank(updated,policy),score:Number(updated?.trust?.score || 0),previousRank,previousScore,changed:true};
  });
}

module.exports={policy,event,serialized,effectivePolicy,invalidateEffectivePolicy,enforceAccess,getStatus,independenceContext,computePostTrust,syncPostTrust,flushPostTrust,syncReport,cancelPostEvents,retractReportTrust,getTrustRank,setTrustRank,refreshStoredRank};
