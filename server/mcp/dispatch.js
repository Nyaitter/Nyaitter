'use strict';

const { IncomingMessage, ServerResponse } = require('node:http');
const { Socket } = require('node:net');
const { endpointGuard } = require('../utils/ApiRegistry');
const { requireAuth } = require('../middleware/auth');
const { getClientIp } = require('../utils/clientIp');
const { oauthResource, oauthInternal } = require('./oauthContext');

const MAX_RESULT_BYTES = 1024 * 1024;
const OMIT = /^(?:authorization|cookie|set-cookie|password|password_hash|secret|client_secret|token|access_token|refresh_token|bot_token|session_token|private_key|ice_servers)$/i;

class ToolError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.result = { code, ...details };
  }
}

function invalid(field) {
  throw new ToolError('INVALID_INPUT', { field });
}

function matches(value, type) {
  if (type === 'integer') return Number.isSafeInteger(value);
  if (type === 'number') return Number.isFinite(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return value !== null && !Array.isArray(value) && typeof value === 'object';
  return typeof value === type;
}

function checkFields(group, input, fields) {
  const names = new Set(fields.map(field => field.name));
  if (Object.keys(input).some(k => !names.has(k))) invalid(group);
  for (const field of fields) {
    const { name, required, type } = field;
    if (!Object.hasOwn(input, name)) {
      if (required) invalid(group + '.' + name);
      continue;
    }
    const value = input[name];
    if (!(field.nullable && value === null) && !matches(value, type)) invalid(group + '.' + name);
  }
}

// Never accept a URL, path template, header, verb or arbitrary query from a tool.
function bind(op, { params = {}, query = {}, body = {} }) {
  if (Object.keys(params).some(key => !op.params.includes(key))) invalid('params');
  const path = op.path.replace(/:([A-Za-z0-9_]+)/g, (_, name) => {
    const value = params[name];
    const pattern = op.paramPatterns?.[name];
    if (!Object.hasOwn(params, name) || !(typeof value === 'string' || Number.isSafeInteger(value))
        || !value.toString() || value.toString().length > 256 || /[/\\%?#\s\x00-\x1f]/.test(value)
        || value === '.' || value === '..' || (pattern && !new RegExp('^(?:' + pattern + ')$').test(value))) {
      invalid('params.' + name);
    }
    return encodeURIComponent(value);
  });
  checkFields('query', query, op.query || []);
  checkFields('body', body, op.body || []);
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries({ ...query, ...op.fixedQuery })) {
    if (op.queryFlags?.includes(key)) {
      // The existing REST search recognizes "1", not "true".
      if (query.mode !== 'search') invalid('query.' + key);
      if (value === true) search.set(key, '1');
    } else if (Array.isArray(value)) for (const v of value) search.append(key, String(v));
    else search.set(key, String(value));
  }
  if (search.toString().length > 8192) invalid('query');
  return { suffix: path + (search.size ? '?' + search : ''), body };
}

function restFailure(status, retryAfter) {
  const code = ({
    400: 'INVALID_REQUEST', 401: 'UNAUTHENTICATED', 403: 'FORBIDDEN',
    404: 'NOT_FOUND', 409: 'CONFLICT', 413: 'PAYLOAD_TOO_LARGE',
    423: 'ACCOUNT_LOCKED', 429: 'RATE_LIMITED',
  })[status] || 'REST_ERROR';
  return new ToolError(code, { status, ...(status === 429 && Number.isFinite(+retryAfter)
    ? { retryAfterSeconds: +retryAfter } : {}) });
}

// Dispatch inside the same Express application. The peer is an unconnected stream,
// never a loopback/public request. Use a fresh request so guards, auth/revocation,
// pagination, feature access and rate limits see the *actual* REST method and path.
async function dispatch({ req, op, args, apiPath, signal }) {
  const { suffix, body } = bind(op, args);
  signal.throwIfAborted();
  const peer = new Socket();
  Object.defineProperty(peer, 'remoteAddress', { value: getClientIp(req) });
  peer.encrypted = req.secure;
  const child = new IncomingMessage(peer);
  child[oauthInternal] = true;
  if(req[oauthResource]) child[oauthResource] = req[oauthResource];
  child.method = op.method;
  child.url = apiPath(suffix);
  child.headers = { host: req.headers.host, authorization: req.headers.authorization, accept: 'application/json' };
  child.httpVersion = '1.1';
  child.httpVersionMajor = 1;
  child.httpVersionMinor = 1;
  if (op.method !== 'GET') {
    const bytes = Buffer.from(JSON.stringify(body));
    child.headers['content-type'] = 'application/json';
    child.headers['content-length'] = String(bytes.length);
    child.push(bytes);
  }
  child.push(null);
  child.complete = true;
  const res = new ServerResponse(child);
  let reached = false;
  child[endpointGuard] = (spec, response, next) => {
    if (signal.aborted || reached || spec.method.toUpperCase() !== op.method
        || spec.fullPath !== (op.registryPath || op.path)
        || (spec.auth || 'none') !== op.registryAuth
        || ['admin', 'session', 'frozen_session'].includes(spec.auth)) {
      return response.status(403).end();
    }
    return requireAuth(child, response, () => {
      if (signal.aborted || child.user.id !== req.user.id || child.user.tokenType !== req.user.tokenType || child.user.appAuthId !== req.user.appAuthId) {
        return response.status(403).end();
      }
      reached = true;
      next();
    });
  };
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', abort);
      if (err && reached && op.access !== 'read'
          && (res.statusCode >= 500 || res.statusCode < 400 || signal.aborted)) {
        err.result.outcomeUnknown = true;
      }
      if (signal.aborted) {
        res.emit('close');
      } else {
        if (err && res.statusCode < 400) res.statusCode = 502;
        res.finished = true;
        res.emit('finish');
      }
      peer.destroy();
      if (err) reject(err); else resolve(value);
    };
    const abort = () => finish(new ToolError('INTERRUPTED', { outcomeUnknown: reached && op.access !== 'read' }));
    signal.addEventListener('abort', abort, { once: true });
    // REST allowlist is JSON only. No forwarding of streams, headers, redirects,
    // cookies, server stack traces or raw server errors to the agent.
    res.write = () => { finish(new ToolError('UNSUPPORTED_RESPONSE')); return false; };
    res.end = chunk => {
      if (done) return res;
      const status = res.statusCode;
      if (status < 200 || status >= 300) finish(restFailure(status, res.getHeader('retry-after')));
      else if (!reached) finish(new ToolError('UNSUPPORTED_OPERATION'));
      else if (status === 204) finish(null, null);
      else if (!String(res.getHeader('content-type')).startsWith('application/json') || !chunk) {
        finish(new ToolError('UNSUPPORTED_RESPONSE'));
      } else if (Buffer.byteLength(chunk) > MAX_RESULT_BYTES) {
        finish(new ToolError('RESULT_TOO_LARGE', { maxBytes: MAX_RESULT_BYTES, outcomeUnknown: op.access !== 'read' }));
      } else {
        try {
          const value = JSON.parse(chunk, (key, v) =>
            OMIT.test(key) || op.omitResult?.includes(key) ? undefined : v);
          finish(null, value);
        } catch {
          finish(new ToolError('INVALID_RESPONSE'));
        }
      }
      return res;
    };
    req.app.handle(child, res, err => finish(new ToolError(err ? 'REST_ERROR' : 'UNSUPPORTED_OPERATION')));
  });
}

module.exports = { dispatch, ToolError };
