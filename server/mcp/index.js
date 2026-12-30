'use strict';

const { requireAuth } = require('../middleware/auth');
const config = require('../config');
const oauth = require('./oauth');
const { oauthResource, OAUTH_ACCESS_PREFIX } = require('./oauthContext');

// Browser sessions must never provide the account for an external MCP client.
// In particular, the ordinary permissive CORS mode is not a trust decision.
function trustedOrigins() {
  const origins = new Set();
  for (const value of [config.server.publicUrl, config.client.publicUrl,
    config.federation?.publicUrl, ...config.cors.allowedOrigins]) {
    if (!value || value === '*') continue;
    try {
      const url = new URL(value);
      if (['https:', 'http:'].includes(url.protocol)) origins.add(url.origin);
    } catch { /* malformed configuration is not an allowed origin */ }
  }
  return origins;
}

// The Host header, not forwarding hints, selects the listener. Explicit proxy
// names supplement the configured public API hostname. Fail closed for remote
// hosts on a development installation that has no advertised API URL.
function trustedHosts() {
  const hosts = new Set();
  const publicUrl = config.server.publicUrl || config.federation?.publicUrl;
  if (publicUrl) {
    try { hosts.add(new URL(publicUrl).hostname.toLowerCase()); } catch { /* fail closed */ }
  }
  for (const host of (process.env.NYAITTER_MCP_ALLOWED_HOSTS || '').split(',')) {
    if (host.trim()) hosts.add(host.trim().toLowerCase());
  }
  return hosts.size ? hosts : new Set(['localhost', '127.0.0.1', '[::1]']);
}

function validHost(header, hosts) {
  if (!header || !/^(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:]+\])(?::\d{1,5})?$/.test(header)) return false;
  try { return hosts.has(new URL('http://' + header).hostname); } catch { return false; }
}

function createGate(origins = trustedOrigins(), hosts = trustedHosts(), settings = null) {
  let logWindow = 0, logCount = 0;
  return (req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.vary('Authorization');
    res.vary('Origin');
    const { origin, authorization, host } = req.headers;
    const canonical = oauth.matchesHost(host, settings);
    const audiences = canonical ? oauth.requestAudiences(settings, req.path) : null;
    const oauthBearer = typeof authorization === 'string' && authorization.startsWith('Bearer ' + OAUTH_ACCESS_PREFIX);
    const publicOAuthOrigin = canonical && oauth.validPublicOrigin(origin);
    if (canonical) {
      res.once('finish', () => {
        const rpc = ['initialize', 'notifications/initialized', 'tools/list', 'ping'].includes(req.body?.method) ? req.body.method : 'other';
        if (!oauthBearer && !publicOAuthOrigin) return;
        if (res.statusCode < 400 && rpc === 'other') return;
        const minute = Math.floor(Date.now() / 60000);
        if (minute !== logWindow) { logWindow = minute; logCount = 0; }
        if (logCount++ >= 30) return;
        const originKind = origin === undefined ? 'absent' : publicOAuthOrigin ? 'public-oauth' : origins.has(origin) ? 'trusted' : 'untrusted';
        console.info('[mcp-connect]', req.method, rpc, res.statusCode, originKind, oauthBearer ? 'oauth' : authorization ? 'other' : 'none');
      });
    }
    if (!canonical && !validHost(host, hosts)) return res.status(403).json({ error: 'Host not allowed' });
    if (origin !== undefined) {
      // The public host only accepts bearer authorization, never ambient browser sessions.
      if (!origins.has(origin) && !(publicOAuthOrigin && (!authorization || oauthBearer))) {
        return res.status(403).json({ error: 'Origin not allowed' });
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id');
    }
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', canonical ? 'GET, POST, OPTIONS' : 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id');
      return res.status(204).end();
    }
    const challenge = () => res.set('WWW-Authenticate', oauth.challengeHeader(canonical ? settings : null, audiences?.[0])).status(401).json({error:'Bearer token required'});
    if (req.method !== 'POST') {
      if (canonical && req.method === 'GET' && !authorization) return challenge();
      return res.set('Allow', 'POST, OPTIONS').status(405).end();
    }
    if (req.url.includes('?') || req.headers.cookie || req.headers['x-api-key'] || req.headers['x-as-user-id']) {
      return res.status(400).json({ error: 'Use only bearer authorization, without cookies, impersonation or query strings' });
    }
    const prefixes = [config.auth.botTokenPrefix, 'nyauth_', ...(canonical ? [OAUTH_ACCESS_PREFIX] : [])];
    if (!/^Bearer [^\s,]{1,4096}$/.test(authorization || '') || !prefixes.some(prefix => authorization.startsWith('Bearer ' + prefix))) return challenge();
    if (canonical) req[oauthResource] = audiences;
    if (!req.is('application/json')) return res.status(415).json({ error: 'JSON required' });
    return next();
  };
}

// The dedicated OAuth hostname exposes one resource at its configured path and root.
function bindingRoutes(apiPath, settings) {
  const legacyPath = apiPath('/mcp');
  const routes = [{ path: legacyPath, guard: [] }];
  if (settings && settings.path !== legacyPath) routes.push({ path: settings.path, guard: [] });
  if (settings && !routes.some(route => route.path === '/')) {
    const canonicalRoot = (req, res, next) => oauth.matchesHost(req.headers.host, settings) ? next() : next('route');
    routes.push({ path: '/', guard: [canonicalRoot] });
  }
  return routes;
}

// Bound validation work before passing parsed JSON to the protocol validators.
// express.json() enforces server.jsonBodyLimit on the original bytes.
function acceptable(value, depth = 0) {
  if (depth > 32) return false;
  if (!value || typeof value !== 'object') return true;
  for (const key of Object.keys(value)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key) || !acceptable(value[key], depth + 1)) return false;
  }
  return true;
}

function createEndpoint({ apiPath, operations, env = process.env, settings = null }) {
  const { createMcpHandler } = require('@modelcontextprotocol/server');
  const { toNodeHandler } = require('@modelcontextprotocol/node');
  const { createServer, policyFromEnv } = require('./protocol');
  const legacyPolicy = policyFromEnv(env);
  const oauthPolicy = policyFromEnv(env, true);
  return [(req,res,next)=>{
    const audiences = req[oauthResource];
    res.set('WWW-Authenticate',oauth.challengeHeader(audiences ? settings : null, Array.isArray(audiences) ? audiences[0] : audiences));
    return requireAuth(req,res,()=>{res.removeHeader('WWW-Authenticate');next();});
  }, async (req, res) => {
    if (!['bot', 'app'].includes(req.user?.tokenType)) {
      return res.status(403).json({ error: 'Bot or scoped application token required' });
    }
    if (!acceptable(req.body) || Array.isArray(req.body)) {
      return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
    }
    const aborted = new AbortController();
    const abort = () => aborted.abort();
    res.once('close', abort);
    if (res.destroyed) abort();
    const signal = AbortSignal.any([aborted.signal, AbortSignal.timeout(45_000)]);
    const policy = req.user.mcpOAuth ? oauthPolicy : legacyPolicy;
    const handler = createMcpHandler(() => createServer({ req, operations, policy, apiPath, signal }), {
      legacy: 'stateless', responseMode: 'json', maxSubscriptions: 0, logger: {},
    });
    try {
      const nodeHandler = toNodeHandler({
        async fetch(request, options) {
          const response = await handler.fetch(request, options);
          const headers = new Headers(response.headers);
          headers.set('Cache-Control', 'private, no-store');
          return new Response(response.body, { status: response.status, headers });
        },
      });
      await nodeHandler(req, res, req.body);
    } catch {
      if (!res.headersSent && !res.destroyed) res.status(500).json({ error: 'MCP request failed' });
      else if (!res.writableEnded) res.end();
    } finally {
      res.off('close', abort);
      abort();
      await handler.close();
    }
  }];
}

module.exports = { createGate, createEndpoint, bindingRoutes, oauth };
