CREATE TABLE user_lists (
    id TEXT PRIMARY KEY NOT NULL,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    name TEXT NOT NULL,
    is_private INTEGER NOT NULL CHECK (is_private IN (0, 1))
);

CREATE INDEX idx_user_lists_owner ON user_lists (owner_id, id);

CREATE TABLE user_list_members (
    list_id TEXT NOT NULL REFERENCES user_lists(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    PRIMARY KEY (list_id, user_id)
);

CREATE INDEX idx_user_list_members_user ON user_list_members (user_id);

CREATE TABLE user_list_subscriptions (
    list_id TEXT NOT NULL REFERENCES user_lists(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    PRIMARY KEY (list_id, user_id)
);

CREATE INDEX idx_user_list_subscriptions_user ON user_list_subscriptions (user_id, list_id);

CREATE TABLE bookmark_folders (
    id TEXT PRIMARY KEY NOT NULL,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    name TEXT NOT NULL
);

CREATE INDEX idx_bookmark_folders_owner ON bookmark_folders (owner_id, id);

CREATE TABLE bookmark_folder_assignments (
    user_id INTEGER NOT NULL,
    post_id INTEGER NOT NULL,
    folder_id TEXT NOT NULL REFERENCES bookmark_folders(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, post_id),
    FOREIGN KEY (user_id, post_id) REFERENCES stars(user_id, post_id) ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE INDEX idx_bookmark_folder_assignments_folder ON bookmark_folder_assignments (folder_id, post_id DESC);
