-- 3D product model: one https link to a .glb/.gltf file, shown as a drag-to-turn, pinch-to-zoom viewer in the app.
-- Additive and idempotent. Apply to the Neon staging branch first, with a backup, then production.
-- Without it the 3D view simply never appears.
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS model_url TEXT;
