'use strict';

const { validBoard } = require('../adapters/database/dailyRankingSql');
const { replaceRankingPodium } = require('./RankingRoleBadges');
const { findBlockedTargetIds } = require('../utils/blockRelationship');
const { findMutedTargetIds } = require('../utils/muteRelationship');
const DAY = 86_400_000;
const dayOf = date => new Date(date).toISOString().slice(0,10);

const displayScore = (metric, score) => Number(score) / (metric === 'aneus' ? 100 : 1);

function entry(r,metric) {
  if (r.rank == null || r.user_id == null) return null;
  return { rank:Number(r.rank),score:displayScore(metric,r.score),
    user:{id:Number(r.user_id),name:r.name,scid:r.scid ?? null,handle_id:r.handle_id ?? null,icon_data:r.icon_data ?? null},
    ...(r.post_id!=null?{post:{id:Number(r.post_id),content:r.content || ''}}:{}) };
}
async function readBoard(db,scope,metric,viewer) {
  const rows=await db.readDailyRanking(scope,metric,viewer.id);
  const own=rows.filter(r=>r.kind==='own').sort((a,b)=>a.day.localeCompare(b.day));
  if (!own.length) return null;
  const top=rows.filter(r=>r.kind==='top').sort((a,b)=>a.rank-b.rank).map(row=>entry(row,metric));
  const ids=top.map(r=>r.user.id);
  const [blocked,muted]=await Promise.all([findBlockedTargetIds(db,viewer.id,ids),findMutedTargetIds(db,viewer.id,ids)]);
  return {scope,metric,asOf:own.at(-1).as_of,me:entry(own.at(-1),metric),
    history:own.map(r=>({asOf:r.as_of,rank:r.rank==null?null:Number(r.rank),score:r.score==null?null:displayScore(metric,r.score)})),
    top:top.filter(r=>!blocked.has(r.user.id) && !muted.has(r.user.id))};
}

function startDailyRankings(db,{now=Date.now,setTimer=setTimeout,clearTimer=clearTimeout,initialDelay=0}={}) {
  let timer,stopped=false,active=false;
  function schedule(ms) {
    if(stopped) return;
    timer=setTimer(tick,Math.max(1,ms)); timer.unref?.();
  }
  async function tick(){
    if(active || stopped) return;
    active=true;
    let retry=false;
    const start=now();
    try {
      const done=await db.refreshDailyRanking(dayOf(start),new Date(start).toISOString(),dayOf(start-6*DAY));
      // A competing server keeps its previous podium until the new snapshot commits.
      if(done===false) retry=true;
      else {
        const podium=await db.getDailyRankingMedalists();
        replaceRankingPodium(db,podium.map(r=>({scope:r.scope,metric:r.metric,rank:Number(r.rank),userId:Number(r.user_id)})));
      }
    } catch(err) {
      retry=true;
      console.warn('[daily-ranking] refresh:',err.code || err.name);
    } finally {
      active=false;
      const t=now(); schedule(retry?60_000:dayOf(t)!==dayOf(start)?1:DAY-t%DAY);
    }
  }
  schedule(initialDelay);
  return {stop(){stopped=true;clearTimer(timer);}};
}
module.exports={validBoard,readBoard,startDailyRankings};
