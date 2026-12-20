import { Router } from 'express';
import { pool } from '../db.js';
import { auth, admin } from '../middleware/auth.js';
import { describeOffer, isOfferVisible } from '../services/couponOffers.js';
import { meetsTier, isTierKey, TIERS, tierRank } from '../services/club.js';
import { deliveredSpend, optionalUserId } from '../services/clubSpend.js';

const router = Router();

/*
  Shared validation logic.
  Returns { ok, discount, message, coupon } given a code + subtotal.
  Does NOT mutate the database — callers that need to consume a
  coupon (order creation) do that themselves inside a transaction.
*/
// The mobile app sends x-client: offgrid-app on every request. This gates a marketing offer,
// not security, so a header is enough.
const isAppRequest = (req) => String(req.headers['x-client'] || '').toLowerCase() === 'offgrid-app';

let startsAtColumn = null;
async function hasStartsAtColumn() {
  if (startsAtColumn === true) return true;
  try {
    const r = await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'coupons' AND column_name = 'starts_at' LIMIT 1`);
    startsAtColumn = r.rows.length > 0;
  } catch { startsAtColumn = false; }
  return startsAtColumn;
}
const STARTS_AT_MISSING = 'Coupon start dates need the latest database update (20261204_002_coupon_starts_at.sql). Ask your developer to apply it.';

// The admin form sends plain dates (2026-12-31). Indian customers expect "expires on the 31st" to mean
// the end of that day in India, and a start date to mean the start of that day.
function indiaDate(value, edge) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return `${text}T${edge === 'end' ? '23:59:59' : '00:00:00'}+05:30`;
  return Number.isFinite(new Date(text).getTime()) ? text : undefined;
}

let appOnlyColumn = null;
async function hasAppOnlyColumn() {
  if (appOnlyColumn === true) return true;
  try {
    const r = await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'coupons' AND column_name = 'app_only' LIMIT 1`);
    appOnlyColumn = r.rows.length > 0;
  } catch { appOnlyColumn = false; }
  return appOnlyColumn;
}

async function checkCoupon(queryable, rawCode, subtotal, userId = null, viaApp = true) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) return { ok: false, message: 'Enter a coupon code' };

  const { rows } = await queryable.query(
    'SELECT * FROM coupons WHERE code=$1',
    [code]
  );
  const coupon = rows[0];

  if (!coupon) return { ok: false, message: 'Invalid coupon code' };
  if (!coupon.active) return { ok: false, message: 'This coupon is no longer active' };
  if (coupon.starts_at && new Date(coupon.starts_at) > new Date()) {
    const when = new Date(coupon.starts_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
    return { ok: false, message: `This offer starts on ${when}` };
  }
  if (coupon.app_only && !viaApp) return { ok: false, message: 'This offer is available only when you order in The Off Grid app' };
  if (coupon.expires_at && new Date(coupon.expires_at) < new Date()) {
    return { ok: false, message: 'This coupon has expired' };
  }
  if (coupon.usage_limit != null && coupon.used_count >= coupon.usage_limit) {
    return { ok: false, message: 'This coupon has reached its usage limit' };
  }
  if (coupon.first_order_only) {
    if (!userId) return { ok: false, message: 'Sign in to use this first-order offer' };
    const prior = await queryable.query(
      `SELECT 1 FROM orders WHERE user_id = $1 AND status <> 'cancelled' LIMIT 1`,
      [userId]
    );
    if (prior.rows.length) return { ok: false, message: 'This offer is only for your first order' };
  }
  if (coupon.min_tier) {
    const label = (TIERS[tierRank(coupon.min_tier)] || TIERS[0]).name;
    if (!userId) return { ok: false, message: `Sign in to use this ${label} member coupon` };
    if (!meetsTier(await deliveredSpend(queryable, userId), coupon.min_tier)) {
      return { ok: false, message: `This coupon is for ${label} members and above` };
    }
  }
  if (userId) {
    const perUser = await queryable.query(
      'SELECT COUNT(*)::int AS count FROM coupon_redemptions WHERE coupon_id = $1 AND user_id = $2',
      [coupon.id, userId]
    );
    if (perUser.rows[0].count >= (coupon.max_uses_per_user || 1)) {
      return { ok: false, message: "You've already used this coupon" };
    }
  }
  if (subtotal < coupon.min_order) {
    return {
      ok: false,
      message: `Add ₹${coupon.min_order - subtotal} more to use this coupon`
    };
  }

  let discount =
    coupon.type === 'flat'
      ? coupon.value
      : Math.round((subtotal * coupon.value) / 100);

  if (coupon.max_discount != null) {
    discount = Math.min(discount, coupon.max_discount);
  }
  discount = Math.max(0, Math.min(discount, subtotal));

  return { ok: true, discount, coupon };
}

/*
  CUSTOMER — VALIDATE A COUPON AT CHECKOUT
  Does not require login (guest carts can preview a discount),
  but the actual redemption is re-verified on order creation.
*/
router.post('/validate', async (req, res) => {
  const { code, subtotal = 0 } = req.body;
  const result = await checkCoupon(pool, code, Number(subtotal) || 0, optionalUserId(req), isAppRequest(req));
  if (!result.ok) return res.status(400).json({ message: result.message });
  res.json({
    code: result.coupon.code,
    type: result.coupon.type,
    value: result.coupon.value,
    discount: result.discount
  });
});

/*
  CUSTOMER — OFFERS THE ADMIN CHOSE TO SHOW
  Coupons are secret by default (influencer or one-off codes). Only ones marked
  "show to customers" are listed here.
*/
router.get('/public', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM coupons WHERE is_public = TRUE AND active = TRUE ORDER BY created_at DESC LIMIT 10');
    res.json(
      rows.filter((c) => isOfferVisible(c) && (!c.app_only || isAppRequest(req))).map((c) => ({
        code: c.code,
        description: describeOffer(c),
        app_only: Boolean(c.app_only),
        min_tier: c.min_tier || null,
        min_order: Number(c.min_order) || 0
      }))
    );
  } catch (e) {
    console.error('PUBLIC COUPONS ERROR:', e.message);
    res.status(500).json({ message: 'Could not load offers' });
  }
});

/*
  ADMIN — LIST ALL COUPONS
*/
router.get('/', auth, admin, async (req, res) => {
  const { rows } = await pool.query(
    'SELECT * FROM coupons ORDER BY created_at DESC'
  );
  res.json(rows);
});

/*
  ADMIN — CREATE A COUPON
*/
router.post('/', auth, admin, async (req, res) => {
  const {
    code,
    type = 'percent',
    value,
    min_order = 0,
    max_discount = null,
    usage_limit = null,
    expires_at = null,
    is_public = false,
    min_tier = null,
    app_only = false,
    starts_at = null
  } = req.body;
  if (min_tier && !isTierKey(min_tier)) return res.status(400).json({ message: 'Unknown member tier' });
  if (app_only === true && !(await hasAppOnlyColumn())) {
    return res.status(503).json({ message: 'App-only offers need the latest database update (20261202_001_coupon_app_only.sql). Ask your developer to apply it.' });
  }

  const startsAtValue = indiaDate(starts_at, 'start');
  const expiresAtValue = indiaDate(expires_at, 'end');
  if (startsAtValue === undefined || expiresAtValue === undefined) return res.status(400).json({ message: 'Enter valid dates' });
  if (startsAtValue && !(await hasStartsAtColumn())) return res.status(503).json({ message: STARTS_AT_MISSING });
  if (startsAtValue && expiresAtValue && new Date(startsAtValue) >= new Date(expiresAtValue)) {
    return res.status(400).json({ message: 'The start date must be before the expiry date' });
  }

  if (!code || !value) {
    return res.status(400).json({ message: 'Code and value are required' });
  }
  if (!['percent', 'flat'].includes(type)) {
    return res.status(400).json({ message: 'Type must be percent or flat' });
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO coupons(code, type, value, min_order, max_discount, usage_limit, expires_at, is_public, min_tier)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [
        String(code).trim().toUpperCase(),
        type,
        value,
        min_order,
        max_discount,
        usage_limit,
        expiresAtValue,
        is_public === true,
        min_tier || null
      ]
    );
    if (app_only === true || startsAtValue) {
      const sets = [];
      const params = [rows[0].id];
      if (app_only === true) sets.push('app_only = TRUE');
      if (startsAtValue) { params.push(startsAtValue); sets.push(`starts_at = $${params.length}::timestamptz`); }
      const upd = await pool.query(`UPDATE coupons SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params);
      return res.status(201).json(upd.rows[0]);
    }
    res.status(201).json(rows[0]);
  } catch (e) {
    if (e.code === '23505') {
      return res.status(409).json({ message: 'A coupon with this code already exists' });
    }
    console.error('COUPON CREATE ERROR:', e.message);
    res.status(400).json({ message: 'Could not create coupon' });
  }
});

/*
  ADMIN — UPDATE A COUPON (e.g. toggle active, change value)
*/
router.patch('/:id', auth, admin, async (req, res) => {
  const allowed = [
    'code', 'type', 'value', 'min_order',
    'max_discount', 'usage_limit', 'active', 'expires_at', 'is_public', 'min_tier'
  ];
  if (req.body.min_tier && !isTierKey(req.body.min_tier)) return res.status(400).json({ message: 'Unknown member tier' });
  if (req.body.app_only !== undefined) {
    if (!(await hasAppOnlyColumn())) {
      return res.status(503).json({ message: 'App-only offers need the latest database update (20261202_001_coupon_app_only.sql). Ask your developer to apply it.' });
    }
    allowed.push('app_only');
  }
  if (req.body.starts_at !== undefined) {
    if (!(await hasStartsAtColumn())) return res.status(503).json({ message: STARTS_AT_MISSING });
    allowed.push('starts_at');
  }
  for (const key of ['starts_at', 'expires_at']) {
    if (req.body[key] !== undefined) {
      const v = indiaDate(req.body[key], key === 'expires_at' ? 'end' : 'start');
      if (v === undefined) return res.status(400).json({ message: 'Enter valid dates' });
      req.body[key] = v;
    }
  }
  const entries = Object.entries(req.body).filter(([k]) => allowed.includes(k));
  if (!entries.length) return res.status(400).json({ message: 'Nothing to update' });

  if (entries.some(([k]) => k === 'code')) {
    entries.forEach((e) => {
      if (e[0] === 'code') e[1] = String(e[1]).trim().toUpperCase();
    });
  }

  const vals = entries.map(([, v]) => v);
  vals.push(req.params.id);
  const set = entries.map(([k], i) => `${k}=$${i + 1}`).join(',');

  const { rows } = await pool.query(
    `UPDATE coupons SET ${set} WHERE id=$${vals.length} RETURNING *`,
    vals
  );
  if (!rows.length) return res.status(404).json({ message: 'Coupon not found' });
  res.json(rows[0]);
});

/*
  ADMIN — DELETE A COUPON
*/
router.delete('/:id', auth, admin, async (req, res) => {
  await pool.query('DELETE FROM coupons WHERE id=$1', [req.params.id]);
  res.status(204).end();
});

export { checkCoupon, isAppRequest };
export default router;
