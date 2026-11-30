'use strict';

const crypto = require('crypto');
const { extractViewContent } = require('../utils/viewContent');
const { ATTACHMENT_ID_PATTERN } = require('../utils/attachments');

// 保存済みポストの attachments と本文中の [attach=旧ID] 参照を、
// ポスト内で定義される短いアタッチメントIdと key の形へ変換する。
// 変換は決定的で、同じ入力からは常に同じ出力が得られる。
// 変換できないデータが1件でもあれば全体を中止し、対象と理由を返す。

const ATTACH_ELEMENT_REGEX = /\[([a-z]{1,6})=([^\]\s]{1,256}?)(?:\s*\/)?\]/g;

function deriveAttachmentId(seed, attempt = 0) {
  const input = attempt === 0 ? String(seed) : `${seed}#${attempt}`;
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 10);
}

function resolveAttachTagName(abbreviation) {
  const prefix = String(abbreviation || '').toLowerCase();
  if (!prefix) return null;
  return 'attach'.startsWith(prefix) ? 'attach' : null;
}

// クライアントの findAttachReferences と同じ規則で、本文中の実効参照と
// その引数の位置を返す。コード範囲とエスケープされた開始は対象外。
function findAttachReferenceSpans(content) {
  const blanked = String(content || '')
    .replace(/```[\s\S]*?(?:```|$)/g, (match) => ' '.repeat(match.length))
    .replace(/`[^`\r\n]{1,500}`/g, (match) => ' '.repeat(match.length));
  const spans = [];
  for (const match of blanked.matchAll(ATTACH_ELEMENT_REGEX)) {
    if (resolveAttachTagName(match[1]) !== 'attach') continue;
    let slashes = 0;
    for (let i = match.index - 1; i >= 0 && blanked[i] === '\\'; i -= 1) slashes += 1;
    if (slashes % 2 === 1) continue;
    const argStart = match.index + match[0].indexOf('=') + 1;
    spans.push({ id: match[2], argStart, argEnd: argStart + match[2].length });
  }
  return spans;
}

function parseAttachments(post, problems) {
  let attachments = post.attachments;
  if (attachments == null) return [];
  if (typeof attachments === 'string') {
    try {
      attachments = JSON.parse(attachments);
    } catch (_) {
      problems.push({ postId: post.id, reason: 'attachments is not valid JSON' });
      return null;
    }
  }
  if (!Array.isArray(attachments)) {
    problems.push({ postId: post.id, reason: 'attachments is not an array' });
    return null;
  }
  return attachments;
}

function auditDataset(posts, polls) {
  const unconvertible = [];
  const converted = new Map();
  const stats = {
    postsScanned: posts.length,
    postsTargeted: 0,
    postsConverted: 0,
    attachmentsConverted: 0,
    pollAttachmentsAdded: 0,
    referencesRewritten: 0,
    viewContentsRecomputed: 0,
    urlFieldsDropped: 0,
  };

  const pollIdSet = new Set(polls.map((poll) => String(poll.id)));
  const pollsByPostId = new Map();
  for (const poll of polls) {
    const key = String(poll.post_id);
    if (!pollsByPostId.has(key)) pollsByPostId.set(key, []);
    pollsByPostId.get(key).push(poll);
  }
  const postIds = new Set(posts.map((post) => String(post.id)));
  for (const poll of polls) {
    if (!postIds.has(String(poll.post_id))) {
      unconvertible.push({
        kind: 'poll',
        pollId: poll.id,
        postId: poll.post_id,
        reason: 'poll has no target post',
      });
    }
  }

  for (const post of posts) {
    const problems = [];
    const attachments = parseAttachments(post, problems);
    if (attachments === null) {
      unconvertible.push(...problems);
      continue;
    }

    const oldIdToNewId = new Map();
    const finalAttachments = [];
    const usedIds = new Set();
    let changed = false;

    attachments.forEach((attachment, index) => {
      if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)) {
        problems.push({ postId: post.id, reason: `attachment[${index}] is not an object` });
        return;
      }
      if (attachment.type === 'poll') {
        if (attachment.poll_id === undefined || attachment.poll_id === null || attachment.poll_id === '') {
          problems.push({ postId: post.id, reason: `attachment[${index}] is a poll without poll_id` });
          return;
        }
        if (!pollIdSet.has(String(attachment.poll_id))) {
          problems.push({ postId: post.id, reason: `attachment[${index}] references a missing poll`, detail: String(attachment.poll_id) });
          return;
        }
        if (typeof attachment.id === 'string') usedIds.add(attachment.id);
        finalAttachments.push(attachment);
        return;
      }
      if (typeof attachment.key === 'string' && attachment.key.length > 0) {
        if (typeof attachment.id !== 'string' || !ATTACHMENT_ID_PATTERN.test(attachment.id)) {
          problems.push({ postId: post.id, reason: `attachment[${index}] has a key but no valid id` });
          return;
        }
        if (attachment.url !== undefined) {
          const { url, ...rest } = attachment;
          finalAttachments.push(rest);
          stats.urlFieldsDropped += 1;
          changed = true;
        } else {
          finalAttachments.push(attachment);
        }
        usedIds.add(attachment.id);
        return;
      }
      if (typeof attachment.id !== 'string' || !attachment.id.startsWith('attachments/')) {
        problems.push({
          postId: post.id,
          reason: `attachment[${index}] id is not a storage key`,
          detail: typeof attachment.id === 'string' ? attachment.id.slice(0, 80) : String(attachment.id),
        });
        return;
      }
      const oldId = attachment.id;
      let attempt = 0;
      let newId = deriveAttachmentId(oldId);
      while (usedIds.has(newId)) {
        attempt += 1;
        newId = deriveAttachmentId(oldId, attempt);
      }
      usedIds.add(newId);
      oldIdToNewId.set(oldId, newId);
      const { id, url, ...rest } = attachment;
      if (url !== undefined) stats.urlFieldsDropped += 1;
      finalAttachments.push({ id: newId, key: oldId, ...rest });
      stats.attachmentsConverted += 1;
      changed = true;
    });

    if (problems.length > 0) {
      unconvertible.push(...problems);
      continue;
    }

    // 投票は attachments の外に単体で存在する旧形から、アタッチメントへ取り込む。
    const postPolls = pollsByPostId.get(String(post.id)) || [];
    for (const poll of postPolls) {
      const already = finalAttachments.some(
        (attachment) => attachment.type === 'poll' && String(attachment.poll_id) === String(poll.id),
      );
      if (already) continue;
      let attempt = 0;
      let pollAttachmentId = deriveAttachmentId(`poll:${poll.id}`);
      while (usedIds.has(pollAttachmentId)) {
        attempt += 1;
        pollAttachmentId = deriveAttachmentId(`poll:${poll.id}`, attempt);
      }
      usedIds.add(pollAttachmentId);
      finalAttachments.push({ id: pollAttachmentId, type: 'poll', poll_id: String(poll.id) });
      stats.pollAttachmentsAdded += 1;
      changed = true;
    }

    const finalIds = new Set(finalAttachments.map((attachment) => attachment.id));
    if (finalIds.size !== finalAttachments.length) {
      unconvertible.push({ postId: post.id, reason: 'duplicate attachment ids after conversion' });
      continue;
    }

    const spans = findAttachReferenceSpans(post.content);
    let newContent = String(post.content || '');
    const replacements = [];
    for (const span of spans) {
      if (oldIdToNewId.has(span.id)) {
        replacements.push({ ...span, newId: oldIdToNewId.get(span.id) });
      } else if (!finalIds.has(span.id)) {
        problems.push({
          postId: post.id,
          reason: 'attach reference has no target attachment in the same post',
          detail: span.id.slice(0, 80),
        });
      }
    }
    if (problems.length > 0) {
      unconvertible.push(...problems);
      continue;
    }
    for (const replacement of replacements.sort((a, b) => b.argStart - a.argStart)) {
      newContent = newContent.slice(0, replacement.argStart)
        + replacement.newId
        + newContent.slice(replacement.argEnd);
      stats.referencesRewritten += 1;
      changed = true;
    }

    const targeted = changed || spans.length > 0 || postPolls.length > 0 || attachments.length > 0;
    if (targeted) stats.postsTargeted += 1;
    if (!changed) continue;

    const newViewContent = extractViewContent(newContent);
    if (newViewContent !== (post.view_content ?? post.viewContent ?? null)) {
      stats.viewContentsRecomputed += 1;
    }
    converted.set(String(post.id), {
      ...post,
      content: newContent,
      attachments: finalAttachments,
      view_content: newViewContent,
    });
    stats.postsConverted += 1;
  }

  return { unconvertible, converted, stats };
}

function convertDataset(posts, polls) {
  const audit = auditDataset(posts, polls);
  if (audit.unconvertible.length > 0) {
    const error = new Error(`Unconvertible data: ${audit.unconvertible.length} item(s)`);
    error.unconvertible = audit.unconvertible;
    throw error;
  }
  const convertedPosts = posts.map((post) => audit.converted.get(String(post.id)) || post);
  return { posts: convertedPosts, stats: audit.stats };
}

// 変換後の全件検証。変換対象が残っていないことと、形が新形だけであることを確認する。
function verifyDataset(posts, polls) {
  const audit = auditDataset(posts, polls);
  const problems = [...audit.unconvertible];
  if (audit.converted.size > 0) {
    problems.push({ reason: 'conversion targets remain', detail: [...audit.converted.keys()].join(',') });
  }
  if (audit.stats.attachmentsConverted > 0 || audit.stats.pollAttachmentsAdded > 0 || audit.stats.referencesRewritten > 0) {
    problems.push({ reason: 'old-form data remains', detail: JSON.stringify(audit.stats) });
  }
  return { ok: problems.length === 0, problems, stats: audit.stats };
}

module.exports = {
  deriveAttachmentId,
  findAttachReferenceSpans,
  auditDataset,
  convertDataset,
  verifyDataset,
};
