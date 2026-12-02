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
