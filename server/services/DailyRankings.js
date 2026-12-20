'use strict';

const { validBoard } = require('../adapters/database/dailyRankingSql');
const { replaceRankingPodium } = require('./RankingRoleBadges');
const { findBlockedTargetIds } = require('../utils/blockRelationship');
const { findMutedTargetIds } = require('../utils/muteRelationship');
const DAY = 86_400_000;
const PODIUM_CHECK_MS = 120_000;
const dayOf = date => new Date(date).toISOString().slice(0,10);

const displayScore = (metric, score) => Number(score) / (metric === 'aneus' || metric === 'aneus_rate' ? 100 : 1);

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
  const watchesSnapshots=typeof db.getDailyRankingVersion==='function';
  let timer,stopped=false,active=false,builtDay=null,appliedVersion=null,failures=0,failedDay=null;
  function schedule(ms) {
    if(stopped) return;
    timer=setTimer(tick,Math.max(1,ms)); timer.unref?.();
  }
  async function syncPodium() {
    const version=watchesSnapshots ? await db.getDailyRankingVersion() : undefined;
    if(stopped || (watchesSnapshots && version===appliedVersion)) return;
    const podium=version===null ? [] : await db.getDailyRankingMedalists();
    // Never pair the rows of one committed snapshot with another version.
    if(watchesSnapshots && !stopped && version!==await db.getDailyRankingVersion()) return;
    if(stopped) return;
    replaceRankingPodium(db,podium.map(r=>({scope:r.scope,metric:r.metric,rank:Number(r.rank),userId:Number(r.user_id)})));
    appliedVersion=version;
  }
  async function tick(){
    if(active || stopped) return;
    active=true;
    let retry=false;
    const start=now(),day=dayOf(start);
    try {
      if(builtDay!==day) {
        const done=await db.refreshDailyRanking(day,new Date(start).toISOString(),dayOf(start-6*DAY));
        if(done===false) { retry=true; return; }
        builtDay=day;
      }
      if(!stopped) await syncPodium();
      failures=0; failedDay=null;
    } catch(err) {
      retry=true;
      console.warn('[daily-ranking] refresh:',err.code || err.name);
    } finally {
      active=false;
      if(retry) {
        if(failedDay!==day) { failures=0; failedDay=day; }
        failures+=1;
      }
      const t=now(),untilBoundary=dayOf(t)!==day ? 1 : DAY-t%DAY;
      // Five failed builds in one day wait for the next day instead of retrying.
      const retryMs=failures>=5 ? untilBoundary : Math.min(60_000*2**(failures-1),3_600_000);
      const next=watchesSnapshots ? Math.min(untilBoundary,retry?retryMs:PODIUM_CHECK_MS)
        : retry ? retryMs : untilBoundary;
      schedule(next);
    }
  }
  schedule(initialDelay);
  return {stop(){stopped=true;clearTimer(timer);}};
}
module.exports={validBoard,readBoard,startDailyRankings};
