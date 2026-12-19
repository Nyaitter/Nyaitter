'use strict';

const config = require('../config');
const { getAuthenticatedPrincipal } = require('./auth');

function denyGuestBrowsing(res) {
  res.set('Cache-Control', 'private, no-store');
  return res.status(401).json({ error: 'Login required', code: 'GUEST_BROWSING_DISABLED' });
}

async function requireSignedInForBrowsing(req, res, next) {
  if (!config.server.guestBrowsingDisabled) return next();

  res.vary('Cookie');
  res.vary('Authorization');
  res.vary('X-Api-Key');
  res.set('Cache-Control', 'private, no-store');
  try {
    if (!await getAuthenticatedPrincipal(req)) return denyGuestBrowsing(res);
  } catch (error) {
    return next(error);
  }
  return next();
}

function requireSignedInForBrowsingGet(req, res, next) {
  return req.method === 'GET' || req.method === 'HEAD'
    ? requireSignedInForBrowsing(req, res, next)
    : next();
}

module.exports = { denyGuestBrowsing, requireSignedInForBrowsing, requireSignedInForBrowsingGet };
