const api = require('../utils/ApiRegistry');
const { requireAuth } = require('../middleware/auth');
const { getRecommendationService } = require('../services/recommendations/AiRecommendationService');

const router = api.createRouter({
  tag: 'admin recommendations',
  basePath: '/admin/recommendations',
  description: 'おすすめの稼働状況',
});

router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

router.get({ path: '/status', summary: 'おすすめの稼働状況を取得', auth: 'admin' }, requireAuth, async (req, res) => {
  const user = req.user;
  if (user?.tokenType !== 'session' || (user.role !== 'admin' && !user.admin)) {
    return res.status(403).json({ error: '管理者としてログインしてください。' });
  }
  return res.json(await getRecommendationService(req.app.locals.dbAdapter).status());
});

module.exports = router;
