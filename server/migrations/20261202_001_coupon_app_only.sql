-- App-only coupons: a coupon with app_only = TRUE can be used only when ordering from the mobile app.
-- Additive and idempotent. Apply to the Neon staging branch first, with a backup, then production.
ALTER TABLE public.coupons ADD COLUMN IF NOT EXISTS app_only BOOLEAN NOT NULL DEFAULT FALSE;
