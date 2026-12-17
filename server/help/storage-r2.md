# Cloudflare R2 設定ガイド

画像を Cloudflare R2 に保存する手順です。複数サーバーで動かす場合や、画像・動画が多い場合に使います。

## 1. R2 を用意する

Cloudflare のダッシュボードで R2 バケットを作成し、S3 API 用のアクセストークンを発行します。次の値を控えます。

- Account ID
- バケット名
- Access Key ID
- Secret Access Key

## 2. 設定する（`server/.env`）

```dotenv
STORAGE_ADAPTER=r2
STORAGE_USER_QUOTA_MB=1024

R2_ACCOUNT_ID=あなたのAccount ID
R2_BUCKET=バケット名
R2_ACCESS_KEY_ID=アクセスキーID
R2_SECRET_ACCESS_KEY=シークレットアクセスキー
```

`STORAGE_USER_QUOTA_MB` は 1 人あたりの保存上限（MB）です。`npm run check:config` で必須項目の不足を確認できます。

## 3. 画像の配信先を決める

添付を保存する R2 バケットは非公開にします。公開投稿の添付も、Nyaitter API が権限を確認して配信します。ファイルを直接公開しなくても、公開投稿の添付リンクは共有できます。

旧設定でバケットを公開していた場合は、`r2.dev` やカスタムドメインなどから `attachments/` を直接読み取れないようにしてください。CDN に残る古い URL のコピーも削除してください。これらの設定はサーバーの更新だけでは変わりません。

`R2_PUBLIC_DOMAIN` を添付以外に使う場合は、バケット全体を公開せず、公開が必要な種類だけを配信する構成にしてください。画像、動画、ダウンロードを公開投稿・限定公開投稿・DMで確認してから切り替えてください。D1 を使う場合は、D1 プロキシ Worker も対応する版に更新してください。

アクセストークンは対象バケットの読み書きに必要な権限だけを付け、`server/.env` を公開しないでください。
