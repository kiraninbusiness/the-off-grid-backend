import { pool } from '../db.js';

// products.launch_at is optional (migration 20261204_001); everything degrades to "no scheduled drops" without it.
let launchColumn = null;
export async function hasLaunchColumn() {
  if (launchColumn === true) return true;
  try {
    const r = await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'products' AND column_name = 'launch_at' LIMIT 1`);
    launchColumn = r.rows.length > 0;
  } catch { launchColumn = false; }
  return launchColumn;
}

// True when the product has a launch time that has not arrived yet.
export function isUpcoming(product, now = Date.now()) {
  if (!product || !product.launch_at) return false;
  const t = new Date(product.launch_at).getTime();
  return Number.isFinite(t) && t > now;
}

export const DROP_NOT_LIVE_MESSAGE = "This drop hasn't launched yet. Tap Remind me and we'll tell you the moment it's live.";

// Sends one in-app + push notification per waiting customer for drops that have gone live.
export async function notifyLaunchedDrops(createNotification) {
  if (!(await hasLaunchColumn())) return 0;
  let sent = 0;
  try {
    const { rows } = await pool.query(
      `SELECT r.product_id, r.user_id, p.name, p.slug
         FROM drop_reminders r JOIN products p ON p.id = r.product_id
        WHERE r.notified_at IS NULL AND p.launch_at IS NOT NULL AND p.launch_at <= NOW()
        ORDER BY r.created_at LIMIT 500`
    );
    for (const row of rows) {
      try {
        // Claim first so overlapping runs (scheduler + cron endpoint) never notify twice.
        const claim = await pool.query(
          `UPDATE drop_reminders SET notified_at = NOW() WHERE product_id = $1 AND user_id = $2 AND notified_at IS NULL RETURNING 1`,
          [row.product_id, row.user_id]
        );
        if (!claim.rows.length) continue;
        await createNotification(row.user_id, {
          type: 'drop_live',
          title: `${row.name} is live`,
          body: 'The drop you asked us about just launched. Sizes go fast.',
          link: `/product/${row.slug || row.product_id}`
        });
        sent += 1;
      } catch (e) { console.error('Drop reminder failed:', e.message); }
    }
  } catch (e) {
    if (e.code !== '42P01') console.error('notifyLaunchedDrops failed:', e.message);
  }
  return sent;
}
