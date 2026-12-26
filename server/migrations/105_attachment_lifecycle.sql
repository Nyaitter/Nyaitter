-- キーの平文が必要なのは削除待ちと実行中だけ。過去の未使用ファイルは列挙しない。
CREATE TABLE IF NOT EXISTS attachment_cleanup (
    fingerprint BYTEA PRIMARY KEY,
    storage_key TEXT,
    state TEXT NOT NULL CHECK (state IN ('live', 'pending', 'held', 'removing', 'removed')),
    available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    attempts INTEGER NOT NULL DEFAULT 0,
    CHECK ((state IN ('pending', 'removing')) = (storage_key IS NOT NULL)),
    CHECK (storage_key IS NULL OR (
        storage_key ~ '^attachments/[0-9]+/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
        AND fingerprint = sha256(convert_to(storage_key, 'UTF8'))
    ))
);
CREATE INDEX IF NOT EXISTS attachment_cleanup_due ON attachment_cleanup (available_at)
    WHERE state IN ('pending', 'removing');

-- 先頭の /user_files/ は旧アイコンの参照。新旧の添付リストは同じキーに正規化する。
CREATE OR REPLACE FUNCTION ny_asset_key(value TEXT) RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
    code TEXT;
BEGIN
    IF length(value) > 2048 THEN RETURN NULL; END IF;
    value := btrim(value);
    IF starts_with(value, '/user_files/') THEN
        value := substr(value, length('/user_files/') + 1);
        FOR code IN SELECT DISTINCT m[1] FROM regexp_matches(value, '%([A-Fa-f0-9]{2})', 'g') m LOOP
            IF code <> '00' THEN value := replace(value, '%' || code, chr(get_byte(decode(code, 'hex'), 0))); END IF;
        END LOOP;
    END IF;
    value := replace(value, chr(92), '/');
    IF value ~ '^attachments/[0-9]+/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' THEN RETURN value; END IF;
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION ny_attachment_keys(items JSONB, include_aliases BOOLEAN DEFAULT true) RETURNS TEXT[]
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SET search_path FROM CURRENT AS $$
BEGIN
    IF jsonb_typeof(items) = 'string' THEN
        BEGIN
            items := (items #>> '{}')::jsonb;
        EXCEPTION WHEN invalid_text_representation THEN RETURN '{}';
        END;
    END IF;
    IF jsonb_typeof(items) = 'object' THEN items := jsonb_build_array(items); END IF;
    IF jsonb_typeof(items) IS DISTINCT FROM 'array' THEN RETURN '{}'; END IF;
    RETURN ARRAY(
        SELECT DISTINCT ny_asset_key(k) FROM jsonb_array_elements(items) a
        CROSS JOIN LATERAL (VALUES (COALESCE(NULLIF(a->>'key', ''), a->>'id')),
            (CASE WHEN include_aliases AND NOT starts_with(COALESCE(a->>'key', ''), 'moderation-reports/') THEN a->>'id' END)) f(k)
        WHERE ny_asset_key(k) IS NOT NULL AND a->>'type' IS DISTINCT FROM 'poll'
          AND (include_aliases OR k = ny_asset_key(k))
    );
END;
$$;

CREATE OR REPLACE FUNCTION ny_report_keys(snapshot JSONB) RETURNS TEXT[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path FROM CURRENT AS $$
    SELECT ny_attachment_keys(snapshot #> '{post,attachments}')
        || ny_attachment_keys(snapshot #> '{post,reposted_post,attachments}')
        || ny_attachment_keys(snapshot #> '{message,attachments}')
        || ARRAY(SELECT DISTINCT ny_asset_key(icon) FROM jsonb_path_query(snapshot, 'lax $.**.icon_data') i
            CROSS JOIN LATERAL (VALUES (i #>> '{}')) v(icon) WHERE ny_asset_key(icon) IS NOT NULL)
        || ARRAY(SELECT unnest(ny_attachment_keys(msg->'attachments'))
            FROM jsonb_array_elements(CASE WHEN jsonb_typeof(snapshot #> '{dm,recentMessages}') = 'array'
                THEN snapshot #> '{dm,recentMessages}' ELSE '[]'::jsonb END) msg)
$$;

CREATE INDEX IF NOT EXISTS report_attachment_keys ON moderation_reports USING gin (ny_report_keys(target_snapshot));
CREATE INDEX IF NOT EXISTS posts_attachment_keys ON posts USING gin (ny_attachment_keys(attachments))
    WHERE attachments IS NOT NULL;
CREATE INDEX IF NOT EXISTS dm_attachment_keys ON group_dm_messages USING gin (ny_attachment_keys(body->'attachments'))
    WHERE body ? 'attachments';

-- 069 以後はメッセージ行が正。旧履歴 post、最新表示の集約列、送信応答キャッシュは参照ではない。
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
$$;

-- 参照の追加と削除の確定は同じ行で直列化する。処理中・削除済みへの古い参照は拒む。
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

DO $$
DECLARE
    spec RECORD;
BEGIN
    FOR spec IN SELECT * FROM (VALUES
        ('posts', 'attachments'), ('group_dm_messages', 'body'), ('group_dms', 'icon_data'),
        ('users', 'icon_data, header_image'), ('groups', 'icon_data, header_image'),
        ('spaces', 'icon_data, header_image'), ('hub_emoji_sets', 'data'), ('moderation_reports', 'target_snapshot')
    ) AS sources(tbl, cols) LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS ny_attachment_change ON %I', spec.tbl);
        EXECUTE format('CREATE TRIGGER ny_attachment_change AFTER INSERT OR UPDATE OF %s OR DELETE ON %I
            FOR EACH ROW EXECUTE FUNCTION ny_track_attachments()', spec.cols, spec.tbl);
    END LOOP;
END;
$$;
