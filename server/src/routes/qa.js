import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { pool } from '../db.js';
import { auth, admin, staff } from '../middleware/auth.js';
import { sanitizeText } from '../utils/sanitize.js';
import { createNotification } from '../services/notifications.js';

const router = Router();
const MISSING_TABLE = '42P01';
const unavailable = (res) => res.status(503).json({ message: 'Product Q&A is not available yet' });

// Public reads still know who is asking (for "you voted") when a valid token is sent.
function softUser(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  try { return jwt.verify(h.slice(7), process.env.JWT_SECRET); } catch { return null; }
}
const firstName = (n) => String(n || 'Customer').trim().split(/\s+/)[0] || 'Customer';

// GET /api/qa/product/:productId?sort=helpful|new — published questions with their answers
router.get('/product/:productId', async (req, res) => {
  const productId = Number(req.params.productId);
  if (!Number.isInteger(productId) || productId <= 0) return res.status(400).json({ message: 'Invalid product' });
  const viewer = softUser(req);
  try {
    const qs = await pool.query(
      `SELECT q.id, q.question, q.created_at, u.name AS asker
       FROM product_questions q JOIN users u ON u.id = q.user_id
       WHERE q.product_id = $1 AND q.status = 'published'
       ORDER BY q.created_at DESC LIMIT 100`, [productId]);
    const ids = qs.rows.map((q) => q.id);
    const ans = ids.length ? (await pool.query(
      `SELECT a.id, a.question_id, a.body, a.is_staff, a.verified_buyer, a.helpful_count, a.created_at, u.name AS author,
              EXISTS (SELECT 1 FROM product_answer_votes v WHERE v.answer_id = a.id AND v.user_id = $2) AS viewer_voted
       FROM product_answers a LEFT JOIN users u ON u.id = a.user_id
       WHERE a.question_id = ANY($1::int[]) AND a.status = 'published'`, [ids, viewer?.id || 0])).rows : [];
    const questions = qs.rows.map((q) => ({
      id: q.id, question: q.question, created_at: q.created_at, asker: firstName(q.asker),
      answers: ans.filter((a) => a.question_id === q.id)
        .sort((x, y) => (y.is_staff - x.is_staff) || (y.helpful_count - x.helpful_count) || (new Date(y.created_at) - new Date(x.created_at)))
        .map((a) => ({ id: a.id, body: a.body, is_staff: a.is_staff, verified_buyer: a.verified_buyer, helpful_count: a.helpful_count, created_at: a.created_at, author: a.is_staff ? 'THE OFF GRID' : firstName(a.author), viewer_voted: a.viewer_voted }))
    }));
    if (req.query.sort === 'helpful') {
      const score = (q) => q.answers.reduce((n, a) => n + a.helpful_count, 0);
      questions.sort((a, b) => (b.answers.length > 0) - (a.answers.length > 0) || score(b) - score(a));
    }
    res.json({ count: questions.length, questions });
  } catch (e) {
    if (e.code === MISSING_TABLE) return unavailable(res);
    console.error('QA LIST FAILED:', e.message);
    res.status(500).json({ message: 'Could not load questions' });
  }
});

// POST /api/qa/product/:productId { question } — ask (max 5 per customer per day)
router.post('/product/:productId', auth, async (req, res) => {
  const productId = Number(req.params.productId);
  if (!Number.isInteger(productId) || productId <= 0) return res.status(400).json({ message: 'Invalid product' });
  const question = sanitizeText(req.body?.question, 300);
  if (question.length < 8) return res.status(400).json({ message: 'Please ask a complete question (at least 8 characters).' });
  try {
    const exists = await pool.query('SELECT 1 FROM products WHERE id = $1', [productId]);
    if (!exists.rows.length) return res.status(404).json({ message: 'Product not found' });
    const recent = await pool.query(`SELECT COUNT(*)::int AS n FROM product_questions WHERE user_id = $1 AND created_at > NOW() - interval '1 day'`, [req.user.id]);
    if (recent.rows[0].n >= 5) return res.status(429).json({ message: 'You have asked a few questions today — please try again tomorrow.' });
    const { rows } = await pool.query(
      `INSERT INTO product_questions (product_id, user_id, question) VALUES ($1,$2,$3) RETURNING id, question, created_at`,
      [productId, req.user.id, question]);
    res.status(201).json({ ...rows[0], asker: firstName(req.user.name), answers: [] });
  } catch (e) {
    if (e.code === MISSING_TABLE) return unavailable(res);
    console.error('QA ASK FAILED:', e.message);
    res.status(500).json({ message: 'Could not post your question' });
  }
});

// POST /api/qa/questions/:id/answers { body } — staff answers are flagged; customers must have bought the product
router.post('/questions/:id/answers', auth, async (req, res) => {
  const qid = Number(req.params.id);
  const body = sanitizeText(req.body?.body, 800);
  if (!Number.isInteger(qid) || qid <= 0) return res.status(400).json({ message: 'Invalid question' });
  if (body.length < 3) return res.status(400).json({ message: 'Please write an answer.' });
  try {
    const q = await pool.query(`SELECT id, product_id, user_id FROM product_questions WHERE id = $1 AND status = 'published'`, [qid]);
    if (!q.rows.length) return res.status(404).json({ message: 'Question not found' });
    const isStaff = req.user.role === 'admin' || req.user.role === 'support';
    let verified = false;
    if (!isStaff) {
      const bought = await pool.query(
        `SELECT 1 FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE oi.product_id = $1 AND o.user_id = $2 AND o.status = 'delivered' LIMIT 1`,
        [q.rows[0].product_id, req.user.id]);
      verified = bought.rows.length > 0;
      if (!verified) return res.status(403).json({ message: 'Only customers who bought this product can answer. Our team will reply too.' });
      if (q.rows[0].user_id === req.user.id) return res.status(400).json({ message: 'You cannot answer your own question.' });
    }
    const { rows } = await pool.query(
      `INSERT INTO product_answers (question_id, user_id, is_staff, verified_buyer, body) VALUES ($1,$2,$3,$4,$5)
       RETURNING id, body, is_staff, verified_buyer, helpful_count, created_at`,
      [qid, req.user.id, isStaff, verified, body]);
    if (q.rows[0].user_id !== req.user.id) {
      createNotification(q.rows[0].user_id, {
        type: 'product_answer',
        title: isStaff ? 'THE OFF GRID answered your question' : 'A customer answered your question',
        body: body.slice(0, 120),
        link: `/product/${q.rows[0].product_id}`
      });
    }
    res.status(201).json({ ...rows[0], author: isStaff ? 'THE OFF GRID' : firstName(req.user.name), viewer_voted: false });
  } catch (e) {
    if (e.code === MISSING_TABLE) return unavailable(res);
    console.error('QA ANSWER FAILED:', e.message);
    res.status(500).json({ message: 'Could not post your answer' });
  }
});

// POST /api/qa/answers/:id/helpful — toggle "this helped"
router.post('/answers/:id/helpful', auth, async (req, res) => {
  const aid = Number(req.params.id);
  if (!Number.isInteger(aid) || aid <= 0) return res.status(400).json({ message: 'Invalid answer' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const a = await client.query(`SELECT id, user_id FROM product_answers WHERE id = $1 AND status = 'published' FOR UPDATE`, [aid]);
    if (!a.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Answer not found' }); }
    if (a.rows[0].user_id === req.user.id) { await client.query('ROLLBACK'); return res.status(400).json({ message: 'You cannot vote on your own answer.' }); }
    const del = await client.query('DELETE FROM product_answer_votes WHERE answer_id = $1 AND user_id = $2', [aid, req.user.id]);
    let voted;
    if (del.rowCount) voted = false;
    else { await client.query('INSERT INTO product_answer_votes (answer_id, user_id) VALUES ($1,$2)', [aid, req.user.id]); voted = true; }
    const { rows } = await client.query(
      `UPDATE product_answers SET helpful_count = (SELECT COUNT(*) FROM product_answer_votes WHERE answer_id = $1) WHERE id = $1 RETURNING helpful_count`, [aid]);
    await client.query('COMMIT');
    res.json({ voted, helpful_count: rows[0].helpful_count });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.code === MISSING_TABLE) return unavailable(res);
    console.error('QA VOTE FAILED:', e.message);
    res.status(500).json({ message: 'Could not save your vote' });
  } finally { client.release(); }
});

// ---- Admin: inbox of questions that have no staff answer yet, plus moderation ----
router.get('/admin/inbox', auth, staff('qa'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT q.id, q.product_id, p.name AS product_name, q.question, q.created_at, u.name AS asker,
              (SELECT COUNT(*)::int FROM product_answers a WHERE a.question_id = q.id AND a.status = 'published') AS answer_count,
              EXISTS (SELECT 1 FROM product_answers a WHERE a.question_id = q.id AND a.is_staff AND a.status = 'published') AS staff_answered
       FROM product_questions q JOIN users u ON u.id = q.user_id JOIN products p ON p.id = q.product_id
       WHERE q.status = 'published'
       ORDER BY staff_answered ASC, q.created_at DESC LIMIT 200`);
    res.json(rows);
  } catch (e) {
    if (e.code === MISSING_TABLE) return unavailable(res);
    res.status(500).json({ message: 'Could not load the Q&A inbox' });
  }
});
router.patch('/admin/questions/:id', auth, staff('qa'), async (req, res) => {
  const status = req.body?.status;
  if (!['published', 'hidden'].includes(status)) return res.status(400).json({ message: 'Invalid status' });
  try {
    const { rowCount } = await pool.query('UPDATE product_questions SET status = $1 WHERE id = $2', [status, req.params.id]);
    if (!rowCount) return res.status(404).json({ message: 'Question not found' });
    res.json({ ok: true });
  } catch (e) { if (e.code === MISSING_TABLE) return unavailable(res); res.status(500).json({ message: 'Could not update question' }); }
});
router.patch('/admin/answers/:id', auth, staff('qa'), async (req, res) => {
  const status = req.body?.status;
  if (!['published', 'hidden'].includes(status)) return res.status(400).json({ message: 'Invalid status' });
  try {
    const { rowCount } = await pool.query('UPDATE product_answers SET status = $1 WHERE id = $2', [status, req.params.id]);
    if (!rowCount) return res.status(404).json({ message: 'Answer not found' });
    res.json({ ok: true });
  } catch (e) { if (e.code === MISSING_TABLE) return unavailable(res); res.status(500).json({ message: 'Could not update answer' }); }
});

export default router;
