-- WhatsApp order updates: customers opt in (default OFF, as WhatsApp's rules require).
-- Additive and idempotent. Apply to the Neon staging branch first, with a backup, then production.
-- Without it, no WhatsApp message is ever sent and the preference endpoint reports "off".
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS whatsapp_updates BOOLEAN NOT NULL DEFAULT FALSE;
