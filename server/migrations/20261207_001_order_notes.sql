-- Internal order notes: staff-only comments on an order (never shown to customers).
-- Separate table on purpose: customer order routes use SELECT *, so a column on orders could leak.
-- Additive and idempotent. Apply to the Neon staging branch first, with a backup, then production.
-- Without it, the notes box in admin shows a "not set up yet" message.
CREATE TABLE IF NOT EXISTS public.order_notes (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  author_email TEXT,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS order_notes_order_idx ON public.order_notes(order_id, created_at DESC);
