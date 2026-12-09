'use strict';

const api = require('../utils/ApiRegistry');
const { createRateLimiter } = require('../middleware/rateLimit');
const { requireAuth } = require('../middleware/auth');

const router = api.createRouter({
  tag: 'decorations',
  basePath: '/decorations',
  description: '本文装飾 API',
});

const config = require('../config');

const decorationsLimiter = createRateLimiter({ windowMs: 60 * 1000, max: config.limits.decorationsRatePerMinute });

router.post({
  path: '/',
  summary: '本文の装飾',
  auth: 'required',
}, requireAuth, decorationsLimiter, async (req, res) => {
  const service = req.app.locals.decorationsService;
  if (!service) return res.status(503).json({ error: '装飾は現在利用できません' });
  const body = req.body || {};
  try {
    const result = await service.decorate({
      text: body.text,
      direction: body.direction,
      decorations: body.decorations,
    });
    return res.json({ text: result.text });
  } catch (error) {
    if (!Number.isInteger(error?.status)) console.error('[decorations] decoration error:', error);
    const status = Number.isInteger(error?.status) ? error.status : 500;
    return res.status(status).json({ error: Number.isInteger(error?.status) ? error.message : '装飾に失敗しました' });
  }
});

module.exports = router;
