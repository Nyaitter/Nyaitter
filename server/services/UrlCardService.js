const https = require('https');
const { resolvePublicAddresses } = require('../utils/publicAddress');
const { serializePost } = require('../utils/serialize');
const { parseEmbedTarget, getPublicGroup, getPublicStage } = require('./EmbedService');

const MAX_URL_LENGTH = 2048;
const MAX_HTML_BYTES = 128 * 1024;
const MAX_OEMBED_BYTES = 64 * 1024;
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 60 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 1000;
const MAX_PENDING_CARD_FETCHES = 256;
const cardCache = new Map();
const pendingCardFetches = new Map();

const urlCardAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 10000,
  maxSockets: 30,
  maxFreeSockets: 5,
  timeout: REQUEST_TIMEOUT_MS,
});

const cachePruner = setInterval(() => {
  pruneCardCache(Date.now());
}, 60000);
cachePruner.unref();

const OEMBED_JSON_TYPES = new Set([
  'application/json+oembed',
  'application/json',
  'text/json',
  'application/javascript',
  'text/javascript',
]);

const KNOWN_OEMBED_PROVIDERS = [
  { domains: ['youtube.com', 'youtu.be'], endpoint: 'https://www.youtube.com/oembed' },
  { domains: ['vimeo.com'], endpoint: 'https://vimeo.com/api/oembed.json' },
  { domains: ['tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com'], endpoint: 'https://www.tiktok.com/oembed' },
  { domains: ['soundcloud.com', 'on.soundcloud.com'], endpoint: 'https://soundcloud.com/oembed' },
  { domains: ['flickr.com', 'flic.kr'], endpoint: 'https://www.flickr.com/services/oembed/' },
  { domains: ['reddit.com', 'redd.it'], endpoint: 'https://www.reddit.com/oembed' },
  { domains: ['tumblr.com'], endpoint: 'https://www.tumblr.com/oembed/1.0' },
  { domains: ['codepen.io'], endpoint: 'https://codepen.io/api/oembed' },
  { domains: ['speakerdeck.com'], endpoint: 'https://speakerdeck.com/oembed.json' },
  { domains: ['mixcloud.com'], endpoint: 'https://www.mixcloud.com/oembed/' },
  { domains: ['dailymotion.com', 'dai.ly'], endpoint: 'https://www.dailymotion.com/services/oembed' },
  { domains: ['spotify.com', 'spotify.link'], endpoint: 'https://open.spotify.com/oembed' },
  { domains: ['twitter.com', 'x.com', 't.co'], endpoint: 'https://publish.twitter.com/oembed' },
  { domains: ['slideshare.net'], endpoint: 'https://www.slideshare.net/api/oembed/2' },
  { domains: ['sketchfab.com'], endpoint: 'https://sketchfab.com/oembed' },
  { domains: ['giphy.com'], endpoint: 'https://giphy.com/services/oembed' },
  { domains: ['pinterest.com', 'pin.it'], endpoint: 'https://www.pinterest.com/oembed.json' },
  { domains: ['imgur.com'], endpoint: 'https://api.imgur.com/oembed.json' },
  { domains: ['streamable.com'], endpoint: 'https://api.streamable.com/oembed.json' },
];

function decodeUrlEntities(value) {
  return String(value || '')
    .replace(/&amp;|&#0*38;|&#x0*26;/gi, '&');
}

function normalizeTargetUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_LENGTH) {
    return null;
  }
  const decodedValue = decodeUrlEntities(value);
  if (/[\u0000-\u001F\u007F]/.test(decodedValue)) return null;

  try {
    const target = new URL(decodedValue);
    const hostname = target.hostname.toLowerCase().replace(/\.$/, '');
    if (
      target.protocol !== 'https:' ||
      target.username ||
      target.password ||
      (target.port && target.port !== '443') ||
      !hostname ||
      hostname === 'localhost' ||
      hostname.endsWith('.localhost')
    ) {
      return null;
    }
    target.hostname = hostname;
    target.hash = '';
    return target;
  } catch (_) {
    return null;
  }
}

function readAttribute(tag, name) {
  const unquotedValue = `[^\\s"'=<>${String.fromCharCode(96)}]+`;
  const expression = new RegExp(
    `\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|(${unquotedValue}))`,
    'i',
  );
  const match = expression.exec(tag);
  return match ? match[1] ?? match[2] ?? match[3] ?? '' : '';
}

function decodeHtmlText(value, maximumLength) {
  const decoded = String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, code) => {
      const parsed = String(code).toLowerCase().startsWith('x')
        ? Number.parseInt(String(code).slice(1), 16)
        : Number.parseInt(code, 10);
      return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 0x10ffff
        ? String.fromCodePoint(parsed)
        : '';
    })
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return decoded.slice(0, maximumLength);
}

function findMetaContent(html, acceptedKeys, maximumLength = 280) {
  const tags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const key = (readAttribute(tag, 'property') || readAttribute(tag, 'name')).toLowerCase();
    if (!acceptedKeys.has(key)) continue;
    const content = decodeHtmlText(readAttribute(tag, 'content'), maximumLength);
    if (content) return content;
  }
  return '';
}

function firstText(values, maximumLength) {
  for (const value of values) {
    const text = decodeHtmlText(value, maximumLength);
    if (text) return text;
  }
  return '';
}

function getJsonLdNodes(value, nodes = [], depth = 0) {
  if (depth > 4 || value === null || value === undefined) return nodes;
  if (Array.isArray(value)) {
    value.forEach((entry) => getJsonLdNodes(entry, nodes, depth + 1));
    return nodes;
  }
  if (typeof value !== 'object') return nodes;
  nodes.push(value);
  if (value['@graph']) getJsonLdNodes(value['@graph'], nodes, depth + 1);
  if (value.mainEntity) getJsonLdNodes(value.mainEntity, nodes, depth + 1);
  return nodes;
}

function getJsonLdName(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return getJsonLdName(value[0]);
  if (value && typeof value === 'object') return value.name || value.headline || '';
  return '';
}

function parseJsonLdMetadata(html) {
  const nodes = [];
  const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let match;
  while ((match = scriptPattern.exec(html)) !== null) {
    const type = readAttribute(`<script ${match[1]}>`, 'type').toLowerCase();
    if (type !== 'application/ld+json') continue;
    try {
      getJsonLdNodes(JSON.parse(match[2]), nodes);
    } catch (_) {
      // JSON-LD is optional metadata. Invalid blocks are ignored.
    }
  }

  for (const node of nodes) {
    const type = Array.isArray(node['@type']) ? node['@type'].join(' ') : String(node['@type'] || '');
    if (/BreadcrumbList|WebSite|Organization|Person/i.test(type)) continue;
    const title = firstText([node.headline, node.name, node.title], 160);
    const description = firstText([node.description, node.abstract], 280);
    const siteName = firstText([
      getJsonLdName(node.publisher),
      getJsonLdName(node.sourceOrganization),
      getJsonLdName(node.author),
    ], 100);
    if (title || description || siteName) return { title, description, siteName };
  }
  return { title: '', description: '', siteName: '' };
}

function parseCardMetadata(html, targetUrl) {
  const titleTag = /<title\b[^>]*>([\s\S]{0,4096}?)<\/title\s*>/i.exec(html);
  const jsonLd = parseJsonLdMetadata(html);
  const title = firstText([
    findMetaContent(html, new Set(['og:title', 'twitter:title']), 160),
    jsonLd.title,
    titleTag?.[1],
    targetUrl.hostname,
  ], 160);
  const description = firstText([
    findMetaContent(html, new Set(['og:description', 'twitter:description', 'description']), 280),
    jsonLd.description,
  ], 280);
  const siteName = firstText([
    findMetaContent(html, new Set(['og:site_name', 'twitter:site', 'application-name']), 100),
    jsonLd.siteName,
  ], 100);
  return {
    url: targetUrl.href,
    hostname: targetUrl.hostname,
    title,
    description,
    site_name: siteName,
  };
}

function hasRelation(tag, relation) {
  return readAttribute(tag, 'rel')
    .toLowerCase()
    .split(/\s+/)
    .includes(relation);
}

function isJsonOEmbedType(value) {
  return OEMBED_JSON_TYPES.has(String(value || '').toLowerCase().split(';')[0].trim());
}

function resolveOEmbedEndpoint(value, baseUrl) {
  try {
    return normalizeTargetUrl(new URL(value, baseUrl).href);
  } catch (_) {
    return null;
  }
}

function findOEmbedEndpointInHtml(html, targetUrl) {
  const tags = html.match(/<link\b[^>]*>/gi) || [];
  for (const tag of tags) {
    if (!hasRelation(tag, 'alternate') || !isJsonOEmbedType(readAttribute(tag, 'type'))) continue;
    const endpoint = resolveOEmbedEndpoint(readAttribute(tag, 'href'), targetUrl);
    if (endpoint) return endpoint;
  }
  return null;
}

function findOEmbedEndpointInLinkHeader(linkHeader, targetUrl) {
  const value = Array.isArray(linkHeader) ? linkHeader.join(',') : String(linkHeader || '');
  const expression = /<([^>]+)>((?:\s*;\s*[^,]+)*)/g;
  let match;
  while ((match = expression.exec(value)) !== null) {
    const parameters = match[2];
    const rel = /;\s*rel\s*=\s*"?([^";,]+)"?/i.exec(parameters)?.[1] || '';
    const type = /;\s*type\s*=\s*"?([^";,]+)"?/i.exec(parameters)?.[1] || '';
    if (!rel.toLowerCase().split(/\s+/).includes('alternate') || !isJsonOEmbedType(type)) continue;
    const endpoint = resolveOEmbedEndpoint(match[1], targetUrl);
    if (endpoint) return endpoint;
  }
  return null;
}

function buildKnownOEmbedEndpoint(targetUrl) {
  const hostname = targetUrl.hostname.toLowerCase();
  const provider = KNOWN_OEMBED_PROVIDERS.find(({ domains }) =>
    domains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`)),
  );
  if (!provider) return null;

  const endpoint = new URL(provider.endpoint);
  endpoint.searchParams.set('url', targetUrl.href);
  endpoint.searchParams.set('format', 'json');
  return normalizeTargetUrl(endpoint.href);
}

function isExpectedContentType(contentType, type) {
  const normalized = String(contentType || '').toLowerCase();
  if (type === 'html') {
    return /(^|\/)html(?:;|$)|application\/xhtml\+xml/.test(normalized);
  }
  return isJsonOEmbedType(normalized);
}

function fetchResource(targetUrl, { type, maxBytes, redirectCount = 0, deadlineAt = Date.now() + REQUEST_TIMEOUT_MS }) {
  // 期限はリダイレクトをまたいで通して数える。少しずつ送り続ける相手でも
  // 無通信の検出だけでは接続と待ち行列を保持され続けてしまう。
  const remainingMs = () => deadlineAt - Date.now();
  if (remainingMs() <= 0) return Promise.reject(new Error('URL card request timed out'));
  let dnsTimer;
  const addressesPromise = Promise.race([
    resolvePublicAddresses(targetUrl.hostname),
    new Promise((_, reject) => {
      dnsTimer = setTimeout(() => reject(new Error('URL card request timed out')), remainingMs());
      dnsTimer.unref?.();
    }),
  ]).finally(() => clearTimeout(dnsTimer));
  return addressesPromise.then((addresses) => {
    const address = addresses[0];
    return new Promise((resolve, reject) => {
      let completed = false;
      let deadlineTimer = null;
      const finish = (callback) => (value) => {
        if (completed) return;
        completed = true;
        clearTimeout(deadlineTimer);
        callback(value);
      };
      const request = https.request(
        {
          protocol: 'https:',
          hostname: targetUrl.hostname,
          port: 443,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: 'GET',
          agent: urlCardAgent,
          headers: {
            Accept: type === 'html'
              ? 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1'
              : 'application/json,application/json+oembed;q=0.9,text/json;q=0.8,*/*;q=0.1',
            'Accept-Encoding': 'identity',
            'User-Agent': 'Nyaitter-URLCard/1.0',
            Range: `bytes=0-${maxBytes - 1}`,
          },
          servername: targetUrl.hostname,
          lookup: (_hostname, options, callback) => {
            // Node.jsのautoSelectFamilyはlookupへall:trueを渡す。
            // 単一値だけ返すとERR_INVALID_IP_ADDRESSになり、oEmbed取得全体がnullへ後退する。
            if (options?.all) {
              callback(null, [{ address: address.address, family: address.family }]);
              return;
            }
            callback(null, address.address, address.family);
          },
        },
        (response) => {
          const status = Number(response.statusCode || 0);
          if (status >= 300 && status < 400 && response.headers.location) {
            response.destroy();
            if (redirectCount >= MAX_REDIRECTS) {
              finish(reject)(new Error('Too many redirects'));
              return;
            }
            const redirected = normalizeTargetUrl(
              new URL(response.headers.location, targetUrl).href,
            );
            if (!redirected) {
              finish(reject)(new Error('Unsafe redirect target'));
              return;
            }
            fetchResource(redirected, { type, maxBytes, redirectCount: redirectCount + 1, deadlineAt }).then(
              finish(resolve),
              finish(reject),
            );
            return;
          }

          const contentType = response.headers['content-type'];
          if (status < 200 || status >= 300 || !isExpectedContentType(contentType, type)) {
            response.destroy();
            finish(reject)(new Error('Unexpected target content type'));
            return;
          }

          const chunks = [];
          let totalBytes = 0;
          response.on('data', (chunk) => {
            if (completed) return;
            totalBytes += chunk.length;
            if (totalBytes > maxBytes) {
              response.destroy();
              finish(reject)(new Error('Remote response is too large'));
              return;
            }
            chunks.push(chunk);
          });
          response.on('end', finish(() => {
            resolve({
              targetUrl,
              headers: response.headers,
              body: Buffer.concat(chunks, totalBytes).toString('utf8'),
            });
          }));
          response.on('error', finish(reject));
        },
      );
      request.setTimeout(Math.max(1, remainingMs()), () => {
        request.destroy(new Error('URL card request timed out'));
      });
      deadlineTimer = setTimeout(() => {
        request.destroy(new Error('URL card request timed out'));
      }, Math.max(1, remainingMs()));
      deadlineTimer.unref?.();
      request.on('error', finish(reject));
      request.end();
    });
  });
}

async function getOEmbedCard(endpoint, sourceUrl) {
  if (!endpoint) return null;
  try {
    const { body } = await fetchResource(endpoint, {
      type: 'json',
      maxBytes: MAX_OEMBED_BYTES,
    });
    const payload = JSON.parse(body);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const title = firstText([payload.title, payload.author_name, payload.provider_name], 160);
    const description = firstText([payload.description, payload.author_name], 280);
    const siteName = firstText([payload.provider_name, payload.provider_url], 100);
    if (!title && !description && !siteName) return null;
    return {
      url: sourceUrl.href,
      hostname: sourceUrl.hostname,
      title,
      description,
      site_name: siteName,
    };
  } catch (_) {
    return null;
  }
}

function mergeCards(primary, fallback) {
  if (!fallback) return primary;
  return {
    url: primary.url,
    hostname: primary.hostname,
    title: fallback.title || primary.title,
    description: fallback.description || primary.description,
    site_name: fallback.site_name || primary.site_name,
  };
}

function pruneCardCache(now) {
  for (const [key, entry] of cardCache) {
    if (!entry || entry.expiresAt <= now) cardCache.delete(key);
  }
  while (cardCache.size > MAX_CACHE_ENTRIES) {
    cardCache.delete(cardCache.keys().next().value);
  }
}

function extractNyaitterPostIdFromRawString(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const match = raw.match(/(?:#post\/|\/posts\/|\?post=)(\d+)/i) ||
                raw.match(/\/@[^/\s]+\/posts\/(\d+)/i);
  if (match && match[1]) {
    const id = Number(match[1]);
    if (Number.isInteger(id) && id > 0) return id;
  }
  return null;
}

function pendingCardFetchFull(key) {
  return !pendingCardFetches.has(key) && pendingCardFetches.size >= MAX_PENDING_CARD_FETCHES;
}

async function getUrlCard(value, context = {}) {
  const now = Date.now();
  pruneCardCache(now);

  // 1. Check if raw URL/path matches a Nyaitter post and can be resolved via database
  const detectedPostId = extractNyaitterPostIdFromRawString(value);
  if (detectedPostId && context.db && typeof context.db.getPostById === 'function') {
    // 公開範囲の変更を遅らせないため、投稿カード自体は保持しない。
    const postCacheKey = `nyaitter:${detectedPostId}:${context.currentUserId || 0}`;
    const pendingPost = pendingCardFetches.get(postCacheKey);
    if (pendingPost) return pendingPost;
    if (pendingCardFetchFull(postCacheKey)) return null;
    const postTask = (async () => {
      try {
        const post = await context.db.getPostById(detectedPostId);
        if (!post) return null;
        const serialized = await serializePost(
          context.db,
          post,
          context.currentUserId || null,
          0,
          context.publicUrl || null,
          context.knownViewer || null,
        );
        if (!serialized) return null;
        const postCard = {
          type: 'nyaitter_post',
          url: value,
          post_id: Number(post.id),
          post: serialized,
        };
        return postCard;
      } catch (_) {
        return null;
      }
    })();
    pendingCardFetches.set(postCacheKey, postTask);
    try {
      const postCard = await postTask;
      if (postCard) return postCard;
    } finally {
      if (pendingCardFetches.get(postCacheKey) === postTask) pendingCardFetches.delete(postCacheKey);
    }
  }

  // 2. Nyaitter のグループ・ステージは、公開範囲を確認したうえで
  //    自ホストへのクローラーアクセスに依存せずリンクカードを作る。
  const entity = parseEmbedTarget(value);
  if (entity && context.db) {
    try {
      // 同じグループ・ステージへの同時リクエストは1回の取得に集約する。
      // 公開範囲の変更を遅らせないため、結果自体は保持しない。
      const entityKey = `entity:${entity.kind}:${entity.id}`;
      let entityTask = pendingCardFetches.get(entityKey);
      if (!entityTask && pendingCardFetchFull(entityKey)) return null;
      if (!entityTask) {
        entityTask = entity.kind === 'group'
          ? getPublicGroup(context.db, entity.id)
          : getPublicStage(context.db, entity.id);
        pendingCardFetches.set(entityKey, entityTask);
        const forget = () => {
          if (pendingCardFetches.get(entityKey) === entityTask) pendingCardFetches.delete(entityKey);
        };
        entityTask.then(forget, forget);
      }
      const resolved = await entityTask;
      if (entity.kind === 'group' && resolved) {
        return {
          type: 'link',
          url: value,
          hostname: 'Nyaitter',
          title: `${resolved.name || 'グループ'} - Nyaitter`,
          description: String(resolved.description || 'Nyaitterのグループ').slice(0, 280),
          site_name: 'Nyaitter',
        };
      }
      if (entity.kind !== 'group' && resolved) {
        return {
          type: 'link',
          url: value,
          hostname: 'Nyaitter',
          title: `${resolved.stage.name || 'ステージ'} - Nyaitter`,
          description: String(resolved.stage.description || `${resolved.host?.name || 'ホスト'}が配信するステージ`).slice(0, 280),
          site_name: 'Nyaitter',
        };
      }
    } catch (_) {}
  }

  const targetUrl = normalizeTargetUrl(value);
  if (!targetUrl) return null;

  const cacheKey = `${targetUrl.href}:${context.currentUserId || 0}`;
  const cached = cardCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.card;

  // 同一URLへの同時リクエストは1回の取得に集約し、失敗は短時間だけ再試行を止める。
  const pending = pendingCardFetches.get(cacheKey);
  if (pending) return pending;
  if (pendingCardFetchFull(cacheKey)) return null;

  const task = (async () => {
    // 2. Standard remote URL resolution (oEmbed / Open Graph)
    let card = await getOEmbedCard(buildKnownOEmbedEndpoint(targetUrl), targetUrl);
    if (!card) {
      try {
        const { body, headers, targetUrl: finalUrl } = await fetchResource(targetUrl, {
          type: 'html',
          maxBytes: MAX_HTML_BYTES,
        });
        card = parseCardMetadata(body, finalUrl);
        const discoveredEndpoint =
          findOEmbedEndpointInLinkHeader(headers.link, finalUrl) ||
          findOEmbedEndpointInHtml(body, finalUrl);
        card = mergeCards(card, await getOEmbedCard(discoveredEndpoint, finalUrl));
      } catch (_) {
        cardCache.set(cacheKey, { card: null, expiresAt: Date.now() + NEGATIVE_CACHE_TTL_MS });
        return null;
      }
    }

    if (card && !card.type) {
      card.type = 'link';
    }

    cardCache.set(cacheKey, { card, expiresAt: Date.now() + CACHE_TTL_MS });
    pruneCardCache(Date.now());
    return card;
  })();
  pendingCardFetches.set(cacheKey, task);
  try {
    return await task;
  } finally {
    pendingCardFetches.delete(cacheKey);
  }
}

function clearUrlCardCache() {
  cardCache.clear();
  pendingCardFetches.clear();
}

module.exports = {
  getUrlCard,
  fetchResource,
  extractNyaitterPostIdFromRawString,
  clearUrlCardCache,
};
