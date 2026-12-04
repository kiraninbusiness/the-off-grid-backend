-- Coupon start dates: a coupon with starts_at set cannot be used (or shown in the app) before that time.
-- Additive and idempotent. Apply to the Neon staging branch first, with a backup, then production.
ALTER TABLE public.coupons ADD COLUMN IF NOT EXISTS starts_at TIMESTAMPTZ;
