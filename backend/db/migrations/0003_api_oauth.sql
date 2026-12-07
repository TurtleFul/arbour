-- OAuth 2.1 tables for REST API & MCP access

CREATE TABLE IF NOT EXISTS oauth_client (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id TEXT NOT NULL UNIQUE,
    client_name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    is_dynamic INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_auth_code (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    redirect_uri TEXT NOT NULL,
    scopes TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
);

CREATE TABLE IF NOT EXISTS oauth_grant (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    scopes TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS oauth_token (
    token_hash TEXT PRIMARY KEY,
    grant_id INTEGER NOT NULL,
    token_type TEXT NOT NULL,
    scopes TEXT NOT NULL,
    family_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    FOREIGN KEY (grant_id) REFERENCES oauth_grant(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_oauth_grant_client_id ON oauth_grant (client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_token_grant_id ON oauth_token (grant_id);
CREATE INDEX IF NOT EXISTS idx_oauth_token_family_id ON oauth_token (family_id);
