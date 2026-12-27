CREATE TABLE follower_daily_changes (
    user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    day DATE NOT NULL,
    delta BIGINT NOT NULL,
    PRIMARY KEY (user_id, day)
);

CREATE TABLE follower_history_start (day DATE NOT NULL);
INSERT INTO follower_history_start VALUES ((statement_timestamp() AT TIME ZONE 'UTC')::date);

CREATE FUNCTION record_follower_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    target_id INTEGER;
    change INTEGER;
BEGIN
    IF TG_OP = 'INSERT' THEN
        target_id := NEW.following_id;
        change := 1;
    ELSE
        target_id := OLD.following_id;
        change := -1;
    END IF;
    INSERT INTO follower_daily_changes (user_id, day, delta)
    SELECT id, (statement_timestamp() AT TIME ZONE 'UTC')::date, change
    FROM users WHERE id = target_id
    ON CONFLICT (user_id, day) DO UPDATE SET delta = follower_daily_changes.delta + EXCLUDED.delta;
    RETURN NULL;
END;
$$;

CREATE TRIGGER record_follower_change
AFTER INSERT OR DELETE ON follows
FOR EACH ROW EXECUTE FUNCTION record_follower_change();
