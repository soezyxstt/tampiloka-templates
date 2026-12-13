CREATE INDEX IF NOT EXISTS allocations_scope_tick ON allocations(scope, tick, resource, unit);
-- @statement
CREATE INDEX IF NOT EXISTS blackouts_scope_preset_window ON blackouts(scope, preset, starts_at, ends_at);
-- @statement
CREATE INDEX IF NOT EXISTS bookings_scope_expiry ON bookings(scope, expires_at, status) WHERE status IN('requested','pending_confirmation','awaiting_payment') AND expires_at IS NOT NULL;
-- @statement
CREATE INDEX IF NOT EXISTS payments_booking_created ON payments(scope, booking_id, created_at);
-- @statement
CREATE INDEX IF NOT EXISTS refunds_booking_status ON refunds(scope, booking_id, status);
-- @statement
CREATE INDEX IF NOT EXISTS notification_jobs_status_next ON notification_jobs(status, next_at);
-- @statement
DROP INDEX IF EXISTS one_refund_per_payment;
-- @statement
CREATE UNIQUE INDEX IF NOT EXISTS one_active_refund_per_payment ON refunds(payment_id) WHERE status IN('requested','pending');
