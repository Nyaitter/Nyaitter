'use strict';
const { test }=require('node:test');
const assert=require('node:assert/strict');
const { once }=require('node:events');
const crypto=require('node:crypto');
const express=require('express');
const {Pool}=require('pg');
const {Client,StreamableHTTPClientTransport}=require('@modelcontextprotocol/client');
const config=require('../config');
const PostgresAdapter=require('../adapters/database/postgres/PostgresAdapter');
const SessionManager=require('../services/auth/SessionManager');
const BotTokenManager=require('../services/auth/BotTokenManager');
const NyaitterAuthManager=require('../services/auth/NyaitterAuthManager');
const {createAppScopeGuard}=require('../middleware/appScopeGuard');
const {requireAuth,csrfProtection,apiCachePolicy}=require('../middleware/auth');
const api=require('../utils/ApiRegistry');
const {createGate,createEndpoint,bindingRoutes,oauth}=require('./index');
const {operations}=require('./catalog');
const {oauthInternal}=require('./oauthContext');

const callback='https://client-one.example.test/callback';
const verifier=()=>crypto.randomBytes(48).toString('base64url');
const challenge=v=>crypto.createHash('sha256').update(v).digest('base64url');
const endpoint=process.env.MCP_OAUTH_TEST_DATABASE_URL;

test('OAuth metadata pins a canonical resource and rejects unsafe configured origins',()=>{
  const env={NYAITTER_MCP_PUBLIC_URL:'https://mcp.example.test/mcp',NYAITTER_MCP_CLIENT_URL:'https://client.example.test/'};
  const settings=oauth.oauthConfig(env,{server:{apiEndpoint:'/server'},client:{}});
  assert.equal(settings.issuer,'https://mcp.example.test');
  assert.equal(settings.metadataPath,'/.well-known/oauth-protected-resource/mcp');
  assert.equal(oauth.protectedMetadata(settings).resource,env.NYAITTER_MCP_PUBLIC_URL);
  assert.deepEqual(oauth.authorizationMetadata(settings).code_challenge_methods_supported,['S256']);
  assert.equal(oauth.authorizationMetadata(settings).authorization_response_iss_parameter_supported,true);
  assert.ok(oauth.scopesSupported().includes('imposters:manage'));
  assert.ok(!oauth.scopesSupported().includes('login-methods:request'));
  assert.equal(oauth.matchesHost('evil.test',settings),false);
  assert.equal(oauth.matchesHost('mcp.example.test@evil.test',settings),false);
  assert.throws(()=>oauth.oauthConfig({...env,NYAITTER_MCP_PUBLIC_URL:'http://mcp.example.test/mcp'},{server:{apiEndpoint:'/server'},client:{}}));
  for(const valid of ['https://any-provider.example.test/callback','https://another.example.test/r/123?app=one','http://127.0.0.1:5001/callback']) assert.equal(oauth.validRedirectUri(valid),true,valid);
  for(const bad of ['http://external.example.test/callback','javascript:alert(1)','https://example.test/callback#','https://user@example.test/callback','https://example.test/callback?code=old','https://example.test/callback?%73tate=old','https://example.test\\evil','https://example.test/%xx','http://2130706433/callback','/callback']) assert.equal(oauth.validRedirectUri(bad),false,bad);
  assert.equal(oauth.validPublicOrigin('https://independent.example.test'),true);
  for(const bad of ['null','https://example.test/path','http://external.example.test','https://user@example.test'])assert.equal(oauth.validPublicOrigin(bad),false);

});

test('root metadata advertises an identifier the official SDK accepts at the configured root', async () => {
  const { selectResourceURL } = require('@modelcontextprotocol/client');
  const settings=oauth.oauthConfig({NYAITTER_MCP_PUBLIC_URL:'https://mcp.example.test/mcp',NYAITTER_MCP_CLIENT_URL:'https://client.example.test/'},{server:{apiEndpoint:'/server'},client:{}});
  const canonical=oauth.protectedMetadata(settings);
  await assert.rejects(()=>selectResourceURL(settings.issuer,{},canonical), /does not match expected/);
  const root=oauth.protectedMetadata(settings,settings.issuer);
  assert.equal((await selectResourceURL(settings.issuer,{},root)).origin,settings.issuer);
  assert.equal((await selectResourceURL(settings.issuer+'/',{},root)).origin,settings.issuer);
  assert.equal((await selectResourceURL(settings.resource,{},canonical)).href,settings.resource);
  assert.deepEqual(oauth.requestAudiences(settings,'/'),[settings.issuer,settings.resource]);
  assert.deepEqual(oauth.requestAudiences(settings,'/mcp'),[settings.resource]);
});

test('native PostgreSQL OAuth authorization, exact client/resource/PKCE, scoped MCP and revocation', {skip:!endpoint}, async t=>{
  assert.ok(['127.0.0.1','localhost'].includes(new URL(endpoint).hostname),'test DB must be local');
  const db=new PostgresAdapter({});
  const pool=new Pool({connectionString:endpoint,max:8});db.pool=pool;t.after(()=>pool.end());
  const owner=await db.createUser({name:'OAuth owner'}),other=await db.createUser({name:'OAuth other'});
  const session=await new SessionManager({dbAdapter:db}).createSession(owner.id);
  const bot=await new BotTokenManager({dbAdapter:db}).createBotToken(owner.id);
  const app=express(); app.locals.dbAdapter=db;
  const {InboxWakeups}= {InboxWakeups:require('../services/realtime/InboxWakeups')};
  app.locals.realtime={inboxWakeups:new InboxWakeups()};
  const http=app.listen(0,'127.0.0.1');await once(http,'listening');t.after(()=>{http.closeAllConnections();http.close();});
  const origin=`http://127.0.0.1:${http.address().port}`,url=`${origin}/mcp`;
  const envKeys=['NYAITTER_MCP_ENABLED','NYAITTER_MCP_PUBLIC_URL','NYAITTER_MCP_CLIENT_URL'];
  const saved=Object.fromEntries(envKeys.map(k=>[k,process.env[k]]));t.after(()=>{for(const k of envKeys){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];}});
  Object.assign(process.env,{NYAITTER_MCP_ENABLED:'true',NYAITTER_MCP_PUBLIC_URL:url,NYAITTER_MCP_CLIENT_URL:`${origin}/`});
  const settings=oauth.oauthConfig();
  oauth.registerRoutes(app,settings);
  const prefix='/api',apiPath=suffix=>prefix+suffix;
  const bindings=bindingRoutes(apiPath,settings);
  const gate=createGate(new Set(),new Set(['127.0.0.1']),settings);
  for(const {path,guard} of bindings)app.all(path,...guard,gate);
  app.use(express.json({limit:'128kb'})); app.use(apiCachePolicy,csrfProtection);
  const sent=[],deleted=[];const posts=api.createRouter({tag:'posts',basePath:'/posts'});
  posts.get({path:'/search',summary:'Search fixture',auth:'optional'},requireAuth,(req,res)=>res.json({id:req.user.id,query:req.query.q}));
  posts.post({path:'/',summary:'Create fixture',auth:'required'},requireAuth,(req,res)=>{sent.push({id:req.user.id,body:req.body.content});res.json({post:sent.at(-1)});});
  posts.delete({path:'/:id',summary:'Delete fixture',auth:'required'},requireAuth,(req,res)=>{deleted.push(req.params.id);res.json({success:true});});
  app.use(apiPath('/posts'),createAppScopeGuard('posts'),posts);
  app.use(apiPath('/auth'),require('../routes/auth'));
  app.use(apiPath('/notifications'),createAppScopeGuard('notifications'),require('../routes/notifications'));
  app.use(apiPath('/imposters'),createAppScopeGuard('imposters'),require('../routes/imposters'));
  app.use(apiPath('/nyaitter-auth'),require('../routes/nyaitterAuth'));
  const mcpEndpoint=createEndpoint({apiPath,operations,env:{},settings});
  for(const {path,guard} of bindings)app.post(path,...guard,...mcpEndpoint);
  app.post('/',(req,res)=>res.json({ordinaryRoot:true}));
  const json=(path,method,body,token)=>fetch(origin+path,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:body===undefined?undefined:JSON.stringify(body),redirect:'manual'});
  const form=(path,body,authorization)=>fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',...(authorization?{Authorization:authorization}:{})},body:new URLSearchParams(body),redirect:'manual'});
  const mcpProbe=await json('/mcp','POST',{jsonrpc:'2.0',id:1,method:'ping'});
  assert.equal(mcpProbe.status,401);assert.match(mcpProbe.headers.get('WWW-Authenticate'),/resource_metadata=/);
  const rootProbe=await json('/','POST',{jsonrpc:'2.0',id:1,method:'ping'});
  assert.equal(rootProbe.status,401);
  assert.match(rootProbe.headers.get('WWW-Authenticate'),new RegExp(oauth.ROOT_METADATA_PATH+'"'));
  assert.notEqual(rootProbe.headers.get('WWW-Authenticate'),mcpProbe.headers.get('WWW-Authenticate'));
  assert.equal((await (await fetch(origin+oauth.ROOT_METADATA_PATH)).json()).resource,origin);
  assert.equal((await (await fetch(origin+oauth.ROOT_METADATA_PATH+'/')).json()).resource,origin);
  const ordinaryRoot=await new Promise((resolve,reject)=>{const r=require('node:http').request(origin+'/',{method:'POST',headers:{Host:'ordinary.example.test','Content-Type':'application/json'}},response=>{let body='';response.on('data',d=>body+=d);response.on('end',()=>resolve({status:response.statusCode,body}));});r.on('error',reject);r.end('{}');});
  assert.equal(ordinaryRoot.status,200);assert.equal(JSON.parse(ordinaryRoot.body).ordinaryRoot,true);

  const callbackOrigin=new URL(callback).origin;
  const browserProbe=await fetch(url,{method:'POST',headers:{Origin:callbackOrigin,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'ping'})});
  assert.equal(browserProbe.status,401);
  assert.equal(browserProbe.headers.get('access-control-allow-origin'),callbackOrigin);
  assert.match(browserProbe.headers.get('access-control-expose-headers'),/WWW-Authenticate/);
  assert.equal(browserProbe.headers.get('access-control-allow-credentials'),null);
  const preflight=await fetch(url,{method:'OPTIONS',headers:{Origin:callbackOrigin,'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'authorization,content-type,mcp-protocol-version'}});
  assert.equal(preflight.status,204);
  assert.match(preflight.headers.get('access-control-allow-methods'),/GET/);
  assert.equal(preflight.headers.get('access-control-allow-credentials'),null);
    const publicProbe=await fetch(url,{method:'POST',headers:{Origin:'https://independent.example.test','Content-Type':'application/json'},body:'{}'});
  assert.equal(publicProbe.status,401);
  assert.equal(publicProbe.headers.get('access-control-allow-origin'),'https://independent.example.test');
  const rejected=await fetch(url,{method:'POST',headers:{Origin:'null','Content-Type':'application/json'},body:'{}'});
  assert.equal(rejected.status,403);

  assert.equal((await fetch(origin+'/.well-known/oauth-protected-resource/mcp')).status,200);
  assert.deepEqual((await (await fetch(origin+'/.well-known/oauth-authorization-server')).json()).code_challenge_methods_supported,['S256']);
  assert.equal((await json('/oauth/register','POST',{redirect_uris:['http://evil.test/redirect'],token_endpoint_auth_method:'none'})).status,400);
  assert.equal((await json('/oauth/register','POST',{redirect_uris:['https://evil.test/redirect?code=collision'],token_endpoint_auth_method:'none'})).status,400);
  const independentCallback='https://independent.example.test/r/app?flow=integration';
  const independent=await json('/oauth/register','POST',{redirect_uris:[independentCallback,'https://other.example.test/return'],client_name:'Independent fixture',token_endpoint_auth_method:'none'});
  assert.equal(independent.status,201);
  const independentClient=(await independent.json()).client_id;
  const independentVerifier=verifier(),independentState='independent-state';
  const authParams={client_id:independentClient,response_type:'code',redirect_uri:independentCallback,resource:url,scope:'profile:read',state:independentState,code_challenge:challenge(independentVerifier),code_challenge_method:'S256'};
  const independentConsent=await fetch(origin+'/oauth/authorize?'+new URLSearchParams(authParams),{redirect:'manual'});
  assert.equal(independentConsent.status,302);
  const independentRequest=new URLSearchParams(new URL(independentConsent.headers.get('location')).hash.split('?')[1]).get('request_id');
  const independentApproval=await json(`${prefix}/nyaitter-auth/approve`,'POST',{request_id:independentRequest,granted_scopes:['profile:read']},session.token);
  assert.equal(independentApproval.status,200);
  const independentReturn=new URL((await independentApproval.json()).redirect_uri);
  assert.equal(independentReturn.origin,'https://independent.example.test');
  assert.equal(independentReturn.searchParams.get('flow'),'integration');
  assert.equal(independentReturn.searchParams.get('state'),independentState);
  const independentToken=await form('/oauth/token',{grant_type:'authorization_code',client_id:independentClient,redirect_uri:independentCallback,resource:url,code_verifier:independentVerifier,code:independentReturn.searchParams.get('code')});
  assert.equal(independentToken.status,200);
  const independentGrant=await independentToken.json();
  const independentTransport=await fetch(origin+'/',{method:'POST',headers:{Origin:'https://independent-app.example.test',Authorization:'Bearer '+independentGrant.access_token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:47,method:'tools/list',params:{}})});
  assert.equal(independentTransport.status,200);
  const noConsentError=await fetch(origin+'/oauth/authorize?'+new URLSearchParams({...authParams,code_challenge_method:'plain'}),{redirect:'manual'});
  assert.equal(noConsentError.status,400);assert.equal(noConsentError.headers.get('location'),null);

  const reg=await json('/oauth/register','POST',{redirect_uris:[callback],client_name:'MCP fixture',token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code']});
  assert.equal(reg.status,201);const client=(await reg.json()).client_id;assert.ok(client);
  const another=(await (await json('/oauth/register','POST',{redirect_uris:[callback],token_endpoint_auth_method:'none'})).json()).client_id;
  const v=verifier(),state='unique-state',scope='profile:read posts:read notifications:read imposters:manage';
  const makeAuth=(changes={})=>origin+'/oauth/authorize?'+new URLSearchParams({client_id:client,response_type:'code',redirect_uri:callback,resource:url,scope,state,code_challenge:challenge(v),code_challenge_method:'S256',...changes});
  for(const bad of [{redirect_uri:'https://evil.test/'},{resource:'https://evil.test/mcp'},{code_challenge_method:'plain'},{state:''},{scope:'login-methods:request'}]){
    const r=await fetch(makeAuth(bad),{redirect:'manual'});assert.equal(r.status,400);
    assert.equal(r.headers.get('location'),null);
  }
  const auth=await fetch(makeAuth(),{redirect:'manual'});assert.equal(auth.status,302);const location=new URL(auth.headers.get('Location'));assert.equal(location.origin,origin);
  const id=new URLSearchParams(location.hash.split('?')[1]).get('request_id');assert.ok(id.startsWith('mcp_req_'));
  const request=await (await json(`${prefix}/nyaitter-auth/requests/${id}`,'GET',undefined,session.token)).json();assert.equal(request.request.can_pass_through,false);
  assert.ok(request.request.scopes.some(s=>s.scope==='continuous_access'));assert.equal(request.request.publisher,new URL(callback).origin);
  assert.equal((await json(`${prefix}/nyaitter-auth/approve`,'POST',{request_id:id,granted_scopes:['profile:read']})).status,401);
  assert.equal((await json(`${prefix}/nyaitter-auth/approve`,'POST',{request_id:id,granted_scopes:['profile:read']},bot.token)).status,403);
  assert.equal((await json(`${prefix}/nyaitter-auth/auto-pass`,'POST',{request_id:id},session.token)).status,400);
  assert.equal((await json(`${prefix}/nyaitter-auth/approve`,'POST',{request_id:id,granted_scopes:['profile:read','posts:write']},session.token)).status,400);
  const selected=[...scope.split(' '),'continuous_access'];
  const approvals=await Promise.all([1,2].map(()=>json(`${prefix}/nyaitter-auth/approve`,'POST',{request_id:id,granted_scopes:selected},session.token)));
  assert.equal(approvals.filter(r=>r.status===200).length,1);
  const approved=await approvals.find(r=>r.status===200).json();const redirect=new URL(approved.redirect_uri);
  assert.equal(redirect.origin,new URL(callback).origin);assert.equal(redirect.searchParams.get('state'),state);assert.equal(redirect.searchParams.get('iss'),origin);assert.equal(redirect.searchParams.has('token'),false);
  const code=redirect.searchParams.get('code');assert.ok(code.startsWith('mcp_code_'));
  const codeFields={grant_type:'authorization_code',client_id:client,code,redirect_uri:callback,resource:url,code_verifier:v};
  for(const invalid of [{code_verifier:verifier()},{redirect_uri:'https://evil.test/'},{client_id:another},{resource:'https://evil.test/mcp'}])assert.equal((await form('/oauth/token',{...codeFields,...invalid})).status,400);
  const race=await Promise.all([1,2].map(()=>form('/oauth/token',codeFields)));assert.equal(race.filter(r=>r.status===200).length,1);
  const grant=await race.find(r=>r.status===200).json();assert.equal(grant.token_type,'Bearer');assert.ok(grant.access_token.startsWith('nymcp_'));assert.ok(grant.refresh_token.startsWith('nymcpr_'));assert.equal(grant.scope,scope);
  assert.equal((await json(`${prefix}/auth/me`,'GET',undefined,grant.access_token)).status,401);
  assert.equal(await oauth.validateAccessToken(db,'https://different.test/mcp',grant.access_token),null);
  const connect=async token=>{const c=new Client({name:'oauth-fixture',version:'1.0.0'});await c.connect(new StreamableHTTPClientTransport(new URL(url),{requestInit:{headers:{authorization:'Bearer '+token}}}));t.after(()=>c.close());return c;};
  const mcp=await connect(grant.access_token);
  const call=(name,args)=>mcp.callTool({name:'nyaitter_'+name,arguments:args});
  assert.equal((await call('read',{operation:'users_me'})).structuredContent.data.user.id,owner.id);
  assert.equal((await call('read',{operation:'posts_search',query:{q:'fixture'}})).structuredContent.data.id,owner.id);
  assert.equal((await call('write',{operation:'posts_create',confirm:'posts_create',body:{content:'forbidden'}})).structuredContent.code,'INSUFFICIENT_SCOPE');assert.equal(sent.length,0);
  const scopedTools=(await mcp.listTools()).tools;
  assert.ok(scopedTools.some(tool=>tool.name==='nyaitter_watch'));
  assert.equal(scopedTools.find(tool=>tool.name==='nyaitter_destructive').annotations.destructiveHint,true);
  const oldBot=await connect(bot.token);
  assert.ok(!(await oldBot.listTools()).tools.some(tool=>['nyaitter_write','nyaitter_destructive'].includes(tool.name)));
  assert.equal((await oldBot.callTool({name:'nyaitter_describe',arguments:{operation:'posts_create'}})).structuredContent.blocked,'DISABLED_BY_SERVER');
  assert.deepEqual((await call('watch',{kind:'notifications',timeoutMs:0})).structuredContent,{kind:'notifications',state:'snapshot',latestId:null});
  assert.equal((await call('read',{operation:'imposters_list'})).isError,false);
  const apps=await (await json(`${prefix}/nyaitter-auth/authorized-apps`,'GET',undefined,session.token)).json();const row=apps.apps.find(a=>a.app_id.startsWith('mcp-oauth:'));assert.ok(row);assert.equal(row.has_continuous_access,true);
  assert.equal((await json(`${prefix}/nyaitter-auth/authorized-apps/${row.id}`,'PATCH',{scopes:[...selected,'posts:write']},session.token)).status,403);
  const refreshFields={grant_type:'refresh_token',client_id:client,resource:url,refresh_token:grant.refresh_token};
  assert.equal((await form('/oauth/token',{...refreshFields,scope:'posts:write'})).status,400);
  const refreshRace=await Promise.all([1,2].map(()=>form('/oauth/token',refreshFields)));assert.equal(refreshRace.filter(r=>r.status===200).length,1);
  const refreshed=await refreshRace.find(r=>r.status===200).json();assert.ok(refreshed.access_token!==grant.access_token);assert.ok(refreshed.refresh_token!==grant.refresh_token);
  assert.equal(await oauth.validateAccessToken(db,url,grant.access_token),null);
  const reduced=await json(`${prefix}/nyaitter-auth/authorized-apps/${row.id}`,'PATCH',{scopes:['profile:read','continuous_access']},session.token);assert.equal(reduced.status,200);
  const current=await oauth.validateAccessToken(db,url,refreshed.access_token);assert.ok(current);assert.ok(!current.scopes.includes('posts:read'));
  assert.equal((await json(`${prefix}/nyaitter-auth/authorized-apps/${row.id}`,'DELETE',undefined,(await new SessionManager({dbAdapter:db}).createSession(other.id)).token)).status,200);
  assert.ok(await oauth.validateAccessToken(db,url,refreshed.access_token));
  assert.equal((await json(`${prefix}/nyaitter-auth/authorized-apps/${row.id}`,'DELETE',undefined,session.token)).status,200);
  assert.equal(await oauth.validateAccessToken(db,url,refreshed.access_token),null);
  assert.equal((await form('/oauth/token',{...refreshFields,refresh_token:refreshed.refresh_token})).status,400);
  // Denial and expiry must not issue any token; neither survives a replay.
  const initiateFor=async (clientId,requestedScope='profile:read')=>{
    const proof=verifier(),nonce=crypto.randomBytes(16).toString('hex');
    const consentUrl=await oauth.initiate(db,settings,{client_id:clientId,response_type:'code',redirect_uri:callback,resource:url,scope:requestedScope,state:nonce,code_challenge:challenge(proof),code_challenge_method:'S256'});
    const requestId=new URLSearchParams(new URL(consentUrl).hash.split('?')[1]).get('request_id');
    return {proof,nonce,requestId};
  };
  const denyRequest=await initiateFor(client);
  const denied=await oauth.deny(db,settings,denyRequest.requestId),back=new URL(denied.redirect_uri);
  assert.equal(back.searchParams.get('error'),'access_denied');
  assert.equal(back.searchParams.get('state'),denyRequest.nonce);
  assert.equal(back.searchParams.get('iss'),origin);
  assert.equal(back.searchParams.has('code'),false);
  await assert.rejects(()=>oauth.approve(db,settings,denyRequest.requestId,owner.id,['profile:read']),{code:'request_not_found'});
  const pendingExpiry=await initiateFor(client);
  await pool.query("UPDATE mcp_oauth_requests SET expires_at=NOW()-interval '1 second' WHERE request_id=$1",[pendingExpiry.requestId]);
  await assert.rejects(()=>oauth.approve(db,settings,pendingExpiry.requestId,owner.id,['profile:read']),{code:'request_not_found'});
  const expired=await initiateFor(client);
  const issued=await oauth.approve(db,settings,expired.requestId,owner.id,['profile:read']);
  await pool.query("UPDATE mcp_oauth_grants SET code_expires_at=NOW()-interval '1 second' WHERE client_id=$1",[client]);
  await assert.rejects(()=>oauth.exchange(db,settings,{grant_type:'authorization_code',client_id:client,code:new URL(issued.redirect_uri).searchParams.get('code'),resource:url,redirect_uri:callback,code_verifier:expired.proof}),{code:'invalid_grant'});
  for(const method of ['client_secret_basic','client_secret_post']){
    const registered=await oauth.registerClient(db,settings,{redirect_uris:[callback],client_name:'Confidential client',token_endpoint_auth_method:method});
    assert.ok(registered.client_secret?.startsWith('mcp_secret_'));
    const stored=await db.getMcpOAuthClient(registered.client_id);
    assert.equal(stored.secret_hash,crypto.createHash('sha256').update(registered.client_secret).digest('hex'));
    const pending=await initiateFor(registered.client_id);
    const consent=await oauth.approve(db,settings,pending.requestId,owner.id,['profile:read','continuous_access']);
    const fields={grant_type:'authorization_code',client_id:registered.client_id,code:new URL(consent.redirect_uri).searchParams.get('code'),resource:url,redirect_uri:callback,code_verifier:pending.proof};
    await assert.rejects(()=>oauth.exchange(db,settings,fields),{code:'invalid_client'});
    const authorization='Basic '+Buffer.from(registered.client_id+':'+registered.client_secret).toString('base64');
    const postBody={...fields,client_secret:registered.client_secret};
    if(method==='client_secret_basic')await assert.rejects(()=>oauth.exchange(db,settings,postBody),{code:'invalid_client'});
    else await assert.rejects(()=>oauth.exchange(db,settings,fields,authorization),{code:'invalid_client'});
    const tokens=await oauth.exchange(db,settings,method==='client_secret_basic'?fields:postBody,method==='client_secret_basic'?authorization:undefined);
    assert.ok(await oauth.validateAccessToken(db,url,tokens.access_token));
    await pool.query("UPDATE mcp_oauth_grants SET access_expires_at=NOW()-interval '1 second' WHERE client_id=$1",[registered.client_id]);
    assert.equal(await oauth.validateAccessToken(db,url,tokens.access_token),null);
    const rotate={grant_type:'refresh_token',client_id:registered.client_id,resource:url,refresh_token:tokens.refresh_token};
    const rotated=await oauth.exchange(db,settings,method==='client_secret_basic'?rotate:{...rotate,client_secret:registered.client_secret},method==='client_secret_basic'?authorization:undefined);
    assert.ok(await oauth.validateAccessToken(db,url,rotated.access_token));
    await pool.query("UPDATE mcp_oauth_grants SET refresh_expires_at=NOW()-interval '1 second' WHERE client_id=$1",[registered.client_id]);
    await assert.rejects(()=>oauth.exchange(db,settings,method==='client_secret_basic'?{...rotate,refresh_token:rotated.refresh_token}:{...rotate,refresh_token:rotated.refresh_token,client_secret:registered.client_secret},method==='client_secret_basic'?authorization:undefined),{code:'invalid_grant'});
    const revokeBody={client_id:registered.client_id,token:rotated.access_token};
    assert.equal((await form('/oauth/revoke',method==='client_secret_basic'?revokeBody:{...revokeBody,client_secret:registered.client_secret},method==='client_secret_basic'?authorization:undefined)).status,200);
    assert.equal(await oauth.validateAccessToken(db,url,rotated.access_token),null);
  }
  // The compatibility endpoint remains a Bot/legacy bearer transport, not another OAuth audience.
  const hostGate=createGate(new Set(),new Set(['api.example.test']),settings);
  let reached=false,status=0,headers={};
  const fakeRes={setHeader(k,v){headers[k]=v;return this;},vary(){return this;},set(k,v){headers[k]=v;return this;},status(s){status=s;return this;},json(){return this;},end(){return this;}};
  hostGate({headers:{host:'api.example.test',authorization:'Bearer '+grant.access_token},method:'POST',url:'/mcp',is:()=>true},fakeRes,()=>{reached=true;});
  assert.equal(status,401);assert.equal(reached,false);assert.equal(headers['WWW-Authenticate'],'Bearer realm="NyaitterMCP"');
  hostGate({headers:{host:'api.example.test',authorization:'Bearer '+bot.token},method:'POST',url:'/mcp',is:()=>true},fakeRes,()=>{reached=true;});
  assert.equal(reached,true);
  const wrongHost=await new Promise((resolve,reject)=>{const r=require('node:http').get(origin+'/.well-known/oauth-authorization-server',{headers:{Host:'evil.test'}},response=>{response.resume();resolve(response.statusCode);});r.on('error',reject);});
  assert.equal(wrongHost,404);

  // Exercise discovery, dynamic registration and token exchange through the SDK itself.
  const {auth: sdkAuth}=require('@modelcontextprotocol/client');
  let sdkClient,sdkTokens,sdkVerifier,sdkRedirect,sdkDiscovery;
  const sdkState=crypto.randomBytes(16).toString('hex');
  const provider={
    redirectUrl:callback,clientMetadata:{redirect_uris:[callback],token_endpoint_auth_method:'none',client_name:'SDK discovery fixture'},
    state:()=>sdkState,clientInformation:()=>sdkClient,saveClientInformation:c=>{sdkClient=c;},
    tokens:()=>sdkTokens,saveTokens:x=>{sdkTokens=x;},
    saveCodeVerifier:v=>{sdkVerifier=v;},codeVerifier:()=>sdkVerifier,
    redirectToAuthorization:u=>{sdkRedirect=u;},discoveryState:()=>sdkDiscovery,saveDiscoveryState:d=>{sdkDiscovery=d;},
    sdkLogger:{}
  };
  const sdkOptions={serverUrl:url,scope:'profile:read posts:write',resourceMetadataUrl:new URL(origin+settings.metadataPath)};
  assert.equal(await sdkAuth(provider,sdkOptions),'REDIRECT');
  assert.equal(sdkRedirect.searchParams.get('resource'),url);
  const sdkAuthResponse=await fetch(sdkRedirect,{redirect:'manual'});
  assert.equal(sdkAuthResponse.status,302);
  const sdkRequest=new URLSearchParams(new URL(sdkAuthResponse.headers.get('Location')).hash.split('?')[1]).get('request_id');
  const sdkConsent=new URL((await oauth.approve(db,settings,sdkRequest,owner.id,['profile:read','posts:write','continuous_access'])).redirect_uri);
  assert.equal(sdkConsent.searchParams.get('state'),sdkState);
  assert.equal(await sdkAuth(provider,{...sdkOptions,authorizationCode:sdkConsent.searchParams.get('code'),iss:sdkConsent.searchParams.get('iss')}),'AUTHORIZED');
  assert.ok(await oauth.validateAccessToken(db,url,sdkTokens.access_token));
  const browserHeaders={Origin:callbackOrigin,Authorization:'Bearer '+sdkTokens.access_token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'};
  const initialize=await fetch(url,{method:'POST',headers:browserHeaders,body:JSON.stringify({jsonrpc:'2.0',id:7,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'browser-fixture',version:'1'}}})});
  assert.equal(initialize.status,200);
  const rpcResponse=async response=>{
    if(response.headers.get('content-type')?.includes('text/event-stream')){
      const body=await response.text();
      return JSON.parse(body.split(/\r?\n/).find(line=>line.startsWith('data: ')).slice(6));
    }
    return response.json();
  };
  const initialized=await rpcResponse(initialize);
  assert.equal(initialized.result.serverInfo.name,'nyaitter');
  const tools=await fetch(url,{method:'POST',headers:{...browserHeaders,'MCP-Protocol-Version':initialized.result.protocolVersion},body:JSON.stringify({jsonrpc:'2.0',id:8,method:'tools/list',params:{}})});
  assert.equal(tools.status,200);
  assert.ok((await rpcResponse(tools)).result.tools.some(tool=>tool.name==='nyaitter_read'));
  const rootInit=await fetch(origin+'/',{method:'POST',headers:browserHeaders,body:JSON.stringify({jsonrpc:'2.0',id:9,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'root-fixture',version:'1'}}})});
  assert.equal(rootInit.status,200);
  const rootProtocol=(await rpcResponse(rootInit)).result.protocolVersion;
  const rootTools=await fetch(origin+'/',{method:'POST',headers:{...browserHeaders,'MCP-Protocol-Version':rootProtocol},body:JSON.stringify({jsonrpc:'2.0',id:10,method:'tools/list',params:{}})});
  assert.equal(rootTools.status,200);
  assert.ok((await rpcResponse(rootTools)).result.tools.some(tool=>tool.name==='nyaitter_read'));

  const rejectedLegacy=await fetch(url,{method:'POST',headers:{...browserHeaders,Authorization:'Bearer nyauth_fixture_legacy'},body:'{}'});
  assert.equal(rejectedLegacy.status,403);
  const rejectedCookie=await fetch(url,{method:'POST',headers:{...browserHeaders,Cookie:'session=not-a-token'},body:'{}'});
  assert.equal(rejectedCookie.status,400);
  const sdkMcp=await connect(sdkTokens.access_token);
  assert.equal((await sdkMcp.callTool({name:'nyaitter_read',arguments:{operation:'users_me'}})).structuredContent.data.user.id,owner.id);
  assert.equal((await sdkMcp.callTool({name:'nyaitter_write',arguments:{operation:'posts_create',confirm:'posts_create',body:{content:'authorized in fixture'}}})).isError,false);
  assert.equal(sent.length,1);
  assert.equal((await sdkMcp.callTool({name:'nyaitter_destructive',arguments:{operation:'posts_delete',params:{id:'1'},confirm:'other'}})).structuredContent.code,'CONFIRMATION_REQUIRED');
  assert.equal(deleted.length,0);
  assert.equal((await sdkMcp.callTool({name:'nyaitter_destructive',arguments:{operation:'posts_delete',params:{id:'1'},confirm:'posts_delete'}})).isError,false);
  assert.deepEqual(deleted,['1']);

});

test('native root OAuth SDK discovery issues exact root grants without widening the canonical endpoint', {skip:!endpoint}, async t=>{
  assert.ok(['127.0.0.1','localhost'].includes(new URL(endpoint).hostname),'test DB must be local');
  const db=new PostgresAdapter({}),pool=new Pool({connectionString:endpoint,max:4});
  db.pool=pool;t.after(()=>pool.end());
  const owner=await db.createUser({name:'OAuth root owner'});
  const app=express();app.locals.dbAdapter=db;
  const listener=app.listen(0,'127.0.0.1');await once(listener,'listening');
  t.after(()=>{listener.closeAllConnections();listener.close();});
  const origin=`http://127.0.0.1:${listener.address().port}`,url=origin+'/mcp';
  const settings=oauth.oauthConfig({NYAITTER_MCP_PUBLIC_URL:url,NYAITTER_MCP_CLIENT_URL:origin+'/'});
  oauth.registerRoutes(app,settings);
  const apiPath=suffix=>'/api'+suffix;
  const bindings=bindingRoutes(apiPath,settings);
  const gate=createGate(new Set(),new Set(['127.0.0.1']),settings);
  for(const {path,guard} of bindings)app.all(path,...guard,gate);
  app.use(express.json({limit:'128kb'}));app.use(apiCachePolicy,csrfProtection);
  app.use(apiPath('/auth'),require('../routes/auth'));
  const mcpEndpoint=createEndpoint({apiPath,operations,env:{},settings});
  for(const {path,guard} of bindings)app.post(path,...guard,...mcpEndpoint);
  const json=(path,method,body,token)=>fetch(origin+path,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:body===undefined?undefined:JSON.stringify(body),redirect:'manual'});
  const form=(path,body)=>fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(body),redirect:'manual'});
  const mcpProbe=await json('/mcp','POST',{jsonrpc:'2.0',id:1,method:'ping'});
  const callback='https://independent.example.test/callback';
  const { auth:sdkAuth }=require('@modelcontextprotocol/client');
  // A newly configured strict SDK client enters at the root, not at /mcp.
  let rootClientInfo,rootTokens,rootVerifier,rootRedirect,rootDiscovery;
  const rootState=crypto.randomBytes(16).toString('hex');
  const rootProvider={
    redirectUrl:callback,clientMetadata:{redirect_uris:[callback],token_endpoint_auth_method:'none',client_name:'SDK root fixture'},
    state:()=>rootState,clientInformation:()=>rootClientInfo,saveClientInformation:c=>{rootClientInfo=c;},
    tokens:()=>rootTokens,saveTokens:x=>{rootTokens=x;},
    saveCodeVerifier:v=>{rootVerifier=v;},codeVerifier:()=>rootVerifier,
    redirectToAuthorization:u=>{rootRedirect=u;},discoveryState:()=>rootDiscovery,saveDiscoveryState:d=>{rootDiscovery=d;},
    sdkLogger:{},
  };
  const rootOptions={serverUrl:origin+'/',scope:'profile:read',resourceMetadataUrl:new URL(origin+oauth.ROOT_METADATA_PATH)};
  assert.equal(await sdkAuth(rootProvider,rootOptions),'REDIRECT');
  assert.equal(rootRedirect.searchParams.get('resource'),origin);
  const rootAuthorize=await fetch(rootRedirect,{redirect:'manual'});
  assert.equal(rootAuthorize.status,302);
  const pendingRoot=new URLSearchParams(new URL(rootAuthorize.headers.get('Location')).hash.split('?')[1]).get('request_id');
  const rootConsent=new URL((await oauth.approve(db,settings,pendingRoot,owner.id,['profile:read','continuous_access'])).redirect_uri);
  assert.equal(rootConsent.searchParams.get('state'),rootState);
  const rootCode=rootConsent.searchParams.get('code');
  assert.equal((await form('/oauth/token',{grant_type:'authorization_code',client_id:rootClientInfo.client_id,code:rootCode,redirect_uri:callback,code_verifier:rootVerifier,resource:url})).status,400);
  assert.equal(await sdkAuth(rootProvider,{...rootOptions,authorizationCode:rootCode,iss:rootConsent.searchParams.get('iss')}),'AUTHORIZED');
  assert.ok(await oauth.validateAccessToken(db,origin,rootTokens.access_token));
  assert.equal(await oauth.validateAccessToken(db,url,rootTokens.access_token),null);
  const strictRootClient=new Client({name:'strict-root',version:'1.0.0'});
  await strictRootClient.connect(new StreamableHTTPClientTransport(new URL(origin+'/'),{requestInit:{headers:{authorization:'Bearer '+rootTokens.access_token}}}));
  t.after(()=>strictRootClient.close());
  assert.ok((await strictRootClient.listTools()).tools.some(tool=>tool.name==='nyaitter_read'));
  assert.equal((await strictRootClient.callTool({name:'nyaitter_read',arguments:{operation:'users_me'}})).structuredContent.data.user.id,owner.id);
  const rejectedCanonical=await json('/mcp','POST',{jsonrpc:'2.0',id:11,method:'tools/list'},rootTokens.access_token);
  assert.equal(rejectedCanonical.status,401);
  assert.equal(rejectedCanonical.headers.get('WWW-Authenticate'),mcpProbe.headers.get('WWW-Authenticate'));
  const refresh={grant_type:'refresh_token',client_id:rootClientInfo.client_id,refresh_token:rootTokens.refresh_token};
  assert.equal((await form('/oauth/token',{...refresh,resource:url})).status,400);
  const rotatedRoot=await form('/oauth/token',{...refresh,resource:origin+'/'});
  assert.equal(rotatedRoot.status,200);const rotatedRootTokens=await rotatedRoot.json();
  assert.ok(await oauth.validateAccessToken(db,origin,rotatedRootTokens.access_token));
  assert.equal(await oauth.validateAccessToken(db,url,rotatedRootTokens.access_token),null);
  assert.equal((await form('/oauth/revoke',{client_id:rootClientInfo.client_id,token:rotatedRootTokens.access_token})).status,200);
  assert.equal(await oauth.validateAccessToken(db,origin,rotatedRootTokens.access_token),null);

});

test('native DCR reclaims stale unused registrations at capacity without removing active clients', {skip:!endpoint}, async t => {
  assert.ok(['127.0.0.1','localhost'].includes(new URL(endpoint).hostname));
  const db=new PostgresAdapter({}), pool=new Pool({connectionString:endpoint,max:2});db.pool=pool;t.after(()=>pool.end());
  const prefix='expired-fixture-'+crypto.randomUUID()+'-';
  const active=prefix+'active';
  await pool.query(`INSERT INTO mcp_oauth_clients(client_id,client_name,redirect_uris,auth_method,created_at)
    VALUES($1,'Active fixture','[]','none',NOW()-interval '2 days')`,[active]);
  await pool.query(`INSERT INTO mcp_oauth_requests(request_id,client_id,redirect_uri,resource,state,code_challenge,requested_scopes,expires_at)
    VALUES($1,$2,'https://client.example.test/callback','https://mcp.example.test/mcp','fixture','fixture','[]',NOW()+interval '1 minute')`,[prefix+'req',active]);
  const current=Number((await pool.query('SELECT COUNT(*) AS n FROM mcp_oauth_clients')).rows[0].n);
  await pool.query(`INSERT INTO mcp_oauth_clients(client_id,client_name,redirect_uris,auth_method,created_at)
    SELECT $1||i,'Expired fixture','[]','none',NOW()-interval '2 days' FROM generate_series(1,$2::int)i`,[prefix,Math.max(0,10000-current)]);
  const created=await db.createMcpOAuthClient({clientId:prefix+'new',name:'New fixture',redirectUris:[],authMethod:'none',secretHash:null});
  assert.equal(created.client_id,prefix+'new');
  assert.ok(await db.getMcpOAuthClient(active));
  assert.equal((await pool.query('SELECT COUNT(*)::int n FROM mcp_oauth_clients WHERE client_id LIKE $1 AND client_id NOT IN ($2,$3)',[prefix+'%',active,prefix+'new'])).rows[0].n,0);
  await pool.query('DELETE FROM mcp_oauth_clients WHERE client_id LIKE $1',[prefix+'%']);
});
