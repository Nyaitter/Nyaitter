-- キーコードの初回設定とリセットに要る再認証の期限をセッションごとに持つ。
ALTER TABLE dm_e2e_session_state ADD COLUMN IF NOT EXISTS reauth_expires_at TIMESTAMPTZ;
