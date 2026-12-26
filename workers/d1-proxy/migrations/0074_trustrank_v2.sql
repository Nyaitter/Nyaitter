-- TrustRank v2: 影響イベント台帳と O(1) 集計状態（D1 SQLite）。
-- 状態更新は Worker のバッチ内で行うため、行だけを消すトリガーは置かない。

CREATE TABLE IF NOT EXISTS trust_factors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  axis TEXT NOT NULL CHECK (axis IN ('trust','risk')),
  category TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('award','penalty','reversal','baseline')),
  points REAL NOT NULL CHECK (points <> 0 AND abs(points) <= 200),
  occurred_at TEXT NOT NULL,
  occurred_day TEXT NOT NULL,
  expires_at TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','reversed','archived')),
  visibility TEXT NOT NULL DEFAULT 'detail' CHECK (visibility IN ('detail','coarse','hidden')),
  source_type TEXT NOT NULL,
  source_id INTEGER,
  source_scope TEXT NOT NULL,
  source_key TEXT NOT NULL,
  reason TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (source_scope, source_key)
);

CREATE TABLE IF NOT EXISTS trust_axis_state (
  user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  axis TEXT NOT NULL CHECK (axis IN ('trust','risk')),
  value REAL NOT NULL DEFAULT 0,
  raw_sum REAL NOT NULL DEFAULT 0,
  as_of_day TEXT NOT NULL,
  active_count INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, axis)
);

CREATE TABLE IF NOT EXISTS trust_category_state (
  user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  axis TEXT NOT NULL,
  category TEXT NOT NULL,
  value REAL NOT NULL DEFAULT 0,
  raw_sum REAL NOT NULL DEFAULT 0,
  as_of_day TEXT NOT NULL,
  active_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, axis, category)
);

CREATE TABLE IF NOT EXISTS trust_rank_state (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  trust_score REAL NOT NULL DEFAULT 0,
  trust_rank TEXT NOT NULL CHECK (trust_rank IN ('Trusted','Reliable','Credible','Neutral','Nuisance','Banned')),
  risk_score REAL NOT NULL DEFAULT 0,
  risk_level TEXT NOT NULL DEFAULT 'notice' CHECK (risk_level IN ('notice','caution','restricted','severe')),
  banned INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 0,
  computed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS trust_v2_migration_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  mode TEXT NOT NULL CHECK (mode IN ('dry-run','apply')),
  scope_pattern TEXT NOT NULL,
  total_rows INTEGER NOT NULL,
  migrated_rows INTEGER NOT NULL,
  excluded_rows INTEGER NOT NULL,
  breakdown TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS trust_factors_active_user_day
  ON trust_factors (user_id, occurred_day DESC, id DESC) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS trust_factors_active_user_axis_day
  ON trust_factors (user_id, axis, occurred_day DESC, id DESC) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS trust_factors_active_user_cat
  ON trust_factors (user_id, axis, category) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS trust_factors_expiry
  ON trust_factors (expires_at) WHERE status = 'active' AND expires_at IS NOT NULL;
