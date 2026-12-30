'use strict';

const MIN_SHARED_POSTS = 3;
const DISAGREEMENT_RATIO = 2 / 3;
const MIN_OPPOSITION_VOTES = 2;
const BRIDGE_SUPPORT = 0.6;
const CONFIDENCE_Z = 1.281551565545; // One-sided 90% Wilson bound.

function popcount(value) {
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  return (((value + (value >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function buildOppositionGraph(votes, histories, excludedAuthors = []) {
  const ids=votes.map(vote=>Number(vote.userId));
  const voters=new Set(ids), excluded=new Set(excludedAuthors.map(Number));
  const notes=new Map();
  for(const row of histories||[]){
    if(!voters.has(Number(row.userId))||excluded.has(Number(row.noteAuthor)))continue;
    notes.set(Number(row.noteId),row);
  }
  // One prior note per author and post is shared by all comparisons; repeated notes cannot manufacture history.
  const selected=new Map(),posts=new Set(),authors=new Set();
  for(const [noteId,row] of [...notes].sort((a,b)=>b[0]-a[0])){
    const postId=Number(row.postId),author=Number(row.noteAuthor);
    if(posts.has(postId)||authors.has(author))continue;
    selected.set(noteId,selected.size);posts.add(postId);authors.add(author);
  }
  const width=Math.ceil(selected.size/32);
  const neighbors=new Map(ids.map(id=>[id,new Set()]));
  if(selected.size<MIN_SHARED_POSTS)return neighbors;
  const patterns=new Map(ids.map(id=>[id,{present:new Uint32Array(width),positive:new Uint32Array(width)}]));
  for(const row of histories||[]){
    const bit=selected.get(Number(row.noteId)),pattern=patterns.get(Number(row.userId));
    if(bit===undefined||!pattern)continue;
    const index=bit>>>5,mask=1<<(bit&31);
    pattern.present[index]|=mask;
    if(row.helpful)pattern.positive[index]|=mask;
  }
  const vectors=ids.map(id=>patterns.get(id));
  for(let i=0;i<ids.length;i++)for(let j=i+1;j<ids.length;j++){
    const first=vectors[i],second=vectors[j];let overlap=0,differences=0;
    for(let k=0;k<width;k++){
      const common=first.present[k]&second.present[k];
      overlap+=popcount(common);
      differences+=popcount(common&(first.positive[k]^second.positive[k]));
    }
    if(overlap>=MIN_SHARED_POSTS && differences/overlap>=DISAGREEMENT_RATIO){
      neighbors.get(ids[i]).add(ids[j]);neighbors.get(ids[j]).add(ids[i]);
    }
  }
  return neighbors;
}

function credibleMajority(support,total) {
  if(!total)return false;
  const p=support/total,z=CONFIDENCE_Z,z2=z*z;
  const lower=(p+z2/(2*total)-z*Math.sqrt((p*(1-p)+z2/(4*total))/total))/(1+z2/total);
  return lower>0.5;
}

// Only a neighborhood supported by at least two historically disagreeing voters is evaluated.
// Neither a single rating nor a single historical disagreement can veto an outcome.
function createConsensusAccumulator(neighbors,maxWeight) {
  const active=new Set();
  const groups=new Map([...neighbors.keys()].map(id=>[id,{total:0,helpful:0}]));
  let count=0, helpful=0, weight=0, helpfulWeight=0, againstPositive=0, againstNegative=0;
  const positiveBlocked=g=>g.total>=MIN_OPPOSITION_VOTES && g.helpful/g.total<BRIDGE_SUPPORT;
  const negativeBlocked=g=>g.total>=MIN_OPPOSITION_VOTES && (g.total-g.helpful)/g.total<BRIDGE_SUPPORT;
  const change=(g,sign)=>{
    againstPositive+=Number(positiveBlocked(g))*sign;
    againstNegative+=Number(negativeBlocked(g))*sign;
  };
  return {
    add(vote){
      const id=Number(vote.userId);
      if(active.has(id)||!groups.has(id))return;
      active.add(id);count++;helpful+=Number(vote.helpful);
      const w=Math.min(maxWeight,Number(vote.weight)||1);
      weight+=w;if(vote.helpful)helpfulWeight+=w;
      change(groups.get(id),1);
      for(const other of neighbors.get(id)){
        const g=groups.get(other);
        if(active.has(other))change(g,-1);
        g.total++;g.helpful+=Number(vote.helpful);
        if(active.has(other))change(g,1);
      }
    },
    result(){
      const ratio=count?helpful/count:0,weightedRatio=weight?helpfulWeight/weight:0;
      return {
        count,ratio,weightedRatio,
        positive:againstPositive===0&&credibleMajority(helpful,count),
        negative:againstNegative===0&&credibleMajority(count-helpful,count),
      };
    },
  };
}

function analyzeConsensus(votes,histories,maxWeight,excludedAuthors=[]) {
  const neighbors=buildOppositionGraph(votes,histories,excludedAuthors);
  const accumulator=createConsensusAccumulator(neighbors,maxWeight);
  const laterByUser=new Map();
  const ordered=[...votes].sort((a,b)=>Date.parse(b.castAt)-Date.parse(a.castAt)||a.userId-b.userId);
  for(let i=0;i<ordered.length;){
    const start=i,date=Date.parse(ordered[i].castAt);
    while(i<ordered.length && Date.parse(ordered[i].castAt)===date)i++;
    const later=accumulator.result();
    // Equal timestamps provide no strictly later evidence.
    for(let j=start;j<i;j++)laterByUser.set(Number(ordered[j].userId),later);
    for(let j=start;j<i;j++)accumulator.add(ordered[j]);
  }
  return {overall:accumulator.result(),laterByUser};
}

module.exports={buildOppositionGraph,analyzeConsensus,credibleMajority};
