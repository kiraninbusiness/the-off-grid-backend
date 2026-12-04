import { Router } from 'express';
import { pool } from '../db.js';
import { auth } from '../middleware/auth.js';
import { hasLaunchColumn, DROP_NOT_LIVE_MESSAGE } from '../services/drops.js';
import { hasAbandonedFlag } from '../services/cartSchema.js';
import { MAX_CART_QUANTITY, isValidCartItem, normalizeMergeItems } from '../services/cartValidation.js';

const router = Router();
router.use(auth);

async function cartWithProducts(userId) {
  const { rows } = await pool.query(
    `SELECT ci.id, ci.product_id, ci.quantity, ci.selected_size, ci.selected_color, ci.updated_at,
            p.name, p.price, p.image,
            COALESCE((
              SELECT v.stock FROM product_variants v
              WHERE v.product_id = p.id
                AND LOWER(COALESCE(v.size, '')) = LOWER(COALESCE(ci.selected_size, ''))
                AND LOWER(COALESCE(v.color, '')) = LOWER(COALESCE(ci.selected_color, ''))
              LIMIT 1
            ), p.stock) AS stock,
            p.category
     FROM cart_items ci
     JOIN products p ON p.id = ci.product_id
     WHERE ci.user_id = $1
     ORDER BY ci.updated_at DESC`,
    [userId]
  );
  return rows;
}

router.get('/', async (req, res) => {
  res.json(await cartWithProducts(req.user.id));
});

// mode=increment is used only by Add to Bag; the default mode sets an exact quantity.
router.put('/item', async (req, res) => {
  const productId = Number(req.body?.product_id);
  const quantity = Number(req.body?.quantity ?? 1);
  const mode = req.body?.mode === 'increment' ? 'increment' : 'set';
  const selected_size = String(req.body?.selected_size || '').trim();
  const selected_color = String(req.body?.selected_color || '').trim();

  if (!isValidCartItem(productId, quantity, selected_size, selected_color)) {
    return res.status(400).json({ message: `Choose a valid product and quantity between 1 and ${MAX_CART_QUANTITY}.` });
  }
  const product = await pool.query('SELECT id, stock FROM products WHERE id = $1', [productId]);
  if (!product.rows.length) return res.status(404).json({ message: 'Product not found.' });
  if (await hasLaunchColumn()) {
    const live = await pool.query('SELECT (launch_at IS NOT NULL AND launch_at > NOW()) AS upcoming FROM products WHERE id = $1', [productId]);
    if (live.rows[0]?.upcoming) return res.status(409).json({ message: DROP_NOT_LIVE_MESSAGE });
  }

  // Enforce the exact SKU's inventory in the cart API, not just at checkout.
  // Products without configured SKUs continue to use the product-level stock.
  const [variant, variantCount] = await Promise.all([
    pool.query(
      `SELECT stock FROM product_variants
       WHERE product_id = $1
         AND LOWER(COALESCE(size, '')) = LOWER($2)
         AND LOWER(COALESCE(color, '')) = LOWER($3)
       LIMIT 1`,
      [productId, selected_size, selected_color]
    ),
    pool.query('SELECT EXISTS(SELECT 1 FROM product_variants WHERE product_id = $1) AS has_variants', [productId])
  ]);
  if (variantCount.rows[0].has_variants && !variant.rows.length) {
    return res.status(409).json({ message: 'Choose an available size and colour for this product.' });
  }
  const availableStock = Math.max(0, Number(variant.rows[0]?.stock ?? product.rows[0].stock ?? 0));
  if (availableStock < 1 || (mode === 'set' && quantity > availableStock)) {
    return res.status(409).json({ message: availableStock < 1 ? 'This size and colour are out of stock.' : `Only ${availableStock} available for this size and colour.` });
  }

  const flag = await hasAbandonedFlag();
  const { rows } = await pool.query(
    `INSERT INTO cart_items (user_id, product_id, quantity, selected_size, selected_color, updated_at${flag ? ', abandoned_email_sent' : ''})
     SELECT $1::int,$2::int,$3::int,$4::text,$5::text,NOW()${flag ? ',FALSE' : ''}
     WHERE $3::int <= $8::int
     ON CONFLICT (user_id, product_id, selected_size, selected_color)
     DO UPDATE SET
       quantity = CASE WHEN $6::text = 'increment'
         THEN cart_items.quantity + EXCLUDED.quantity
         ELSE EXCLUDED.quantity
       END,
       updated_at = NOW()${flag ? ', abandoned_email_sent = FALSE' : ''}
     WHERE CASE WHEN $6::text = 'increment'
       THEN cart_items.quantity + EXCLUDED.quantity
       ELSE EXCLUDED.quantity
     END <= $8::int
       AND CASE WHEN $6::text = 'increment'
         THEN cart_items.quantity + EXCLUDED.quantity
         ELSE EXCLUDED.quantity
       END <= $7::int
     RETURNING *`,
    [req.user.id, productId, quantity, selected_size, selected_color, mode, MAX_CART_QUANTITY, availableStock]
  );
  if (!rows.length) {
    return res.status(409).json({ message: `Only ${availableStock} available for this size and colour.` });
  }
  res.status(200).json(rows[0]);
});

router.delete('/item/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ message: 'Invalid cart item.' });
  const result = await pool.query(
    'DELETE FROM cart_items WHERE id = $1 AND user_id = $2 RETURNING id',
    [id, req.user.id]
  );
  if (!result.rows.length) return res.status(404).json({ message: 'Cart item not found' });
  res.status(204).end();
});

router.delete('/', async (req, res) => {
  await pool.query('DELETE FROM cart_items WHERE user_id = $1', [req.user.id]);
  res.status(204).end();
});

// Guest-cart merge is atomic and idempotent. A retry with the same request_id never adds quantities twice.
router.post('/merge', async (req, res) => {
  let items;
  try {
    items = normalizeMergeItems(req.body?.items);
  } catch (e) {
    return res.status(e.status || 400).json({ message: e.message });
  }
  const requestId = String(req.body?.request_id || '').trim();
  if (!requestId || requestId.length > 128) return res.status(400).json({ message: 'A valid cart migration request ID is required.' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const marker = await client.query(
      `INSERT INTO cart_merge_requests (user_id, request_id)
       VALUES ($1,$2) ON CONFLICT (user_id, request_id) DO NOTHING RETURNING request_id`,
      [req.user.id, requestId]
    );
    if (!marker.rows.length) {
      await client.query('COMMIT');
      return res.json(await cartWithProducts(req.user.id));
    }

    const ids = [...new Set(items.map(x => x.id))];
    if (ids.length) {
      const found = await client.query('SELECT id FROM products WHERE id = ANY($1::int[])', [ids]);
      if (found.rows.length !== ids.length) {
        const err = new Error('One or more products in the guest bag no longer exist.');
        err.status = 400;
        throw err;
      }
    }

    const mergeFlag = await hasAbandonedFlag();
    for (const item of items) {
      await client.query(
        `INSERT INTO cart_items (user_id, product_id, quantity, selected_size, selected_color, updated_at${mergeFlag ? ', abandoned_email_sent' : ''})
         VALUES ($1,$2,$3,$4,$5,NOW()${mergeFlag ? ',FALSE' : ''})
         ON CONFLICT (user_id, product_id, selected_size, selected_color)
         DO UPDATE SET quantity = LEAST(cart_items.quantity + EXCLUDED.quantity, $6),
                       updated_at = NOW()${mergeFlag ? ', abandoned_email_sent = FALSE' : ''}`,
        [req.user.id, item.id, item.qty, item.selectedSize, item.selectedColor, MAX_CART_QUANTITY]
      );
    }
    await client.query('COMMIT');
    res.json(await cartWithProducts(req.user.id));
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.status === 400) return res.status(400).json({ message: e.message });
    throw e;
  } finally {
    client.release();
  }
});

// --- WISHLIST ---
router.get('/wishlist', async (req, res) => {
  const { rows } = await pool.query(
    'SELECT product_id FROM wishlist_items WHERE user_id = $1 ORDER BY created_at DESC',
    [req.user.id]
  );
  res.json(rows.map((r) => r.product_id));
});

router.put('/wishlist/:productId', async (req, res) => {
  const productId = Number(req.params.productId);
  if (!Number.isSafeInteger(productId) || productId < 1) return res.status(400).json({ message: 'Invalid product.' });
  const product = await pool.query('SELECT price FROM products WHERE id = $1', [productId]);
  if (!product.rows.length) return res.status(404).json({ message: 'Product not found.' });
  await pool.query(
    `INSERT INTO wishlist_items (user_id, product_id, last_known_price) VALUES ($1,$2,$3)
     ON CONFLICT (user_id, product_id) DO NOTHING`,
    [req.user.id, productId, product.rows[0].price]
  );
  res.status(201).json({ success: true });
});

router.delete('/wishlist/:productId', async (req, res) => {
  const productId = Number(req.params.productId);
  if (!Number.isSafeInteger(productId) || productId < 1) return res.status(400).json({ message: 'Invalid product.' });
  await pool.query('DELETE FROM wishlist_items WHERE user_id = $1 AND product_id = $2', [req.user.id, productId]);
  res.status(204).end();
});

router.post('/wishlist/merge', async (req, res) => {
  if (!Array.isArray(req.body?.ids)) return res.status(400).json({ message: 'Wishlist IDs must be a list.' });
  const ids = [...new Set(req.body.ids.map(Number))];
  if (ids.some(id => !Number.isSafeInteger(id) || id < 1)) return res.status(400).json({ message: 'Invalid wishlist product.' });
  for (const id of ids) {
    const product = await pool.query('SELECT price FROM products WHERE id = $1', [id]);
    if (!product.rows.length) continue;
    await pool.query(
      `INSERT INTO wishlist_items (user_id, product_id, last_known_price) VALUES ($1,$2,$3)
       ON CONFLICT (user_id, product_id) DO NOTHING`,
      [req.user.id, id, product.rows[0].price]
    );
  }
  const { rows } = await pool.query('SELECT product_id FROM wishlist_items WHERE user_id = $1', [req.user.id]);
  res.json(rows.map((r) => r.product_id));
});

export default router;
