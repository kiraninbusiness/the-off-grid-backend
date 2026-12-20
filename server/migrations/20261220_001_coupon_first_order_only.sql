-- First-order-only coupons: a coupon with first_order_only = TRUE works only for customers with no earlier non-cancelled order.
-- Additive and idempotent. Apply to the Neon staging branch first, with a backup, then production.
ALTER TABLE public.coupons ADD COLUMN IF NOT EXISTS first_order_only BOOLEAN NOT NULL DEFAULT FALSE;

-- Optional, run by hand once after this migration if WELCOME10 should be first-order-only:
--   UPDATE public.coupons SET first_order_only = TRUE WHERE code = 'WELCOME10';
