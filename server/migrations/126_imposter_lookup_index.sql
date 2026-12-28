-- インポスター判定の全表スキャンを避けるため、インポスターだけを対象にした部分 GIN 索引。
CREATE INDEX IF NOT EXISTS users_imposter_lookup_idx
    ON users USING gin ((settings -> 'imposter'))
    WHERE auth_provider = 'imposter' OR settings ? 'imposter';
