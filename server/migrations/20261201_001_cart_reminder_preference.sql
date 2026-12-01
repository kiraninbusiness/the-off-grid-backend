-- The Off Grid: per-customer opt-out for abandoned-cart reminders
-- Version: 20261201_001. Additive and idempotent. Apply to a Neon STAGING branch first (see README.md).
-- The API works without it: until the column exists every customer is eligible and the
-- preference endpoint reports the default.
BEGIN;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS cart_reminders BOOLEAN NOT NULL DEFAULT TRUE;
COMMIT;
-- Rollback: ALTER TABLE public.users DROP COLUMN IF EXISTS cart_reminders;
