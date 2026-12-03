import { pool } from '../db.js';

// Older databases may not have cart_items.abandoned_email_sent; cart writes must still work without it.
let cached = null;
export async function hasAbandonedFlag() {
  if (cached !== null) return cached;
  try {
    const r = await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'cart_items' AND column_name = 'abandoned_email_sent' LIMIT 1");
    cached = r.rows.length > 0;
  } catch { return false; }
  return cached;
}
