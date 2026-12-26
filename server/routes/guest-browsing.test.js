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
require(require.resolve('dotenv',{paths:[Root]})).config=()=>({parsed:{}});
require(Root+'/server/utils/operatorControl.js').startOperatorControlServer=async()=>({socketPath:'not needed in HTTP fixture',close:async()=>{}});
const DB=require(Root+'/server/adapters/database/InMemoryAdapter.js');
const connect=DB.prototype.connect;
DB.prototype.connect=async function(...args){await connect.apply(this,args);
const user=await this.createUser({name:'TestUser',scid:'TestUser',auth_provider:'local'});
const key='attachments/'+user.id+'/clip.mp4';
const {mkdirSync,writeFileSync}=require('node:fs');
mkdirSync('uploads/attachments/'+user.id,{recursive:true});
writeFileSync('uploads/'+key,'fixture media');
await this.createPost({id:123,userId:user.id,content:${JSON.stringify(seed)},visibility:'public',attachments:[{id:'clip',key}]});
};require(Root+'/server/index.js');`;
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
      PATH:process.env.PATH,NODE_ENV:'test',DEV_BYPASS_AUTH:'true',PORT:String(port),DB_ADAPTER:'memory',STORAGE_ADAPTER:'local',FIXTURE_REPO:root,
      NYAITTER_HOST:'127.0.0.1',NYAITTER_API_ENDPOINT:apiPrefix,NYAITTER_CLIENT_PUBLIC_URL:api,FRONTEND_URL:'https://client.example.test',
      SHARE_PORT:String(share),NYAITTER_USER_FILES_ENDPOINT:'/assets',...(enabled?{GUEST_BROWSING_DISABLED:'true'}:{})
  },stdio:['ignore','pipe','pipe']});
  let output='';for(const stream of [child.stdout,child.stderr])stream.on('data',v=>output+=String(v));
  const req=(pathname,opts={})=>fetch(api+pathname,{signal:AbortSignal.timeout(5000),redirect:'manual',...opts});
  try {
    let ready=false;for(let i=0;i<80;i++){if(child.exitCode!==null || child.signalCode!==null)break;try{ready=(await req(p+'/health')).status===200;if(ready)break;}catch{} await sleep(50);}
    assert.ok(ready,'boot');
    const providers=await req(p+'/auth/providers'),settings=await providers.json();
    assert.equal(providers.status,200);assert.equal(settings.guestBrowsingAllowed,!enabled);assert.equal(settings.stageGuestAllowed,true);assert.equal(settings.inviteRequired,false);
    assert.equal(providers.headers.get('cache-control'),'no-store');
    const login=await req(p+'/auth/dev-login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'TestUser'})});
    assert.equal(login.status,200,JSON.stringify(await login.clone().json()));const user=(await login.json()).user;
    const cookie=login.headers.getSetCookie().find(s=>s.startsWith('nyaitter_session=')).split(';',1)[0];
    const token=decodeURIComponent(cookie.slice(cookie.indexOf('=')+1));
    const getEmbed='/oembed?url='+encodeURIComponent('https://client.example.test/posts/123');
    const paths=[p+'/posts/123',p+'/api/posts/123',p+'/posts/page?mode=search&order=oldest',p+'/posts?tab=all',p+'/users/'+user.id,p+'/ranking/followers',p+'/uploads/file?file_id=fixture',p+'/uploads/preview?file_id=fixture',p+'/uploads/download?file_id=fixture',getEmbed,'/api'+getEmbed];
    for(const endpoint of paths){
      const response=await req(endpoint);
      if(enabled){
        assert.equal(response.status,401,endpoint);
        assert.deepEqual(await response.json(),{error:'Login required',code:'GUEST_BROWSING_DISABLED'});
        assert.equal(response.headers.get('cache-control'),'private, no-store');
      } else {
        assert.notEqual(response.status,401,endpoint);
        if(endpoint===p+'/posts/123') assert.ok((await response.text()).includes(seed));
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
      enabled ? 'private, no-store' : 'public, no-cache, must-revalidate');
    const oldInline = await req(`/assets/${fileKey}`);
    assert.equal(await oldInline.text(), 'fixture media');
    assert.equal(oldInline.headers.get('cache-control'), 'public, no-cache, must-revalidate');
    const staticRes=await req('/assets/fixture.txt');assert.equal(staticRes.status,200);assert.equal(await staticRes.text(),'unchanged raw asset');
    if(enabled){
      const sharePost=await fetch(link+'/posts/123',{redirect:'manual',headers:{'user-agent':'Discordbot/2.0'}});
      assert.equal(sharePost.status,302);
      assert.equal(sharePost.headers.get('location'),'https://client.example.test/#post/123');
      assert.equal(sharePost.headers.get('cache-control'),'private, no-store');
      assert.ok(!(await sharePost.text()).includes(seed));
      // Stage の一覧とゲストセッションは閲覧制限中も使える。
      const stages=await req(p+'/calls/stages');
      assert.equal(stages.status,200);
      assert.ok(Array.isArray((await stages.json()).stages));
      const stage=await req(p+'/calls/stages/abc/guest-session',{method:'POST'});
      assert.notEqual(stage.status,401);
      assert.notEqual((await stage.json()).code,'GUEST_BROWSING_DISABLED');
      assert.equal((await req(p+'/posts/123',{method:'HEAD'})).status,401);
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
