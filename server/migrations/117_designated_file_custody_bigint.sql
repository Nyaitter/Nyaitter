-- group_dms.host_id / groups.owner_id が bigint の環境（本番の既存DBなど）でも
-- 指定画像の custody トリガーが動くように、bigint 引数の ny_next_image_custody を追加する。
-- 114 の integer 版はそのまま残す。integer 列の環境では従来どおり integer 版が選ばれ、
-- bigint 列の環境ではこちらが選ばれる（bigint から integer への暗黙変換は無いため）。
CREATE OR REPLACE FUNCTION ny_next_image_custody(image text, previous_image text,
    held_key text, previous_owner bigint, next_owner bigint) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN image IS NULL OR image IS DISTINCT FROM previous_image THEN NULL
        WHEN held_key = image THEN held_key
        WHEN previous_owner IS DISTINCT FROM next_owner
             AND image = ny_asset_key(image)
             AND split_part(image, '/', 2) = previous_owner::text THEN image
        ELSE NULL
    END;
$$;
