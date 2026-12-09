-- Hot-path indexes for settings lookups, service event history, and OAuth token cleanup.
CREATE INDEX IF NOT EXISTS idx_setting_type ON setting(type);
CREATE INDEX IF NOT EXISTS idx_service_event_log_stack_ts ON service_event_log(stack_name, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_oauth_token_expires_at ON oauth_token(expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_auth_code_expires_at ON oauth_auth_code(expires_at);
