-- 360° product spin: an ordered list of image URLs (one per rotation step) shown as a drag-to-rotate viewer.
-- Additive and idempotent. Apply to the Neon staging branch first, with a backup, then production.
-- Without it the viewer simply never appears.
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS spin_images JSONB;
