CREATE TABLE _system_id_migration_preflight (invalid INTEGER NOT NULL CHECK (invalid = 0));
INSERT INTO _system_id_migration_preflight
SELECT COUNT(*) FROM users WHERE id <= 0 OR auth_provider = 'system';
DROP TABLE _system_id_migration_preflight;

CREATE TRIGGER users_system_id_insert BEFORE INSERT ON users
WHEN NOT ((NEW.id > 0 AND COALESCE(NEW.auth_provider, '') <> 'system') OR
  (NEW.id = -1 AND COALESCE(NEW.auth_provider, '') = 'system' AND NEW.name = 'Unknown_User' AND COALESCE(NEW.handle_id, '') = 'Unknown_User'
   AND NEW.scid IS NULL AND NEW.external_id IS NULL AND NEW.uuid IS NULL AND NEW.nyaitter_address IS NULL
   AND NOT COALESCE(NEW.admin, 0) AND NOT COALESCE(NEW.verify, 0) AND NEW.account_operation IS NULL))
BEGIN SELECT RAISE(ABORT, 'Invalid user namespace'); END;

CREATE TRIGGER users_system_id_update BEFORE UPDATE ON users
WHEN (OLD.id < 0 AND NEW.id <> OLD.id) OR NOT ((NEW.id > 0 AND COALESCE(NEW.auth_provider, '') <> 'system') OR
  (NEW.id = -1 AND COALESCE(NEW.auth_provider, '') = 'system' AND NEW.name = 'Unknown_User' AND COALESCE(NEW.handle_id, '') = 'Unknown_User'
   AND NEW.scid IS NULL AND NEW.external_id IS NULL AND NEW.uuid IS NULL AND NEW.nyaitter_address IS NULL
   AND NOT COALESCE(NEW.admin, 0) AND NOT COALESCE(NEW.verify, 0) AND NEW.account_operation IS NULL))
BEGIN SELECT RAISE(ABORT, 'Invalid user namespace'); END;

CREATE TRIGGER users_system_id_delete BEFORE DELETE ON users WHEN OLD.id < 0
BEGIN SELECT RAISE(ABORT, 'System user identity is reserved'); END;

INSERT INTO users (id, name, handle, handle_id, auth_provider)
VALUES (-1, 'Unknown_User', '#-1', 'Unknown_User', 'system');

DROP TRIGGER IF EXISTS first_public_post_insert;
DROP TRIGGER IF EXISTS first_public_post_publish;
CREATE TRIGGER first_public_post_insert AFTER INSERT ON posts
WHEN NEW.scheduled_at IS NULL AND NOT NEW.lock AND NEW.group_id IS NULL
     AND NEW.reply_to IS NULL AND NEW.repost_to IS NULL
BEGIN
    UPDATE users SET reward_badges = json_insert(reward_badges, '$[#]', 'reward:first_post')
    WHERE id = NEW.user_id AND id > 0 AND NOT EXISTS (SELECT 1 FROM json_each(reward_badges) WHERE value = 'reward:first_post')
      AND NOT EXISTS (SELECT 1 FROM json_each(reward_badges)
          WHERE CASE WHEN type = 'object' THEN json_extract(value, '$.revoked_reward') END = 'reward:first_post')
      AND NOT shadow AND COALESCE(freeze, '') = ''
      AND COALESCE(CASE WHEN json_valid(settings) THEN json_extract(settings, '$.lock') END, 0) IN (0, 'false');
END;

CREATE TRIGGER first_public_post_publish AFTER UPDATE OF scheduled_at ON posts
WHEN OLD.scheduled_at IS NOT NULL AND NEW.scheduled_at IS NULL AND NOT NEW.lock
     AND NEW.group_id IS NULL AND NEW.reply_to IS NULL AND NEW.repost_to IS NULL
BEGIN
    UPDATE users SET reward_badges = json_insert(reward_badges, '$[#]', 'reward:first_post')
    WHERE id = NEW.user_id AND id > 0 AND NOT EXISTS (SELECT 1 FROM json_each(reward_badges) WHERE value = 'reward:first_post')
      AND NOT EXISTS (SELECT 1 FROM json_each(reward_badges)
          WHERE CASE WHEN type = 'object' THEN json_extract(value, '$.revoked_reward') END = 'reward:first_post')
      AND NOT shadow AND COALESCE(freeze, '') = ''
      AND COALESCE(CASE WHEN json_valid(settings) THEN json_extract(settings, '$.lock') END, 0) IN (0, 'false');
END;

CREATE TRIGGER sessions_ordinary_id_insert BEFORE INSERT ON sessions
WHEN NEW.user_id <= 0 BEGIN SELECT RAISE(ABORT, 'System account authentication or retirement is forbidden'); END;

CREATE TRIGGER sessions_ordinary_id_update BEFORE UPDATE ON sessions
WHEN NEW.user_id <= 0 BEGIN SELECT RAISE(ABORT, 'System account authentication or retirement is forbidden'); END;

CREATE TRIGGER user_auth_providers_ordinary_id_insert BEFORE INSERT ON user_auth_providers
WHEN NEW.user_id <= 0 BEGIN SELECT RAISE(ABORT, 'System account authentication or retirement is forbidden'); END;

CREATE TRIGGER user_auth_providers_ordinary_id_update BEFORE UPDATE ON user_auth_providers
WHEN NEW.user_id <= 0 BEGIN SELECT RAISE(ABORT, 'System account authentication or retirement is forbidden'); END;

CREATE TRIGGER retired_user_ids_ordinary_id_insert BEFORE INSERT ON retired_user_ids
WHEN NEW.id <= 0 BEGIN SELECT RAISE(ABORT, 'System account authentication or retirement is forbidden'); END;

CREATE TRIGGER retired_user_ids_ordinary_id_update BEFORE UPDATE ON retired_user_ids
WHEN NEW.id <= 0 BEGIN SELECT RAISE(ABORT, 'System account authentication or retirement is forbidden'); END;
