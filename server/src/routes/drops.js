import { Router } from 'express';
import { pool } from '../db.js';
import { auth } from '../middleware/auth.js';
import { createNotification } from '../services/notifications.js';
import { hasLaunchColumn, isUpcoming, notifyLaunchedDrops } from '../services/drops.js';

const router = Router();

export function startDropScheduler() {
  if (process.env.DISABLE_DROP_SCHEDULER === 'true') return;
  setInterval(() => {
    notifyLaunchedDrops(createNotification)
      .then((n) => n && console.log(`Drop reminders: notified ${n} customer(s)`))
      .catch((e) => console.error('Drop reminder run failed:', e.message));
  }, 2 * 60 * 1000);
}

// External scheduler entry point (same x-cron-secret as the other cron endpoints).
router.post('/notify', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ message: 'CRON_SECRET is not configured on the server' });
  if (req.get('x-cron-secret') !== secret) return res.status(401).json({ message: 'Unauthorised' });
  res.json({ notified: await notifyLaunchedDrops(createNotification) });
});

async function upcomingProduct(id) {
  if (!(await hasLaunchColumn())) return { error: 503, message: 'Drop reminders are not available yet.' };
  const pid = Number(id);
  if (!Number.isSafeInteger(pid) || pid < 1) return { error: 400, message: 'Invalid product.' };
  const { rows } = await pool.query('SELECT id, launch_at FROM products WHERE id = $1', [pid]);
  if (!rows.length) return { error: 404, message: 'Product not found.' };
  return { product: rows[0] };
}

// GET /api/drops/:id/status: has this customer asked to be reminded?
router.get('/:id/status', auth, async (req, res) => {
  const r = await upcomingProduct(req.params.id);
  if (r.error) return res.status(r.error).json({ message: r.message });
  const row = await pool.query('SELECT 1 FROM drop_reminders WHERE product_id = $1 AND user_id = $2', [r.product.id, req.user.id]);
  res.json({ reminded: row.rows.length > 0 });
});

// POST /api/drops/:id/remind
router.post('/:id/remind', auth, async (req, res) => {
  const r = await upcomingProduct(req.params.id);
  if (r.error) return res.status(r.error).json({ message: r.message });
  if (!isUpcoming(r.product)) return res.status(409).json({ message: 'This drop is already live.' });
  await pool.query(
    `INSERT INTO drop_reminders (product_id, user_id) VALUES ($1, $2) ON CONFLICT (product_id, user_id) DO NOTHING`,
    [r.product.id, req.user.id]
  );
  res.json({ reminded: true });
});

// DELETE /api/drops/:id/remind
router.delete('/:id/remind', auth, async (req, res) => {
  const r = await upcomingProduct(req.params.id);
  if (r.error) return res.status(r.error).json({ message: r.message });
  await pool.query('DELETE FROM drop_reminders WHERE product_id = $1 AND user_id = $2 AND notified_at IS NULL', [r.product.id, req.user.id]);
  res.json({ reminded: false });
});

export default router;
