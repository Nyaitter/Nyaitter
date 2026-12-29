'use strict';
const { isOrdinaryUserId } = require('../../utils/userIds');


const {metrics}=require('./dailyRankingSql');
const publicUser=u=>u && isOrdinaryUserId(u.id) && !u.shadow && !u.freeze && !u.account_operation && u.auth_provider!=='imposter' && !u.settings?.lock;
const basePost=(db,p)=>p && publicUser(db.users.get(p.userId)) && !p.groupId && !p.mask && !p.lock && !p.ageRating && !p.scheduledAt;
const visiblePost=(db,p)=>basePost(db,p) && [p.repostTo,p.replyTo].every(id=>id==null || basePost(db,db.posts.get(id)));
function refresh(db,day,asOf,cutoff) {
  db.dailyRankingDays ||= new Map();
  if(db.dailyRankingDays.has(day)) return true;
  const users=[...db.users.values()].filter(publicUser).map(u=>({id:u.id,user_id:u.id,
    followers:db.followerIdsByUser.get(u.id)?.size || 0,posts:0,likes:0,impressions:0,engagements:0,engagementPosts:0,aneus:0,reach:0,actions:0,aneus_rate:null}));
  const byUser=new Map(users.map(u=>[u.id,u]));
  const posts=[...db.posts.values()].filter(p=>visiblePost(db,p)).map(p=>{
    const u=byUser.get(p.userId),likes=p.like_count||0,impressions=p.impression_raw_count||0;
    const reach=Number(p.impression_view_count)||0;
    const actions=(Number(p.impression_reaction_count)||0)+(Number(p.impression_detail_count)||0);
    const engagements=reach+actions;
    u.reach+=reach; u.actions+=actions;
    u.engagements+=engagements; u.engagementPosts++;
    if(p.replyTo==null) u.posts++;
    u.likes+=likes; u.impressions+=impressions;
    return {id:p.id,user_id:u.id,post_id:p.id,likes,replies:0,impressions,aneus:Math.round(engagements*100/3),aneus_rate:reach>0?Math.round(actions*5000/reach):null,replyTo:p.replyTo};
  });
  for(const u of users) if(u.engagementPosts) u.aneus=Math.round(u.engagements*100/(3*u.engagementPosts));
  for(const u of users) if(u.reach>0) u.aneus_rate=Math.round(u.actions*5000/u.reach);
  const byPost=new Map(posts.map(p=>[p.id,p]));
  for(const p of posts) if(byPost.has(p.replyTo)) byPost.get(p.replyTo).replies++;
  const boards={};
  for(const [scope, rows] of Object.entries({users,posts})) for(const metric of metrics[scope]) {
    const ordered=rows.filter(r=>r[metric]!=null).sort((a,b)=>b[metric]-a[metric] || a.id-b.id).map((r,i)=>({
      rank:i+1,score:r[metric],user_id:r.user_id,post_id:r.post_id ?? null,
      userBorn:db.users.get(r.user_id).createdAt ?? db.users.get(r.user_id).created_at,
      postBorn:r.post_id==null?null:db.posts.get(r.post_id).createdAt}));
    const own=new Map();
    for(const row of ordered) { if(!own.has(row.user_id)) own.set(row.user_id,[]); if(row.rank<=10 || !own.get(row.user_id).length) own.get(row.user_id).push(row); }
    boards[scope+'/'+metric]={top:ordered.slice(0,10),own};
  }
  db.dailyRankingDays.set(day,{asOf,boards});
  for(const key of db.dailyRankingDays.keys()) if(key<cutoff) db.dailyRankingDays.delete(key);
  return true;
}
function row(db,e) {
  if(!e) return null;
  const u=db.users.get(e.user_id),p=e.post_id!=null?db.posts.get(e.post_id):null;
  if(!publicUser(u) || (e.post_id!=null && (!visiblePost(db,p) || p.userId!==u.id))) return null;
  // createUser and createPost allocate new creation timestamps even after reusing an ID.
  if(String(u.createdAt ?? u.created_at)!==String(e.userBorn)
    || (p && String(p.createdAt)!==String(e.postBorn))) return null;
  const {rank,score,user_id,post_id}=e;
  return {rank,score,user_id,post_id,name:u.name,scid:u.scid,handle_id:u.handle_id,icon_data:u.icon_data,
    content:p?String(p.viewContent || p.content || '').slice(0,240):null};
}
function read(db,scope,metric,viewerId) {
  const days=[...(db.dailyRankingDays || [])].sort(([a],[b])=>a.localeCompare(b));
  const rows=[];
  for(const [day,{asOf,boards}] of days) {
    const b=boards[scope+'/'+metric];
    if(!b) continue;
    const own=(b.own.get(viewerId)||[]).map(e=>row(db,e)).find(Boolean);
    rows.push({kind:'own',day,as_of:asOf,...own});
    if(day===days.at(-1)[0]) for(const e of b.top) {
      const r=row(db,e); if(r) rows.push({kind:'top',day,as_of:asOf,...r});
    }
  }
  return rows;
}
function podium(db) {
  const day=[...(db.dailyRankingDays?.keys() || [])].sort().at(-1);
  if(!day) return [];
  return Object.entries(db.dailyRankingDays.get(day).boards).flatMap(([key,b])=>{
    const [scope,metric]=key.split('/');
    return b.top.slice(0,3).filter(e=>row(db,e)).map(e=>({scope,metric,rank:e.rank,user_id:e.user_id}));
  });
}
module.exports={refresh,read,podium};
