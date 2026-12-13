-- Additive performance indexes for catalog, orders, timelines, and expiry/cleanup sweeps.
CREATE INDEX IF NOT EXISTS products_scope_active_created ON products(scope, active, created_at, id);
CREATE INDEX IF NOT EXISTS variants_scope_product ON variants(scope, product_id);
CREATE INDEX IF NOT EXISTS order_events_scope_order_created ON order_events(scope, order_id, created_at);
CREATE INDEX IF NOT EXISTS audit_events_scope_created ON audit_events(scope, created_at DESC);
CREATE INDEX IF NOT EXISTS inventory_movements_scope_created ON inventory_movements(scope, created_at DESC);
CREATE INDEX IF NOT EXISTS reviews_scope_created ON reviews(scope, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_scope_awaiting_expires ON orders(scope, expires_at) WHERE status = 'awaiting_payment';
CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS rate_limits_expires ON rate_limits(expires_at);
CREATE INDEX IF NOT EXISTS orders_scope_created_desc ON orders(scope, created_at DESC, id DESC);
