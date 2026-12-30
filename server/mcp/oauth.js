'use strict';

const crypto = require('node:crypto');
const config = require('../config');
const NyaitterAuthManager = require('../services/auth/NyaitterAuthManager');
const { OAUTH_APP_PREFIX, OAUTH_ACCESS_PREFIX } = require('./oauthContext');
const { createRateLimiter, getClientIp } = require('../middleware/rateLimit');
const { claimLastUsedWrite } = require('../utils/lastUsedWriteThrottle');

const ACCESS_SECONDS = 3600;
const REFRESH_SECONDS = 30 * 86400;
const REQUEST_SECONDS = 900;
const CODE_SECONDS = 300;
const AUTH_METHODS = ['none','client_secret_basic','client_secret_post'];
const CONTINUING = ['offline_access','continuous_access'];
const REQUEST_PREFIX = 'mcp_req_';
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
const opaque = prefix => prefix + crypto.randomBytes(32).toString('base64url');
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const nowPlus = seconds => new Date(Date.now() + seconds * 1000).toISOString();
const isLoopback = hostname => ['localhost','127.0.0.1','[::1]'].includes(hostname);

function protocolUrl(value, allowLoopback = false) {
  try {
    const u = new URL(value);
    if (u.username || u.password || u.hash || (u.protocol !== 'https:' && !(allowLoopback && u.protocol === 'http:' && isLoopback(u.hostname)))) return null;
    return u;
  } catch { return null; }
}

// The issuer and client UI are deployment settings, never Host/forwarding input.
function oauthConfig(env = process.env, appConfig = config) {
  if (!env.NYAITTER_MCP_PUBLIC_URL) return null;
  const resource = protocolUrl(env.NYAITTER_MCP_PUBLIC_URL, true);
  const expectedPath = `${String(appConfig.server.apiEndpoint || '/').replace(/\/+$/, '')}/mcp`;
  if (!resource || resource.search || !['/mcp',expectedPath].includes(resource.pathname) || resource.href !== env.NYAITTER_MCP_PUBLIC_URL) throw new Error('NYAITTER_MCP_PUBLIC_URL must be the exact MCP endpoint URL');
  const local = resource.protocol === 'http:' && isLoopback(resource.hostname);
  const ui = protocolUrl(env.NYAITTER_MCP_CLIENT_URL || appConfig.client?.publicUrl || appConfig.federation?.publicUrl, local);
  if (!ui || ui.search) throw new Error('MCP OAuth requires a configured Nyaitter client public URL');
  return {resource:resource.href,issuer:resource.origin,host:resource.host,path:resource.pathname,
    metadataPath:`/.well-known/oauth-protected-resource${resource.pathname}`,
    authMetadataPath:'/.well-known/oauth-authorization-server',ui:ui.href};
}
function matchesHost(header, settings) {
  if (!settings || typeof header !== 'string' || !/^(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:]+\])(?::\d{1,5})?$/.test(header)) return false;
  try { return new URL(`${new URL(settings.resource).protocol}//${header}`).host === settings.host; } catch { return false; }
}
function scopesSupported() {
  return Object.keys(NyaitterAuthManager.getStandardScopes()).filter(s=> !s.startsWith('read:') && !s.startsWith('write:') && !CONTINUING.includes(s) && s !== 'login-methods:request');
}
const ROOT_METADATA_PATH = '/.well-known/oauth-protected-resource';

function normalizeResource(settings, value) {
  if (value === settings.resource) return settings.resource;
  // The pathless origin and its URL serialization identify the same root resource.
  if (value === settings.issuer || value === `${settings.issuer}/`) return settings.issuer;
  return null;
}

function resourceAudiences(settings) {
  return [settings.resource, settings.issuer];
}

function requestAudiences(settings, path) {
  // Root previously accepted canonical-path tokens. They remain valid on this
  // alias; a root grant does not authorize the separate canonical-path endpoint.
  return path === '/' ? [settings.issuer, settings.resource] : [settings.resource];
}

function challengeHeader(settings, resource = settings?.resource) {
  const metadataPath = resource === settings?.issuer ? ROOT_METADATA_PATH : settings?.metadataPath;
  return settings ? `Bearer resource_metadata="${settings.issuer}${metadataPath}", scope="${scopesSupported().join(' ')}"` : 'Bearer realm="NyaitterMCP"';
}
function protectedMetadata(settings, resource = settings.resource) {
  return {resource,authorization_servers:[settings.issuer],scopes_supported:scopesSupported(),bearer_methods_supported:['header']};
}
function authorizationMetadata(settings) {
  return {issuer:settings.issuer,authorization_endpoint:`${settings.issuer}/oauth/authorize`,token_endpoint:`${settings.issuer}/oauth/token`,
    registration_endpoint:`${settings.issuer}/oauth/register`,revocation_endpoint:`${settings.issuer}/oauth/revoke`,
    authorization_response_iss_parameter_supported:true,response_types_supported:['code'],response_modes_supported:['query'],
    grant_types_supported:['authorization_code','refresh_token'],code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:AUTH_METHODS,
    revocation_endpoint_auth_methods_supported:AUTH_METHODS,scopes_supported:[...scopesSupported(),...CONTINUING]};
}
class OAuthError extends Error {
  constructor(code,status=400,description=code){super(description);this.code=code;this.status=status;}
}
function fail(code,status=400,description=code){throw new OAuthError(code,status,description);}
function str(value,max=2048){return typeof value==='string'&&value.length>0&&value.length<=max?value:null;}
function equalHash(a,b){return typeof a==='string'&&typeof b==='string'&&a.length===b.length&&crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b));}
function parseScopes(value,{defaultProfile=true}={}){
  if(value===undefined&&defaultProfile)return ['profile:read'];
  if(typeof value!=='string'||!value.trim()||value.length>2048)fail('invalid_scope');
  const items=[...new Set(value.trim().split(/ +/))],allowed=new Set([...scopesSupported(),...CONTINUING]);
  if(items.some(x=>!allowed.has(x))||!items.length)fail('invalid_scope');
  return items;
}
function assertStore(db){if(!db||typeof db.getMcpOAuthClient!=='function'||typeof db.validateMcpOAuthAccessToken!=='function')fail('temporarily_unavailable',503);}
const appId = clientId => OAUTH_APP_PREFIX + clientId;
const appHash = clientId => hash(`mcp-oauth:${clientId}`);
function safeName(name){
  const base=str(name,80);
  if(base&&/[\u0000-\u001f\u007f-\u009f\p{Cf}]/u.test(base))fail('invalid_client_metadata');
  return base||'MCP application';
}
const reservedResponseParameters = new Set(['code','state','iss','error','error_description','error_uri']);
function validRedirectUri(value) {
  if (!str(value) || !/^https?:\/\//i.test(value) || /[\s\\#\x00-\x1f\x7f]/.test(value)) return false;
  if (/%(?![a-f0-9]{2})/i.test(value)) return false;
  const u=protocolUrl(value,true);
  if (!u || (u.protocol==='http:' && !/^http:\/\/(?:127\.0\.0\.1|\[::1\]|localhost)(?::[0-9]+)?(?:[/?]|$)/i.test(value))) return false;
  return [...u.searchParams.keys()].every(k=>!reservedResponseParameters.has(k));
}
function validPublicOrigin(origin) {
  if (typeof origin !== 'string') return false;
  const u=protocolUrl(origin,true);
  return Boolean(u && u.origin===origin && u.pathname==='/' && !u.search);
}
function allowPublicCors(req,res) {
  const origin=req.headers.origin;
  if (origin===undefined) return true;
  if (!validPublicOrigin(origin)) return false;
  res.vary('Origin');
  res.set('Access-Control-Allow-Origin',origin);
  res.set('Access-Control-Expose-Headers','WWW-Authenticate');
  return true;
}
function callbackUri(settings,redirect,state,fields){
  const u=new URL(redirect);for(const [k,v] of Object.entries({...fields,iss:settings.issuer,state}))if(v!=null)u.searchParams.set(k,v);
  return u.href;
}
async function getClient(db,id){assertStore(db);if(!str(id,128))fail('invalid_client',401);const client=await db.getMcpOAuthClient(id);if(!client)fail('invalid_client',401);return client;}
function basicCredentials(header){
  if(typeof header!=='string'||!/^Basic [A-Za-z0-9+/]+={0,2}$/.test(header)||header.length>4096)fail('invalid_client',401);
  let text;try{text=Buffer.from(header.slice(6),'base64').toString('utf8');const colon=text.indexOf(':');if(colon<1)fail('invalid_client',401);return [decodeURIComponent(text.slice(0,colon).replace(/\+/g,' ')),decodeURIComponent(text.slice(colon+1).replace(/\+/g,' '))];}catch{fail('invalid_client',401);}
}
async function authenticateClient(db,body,authorization){
  let id,secret,method;
  if(authorization!==undefined){if(body.client_secret!==undefined)fail('invalid_client',401);[id,secret]=basicCredentials(authorization);if(body.client_id!==undefined&&body.client_id!==id)fail('invalid_client',401);method='client_secret_basic';}
  else {id=body.client_id;secret=body.client_secret;method=secret===undefined?'none':'client_secret_post';}
  const client=await getClient(db,id);
  if(client.auth_method!==method||(method==='none'?secret!==undefined:(!str(secret,512)||!equalHash(client.secret_hash,hash(secret)))))fail('invalid_client',401);
  return client;
}
async function registerClient(db,settings,body){
  assertStore(db);
  if(!Array.isArray(body.redirect_uris)||!body.redirect_uris.length||body.redirect_uris.length>10||body.redirect_uris.some(uri=>!validRedirectUri(uri)))fail('invalid_redirect_uri');
  if(body.grant_types!==undefined && (!Array.isArray(body.grant_types)||!body.grant_types.includes('authorization_code')||body.grant_types.some(x=>!authorizationMetadata(settings).grant_types_supported.includes(x))))fail('invalid_client_metadata');
  if(body.response_types!==undefined&&(!Array.isArray(body.response_types)||body.response_types.length!==1||body.response_types[0]!=='code'))fail('invalid_client_metadata');
  const authMethod=body.token_endpoint_auth_method??'client_secret_basic';
  if(!AUTH_METHODS.includes(authMethod))fail('invalid_client_metadata');
  const name=safeName(body.client_name);
  if(body.scope!==undefined)parseScopes(body.scope);
  const clientId=opaque('mcp_client_'),secret=authMethod==='none'?null:opaque('mcp_secret_');
  const redirects=[...new Set(body.redirect_uris)];
  const row=await db.createMcpOAuthClient({clientId,name,redirectUris:redirects,authMethod,secretHash:secret?hash(secret):null});
  if(!row)fail('temporarily_unavailable',429);
  return {client_id:clientId,client_id_issued_at:Math.floor(Date.now()/1000),...(secret?{client_secret:secret,client_secret_expires_at:0}:{}),
    client_name:name,redirect_uris:redirects,grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:authMethod};
}
async function initiate(db,settings,query){
  const client=await getClient(db,query.client_id),redirect=str(query.redirect_uri),state=str(query.state,512);
  if(!redirect||!client.redirect_uris.includes(redirect)||!validRedirectUri(redirect))fail('invalid_request');
  const invalid=code=>fail(code);
  const resource=normalizeResource(settings,query.resource);
  if(!state||query.response_type!=='code'||!resource)invalid('invalid_request');
  if(query.code_challenge_method!=='S256'||typeof query.code_challenge!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(query.code_challenge)||Buffer.from(query.code_challenge,'base64url').toString('base64url')!==query.code_challenge)invalid('invalid_request');
  let scopes;try{scopes=parseScopes(query.scope);}catch(e){invalid(e.code||'invalid_scope');}
  if(!scopes.some(s=>scopesSupported().includes(s)))invalid('invalid_scope');
  const id=opaque(REQUEST_PREFIX);
  if(!await db.createMcpOAuthRequest({id,clientId:client.client_id,redirectUri:redirect,resource,state,challenge:query.code_challenge,scopes,expiresAt:nowPlus(REQUEST_SECONDS)}))invalid('temporarily_unavailable');
  const ui=new URL(settings.ui);ui.hash=`nyaitter-auth?request_id=${encodeURIComponent(id)}`;return ui.href;
}
function isOAuthRequestId(id){return typeof id==='string'&&id.startsWith(REQUEST_PREFIX);}
async function getRequest(db,settings,id,userId){
  assertStore(db);const req=await db.getMcpOAuthRequest(id);
  if(!req||!normalizeResource(settings,req.resource)||!validRedirectUri(req.redirect_uri))fail('request_not_found',404);
  const idForApp=appId(req.client_id),tokenHash=appHash(req.client_id);
  const current=userId?await db.getAuthorizedAppByUserAndAppToken(userId,idForApp,tokenHash):null;
  const scopes=[...req.requested_scopes];
  // Continuity is a user-controlled server grant; it is not a resource scope in the token response unless requested.
  if(!scopes.some(s=>CONTINUING.includes(s)))scopes.push('continuous_access');
  const definitions=new NyaitterAuthManager().normalizeRequestedScopes(scopes);
  const previous=current?.scopes||[];
  return {request_id:req.request_id,app_id:idForApp,application_id:tokenHash,name:req.client_name.endsWith(` (${new URL(req.redirect_uri).hostname})`)?req.client_name:`${safeName(req.client_name.slice(0,80))} (${new URL(req.redirect_uri).hostname})`.slice(0,100),icon_url:null,publisher:new URL(req.redirect_uri).origin,
    redirect_uri:req.redirect_uri,scopes:definitions,already_authorized:Boolean(current),existing_scopes:previous,
    has_scope_changes:Boolean(current)&&definitions.some(s=>!previous.includes(s.scope)),new_scopes:definitions.filter(s=>!previous.includes(s.scope)),
    can_pass_through:false,expires_at:new Date(req.expires_at).toISOString()};
}
async function approve(db,settings,id,userId,grantedScopes){
  if(!Number.isSafeInteger(Number(userId))||Number(userId)<=0)fail('access_denied',403);
  const req=await getRequest(db,settings,id,userId),allowed=new Set(req.scopes.map(s=>s.scope));
  if(!Array.isArray(grantedScopes)||grantedScopes.length>allowed.size||grantedScopes.some(s=>!allowed.has(s)))fail('invalid_scope');
  const scopes=[...new Set(grantedScopes)];
  if(req.scopes.some(s=>s.required&&!scopes.includes(s.scope))||!scopes.some(s=>scopesSupported().includes(s)))fail('invalid_scope');
  const code=opaque('mcp_code_');
  const result=await db.approveMcpOAuthRequest({id,userId:Number(userId),appId:req.app_id,appHash:req.application_id,name:req.name,scopes,codeHash:hash(code),codeExpiresAt:nowPlus(CODE_SECONDS)});
  if(result.error)fail(result.error,result.error==='app_limit'?429:400);
  return {success:true,redirect_uri:callbackUri(settings,result.request.redirect_uri,result.request.state,{code})};
}
async function deny(db,settings,id){
  await getRequest(db,settings,id,null);const req=await db.denyMcpOAuthRequest(id);if(!req)fail('request_not_found',404);
  return {success:true,redirect_uri:callbackUri(settings,req.redirect_uri,req.state,{error:'access_denied'})};
}
async function exchange(db,settings,body,authorization){
  const client=await authenticateClient(db,body,authorization);
  const resource=normalizeResource(settings,body.resource);if(!resource)fail('invalid_target');
  const kind=body.grant_type==='authorization_code'?'code':body.grant_type==='refresh_token'?'refresh':null;
  if(!kind)fail('unsupported_grant_type');
  let secret,challenge,redirectUri,requestedScopes=null;
  if(kind==='code'){
    secret=str(body.code,256);redirectUri=str(body.redirect_uri);const verifier=body.code_verifier;
    if(!secret||!secret.startsWith('mcp_code_')||!redirectUri||!client.redirect_uris.includes(redirectUri)||!validRedirectUri(redirectUri)||typeof verifier!=='string'||!verifierPattern.test(verifier))fail('invalid_grant');
    challenge=crypto.createHash('sha256').update(verifier).digest('base64url');
    if(body.scope!==undefined)fail('invalid_request');
  }else{
    secret=str(body.refresh_token,256);if(!secret||!secret.startsWith('nymcpr_'))fail('invalid_grant');
    if(body.scope!==undefined)requestedScopes=parseScopes(body.scope,{defaultProfile:false});
  }
  const access=opaque(OAUTH_ACCESS_PREFIX),refresh=opaque('nymcpr_');
  const result=await db.exchangeMcpOAuthGrant({kind,hash:hash(secret),clientId:client.client_id,resource,redirectUri,challenge,requestedScopes,
    accessHash:hash(access),accessExpiresAt:nowPlus(ACCESS_SECONDS),refreshHash:hash(refresh),refreshExpiresAt:nowPlus(REFRESH_SECONDS)});
  if(result.error)fail(result.error);
  return {access_token:access,token_type:'Bearer',expires_in:ACCESS_SECONDS,scope:result.scopes.join(' '),...(result.continuing?{refresh_token:refresh}:{})};
}
async function revoke(db,settings,body,authorization){
  const client=await authenticateClient(db,body,authorization);
  const resource=body.resource===undefined?null:normalizeResource(settings,body.resource);
  if(body.resource!==undefined&&!resource)fail('invalid_target');
  const token=str(body.token,256);if(!token)fail('invalid_request');
  await db.revokeMcpOAuthToken(hash(token),client.client_id,resource?[resource]:resourceAudiences(settings));
}
async function validateAccessToken(db,resource,token){
  if(typeof token!=='string'||!/^nymcp_[A-Za-z0-9_-]{43}$/.test(token)||!db?.validateMcpOAuthAccessToken)return null;
  const app=await db.validateMcpOAuthAccessToken(hash(token),resource);if(!app)return null;
  if(typeof db.updateAuthorizedAppLastUsed==='function'&&claimLastUsedWrite(`authorized-app:${app.id}`,app.lastUsedAt))void db.updateAuthorizedAppLastUsed(app.id).catch(()=>{});
  return app;
}
function registerRoutes(app,settings){
  if(!settings)return;
  const guard=(req,res,next)=>{
    if(!matchesHost(req.headers.host,settings))return res.status(404).end();
    res.set('Cache-Control','no-store');res.set('Pragma','no-cache');
    if(!allowPublicCors(req,res))return res.status(403).json({error:'invalid_request'});
    if(req.method==='OPTIONS'){
      res.set('Access-Control-Allow-Methods','GET, POST, OPTIONS');
      res.set('Access-Control-Allow-Headers','Authorization, Content-Type, Accept');
      return res.status(204).end();
    }
    if(req.method==='POST'&&(req.headers.cookie||req.url.includes('?')))return res.status(400).json({error:'invalid_request'});
    next();
  };
  const limiter=createRateLimiter({windowMs:60000,max:30,keyGenerator:req=>`ip:${getClientIp(req)}`});
  const handle=fn=>async(req,res)=>{
    try{await fn(req,res,req.app.locals.dbAdapter);}catch(e){
      if(!(e instanceof OAuthError)){console.error('[mcp-oauth] request failed');return res.status(500).json({error:'server_error'});}
      if(e.status===401)res.set('WWW-Authenticate','Basic realm="MCP OAuth"');
      return res.status(e.status).json({error:e.code});
    }
  };
  app.options(['/oauth/register','/oauth/token','/oauth/revoke','/oauth/authorize',ROOT_METADATA_PATH,settings.metadataPath,settings.authMetadataPath],guard);
  app.get(ROOT_METADATA_PATH,guard,(req,res)=>res.json(protectedMetadata(settings,settings.issuer)));
  app.get(settings.metadataPath,guard,(req,res)=>res.json(protectedMetadata(settings)));
  app.get(settings.authMetadataPath,guard,(req,res)=>res.json(authorizationMetadata(settings)));
  const safeParser = parser => (req,res,next) => parser(req,res,error=>{
    if(error)return res.status(error.status===413?413:400).json({error:'invalid_request'});
    return next();
  });
  const json = safeParser(require('express').json({limit:'16kb'}));
  const form = safeParser(require('express').urlencoded({extended:false,limit:'16kb',parameterLimit:32}));
  app.post('/oauth/register',guard,limiter,json,handle(async(req,res,db)=>{if(!req.is('application/json'))fail('invalid_request');res.status(201).json(await registerClient(db,settings,req.body||{}));}));
  app.get('/oauth/authorize',guard,limiter,handle(async(req,res,db)=>res.redirect(302,await initiate(db,settings,req.query))));
  app.post('/oauth/token',guard,limiter,form,handle(async(req,res,db)=>{if(!req.is('application/x-www-form-urlencoded'))fail('invalid_request');res.json(await exchange(db,settings,req.body||{},req.headers.authorization));}));
  app.post('/oauth/revoke',guard,limiter,form,handle(async(req,res,db)=>{if(!req.is('application/x-www-form-urlencoded'))fail('invalid_request');await revoke(db,settings,req.body||{},req.headers.authorization);res.status(200).end();}));
}
module.exports={OAuthError,oauthConfig,matchesHost,validPublicOrigin,validRedirectUri,scopesSupported,challengeHeader,requestAudiences,protectedMetadata,ROOT_METADATA_PATH,authorizationMetadata,isOAuthRequestId,getRequest,approve,deny,validateAccessToken,registerRoutes,registerClient,initiate,exchange,revoke};
