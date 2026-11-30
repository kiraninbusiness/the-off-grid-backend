import { Router } from 'express';
import { pool } from '../db.js';

const router = Router();
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const SITE = () => (process.env.SITE_URL || process.env.CLIENT_URL || 'https://theoffgrid.in').replace(/\/$/, '');
const money = (n) => `${Number(n).toFixed(2)} INR`;
const GENDER = { men: 'male', male: 'male', women: 'female', female: 'female', unisex: 'unisex' };

/*
  Google Merchant Center product feed (RSS 2.0 + g: namespace), served at
  GET /api/feeds/google.xml. Add this URL in Merchant Center → Products → Feeds
  as a scheduled fetch. Only in-stock-or-sold-out products with an image and a
  price are included.
*/
router.get('/google.xml', async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, name, description, category, gender, price, old_price, image, images, stock, color, slug
       FROM products
       WHERE price IS NOT NULL AND price > 0 AND image IS NOT NULL AND image <> ''
       ORDER BY id`
    );
    const site = SITE();
    const items = rows.map((p) => {
      const link = `${site}/product/${p.id}${p.slug ? `/${p.slug}` : ''}`;
      const extra = (Array.isArray(p.images) ? p.images : []).filter((u) => u && u !== p.image).slice(0, 10);
      const onSale = Number(p.old_price) > Number(p.price);
      const g = GENDER[String(p.gender || '').toLowerCase()];
      return `    <item>
      <g:id>${esc(p.id)}</g:id>
      <g:title>${esc(String(p.name).slice(0, 150))}</g:title>
      <g:description>${esc(String(p.description || p.name).replace(/\s+/g, ' ').slice(0, 4900))}</g:description>
      <g:link>${esc(link)}</g:link>
      <g:image_link>${esc(p.image)}</g:image_link>
${extra.map((u) => `      <g:additional_image_link>${esc(u)}</g:additional_image_link>`).join('\n')}
      <g:availability>${Number(p.stock) > 0 ? 'in_stock' : 'out_of_stock'}</g:availability>
      <g:price>${onSale ? money(p.old_price) : money(p.price)}</g:price>
${onSale ? `      <g:sale_price>${money(p.price)}</g:sale_price>\n` : ''}      <g:brand>THE OFF GRID</g:brand>
      <g:condition>new</g:condition>
      <g:identifier_exists>no</g:identifier_exists>
${p.category ? `      <g:product_type>${esc(p.category)}</g:product_type>\n` : ''}${p.color ? `      <g:color>${esc(p.color)}</g:color>\n` : ''}${g ? `      <g:gender>${g}</g:gender>\n      <g:age_group>adult</g:age_group>\n` : ''}    </item>`;
    });
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=900');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>THE OFF GRID</title>
    <link>${esc(site)}</link>
    <description>THE OFF GRID product feed</description>
${items.join('\n')}
  </channel>
</rss>
`);
  } catch (e) {
    console.error('GOOGLE FEED ERROR:', e.message);
    res.status(500).send('Feed unavailable');
  }
});

export default router;
