-- The Off Grid: scheduled product drops with "remind me" reminders
-- Version: 20261204_001. Additive and idempotent. Apply to a Neon STAGING branch first (see README.md).
-- Until applied, products behave as before and the reminder endpoints answer 503.
BEGIN;

ALTER TABLE public.products ADD COLUMN IF NOT EXISTS launch_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.drop_reminders (
  product_id INTEGER NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  notified_at TIMESTAMPTZ,
  PRIMARY KEY (product_id, user_id)
);
CREATE INDEX IF NOT EXISTS drop_reminders_pending_idx ON public.drop_reminders(product_id) WHERE notified_at IS NULL;

COMMIT;
