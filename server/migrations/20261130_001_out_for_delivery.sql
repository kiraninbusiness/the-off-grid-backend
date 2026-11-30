-- The Off Grid: support the "out_for_delivery" order status
-- Version: 20261130_001
-- Additive and idempotent. Apply to a Neon STAGING branch first (see migrations/README.md).
-- The API works without this file: it only adds the timestamp shown beside the step, and
-- relaxes a status CHECK constraint if one exists on public.orders.

BEGIN;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS out_for_delivery_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;

-- If the orders table restricts status values with a CHECK constraint that lists 'shipped'
-- but not 'out_for_delivery', replace it with one that allows the new value.
DO $$
DECLARE c RECORD;
BEGIN
  FOR c IN
    SELECT conname, pg_get_constraintdef(oid) AS def
    FROM pg_constraint
    WHERE conrelid = 'public.orders'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%status%'
      AND pg_get_constraintdef(oid) ILIKE '%shipped%'
      AND pg_get_constraintdef(oid) NOT ILIKE '%out_for_delivery%'
      AND pg_get_constraintdef(oid) NOT ILIKE '%payment_status%'
  LOOP
    EXECUTE format('ALTER TABLE public.orders DROP CONSTRAINT %I', c.conname);
    EXECUTE format(
      'ALTER TABLE public.orders ADD CONSTRAINT %I CHECK (status IN (''pending'',''processing'',''shipped'',''out_for_delivery'',''delivered'',''cancelled'',''returned'',''refunded''))',
      c.conname
    );
  END LOOP;
END $$;

COMMIT;

-- Rollback (only if no order is currently out_for_delivery):
--   ALTER TABLE public.orders DROP COLUMN IF EXISTS out_for_delivery_at, DROP COLUMN IF EXISTS confirmed_at;
--   and restore the previous status CHECK constraint if one was replaced above.
