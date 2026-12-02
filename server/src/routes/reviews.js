import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { pool } from '../db.js';
import { auth } from '../middleware/auth.js';
import { sanitizeText } from '../utils/sanitize.js';
import { normalizePhotoUrls } from '../services/reviewPhotos.js';

const router = Router();

// Public reads still know who is looking (for "you found this helpful") when a valid token is sent.
function softUser(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  try { return jwt.verify(h.slice(7), process.env.JWT_SECRET); } catch { return null; }
}

const SORTS = {
  newest: 'r.created_at DESC',
  highest: 'r.rating DESC, r.created_at DESC',
  lowest: 'r.rating ASC, r.created_at DESC',
  helpful: 'helpful_count DESC, r.created_at DESC'
};

/*
  GET /api/reviews/:productId
    ?sort=newest|highest|lowest|helpful   (default newest)
    &rating=1..5                          only that star rating
    &photos=1                             only reviews with approved photos
    &verified=1                           only verified purchases
  The summary (count, average, per-star distribution) always covers ALL visible reviews so the filter chips
  can show real totals. helpful_count / viewer_voted need the review_votes table (migration 20261201_003);
  without it they simply read 0 / false.
*/
router.get('/:productId', async (req, res) => {
  const { productId } = req.params;
  const viewer = softUser(req);
  const sort = SORTS[req.query.sort] ? req.query.sort : 'newest';
  const ratingFilter = [1, 2, 3, 4, 5].includes(Number(req.query.rating)) ? Number(req.query.rating) : null;
  const wantPhotos = req.query.photos === '1' || req.query.photos === 'true';
  const wantVerified = req.query.verified === '1' || req.query.verified === 'true';

  const filters = [];
  const params = [productId];
  if (ratingFilter) { params.push(ratingFilter); filters.push(`r.rating = $${params.length}`); }
  if (wantVerified) filters.push('r.verified_purchase = TRUE');
  if (wantPhotos) filters.push(`EXISTS (SELECT 1 FROM review_photos ph WHERE ph.review_id = r.id AND ph.status = 'approved')`);
  const where = ['r.product_id = $1', 'r.hidden = FALSE', ...filters].join(' AND ');

  const base = `SELECT r.id, r.rating, r.comment, r.created_at, r.verified_purchase, r.fit_feedback, u.name AS user_name`;
  const from = `FROM reviews r JOIN users u ON u.id = r.user_id WHERE ${where}`;
  let rows;
  try {
    params.push(viewer?.id || 0);
    const v = params.length;
    ({ rows } = await pool.query(
      `${base},
         (SELECT COUNT(*)::int FROM review_votes rv WHERE rv.review_id = r.id) AS helpful_count,
         EXISTS (SELECT 1 FROM review_votes rv WHERE rv.review_id = r.id AND rv.user_id = $${v}) AS viewer_voted
       ${from} ORDER BY ${SORTS[sort]}`, params));
  } catch (e) {
    if (e.code !== '42P01') throw e;
    params.pop();
    ({ rows } = await pool.query(`${base}, 0 AS helpful_count, FALSE AS viewer_voted ${from} ORDER BY ${SORTS[sort === 'helpful' ? 'newest' : sort]}`, params));
  }

  // Only photos an admin approved are public.
  const photoRows = rows.length
    ? (await pool.query(`SELECT review_id, url FROM review_photos WHERE status = 'approved' AND review_id = ANY($1::int[]) ORDER BY id`, [rows.map((x) => x.id)])).rows
    : [];
  for (const row of rows) row.photos = photoRows.filter((p) => p.review_id === row.id).map((p) => p.url);

  const all = (await pool.query(
    `SELECT r.rating, r.verified_purchase,
            EXISTS (SELECT 1 FROM review_photos ph WHERE ph.review_id = r.id AND ph.status = 'approved') AS has_photo
     FROM reviews r WHERE r.product_id = $1 AND r.hidden = FALSE`, [productId])).rows;
  const count = all.length;
  const average = count ? all.reduce((sum, r) => sum + r.rating, 0) / count : 0;
  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const r of all) distribution[r.rating] = (distribution[r.rating] || 0) + 1;

  res.json({
    reviews: rows,
    summary: {
      count,
      average: Math.round(average * 10) / 10,
      distribution,
      with_photos: all.filter((r) => r.has_photo).length,
      verified: all.filter((r) => r.verified_purchase).length,
      shown: rows.length
    }
  });
});

// POST /api/reviews/:reviewId/helpful — toggle "helpful" (not on your own review)
router.post('/:reviewId/helpful', auth, async (req, res) => {
  const rid = Number(req.params.reviewId);
  if (!Number.isInteger(rid) || rid <= 0) return res.status(400).json({ message: 'Invalid review' });
  try {
    const r = await pool.query('SELECT id, user_id FROM reviews WHERE id = $1 AND hidden = FALSE', [rid]);
    if (!r.rows.length) return res.status(404).json({ message: 'Review not found' });
    if (r.rows[0].user_id === req.user.id) return res.status(400).json({ message: 'You cannot vote on your own review.' });
    const del = await pool.query('DELETE FROM review_votes WHERE review_id = $1 AND user_id = $2', [rid, req.user.id]);
    let voted = false;
    if (!del.rowCount) {
      await pool.query('INSERT INTO review_votes (review_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [rid, req.user.id]);
      voted = true;
    }
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM review_votes WHERE review_id = $1', [rid]);
    res.json({ voted, helpful_count: rows[0].n });
  } catch (e) {
    if (e.code === '42P01') return res.status(503).json({ message: 'Review voting is not available yet' });
    console.error('REVIEW VOTE FAILED:', e.message);
    res.status(500).json({ message: 'Could not save your vote' });
  }
});

// POST a review — one per user per product. Editing re-submits (upsert).
const REVIEW_POINTS = 25; // ₹25 of loyalty value for the first review of each purchased product
router.post('/:productId', auth, async (req, res) => {
  const { productId } = req.params;
  const { rating, comment = '', fit_feedback = null } = req.body;

  const ratingNum = Number(rating);

  if (!Number.isInteger(ratingNum) || ratingNum < 1 || ratingNum > 5) {
    return res.status(400).json({ message: 'Rating must be between 1 and 5' });
  }

  if (!/^\d+$/.test(String(productId)) || Number(productId) <= 0) return res.status(400).json({ message: 'Invalid product' });

  const photoResult = normalizePhotoUrls(req.body.photos);
  if (photoResult.error) return res.status(400).json({ message: photoResult.error });

  const cleanComment = sanitizeText(comment, 1000);
  const normalizedFit = fit_feedback == null || String(fit_feedback).trim() === '' ? null : String(fit_feedback).trim().toLowerCase().replace(/[_-]+/g, ' ');
  const allowedFits = new Set(['true to size', 'runs small', 'runs large']);
  if (normalizedFit !== null && !allowedFits.has(normalizedFit)) {
    return res.status(400).json({ message: 'Fit feedback must be true to size, runs small, or runs large' });
  }

  const purchase = await pool.query(
    `SELECT 1
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     WHERE oi.product_id = $1
       AND o.user_id = $2
       AND o.status = 'delivered'
     LIMIT 1`,
    [productId, req.user.id]
  );

  const verifiedPurchase = purchase.rows.length > 0;

  const { rows } = await pool.query(
    `INSERT INTO reviews (product_id, user_id, rating, comment, verified_purchase, fit_feedback)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (product_id, user_id)
     DO UPDATE SET rating = EXCLUDED.rating, comment = EXCLUDED.comment, verified_purchase = EXCLUDED.verified_purchase, fit_feedback = EXCLUDED.fit_feedback, created_at = NOW()
     RETURNING id, rating, comment, verified_purchase, fit_feedback, created_at`,
    [productId, req.user.id, ratingNum, cleanComment, verifiedPurchase, normalizedFit]
  );

  // New photos always start as "pending"; sending photos replaces the earlier ones.
  if (!photoResult.skip) {
    await pool.query('DELETE FROM review_photos WHERE review_id = $1', [rows[0].id]);
    for (const url of photoResult.urls) {
      await pool.query(`INSERT INTO review_photos (review_id, url, status) VALUES ($1, $2, 'pending')`, [rows[0].id, url]);
    }
  }

  // Thank verified buyers with points, once per product (the ledger entry is the record).
  let pointsAwarded = 0;
  if (verifiedPurchase) {
    const reason = `review_${Number(productId)}`;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${req.user.id}:${reason}`]);
      const done = await client.query('SELECT 1 FROM points_ledger WHERE user_id = $1 AND reason = $2 LIMIT 1', [req.user.id, reason]);
      if (!done.rows.length) {
        await client.query('UPDATE users SET loyalty_points = loyalty_points + $1 WHERE id = $2', [REVIEW_POINTS, req.user.id]);
        await client.query(`INSERT INTO points_ledger (user_id, delta, reason) VALUES ($1, $2, $3)`, [req.user.id, REVIEW_POINTS, reason]);
        pointsAwarded = REVIEW_POINTS;
      }
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch {}
      console.error('review points failed:', e.message);
    } finally {
      client.release();
    }
  }

  res.status(201).json({
    ...rows[0],
    points_awarded: pointsAwarded,
    photos_pending: photoResult.skip ? 0 : photoResult.urls.length,
    user_name: req.user.name || 'You'
  });
});

export default router;
