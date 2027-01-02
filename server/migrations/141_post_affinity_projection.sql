-- このDDLは通常の自動migration runnerでも投稿書込を長時間待たせない。
-- runnerのファイル単位トランザクションにだけ効く。
SET LOCAL lock_timeout = '750ms';
SET LOCAL statement_timeout = '5s';

-- 親和性候補の照合と時系列索引を一つにする補助射影。元の投稿と同じ
-- トランザクションで維持し、照合・認可・順位は引き続き元の投稿から決める。
-- 既存投稿の投入は行ロックを取る短いバッチで別途行う (README.md)。
CREATE TABLE post_affinity_features (
    feature_key bigint NOT NULL,
    created_at timestamptz NOT NULL,
    post_id integer NOT NULL,
    PRIMARY KEY (feature_key, created_at, post_id)
);
CREATE INDEX idx_post_affinity_features_expiry ON post_affinity_features (created_at);

CREATE TABLE post_affinity_projection_state (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    retained_after timestamptz NOT NULL,
    scan_until bigint NOT NULL,
    last_id bigint NOT NULL DEFAULT -2147483649,
    ready boolean NOT NULL DEFAULT false,
    enabled boolean NOT NULL DEFAULT false
);

-- ハッシュは索引のキー幅を一定にするためだけに使う。md5 の上位64bitは
-- PostgreSQL の内部ハッシュ実装・照合順序の更新に依存しない。衝突しても
-- 読取時に元の JSONB 条件を必ず再評価するため候補は増えない。
CREATE FUNCTION post_affinity_feature_key(kind text, term text)
RETURNS bigint LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT ('x' || substr(md5(kind || ':' || term),1,16))::bit(64)::bigint
$$;

-- jsonb ?| は通常の配列だけでなくオブジェクトのキーと文字列スカラーにも
-- 一致する。文字列以外の配列要素、入れ子のキー等は一致しない。
-- @> '[{"id":"x"}]' はトップレベル配列内のオブジェクトの文字列 id のみ。
-- 過去データの形を仮定せず、既存の演算子で一致するものを漏れなく抽出する。
CREATE FUNCTION post_affinity_keys(tags jsonb, genres jsonb)
RETURNS TABLE (feature_key bigint) LANGUAGE SQL IMMUTABLE PARALLEL SAFE AS $$
    SELECT DISTINCT post_affinity_feature_key(term_kind, term)
    FROM (
        SELECT 'tag' AS term_kind, key AS term
        FROM jsonb_object_keys(CASE WHEN jsonb_typeof(tags)='object' THEN tags ELSE '{}'::jsonb END) AS obj(key)
        UNION ALL
        SELECT 'tag', value #>> '{}'
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(tags)='array' THEN tags ELSE '[]'::jsonb END) AS arr(value)
        WHERE jsonb_typeof(value)='string'
        UNION ALL
        SELECT 'tag', tags #>> '{}' WHERE jsonb_typeof(tags)='string'
        UNION ALL
        SELECT 'genre', value->>'id'
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(genres)='array' THEN genres ELSE '[]'::jsonb END) AS arr(value)
        WHERE jsonb_typeof(value)='object' AND jsonb_typeof(value->'id')='string'
    ) AS input
$$;

-- migration 前から継続するスナップショットでは状態行が見えない場合がある。
-- そのときは保持下限を -infinity として取りこぼしを防ぐ。
-- 投稿ID用索引は追加せず、削除時も OLD のキーと時刻から既存の主キーを
-- 指定する。通常のリアクション・インプレッション更新は射影に触れない。
CREATE FUNCTION post_affinity_inserted()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO post_affinity_features(feature_key,created_at,post_id)
    SELECT k.feature_key,p.created_at,p.id
    FROM new_posts p
    CROSS JOIN LATERAL post_affinity_keys(p.tags,p.genres) k
    WHERE p.reply_to IS NULL AND p.created_at > COALESCE(
        (SELECT retained_after FROM post_affinity_projection_state WHERE singleton),'-infinity'::timestamptz)
    ON CONFLICT DO NOTHING;
    RETURN NULL;
END $$;

CREATE FUNCTION post_affinity_deleted()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM post_affinity_features f USING (
        SELECT k.feature_key,p.created_at,p.id
        FROM old_posts p CROSS JOIN LATERAL post_affinity_keys(p.tags,p.genres) k
        WHERE p.reply_to IS NULL AND p.created_at IS NOT NULL
    ) gone
    WHERE (f.feature_key,f.created_at,f.post_id)=(gone.feature_key,gone.created_at,gone.id);
    RETURN NULL;
END $$;

CREATE FUNCTION post_affinity_updated()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (OLD.id,OLD.created_at,OLD.reply_to,OLD.tags,OLD.genres)
        IS NOT DISTINCT FROM (NEW.id,NEW.created_at,NEW.reply_to,NEW.tags,NEW.genres) THEN
        RETURN NULL;
    END IF;

    IF OLD.reply_to IS NULL AND OLD.created_at IS NOT NULL THEN
        DELETE FROM post_affinity_features f USING post_affinity_keys(OLD.tags,OLD.genres) k
        WHERE (f.feature_key,f.created_at,f.post_id)=(k.feature_key,OLD.created_at,OLD.id);
    END IF;

    IF NEW.reply_to IS NULL AND NEW.created_at IS NOT NULL THEN
        INSERT INTO post_affinity_features(feature_key,created_at,post_id)
        SELECT k.feature_key,NEW.created_at,NEW.id
        FROM post_affinity_keys(NEW.tags,NEW.genres) k
        WHERE NEW.created_at > COALESCE(
            (SELECT retained_after FROM post_affinity_projection_state WHERE singleton),'-infinity'::timestamptz)
        ON CONFLICT DO NOTHING;
    END IF;
    RETURN NULL;
END $$;

CREATE FUNCTION post_affinity_truncated()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    TRUNCATE post_affinity_features;
    -- TRUNCATE 以降の全投稿はINSERTトリガーが処理する。
    UPDATE post_affinity_projection_state SET ready=true, last_id=scan_until;
    RETURN NULL;
END $$;

CREATE TRIGGER post_affinity_inserted AFTER INSERT ON posts
REFERENCING NEW TABLE AS new_posts FOR EACH STATEMENT EXECUTE FUNCTION post_affinity_inserted();
CREATE TRIGGER post_affinity_deleted AFTER DELETE ON posts
REFERENCING OLD TABLE AS old_posts FOR EACH STATEMENT EXECUTE FUNCTION post_affinity_deleted();
CREATE TRIGGER post_affinity_updated AFTER UPDATE OF id,created_at,reply_to,tags,genres ON posts
FOR EACH ROW EXECUTE FUNCTION post_affinity_updated();
CREATE TRIGGER post_affinity_truncated AFTER TRUNCATE ON posts
FOR EACH STATEMENT EXECUTE FUNCTION post_affinity_truncated();

-- CREATE TRIGGER のロックは migration のトランザクション終了まで維持される。
-- それ以降に挿入・変更された行は全てトリガーで捕捉する。
INSERT INTO post_affinity_projection_state(retained_after,scan_until,ready)
SELECT NOW()-INTERVAL '90 days',COALESCE(MAX(id)::bigint,-2147483649),MAX(id) IS NULL
FROM posts;

-- 一回の呼出しを一トランザクションとする。初回のカーソルより後に作られた
-- 行はトリガーで捕捉済み。既存行をロックしてから射影するため、後続の編集/
-- 削除との競合で古い射影が復活することはない。SKIP LOCKED は使わず、
-- 失敗・タイムアウト時にはカーソルも射影もまとめてロールバックされる。
CREATE FUNCTION backfill_post_affinity_features(batch_size integer DEFAULT 1000)
RETURNS TABLE (scanned integer, inserted integer, ready boolean, last_id bigint, scan_until bigint)
LANGUAGE plpgsql AS $$
DECLARE state post_affinity_projection_state%ROWTYPE;
DECLARE scanned_count integer;
DECLARE inserted_count integer;
DECLARE tail_id bigint;
DECLARE take integer := GREATEST(1,LEAST(10000,COALESCE(batch_size,1000)));
BEGIN
    -- TRUNCATE とも posts → state の順でロックする。
    LOCK TABLE posts IN ROW SHARE MODE;
    SELECT * INTO STRICT state FROM post_affinity_projection_state s WHERE singleton FOR UPDATE;
    IF NOT state.ready THEN
        WITH window_ids AS MATERIALIZED (
            SELECT p.id FROM posts p
            WHERE p.id>state.last_id AND p.id<=state.scan_until
            ORDER BY p.id LIMIT take
        ), picked AS MATERIALIZED (
            SELECT p.id,p.created_at,p.tags,p.genres
            FROM window_ids w JOIN posts p ON p.id=w.id
            WHERE p.reply_to IS NULL AND p.created_at > state.retained_after
            ORDER BY p.id FOR SHARE OF p
        ), added AS (
            INSERT INTO post_affinity_features(feature_key,created_at,post_id)
            SELECT k.feature_key,p.created_at,p.id
            FROM picked p CROSS JOIN LATERAL post_affinity_keys(p.tags,p.genres) k
            ORDER BY k.feature_key,p.created_at,p.id
            ON CONFLICT DO NOTHING
            RETURNING 1
        )
        SELECT count(*)::int, COALESCE(max(w.id)::bigint,state.last_id), (SELECT count(*)::int FROM added)
        INTO scanned_count,tail_id,inserted_count FROM window_ids w;

        UPDATE post_affinity_projection_state s
        SET last_id=tail_id, ready=(scanned_count<take OR tail_id>=state.scan_until)
        WHERE singleton RETURNING s.* INTO state;
    ELSE
        scanned_count := 0;
        inserted_count := 0;
    END IF;
    RETURN QUERY SELECT scanned_count,inserted_count,state.ready,state.last_id,state.scan_until;
END $$;

-- 読取側は同じMVCCスナップショット内で保持下限を確認する。時刻が巻き戻った
-- 場合や長時間トランザクションでも、射影が不足する窓は従来のSQLに戻す。
-- 古い行の削除は時刻索引によるバッチ。並行挿入が期限切れ行を残したとしても
-- 次回の掃除対象になるだけで、候補は元の時刻条件で除外される。
CREATE FUNCTION prune_post_affinity_features(batch_size integer DEFAULT 1000)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE floor timestamptz;
DECLARE deleted_count integer;
BEGIN
    UPDATE post_affinity_projection_state s
    SET retained_after=GREATEST(s.retained_after,NOW()-INTERVAL '90 days')
    WHERE singleton RETURNING s.retained_after INTO STRICT floor;
    WITH picked AS MATERIALIZED (
        SELECT f.ctid FROM post_affinity_features f WHERE f.created_at<=floor
        ORDER BY f.created_at LIMIT GREATEST(1,LEAST(10000,COALESCE(batch_size,1000)))
        FOR UPDATE SKIP LOCKED
    )
    DELETE FROM post_affinity_features f USING picked
    WHERE f.ctid=picked.ctid;
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END $$;
