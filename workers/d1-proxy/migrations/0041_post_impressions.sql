-- 関与は経路ごと（view / reaction / detail）に、ユーザーと投稿の組で1回まで数える。
-- 生の表示回数は posts.impression_raw_count に識別なしで加算する。
CREATE TABLE IF NOT EXISTS post_impressions (
    post_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('view', 'reaction', 'detail')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (post_id, user_id, kind)
);

ALTER TABLE posts ADD COLUMN impression_raw_count INTEGER NOT NULL DEFAULT 0;
