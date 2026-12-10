'use strict';

const api = require('../utils/ApiRegistry');
const fs = require('fs');
const path = require('path');
const config = require('../config');

const router = api.createRouter({
  tag: 'rules',
  basePath: '/rules',
  description: '利用規約・コミュニティルール API',
});

function getRulesFilePath() {
  const configured = config.rules?.filePath || 'rule.nd';
  if (path.isAbsolute(configured)) return configured;
  const cwdPath = path.resolve(process.cwd(), configured);
  if (fs.existsSync(cwdPath)) return cwdPath;
  const rootPath = path.resolve(__dirname, '..', '..', configured);
  if (fs.existsSync(rootPath)) return rootPath;
  const serverPath = path.resolve(__dirname, '..', configured);
  if (fs.existsSync(serverPath)) return serverPath;
  return cwdPath;
}

// 規約はリクエストごとに読み直さず、更新時刻と大きさが変わったときだけ読む。
let cachedRules = null;

function readRulesFile(filePath) {
  const stats = fs.statSync(filePath, { bigint: true });
  const key = `${filePath}:${stats.ino}:${stats.mtimeNs}:${stats.size}`;
  if (cachedRules?.key === key) return cachedRules;
  const content = fs.readFileSync(filePath, 'utf8');
  cachedRules = {
    key,
    content,
    updatedAt: new Date(Number(stats.mtimeNs / 1000000n + (stats.mtimeNs % 1000000n >= 500000n ? 1n : 0n))).toISOString(),
  };
  return cachedRules;
}

router.get({
  path: '/',
  summary: 'コミュニティルール・利用規約テキストの取得',
  auth: 'none',
}, (req, res) => {
  try {
    const filePath = getRulesFilePath();
    if (fs.existsSync(filePath)) {
      const { content, updatedAt } = readRulesFile(filePath);
      return res.json({
        success: true,
        rules: content,
        updated_at: updatedAt,
      });
    }
    return res.json({
      success: true,
      rules: '# コミュニティルール\n\n現在、利用規約・ルールは設定されていません。',
      updated_at: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[rules] Failed to load rules file:', error);
    return res.status(500).json({
      success: false,
      error: 'ルールの読み込みに失敗しました。',
    });
  }
});

module.exports = router;
module.exports.readRulesFile = readRulesFile;
