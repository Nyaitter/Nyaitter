-- 短い日本語の部分一致では、検索語の文字をすべて含むプロフィールだけを照合する。
CREATE INDEX idx_users_profile_search_chars ON users USING gin (
    string_to_array(COALESCE(name, '') || COALESCE(handle_id, '') || COALESCE(bio, ''), NULL)
) WHERE shadow IS NOT TRUE AND COALESCE("freeze", '') = '';
ANALYZE users;
