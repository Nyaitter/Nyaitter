-- 関与は経路ごと（view / reaction / detail）に、ユーザーと投稿の組で1回まで数える。
-- 投稿側のカウンタは経路ごとの内訳と、識別しない生の表示回数（impression_raw_count）を持つ。
-- 平均関与ユーザー数は3値の平均として読み側で求める。

CREATE TABLE IF NOT EXISTS post_impressions (
    post_id INTEGER NOT NULL REFERENCES posts(id) ON UPDATE CASCADE ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    kind TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (post_id, user_id, kind),
    CONSTRAINT post_impressions_kind_check CHECK (kind IN ('view', 'reaction', 'detail'))
);

ALTER TABLE posts
  ADD COLUMN IF NOT EXISTS impression_view_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS impression_reaction_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS impression_detail_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS impression_raw_count INTEGER NOT NULL DEFAULT 0;
