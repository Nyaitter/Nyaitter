'use strict';
const oauthResource = Symbol('MCP OAuth resource');
const oauthInternal = Symbol('MCP internal dispatch');
const OAUTH_APP_PREFIX = 'mcp-oauth:';
const OAUTH_ACCESS_PREFIX = 'nymcp_';
module.exports = { oauthResource, oauthInternal, OAUTH_APP_PREFIX, OAUTH_ACCESS_PREFIX };
