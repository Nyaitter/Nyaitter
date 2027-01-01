CREATE TABLE IF NOT EXISTS post_drafts (
    viewer_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    posting_user_id INTEGER NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    revision BIGINT NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    state JSONB NOT NULL CHECK (jsonb_typeof(state) = 'object'),
    PRIMARY KEY (viewer_id, posting_user_id)
);
CREATE INDEX IF NOT EXISTS post_drafts_posting_user ON post_drafts (posting_user_id);

CREATE OR REPLACE FUNCTION ny_draft_attachment_keys(draft_state JSONB) RETURNS TEXT[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path FROM CURRENT AS $$
    SELECT ARRAY(
        SELECT DISTINCT key FROM (
            SELECT draft_state->'full' AS draft
            UNION ALL SELECT draft_state->'quick'
            UNION ALL SELECT value FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(draft_state->'manual') = 'array'
                     THEN draft_state->'manual' ELSE '[]'::jsonb END)
        ) drafts CROSS JOIN LATERAL unnest(ny_attachment_keys(draft->'files', false)) AS keys(key)
    )
$$;
CREATE INDEX IF NOT EXISTS post_draft_attachment_keys ON post_drafts USING gin (ny_draft_attachment_keys(state));

CREATE OR REPLACE FUNCTION ny_asset_referenced(k TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT FROM posts WHERE attachments IS NOT NULL AND ny_attachment_keys(attachments) @> ARRAY[k])
        OR EXISTS (SELECT FROM group_dm_messages WHERE body ? 'attachments' AND ny_attachment_keys(body->'attachments') @> ARRAY[k])
        OR EXISTS (SELECT FROM users WHERE k IN (ny_asset_key(icon_data), ny_asset_key(header_image)))
        OR EXISTS (SELECT FROM groups WHERE k IN (ny_asset_key(icon_data), ny_asset_key(header_image)))
        OR EXISTS (SELECT FROM spaces WHERE k IN (ny_asset_key(icon_data), ny_asset_key(header_image)))
        OR EXISTS (SELECT FROM group_dms WHERE k = ny_asset_key(icon_data))
        OR EXISTS (SELECT FROM hub_emoji_sets WHERE k = ANY(ny_attachment_keys(data->'emojis')))
        OR EXISTS (SELECT FROM moderation_reports WHERE ny_report_keys(target_snapshot) @> ARRAY[k])
        OR EXISTS (SELECT FROM post_drafts WHERE ny_draft_attachment_keys(state) @> ARRAY[k])
$$;

CREATE OR REPLACE FUNCTION ny_track_attachments() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    before_keys TEXT[] := '{}';
    after_keys TEXT[] := '{}';
    author TEXT;
    original JSONB;
    k TEXT;
    fp BYTEA;
    eligible BOOLEAN;
BEGIN
    CASE TG_TABLE_NAME
    WHEN 'post_drafts' THEN
        IF TG_OP <> 'INSERT' THEN
            before_keys := ny_draft_attachment_keys(OLD.state);
            IF TG_OP = 'DELETE' AND NOT EXISTS (
                SELECT FROM users WHERE id = OLD.posting_user_id AND account_operation IS DISTINCT FROM 'deleting'
            ) THEN
                author := OLD.posting_user_id::text;
                SELECT COALESCE(jsonb_agg(jsonb_build_object('key', key)), '[]'::jsonb)
                  INTO original FROM unnest(before_keys) AS keys(key);
            END IF;
        END IF;
        IF TG_OP <> 'DELETE' THEN after_keys := ny_draft_attachment_keys(NEW.state); END IF;
    WHEN 'posts' THEN
        IF TG_OP <> 'INSERT' THEN
            original := OLD.attachments;
            before_keys := ny_attachment_keys(original);
            author := OLD.user_id::text;
        END IF;
        IF TG_OP <> 'DELETE' THEN after_keys := ny_attachment_keys(NEW.attachments); END IF;
    WHEN 'group_dm_messages' THEN
        IF TG_OP <> 'INSERT' THEN
            original := OLD.body->'attachments';
            before_keys := ny_attachment_keys(original);
            IF OLD.body->>'type' = 'user' AND OLD.sender_id::text = OLD.body->>'userid' THEN
                author := OLD.sender_id::text;
            END IF;
        END IF;
        IF TG_OP <> 'DELETE' THEN after_keys := ny_attachment_keys(NEW.body->'attachments'); END IF;
    WHEN 'users', 'groups', 'spaces' THEN
        IF TG_OP <> 'INSERT' THEN before_keys := array_remove(ARRAY[ny_asset_key(OLD.icon_data),ny_asset_key(OLD.header_image)],NULL); END IF;
        IF TG_OP <> 'DELETE' THEN after_keys := array_remove(ARRAY[ny_asset_key(NEW.icon_data),ny_asset_key(NEW.header_image)],NULL); END IF;
    WHEN 'group_dms' THEN
        IF TG_OP <> 'INSERT' THEN before_keys := array_remove(ARRAY[ny_asset_key(OLD.icon_data)],NULL); END IF;
        IF TG_OP <> 'DELETE' THEN after_keys := array_remove(ARRAY[ny_asset_key(NEW.icon_data)],NULL); END IF;
    WHEN 'hub_emoji_sets' THEN
        IF TG_OP <> 'INSERT' THEN before_keys := ny_attachment_keys(OLD.data->'emojis'); END IF;
        IF TG_OP <> 'DELETE' THEN after_keys := ny_attachment_keys(NEW.data->'emojis'); END IF;
    WHEN 'moderation_reports' THEN
        IF TG_OP <> 'INSERT' THEN before_keys := ny_report_keys(OLD.target_snapshot); END IF;
        IF TG_OP <> 'DELETE' THEN after_keys := ny_report_keys(NEW.target_snapshot); END IF;
    END CASE;
    IF before_keys = after_keys THEN RETURN NULL; END IF;

    FOR k IN SELECT DISTINCT unnest(before_keys || after_keys) ORDER BY 1 LOOP
        fp := sha256(convert_to(k, 'UTF8'));
        IF k = ANY(after_keys) THEN
            IF k = ANY(before_keys) THEN CONTINUE; END IF;
            INSERT INTO attachment_cleanup AS q (fingerprint, state) VALUES (fp, 'live')
            ON CONFLICT (fingerprint) DO UPDATE
                SET state = CASE WHEN q.state = 'pending' THEN 'held' ELSE q.state END, storage_key = NULL
                WHERE q.state NOT IN ('removing', 'removed');
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Attachment is no longer available' USING ERRCODE = '23503';
            END IF;
        ELSE
            -- 通常の削除・編集だけが候補を新設する。最後の共有先が外れた時も同じ行をロックする。
            eligible := COALESCE(author = split_part(k, '/', 2)
                AND current_setting('nyaitter.track_removal', true) = 'on'
                AND k = ANY(ny_attachment_keys(original, false)), false);
            INSERT INTO attachment_cleanup AS q (fingerprint, storage_key, state)
                VALUES (fp, CASE WHEN eligible THEN k END, CASE WHEN eligible THEN 'pending' ELSE 'live' END)
            ON CONFLICT (fingerprint) DO UPDATE SET state = 'pending', storage_key = k, available_at = now()
                WHERE q.state = 'held' OR (eligible AND q.state = 'live');
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS ny_attachment_change ON post_drafts;
CREATE TRIGGER ny_attachment_change AFTER INSERT OR UPDATE OF state OR DELETE ON post_drafts
    FOR EACH ROW EXECUTE FUNCTION ny_track_attachments();
