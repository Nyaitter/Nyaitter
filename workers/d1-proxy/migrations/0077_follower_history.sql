CREATE TABLE follower_daily_changes (
    user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    day TEXT NOT NULL,
    delta INTEGER NOT NULL,
    PRIMARY KEY (user_id, day)
);

CREATE TABLE follower_history_start (day TEXT NOT NULL);
INSERT INTO follower_history_start VALUES (date('now'));

CREATE TRIGGER record_follower_add AFTER INSERT ON follows BEGIN
    INSERT INTO follower_daily_changes (user_id, day, delta)
    VALUES (NEW.following_id, date('now'), 1)
    ON CONFLICT (user_id, day) DO UPDATE SET delta = delta + 1;
END;

CREATE TRIGGER record_follower_remove AFTER DELETE ON follows BEGIN
    INSERT INTO follower_daily_changes (user_id, day, delta)
    SELECT id, date('now'), -1 FROM users WHERE id = OLD.following_id
    ON CONFLICT (user_id, day) DO UPDATE SET delta = delta - 1;
END;
