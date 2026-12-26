const api = require('../utils/ApiRegistry');
const { createRateLimiter } = require('../middleware/rateLimit');
const { optionalAuth } = require('../middleware/auth');
const { getUrlCard } = require('../services/UrlCardService');
const { getPublicUrl } = require('../utils/nyaitterAddress');
const { hasAppScope } = require('../utils/appScope');

const router = api.createRouter({
  tag: 'url-cards',
  basePath: '/url-cards',
  description: 'URL カード・OGP メタデータ取得 API',
});

const urlCardLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 60 });

router.get({
  path: '/',
  summary: '指定 URL の OGP カード情報の取得',
  auth: 'optional',
}, optionalAuth, urlCardLimiter, async (req, res) => {
  const url = typeof req.query.url === 'string' ? req.query.url : '';
  const db = req.app.locals.dbAdapter;
  // 投稿の閲覧権限を持たない連携アプリでは、所有者として非公開投稿を
  // 読ませない。外部URLのカードはゲストと同じ範囲で使える。
  const asOwner = req.user && hasAppScope(req.user, ['posts:read', 'read:posts']);
  const currentUserId = asOwner ? req.user.id : null;
  const knownViewer = asOwner ? (req.user?.visibilityUser || null) : null;
  const publicUrl = getPublicUrl(req);

  const card = await getUrlCard(url, {
    db,
    currentUserId,
    knownViewer,
    publicUrl,
  });
  // 投稿カードは閲覧者ごとに内容が変わるため、共有キャッシュに載せない。
  if (card?.type === 'nyaitter_post') {
    res.set('Cache-Control', 'private, no-store');
  } else if (req.user) {
    res.set('Cache-Control', 'private, max-age=300');
  } else {
    res.set('Cache-Control', 'public, max-age=60');
  }
  res.json({ card });
});

module.exports = router;
