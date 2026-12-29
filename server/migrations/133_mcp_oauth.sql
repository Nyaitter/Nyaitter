CREATE TABLE mcp_oauth_clients (
  client_id text PRIMARY KEY,
  client_name text NOT NULL,
  redirect_uris jsonb NOT NULL CHECK (jsonb_typeof(redirect_uris) = 'array'),
  auth_method text NOT NULL CHECK (auth_method IN ('none', 'client_secret_basic', 'client_secret_post')),
  secret_hash text,
  created_at timestamptz NOT NULL DEFAULT NOW(),
  CHECK ((auth_method = 'none') = (secret_hash IS NULL))
);
CREATE TABLE mcp_oauth_requests (
  request_id text PRIMARY KEY,
  client_id text NOT NULL REFERENCES mcp_oauth_clients(client_id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  resource text NOT NULL,
  state text NOT NULL,
  code_challenge text NOT NULL,
  requested_scopes jsonb NOT NULL CHECK (jsonb_typeof(requested_scopes) = 'array'),
  expires_at timestamptz NOT NULL
);
CREATE INDEX idx_mcp_oauth_requests_expiry ON mcp_oauth_requests(expires_at);
CREATE TABLE mcp_oauth_grants (
  authorized_app_id bigint PRIMARY KEY REFERENCES authorized_apps(id) ON DELETE CASCADE,
  client_id text NOT NULL REFERENCES mcp_oauth_clients(client_id),
  resource text NOT NULL,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  requested_scopes jsonb NOT NULL CHECK (jsonb_typeof(requested_scopes) = 'array'),
  granted_scopes jsonb NOT NULL CHECK (jsonb_typeof(granted_scopes) = 'array'),
  code_hash text UNIQUE,
  code_expires_at timestamptz,
  access_hash text UNIQUE,
  access_expires_at timestamptz,
  refresh_hash text UNIQUE,
  refresh_expires_at timestamptz
);
