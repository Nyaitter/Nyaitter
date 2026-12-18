# 招待制の新規登録（PostgreSQL）

招待制はインスタンス単位です。既定では無効で、有効にしても既存のアカウントでのログインや認証方法の追加には影響しません。新規作成が元から無効な認証方法は、招待コードで有効にはなりません。

1. PostgreSQL の通常のバックアップ・マイグレーション手順に従い、招待コード保存用の追加マイグレーションを適用します。
2. サーバー設定で `NYAITTER_SIGNUP_INVITE_REQUIRED=true`（または `auth.signupInvites.required: true`）とし、通常の方式でサーバーを再起動します。
3. 管理者はローカルの `nscli invite create`、運営と認証済みユーザーはログイン中のアカウント設定からコードを発行できます。発行したコードは対象者だけに渡してください。

コードは一度だけ使用できます。既定では7日間有効です。運営以外の認証済みユーザーは、既定で直近24時間に3件まで発行できます。期限は `NYAITTER_SIGNUP_INVITE_TTL_SECONDS`、発行上限は `NYAITTER_SIGNUP_INVITE_VERIFIED_LIMIT` で変えられます。通常の登録に戻すときは `NYAITTER_SIGNUP_INVITE_REQUIRED=false` として再起動します。期限切れでも自動で一般登録には戻りません。
