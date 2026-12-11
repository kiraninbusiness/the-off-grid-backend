import { sendOrderWhatsApp, hasWhatsappColumn, whatsappConfigured } from '../services/whatsapp.js';
import { isUpcoming } from '../services/drops.js';
import { normalizeShipment } from '../services/shipment.js';
import { Router } from 'express';
import Razorpay from 'razorpay';
import crypto from 'crypto';
import { pool } from '../db.js';
import { auth, admin, staff } from '../middleware/auth.js';
import { checkCoupon, isAppRequest } from './coupons.js';
import { sendEmail, orderConfirmationEmail, orderStatusEmail, invoiceEmail } from '../services/email.js';
import { logStockMovement } from './variants.js';
import { createNotification } from '../services/notifications.js';
import { pointsForOrder, earlyAccessInfo } from '../services/club.js';
import { deliveredSpend } from '../services/clubSpend.js';
import { packagingFee, cleanGiftMessage } from '../services/premium.js';
import { tierFor } from '../services/club.js';
import { estimateDelivery } from '../services/deliveryEstimate.js';
import { normalizePhone, generateOtp, hashOtp, otpMatches, otpConfigured, sendOtpSms, OTP_TTL_MS, OTP_MAX_ATTEMPTS } from '../services/otp.js';
import { otpLimiter } from '../middleware/rateLimiters.js';

const router = Router();

// Public pre-check used by the storefront. Uses the same delivery-zone
// estimator as order creation so PDP estimates and order estimates agree.
router.get('/delivery-estimate', (req, res) => {
  const pincode = String(req.query.pincode || '').replace(/\D/g, '');
  const estimate = estimateDelivery(pincode);
  if (!estimate) return res.status(400).json({ message: 'Enter a valid 6-digit Indian pincode.' });
  res.set('Cache-Control', 'no-store');
  return res.json({
    pincode,
    zone: estimate.zone,
    estimated_days: estimate.estimated_days,
    label: estimate.label,
    min_date: estimate.min_date,
    max_date: estimate.max_date,
    note: 'Delivery estimate only. Final serviceability and payment options are confirmed during checkout.'
  });
});


/*
  AWARD LOYALTY POINTS
  1 point per ₹100 spent, based on the amount
  actually paid (after any discount).
  Guarded by points_awarded so it can never
  run twice for the same order.
*/
export async function awardLoyaltyPoints(client, orderId) {

  const orderResult = await client.query(
    `SELECT id, user_id, total
     FROM orders
     WHERE id = $1
       AND points_awarded = FALSE
     FOR UPDATE`,
    [orderId]
  );

  if (!orderResult.rows.length) return;

  const order = orderResult.rows[0];
  // Members on higher tiers earn bonus points. Tier is based on spend from earlier settled orders.
  // Use the same delivered-order lifetime spend as the Club tier screen.
  // This keeps tier multipliers consistent across the app and checkout.
  const spendBefore = await deliveredSpend(client, order.user_id);
  const split = pointsForOrder(order.total, spendBefore);
  const points = split.base + split.bonus;

  if (points <= 0) {
    await client.query(
      `UPDATE orders SET points_awarded = TRUE WHERE id = $1`,
      [orderId]
    );
    return;
  }

  await client.query(
    `UPDATE users
     SET loyalty_points = loyalty_points + $1
     WHERE id = $2`,
    [points, order.user_id]
  );
  await client.query(
    `INSERT INTO points_ledger (user_id, delta, reason, order_id) VALUES ($1, $2, 'purchase', $3)`,
    [order.user_id, split.base, orderId]
  );
  if (split.bonus > 0) {
    await client.query(
      `INSERT INTO points_ledger (user_id, delta, reason, order_id) VALUES ($1, $2, $3, $4)`,
      [order.user_id, split.bonus, `${split.tier}_bonus`, orderId]
    );
  }

  await client.query(
    `UPDATE orders
     SET points_earned = $1, points_awarded = TRUE
     WHERE id = $2`,
    [points, orderId]
  );


  /*
    REFERRAL BONUS
    The first time a referred user's order earns
    them points, their referrer gets a one-time
    ₹100 (100 point) bonus. Guarded by
    referral_bonus_given so it can only ever fire
    once per referred user.
  */
  const referredUser = await client.query(
    `SELECT referred_by, referral_bonus_given
     FROM users
     WHERE id = $1
     FOR UPDATE`,
    [order.user_id]
  );

  const referredBy = referredUser.rows[0]?.referred_by;
  const bonusAlreadyGiven =
    referredUser.rows[0]?.referral_bonus_given;

  if (referredBy && !bonusAlreadyGiven) {

    // Lifetime cap — without email/phone verification (a bigger,
    // separate project), the cheapest real mitigation against someone
    // farming referral bonuses via mass fake accounts is simply
    // capping how many times it can pay out for one referrer.
    const MAX_REFERRAL_BONUSES = 20;
    const referralCount = await client.query(
      `SELECT COUNT(*)::int AS count FROM users WHERE referred_by = $1 AND referral_bonus_given = TRUE`,
      [referredBy]
    );

    if (referralCount.rows[0].count < MAX_REFERRAL_BONUSES) {
      const REFERRAL_BONUS = 100;

      await client.query(
        `UPDATE users
         SET loyalty_points = loyalty_points + $1
         WHERE id = $2`,
        [REFERRAL_BONUS, referredBy]
      );
      await client.query(
        `INSERT INTO points_ledger (user_id, delta, reason, order_id) VALUES ($1, $2, 'referral', $3)`,
        [referredBy, REFERRAL_BONUS, orderId]
      );
    }

    // The friend who joined through the code gets a welcome reward too, once, with the same trigger.
    const FRIEND_BONUS = 50;
    await client.query(
      `UPDATE users SET loyalty_points = loyalty_points + $1 WHERE id = $2`,
      [FRIEND_BONUS, order.user_id]
    );
    await client.query(
      `INSERT INTO points_ledger (user_id, delta, reason, order_id) VALUES ($1, $2, 'referral_welcome', $3)`,
      [order.user_id, FRIEND_BONUS, orderId]
    );

    await client.query(
      `UPDATE users
       SET referral_bonus_given = TRUE
       WHERE id = $1`,
      [order.user_id]
    );
  }
}


/*
  CREATE ORDER
*/
router.post('/create', auth, async (req, res) => {
  const {
    items: rawItems = [],
    shipping = {},
    payment_method = 'cod',
    redeem_points = 0,
    coupon_code = '',
    gift_card_code = '',
    gift_wrap = false,
    gift_message = ''
  } = req.body;

  if (!Array.isArray(rawItems)) {
    return res.status(400).json({ message: 'Cart items must be provided as a list.' });
  }

  const items = rawItems;
  if (!['cod', 'online'].includes(payment_method)) {
    return res.status(400).json({
      message: 'Invalid payment method'
    });
  }

  if (!items.length) {
    return res.status(400).json({
      message: 'Cart is empty'
    });
  }

  // Reject malformed or repeated SKU lines before opening a database
  // transaction. Repeated lines could otherwise each pass stock checks
  // independently and reserve more stock than is actually available.
  const seenLines = new Set();
  for (const item of items) {
    const productId = Number(item?.productId);
    const quantity = Number(item?.quantity);
    if (!Number.isSafeInteger(productId) || productId < 1 ||
        !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10) {
      return res.status(400).json({ message: 'Your bag contains an invalid product or quantity (maximum 10 per size/colour). Please review it and try again.' });
    }
    const size = String(item?.selectedSize || '').trim().toLowerCase();
    const color = String(item?.selectedColor || '').trim().toLowerCase();
    const lineKey = JSON.stringify([productId, size, color]);
    if (seenLines.has(lineKey)) {
      return res.status(400).json({ message: 'Your bag contains the same size/colour more than once. Please update your bag and try again.' });
    }
    seenLines.add(lineKey);
  }

  const cleanShipping = {
    name: String(shipping.name || '').trim(),
    phone: String(shipping.phone || '').replace(/\D/g, ''),
    email: String(shipping.email || '').trim().toLowerCase(),
    address: String(shipping.address || '').trim(),
    city: String(shipping.city || '').trim(),
    state: String(shipping.state || '').trim(),
    pincode: String(shipping.pincode || '').replace(/\D/g, '')
  };

  if (!cleanShipping.name || !/^\d{10}$/.test(cleanShipping.phone) || !/^\S+@\S+\.\S+$/.test(cleanShipping.email) || !cleanShipping.address || !cleanShipping.city || !cleanShipping.state || !/^\d{6}$/.test(cleanShipping.pincode)) {
    return res.status(400).json({ message: 'Please provide valid delivery details.' });
  }

  if (payment_method === 'cod' && await codConfirmationRequired(req.user.id, req)) {
    const phone = normalizePhone(cleanShipping.phone);
    const code = String(req.body.codOtp ?? '').trim();
    if (!code) {
      return res.status(428).json({ code: 'cod_otp_required', message: 'Please confirm your phone number to place a Cash on Delivery order.' });
    }
    const key = `cod:${phone}`;
    const row = phone ? (await pool.query('SELECT code_hash, expires_at, attempts FROM otp_codes WHERE phone = $1', [key])).rows[0] : null;
    if (!row || new Date(row.expires_at).getTime() < Date.now() || row.attempts >= OTP_MAX_ATTEMPTS) {
      return res.status(428).json({ code: 'cod_otp_required', message: 'That code has expired. Please request a new one.' });
    }
    if (!otpMatches(phone, code, row.code_hash, process.env.JWT_SECRET)) {
      await pool.query('UPDATE otp_codes SET attempts = attempts + 1 WHERE phone = $1', [key]);
      return res.status(428).json({ code: 'cod_otp_required', message: 'That code is not correct.' });
    }
    await pool.query('DELETE FROM otp_codes WHERE phone = $1', [key]);
  }

  /*
    ONLINE PAYMENT REQUIRES RAZORPAY
  */
  if (
    payment_method === 'online' &&
    (
      !process.env.RAZORPAY_KEY_ID ||
      !process.env.RAZORPAY_KEY_SECRET
    )
  ) {
    return res.status(503).json({
      message:
        'Online payment is currently unavailable. Please choose Cash on Delivery.'
    });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    /*
      DUPLICATE ORDER GUARD
      A double-tap, a retry after a dropped response, or a second tab can
      submit the same bag twice. Serialise per customer, and if an identical
      order (same method, same lines) was placed in the last 2 minutes and is
      still live, hand that order back instead of reserving stock again.
    */
    await client.query('SELECT pg_advisory_xact_lock($1)', [Number(req.user.id)]);
    const wantedSig = items
      .map((i) => `${Number(i.productId)}|${String(i.selectedSize || '').trim().toLowerCase()}|${String(i.selectedColor || '').trim().toLowerCase()}|${Number(i.quantity)}`)
      .sort().join(',');
    const recent = await client.query(
      `SELECT o.*, (
         SELECT string_agg(oi.product_id || '|' || lower(COALESCE(oi.selected_size,'')) || '|' || lower(COALESCE(oi.selected_color,'')) || '|' || oi.quantity, ',')
         FROM order_items oi WHERE oi.order_id = o.id
       ) AS _sig
       FROM orders o
       WHERE o.user_id = $1 AND o.payment_method = $2 AND o.status <> 'cancelled'
         AND o.created_at > NOW() - INTERVAL '2 minutes'
       ORDER BY o.created_at DESC LIMIT 5`,
      [req.user.id, payment_method]
    );
    const dupe = recent.rows.find((r) => r._sig && r._sig.split(',').sort().join(',') === wantedSig && (payment_method === 'cod' || r.razorpay_order_id));
    if (dupe) {
      await client.query('ROLLBACK');
      delete dupe._sig;
      return res.status(200).json({ order: dupe, duplicate: true });
    }

    /*
      GET PRODUCTS AND LOCK THEIR ROWS
      This prevents stock problems when multiple
      customers try to buy the same product.
    */
    const ids = items.map((x) => Number(x.productId));

    const { rows } = await client.query(
      `SELECT *
       FROM products
       WHERE id = ANY($1::int[])
       FOR UPDATE`,
      [ids]
    );

    const byId = Object.fromEntries(
      rows.map((p) => [p.id, p])
    );

    // Scheduled drops cannot be bought before their launch time, whatever the app or website shows.
    for (const p of rows) {
      if (isUpcoming(p)) throw new Error(`"${p.name}" launches soon and can't be ordered yet.`);
    }

    // Early-access drops can only be bought by members of the right tier until the window ends.
    if (rows.some((p) => p.early_access_until)) {
      const memberSpend = await deliveredSpend(client, req.user.id);
      for (const p of rows) {
        const info = earlyAccessInfo(p, memberSpend);
        if (info.locked) {
          throw new Error(`"${p.name}" is in early access for ${info.tier.toUpperCase()} members. It opens to everyone soon.`);
        }
      }
    }

    /*
      SKU-LEVEL VARIANT VALIDATION
      Products with configured variants must be purchased using an exact,
      in-stock size/color SKU. Never silently fall back to aggregate product
      stock when a selected SKU is missing or when a required size is absent.
      Products with no variant rows retain product-level stock compatibility.
    */
    const variantByKey = {};
    const variantProducts = new Set();
    for (const item of items) {
      const productId = Number(item.productId);
      const product = byId[productId];
      if (!product) continue;

      const variantResult = await client.query(
        `SELECT * FROM product_variants
         WHERE product_id = $1
         FOR UPDATE`,
        [productId]
      );
      if (!variantResult.rows.length) continue;

      variantProducts.add(productId);
      const selectedSize = String(item.selectedSize || '').trim();
      const selectedColor = String(item.selectedColor || '').trim();
      if (!selectedSize) {
        throw new Error(`Please select a size for ${product.name}`);
      }

      const variant = variantResult.rows.find((row) =>
        String(row.size || '').trim().toLowerCase() === selectedSize.toLowerCase() &&
        String(row.color || '').trim().toLowerCase() === selectedColor.toLowerCase()
      );
      if (!variant) {
        throw new Error(`The selected size/color is no longer available for ${product.name}. Please update your bag.`);
      }
      variantByKey[`${productId}|${selectedSize}|${selectedColor}`] = variant;
    }

    /*
      COMBO / BUNDLE DEALS
      Auto-applies the single best-value active combo deal (e.g. "any 3
      T-SHIRTS for ₹1999") based on whichever deal the current cart
      qualifies for and saves the customer the most money. Computed
      server-side from the cart contents — never trusts client input.
    */
    let comboDiscount = 0;
    let appliedCombo = null;
    const comboDealsResult = await client.query('SELECT * FROM combo_deals WHERE active = TRUE');

    for (const deal of comboDealsResult.rows) {
      const matchingItems = items.filter((item) => {
        const p = byId[Number(item.productId)];
        return p && String(p.category).toLowerCase() === String(deal.category).toLowerCase();
      });
      const totalQty = matchingItems.reduce((sum, item) => sum + Number(item.quantity), 0);
      const totalValue = matchingItems.reduce((sum, item) => sum + Number(byId[Number(item.productId)].price) * Number(item.quantity), 0);
      const bundleCount = Math.floor(totalQty / Number(deal.quantity));
      if (bundleCount <= 0) continue;

      const avgUnitPrice = totalValue / totalQty;
      const dealDiscount = Math.max(0, bundleCount * (avgUnitPrice * Number(deal.quantity) - Number(deal.bundle_price)));

      if (dealDiscount > comboDiscount) {
        comboDiscount = Math.round(dealDiscount);
        appliedCombo = deal;
      }
    }

    /*
      CALCULATE SUBTOTAL
    */
    let subtotal = 0;

    for (const item of items) {
      const productId = Number(item.productId);
      const quantity = Number(item.quantity);

      const p = byId[productId];

      if (!p) {
        throw new Error(
          `Product ${productId} not found`
        );
      }

      if (
        !Number.isInteger(quantity) ||
        quantity < 1
      ) {
        throw new Error(
          `Invalid quantity for product ${productId}`
        );
      }

      const variantKey = `${productId}|${String(item.selectedSize || '').trim()}|${String(item.selectedColor || '').trim()}`;
      const variant = variantByKey[variantKey];

      if (variantProducts.has(productId) && !variant) {
        throw new Error(`The selected size/color is no longer available for ${p.name}. Please update your bag.`);
      }

      if (variant) {
        if (quantity > Number(variant.stock)) {
          throw new Error(
            `Only ${variant.stock} available for ${p.name} (${variant.size}${variant.color ? ' / ' + variant.color : ''})`
          );
        }
      } else if (quantity > Number(p.stock)) {
        throw new Error(
          `Only ${p.stock} available for ${p.name}`
        );
      }

      subtotal +=
        Number(p.price) * quantity;
    }

    /*
      SHIPPING
      Free above ₹1,499
      Otherwise ₹79
    */
    const shippingCharge =
      subtotal >= 1499 ? 0 : 79;


    /*
      COUPON CODE
      Locked so two simultaneous orders can't both
      squeeze past the same usage_limit.
    */
    let couponRow = null;
    let couponDiscount = 0;
    const normalizedCode =
      String(coupon_code || '').trim().toUpperCase();

    if (normalizedCode) {
      const couponResult = await client.query(
        'SELECT * FROM coupons WHERE code=$1 FOR UPDATE',
        [normalizedCode]
      );
      couponRow = couponResult.rows[0] || null;

      const check = await checkCoupon(
        { query: (...args) => client.query(...args) },
        normalizedCode,
        subtotal,
        req.user.id,
        isAppRequest(req)
      );

      if (!check.ok) {
        throw new Error(check.message);
      }

      couponDiscount = check.discount;
    }


    /*
      LOYALTY POINTS REDEMPTION
      1 point = ₹1. Can't redeem more points
      than the user has, and can't discount
      more than what's left of the subtotal
      after the coupon is applied.
    */
    const userResult = await client.query(
      `SELECT loyalty_points
       FROM users
       WHERE id = $1
       FOR UPDATE`,
      [req.user.id]
    );

    const userPoints =
      Number(userResult.rows[0]?.loyalty_points) || 0;

    const pointsToRedeem = Math.max(
      0,
      Math.min(
        Math.floor(Number(redeem_points) || 0),
        userPoints,
        Math.max(0, subtotal - couponDiscount)
      )
    );

    /*
      GIFT CARD
      Locked so two simultaneous orders can't both spend down the
      same balance past zero. Applied after coupon + points, capped
      to whatever's left of the order total.
    */
    let giftCard = null;
    let giftCardDiscount = 0;
    const normalizedGiftCode = String(gift_card_code || '').trim().toUpperCase();

    if (normalizedGiftCode) {
      const giftResult = await client.query(
        'SELECT * FROM gift_cards WHERE code = $1 FOR UPDATE',
        [normalizedGiftCode]
      );
      giftCard = giftResult.rows[0] || null;

      if (!giftCard || !giftCard.active) {
        throw new Error('Gift card not found or inactive');
      }
      if (giftCard.expires_at && new Date(giftCard.expires_at) < new Date()) {
        throw new Error('Gift card has expired');
      }
      if (Number(giftCard.balance) <= 0) {
        throw new Error('Gift card has no remaining balance');
      }

      const remainingAfterOtherDiscounts = Math.max(0, subtotal - couponDiscount - pointsToRedeem);
      giftCardDiscount = Math.min(Number(giftCard.balance), remainingAfterOtherDiscounts);
    }

    const discount = pointsToRedeem;

    // Premium gift packaging: a flat fee, free for Black members. Charged on the server, never trusted from the app.
    const wrapWanted = gift_wrap === true;
    const wrapFee = wrapWanted ? packagingFee(true, tierFor(await deliveredSpend(client, req.user.id)).key) : 0;
    const wrapMessage = wrapWanted ? cleanGiftMessage(gift_message) : '';

    const total =
      subtotal + shippingCharge + wrapFee - couponDiscount - discount - giftCardDiscount - comboDiscount;

    if (couponRow) {
      await client.query(
        'UPDATE coupons SET used_count = used_count + 1 WHERE id = $1',
        [couponRow.id]
      );
    }

    if (pointsToRedeem > 0) {
      await client.query(
        `UPDATE users
         SET loyalty_points = loyalty_points - $1
         WHERE id = $2`,
        [pointsToRedeem, req.user.id]
      );
      await client.query(
        `INSERT INTO points_ledger (user_id, delta, reason) VALUES ($1, $2, 'redeemed')`,
        [req.user.id, -pointsToRedeem]
      );
    }


    /*
      CREATE DATABASE ORDER
    */
    const order = (
      await client.query(
        `INSERT INTO orders(
          user_id,
          total,
          shipping_name,
          shipping_phone,
          shipping_address,
          shipping_email,
          shipping_city,
          shipping_state,
          shipping_pincode,
          payment_method,
          discount,
          points_redeemed,
          coupon_code,
          coupon_discount,
          gift_card_code,
          gift_card_discount,
          combo_discount,
          gift_wrap,
          gift_message,
          packaging_fee
        )
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
        RETURNING *`,
        [
          req.user.id,
          total,
          cleanShipping.name,
          cleanShipping.phone,
          cleanShipping.address,
          cleanShipping.email,
          cleanShipping.city,
          cleanShipping.state,
          cleanShipping.pincode,
          payment_method,
          discount,
          pointsToRedeem,
          couponRow ? couponRow.code : null,
          couponDiscount,
          giftCard ? giftCard.code : null,
          giftCardDiscount,
          comboDiscount,
          wrapWanted,
          wrapMessage || null,
          wrapFee
        ]
      )
    ).rows[0];

    if (giftCard && giftCardDiscount > 0) {
      await client.query(
        'UPDATE gift_cards SET balance = balance - $1 WHERE id = $2',
        [giftCardDiscount, giftCard.id]
      );
      await client.query(
        'INSERT INTO gift_card_redemptions (gift_card_id, order_id, amount) VALUES ($1,$2,$3)',
        [giftCard.id, order.id, giftCardDiscount]
      );
    }

    if (couponRow) {
      await client.query(
        'INSERT INTO coupon_redemptions (coupon_id, user_id, order_id) VALUES ($1,$2,$3)',
        [couponRow.id, req.user.id, order.id]
      );
    }


    /*
      CREATE ORDER ITEMS
      AND RESERVE STOCK
    */
    for (const item of items) {
      const productId =
        Number(item.productId);

      const quantity =
        Number(item.quantity);

      const p = byId[productId];

      await client.query(
        `INSERT INTO order_items(
          order_id,
          product_id,
          name,
          price,
          quantity,
          selected_size,
          selected_color
        )
        VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [
          order.id,
          p.id,
          p.name,
          p.price,
          quantity,
          item.selectedSize || null,
          item.selectedColor || p.color || null
        ]
      );

      /*
        Reserve stock immediately.

        If online payment is cancelled or fails,
        the stock will be restored by the
        payment-cancel endpoint below.
      */
      const variantKey = `${p.id}|${item.selectedSize || ''}|${item.selectedColor || ''}`;
      const variant = variantByKey[variantKey];

      if (variant) {
        const variantUpdate = await client.query(
          `UPDATE product_variants SET stock = stock - $1 WHERE id = $2 AND stock >= $1`,
          [quantity, variant.id]
        );
        if (variantUpdate.rowCount === 0) {
          throw new Error(`${p.name} (${item.selectedSize || ''}${item.selectedColor ? ' / ' + item.selectedColor : ''}) sold out while placing your order`);
        }
      }

      const productUpdate = await client.query(
        `UPDATE products
         SET stock = stock - $1
         WHERE id = $2 AND stock >= $1`,
        [
          quantity,
          p.id
        ]
      );
      // Defense-in-depth alongside the FOR UPDATE row lock already
      // held on this product earlier in the transaction — if
      // rowCount is 0 here, stock genuinely ran out mid-transaction
      // rather than trusting the earlier check alone.
      if (productUpdate.rowCount === 0) {
        throw new Error(`${p.name} sold out while placing your order`);
      }

      await logStockMovement(client, {
        productId: p.id, variantId: variant?.id || null, change: -quantity,
        reason: 'order_placed', reference: `order #${order.id}`
      });
    }


    /*
      RAZORPAY ORDER
    */
    if (payment_method === 'online') {

      const rzp = new Razorpay({
        key_id:
          process.env.RAZORPAY_KEY_ID,

        key_secret:
          process.env.RAZORPAY_KEY_SECRET
      });

      const rOrder =
        await rzp.orders.create({
          amount:
            Math.round(total * 100),

          currency: 'INR',

          receipt:
            `order_${order.id}`
        });


      await client.query(
        `UPDATE orders
         SET razorpay_order_id = $1
         WHERE id = $2`,
        [
          rOrder.id,
          order.id
        ]
      );

      order.razorpay_order_id =
        rOrder.id;
    }


    await client.query('COMMIT');

    // The checkout box "Send order updates on WhatsApp" is the customer's opt-in (ignored if WhatsApp is not set up).
    if (req.body?.whatsapp_optin === true && whatsappConfigured()) {
      hasWhatsappColumn()
        .then((ok) => ok && pool.query('UPDATE users SET whatsapp_updates = TRUE WHERE id = $1', [req.user.id]))
        .catch((e) => console.error('whatsapp opt-in failed:', e.message));
    }

    // Order confirmation email — fire and forget, never blocks the response
    const emailItems = items.map((item) => ({
      name: byId[Number(item.productId)]?.name || '',
      quantity: Number(item.quantity),
      price: byId[Number(item.productId)]?.price || 0
    }));
    const { subject, html } = orderConfirmationEmail({ ...order, items: emailItems });
    sendEmail({ to: cleanShipping.email, subject, html }).catch((e) => console.error('order email failed:', e.message));

    res.status(201).json({
      order
    });

  } catch (e) {

    await client.query('ROLLBACK');

    console.error(
      'ORDER CREATE ERROR:',
      e.message
    );

    res.status(400).json({
      message:
        e.message ||
        'Could not create order'
    });

  } finally {
    client.release();
  }
});


/*
  CASH-ON-DELIVERY PHONE CONFIRMATION
  COD orders are the ones that get refused at the door. Before a COD order is accepted we confirm the
  delivery phone with a one-time code. COD_OTP env: 'new' (default) = only customers with no earlier
  delivered COD order, 'always' = every COD order, 'off' = never. If SMS is not configured nothing is
  ever blocked.
*/
async function codConfirmationRequired(userId, req) {
  const mode = String(process.env.COD_OTP || 'new').toLowerCase();
  if (mode === 'off' || !otpConfigured()) return false;
  // App builds from before this feature send neither an Origin (browsers do) nor x-client, and cannot
  // show a code box. Let them through until they update; set COD_OTP_LEGACY_APPS=block to end that.
  const legacyApp = !req.headers.origin && !req.headers['x-client'];
  if (legacyApp && String(process.env.COD_OTP_LEGACY_APPS || 'allow').toLowerCase() !== 'block') return false;
  if (mode === 'always') return true;
  const { rows } = await pool.query(
    `SELECT 1 FROM orders WHERE user_id = $1 AND payment_method = 'cod' AND status = 'delivered' LIMIT 1`, [userId]);
  return rows.length === 0;
}

// POST /api/orders/cod-otp/request { phone } — texts a code to the delivery phone.
router.post('/cod-otp/request', auth, otpLimiter, async (req, res) => {
  if (!otpConfigured()) return res.status(503).json({ message: 'Phone confirmation is not available' });
  const phone = normalizePhone(req.body?.phone);
  if (!phone) return res.status(400).json({ message: 'Enter a valid 10-digit Indian mobile number' });
  const key = `cod:${phone}`;
  try {
    const prev = (await pool.query('SELECT last_sent_at, requests_in_hour, window_start FROM otp_codes WHERE phone = $1', [key])).rows[0];
    if (prev) {
      const sinceLast = Date.now() - new Date(prev.last_sent_at).getTime();
      const windowFresh = Date.now() - new Date(prev.window_start).getTime() < 60 * 60 * 1000;
      if (sinceLast < 30 * 1000) return res.status(429).json({ message: 'Please wait 30 seconds before asking for another code.' });
      if (windowFresh && prev.requests_in_hour >= 5) return res.status(429).json({ message: 'Too many codes requested for this number. Try again in an hour.' });
    }
    const code = generateOtp();
    await pool.query(
      `INSERT INTO otp_codes (phone, code_hash, expires_at, attempts, requests_in_hour, window_start, last_sent_at)
       VALUES ($1,$2,$3,0,1,NOW(),NOW())
       ON CONFLICT (phone) DO UPDATE SET
         code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0, last_sent_at = NOW(),
         requests_in_hour = CASE WHEN NOW() - otp_codes.window_start < INTERVAL '1 hour' THEN otp_codes.requests_in_hour + 1 ELSE 1 END,
         window_start = CASE WHEN NOW() - otp_codes.window_start < INTERVAL '1 hour' THEN otp_codes.window_start ELSE NOW() END`,
      [key, hashOtp(phone, code, process.env.JWT_SECRET), new Date(Date.now() + OTP_TTL_MS)]
    );
    await sendOtpSms(phone, code);
    res.json({ ok: true, expires_in: Math.round(OTP_TTL_MS / 1000) });
  } catch (e) {
    console.error('COD OTP REQUEST ERROR:', e.message);
    res.status(502).json({ message: 'Could not send the code. Please try again.' });
  }
});

/*
  STALE UNPAID ONLINE ORDERS
  An online order reserves stock, points, coupon and gift-card balance the
  moment it is created. If the customer closes the app or tab before paying,
  nothing ever calls payment-cancel, so that stock stays locked. This sweep
  releases such orders. A late capture is still safe: the Razorpay webhook
  flags a captured payment on a cancelled order as 'refund_required'.
*/
export async function expireStaleOnlineOrders(minutes = Number(process.env.STALE_ONLINE_ORDER_MINUTES) || 30) {
  const { rows: candidates } = await pool.query(
    `SELECT id FROM orders
     WHERE payment_method = 'online' AND payment_status = 'pending' AND status = 'pending'
       AND razorpay_order_id IS NOT NULL
       AND created_at < NOW() - ($1 || ' minutes')::interval
     ORDER BY created_at LIMIT 100`,
    [String(minutes)]
  );
  let expired = 0;
  for (const { id } of candidates) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT * FROM orders WHERE id = $1 AND payment_method = 'online' AND payment_status = 'pending'
           AND status = 'pending' FOR UPDATE SKIP LOCKED`,
        [id]
      );
      if (!rows[0]) { await client.query('ROLLBACK'); continue; }
      await restoreOrderBenefits(client, rows[0]);
      await client.query(`UPDATE orders SET status = 'cancelled' WHERE id = $1`, [id]);
      await client.query('COMMIT');
      expired += 1;
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch {}
      console.error(`Stale order ${id} expiry failed:`, e.message);
    } finally {
      client.release();
    }
  }
  return expired;
}

export function startStaleOrderScheduler() {
  if (process.env.DISABLE_STALE_ORDER_SWEEP === 'true') return;
  setInterval(() => {
    expireStaleOnlineOrders()
      .then((n) => n && console.log(`Stale-order sweep: released ${n} unpaid online order(s)`))
      .catch((e) => console.error('Stale-order sweep failed:', e.message));
  }, 10 * 60 * 1000);
}

// External scheduler entry point (same x-cron-secret as abandoned-cart cron-send).
router.post('/expire-stale', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ message: 'CRON_SECRET is not configured on the server' });
  if (req.headers['x-cron-secret'] !== secret) return res.status(401).json({ message: 'Invalid cron secret' });
  res.json({ expired: await expireStaleOnlineOrders() });
});


/*
  CUSTOMER — MY ORDERS
*/
router.get('/mine', auth, async (req, res) => {

  const { rows } =
    await pool.query(
      `SELECT *
       FROM orders
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [req.user.id]
    );

  if (!rows.length) {
    return res.json(rows);
  }

  const orderIds = rows.map((o) => o.id);

  const itemsResult = await pool.query(
    `SELECT id, order_id, product_id, name, price, quantity, selected_size, selected_color
     FROM order_items
     WHERE order_id = ANY($1::int[])`,
    [orderIds]
  );

  const itemsByOrder = {};

  for (const item of itemsResult.rows) {
    if (!itemsByOrder[item.order_id]) {
      itemsByOrder[item.order_id] = [];
    }
    itemsByOrder[item.order_id].push(item);
  }

  const withItems = rows.map((order) => {
    // Arrival window for orders still on their way (not delivered, cancelled or returned).
    const open = ['pending', 'processing', 'shipped', 'out_for_delivery'].includes(order.status);
    const shipped = ['shipped', 'out_for_delivery'].includes(order.status) && order.shipped_at;
    const est = open ? estimateDelivery(order.shipping_pincode, shipped ? order.shipped_at : order.created_at, { shipped: !!shipped }) : null;
    return {
      ...order,
      estimated_delivery: est ? { min_date: est.min_date, max_date: est.max_date, label: est.label } : null,
      items: itemsByOrder[order.id] || []
    };
  });

  res.json(withItems);
});


/*
  Restore stock and customer benefits for an unpaid/cancelled order.
  This is deliberately idempotent: callers must hold the order row lock
  and only invoke it while the order is still cancellable.
*/
export async function restoreOrderBenefits(client, order) {
  const itemsResult = await client.query(
    `SELECT product_id, quantity, selected_size, selected_color
     FROM order_items
     WHERE order_id = $1`,
    [order.id]
  );

  for (const item of itemsResult.rows) {
    await client.query(
      `UPDATE products SET stock = stock + $1 WHERE id = $2`,
      [Number(item.quantity), Number(item.product_id)]
    );

    let variantId = null;
    if (item.selected_size) {
      const v = await client.query(
        `UPDATE product_variants
         SET stock = stock + $1
         WHERE product_id = $2 AND size = $3 AND color = $4
         RETURNING id`,
        [Number(item.quantity), Number(item.product_id), item.selected_size, item.selected_color || '']
      );
      variantId = v.rows[0]?.id || null;
    }

    await logStockMovement(client, {
      productId: Number(item.product_id), variantId, change: Number(item.quantity),
      reason: 'order_cancelled_or_restored', reference: `order #${order.id}`
    });
  }

  if (Number(order.points_redeemed) > 0) {
    await client.query(
      `UPDATE users
       SET loyalty_points = loyalty_points + $1
       WHERE id = $2`,
      [Number(order.points_redeemed), Number(order.user_id)]
    );
    await client.query(
      `INSERT INTO points_ledger (user_id, delta, reason, order_id) VALUES ($1, $2, 'refunded', $3)`,
      [Number(order.user_id), Number(order.points_redeemed), Number(order.id)]
    );
  }

  if (order.coupon_code) {
    await client.query(
      `UPDATE coupons
       SET used_count = GREATEST(0, used_count - 1)
       WHERE code = $1`,
      [order.coupon_code]
    );
    await client.query(`DELETE FROM coupon_redemptions WHERE order_id = $1`, [order.id]);
  }

  if (order.gift_card_code && Number(order.gift_card_discount) > 0) {
    await client.query(
      `UPDATE gift_cards SET balance = balance + $1 WHERE code = $2`,
      [Number(order.gift_card_discount), order.gift_card_code]
    );
    await client.query(
      `DELETE FROM gift_card_redemptions WHERE order_id = $1`,
      [order.id]
    );
  }
}


/*
  CUSTOMER — GET ONE ORDER
*/
/*
  ADMIN — ORDER SUMMARY (all numbers computed in the database, so the admin page
  does not need to download every order). Days are Indian dates.
*/
router.get('/summary', auth, staff('orders:read'), async (req, res) => {
  const ist = "(created_at AT TIME ZONE 'Asia/Kolkata')::date";
  const today = "(NOW() AT TIME ZONE 'Asia/Kolkata')::date";
  const open = "status NOT IN ('delivered','cancelled','shipped','out_for_delivery','returned','refunded')";
  const [counts, perDay, toShip, recent] = await Promise.all([
    pool.query(`SELECT status, COUNT(*)::int AS n, COALESCE(SUM(total) FILTER (WHERE status <> 'cancelled'), 0)::bigint AS revenue FROM orders GROUP BY status`),
    pool.query(`
      SELECT d::date AS day,
             COUNT(o.id)::int AS orders,
             COALESCE(SUM(o.total), 0)::bigint AS revenue
      FROM generate_series(${today} - 6, ${today}, '1 day') d
      LEFT JOIN orders o ON ${ist.replace('created_at', 'o.created_at')} = d::date AND o.status <> 'cancelled'
      GROUP BY d ORDER BY d`),
    pool.query(`SELECT o.id, o.total, COALESCE(u.name, o.shipping_name, 'Customer') AS name,
                       (SELECT COUNT(*)::int FROM orders WHERE ${open}) AS total_count
                FROM orders o LEFT JOIN users u ON u.id = o.user_id
                WHERE ${open.replace(/status/g, 'o.status')}
                ORDER BY o.created_at DESC LIMIT 6`),
    pool.query(`SELECT id, status, total FROM orders ORDER BY created_at DESC LIMIT 5`)
  ]);
  const by = {};
  let total = 0;
  let revenue = 0;
  for (const r of counts.rows) { by[r.status] = r.n; total += r.n; revenue += Number(r.revenue); }
  res.json({
    total,
    revenue,
    by_status: by,
    days: perDay.rows.map((r) => ({ day: r.day, orders: r.orders, revenue: Number(r.revenue) })),
    to_ship: toShip.rows.map(({ total_count, ...rest }) => rest),
    to_ship_count: toShip.rows[0]?.total_count || 0,
    recent: recent.rows
  });
});

router.get('/:id', auth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT * FROM orders WHERE id = $1 AND user_id = $2`,
    [req.params.id, req.user.id]
  );

  if (!rows.length) {
    return res.status(404).json({ message: 'Order not found' });
  }

  const items = await pool.query(
    `SELECT order_id, product_id, name, price, quantity, selected_size, selected_color
     FROM order_items
     WHERE order_id = $1
     ORDER BY id`,
    [req.params.id]
  );

  res.json({ ...rows[0], items: items.rows });
});


/*
  CUSTOMER — CANCEL OWN ORDER
  AND RESTORE PRODUCT STOCK

  This is for normal pending COD orders.
*/
router.patch(
  '/:id/cancel',
  auth,
  async (req, res) => {

    const client =
      await pool.connect();

    try {

      await client.query('BEGIN');


      const orderResult =
        await client.query(
          `SELECT *
           FROM orders
           WHERE id = $1
             AND user_id = $2
             AND status = 'pending'
             AND payment_method = 'cod'
           FOR UPDATE`,
          [
            req.params.id,
            req.user.id
          ]
        );


      if (!orderResult.rows.length) {

        await client.query(
          'ROLLBACK'
        );

        return res.status(400).json({
          message:
            'This order cannot be cancelled.'
        });
      }


      const order =
        orderResult.rows[0];


      await restoreOrderBenefits(client, order);


      /*
        CANCEL ORDER
      */
      const updatedResult =
        await client.query(
          `UPDATE orders
           SET status = 'cancelled'
           WHERE id = $1
           RETURNING *`,
          [order.id]
        );


      await client.query(
        'COMMIT'
      );


      res.json({
        message:
          'Order cancelled successfully',

        order:
          updatedResult.rows[0]
      });

      // Tell the customer on WhatsApp too (opt-in only, fire-and-forget).
      sendOrderWhatsApp(updatedResult.rows[0], 'cancelled');

    } catch (e) {

      await client.query(
        'ROLLBACK'
      );

      console.error(
        'CANCEL ORDER ERROR:',
        e.message
      );

      res.status(500).json({
        message:
          'Could not cancel order'
      });

    } finally {
      client.release();
    }
  }
);


/*
  ONLINE PAYMENT — CANCEL / FAILED
  RESTORE PRODUCT STOCK

  This endpoint is intentionally separate
  from the normal customer cancellation route.

  It can only cancel:
  - the customer's own order
  - online payment orders
  - unpaid orders
  - orders that are not already cancelled

  Because the row is locked inside a transaction,
  calling this endpoint twice will NOT restore
  the stock twice.
*/
router.patch(
  '/:id/payment-cancel',
  auth,
  async (req, res) => {

    const client =
      await pool.connect();

    try {

      await client.query(
        'BEGIN'
      );


      const orderResult =
        await client.query(
          `SELECT *
           FROM orders
           WHERE id = $1
             AND user_id = $2
             AND payment_method = 'online'
             AND payment_status <> 'paid'
             AND status <> 'cancelled'
           FOR UPDATE`,
          [
            req.params.id,
            req.user.id
          ]
        );


      /*
        If no order was found, it may already
        have been cancelled.

        This also prevents double stock restoration.
      */
      if (!orderResult.rows.length) {

        await client.query(
          'ROLLBACK'
        );

        return res.json({
          message:
            'Order already cancelled or payment completed.'
        });
      }


      const order =
        orderResult.rows[0];


      /*
        GET ORDER ITEMS
      */
      await restoreOrderBenefits(client, order);


      /*
        CANCEL ORDER
      */
      const updatedResult =
        await client.query(
          `UPDATE orders
           SET status = 'cancelled'
           WHERE id = $1
           RETURNING *`,
          [order.id]
        );


      await client.query(
        'COMMIT'
      );


      res.json({
        message:
          'Unpaid order cancelled successfully',

        order:
          updatedResult.rows[0]
      });

    } catch (e) {

      await client.query(
        'ROLLBACK'
      );

      console.error(
        'PAYMENT CANCEL ERROR:',
        e.message
      );

      res.status(500).json({
        message:
          'Could not cancel unpaid order'
      });

    } finally {
      client.release();
    }
  }
);


/*
  ADMIN — ORDERS
  Without parameters it returns every order (the staff desk relies on that).
  The admin page passes limit/offset and optional q (search), status and range
  (today | week | month) so it loads one page at a time.
  Orders of deleted customers stay visible (LEFT JOIN).
*/
const ORDER_STATUSES = new Set(['pending', 'processing', 'shipped', 'out_for_delivery', 'delivered', 'cancelled']);
router.get(
  '/',
  auth,
  staff('orders:read'),
  async (req, res) => {
    const where = [];
    const params = [];
    const status = String(req.query.status || '');
    if (status && ORDER_STATUSES.has(status)) { params.push(status); where.push(`o.status = $${params.length}`); }
    const range = { today: 0, week: 6, month: 29 }[String(req.query.range || '')];
    if (range !== undefined) {
      params.push(range);
      where.push(`(o.created_at AT TIME ZONE 'Asia/Kolkata')::date >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date - $${params.length}::int`);
    }
    const q = String(req.query.q || '').trim().slice(0, 80);
    if (q) {
      params.push(`%${q.replace(/[%_\\]/g, '\\$&')}%`);
      const n = params.length;
      where.push(`(o.id::text ILIKE $${n} OR 'OG' || LPAD(o.id::text, 6, '0') ILIKE $${n} OR u.name ILIKE $${n} OR u.email ILIKE $${n} OR o.shipping_name ILIKE $${n} OR o.shipping_phone ILIKE $${n} OR o.shipping_address ILIKE $${n} OR o.status ILIKE $${n})`);
    }
    let paging = '';
    if (req.query.limit !== undefined) {
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 5000);
      const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
      params.push(limit, offset);
      paging = ` LIMIT $${params.length - 1} OFFSET $${params.length}`;
    }

    const { rows } =
      await pool.query(
        `SELECT
           o.*,
           COALESCE(u.name, o.shipping_name, 'Deleted customer') AS name,
           COALESCE(u.email, o.shipping_email) AS email
         FROM orders o
         LEFT JOIN users u
           ON u.id = o.user_id
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
         ORDER BY o.created_at DESC, o.id DESC${paging}`,
        params
      );

    res.json(rows);
  }
);


/*
  ADMIN — ONE ORDER WITH ITS ITEMS (for the printable packing slip)
*/
router.get('/:id/packing', auth, staff('orders:read'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ message: 'Invalid order id' });
  const order = await pool.query(
    `SELECT o.*, u.name, u.email FROM orders o JOIN users u ON u.id = o.user_id WHERE o.id = $1`,
    [id]
  );
  if (!order.rows.length) return res.status(404).json({ message: 'Order not found' });
  const items = await pool.query(
    `SELECT product_id, name, price, quantity, selected_size, selected_color FROM order_items WHERE order_id = $1 ORDER BY id`,
    [id]
  );
  res.json({ ...order.rows[0], items: items.rows });
});


/*
  ADMIN — INTERNAL ORDER NOTES (staff only, separate table so customer routes can never leak them)
*/
async function hasOrderNotesTable() {
  try {
    const r = await pool.query("SELECT to_regclass('public.order_notes') AS t");
    return !!r.rows[0]?.t;
  } catch {
    return false;
  }
}

router.get('/:id/notes', auth, staff('orders:read'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ message: 'Invalid order id' });
  if (!(await hasOrderNotesTable())) return res.status(503).json({ message: 'Order notes are not set up yet (migration 20261207_001 pending).' });
  const { rows } = await pool.query(
    'SELECT id, author_email, body, created_at FROM order_notes WHERE order_id = $1 ORDER BY created_at DESC LIMIT 100',
    [id]
  );
  res.json(rows);
});

router.post('/:id/notes', auth, staff('orders:fulfil'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ message: 'Invalid order id' });
  const body = String(req.body?.body || '').trim().slice(0, 500);
  if (!body) return res.status(400).json({ message: 'Write a note first' });
  if (!(await hasOrderNotesTable())) return res.status(503).json({ message: 'Order notes are not set up yet (migration 20261207_001 pending).' });
  const exists = await pool.query('SELECT 1 FROM orders WHERE id = $1', [id]);
  if (!exists.rows.length) return res.status(404).json({ message: 'Order not found' });
  const { rows } = await pool.query(
    'INSERT INTO order_notes (order_id, author_email, body) VALUES ($1, $2, $3) RETURNING id, author_email, body, created_at',
    [id, req.user.email || null, body]
  );
  res.status(201).json(rows[0]);
});


/*
  ADMIN — UPDATE ORDER STATUS
*/
router.patch(
  '/:id/status',
  auth,
  staff('orders:fulfil'),
  async (req, res) => {

    const {
      status,
      payment_status
    } = req.body;

    // Warehouse staff move orders along the shipping steps only; cancelling and payment changes are admin-only.
    if (req.user.role !== 'admin') {
      if (payment_status != null || !['processing', 'shipped', 'out_for_delivery', 'delivered'].includes(status)) {
        return res.status(403).json({ message: 'Staff can set an order to processing, shipped, out for delivery or delivered. Ask an admin for anything else.' });
      }
    }

    const shipment = normalizeShipment(req.body);
    if (shipment.error) return res.status(400).json({ message: shipment.error });

    const client = await pool.connect();

    let updatedOrder;
    let previousStatus = null;

    try {
      await client.query('BEGIN');

      const existingResult = await client.query(
        'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
        [req.params.id]
      );
      const existingOrder = existingResult.rows[0];
      if (!existingOrder) {
        await client.query('ROLLBACK');
        return res.status(404).json({ message: 'Order not found' });
      }
      previousStatus = existingOrder.status;

      const allowedStatuses = new Set(['pending', 'processing', 'shipped', 'out_for_delivery', 'delivered', 'cancelled']);
      const allowedPaymentStatuses = new Set(['pending', 'paid', 'failed', 'refunded']);
      if (status != null && !allowedStatuses.has(status)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'Invalid order status' });
      }
      if (payment_status != null && !allowedPaymentStatuses.has(payment_status)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'Invalid payment status' });
      }

      if (status === 'cancelled' && existingOrder.status !== 'cancelled') {
        // Do not let a status edit cancel a captured payment. A paid online
        // order must go through the refund workflow; stock is not restored here.
        if (existingOrder.payment_status === 'paid') {
          await client.query('ROLLBACK');
          return res.status(409).json({ message: 'This order has been paid. Issue a refund through the refund workflow before cancelling it.' });
        }
        if (existingOrder.status !== 'pending') {
          await client.query('ROLLBACK');
          return res.status(409).json({ message: 'Only pending unpaid orders can be cancelled from this screen.' });
        }
        await restoreOrderBenefits(client, existingOrder);
      }

      if (existingOrder.payment_status === 'paid' && payment_status != null && payment_status !== 'paid') {
        await client.query('ROLLBACK');
        return res.status(409).json({ message: 'A captured payment cannot be changed here. Use the refund workflow if money must be returned.' });
      }
      if (payment_status === 'paid' && existingOrder.payment_status !== 'paid') {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'Use payment verification/webhook processing to mark an order as paid.' });
      }
      if (payment_status === 'refunded' && existingOrder.payment_status !== 'refunded') {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'Use the refund workflow to mark an order as refunded.' });
      }

      const { rows } = await client.query(
        `UPDATE orders
         SET
           status = COALESCE($1, status),
           payment_status = COALESCE($2, payment_status),
           delivered_at = CASE WHEN $1 = 'delivered' AND delivered_at IS NULL THEN NOW() ELSE delivered_at END,
           processing_at = CASE WHEN $1 IN ('processing','shipped','out_for_delivery','delivered') AND processing_at IS NULL THEN NOW() ELSE processing_at END,
           shipped_at = CASE WHEN $1 IN ('shipped','out_for_delivery') AND shipped_at IS NULL THEN NOW() ELSE shipped_at END,
           courier = COALESCE($4, courier),
           awb = COALESCE($5, awb),
           tracking_url = COALESCE($6, tracking_url)
         WHERE id = $3
         RETURNING *`,
        [status, payment_status, req.params.id, shipment.courier ?? null, shipment.awb ?? null, shipment.tracking_url ?? null]
      );

      if (!rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          message:
            'Order not found'
        });
      }

      updatedOrder = rows[0];

      /*
        Award points for COD orders once they're
        actually delivered. Online orders already
        get points at payment verification.
      */
      if (
        status === 'delivered' &&
        updatedOrder.payment_method === 'cod'
      ) {
        await awardLoyaltyPoints(client, updatedOrder.id);
      }

      await client.query('COMMIT');
      // Optional timestamps (migration 20261130_001). Best effort: ignored if the columns don't exist yet.
      if (status === 'out_for_delivery' || status === 'processing') {
        const col = status === 'out_for_delivery' ? 'out_for_delivery_at' : 'confirmed_at';
        pool.query(`UPDATE orders SET ${col} = NOW() WHERE id = $1 AND ${col} IS NULL`, [updatedOrder.id]).catch((err) => { if (err.code !== '42703') console.error('status timestamp failed:', err.message); });
      }
    } catch (e) {
      await client.query('ROLLBACK');
      console.error('ORDER STATUS UPDATE ERROR:', e.message);
      return res.status(500).json({ message: 'Could not update order status' });
    } finally {
      client.release();
    }

    // Status update email — fire and forget
    if (status && ['processing', 'shipped', 'out_for_delivery', 'delivered', 'cancelled'].includes(status)) {
      const customer = await pool.query('SELECT shipping_email FROM orders WHERE id = $1', [updatedOrder.id]);
      const email = customer.rows[0]?.shipping_email;
      if (email) {
        const { subject, html } = orderStatusEmail(updatedOrder);
        sendEmail({ to: email, subject, html }).catch((e) => console.error('status email failed:', e.message));
      }
      // Invoice email, once, the first time the order becomes delivered.
      if (email && status === 'delivered' && previousStatus !== 'delivered') {
        pool.query('SELECT name, quantity, price, selected_size, selected_color FROM order_items WHERE order_id = $1 ORDER BY id', [updatedOrder.id])
          .then(({ rows: items }) => {
            const url = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/invoice/${updatedOrder.id}`;
            const mail = invoiceEmail(updatedOrder, items, url);
            return sendEmail({ to: email, subject: mail.subject, html: mail.html });
          })
          .catch((e) => console.error('invoice email failed:', e.message));
      }
      sendOrderWhatsApp(updatedOrder, status);
      if (updatedOrder.user_id) {
        const displayId = `OG${String(updatedOrder.id).padStart(6, '0')}`;
        const statusCopy = {
          processing: `Order ${displayId} is being processed.`,
          shipped: `Order ${displayId} has shipped${updatedOrder.courier ? ` with ${updatedOrder.courier}` : ''}.`,
          out_for_delivery: `Order ${displayId} is out for delivery today.`,
          delivered: `Order ${displayId} was delivered.`,
          cancelled: `Order ${displayId} was cancelled.`
        };
        createNotification(updatedOrder.user_id, {
          type: 'order_status',
          title: statusCopy[status] || `Order ${displayId} updated`,
          body: ['shipped', 'out_for_delivery'].includes(status) && updatedOrder.awb ? `Tracking number: ${updatedOrder.awb}` : null,
          link: `/orders`
        });
      }
    }

    res.json(updatedOrder);
  }
);


/*
  RAZORPAY PAYMENT VERIFICATION
*/
router.post(
  '/verify-payment',
  auth,
  async (req, res) => {
    const {
      orderId,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature
    } = req.body;

    if (!process.env.RAZORPAY_KEY_SECRET) {
      return res.status(503).json({ message: 'Razorpay is not configured' });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const orderResult = await client.query(
        `SELECT *
         FROM orders
         WHERE id = $1
           AND user_id = $2
         FOR UPDATE`,
        [orderId, req.user.id]
      );

      if (!orderResult.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ message: 'Order not found' });
      }

      const order = orderResult.rows[0];

      if (order.status === 'cancelled') {
        await client.query('ROLLBACK');
        return res.status(409).json({ message: 'This order has already been cancelled.' });
      }

      if (order.payment_method !== 'online') {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'This order is not an online payment order.' });
      }

      if (order.razorpay_order_id !== razorpay_order_id) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'Razorpay order mismatch' });
      }

      if (order.payment_status === 'paid') {
        await client.query('COMMIT');
        return res.json(order);
      }

      const expected = crypto
        .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest('hex');

      const providedSignature = String(razorpay_signature || '');
      const signaturesMatch =
        providedSignature.length === expected.length &&
        crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(providedSignature));

      if (!signaturesMatch) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'Invalid payment signature' });
      }

      const updated = await client.query(
        `UPDATE orders
         SET payment_status = 'paid',
             status = 'processing',
             razorpay_payment_id = $3
         WHERE id = $1
           AND user_id = $2
           AND payment_status <> 'paid'
           AND status <> 'cancelled'
         RETURNING *`,
        [orderId, req.user.id, razorpay_payment_id]
      );

      if (!updated.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ message: 'Order could not be marked as paid.' });
      }

      await awardLoyaltyPoints(client, orderId);
      await client.query('COMMIT');

      const finalOrder = await pool.query(
        `SELECT * FROM orders WHERE id = $1 AND user_id = $2`,
        [orderId, req.user.id]
      );

      res.json(finalOrder.rows[0]);
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch {}
      console.error('PAYMENT VERIFY ERROR:', e.message);
      res.status(500).json({ message: 'Could not verify payment' });
    } finally {
      client.release();
    }
  }
);


/*
  ORDER MODIFICATION BEFORE SHIPPING

  Customers can adjust their own order — address, size, or quantity —
  right up until it ships. Once status is 'shipped', 'delivered', or
  'cancelled', none of these apply; at that point it's a return/
  exchange request instead (see returns.js).
*/
function assertModifiable(order) {
  if (!['pending', 'processing'].includes(order.status)) {
    const err = new Error('This order can no longer be modified — it has already shipped');
    err.status = 400;
    throw err;
  }
}

// PATCH /api/orders/:id/address — change delivery details before shipping
router.patch('/:id/address', auth, async (req, res) => {
  try {
    const orderResult = await pool.query('SELECT * FROM orders WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    const order = orderResult.rows[0];
    if (!order) return res.status(404).json({ message: 'Order not found' });
    assertModifiable(order);

    const { name, phone, address, city, state, pincode } = req.body;
    if (!name || !phone || !address || !city || !state || !pincode) {
      return res.status(400).json({ message: 'All address fields are required' });
    }
    if (!/^\d{10}$/.test(String(phone))) return res.status(400).json({ message: 'Enter a valid 10-digit phone number' });
    if (!/^\d{6}$/.test(String(pincode))) return res.status(400).json({ message: 'Enter a valid 6-digit pincode' });

    const { rows } = await pool.query(
      `UPDATE orders SET
        shipping_name = $1, shipping_phone = $2, shipping_address = $3,
        shipping_city = $4, shipping_state = $5, shipping_pincode = $6,
        edited_at = NOW()
       WHERE id = $7 RETURNING *`,
      [name.trim(), phone.trim(), address.trim(), city.trim(), state.trim(), pincode.trim(), order.id]
    );

    createNotification(req.user.id, {
      type: 'order_edited',
      title: `Delivery address updated for order OG${String(order.id).padStart(6, '0')}`,
      link: '/orders'
    });

    res.json(rows[0]);
  } catch (e) {
    res.status(e.status || 500).json({ message: e.message || 'Could not update address' });
  }
});

// PATCH /api/orders/:id/items/:itemId — change size and/or quantity of one item
router.patch('/:id/items/:itemId', auth, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE', [req.params.id, req.user.id]);
    const order = orderResult.rows[0];
    if (!order) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Order not found' }); }
    assertModifiable(order);

    const itemResult = await client.query('SELECT * FROM order_items WHERE id = $1 AND order_id = $2', [req.params.itemId, order.id]);
    const item = itemResult.rows[0];
    if (!item) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Item not found on this order' }); }

    const newSize = req.body.selected_size !== undefined ? req.body.selected_size : item.selected_size;
    const newQuantity = req.body.quantity !== undefined ? Number(req.body.quantity) : item.quantity;
    if (!Number.isSafeInteger(newQuantity) || newQuantity < 1 || newQuantity > 10) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'Quantity must be between 1 and 10.' });
    }
    // The Razorpay charge is fixed when the order is created. Changing the quantity of an
    // online order would silently under- or over-charge, so it must be cancelled and re-placed.
    if (order.payment_method === 'online' && newQuantity !== Number(item.quantity)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'Quantity cannot be changed on an online-payment order. Please cancel it and place a new order.' });
    }
    if (newSize && newSize !== item.selected_size) {
      const valid = await client.query('SELECT 1 FROM product_variants WHERE product_id = $1 AND size = $2 AND color = $3', [item.product_id, newSize, item.selected_color || '']);
      const any = await client.query('SELECT 1 FROM product_variants WHERE product_id = $1 LIMIT 1', [item.product_id]);
      if (any.rows.length && !valid.rows.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'That size is not available for this product.' });
      }
    }
    const sizeChanged = newSize !== item.selected_size;
    const quantityDelta = newQuantity - item.quantity;

    // Release the currently-held stock for this line before checking/reserving the new amount
    if (item.selected_size) {
      await client.query(
        `UPDATE product_variants SET stock = stock + $1 WHERE product_id = $2 AND size = $3 AND color = $4`,
        [item.quantity, item.product_id, item.selected_size, item.selected_color || '']
      );
    }
    await client.query('UPDATE products SET stock = stock + $1 WHERE id = $2', [item.quantity, item.product_id]);

    // Check + reserve the new size/quantity
    if (newSize) {
      const variantResult = await client.query(
        `SELECT * FROM product_variants WHERE product_id = $1 AND size = $2 AND color = $3 FOR UPDATE`,
        [item.product_id, newSize, item.selected_color || '']
      );
      const variant = variantResult.rows[0];
      if (variant && Number(variant.stock) < newQuantity) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: `Only ${variant.stock} left in ${newSize}${item.selected_color ? ' / ' + item.selected_color : ''}` });
      }
      if (variant) {
        await client.query('UPDATE product_variants SET stock = stock - $1 WHERE id = $2', [newQuantity, variant.id]);
      }
    }
    const productResult = await client.query('SELECT stock, price FROM products WHERE id = $1 FOR UPDATE', [item.product_id]);
    if (Number(productResult.rows[0].stock) < newQuantity) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: `Only ${productResult.rows[0].stock} left in stock` });
    }
    await client.query('UPDATE products SET stock = stock - $1 WHERE id = $2', [newQuantity, item.product_id]);

    await client.query(
      'UPDATE order_items SET selected_size = $1, quantity = $2 WHERE id = $3',
      [newSize, newQuantity, item.id]
    );

    // Recompute order total from the actual item price difference —
    // preserves whatever coupon/points/gift-card discount was already
    // applied rather than re-deriving eligibility from scratch.
    const priceDiff = item.price * quantityDelta;
    const newTotal = Math.max(0, Number(order.total) + priceDiff);
    await client.query('UPDATE orders SET total = $1, edited_at = NOW() WHERE id = $2', [newTotal, order.id]);

    await logStockMovement(client, {
      productId: item.product_id, change: -quantityDelta,
      reason: 'customer_order_edit', reference: `order #${order.id}, item #${item.id}`
    });

    await client.query('COMMIT');

    createNotification(req.user.id, {
      type: 'order_edited',
      title: `Order OG${String(order.id).padStart(6, '0')} updated${sizeChanged ? ' — size changed' : ''}`,
      link: '/orders'
    });

    res.json({ success: true });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('ORDER ITEM EDIT ERROR:', e.message);
    res.status(500).json({ message: 'Could not update item' });
  } finally {
    client.release();
  }
});

// DELETE /api/orders/:id/items/:itemId — remove one item from an order before it ships
router.delete('/:id/items/:itemId', auth, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE', [req.params.id, req.user.id]);
    const order = orderResult.rows[0];
    if (!order) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Order not found' }); }
    assertModifiable(order);
    if (order.payment_method === 'online') {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'Items cannot be removed from an online-payment order. Please cancel it, or use a return after delivery.' });
    }

    const itemsResult = await client.query('SELECT * FROM order_items WHERE order_id = $1', [order.id]);
    if (itemsResult.rows.length <= 1) {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'This is the only item on the order — cancel the order instead of removing it' });
    }

    const item = itemsResult.rows.find((i) => i.id === Number(req.params.itemId));
    if (!item) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Item not found on this order' }); }

    if (item.selected_size) {
      await client.query(
        `UPDATE product_variants SET stock = stock + $1 WHERE product_id = $2 AND size = $3 AND color = $4`,
        [item.quantity, item.product_id, item.selected_size, item.selected_color || '']
      );
    }
    await client.query('UPDATE products SET stock = stock + $1 WHERE id = $2', [item.quantity, item.product_id]);
    await client.query('DELETE FROM order_items WHERE id = $1', [item.id]);

    const newTotal = Math.max(0, Number(order.total) - item.price * item.quantity);
    await client.query('UPDATE orders SET total = $1, edited_at = NOW() WHERE id = $2', [newTotal, order.id]);

    await logStockMovement(client, {
      productId: item.product_id, change: item.quantity,
      reason: 'customer_order_edit', reference: `removed from order #${order.id}`
    });

    await client.query('COMMIT');

    createNotification(req.user.id, {
      type: 'order_edited',
      title: `Item removed from order OG${String(order.id).padStart(6, '0')}`,
      link: '/orders'
    });

    res.json({ success: true });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('ORDER ITEM DELETE ERROR:', e.message);
    res.status(500).json({ message: 'Could not remove item' });
  } finally {
    client.release();
  }
});


export default router;
