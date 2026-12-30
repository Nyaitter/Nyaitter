DROP TRIGGER IF EXISTS posts_reply_count_insert;
DROP TRIGGER IF EXISTS posts_reply_count_delete;

CREATE TRIGGER posts_reply_count_insert
AFTER INSERT ON posts
WHEN NEW.reply_to IS NOT NULL AND NEW.scheduled_at IS NULL
BEGIN
    UPDATE posts SET reply_count = reply_count + 1 WHERE id = NEW.reply_to;
END;

CREATE TRIGGER posts_reply_count_delete
AFTER DELETE ON posts
WHEN OLD.reply_to IS NOT NULL AND OLD.scheduled_at IS NULL
BEGIN
    UPDATE posts SET reply_count = MAX(0, reply_count - 1) WHERE id = OLD.reply_to;
END;

CREATE TRIGGER posts_reply_count_publish
AFTER UPDATE OF scheduled_at ON posts
WHEN OLD.scheduled_at IS NOT NULL AND NEW.scheduled_at IS NULL AND NEW.reply_to IS NOT NULL
BEGIN
    UPDATE posts SET reply_count = reply_count + 1 WHERE id = NEW.reply_to;
END;
