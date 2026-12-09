'use strict';

const api = require('../utils/ApiRegistry');
const { createRateLimiter } = require('../middleware/rateLimit');
const { requireAuth } = require('../middleware/auth');

const router = api.createRouter({
  tag: 'translate',
  basePath: '/translate',
  description: 'テキスト翻訳 API',
});

const config = require('../config');

const translateLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 60 });

const MAX_BATCH = config.limits.translateMaxBatch;

function toResponse(result) {
  return {
    translated_text: result.translatedText,
    source_language: result.sourceLanguage,
    target_language: result.targetLanguage,
    cached: !!result.cached,
  };
}

router.post({
  path: '/',
  summary: 'テキストの翻訳',
  auth: 'required',
}, requireAuth, translateLimiter, async (req, res) => {
  const service = req.app.locals.translationService;
  if (!service) return res.status(503).json({ error: '翻訳は現在利用できません' });
  const body = req.body || {};
  const targetLanguage = body.target_language ?? body.targetLanguage;
  const sourceLanguage = body.source_language ?? body.sourceLanguage;
  try {
    if (Array.isArray(body.texts)) {
      if (body.texts.length > MAX_BATCH) return res.status(400).json({ error: '一度に翻訳できる数を超えています' });
      // サービス側で同時実行数と重複が制御されるため、バッチは並列に流す。
      const translations = await Promise.all(body.texts.map(async (text) => (
        toResponse(await service.translate({ text, targetLanguage, sourceLanguage }))
      )));
      return res.json({ translations });
    }
    const result = await service.translate({ text: body.text, targetLanguage, sourceLanguage });
    return res.json(toResponse(result));
  } catch (error) {
    return res.status(error.statusCode || 400).json({ error: error.message || '翻訳に失敗しました' });
  }
});

module.exports = router;
