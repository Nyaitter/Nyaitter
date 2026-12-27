'use strict';

const express = require('express');
const { getPublicPostEmbed, getPostPreviewAttachments, getPublicUserEmbed } = require('../services/EmbedService');
const { servePublicPreviewAttachment } = require('./uploads');
const { servePublicPreviewIcon } = require('./users');

const router = express.Router();

router.get('/posts/:id', async (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  const id = Number(req.params.id);
  const key = req.query.file_id;
  if (!/^\d+$/.test(req.params.id) || !Number.isSafeInteger(id) || id <= 0 ||
      typeof key !== 'string' || !key) return res.sendStatus(404);
  try {
    const result = await getPublicPostEmbed(req.app.locals.dbAdapter, id);
    if (!getPostPreviewAttachments(result?.post).some(attachment => attachment?.key === key)) {
      return res.sendStatus(404);
    }
    return await servePublicPreviewAttachment(req, res);
  } catch (error) {
    return next(error);
  }
});

router.get('/users/:id/icon', async (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  const { id } = req.params;
  if (!/^\d+$/.test(id)) return res.sendStatus(404);
  try {
    const user = await getPublicUserEmbed(req.app.locals.dbAdapter, { id });
    if (!user) return res.sendStatus(404);
    return await servePublicPreviewIcon(req, res, user);
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
