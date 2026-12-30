'use strict';

const crypto=require('crypto');
const {trustRank}=require('../utils/reputationPolicy');
const {policy}=require('./ReputationService');
const {mapWithConcurrency}=require('../utils/boundedAsync');
const {isMuting,findMuterIds}=require('../utils/muteRelationship');
const {createNotificationIfAllowed}=require('./NotificationDeliveryService');

const DAY=86400000;
const MESSAGE='新しいノートが作成されました。ノートの評価に協力しませんか?';
const trialStatus=status=>status==='limited'||status==='review';

function appropriateHistory({appropriate=0,outcomes=0}) {
  const successes=Math.max(0,Number(appropriate)||0);
  const rated=Math.max(successes,Number(outcomes)||0);
  return 1+Math.log1p(successes)*(successes+2)/(rated+4);
}
function requestCapacity(candidate) {
  const history=appropriateHistory(candidate);
  return history/(history+Math.max(0,Number(candidate.pending)||0));
}
function requestWeight(candidate,now,activeDays) {
  const activity=0.5+0.5*Math.max(0,1-Math.max(0,now-Date.parse(candidate.lastActiveAt))/(activeDays*DAY));
  const reliability=candidate.rank==='Nuisance'?0.5:1+Number(policy.trust[candidate.rank]?.noteVisibility||0);
  return activity*reliability*appropriateHistory(candidate)*requestCapacity(candidate);
}

function chooseCandidates(candidates,{noteId,secret,rate,upperRate,maxRecipients}) {
  if(!candidates.length||rate<=0||maxRecipients<=0)return [];
  const upper=[...candidates].sort((a,b)=>b.weight-a.weight||a.userId-b.userId)
    .slice(0,Math.max(1,Math.ceil(candidates.length*upperRate)));
  const count=Math.min(maxRecipients,Math.ceil(upper.length*rate));
  return upper.map(candidate=>{
    const bytes=crypto.createHmac('sha256',secret).update(`note-rating-request:v1:${noteId}:${candidate.userId}`).digest();
    const sample=(bytes.readUInt32BE(0)+1)/0x100000001;
    return {...candidate,draw:-Math.log(sample)/candidate.weight,capacityDraw:bytes.readUInt32BE(4)/0x100000000};
  }).filter(candidate=>candidate.capacityDraw<(candidate.capacity??1)).sort((a,b)=>a.draw-b.draw||a.userId-b.userId).slice(0,count);
}

function canReceive(user,rank) {
  return Boolean(user?.id>0&&!user.freeze&&!user.account_operation&&rank!=='Banned'
    && !policy.trust[rank]?.disabledFeatures?.includes('notes')&&user.settings?.show_community_notes!==false);
}

async function currentPendingCounts(db,candidates,now,notesService) {
  const rows=await db.listPendingNoteRatingRequests(candidates.map(c=>c.userId),now);
  const byUser=new Map();
  for(const row of rows) {
    if(!byUser.has(row.userId))byUser.set(row.userId,[]);
    byUser.get(row.userId).push(row);
  }
  const noteCache=new Map(),postCache=new Map();
  const cached=(map,key,load)=>{
    if(!map.has(key))map.set(key,Promise.resolve().then(load));
    return map.get(key);
  };
  const counts=await mapWithConcurrency(candidates,4,async candidate=>{
    let count=0;
    for(const row of byUser.get(candidate.userId)||[]) {
      const [note,post]=await Promise.all([
        cached(noteCache,row.noteId,()=>db.getNote(row.noteId)),
        cached(postCache,row.postId,()=>db.getPostById(row.postId)),
      ]);
      if(!note||!post||!trialStatus(note.status))continue;
      if(await notesService.canRead(db,note,candidate.userId,post)&&!await isMuting(db,candidate.userId,note.userId))count++;
    }
    return [candidate.userId,count];
  });
  return new Map(counts);
}

async function requestRatings(db,note,{now=Date.now(),engagedCandidates=[]}={}) {
  if(!trialStatus(note.status)||!policy.notes.requestRate)return [];
  const secret=process.env.NOTE_EVALUATION_HMAC_SECRET;
  if(typeof secret!=='string'||Buffer.byteLength(secret)<32)throw new Error('ノート機能の設定が不足しています');
  const notesService=require('./CommunityNoteService');
  const post=await db.getPostById(note.postId);
  if(!post)return [];
  const excludedIds=[Number(note.userId),Number(post.userId??post.user_id)];
  const cfg=policy.notes;
  const stamp=ms=>new Date(ms).toISOString();
  const candidates=await db.listNoteRatingRequestCandidates({
    activeSince:stamp(now-cfg.requestActiveDays*DAY),
    historySince:stamp(now-cfg.requestHistoryDays*DAY).slice(0,10),
    limit:cfg.requestCandidateLimit,excludedIds,
  });
  if(!candidates.length)return [];
  const ids=candidates.map(c=>c.userId);
  const [profiles,context,keys,engagedIds,muterIds]=await Promise.all([
    db.getReputationProfiles(ids),db.getNoteRelevanceContext(ids,Number(note.userId)),db.getNoteSelectionKeys(ids),
    db.getNoteRequestEngagedIds(note.postId,ids),findMuterIds(db,Number(note.userId),ids),
  ]);
  const byId=new Map(context.users.filter(Boolean).map(u=>[Number(u.id),u]));
  const engagedByUser=new Set(engagedIds.map(Number));
  const engagedSet=new Set(engagedCandidates.map(c=>Number(c.uid)));
  const ready=candidates.map(c=>({...c,rank:trustRank(profiles[c.userId],policy),user:byId.get(c.userId)})).filter(c=>canReceive(c.user,c.rank)&&!muterIds.has(c.userId));
  const eligible=(await mapWithConcurrency(ready,4,async c=>{
    const cache=notesService.createReadCache();
    cache.users.set(c.userId,Promise.resolve(c.user));
    cache.profiles.set(c.userId,Promise.resolve(profiles[c.userId]||{}));
    cache.selectionKeys.set(c.userId,Promise.resolve(keys[c.userId]));
    const isEngaged=engagedByUser.has(c.userId);
    cache.engaged.set(`${note.postId}:${c.userId}`,Promise.resolve(isEngaged));
    if(context.relevanceByUser?.has(c.userId)) {
      // The batched relevance is the common-follow score plus shared-space credit.
      cache.follows.set(`common:${c.userId}:${note.userId}`,Promise.resolve(context.relevanceByUser.get(c.userId)));
      cache.shared.set(`${c.userId}:${note.userId}`,Promise.resolve({total:0}));
    }
    // The distribution fallback is already calculated once for the new note.
    cache.engagedFallback=new Map([[Number(note.id),engagedSet]]);
    if(!engagedSet.has(c.userId)&&!await notesService.computeNoteRelevance(db,note,c.userId,isEngaged,false,keys[c.userId],cache,post))return null;
    return await notesService.canRead(db,note,c.userId,post,cache)?c:null;
  })).filter(Boolean);
  const pending=await currentPendingCounts(db,eligible,stamp(now),notesService);
  const scored=eligible.map(c=>{
    const data={...c,pending:pending.get(c.userId)||0};
    return {...data,weight:requestWeight(data,now,cfg.requestActiveDays),capacity:requestCapacity(data)};
  });
  const chosen=chooseCandidates(scored,{noteId:note.id,secret,rate:cfg.requestRate,upperRate:cfg.requestUpperRate,maxRecipients:cfg.requestMaxRecipients});
  if(!chosen.length||!await db.claimReputationNotice(`note-rating-requests:${Number(note.id)}`))return [];
  const delivered=[];
  for(const candidate of chosen) {
    const userId=candidate.userId, noteId=Number(note.id);
    // Visibility is rechecked immediately before reserving a notification.
    const current=await db.getNote(noteId,userId);
    if(!current||!trialStatus(current.status)||current.myRating!==null||!await notesService.canRead(db,current,userId))continue;
    if(!await db.claimNoteRatingRequest({noteId,userId,now:stamp(now),expiresAt:stamp(now+cfg.requestExpiryDays*DAY),
      cooldownSince:stamp(now-cfg.requestCooldownHours*3600000)}))continue;
    let notification;
    try {
      notification=await createNotificationIfAllowed(db,{userId,type:'community_note',fromUserId:note.userId,postId:note.postId,message:MESSAGE});
      if(!notification) {
        await db.releaseNoteRatingRequest(noteId,userId);
        continue;
      }
      if(!await db.finishNoteRatingRequest({noteId,userId,notificationId:Number(notification.id),now:stamp(now)}))throw new Error('評価依頼の配信記録を確定できません');
      delivered.push(userId);
    } catch(error) {
      // 保存結果が不明な失敗では、同じ依頼の再送を避ける。
      console.warn('[notes] rating request delivery failed:',error.message);
    }
  }
  return delivered;
}

module.exports={requestRatings,requestWeight,requestCapacity,chooseCandidates,currentPendingCounts};
