CREATE TABLE IF NOT EXISTS gateway_refunds (
  scope TEXT NOT NULL,
  refund_key TEXT NOT NULL,
  order_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount > 0),
  status TEXT NOT NULL CHECK(status IN ('pending','submitted','confirmed','rejected')),
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(scope, refund_key),
  FOREIGN KEY(scope, order_id) REFERENCES orders(scope, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS gateway_refunds_scope_order ON gateway_refunds(scope, order_id, created_at);
