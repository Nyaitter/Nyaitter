# Nyaitter 全プロジェクト開発進捗ログ (PROGRESS)

最終更新: 2026-12-27 03:25 JST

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

### 6. Nyaitter/Client — ブラウザテスト整備（2026-12-27 02:12 JST）
- [x] **コミュニティノートのブラウザテストを Pickle の現行UI（5cd58be / f1a1530 以降）に合わせて更新** ([bde4e1e](https://github.com/Nyaitter/Client/commit/bde4e1e))
  - Playwright（playwright-core）と Chromium（/usr/bin/google-chrome）、WebKit（Playwright 同梱の WebKit と依存ライブラリ）を作業環境に導入
  - テストのフィクスチャに `css/core.css`（`.hidden`）と `css/adaptive.css`（狭い幅で右サイドバーを隠す）を追加。アプリシェルが動的に差し込む非表示モーダル・サイドバーが横幅判定を狂わせていたため
  - 期待値を現行UIに合わせた: 出典リンク（https のみ・重複除去。認証情報付き https URL は現行UIでは表示される）、続きを読む→「閉じる」、2択ボタンなしの理由チップ評価（未選択時は送信不可、キャンセルで閉じる）、「この内容で評価」、出典URL欄のない作成モーダル（「内容・ソース」＋理由チェックボックス）、Escape では閉じずキャンセルで閉じる
  - UI 本体（`js/modules/postActions.js` など）は変更していない
- **テスト結果**: `NYAITTER_BROWSER_DEPS=... NYAITTER_CHROMIUM_PATH=/usr/bin/google-chrome NYAITTER_WEBKIT_PATH=~/.cache/ms-playwright/webkit-2413/pw_run.sh node --test tests/*.test.mjs` → **81件通過 / 0件失敗 / 0件スキップ**

### 7. Nyaitter/Nyaitter-CLI — `dev` ブランチ（新規作成）
- [x] **CLI の NAP 依存廃止** ([94c97e8](https://github.com/Nyaitter/Nyaitter-CLI/commit/94c97e8))
  - Nyaitter.js `dev`（9083d1f, SDK 0.3.15）の `dist/index.cjs` と `dist/nyaitter.js` を `vendor/nyaitter.js/dist/` に同梱（取得元コミットは `vendor/nyaitter.js/SOURCE_COMMIT`）
  - `lib/api.js` の読み込み先を `vendor/nyaitter.js/dist` に変更、`nap get` を案内していたエラー文言を修正（`lib/dmCrypto.js` も同様）、`nap.json` と `.gitignore` の `nap_modules/` を削除
  - 確認: `--help` 正常、ローカルのモックサーバーに対して `whoami`・`whoami --json`・`tl --json` が成功。`index.cjs` が無い場合の `dist/nyaitter.js` フォールバックも動作
- [x] **TUI 設定タブの `k` キー修正** ([8482fdc](https://github.com/Nyaitter/Nyaitter-CLI/commit/8482fdc))
  - 上移動のキー割り当て（k と上矢印）が先に一致し、設定タブの `[k] API キー / Bot トークンでログイン` が到達不能だった。設定タブでは `k`/`K` でログイン入力を開き、それ以外では従来どおり上移動するよう修正（疑似端末で確認）
- **テスト結果**: `bash -n` OK、shellcheck は未使用変数 `C_BLUE` の警告のみ

### 8. その他リポジトリの再確認（2026-12-27 02:20 JST）
- NyarkDown 234/234、NyaitterIME 19/19、Nyaitter.js 55/55、NeConnect-Bridge 8/8、Server 1569 通過 / 0 失敗 / 29 スキップ、NyaitterUI ビルド正常
- `nap.json` のみの NAP 残り（NyaitterUI / Nyaitter.js / NyaitterIME / NyarkDown / NyaitterHuman / NeConnect-Bridge）は削除していない。cdn.nyaitter.jp が現在も各リポジトリの `nap.json` を配信しており（例: `/nyaitter/nyarkdown/latest/nap.json` が 200）、CDN 側の `readDeclaration` も既定ブランチの `nap.json` を読むため、「完全に未使用」とは言えない
- NeConnect-Bridge の Go クライアントは `client/id_ed25519_nctb` を `go:embed` するが、この鍵は `.gitignore` 済みで生成物のため、チェックアウト直後の `go vet ./...` は失敗する（README の手順で鍵を生成すれば解決。リポジトリの不具合ではない）

### 9. オーナー自動判断方針に基づく A〜D 実行・本番反映（2026-12-27 03:13〜03:34 JST）
- [x] **A. コミュニティノート出典リンクの認証情報付きURL除外** (`Nyaitter/Client` [0378fad](https://github.com/Nyaitter/Client/commit/0378fad))
  - `js/modules/postActions.js`: `parsed.username || parsed.password` を持つ URL（`user:pass@` / `user@`）を出典リンクから除外
  - `tests/reputation-note-browser.test.mjs`: `user:pass@`・`user@` の両方を除外する検証へ更新
- [x] **B. Client の NAP 依存縮小（埋め込みライブラリ同梱）** (`Nyaitter/Client` [d99a83b](https://github.com/Nyaitter/Client/commit/d99a83b), [800cee4](https://github.com/Nyaitter/Client/commit/800cee4), [a9a5ee1](https://github.com/Nyaitter/Client/commit/a9a5ee1))
  - `nyaitter.js` / `nyaitterui` / `nyarkdown` / `nap` の4種（合計324KB）を `vendor/` に同梱（各 `SOURCE_COMMIT` 付き）し、`bootstrap.js`・`sw.js`・`js/modules/nyarkdown.js`・`js/modules/clientVersion.js`・`js/modules/editor.js`・`tests/client-version-switch.test.mjs` の参照先を更新
  - `sw.js`: Codex Astra レビューの指摘を受け、`vendor/nyaitter.js/dist/nyaitter.js` をトップレベル `importScripts` で読み込む形に修正（W3C SW 仕様準拠）
  - `nap.json`: `cdn/git-snapshot.js` が `version-manifest.json` の `externals["nyaitter/nyaitterime"]` を `nap.json` から生成するため、18MB の外部 IME パッケージ（`nyaitter/nyaitterime`, `external: true`）のみ残して維持。`cdn/git-snapshot.js` 検証で `nap_modules/` 非埋め込み・`externals` 維持を確認
  - Client 全テスト: **81件通過 / 0件失敗 / 0件スキップ**（Playwright Chromium / WebKit 含む）
- [x] **C. ライブラリ6リポジトリの `nap.json` 削除**
  - `cdn/git-snapshot.js`・`cdn/server.js` を確認し、固定版は `refs/tags/nap/<version>` から読まれ、`latest` は `nap.json` 不在時に `include: ["**"]` かつ `declaration: null` で正常動作すること、および Client/Server/CLI から各リポジトリの `latest` や `nap.json` が参照されていないことを確認
  - 6リポジトリすべてで `nap.json` を削除し、全テスト・ビルド通過後に `dev`・`main` へ反映:
    - `Nyaitter/NyaitterUI`: [ae52ff9](https://github.com/Nyaitter/NyaitterUI/commit/ae52ff9)（`npm run build` 成功）
    - `Nyaitter/Nyaitter.js`: [6c209bc](https://github.com/Nyaitter/Nyaitter.js/commit/6c209bc)（55/55 通過・型チェック 0エラー）
    - `Nyaitter/NyaitterIME`: [d001d05](https://github.com/Nyaitter/NyaitterIME/commit/d001d05)（19/19 通過）
    - `Nyaitter/NyarkDown`: [a035055](https://github.com/Nyaitter/NyarkDown/commit/a035055)（234/234 通過）
    - `Nyaitter/NyaitterHuman`: [ead1401](https://github.com/Nyaitter/NyaitterHuman/commit/ead1401)
    - `Nyaitter/NeConnect-Bridge`: [7512cc6](https://github.com/Nyaitter/NeConnect-Bridge/commit/7512cc6)（8/8 通過）
- [x] **D. 全リポジトリの `main` 反映・本番デプロイ・監視**
  - `Nyaitter/Nyaitter` (`main` [6d31d8b](https://github.com/Nyaitter/Nyaitter/commit/6d31d8b), 03:13 JST): `npm test` 1569通過/0失敗（29スキップ）。プッシュ後 `nyaitter-prod1` で webhook 自動デプロイ・`nyaitter-server` 再起動完了、`https://api.nyaitter.jp/health` HTTP 200 確認
  - `Nyaitter/Nyaitter-CLI` (`main` [8482fdc](https://github.com/Nyaitter/Nyaitter-CLI/commit/8482fdc))
  - `Nyaitter/Client` (`main` [a9a5ee1](https://github.com/Nyaitter/Client/commit/a9a5ee1)) および本番フォーク `nyantorusabu/Client` (`main` [4554627](https://github.com/nyantorusabu/Client/commit/4554627), 03:23 JST, `manifest.json` の `api_url`・`client_nap` 維持)
  - Codex レビュー: Astra (`gpt-6.3-astra`) 1回 + Sol (`gpt-6.2-sol`) 3回を実施

## 進行中 (In Progress)
- 本番10分間監視（03:20〜03:34 JST）

## ブロック / オーナー判断待ち (Blocked)
- なし

## 2026-12-27 03:38〜04:07 JST（Client起動不能の根治・共有リンクOGP修正・DM不在着信未読修正・本番確認）

- [x] **Client 起動不能の根治とローカルNAP CDN起動E2Eテスト追加** (`Nyaitter/Client` [89ba19d](https://github.com/Nyaitter/Client/commit/89ba19d), `nyantorusabu/Client` [7869391](https://github.com/nyantorusabu/Client/commit/7869391))
  - 原因: `bootstrap.js` 464行目に旧関数名 `memberUrl('nyaitter/nyarkdown', 'dist/index.js')` の書き換え漏れがあり、`startApp()` 内で `ReferenceError` が発生し `.catch()` で接続エラー画面へ落ちていた
  - 修正: `vendorUrl('nyarkdown', 'dist/index.js')` へ修正し、`.catch()` で `console.error('[bootstrap]', error)` を出力
  - テスト: `tests/cdn-startup-browser.test.mjs` を追加し、ローカル `NAP/cdn/server.js` 経由で Chromium から起動して SW 制御・`NyaitterClientInstance` 初期化・エラー画面非表示を検証
  - ライブ確認 (03:47:53 JST): `https://nyaitter.jp/` が新バージョン (`dcba216cc7ca...`) で正常起動
- [x] **共有リンク (`link.nyaitter.jp`) のクローラーOGP配信修正** (`Nyaitter/Nyaitter` [57ea846](https://github.com/Nyaitter/Nyaitter/commit/57ea846) → `main` [48a44f1](https://github.com/Nyaitter/Nyaitter/commit/48a44f1))
  - 原因: `GUEST_BROWSING_DISABLED=true` 環境で `redirectRestrictedShare` がクローラーを除外せず 302 リダイレクトしていたこと、および OGP 配信ミドルウェアが `if (hasStaticPage)` の内側にあり `page/` 不在の本番で未登録だったこと
  - 修正: `renderShareOgp` を `hasStaticPage` の外かつ `redirectRestrictedShare` より前に配置し、投稿・グループ・ステージ・ユーザーの共有リンクでクローラーへ 200 OGP HTML（非公開・不在時は 404、302 なし）を返すよう修正。4種のクローラーUA＋ブラウザUAの回帰テストを追加
- [x] **DM 通話開始・不在着信 (`type: 'system'`) メッセージの未読が消えない問題を修正** (`Nyaitter/Nyaitter` [f3f7853](https://github.com/Nyaitter/Nyaitter/commit/f3f7853) → `main` [48a44f1](https://github.com/Nyaitter/Nyaitter/commit/48a44f1), `Nyaitter/Client` [a9d03c5](https://github.com/Nyaitter/Client/commit/a9d03c5), `nyantorusabu/Client` [2dad999](https://github.com/nyantorusabu/Client/commit/2dad999))
  - 原因: Client の `threadView.js` が既読送信対象から `type === 'system'` を除外しており、Server 側の `POST /dm/:dmId/read` もリアクション用の target 検証を流用して `type === 'system'` を 404 で弾いていた
  - 修正: Server に `getGroupDmReadTarget` (`allowSystem: true`) を追加（リアクションは引き続き system 拒否）、Client の `latestReadKey()` に system メッセージを含めて回帰テストを追加
  - テスト: Server 全1599件中1570件通過・0件失敗 / Client 全82件中79件通過・0件失敗
  - ライブ確認 (03:57:33 JST): `https://nyaitter.jp/` が新バージョン (`208d591e...`) で正常起動、`link.nyaitter.jp` の4種クローラーOGP配信を確認
