# 本番公開前チェックリスト

サーバーを一般公開する前に、設定とバックアップを確認します。各項目の詳細はリンク先のガイドを参照してください。

## 設定

- [ ] `DB_ADAPTER` を `postgres` または `d1` にした。migration実行前に対象DBの退避を取得し、復元可能性を確認してから `npm run migrate` を実行した。`memory` のままでは再起動でデータが消える。
- [ ] Node.js を `22.23.4` 以上（または `24.22.1` 以上）にした。2026-10-21 の HIGH 脆弱性修正（Brotli RCE など）を含みます。Node.js 20 は 2026-07 に EOL のため使わない。
- [ ] `STORAGE_ADAPTER` と、保存先の設定を済ませた（[ローカル保存](./storage-local.md) / [Cloudflare R2](./storage-r2.md)）。
- [ ] `NODE_ENV=production` と `PUBLIC_URL`（公開する HTTPS URL）を設定した。
- [ ] リバースプロキシの背後で動かす場合は `TRUST_PROXY=true` を設定した。直接公開する場合は設定しない。
- [ ] 外部に直接公開しない構成では、待ち受け先を `HOST=127.0.0.1` または `NYAITTER_BIND=127.0.0.1:3000` にした。
- [ ] 別のオリジンで画面を公開する場合、`NYAITTER_CORS_ALLOWED_ORIGINS` に信頼する画面のオリジンを個別に指定した。Cookie を使う API 通信には `NYAITTER_CORS_CREDENTIALS=true` も必要。`*` や `ARROW_UNKNOWN_CLIENT=true` だけでは、Cookie を使った API 通信や WebSocket 接続はできない。
- [ ] `npm run check:config` でエラーが出ない。
- [ ] サーバーを再起動し、ログイン、投稿、画像表示を確認した。

## セキュリティ

- [ ] `server/.env`、`server/data/`、`uploads/` を Git に含めていない。
- [ ] `D1_WORKER_TOKEN`、`LOGIN_SECURITY_HMAC_SECRET`、R2 のキー、SMTP のパスワードは推測できない値にした。
- [ ] HTTPS で公開し、パスキーを使う場合は `AUTH_PASSKEY_RP_ID` と `AUTH_PASSKEY_ORIGIN` を公開ドメインに合わせた。
- [ ] 不要なログイン方法を `false` にし、必要に応じて `*_ALLOW_SIGNUP` で新規登録を制限した。
- [ ] 管理用・テスト用のアカウントを削除した。
- [ ] 添付を保存する R2 バケットやローカルの保存先は外部に直接公開せず、旧 CDN の添付キャッシュも削除した。アクセストークンには必要な権限だけを付けた。

## バックアップと監視

- [ ] DBと画像の保存先（local uploads / R2）は別々に退避・復元できることを確認した。DBだけの退避では画像は戻らないため、両方の復旧時点を揃える方法を決めた。
- [ ] 実際の利用provider/環境で隔離先への復元を試し、DB内の添付参照と復元した画像ファイル/オブジェクトの整合を確認した。未実施なら本番公開・migration実行前の管理者確認事項として残す。
- [ ] ディスク容量、プロセスの停止、エラーログを監視している。
- [ ] メール送信、プッシュ通知、TURN など外部サービスを使う場合は、本番の値で動作を確認した。

## AI を使う場合

- [ ] AI プロバイダーを登録し、起動ログでモデルの読み込みを確認した（[AI プロバイダー設定](./ai-providers.md)）。
- [ ] AutoMod の判定をテスト投稿で確認した（[AutoMod 設定ガイド](./automod.md)）。
