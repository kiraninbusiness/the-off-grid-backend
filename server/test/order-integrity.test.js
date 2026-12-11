import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const orders = readFileSync(new URL('../src/routes/orders.js', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('order creation guards against duplicate submissions per customer', () => {
  assert.match(orders, /pg_advisory_xact_lock/);
  assert.match(orders, /duplicate: true/);
});

test('unpaid online orders are released by a sweep that restores stock', () => {
  assert.match(orders, /export async function expireStaleOnlineOrders/);
  assert.match(orders, /FOR UPDATE SKIP LOCKED/);
  assert.match(orders, /router\.post\('\/expire-stale'/);
  assert.match(server, /startStaleOrderScheduler\(\)/);
});

test('online orders cannot have quantity changed or items removed after the charge is fixed', () => {
  assert.match(orders, /Quantity cannot be changed on an online-payment order/);
  assert.match(orders, /Items cannot be removed from an online-payment order/);
});

test('returns: overlapping requests, double restock and bad exchange sizes are blocked', () => {
  const r = readFileSync(new URL('../src/routes/returns.js', import.meta.url), 'utf8');
  assert.match(r, /\$3::int IS NULL OR order_item_id IS NULL OR order_item_id = \$3/);
  assert.match(r, /alreadyRestocked/);
  assert.match(r, /is not an available size for this product/);
  assert.match(r, /REFUND MONEY MOVED BUT DB UPDATE FAILED/);
});

test('auth: 2FA pre-token is not a session, admin role is re-checked, Google cannot sign into admin', () => {
  const m = readFileSync(new URL('../src/middleware/auth.js', import.meta.url), 'utf8');
  const a = readFileSync(new URL('../src/routes/auth.js', import.meta.url), 'utf8');
  assert.match(m, /payload\.stage/);
  assert.match(m, /SELECT role FROM users WHERE id/);
  assert.match(a, /email_verified !== true/);
  assert.match(a, /user\.role !== 'customer'/);
});

test('admin product edits validate price/stock, protect variant stock and explain blocked deletes', () => {
  const p = readFileSync(new URL('../src/routes/products.js', import.meta.url), 'utf8');
  assert.match(p, /Price must be a number greater than 0/);
  assert.match(p, /skipStock/);
  assert.match(p, /e\.code === '23503'/);
});

test('verified buyers earn review points once per product', () => {
  const r = readFileSync(new URL('../src/routes/reviews.js', import.meta.url), 'utf8');
  assert.match(r, /REVIEW_POINTS/);
  assert.match(r, /review_\$\{Number\(productId\)\}/);
  assert.match(r, /pg_advisory_xact_lock/);
});

test('bulk product import validates everything before writing, in one transaction', () => {
  const p = readFileSync(new URL('../src/routes/products.js', import.meta.url), 'utf8');
  assert.match(p, /router\.post\('\/bulk', auth, admin/);
  assert.match(p, /Nothing was imported/);
  assert.match(p, /already in your catalogue/);
});

test('COD orders confirm the delivery phone by SMS code unless disabled or SMS is not configured', () => {
  const o = readFileSync(new URL('../src/routes/orders.js', import.meta.url), 'utf8');
  assert.match(o, /codConfirmationRequired/);
  assert.match(o, /router\.post\('\/cod-otp\/request', auth, otpLimiter/);
  assert.match(o, /status\(428\)/);
  assert.match(o, /if \(mode === 'off' \|\| !otpConfigured\(\)\) return false/);
});

test('app-only coupons are enforced on validate and order creation, and hidden from web offer lists', () => {
  const c = readFileSync(new URL('../src/routes/coupons.js', import.meta.url), 'utf8');
  const o = readFileSync(new URL('../src/routes/orders.js', import.meta.url), 'utf8');
  assert.match(c, /coupon\.app_only && !viaApp/);
  assert.match(c, /!c\.app_only \|\| isAppRequest\(req\)/);
  assert.match(o, /isAppRequest\(req\)/);
});

test('app-config route exposes version gates from env', () => {
  const src = readFileSync(new URL('../src/routes/appConfig.js', import.meta.url), 'utf8');
  for (const k of ['APP_MIN_VERSION', 'APP_LATEST_VERSION', 'APP_STORE_URL_ANDROID', 'APP_STORE_URL_IOS']) assert.ok(src.includes(k), k);
  assert.match(server, /app\.use\('\/api\/app-config',\s*appConfig\)/);
});

test('legacy app builds are not blocked by COD OTP unless opted in', () => {
  assert.match(orders, /COD_OTP_LEGACY_APPS/);
  assert.match(orders, /codConfirmationRequired\(req\.user\.id,\s*req\)/);
});

test('async route errors reach the error handler instead of crashing the API', () => {
  const safe = readFileSync(new URL('../src/asyncSafe.js', import.meta.url), 'utf8');
  assert.match(safe, /out\.catch\(next\)/);
  assert.match(server, /import '\.\/asyncSafe\.js'/);
});

test('add to bag does not depend on the optional abandoned_email_sent column', () => {
  const cart = readFileSync(new URL('../src/routes/cart.js', import.meta.url), 'utf8');
  assert.match(cart, /hasAbandonedFlag\(\)/);
  assert.doesNotMatch(cart, /updated_at, abandoned_email_sent\)/);
});

test('product detail exposes bought_recent only for believable volumes', () => {
  const src = readFileSync(new URL('../src/routes/products.js', import.meta.url), 'utf8');
  assert.match(src, /bought_recent = n >= 5 \? n : null/);
});

test('referred friend also receives a one-time welcome reward', () => {
  const src = readFileSync(new URL('../src/routes/orders.js', import.meta.url), 'utf8');
  assert.match(src, /FRIEND_BONUS = 50/);
  assert.match(src, /'referral_welcome'/);
  // same guard as the referrer bonus: only inside the !bonusAlreadyGiven block
  assert.ok(src.indexOf("'referral_welcome'") > src.indexOf('if (referredBy && !bonusAlreadyGiven)'));
});

test('scheduled drops are enforced server-side and reminders are claimed once', () => {
  const cart = readFileSync(new URL('../src/routes/cart.js', import.meta.url), 'utf8');
  const orders = readFileSync(new URL('../src/routes/orders.js', import.meta.url), 'utf8');
  const drops = readFileSync(new URL('../src/services/drops.js', import.meta.url), 'utf8');
  assert.match(cart, /DROP_NOT_LIVE_MESSAGE/);
  assert.match(orders, /isUpcoming\(p\)/);
  assert.match(drops, /notified_at IS NULL RETURNING 1/);
  assert.match(server, /app\.use\('\/api\/drops',\s*drops\)/);
});

test('coupon start dates are enforced at validation and hidden from public offers', () => {
  const coupons = readFileSync(new URL('../src/routes/coupons.js', import.meta.url), 'utf8');
  const offers = readFileSync(new URL('../src/services/couponOffers.js', import.meta.url), 'utf8');
  assert.match(coupons, /This offer starts on/);
  assert.match(coupons, /hasStartsAtColumn\(\)/);
  assert.match(offers, /c\.starts_at && new Date\(c\.starts_at\) > now/);
});

test('staff roles: limited permissions, DB re-check, admin-only role management', () => {
  const mw = readFileSync(new URL('../src/middleware/auth.js', import.meta.url), 'utf8');
  const orders = readFileSync(new URL('../src/routes/orders.js', import.meta.url), 'utf8');
  const adminRoutes = readFileSync(new URL('../src/routes/admin.js', import.meta.url), 'utf8');
  const coupons = readFileSync(new URL('../src/routes/coupons.js', import.meta.url), 'utf8');
  assert.match(mw, /export function staff\(permission\)/);
  assert.match(mw, /SELECT role FROM users WHERE id=\$1/);
  // staff cannot cancel orders or change payment status
  assert.match(orders, /staff\('orders:fulfil'\)/);
  assert.match(orders, /payment_status != null \|\| !\['processing', 'shipped', 'out_for_delivery', 'delivered'\]/);
  // refunds, coupons and role management stay admin-only
  assert.doesNotMatch(coupons, /staff\(/);
  assert.match(adminRoutes, /router\.use\(auth, admin\)/);
  assert.match(adminRoutes, /router\.post\('\/staff'/);
});

test('WhatsApp updates are opt-in, off without credentials, and never block order updates', async () => {
  const wa = readFileSync(new URL('../src/services/whatsapp.js', import.meta.url), 'utf8');
  const orders = readFileSync(new URL('../src/routes/orders.js', import.meta.url), 'utf8');
  assert.match(wa, /whatsapp_updates/);
  assert.match(wa, /!whatsappConfigured\(\)/);
  assert.match(orders, /sendOrderWhatsApp\(updatedOrder, status\);/);
  // the sender must never throw into the order flow
  assert.match(wa, /catch \(e\) \{\s*console\.error\('WhatsApp send error:'/);
});

test('360 spin sets are validated: 8-72 https frames, else cleared or rejected', async () => {
  const src = readFileSync(new URL('../src/services/spin.js', import.meta.url), 'utf8');
  // run the pure validator without a database by stripping the db import
  const pure = src.replace(/import \{ pool \} from '..\/db.js';/, 'const pool = null;');
  const mod = await import('data:text/javascript;base64,' + Buffer.from(pure).toString('base64'));
  const frames = (n, p = 'https') => Array.from({ length: n }, (_, i) => `${p}://cdn.example.com/f${i}.jpg`);
  assert.equal(mod.cleanSpinImages(null), null);
  assert.equal(mod.cleanSpinImages([]), null);
  assert.equal(mod.cleanSpinImages(frames(3)), undefined);
  assert.equal(mod.cleanSpinImages(frames(73)), undefined);
  assert.equal(mod.cleanSpinImages(frames(8, 'http')), undefined);
  assert.equal(mod.cleanSpinImages(frames(24)).length, 24);
});

test('3D model links must be https .glb/.gltf files, else cleared or rejected', async () => {
  const src = readFileSync(new URL('../src/services/spin.js', import.meta.url), 'utf8');
  const pure = src.replace(/import \{ pool \} from '..\/db.js';/, 'const pool = null;');
  const mod = await import('data:text/javascript;base64,' + Buffer.from(pure).toString('base64'));
  assert.equal(mod.cleanModelUrl(null), null);
  assert.equal(mod.cleanModelUrl('  '), null);
  assert.equal(mod.cleanModelUrl('http://cdn.example.com/a.glb'), undefined);
  assert.equal(mod.cleanModelUrl('https://cdn.example.com/a.png'), undefined);
  assert.equal(mod.cleanModelUrl('javascript:alert(1)'), undefined);
  assert.equal(mod.cleanModelUrl('not a url'), undefined);
  assert.equal(mod.cleanModelUrl('https://cdn.example.com/models/tee.GLB'), 'https://cdn.example.com/models/tee.GLB');
});

test('referral codes are accepted when joining by phone code or Google, and bad codes are ignored', () => {
  const src = readFileSync(new URL('../src/routes/auth.js', import.meta.url), 'utf8');
  assert.match(src, /async function referrerIdFor\(code\)/);
  assert.match(src, /\^\[A-Z0-9\]\{4,12\}\$/);
  assert.match(src, /INSERT INTO users \(name, email, password_hash, referral_code, phone, referred_by\)/);
  assert.match(src, /INSERT INTO users \(name, email, password_hash, referral_code, google_id, referred_by\)/);
});

test('admin gets a 30-day sales series and a staff-only packing endpoint', () => {
  const admin = readFileSync(new URL('../src/routes/admin.js', import.meta.url), 'utf8');
  assert.match(admin, /generate_series\(CURRENT_DATE - 29, CURRENT_DATE/);
  assert.match(admin, /daily: daily\.rows/);
  const orders = readFileSync(new URL('../src/routes/orders.js', import.meta.url), 'utf8');
  assert.match(orders, /router\.get\('\/:id\/packing', auth, staff\('orders:read'\)/);
});

test('internal order notes live in their own staff-only table; coupon report is admin-only', () => {
  const admin = readFileSync(new URL('../src/routes/admin.js', import.meta.url), 'utf8');
  assert.match(orders, /router\.get\('\/:id\/notes', auth, staff\('orders:read'\)/);
  assert.match(orders, /router\.post\('\/:id\/notes', auth, staff\('orders:fulfil'\)/);
  assert.match(orders, /INSERT INTO order_notes/);
  assert.doesNotMatch(orders, /ALTER TABLE orders/);
  assert.match(admin, /router\.get\('\/coupon-report'/);
});

test('admin can delete a customer only with email confirmation, never staff or self, and it is logged', () => {
  const admin = readFileSync(new URL('../src/routes/admin.js', import.meta.url), 'utf8');
  assert.match(admin, /router\.delete\('\/customers\/:id'/);
  assert.match(admin, /confirm_email/);
  assert.match(admin, /u\.role !== 'customer'/);
  assert.match(admin, /UPDATE orders SET user_id = NULL/);
  assert.match(admin, /action: 'customer_deleted'/);
});

test('cancellation WhatsApp message: template exists and is sent for admin and customer cancels', () => {
  const wa = readFileSync(new URL('../src/services/whatsapp.js', import.meta.url), 'utf8');
  assert.match(wa, /cancelled: \(\) => process\.env\.WHATSAPP_TEMPLATE_CANCELLED \|\| 'order_cancelled'/);
  assert.match(orders, /sendOrderWhatsApp\(updatedResult\.rows\[0\], 'cancelled'\)/);
  assert.match(orders, /\['processing', 'shipped', 'out_for_delivery', 'delivered', 'cancelled'\]\.includes\(status\)/);
});

test('admin orders: summary computed in SQL before /:id, paging and filters on the list, deleted-customer orders stay visible', () => {
  assert.ok(orders.indexOf("router.get('/summary'") > 0 && orders.indexOf("router.get('/summary'") < orders.indexOf("router.get('/:id', auth"));
  assert.match(orders, /router\.get\('\/summary', auth, staff\('orders:read'\)/);
  assert.match(orders, /LEFT JOIN users u\s+ON u\.id = o\.user_id/);
  assert.match(orders, /req\.query\.limit !== undefined/);
  assert.match(orders, /Math\.min\(Math\.max\(parseInt\(req\.query\.limit, 10\) \|\| 50, 1\), 5000\)/);
});

test('wishlist low-stock alerts: cron-secret route, once a week per product, no new table', () => {
  const products = readFileSync(new URL('../src/routes/products.js', import.meta.url), 'utf8');
  const svc = readFileSync(new URL('../src/services/lowStockAlerts.js', import.meta.url), 'utf8');
  assert.match(products, /router\.post\('\/low-stock-alerts'/);
  assert.match(products, /x-cron-secret/);
  assert.match(svc, /INTERVAL '7 days'/);
  assert.match(svc, /type: 'low_stock'/);
  assert.doesNotMatch(svc, /CREATE TABLE|ALTER TABLE/);
});

test('sales report: admin-only, whitelisted day ranges, cancelled orders excluded', () => {
  const admin = readFileSync(new URL('../src/routes/admin.js', import.meta.url), 'utf8');
  assert.match(admin, /router\.get\('\/sales-report'/);
  assert.match(admin, /\[7, 30, 90, 365\]\.includes/);
  assert.match(admin, /o\.status <> 'cancelled'\s*\n\s*WHERE o\.created_at >=/);
});

test('invoice email: sent once on the first move to delivered, no tax breakdown, escaped', () => {
  const email = readFileSync(new URL('../src/services/email.js', import.meta.url), 'utf8');
  assert.match(email, /export function invoiceEmail/);
  assert.match(email, /escapeHtml\(i\.name\)/);
  assert.doesNotMatch(email.slice(email.indexOf('export function invoiceEmail'), email.indexOf('export function backInStockEmail')), /GST|CGST|SGST/);
  assert.match(orders, /status === 'delivered' && previousStatus !== 'delivered'/);
  assert.match(orders, /previousStatus = existingOrder\.status/);
});
