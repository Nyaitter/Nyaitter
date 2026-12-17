# 拡張 API キー

別のサービスから NyaitterAuth や管理者が許可した操作を使うためのキーです。CLI で管理でき、サーバーを起動していなくても作成・失効できます。

## キーを作る

`--name` は利用するサービス名、`--redirect-origin` は利用先のオリジン（パスなし）です。複数ある場合は繰り返します。

```bash
node server/cli.js extension-key create --name MyService --scope nyaitter-auth \
  --redirect-origin http://localhost:3001 \
  --output /path/to/myservice/secrets/nyaitter-extension-api-key
```

- `--output` を省略するとキーを 1 回だけ表示します。後から再取得はできません。
- 保存先にファイルが既にある場合は上書きしません。

## 一覧と失効

```bash
node server/cli.js extension-key list
node server/cli.js extension-key revoke <キーID>
```

失効は再起動なしで反映されます。キーを変えるときは、新しいキーを利用先に置いてから古いキーを失効してください。

## 保存先

キーのハッシュは `server/data/secrets/extension-keys.json` に保存されます。場所を変える場合は `NYAITTER_EXTENSION_KEYS_FILE` を設定します（相対パスは `server/` が基準）。複数のサーバーで使う場合は、各サーバーに同じキー台帳を参照させてください。

## `nyaitter-auth` スコープで使える API

ヘッダー `x-nyaitter-extension-key` にキーを指定します。

| 用途 | メソッドとパス | 内容 |
|---|---|---|
| 認可の開始 | `POST /server/internal/extensions/nyaitter-auth/initiate` | 認可セッションを開始 |
| コード交換 | `POST /server/internal/extensions/nyaitter-auth/token` | `code` をユーザー情報とトークンに交換 |
| ユーザー情報取得 | `POST /server/internal/extensions/nyaitter-auth/userinfo` | トークンのユーザー情報を取得 |

認可にはユーザーの承認が必要です。使える権限は `profile:read`、`storage:access`、`continuous_access` です。他の拡張に発行されたユーザートークンは使えません。ストレージへの書き込みには `storage:access` の許可が必要です（連携済みの場合は再ログインして許可してください）。

## 特別な権限を付ける

サーバー管理者が必要な操作だけを指定してキーを発行します。通常のキーに権限は追加されません。

```bash
node server/cli.js extension-key create --name Event --issuer event \
  --scope badges:create,badges:grant --target-user 1234 \
  --expires-at 2027-12-31T23:59:59+09:00 --output /path/to/secrets/event-key
```

- `--issuer` は発行元の識別子です。同じ発行元の別キーからもその発行元のバッジを扱えるため、別サービスには別の識別子を指定してください。
- `--expires-at` にタイムゾーンを含む期限を指定します。権限を変更する場合は新しいキーを発行し、古いキーを失効させます。
- `badges:grant` と `login-methods:request` には対象者の `--target-user` が必要です。ログイン方法の追加依頼には `--provider`（例: `email`）も必要です。対象者と認証方法はそれぞれ複数回指定できます。
- キーはサーバー間でのみ使い、ブラウザには渡さないでください。

次の API に `x-nyaitter-extension-key` ヘッダーと JSON 本文を送ります。パスは `/server/internal/extensions` からの相対パスです。

| 権限 | パス（POST） | 本文の例 |
|---|---|---|
| `badges:create` | `/badges` | `{"slug":"launch","name":"参加賞"}` |
| `badges:grant` | `/badges/grant` | `{"badge_id":"reward:custom:event:launch","user_id":1234}` |
| `login-methods:request` | `/login-methods/requests` | `{"provider":"email","user_id":1234}` |

発行元とバッジの識別子は英小文字で始め、英小文字・数字・ハイフン・下線で32文字以内にします。バッジは作成時の名前で確定し、同じ人に再度付与しても重複しません。対象は独自の実績バッジだけです。公開するかどうかは本人がプロフィールで選びます。

ログイン方法の追加依頼では、返された `consent_url` を対象者に案内します。有効期限は10分以内です。本人の確認と認証が済むまでログイン方法は追加されません。連携先アカウントの指定や、本人の代わりに確認する操作はできません。

バッジの作成・付与・認証方法の追加依頼は、それぞれ `extension_badges`、`extension_badge_grants`、`extension_link_requests` に発行キーまたは依頼元と日時が記録されます。

## 関連ドキュメント

[NyaitterAuth ガイド](./nyaitter-auth.md)
