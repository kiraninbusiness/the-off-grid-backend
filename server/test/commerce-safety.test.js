import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { MAX_CART_QUANTITY, isValidCartItem, normalizeMergeItems } from '../src/services/cartValidation.js';
import { verifyRazorpayWebhookSignature, webhookEventId } from '../src/services/webhookSecurity.js';

test('cart quantity validation enforces the shared maximum and safe integers', () => {
  assert.equal(MAX_CART_QUANTITY, 10);
  assert.equal(isValidCartItem(1, 1), true);
  assert.equal(isValidCartItem(1, 10), true);
  assert.equal(isValidCartItem(1, 11), false);
  assert.equal(isValidCartItem(1, 0), false);
  assert.equal(isValidCartItem(1, 1.5), false);
  assert.equal(isValidCartItem(0, 1), false);
  assert.equal(isValidCartItem(1, 1, 'x'.repeat(81), ''), false);
});

test('guest cart merge combines duplicate SKUs without exceeding the limit', () => {
  const merged = normalizeMergeItems([
    { id: 12, qty: 6, selectedSize: 'M', selectedColor: 'Black' },
    { id: 12, qty: 6, selectedSize: 'M', selectedColor: 'Black' },
    { id: 12, qty: 2, selectedSize: 'L', selectedColor: 'Black' }
  ]);
  assert.deepEqual(merged, [
    { id: 12, qty: 10, selectedSize: 'M', selectedColor: 'Black' },
    { id: 12, qty: 2, selectedSize: 'L', selectedColor: 'Black' }
  ]);
});

test('guest cart merge rejects malformed payloads and quantities', () => {
  assert.throws(() => normalizeMergeItems(null), error => error.status === 400);
  assert.throws(() => normalizeMergeItems([{ id: 1, qty: 11 }]), error => error.status === 400);
  assert.throws(() => normalizeMergeItems([{ id: -1, qty: 1 }]), error => error.status === 400);
});

test('Razorpay webhook signature accepts only the exact signed body', () => {
  const secret = 'test-webhook-secret';
  const body = Buffer.from(JSON.stringify({ event: 'payment.captured', id: 'evt_test' }));
  const signature = crypto.createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyRazorpayWebhookSignature(body, signature, secret), true);
  assert.equal(verifyRazorpayWebhookSignature(body, signature, 'wrong-secret'), false);
  assert.equal(verifyRazorpayWebhookSignature(Buffer.from('tampered'), signature, secret), false);
  assert.equal(verifyRazorpayWebhookSignature(body, 'not-a-signature', secret), false);
  assert.equal(verifyRazorpayWebhookSignature(body, signature, ''), false);
});

test('webhook event IDs are stable for retries and respect provider IDs', () => {
  const body = Buffer.from('same payload');
  assert.equal(webhookEventId(body, ' evt_123 '), 'evt_123');
  assert.equal(webhookEventId(body, null), crypto.createHash('sha256').update(body).digest('hex'));
  assert.equal(webhookEventId(body, 'x'.repeat(300)).length, 255);
});

test('cart merge and quantity safeguards remain wired into API and reviewed migration', () => {
  const cartRoute = readFileSync(new URL('../src/routes/cart.js', import.meta.url), 'utf8');
  const db = readFileSync(new URL('../src/db.js', import.meta.url), 'utf8');
  const migration = readFileSync(new URL('../migrations/20261102_001_add_missing_backend_schema.sql', import.meta.url), 'utf8');
  assert.match(cartRoute, /normalizeMergeItems\(req\.body\?\.items\)/);
  assert.match(cartRoute, /cart_merge_requests/);
  assert.match(cartRoute, /ON CONFLICT \(user_id, request_id\) DO NOTHING/);
  assert.match(cartRoute, /mode === 'increment'/);
  // Cap on the resulting quantity (both max-per-line and available stock) for increment and set modes.
  assert.match(cartRoute, /END <= \$8(::int)?\s+AND CASE WHEN \$6(::text)? = 'increment'[\s\S]*?END <= \$7/);
  assert.match(cartRoute, /WHERE \$3(::int)? <= \$8/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.cart_merge_requests/);
  assert.doesNotMatch(db, /CREATE TABLE|ALTER TABLE|DELETE FROM|UPDATE public\./i);
});

test('push token registration and durable webhook retry tracking are in reviewed migration', () => {
  const notifications = readFileSync(new URL('../src/routes/notifications.js', import.meta.url), 'utf8');
  const webhook = readFileSync(new URL('../src/routes/webhooks.js', import.meta.url), 'utf8');
  const db = readFileSync(new URL('../src/db.js', import.meta.url), 'utf8');
  const migration = readFileSync(new URL('../migrations/20261102_001_add_missing_backend_schema.sql', import.meta.url), 'utf8');
  assert.match(notifications, /router\.post\('\/push-token'/);
  assert.match(notifications, /INSERT INTO user_push_tokens/);
  assert.match(webhook, /verifyRazorpayWebhookSignature/);
  assert.match(webhook, /status = 'processed'/);
  assert.match(webhook, /status = 'failed'/);
  assert.match(webhook, /res\.status\(500\)/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.user_push_tokens/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.razorpay_webhook_events/);
  assert.doesNotMatch(db, /CREATE TABLE|ALTER TABLE|DELETE FROM|UPDATE public\./i);
});
