'use strict';

const { dmIdPattern } = require('./catalog');
const DM_ID = new RegExp('^' + dmIdPattern + '$');
const ITEM_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_WAIT_MS = 20_000;
const DEFAULT_WAIT_MS = 15_000;
// 既読や非表示メッセージの通知が相次いでも、1要求あたりの再照会数を制限する。
const MAX_EARLY_READS = 2;

const watchTool = {
  name: 'nyaitter_watch',
  description: 'Watch one accepted DM or your notifications for a change of latest visible ID. ' +
    'Pass the last seen ID (null for empty) to catch changes between requests. Omitting it waits from now; ' +
    'timeoutMs: 0 takes a snapshot. Read history after a change. No message bodies or read receipts.',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['kind'],
    properties: {
      kind: { type: 'string', enum: ['dm', 'notifications'] },
      dmId: { description: 'Room ID, required for dm only', anyOf: [
        { type: 'string', pattern: DM_ID.source }, { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      ] },
      afterId: { anyOf: [{ type: 'string', pattern: ITEM_ID.source }, { type: 'null' }] },
      timeoutMs: { type: 'integer', minimum: 0, maximum: MAX_WAIT_MS, default: DEFAULT_WAIT_MS },
    },
  },
};

function validate(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)
      || Object.keys(args).some(key => !Object.hasOwn(watchTool.inputSchema.properties, key))
      || !Object.hasOwn(args, 'kind') || !['dm', 'notifications'].includes(args.kind)
      || (args.kind === 'dm'
        ? !Object.hasOwn(args, 'dmId') || (typeof args.dmId !== 'string' && !Number.isSafeInteger(args.dmId)) || !DM_ID.test(String(args.dmId))
        : Object.hasOwn(args, 'dmId'))
      || (Object.hasOwn(args, 'afterId') && args.afterId !== null
        && (typeof args.afterId !== 'string' || !ITEM_ID.test(args.afterId)))
      || (Object.hasOwn(args, 'timeoutMs') && (!Number.isInteger(args.timeoutMs)
        || args.timeoutMs < 0 || args.timeoutMs > MAX_WAIT_MS))) {
    throw new TypeError('Invalid watch arguments');
  }
}

// 返すのは認可済みの REST 応答の ID のみ。空の履歴と不正な応答を混同しない。
function latest(payload, query) {
  let items;
  if (query.kind === 'dm') {
    const room = payload?.dm?.[0];
    if (!room || String(room.id) !== query.dmId) throw new Error('Invalid DM snapshot');
    if (room.is_pending === true) return { state: 'invite_pending', latestId: null };
    if (room.is_accepted !== true) throw new Error('DM unavailable');
    items = room.post;
  } else {
    items = payload?.notifications;
  }
  if (!Array.isArray(items)) throw new Error('Invalid inbox snapshot');
  if (!items.length) return { latestId: null };
  const item = query.kind === 'dm' ? items.at(-1) : items[0];
  if (!['string', 'number'].includes(typeof item?.id) || !ITEM_ID.test(String(item.id))) {
    throw new Error('Invalid inbox item');
  }
  return { latestId: String(item.id) };
}

async function watch({ req, args, read, signal }) {
  validate(args);
  const scopes=args.kind==='dm'?['dm:read','read:dm']:['notifications:read','read:notifications'];
  const appAllowed=req.user?.tokenType==='app' && req.user.mcpOAuth && scopes.some(scope=>req.user.scopes?.includes(scope));
  if ((req.user?.tokenType !== 'bot' && !appAllowed) || !Number.isSafeInteger(req.user.id) || req.user.id <= 0) {
    throw new Error(req.user?.mcpOAuth ? 'Watch scope required' : 'Bot authentication required');
  }
  signal?.throwIfAborted();
  const { kind, timeoutMs = DEFAULT_WAIT_MS } = args;
  const query = kind === 'dm' ? { kind, dmId: String(args.dmId) } : { kind };
  const snapshot = async () => {
    const payload = await read(query);
    signal?.throwIfAborted();
    return latest(payload, query);
  };
  if (!timeoutMs) return { ...query, state: 'snapshot', ...await snapshot() };

  // 先に購読して初回照会中の到着も拾う。シグナルは認可判定や履歴の代わりには使わない。
  const wakeups = req.app.locals.realtime.inboxWakeups;
  const slot = wakeups.subscribe(req.user.id, kind, query.dmId);
  if (!slot) return { ...query, state: 'busy', retryAfterMs: 1000 };
  const timer = setTimeout(slot.close, timeoutMs);
  signal?.addEventListener('abort', slot.close, { once: true });
  try {
    const initial = await snapshot();
    if (initial.state) return { ...query, ...initial };
    const afterId = Object.hasOwn(args, 'afterId') ? args.afterId : initial.latestId;
    if (initial.latestId !== afterId) return { ...query, state: 'changed', ...initial };
    for (let count = 0; ; count++) {
      const pulse = await slot.next();
      signal?.throwIfAborted();
      if (pulse && count >= MAX_EARLY_READS) continue;
      // 他プロセスからの書き込みや配信欠落も待機終了時の再照会で拾う。
      const current = await snapshot();
      if (current.state) return { ...query, ...current };
      if (current.latestId !== afterId) return { ...query, state: 'changed', ...current };
      if (!pulse) return { ...query, state: 'timeout', ...current };
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', slot.close);
    slot.close();
  }
}

module.exports = { watch, watchTool };
