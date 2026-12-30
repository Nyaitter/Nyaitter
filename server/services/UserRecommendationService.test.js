'use strict';

// ゲスト向けおすすめユーザーが、新しい shadow／imposter ユーザーに
// 取得窓を占有されても空にならないことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { buildMemberRanker, getRecommendedUsers } = require('./UserRecommendationService');

const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);

test('本人と重複を除いて候補が1人なら、対象に含まれる場合だけ返す', async () => {
  const rank = await buildMemberRanker({}, 1, [1, '2', 2]);
  assert.deepEqual(rank([3, '2', 2, 1], 1), [2]);
  assert.deepEqual(rank([1, 3]), []);
  assert.deepEqual(rank(null), []);
});

async function setup() {
  const db = new InMemoryAdapter();
  const normals = [];
  for (let i = 0; i < 3; i += 1) {
    const user = await db.createUser({ name: `normal${i}` });
    db.users.get(user.id).created_at = new Date(BASE_TIME + i * 1000);
    normals.push(user);
  }
  for (let i = 0; i < 3; i += 1) {
    const user = await db.createUser({ name: `shadow${i}` });
    const stored = db.users.get(user.id);
    stored.shadow = true;
    stored.created_at = new Date(BASE_TIME + (10 + i) * 1000);
  }
  const imposter = await db.createUser({ name: 'imposter0', auth_provider: 'imposter' });
  db.users.get(imposter.id).created_at = new Date(BASE_TIME + 20 * 1000);
  return { db, normals };
}

test('おすすめユーザーは shadow と imposter が新しい側を占有しても適格ユーザーを返す', async () => {
  const { db, normals } = await setup();
  const users = await getRecommendedUsers(db, null, 3);
  assert.deepEqual(
    users.map((user) => user.id).sort((a, b) => a - b),
    normals.map((user) => user.id).sort((a, b) => a - b),
  );
});

test('アダプタのおすすめ取得は除外を LIMIT の前に適用する', async () => {
  const { db, normals } = await setup();
  const users = await db.getRecommendedUsers(3, null);
  assert.equal(users.length, 3);
  assert.deepEqual(
    users.map((user) => user.id).sort((a, b) => a - b),
    normals.map((user) => user.id).sort((a, b) => a - b),
  );
  assert.ok(users.every((user) => !user.shadow && user.auth_provider !== 'imposter'));
});

test('a single focused public author can outrank prolific unrelated posting, including a genre-only interest', async () => {
  const now=Date.now(), genre='gourmet', target=8, prolific=9;
  const posts=[{id:11,userId:target,createdAt:now-1000,tags:['spectra'],genres:[{id:genre,score:4}]},
    ...Array.from({length:6},(_,i)=>({id:i+1,userId:prolific,createdAt:now,tags:['weather']}))];
  const db={getRecentPostScoringRows:async()=>posts,
    getUserRecommendationProfile:async()=>({follows:[],affinities:[],genreAffinities:[{genre,score:12}]}),
    getUsersByIds:async ids=>ids.map(id=>({id})),
    getFollowRelationshipSnapshot:async()=>({followingIds:[],followerIds:[]})};
  assert.deepEqual((await getRecommendedUsers(db,1,2)).map(u=>u.id),[target,prolific]);
  const rankMembers=await buildMemberRanker(db,1,[prolific,target]);
  assert.deepEqual(rankMembers([prolific,target]),[target,prolific]);
});

test('scheduled, locked, restricted and shared posts cannot provide evidence for author discovery', async () => {
  const db=new InMemoryAdapter();
  for(let i=1;i<=3;i++) db.users.set(i,{id:i,settings:i===3?{lock:true}:{}});
  const rows=[{id:1,userId:1},{id:2,userId:2,scheduledAt:new Date()},{id:3,userId:2,lock:true},
    {id:4,userId:2,visibility:'private'},{id:5,userId:3},{id:6,userId:2,repostTo:1}];
  for(const row of rows) db.posts.set(row.id,row);
  db.postIdsNewest=rows.map(p=>p.id).reverse();
  assert.deepEqual((await db.getRecentPostScoringRows(1)).map(p=>p.id),[1]);
});
