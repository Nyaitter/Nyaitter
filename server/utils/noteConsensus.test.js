'use strict';

const assert=require('node:assert/strict');
const {test}=require('node:test');
const {analyzeConsensus,buildOppositionGraph,credibleMajority}=require('./noteConsensus');

function votes(helpful,negative){
  return [...Array(helpful+negative)].map((_,i)=>({userId:i+1,helpful:i<helpful,weight:1,castAt:'2026-02-01T00:00:00.000Z'}));
}
function opposedHistory(count,split,{sameAuthor=false,samePost=false,oneNote=false}={}){
  const rows=[];
  for(let n=1;n<=(oneNote?1:4);n++)for(let id=1;id<=count;id++){
    rows.push({noteId:n,postId:samePost?10:n+10,noteAuthor:sameAuthor?100:n+100,userId:id,helpful:id<=split});
  }
  return rows;
}

test('歴史的に異なる二つの評価傾向の一方だけが支持しても公開根拠にならない',()=>{
  const v=votes(10,2),h=opposedHistory(v.length,10);
  const outcome=analyzeConsensus(v,h,1.3);
  assert.equal(outcome.overall.ratio,10/12);
  assert.equal(outcome.overall.positive,false);
  for(const item of v)item.helpful=true;
  assert.equal(analyzeConsensus(v,h,1.3).overall.positive,true);
  for(const item of v)item.helpful=item.userId>10;
  assert.equal(analyzeConsensus(v,h,1.3).overall.negative,false);
  for(const item of v)item.helpful=false;
  assert.equal(analyzeConsensus(v,h,1.3).overall.negative,true);
});
test('過去評価がない利用者も証拠として扱うが、少数の僅差には信頼下限を要求する',()=>{
  assert.equal(credibleMajority(5,7),false);
  assert.equal(credibleMajority(6,7),true);
  assert.equal(analyzeConsensus(votes(5,0),[],1.3).overall.positive,true);
  assert.equal(analyzeConsensus(votes(0,5),[],1.3).overall.negative,true);
  assert.equal(analyzeConsensus(votes(5,2),[],1.3).overall.positive,false);
});
test('同じ投稿・同じ著者・単一の評価履歴で対立を捏造できない',()=>{
  const v=votes(10,2);
  for(const options of [{sameAuthor:true},{samePost:true},{oneNote:true}]){
    const graph=buildOppositionGraph(v,opposedHistory(v.length,10,options));
    assert.ok([...graph.values()].every(group=>group.size===0));
    assert.equal(analyzeConsensus(v,opposedHistory(v.length,10,options),1.3).overall.positive,true);
  }
  assert.equal(analyzeConsensus(v,opposedHistory(v.length,10),1.3,[101,102]).overall.positive,true);
});
test('一人の反対は拒否権にならず、評価順に関わらず同じ結論',()=>{
  const v=votes(10,1),h=opposedHistory(v.length,10);
  assert.equal(analyzeConsensus(v,h,1.3).overall.positive,true);
  assert.deepEqual(analyzeConsensus([...v].reverse(),[...h].reverse(),1.3).overall,analyzeConsensus(v,h,1.3).overall);
});
test('後続評価の橋渡し要件を同時刻で区切り、同じ基準を使う',()=>{
  const v=votes(10,2),h=opposedHistory(v.length,10);
  v[0].castAt='2026-01-31T00:00:00.000Z';
  const result=analyzeConsensus(v,h,1.3);
  assert.equal(result.laterByUser.get(1).count,11);
  assert.equal(result.laterByUser.get(1).positive,false);
  assert.equal(result.laterByUser.get(2).count,0);
  for(const item of v)item.helpful=true;
  assert.equal(analyzeConsensus(v,h,1.3).laterByUser.get(1).positive,true);
});
