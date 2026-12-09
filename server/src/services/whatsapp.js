import { pool } from '../db.js';
import { normalizePhone } from './otp.js';

/*
  WhatsApp order updates through Meta's WhatsApp Business Cloud API (template messages).
  Off unless WHATSAPP_TOKEN and WHATSAPP_PHONE_NUMBER_ID are set. Customers must opt in
  (users.whatsapp_updates). Each message uses a template you create and get approved in
  WhatsApp Manager; the template NAMES come from env (defaults below) and each template body
  takes the same positional variables (order_cancelled gets "-" for {{3}}):
    {{1}} customer first name   {{2}} order number (OG000123)   {{3}} courier + tracking, or "-"
*/
const API_VERSION = process.env.WHATSAPP_API_VERSION || 'v21.0';
const TEMPLATES = {
  processing: () => process.env.WHATSAPP_TEMPLATE_PROCESSING || 'order_confirmed',
  shipped: () => process.env.WHATSAPP_TEMPLATE_SHIPPED || 'order_shipped',
  out_for_delivery: () => process.env.WHATSAPP_TEMPLATE_OUT_FOR_DELIVERY || 'order_out_for_delivery',
  delivered: () => process.env.WHATSAPP_TEMPLATE_DELIVERED || 'order_delivered',
  cancelled: () => process.env.WHATSAPP_TEMPLATE_CANCELLED || 'order_cancelled'
};

export function whatsappConfigured() {
  return Boolean(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);
}

let optinColumn = null;
export async function hasWhatsappColumn() {
  if (optinColumn === true) return true;
  try {
    const r = await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'whatsapp_updates' LIMIT 1`);
    optinColumn = r.rows.length > 0;
  } catch { optinColumn = false; }
  return optinColumn;
}

export function buildMessage(order, status, firstName) {
  const template = TEMPLATES[status]?.();
  if (!template) return null;
  const phone = normalizePhone(order.shipping_phone);
  if (!phone) return null;
  const tracking = [order.courier, order.awb].filter(Boolean).join(' ') || '-';
  return {
    messaging_product: 'whatsapp',
    to: phone,
    type: 'template',
    template: {
      name: template,
      language: { code: process.env.WHATSAPP_TEMPLATE_LANG || 'en' },
      components: [{
        type: 'body',
        parameters: [firstName || 'there', `OG${String(order.id).padStart(6, '0')}`, tracking].map((text) => ({ type: 'text', text: String(text).slice(0, 100) }))
      }]
    }
  };
}

// Fire-and-forget: never throws, never blocks the order update.
export async function sendOrderWhatsApp(order, status) {
  try {
    if (!whatsappConfigured() || !order?.user_id || !TEMPLATES[status]) return false;
    if (!(await hasWhatsappColumn())) return false;
    const u = await pool.query('SELECT name, whatsapp_updates FROM users WHERE id = $1', [order.user_id]);
    if (!u.rows[0]?.whatsapp_updates) return false;
    const body = buildMessage(order, status, String(u.rows[0].name || '').trim().split(/\s+/)[0]);
    if (!body) return false;
    const res = await fetch(`https://graph.facebook.com/${API_VERSION}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      console.error('WhatsApp send failed:', res.status, detail.slice(0, 300));
      return false;
    }
    return true;
  } catch (e) {
    console.error('WhatsApp send error:', e.message);
    return false;
  }
}
