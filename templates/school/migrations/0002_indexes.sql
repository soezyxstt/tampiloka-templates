CREATE INDEX IF NOT EXISTS school_sessions_namespace_user ON school_sessions(namespace, user_id);
CREATE INDEX IF NOT EXISTS school_visitors_expiry ON school_visitors(expires_at);
CREATE INDEX IF NOT EXISTS school_limits_expiry ON school_limits(expires_at);
CREATE INDEX IF NOT EXISTS school_state_expiry ON school_state(expires_at);
