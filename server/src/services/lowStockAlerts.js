import { pool } from '../db.js';
import { createNotification } from './notifications.js';

/*
  Tell customers when something on their wishlist is nearly sold out (1 to 3 left).
  Run from an external scheduler (see POST /api/products/low-stock-alerts). Each customer is told at most once
  a week per product, tracked through the notifications they already have, so no extra table is needed.
*/
export const LOW_STOCK_MAX = 3;
const MAX_PER_RUN = 500;

export async function runLowStockSweep() {
  const { rows } = await pool.query(
    `SELECT w.user_id, p.id AS product_id, p.name, p.stock
     FROM wishlist_items w
     JOIN products p ON p.id = w.product_id
     WHERE p.stock BETWEEN 1 AND $1
       AND NOT EXISTS (
         SELECT 1 FROM notifications n
         WHERE n.user_id = w.user_id AND n.type = 'low_stock' AND n.link = '/product/' || p.id
           AND n.created_at > NOW() - INTERVAL '7 days'
       )
     ORDER BY p.stock ASC, w.user_id
     LIMIT $2`,
    [LOW_STOCK_MAX, MAX_PER_RUN]
  );
  for (const r of rows) {
    await createNotification(r.user_id, {
      type: 'low_stock',
      title: `Only ${r.stock} left: ${r.name}`,
      body: 'It is on your wishlist and almost gone.',
      link: `/product/${r.product_id}`
    });
  }
  return rows.length;
}
