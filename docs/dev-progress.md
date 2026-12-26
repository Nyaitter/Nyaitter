# Nyaitter 全プロジェクト開発進捗ログ (PROGRESS)

最終更新: 2026-12-27 02:15 JST

## 完了 (Done)

### 1. Nyaitter/Nyaitter (Server) — `dev` ブランチ
- [x] 既存の `origin/dev` に最新の `origin/main` をマージして同期
- [x] **MCP カタログ整合・D1 軽量プロファイル取得修正** ([15d0bbb](https://github.com/Nyaitter/Nyaitter/commit/15d0bbb))
  - `server/mcp/catalog.js`: ゲストホスト対応に合わせ `POST /calls/stages`・`PATCH /calls/stages/:id` の認証を `optional` に更新し、新規の信頼内訳 API (`GET /users/me/reputation/summary`, `GET /users/me/reputation/factors`) を登録
  - `server/adapters/database/d1/D1Adapter.js`: `getForyouRelevanceProfile` で未定義の `updated_at: undefined` を出力しないよう修正
  - `server/services/realtime/round97-91.test.js`: D1 専用の `/users/1/foryou-relevance-profile` 経路に合わせてテスト更新
- [x] **Server の NAP 依存廃止** ([1453f09](https://github.com/Nyaitter/Nyaitter/commit/1453f09))
  - `nap_modules/` を `server/vendor/` へ移行し、`server/utils/nyarkdown.js`・`server/services/auth/AttenDmService.js` の参照先を更新、`nap.json` を削除
- [x] **`reputation-claims.test.js` の不安定テスト（flaky）解消** (本コミット)
  - 単一ランダム `post.id` に依存して約4割で落ちていたサンプリング検証を、複数投稿でのオフセット分散検証に修正（10回連続通過を確認）
- **テスト結果**: `npm test` **1569件通過 / 0件失敗**（29件スキップ: PostgreSQL専用テスト）

### 2. Nyaitter/Client (Web Client) — `dev` ブランチ
- [x] **未応答DM通話のマイク解放修正＋テスト3件修正** ([f807b11](https://github.com/Nyaitter/Client/commit/f807b11))
  - `js/modules/callsCore.js`・`js/modules/mcs/call/calling.js`: DM通話がタイムアウトまたは全員拒否で未応答終了し、他参加者がいない場合に `capture.stop('audio')` / `capture.stop('video')` / 画面共有 / 文字起こしを停止してマイクを完全解放するよう修正（`tests/calling.test.mjs` に回帰テスト追加）
  - `js/modules/mcs/call/recovery.js`: トラック参照比較(`track !== old.track`)を ID 比較(`trackKey`)に直し `tests/call-media.test.mjs` の失敗を解消
  - `tests/client-version-switch.test.mjs`: Node 24 で `globalThis.navigator` が getter-only になったことによる `TypeError` を `Object.defineProperty` で修正
- **テスト結果**: `node --test tests/*.test.mjs` **70件通過 / 0件失敗**（11件スキップ: Playwright未導入のブラウザテスト）

### 3. Nyaitter/Nyaitter.js (SDK) — `dev` ブランチ
- [x] **最新 Server 仕様への SDK・型定義・契約テスト整合** ([9083d1f](https://github.com/Nyaitter/Nyaitter.js/commit/9083d1f))
  - DMリアクション API 対応、インポスター既定ロール(`editor`)整合、Push 操作でのリクエストヘッダー受け口追加
  - `test/*-server-contract.*`・`test/live-server-http.*` を最新 Server 実装に整合
  - JSDoc 型注釈修正および `dist/`（ESM/CJS/ブラウザ/型定義）再ビルド（`codex exec -m gpt-6.2-sol --effort medium` で作業し、全テスト・型チェックを検証済み）
- **テスト結果**: `npm test` **55件通過 / 0件失敗 / 0件スキップ**、`npm run typecheck` **0エラー**

### 4. Nyaitter/NeConnect-Bridge — `dev` ブランチ
- [x] **Node 24 での `npm test` 修正** ([ccfe819](https://github.com/Nyaitter/NeConnect-Bridge/commit/ccfe819))
  - `package.json` の `test` スクリプトを `node --test server/test/*.test.js` へ修正
- **テスト結果**: `npm test` **8件通過 / 0件失敗**

### 5. その他のリポジトリ（健全性確認済み・変更不要）
- `Nyaitter/NyarkDown`: `npm test` 234/234 通過
- `Nyaitter/NyaitterIME`: `npm test` 19/19 通過
- `Nyaitter/NyaitterUI`: `npm run build` 正常完了
- `Nyaitter/Nyaitter-CLI`: `bash -n`・`node --check` 全ファイル構文OK
- `Nyaitter/NAP`: `cdn/` は別作業中のため未接触
- `Nyaitter/Sounds`・`Nyaitter/NyaitterHuman`・`Nyaitter/NditorServer`: 固有の残タスクなし

## 進行中 (In Progress)
- なし（現時点で特定できた実作業タスクはすべて `dev` へプッシュ済み）

## ブロック / オーナー判断待ち (Blocked)
1. **`Nyaitter/Client` の NAP 脱却方針**: 並行中の CDN（git直配信化）と合わせ、Client 側の `sw.js` / `bootstrap.js` / `nap.json` を通常の静的配信に置き換えるか、CDN 経由の現行構成を維持するか。
2. **`Nyaitter/Client` の `tests/reputation-note-browser.test.mjs`**: Pickle のコミュニティノート UI 刷新（2択ボタン撤去等）とテスト期待値がズレている。本環境には Playwright (`NYAITTER_BROWSER_DEPS`) が未導入のため、Playwright 導入後にテストを現行 UI に合わせて更新してよいか。
3. **`Nyaitter/Nyaitter-CLI` の NAP 依存（`lib/api.js` の `nap_modules/nyaitter/nyaitter.js/dist` 参照）**: `Nyaitter.js` を npm 依存に切り替えるか、リポジトリ内同梱にするか。
4. **各 `dev` ブランチの `main` 反映と `nyantorusabu/Client` 同期**: 今回の4リポジトリの `dev` 変更を `main` へ取り込んでよいか（本番配信元の `nyantorusabu/Client` は `manifest.json` の `api_url` / `client_nap` を維持したまま同期）。
