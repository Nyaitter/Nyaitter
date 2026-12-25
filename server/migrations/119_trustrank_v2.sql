-- TrustRank v2: 影響イベント台帳（trust_factors）と O(1) 集計状態。
-- 既存の v1 テーブル・トリガーは変更しない。状態更新はアプリのトランザクション内で行うため、
-- 行だけを消す DB トリガーは置かない（集計状態と台帳の整合を保つ）。
-- user_id は本番既存 DB の bigint 列でもそのまま参照できるよう BIGINT に統一する
-- （integer の users.id に対しても外部キーとして成立する）。

CREATE TABLE IF NOT EXISTS trust_factors (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  axis TEXT NOT NULL CHECK (axis IN ('trust','risk')),
  category TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('award','penalty','reversal','baseline')),
  points REAL NOT NULL CHECK (points <> 0 AND abs(points) <= 200),
  occurred_at TIMESTAMPTZ NOT NULL,
  occurred_day DATE NOT NULL,
  expires_at DATE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','reversed','archived')),
  visibility TEXT NOT NULL DEFAULT 'detail' CHECK (visibility IN ('detail','coarse','hidden')),
  source_type TEXT NOT NULL,
  source_id BIGINT,
  source_scope TEXT NOT NULL,
  source_key TEXT NOT NULL,
  reason TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (source_scope, source_key)
);

CREATE TABLE IF NOT EXISTS trust_axis_state (
  user_id BIGINT NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  axis TEXT NOT NULL CHECK (axis IN ('trust','risk')),
  value DOUBLE PRECISION NOT NULL DEFAULT 0,
  raw_sum DOUBLE PRECISION NOT NULL DEFAULT 0,
  as_of_day DATE NOT NULL,
  active_count INTEGER NOT NULL DEFAULT 0,
  version BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, axis)
);

CREATE TABLE IF NOT EXISTS trust_category_state (
  user_id BIGINT NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  axis TEXT NOT NULL,
  category TEXT NOT NULL,
  value DOUBLE PRECISION NOT NULL DEFAULT 0,
  raw_sum DOUBLE PRECISION NOT NULL DEFAULT 0,
  as_of_day DATE NOT NULL,
  active_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, axis, category)
);

CREATE TABLE IF NOT EXISTS trust_rank_state (
  user_id BIGINT PRIMARY KEY REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  trust_score DOUBLE PRECISION NOT NULL DEFAULT 0,
  trust_rank TEXT NOT NULL CHECK (trust_rank IN ('Trusted','Reliable','Credible','Neutral','Nuisance','Banned')),
  risk_score DOUBLE PRECISION NOT NULL DEFAULT 0,
  risk_level TEXT NOT NULL DEFAULT 'notice' CHECK (risk_level IN ('notice','caution','restricted','severe')),
  banned BOOLEAN NOT NULL DEFAULT FALSE,
  version BIGINT NOT NULL DEFAULT 0,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS trust_v2_migration_log (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  mode TEXT NOT NULL CHECK (mode IN ('dry-run','apply')),
  scope_pattern TEXT NOT NULL,
  total_rows BIGINT NOT NULL,
  migrated_rows BIGINT NOT NULL,
  excluded_rows BIGINT NOT NULL,
  breakdown JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- I1: 軸フィルタなし一覧のキーセットページング
CREATE INDEX IF NOT EXISTS trust_factors_active_user_day
  ON trust_factors (user_id, occurred_day DESC, id DESC) WHERE status = 'active';
-- I2: 軸指定のキーセットページング
CREATE INDEX IF NOT EXISTS trust_factors_active_user_axis_day
  ON trust_factors (user_id, axis, occurred_day DESC, id DESC) WHERE status = 'active';
-- I3: カテゴリ絞り込み・件数確認
CREATE INDEX IF NOT EXISTS trust_factors_active_user_cat
  ON trust_factors (user_id, axis, category) WHERE status = 'active';
-- I4: 期限切れアーカイブバッチ
CREATE INDEX IF NOT EXISTS trust_factors_expiry
  ON trust_factors (expires_at) WHERE status = 'active' AND expires_at IS NOT NULL;
