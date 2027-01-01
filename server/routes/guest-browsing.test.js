'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const net = require('node:net');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../..');
const seed = '__NormalLocalGuestFixture__';
const publicId = '11111111-1111-4111-8111-111111111111';
const privateId = '22222222-2222-4222-8222-222222222222';
const missingId = '33333333-3333-4333-8333-333333333333';
const listName = '公開リスト <img src=x onerror=alert(1)>';
const browser = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';
const avatarWebp = 'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=';
const postWebp = 'UklGRjoAAABXRUJQVlA4IC4AAACQAQCdASoBAAEAAUAmJaACdLoAA5gA/vtV4/+lwf/S4P/pcH/pcH8bss4bpAAA';

async function grabPort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const closed = once(server, 'close');
  server.close();
  await closed;
  return port;
}

// 管理ソケットは HTTP のテスト対象ではない。
const stub = `const Root=process.env.FIXTURE_REPO;
const fs=require('node:fs');
const existsSync=fs.existsSync;
fs.existsSync=(file)=>file !== Root+'/page' && existsSync(file);
require(require.resolve('dotenv',{paths:[Root]})).config=()=>({parsed:{}});
require(Root+'/server/utils/operatorControl.js').startOperatorControlServer=async()=>({socketPath:'not needed in HTTP fixture',close:async()=>{}});
const DB=require(Root+'/server/adapters/database/InMemoryAdapter.js');
const connect=DB.prototype.connect;
DB.prototype.connect=async function(...args){await connect.apply(this,args);
let nextUserId=1;
this._allocateUserId=()=>nextUserId++;
const user=await this.createUser({name:'TestUser',scid:'TestUser',auth_provider:'local'});
await this.updateUserProfile(user.id,{handle_id:'public-profile',bio:'Public profile fixture'});
const locked=await this.createUser({name:'LockedAuthor',settings:{lock:true}});
await this.updateUserProfile(locked.id,{handle_id:'locked-profile',bio:'Hidden profile fixture'});
await this.createPost({id:124,userId:locked.id,content:'Hidden post fixture'});
for (const field of ['freeze','shadow']) {
  const hidden=await this.createUser({name:'Hidden profile fixture'});
  await this.updateUserProfile(hidden.id,{handle_id:field+'-profile',[field]:true});
}
for (const [id, isPublic] of [[${JSON.stringify(publicId)},true],[${JSON.stringify(privateId)},false]]) {
  await this.createGroup({id,ownerId:user.id,name:'Group fixture',visibility:isPublic?'open':'private'});
  await this.createSpace({id,ownerId:user.id,name:'Stage fixture',visibility:isPublic?'public':'private',stage_settings:{version:1,status:'live'}});
  await this.queryCollection('createList',id,user.id,${JSON.stringify(listName)},Number(!isPublic));
}
const key='attachments/'+user.id+'/clip.mp4';
const {mkdirSync,writeFileSync}=require('node:fs');
mkdirSync('uploads/attachments/'+user.id,{recursive:true});
writeFileSync('uploads/'+key,'fixture media');
const iconKey='attachments/'+user.id+'/11111111111111111111111111111111--n-dXBsb2FkLnBuZw.webp';
const imageKey='attachments/'+user.id+'/22222222222222222222222222222222--n-dXBsb2FkLnBuZw.webp';
writeFileSync('uploads/'+iconKey,Buffer.from(${JSON.stringify(avatarWebp)},'base64'));
writeFileSync('uploads/'+imageKey,Buffer.from(${JSON.stringify(postWebp)},'base64'));
await this.updateUserProfile(user.id,{icon_data:iconKey});
await this.createPost({id:125,userId:user.id,content:'Text post fixture'});
const attachment={id:'image01',key:imageKey,type:'image',name:'upload.png',width:640,height:480};
await this.createPost({id:126,userId:user.id,content:'Image post fixture',attachments:[attachment]});
await this.createPost({id:127,userId:user.id,content:'Masked fixture',attachments:[attachment],mask:true});
await this.createPost({id:128,userId:user.id,content:'Age fixture',attachments:[attachment],ageRating:1});
await this.createPost({id:123,userId:user.id,content:${JSON.stringify(seed)},visibility:'public',attachments:[{id:'clip',key}]});
};require(Root+'/server/index.js');`;

async function verifySharePreviewAccess(link, api, prefix, userId) {
  const headers = { 'user-agent': 'Twitterbot/1.0' };
  const readPage = async path => {
    const response = await fetch(link + path, { headers });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.doesNotMatch(html, /preview-media/);
    return {
      html,
      tags: Object.fromEntries([...html.matchAll(/<meta (?:name|property)="([^"]+)" content="([^"]+)" \/>/g)]
        .map(([, name, value]) => [name, value])),
    };
  };
  const key = `attachments/${userId}/22222222222222222222222222222222--n-dXBsb2FkLnBuZw.webp`;
  const avatarUrl = `${api}/attachments/${userId}/11111111111111111111111111111111--n-dXBsb2FkLnBuZw.webp`;
  const mediaUrl = `${api}${prefix}/uploads/file?file_id=${encodeURIComponent(key)}`;
  const clipUrl = `${api}${prefix}/uploads/file?file_id=${encodeURIComponent(`attachments/${userId}/clip.mp4`)}`;
  const checks = [
    ['/posts/125', avatarUrl, 'summary', 'Text post fixture'],
    ['/posts/126', mediaUrl, 'summary_large_image', 'Image post fixture'],
    ['/users/public-profile', avatarUrl, 'summary_large_image', 'Public profile fixture'],
  ];
  for (const [path, url, card, description] of checks) {
    const { html, tags } = await readPage(path);
    assert.equal(tags['og:image'], url);
    assert.equal(tags['twitter:image'], url);
    assert.equal(tags['twitter:card'], card);
    assert.equal(tags['og:description'], description);
    assert.equal(tags['twitter:title'], tags['og:title']);
    if (path.startsWith('/posts/')) {
      assert.match(html, /property="article:author"/);
      assert.match(html, /property="article:published_time"/);
      assert.match(tags['og:title'], /TestUser .* on Nyaitter/);
    } else {
      assert.equal(tags['og:title'], 'TestUser - Nyaitter');
    }
  }
  const clipPost = await readPage('/posts/123');
  assert.equal(clipPost.tags['og:image'], clipUrl);
  const storedProfile = await readPage('/users/' + userId);
  assert.equal(storedProfile.tags['og:image'], avatarUrl);
  for (const url of [mediaUrl, clipUrl, `${api}${prefix}/api/users/${userId}/icon`]) {
    const response = await fetch(url);
    assert.equal(response.status, 200, url);
    assert.doesNotMatch(url.endsWith('/icon') ? '' : response.headers.get('cache-control') || '', /public/);
    await response.arrayBuffer();
  }
  for (const path of [
    `/preview-media/users/${userId}/icon`,
    `/preview-media/posts/126?file_id=${encodeURIComponent(key)}`,
    `/preview-media/posts/123?file_id=${encodeURIComponent(`attachments/${userId}/clip.mp4`)}`,
  ]) {
    for (const origin of [link, api]) {
      const response = await fetch(origin + path);
      assert.notEqual(response.status, 200, origin + path);
      assert.doesNotMatch(response.headers.get('content-type') || '', /^(?:image|audio|video)\//);
      await response.arrayBuffer();
    }
  }
}
async function verifyShareLinks(link, userId) {
  const routes = [
    {
      paths: ['/groups/', '/group/'].map(prefix => prefix + publicId),
      missing: ['/groups/' + missingId, '/group/' + privateId],
      meta: /property="og:title" content="Group fixture/,
      hash: 'group/' + publicId,
    },
    {
      paths: ['/stages/', '/stage/', '/spaces/', '/space/', '/share/stages/'].map(prefix => prefix + publicId),
      missing: ['/stages/' + missingId, '/spaces/' + privateId],
      meta: /property="og:title" content="Stage fixture/,
      hash: 'stage/' + publicId,
    },
    {
      paths: ['/posts/123', '/post/123', '/@public-profile/posts/123', '/?post=123', '/page/posts/123', '/share/posts/123'],
      missing: ['/posts/999', '/post/124', '/@public-profile/posts/124', '/?post=124'],
      meta: /property="og:title" content="TestUser .* on Nyaitter"/,
      hash: 'post/123',
    },
    {
      paths: ['/users/' + userId, '/user/' + userId, '/@public-profile', '/share/users/public-profile'],
      missing: ['/users/999', '/@missing-profile', '/@freeze-profile', '/user/shadow-profile', '/share/users/locked-profile'],
      meta: /property="og:description" content="Public profile fixture"/,
      hash: 'profile/' + userId,
    },
  ];
  const crawlerAgents = ['Discordbot/2.0', 'Twitterbot/1.0', 'Slackbot-LinkExpanding 1.0', 'facebookexternalhit/1.1'];
  const read = (path, agent, method = 'GET') => fetch(link + path, {
    method,
    redirect: 'manual',
    headers: { 'user-agent': agent },
  });

  const locked = await read('/@locked-profile', crawlerAgents[0]);
  assert.equal(locked.status, 200);
  assert.equal(locked.headers.get('x-robots-tag'), 'noindex');
  assert.match(await locked.text(), /Hidden profile fixture/);
  const missingBrowser = await read('/posts/999', browser);
  assert.equal(missingBrowser.status, 302);
  assert.equal(missingBrowser.headers.get('location'), 'https://client.example.test/#post/999');
  assert.equal(missingBrowser.headers.get('cross-origin-opener-policy'), null);

  for (const { paths, missing, meta, hash } of routes) {
    for (const path of paths) {
      for (const agent of crawlerAgents) {
        const response = await read(path, agent);
        assert.equal(response.status, 200, `${agent} ${path}`);
        assert.equal(response.headers.get('location'), null);
        assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin');
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.match(response.headers.get('content-type'), /^text\/html/);
        assert.match(await response.text(), meta);
      }
      const response = await read(path, browser);
      assert.equal(response.status, 302, path);
      assert.equal(response.headers.get('location'), 'https://client.example.test/#' + hash);
      assert.equal(response.headers.get('cross-origin-opener-policy'), null, path);
      assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
      assert.ok(response.headers.get('content-security-policy'));
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      await response.text();
    }
    for (const path of missing) {
      for (const agent of crawlerAgents) {
        const response = await read(path, agent);
        assert.equal(response.status, 404, `${agent} ${path}`);
        assert.equal(response.headers.get('location'), null);
        assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin');
        assert.equal(await response.text(), 'Not Found');
      }
    }
    const head = await read(paths[0], crawlerAgents[0], 'HEAD');
    assert.equal(head.status, 200);
    assert.match(head.headers.get('content-type'), /^text\/html/);
    assert.equal(await head.text(), '');
    const browserHead = await read(paths[0], browser, 'HEAD');
    assert.equal(browserHead.status, 302);
    assert.equal(browserHead.headers.get('location'), 'https://client.example.test/#' + hash);
    assert.equal(browserHead.headers.get('cross-origin-opener-policy'), null);
    assert.equal(await browserHead.text(), '');
  }

  for (const agent of [crawlerAgents[0], browser]) {
    const response = await read('/share/lists/' + publicId, agent);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const html = await response.text();
    assert.match(html, /property="og:title" content="公開リスト &lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, /name="twitter:card" content="summary"/);
    assert.match(html, /TestUser \(@public-profile\)の公開リスト/);
    assert.doesNotMatch(html, /<img src=x/);
  }
  for (const id of [missingId, privateId]) {
    const response = await read('/share/lists/' + id, crawlerAgents[0]);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), 'Not Found');
  }
}

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function run(t, enabled, apiPrefix) {
  if (existsSync(path.join(root, 'server/config.json'))) {
    t.skip('ローカルの運用設定を使用しない');
    return;
  }
  const port=await grabPort(),share=await grabPort(),dir=mkdtempSync(path.join(tmpdir(),'nyaitter-guest-test-'));
  mkdirSync(path.join(dir,'uploads'));
  writeFileSync(path.join(dir,'uploads','fixture.txt'),'unchanged raw asset');
  const api='http://127.0.0.1:'+port,link='http://127.0.0.1:'+share,p=apiPrefix==='/'?'':apiPrefix;
  const child=spawn(process.execPath,['-e',stub],{cwd:dir,env:{
      PATH:process.env.PATH,NODE_PATH:process.env.NODE_PATH,NODE_ENV:'test',DEV_BYPASS_AUTH:'true',PORT:String(port),DB_ADAPTER:'memory',STORAGE_ADAPTER:'local',FIXTURE_REPO:root,
      NYAITTER_HOST:'127.0.0.1',NYAITTER_API_ENDPOINT:apiPrefix,NYAITTER_CLIENT_PUBLIC_URL:api,FRONTEND_URL:'https://client.example.test',
      POST_SHARE_PORT:String(share),POST_SHARE_URL:link,NYAITTER_USER_FILES_ENDPOINT:'/assets',...(enabled?{GUEST_BROWSING_DISABLED:'true'}:{})
  },stdio:['ignore','pipe','pipe']});
  let output='';for(const stream of [child.stdout,child.stderr])stream.on('data',v=>output+=String(v));
  const req=(pathname,opts={})=>fetch(api+pathname,{signal:AbortSignal.timeout(5000),redirect:'manual',...opts});
  try {
    let ready=false;for(let i=0;i<80;i++){if(child.exitCode!==null || child.signalCode!==null)break;try{ready=(await req(p+'/health')).status===200;if(ready)break;}catch{} await sleep(50);}
    assert.ok(ready,'boot');
    const providers=await req(p+'/auth/providers'),settings=await providers.json();
    assert.equal(providers.status,200);assert.equal(settings.guestBrowsingAllowed,!enabled);assert.equal(settings.stageGuestAllowed,true);assert.equal(settings.postProfileGuestAllowed,true);assert.equal(settings.inviteRequired,false);
    assert.equal(providers.headers.get('cache-control'),'no-store');
    const login=await req(p+'/auth/dev-login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'TestUser'})});
    assert.equal(login.status,200,JSON.stringify(await login.clone().json()));const user=(await login.json()).user;
    const cookie=login.headers.getSetCookie().find(s=>s.startsWith('nyaitter_session=')).split(';',1)[0];
    const token=decodeURIComponent(cookie.slice(cookie.indexOf('=')+1));
    const getEmbed='/oembed?url='+encodeURIComponent('https://client.example.test/posts/123');
    const publicPaths=[p+'/posts/123',p+'/api/posts/123',p+'/users/'+user.id,p+'/uploads/file?file_id=fixture',p+'/uploads/preview?file_id=fixture',p+'/uploads/download?file_id=fixture',getEmbed,'/api'+getEmbed];
    for(const endpoint of publicPaths){
      const response=await req(endpoint);
      assert.notEqual(response.status,401,endpoint);
      if(endpoint===p+'/posts/123') assert.ok((await response.text()).includes(seed));
    }
    if(enabled){
      const restrictedPaths=[
        p+'/posts',p+'/posts?tab=all',p+'/posts/page?mode=search&order=oldest',p+'/posts/page?mode=timeline',
        p+'/posts/search?q='+seed,p+'/posts/recommended',p+'/posts/trending',p+'/posts/ids',
        p+'/users/search?q=TestUser',p+'/users/recommended',p+'/users/me/mutes',p+'/users/logs',
        p+'/ranking/followers',p+'/groups',p+'/lists?owner_id='+user.id,p+'/url-cards',
      ];
      for(const endpoint of restrictedPaths){
        const response=await req(endpoint);
        assert.equal(response.status,401,endpoint);
        assert.deepEqual(await response.json(),{error:'Login required',code:'GUEST_BROWSING_DISABLED'});
        assert.equal(response.headers.get('cache-control'),'private, no-store');
      }
    }
    for(const headers of [{cookie},{authorization:'Bearer '+token}]){
      const readable=await req(p+'/posts/123',{headers});assert.equal(readable.status,200);
      assert.ok((await readable.text()).includes(seed));
      const ranks=await req(p+'/ranking/followers',{headers});assert.equal(ranks.status,200);
      if(enabled)assert.equal(ranks.headers.get('cache-control'),'private, no-store');
    }
    for (const [endpoint, body, available] of [
      ['/posts/hydrate', { post_ids: [123] }, 200],
      ['/posts/metrics', { post_ids: [123] }, 200],
      ['/posts/123/detail-view', {}, 204],
      ['/users/presence', { user_ids: [user.id] }, 200],
    ]) {
      const headers = { 'content-type': 'application/json' };
      const options = { method: 'POST', headers, body: JSON.stringify(body) };
      assert.equal((await req(p + endpoint, options)).status, enabled ? 401 : available, endpoint);
      const signedIn = await req(p + endpoint, {
        ...options, headers: { ...headers, authorization: 'Bearer ' + token },
      });
      assert.equal(signedIn.status, available, endpoint);
    }
    const e=await req(getEmbed,{headers:{cookie}});assert.equal(e.status,200,await e.clone().text());
    if(enabled)assert.equal(e.headers.get('cache-control'),'private, no-store');
    const fileKey = `attachments/${user.id}/clip.mp4`;
    const inline = await req(`${p}/uploads/file?file_id=${encodeURIComponent(fileKey)}`, {
      headers: { cookie, range: 'bytes=0-6' },
    });
    assert.equal(inline.status, 206);
    assert.equal(await inline.text(), 'fixture');
    assert.equal(inline.headers.get('cache-control'),
      enabled ? 'private, no-cache, must-revalidate' : 'public, no-cache, must-revalidate');
    const oldInline = await req(`/assets/${fileKey}`);
    assert.equal(await oldInline.text(), 'fixture media');
    assert.equal(oldInline.headers.get('cache-control'), 'public, no-cache, must-revalidate');
    const staticRes=await req('/assets/fixture.txt');assert.equal(staticRes.status,200);assert.equal(await staticRes.text(),'unchanged raw asset');
    if (apiPrefix === '/share') {
      for (const origin of [api, link]) {
        for (const agent of [browser, 'Discordbot/2.0']) {
          const response = await fetch(origin + p + '/posts/123', {
            headers: { 'user-agent': agent }, redirect: 'manual',
          });
          assert.equal(response.status, 200);
          assert.equal((await response.json()).post.content, seed);
        }
      }
    }
    if(enabled){
      await verifyShareLinks(link, user.id);
      await verifySharePreviewAccess(link, api, p, user.id);
      const preview = await fetch(link + '/share/users/public-profile', {
        headers: { 'user-agent': 'Discordbot/2.0' },
      });
      const discovery = new URL(/type="application\/json\+oembed" href="([^"]+)"/.exec(await preview.text())[1]);
      assert.equal(discovery.origin, link);
      assert.equal(discovery.pathname, '/api/oembed');
      assert.equal(discovery.searchParams.get('url'), link + '/users/public-profile');
      const guestProfileEmbed = await fetch(discovery);
      assert.equal(guestProfileEmbed.status, 200);
      assert.match((await guestProfileEmbed.json()).html, /Public profile fixture/);
      const profileEmbed = await fetch(discovery, { headers: { cookie } });
      assert.equal(profileEmbed.status, 200);
      assert.match((await profileEmbed.json()).html, /Public profile fixture/);
      const listResponse = await req(p + '/lists/' + publicId, {
        headers: { cookie, accept: 'application/json', 'user-agent': 'Discordbot/2.0' },
      });
      assert.equal(listResponse.status, 200);
      assert.equal((await listResponse.json()).name, listName);
      const apiResponse = await req(p + '/posts/123', { headers: { 'user-agent': 'Discordbot/2.0' } });
      assert.equal(apiResponse.status, 200);
      assert.equal(apiResponse.headers.get('cross-origin-opener-policy'), 'same-origin');
      assert.equal((await apiResponse.json()).post.content, seed);
      const shareApiResponse = await fetch(link + p + '/api/posts/123', {
        headers: { 'user-agent': 'Discordbot/2.0' },
        redirect: 'manual',
      });
      assert.equal(shareApiResponse.status, 200);
      assert.equal(shareApiResponse.headers.get('cross-origin-opener-policy'), 'same-origin');
      assert.equal((await shareApiResponse.json()).post.content, seed);
      // 閲覧制限中もポスト詳細・プロフィールの公開読み取りはゲストに開く。
      const detailPaths = [
        [`${p}/posts/123`, (json) => assert.equal(json.post.content, seed)],
        [`${p}/api/posts/123`, (json) => assert.equal(json.post.content, seed)],
        [`${p}/posts/123/thread`, (json) => assert.equal(json.post.content, seed)],
        [`${p}/posts/123/replies`, (json) => assert.ok(Array.isArray(json.replies))],
        [`${p}/posts/123/related`, (json) => assert.ok(Array.isArray(json.posts))],
        [`${p}/posts/123/activity`, (json) => assert.equal(json.success, true)],
        [`${p}/posts/123/quotes`, (json) => assert.ok(Array.isArray(json.quotes))],
        [`${p}/posts/123/reposts`, (json) => assert.ok(Array.isArray(json.reposts))],
        [`${p}/users/${user.id}`, (json) => assert.equal(json.user.handle_id, 'public-profile')],
        [`${p}/users/public-profile`, (json) => assert.equal(json.user.id, user.id)],
        [`${p}/users/@public-profile`, (json) => assert.equal(json.user.id, user.id)],
        [`${p}/users?ids=${user.id}`, (json) => {
          assert.equal(json.users.length, 1);
          assert.equal(json.users[0].email, undefined);
          assert.equal(json.users[0].settings, undefined);
        }],
        [`${p}/users/${user.id}/posts`, (json) => assert.ok(json.posts.some((post) => String(post.id) === '123'))],
        [`${p}/users/${user.id}/pin`, (json) => assert.ok('pin_id' in json)],
        [`${p}/users/${user.id}/counts`, (json) => assert.ok('follower_count' in json)],
        [`${p}/users/${user.id}/media`, (json) => assert.ok(Array.isArray(json.media_items))],
        [`${p}/users/${user.id}/groups`, (json) => assert.ok(Array.isArray(json.groups))],
        [`${p}/users/${user.id}/is-lock`, (json) => assert.equal(json.lock, false)],
        [`${p}/users/${user.id}/icon`, () => {}],
        [`${p}/posts/page?mode=profile&user_id=${user.id}`, (json) => assert.ok(json.posts.some((post) => String(post.id) === '123'))],
      ];
      for (const [endpoint, check] of detailPaths) {
        const response = await req(endpoint);
        assert.equal(response.status, 200, endpoint);
        if (endpoint.endsWith('/icon')) continue;
        check(await response.json());
      }
      // 鍵垢・非公開の投稿はゲストに返さない。
      const likesList = await req(`${p}/posts/123/likes`);
      assert.equal(likesList.status, 403);
      for (const endpoint of [`${p}/posts/124`, `${p}/posts/124/thread`, `${p}/posts/124/replies`]) {
        const response = await req(endpoint);
        assert.notEqual(response.status, 200, endpoint);
        assert.doesNotMatch(await response.text(), /Hidden post fixture/);
      }
      const lockedProfile = await req(`${p}/users/locked-profile`);
      assert.equal(lockedProfile.status, 200);
      assert.equal((await lockedProfile.json()).user.visibility.posts, 'followers_only');
      for (const endpoint of [
        `${p}/posts/page?mode=profile&user_id=2`,
        `${p}/users/locked-profile/posts`,
      ]) {
        const response = await req(endpoint);
        assert.equal(response.status, 200, endpoint);
        assert.doesNotMatch(await response.text(), /Hidden post fixture/);
      }
      // 一覧・検索・ランキングなどの制限は残す。
      for (const endpoint of [
        `${p}/posts/page?mode=timeline`, `${p}/posts/search?q=fixture`, `${p}/users/search?q=TestUser`,
        `${p}/users/${user.id}/status`,
      ]) {
        const response = await req(endpoint);
        assert.equal(response.status, 401, endpoint);
        assert.equal((await response.json()).code, 'GUEST_BROWSING_DISABLED');
      }
      // Stage の一覧とゲストセッションは閲覧制限中も使える。
      const stages=await req(p+'/calls/stages');
      assert.equal(stages.status,200);
      assert.ok(Array.isArray((await stages.json()).stages));
      const stage=await req(p+'/calls/stages/abc/guest-session',{method:'POST'});
      assert.notEqual(stage.status,401);
      assert.notEqual((await stage.json()).code,'GUEST_BROWSING_DISABLED');
      assert.equal((await req(p+'/posts/123',{method:'HEAD'})).status,200);
    }

  } catch (err) {
    t.diagnostic(output.split('\n').slice(-20).join('\n'));
    throw err;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit');
      child.kill('SIGTERM');
      await done;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}
test('ゲスト制限は既定で無効', (t) => run(t, false, '/server'));
test('ゲスト制限中もログインと共有リンクが使える', (t) => run(t, true, '/server'));
test('ルート直下の API にもゲスト制限を適用する', (t) => run(t, true, '/'));
test('共有パスと重なる API 接頭辞でも既存 API を使える', (t) => run(t, false, '/share'));
