import { Router } from 'express';
import { pool } from '../db.js';
import { auth } from '../middleware/auth.js';
import { hasAbandonedFlag } from '../services/cartSchema.js';

const router = Router();
const MAX_CART_QUANTITY = 10;

/*
  One-tap reorder.
  GET  /api/orders/:id/reorder  → what could be re-added right now (current stock per size/colour, current price)
  POST /api/orders/:id/reorder  → puts every available line into the customer's cart (never more than is in stock)
  Lines come back as:  available | reduced (fewer than before) | out_of_stock | size_unavailable | discontinued
*/
async function resolveLines(orderId, userId) {
  const order = await pool.query('SELECT id, status FROM orders WHERE id = $1 AND user_id = $2', [orderId, userId]);
  if (!order.rows.length) return null;
  const items = (await pool.query(
    `SELECT oi.id, oi.product_id, oi.name, oi.price AS paid_price, oi.quantity, oi.selected_size, oi.selected_color,
            p.id AS live_id, p.price AS current_price, p.old_price, p.image, p.stock AS product_stock,
            EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = oi.product_id) AS has_variants,
            (SELECT v.stock FROM product_variants v
              WHERE v.product_id = oi.product_id
                AND LOWER(COALESCE(v.size,'')) = LOWER(COALESCE(oi.selected_size,''))
                AND LOWER(COALESCE(v.color,'')) = LOWER(COALESCE(oi.selected_color,'')) LIMIT 1) AS variant_stock,
            EXISTS (SELECT 1 FROM product_variants v
              WHERE v.product_id = oi.product_id
                AND LOWER(COALESCE(v.size,'')) = LOWER(COALESCE(oi.selected_size,''))
                AND LOWER(COALESCE(v.color,'')) = LOWER(COALESCE(oi.selected_color,''))) AS variant_exists
     FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
     WHERE oi.order_id = $1 ORDER BY oi.id`, [orderId])).rows;
  return items.map((i) => {
    const wanted = Math.max(1, Math.min(MAX_CART_QUANTITY, Number(i.quantity) || 1));
    const base = {
      order_item_id: i.id, product_id: i.product_id, name: i.name, image: i.image || null,
      selected_size: i.selected_size || '', selected_color: i.selected_color || '',
      requested: wanted, paid_price: Number(i.paid_price), current_price: i.current_price == null ? null : Number(i.current_price),
    };
    if (!i.live_id) return { ...base, status: 'discontinued', available: 0 };
    if (i.has_variants && !i.variant_exists) return { ...base, status: 'size_unavailable', available: 0 };
    const stock = Math.max(0, Number(i.has_variants ? i.variant_stock : i.product_stock) || 0);
    const available = Math.min(wanted, stock, MAX_CART_QUANTITY);
    const status = stock < 1 ? 'out_of_stock' : available < wanted ? 'reduced' : 'available';
    return { ...base, status, available, in_stock: stock };
  });
}
const summary = (lines) => ({
  addable: lines.filter((l) => l.available > 0).length,
  skipped: lines.filter((l) => l.available < 1).length,
  price_changes: lines.filter((l) => l.available > 0 && l.current_price != null && l.current_price !== l.paid_price).length,
});

router.get('/:id/reorder', auth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: 'Invalid order' });
  try {
    const lines = await resolveLines(id, req.user.id);
    if (!lines) return res.status(404).json({ message: 'Order not found' });
    res.json({ order_id: id, lines, summary: summary(lines) });
  } catch (e) {
    console.error('REORDER PREVIEW FAILED:', e.message);
    res.status(500).json({ message: 'Could not check availability' });
  }
});

router.post('/:id/reorder', auth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: 'Invalid order' });
  try {
    const lines = await resolveLines(id, req.user.id);
    if (!lines) return res.status(404).json({ message: 'Order not found' });
    const added = [];
    for (const l of lines) {
      if (l.available < 1) continue;
      // Respect what is already in the bag: never push a line past its stock or the per-item cap.
      const existing = await pool.query(
        `SELECT quantity FROM cart_items WHERE user_id = $1 AND product_id = $2 AND selected_size = $3 AND selected_color = $4`,
        [req.user.id, l.product_id, l.selected_size, l.selected_color]);
      const inBag = Number(existing.rows[0]?.quantity || 0);
      const target = Math.min(inBag + l.available, l.in_stock, MAX_CART_QUANTITY);
      if (target <= inBag) { l.status = inBag >= 1 ? 'already_in_bag' : l.status; l.available = 0; continue; }
      const flag = await hasAbandonedFlag();
      await pool.query(
        `INSERT INTO cart_items (user_id, product_id, quantity, selected_size, selected_color, updated_at${flag ? ', abandoned_email_sent' : ''})
         VALUES ($1,$2,$3,$4,$5,NOW()${flag ? ',FALSE' : ''})
         ON CONFLICT (user_id, product_id, selected_size, selected_color)
         DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = NOW()${flag ? ', abandoned_email_sent = FALSE' : ''}`,
        [req.user.id, l.product_id, target, l.selected_size, l.selected_color]);
      l.available = target - inBag;
      added.push(l.order_item_id);
    }
    res.json({ order_id: id, added: added.length, lines, summary: summary(lines) });
  } catch (e) {
    console.error('REORDER FAILED:', e.message);
    res.status(500).json({ message: 'Could not add these items to your bag' });
  }
});

export default router;
