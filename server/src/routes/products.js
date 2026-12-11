import { Router } from 'express';
import { pool } from '../db.js';
import { auth, admin } from '../middleware/auth.js';
import { notifyRestock } from './variants.js';
import { fuzzyMatches } from '../services/fuzzy.js';
import { sendEmail, priceDropEmail } from '../services/email.js';
import { createNotification } from '../services/notifications.js';
import { logAdminAction } from '../services/auditLog.js';
import { runLowStockSweep } from '../services/lowStockAlerts.js';

const router = Router();

/*
  GET /api/products
  Lists products with optional filters — this endpoint powers the shop
  grid, search, and category/color/fit filters on the storefront.
  Query params (all optional): category, gender, color, fit, q (search),
  sort (price_asc | price_high | name | newest), min, max.
*/
import { hasLaunchColumn } from '../services/drops.js';
import { hasSpinColumn, cleanSpinImages, MIN_SPIN_FRAMES, MAX_SPIN_FRAMES, hasModelColumn, cleanModelUrl } from '../services/spin.js';
import { earlyAccessInfo, isTierKey } from '../services/club.js';
import { deliveredSpend, optionalUserId } from '../services/clubSpend.js';

// Adds early_access / early_access_locked / early_access_tier so the app can show a lock.
async function annotateEarlyAccess(rows, req) {
  if (!rows.some((r) => r.early_access_until)) return;
  const spend = await deliveredSpend(pool, optionalUserId(req));
  for (const r of rows) {
    const info = earlyAccessInfo(r, spend);
    r.early_access = info.active;
    r.early_access_locked = info.locked;
    r.early_access_tier = info.active ? info.tier : null;
  }
}

// A whole number inside [min, max], or null.
function cleanInt(value, min, max) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

router.get('/', async (req, res) => {
  try {
    const { category, gender, color, fit, q, sort, min, max } = req.query;
    const where = [];
    const values = [];

    if (category && category.toUpperCase() !== 'ALL') {
      values.push(category);
      where.push(`LOWER(category) = LOWER($${values.length})`);
    }
    if (gender && gender.toUpperCase() !== 'ALL') {
      values.push(gender);
      where.push(`LOWER(gender) = LOWER($${values.length})`);
    }
    if (color) {
      values.push(color);
      where.push(`LOWER(color) = LOWER($${values.length})`);
    }
    if (fit) {
      values.push(fit);
      where.push(`LOWER(fit) = LOWER($${values.length})`);
    }
    if (q) {
      const term = String(q).slice(0, 80);
      const pattern = `%${term}%`;
      // Typo tolerance: if nothing matches as typed, look for close spellings ("hodie" -> hoodies).
      const exact = await pool.query(
        `SELECT 1 FROM products WHERE name ILIKE $1 OR description ILIKE $1 OR category ILIKE $1 LIMIT 1`, [pattern]);
      if (exact.rows.length) {
        values.push(pattern);
        where.push(`(name ILIKE $${values.length} OR description ILIKE $${values.length} OR category ILIKE $${values.length})`);
      } else {
        const all = await pool.query(`SELECT id, name, category, color, fit, gender, material FROM products`);
        const ids = all.rows
          .filter((p) => fuzzyMatches([p.name, p.category, p.color, p.fit, p.gender, p.material].filter(Boolean).join(' '), term))
          .map((p) => p.id);
        values.push(ids);
        where.push(`id = ANY($${values.length}::int[])`);
      }
    }
    if (min) {
      values.push(Number(min));
      where.push(`price >= $${values.length}`);
    }
    if (max) {
      values.push(Number(max));
      where.push(`price <= $${values.length}`);
    }

    let orderBy = 'created_at DESC';
    if (sort === 'price_asc') orderBy = 'price ASC';
    else if (sort === 'price_high') orderBy = 'price DESC';
    else if (sort === 'name') orderBy = 'name ASC';
    else if (sort === 'newest') orderBy = 'created_at DESC';

    /*
      PAGINATION (opt-in, backward compatible)
      Passing ?page=1&limit=24 returns {items,total,page,pages}
      instead of a bare array. No page param -> unchanged behaviour
      (full array), which is what the current storefront relies on
      for its client-side filtering. Wire this up on the frontend
      once the catalogue is large enough that shipping every product
      up front stops making sense — the API is ready for it now.
    */
    const page = req.query.page ? Math.max(1, Number(req.query.page)) : null;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 24));

    if (page) {
      const countSql = `SELECT COUNT(*)::int AS total FROM products p ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
      const countResult = await pool.query(countSql, values);
      const total = countResult.rows[0].total;

      const pagedValues = [...values, limit, (page - 1) * limit];
      const sql = `
        SELECT p.*,
          COALESCE(
            (SELECT json_agg(v ORDER BY v.size, v.color) FROM product_variants v WHERE v.product_id = p.id),
            '[]'
          ) AS variants
        FROM products p
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY ${orderBy}
        LIMIT $${pagedValues.length - 1} OFFSET $${pagedValues.length}
      `;
      const { rows } = await pool.query(sql, pagedValues);
      await annotateEarlyAccess(rows, req);
      return res.json({ items: rows, total, page, pages: Math.ceil(total / limit) });
    }

    const sql = `
      SELECT p.*,
        COALESCE(
          (SELECT json_agg(v ORDER BY v.size, v.color) FROM product_variants v WHERE v.product_id = p.id),
          '[]'
        ) AS variants
      FROM products p
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY ${orderBy}
    `;
    const { rows } = await pool.query(sql, values);
    await annotateEarlyAccess(rows, req);
    res.json(rows);
  } catch (e) {
    console.error('GET /products failed:', e);
    res.status(500).json({ message: 'Unable to load products' });
  }
});

// GET /api/products/:id — single product detail. Accepts either a
// numeric id or a slug (e.g. /products/oversized-black-tee-14), so the
// same endpoint serves both /product/:id and the pretty /product/:id/:slug
// frontend route.
router.get('/:id', async (req, res) => {
  try {
    const isNumeric = /^\d+$/.test(req.params.id);
    const { rows } = await pool.query(
      `SELECT p.*,
        COALESCE(
          (SELECT json_agg(v ORDER BY v.size, v.color) FROM product_variants v WHERE v.product_id = p.id),
          '[]'
        ) AS variants
       FROM products p WHERE ${isNumeric ? 'p.id = $1' : 'p.slug = $1'}`,
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ message: 'Product not found' });
    await annotateEarlyAccess(rows, req);
    // Approved customer photos (moderated in admin), newest first.
    const photos = await pool.query(
      `SELECT ph.url, r.rating FROM review_photos ph JOIN reviews r ON r.id = ph.review_id
        WHERE ph.status = 'approved' AND r.product_id = $1 AND COALESCE(r.hidden, FALSE) = FALSE
        ORDER BY ph.id DESC LIMIT 12`,
      [rows[0].id]
    );
    rows[0].customer_photos = photos.rows;
    // Social proof: units sold in the last 7 days. Only exposed when it is a believable number (5+),
    // so the app never shows a weak "1 bought" claim.
    try {
      const sold = await pool.query(
        `SELECT COALESCE(SUM(oi.quantity), 0)::int AS n
           FROM order_items oi JOIN orders o ON o.id = oi.order_id
          WHERE oi.product_id = $1 AND o.status <> 'cancelled' AND o.created_at > NOW() - INTERVAL '7 days'`,
        [rows[0].id]
      );
      const n = sold.rows[0]?.n || 0;
      rows[0].bought_recent = n >= 5 ? n : null;
    } catch (_) { rows[0].bought_recent = null; }
    res.json(rows[0]);
  } catch (e) {
    console.error('GET /products/:id failed:', e);
    res.status(500).json({ message: 'Unable to load product' });
  }
});

function slugify(name, id) {
  const base = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
  return id ? `${base}-${id}` : base;
}

// POST /api/products — create (admin only)
router.post('/', auth, admin, async (req, res) => {
  try {
    const {
      name, description = '', category, gender = 'Unisex', size,
      condition = 'New Arrival', price, old_price = null, image,
      images = [], stock = 1, color = null, fit = null, video = null,
      meta_title = null, meta_description = null,
      material = null, care_instructions = null, model_details = null
    } = req.body;

    if (!name || !category || !size || !price || !image) {
      return res.status(400).json({ message: 'name, category, size, price and image are required' });
    }

    if (!Number.isFinite(Number(price)) || Number(price) <= 0) {
      return res.status(400).json({ message: 'Price must be a number greater than 0' });
    }
    if (old_price && (!Number.isFinite(Number(old_price)) || Number(old_price) < 0)) {
      return res.status(400).json({ message: 'Old price must be a valid number' });
    }
    if (!Number.isInteger(Number(stock)) || Number(stock) < 0) {
      return res.status(400).json({ message: 'Stock must be a whole number, 0 or more' });
    }

    const { rows } = await pool.query(
      `INSERT INTO products
        (name, description, category, gender, size, condition, price, old_price, image, images, stock, color, fit, video, meta_title, meta_description, material, care_instructions, model_details)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       RETURNING *`,
      [name, description, category, gender, size, condition, Number(price), old_price ? Number(old_price) : null,
        image, Array.isArray(images) ? images : [], Number(stock) || 0, color, fit, video, meta_title, meta_description,
        material, care_instructions, model_details]
    );

    // Slug depends on the new row's id, so it's set right after insert.
    const slug = slugify(name, rows[0].id);
    const withSlug = await pool.query(
      `UPDATE products SET slug = $1, model_height_cm = $3, model_wears_size = $4, fabric_gsm = $5, fabric_composition = $6 WHERE id = $2 RETURNING *`,
      [slug, rows[0].id,
        cleanInt(req.body.model_height_cm, 100, 250),
        String(req.body.model_wears_size ?? '').trim().slice(0, 120) || null,
        cleanInt(req.body.fabric_gsm, 50, 1000),
        String(req.body.fabric_composition ?? '').trim().slice(0, 120) || null]
    );

    res.status(201).json(withSlug.rows[0]);
  } catch (e) {
    console.error('POST /products failed:', e);
    res.status(500).json({ message: 'Unable to create product' });
  }
});

// POST /api/products/bulk — import many products at once (admin only).
// Body: { rows: [...], dryRun?: boolean }. Everything is validated first; if ANY row is invalid
// nothing is written. Products whose name+category already exist are skipped, so re-uploading
// the same sheet is safe.
// External scheduler entry point (same x-cron-secret as the other cron routes): wishlist "only 2 left" alerts.
router.post('/low-stock-alerts', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ message: 'CRON_SECRET is not configured on the server' });
  if (req.headers['x-cron-secret'] !== secret) return res.status(401).json({ message: 'Invalid cron secret' });
  res.json({ alerts_sent: await runLowStockSweep() });
});

router.post('/bulk', auth, admin, async (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : null;
  if (!rows || !rows.length) return res.status(400).json({ message: 'Send a list of products in "rows"' });
  if (rows.length > 200) return res.status(400).json({ message: 'Import at most 200 products at a time' });
  const text = (v, max) => String(v ?? '').trim().slice(0, max);
  const results = [];
  const clean = [];
  const seen = new Set();
  try {
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] || {};
      const errors = [];
      const name = text(r.name, 200), category = text(r.category, 80), size = text(r.size, 80), image = text(r.image, 1000);
      const price = Number(r.price);
      const oldPrice = r.old_price === undefined || r.old_price === null || String(r.old_price).trim() === '' ? null : Number(r.old_price);
      const stock = r.stock === undefined || String(r.stock).trim() === '' ? 1 : Number(r.stock);
      if (!name) errors.push('name is required');
      if (!category) errors.push('category is required');
      if (!size) errors.push('size is required (e.g. S/M/L/XL)');
      if (!Number.isFinite(price) || price <= 0) errors.push('price must be greater than 0');
      if (oldPrice !== null && (!Number.isFinite(oldPrice) || oldPrice < 0)) errors.push('old_price must be a number');
      if (!Number.isInteger(stock) || stock < 0) errors.push('stock must be a whole number, 0 or more');
      if (!/^https?:\/\/\S+$/i.test(image) && !/^\/\S+$/.test(image)) errors.push('image must be a link starting with https://');
      const key = `${name.toLowerCase()}|${category.toLowerCase()}`;
      let status = errors.length ? 'error' : 'ok';
      if (!errors.length) {
        if (seen.has(key)) { status = 'skipped'; errors.push('duplicate of an earlier row in this file'); }
        else {
          seen.add(key);
          const exists = await pool.query('SELECT 1 FROM products WHERE LOWER(name) = LOWER($1) AND LOWER(category) = LOWER($2) LIMIT 1', [name, category]);
          if (exists.rows.length) { status = 'skipped'; errors.push('already in your catalogue'); }
        }
      }
      results.push({ row: i + 1, name, status, errors });
      if (status === 'ok') {
        clean.push([name, text(r.description, 4000), category, text(r.gender, 40) || 'Unisex', size, text(r.condition, 40) || 'New Arrival',
          price, oldPrice, image, [], stock, text(r.color, 60) || null, text(r.fit, 60) || null, null, null, null,
          text(r.material, 200) || null, text(r.care_instructions, 400) || null, null]);
      }
    }
    const hasErrors = results.some((x) => x.status === 'error');
    if (req.body.dryRun || hasErrors || !clean.length) {
      return res.status(hasErrors ? 400 : 200).json({
        imported: 0, dryRun: !!req.body.dryRun, results,
        message: hasErrors ? 'Fix the highlighted rows and try again. Nothing was imported.' : (clean.length ? 'Looks good.' : 'Nothing new to import.')
      });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const v of clean) {
        const ins = await client.query(
          `INSERT INTO products
            (name, description, category, gender, size, condition, price, old_price, image, images, stock, color, fit, video, meta_title, meta_description, material, care_instructions, model_details)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`, v);
        await client.query('UPDATE products SET slug = $1 WHERE id = $2', [slugify(v[0], ins.rows[0].id), ins.rows[0].id]);
      }
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch {}
      throw e;
    } finally {
      client.release();
    }
    res.status(201).json({ imported: clean.length, results, message: `Imported ${clean.length} product${clean.length === 1 ? '' : 's'}.` });
  } catch (e) {
    console.error('POST /products/bulk failed:', e);
    res.status(500).json({ message: 'Import failed; nothing was saved.' });
  }
});

// PATCH /api/products/:id — update (admin only)
router.patch('/:id', auth, admin, async (req, res) => {
  try {
    const fields = ['model_height_cm', 'model_wears_size', 'fabric_gsm', 'fabric_composition', 'early_access_until', 'early_access_tier', 'launch_at', 'spin_images', 'model_url', 'name', 'description', 'category', 'gender', 'size', 'condition', 'price', 'old_price', 'image', 'images', 'stock', 'color', 'fit', 'video', 'meta_title', 'meta_description', 'slug', 'material', 'care_instructions', 'model_details', 'size_chart'];
    const sets = [];
    const values = [];

    const before = await pool.query('SELECT stock, price FROM products WHERE id = $1', [req.params.id]);
    const wasOut = before.rows.length && Number(before.rows[0].stock) === 0;
    const priceBefore = before.rows.length ? Number(before.rows[0].price) : null;

    if (req.body.model_url !== undefined) {
      if (!(await hasModelColumn())) {
        return res.status(503).json({ message: '3D models need the latest database update (20261205_001_product_model.sql). Ask your developer to apply it.' });
      }
      const cleanedModel = cleanModelUrl(req.body.model_url);
      if (cleanedModel === undefined) {
        return res.status(400).json({ message: 'A 3D model must be one https link to a .glb or .gltf file.' });
      }
      req.body.model_url = cleanedModel;
    }
    if (req.body.spin_images !== undefined) {
      if (!(await hasSpinColumn())) {
        return res.status(503).json({ message: '360° views need the latest database update (20261204_004_product_spin.sql). Ask your developer to apply it.' });
      }
      const cleaned = cleanSpinImages(req.body.spin_images);
      if (cleaned === undefined) {
        return res.status(400).json({ message: `A 360° view needs ${MIN_SPIN_FRAMES} to ${MAX_SPIN_FRAMES} https image links, in rotation order.` });
      }
      req.body.spin_images = cleaned;
    }
    if (req.body.launch_at !== undefined) {
      if (!(await hasLaunchColumn())) {
        return res.status(503).json({ message: 'Scheduled drops need the latest database update (20261204_001_product_launch.sql). Ask your developer to apply it.' });
      }
      if (req.body.launch_at === '') req.body.launch_at = null;
      if (req.body.launch_at !== null && !Number.isFinite(new Date(req.body.launch_at).getTime())) {
        return res.status(400).json({ message: 'Launch time must be a valid date and time' });
      }
    }
    if (req.body.early_access_tier && !isTierKey(req.body.early_access_tier)) {
      return res.status(400).json({ message: 'Unknown member tier' });
    }
    if (req.body.price !== undefined && (!Number.isFinite(Number(req.body.price)) || Number(req.body.price) <= 0)) {
      return res.status(400).json({ message: 'Price must be a number greater than 0' });
    }
    if (req.body.old_price != null && req.body.old_price !== '' && (!Number.isFinite(Number(req.body.old_price)) || Number(req.body.old_price) < 0)) {
      return res.status(400).json({ message: 'Old price must be a valid number' });
    }
    // For products with size/colour variants the variant rows ARE the stock. Writing an aggregate
    // number from a stale edit form would desync it (and can overwrite stock sold in the meantime).
    let skipStock = false;
    if (req.body.stock !== undefined) {
      if (!Number.isInteger(Number(req.body.stock)) || Number(req.body.stock) < 0) {
        return res.status(400).json({ message: 'Stock must be a whole number, 0 or more' });
      }
      const hasVariants = await pool.query('SELECT 1 FROM product_variants WHERE product_id = $1 LIMIT 1', [req.params.id]);
      skipStock = hasVariants.rows.length > 0;
    }
    for (const field of fields) {
      if (field === 'stock' && skipStock) continue;
      if (req.body[field] !== undefined) {
        let value = req.body[field];
        if (['model_height_cm', 'fabric_gsm'].includes(field)) value = cleanInt(value, field === 'fabric_gsm' ? 50 : 100, field === 'fabric_gsm' ? 1000 : 250);
        if (['model_wears_size', 'fabric_composition'].includes(field)) value = String(value ?? '').trim().slice(0, 120) || null;
        if (field === 'images') value = Array.isArray(value) ? value : [];
        if (field === 'spin_images') value = value === null ? null : JSON.stringify(value);
        if (field === 'size_chart') value = value === null ? null : JSON.stringify(Array.isArray(value) ? value : []);
        values.push(value);
        sets.push(`${field} = $${values.length}`);
      }
    }

    if (!sets.length) return res.status(400).json({ message: 'No fields to update' });

    values.push(req.params.id);
    const { rows } = await pool.query(
      `UPDATE products SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`,
      values
    );

    if (!rows.length) return res.status(404).json({ message: 'Product not found' });

    // Product came back in stock — notify anyone on the waitlist (fire and forget)
    if (wasOut && Number(rows[0].stock) > 0) {
      notifyRestock(rows[0].id, null, { wishlist: true }).catch((e) => console.error('restock notify failed:', e.message));
    }

    // Price dropped — notify wishlisters whose saved price was higher (fire and forget)
    const newPrice = Number(rows[0].price);
    if (priceBefore !== null && newPrice < priceBefore) {
      notifyPriceDrop(rows[0], priceBefore).catch((e) => console.error('price drop notify failed:', e.message));
    }

    if (priceBefore !== null && newPrice !== priceBefore) {
      logAdminAction(req, {
        action: 'product_price_changed', entity: 'product', entityId: rows[0].id,
        oldValue: { price: priceBefore }, newValue: { price: newPrice }
      });
    }

    res.json(rows[0]);
  } catch (e) {
    console.error('PATCH /products/:id failed:', e);
    res.status(500).json({ message: 'Unable to update product' });
  }
});

// DELETE /api/products/:id — remove (admin only)
router.delete('/:id', auth, admin, async (req, res) => {
  try {
    const before = await pool.query('SELECT * FROM products WHERE id = $1', [req.params.id]);
    const { rows } = await pool.query('DELETE FROM products WHERE id = $1 RETURNING id', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Product not found' });
    logAdminAction(req, { action: 'product_deleted', entity: 'product', entityId: req.params.id, oldValue: before.rows[0] || null });
    res.json({ success: true });
  } catch (e) {
    console.error('DELETE /products/:id failed:', e);
    if (e.code === '23503') {
      return res.status(409).json({ message: 'This product appears in existing orders or carts and cannot be deleted. Set its stock to 0 to hide it from sale instead.' });
    }
    res.status(500).json({ message: 'Unable to delete product' });
  }
});

// POST /api/products/:id/notify — "notify me" waitlist for out-of-stock items
// Now SKU-aware: if the product has variants and the customer specifies a
// size/color, they're only notified when THAT combination restocks —
// not just when any size of the product comes back.
router.post('/:id/notify', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const size = req.body.size ? String(req.body.size).trim() : null;
    const color = req.body.color ? String(req.body.color).trim() : '';
    if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ message: 'Invalid email' });

    const { rows } = await pool.query('SELECT id, name FROM products WHERE id = $1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Product not found' });

    let variantId = null;
    if (size) {
      const v = await pool.query(
        'SELECT id FROM product_variants WHERE product_id = $1 AND size = $2 AND color = $3',
        [req.params.id, size, color]
      );
      variantId = v.rows[0]?.id || null;
    }

    const existing = await pool.query(
      `SELECT id FROM stock_alerts WHERE product_id = $1 AND email = $2
       AND (variant_id = $3 OR ($3::int IS NULL AND variant_id IS NULL))`,
      [req.params.id, email, variantId]
    );
    if (!existing.rows.length) {
      await pool.query(
        'INSERT INTO stock_alerts (product_id, email, variant_id) VALUES ($1,$2,$3)',
        [req.params.id, email, variantId]
      );
    }

    res.json({ success: true });
  } catch (e) {
    console.error('POST /products/:id/notify failed:', e);
    res.status(500).json({ message: 'Unable to save alert' });
  }
});

export default router;

/*
  WISHLIST PRICE-DROP NOTIFICATIONS

  Anyone who wishlisted this product at a higher price gets emailed —
  and their saved price is updated to the new one, so the next drop
  below THAT triggers again (rather than emailing on every future
  price change regardless of direction/size).
*/
async function notifyPriceDrop(product, oldPrice) {
  const { rows: wishlisters } = await pool.query(
    `SELECT w.id, w.last_known_price, u.id AS user_id, u.email
     FROM wishlist_items w
     JOIN users u ON u.id = w.user_id
     WHERE w.product_id = $1 AND w.last_known_price > $2`,
    [product.id, product.price]
  );
  if (!wishlisters.length) return;

  const url = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/product/${product.id}`;

  for (const w of wishlisters) {
    // One failing email must not stop everyone after them from being told.
    try {
      const { subject, html } = priceDropEmail(product.name, w.last_known_price, product.price, url, product.image);
      await pool.query('UPDATE wishlist_items SET last_known_price = $1 WHERE id = $2', [product.price, w.id]);
      createNotification(w.user_id, {
        type: 'price_drop',
        title: `Price drop: ${product.name} is now ₹${product.price}`,
        link: `/product/${product.id}`
      });
      await sendEmail({ to: w.email, subject, html });
    } catch (e) {
      console.error(`price-drop notify failed for wishlist ${w.id}:`, e.message);
    }
  }
}
