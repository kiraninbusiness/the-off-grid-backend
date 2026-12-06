import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import { authenticator } from 'otplib';
import QRCode from 'qrcode';
import { pool } from '../db.js';
import { auth } from '../middleware/auth.js';
import { sendEmail, passwordResetEmail } from '../services/email.js';
import { sanitizeText } from '../utils/sanitize.js';
import { normalizePhone, generateOtp, hashOtp, otpMatches, otpConfigured, sendOtpSms, OTP_TTL_MS, OTP_MAX_ATTEMPTS } from '../services/otp.js';

const router = Router();
const DUMMY_HASH = bcrypt.hashSync('timing-equalisation', 12);
const googleClient = process.env.GOOGLE_CLIENT_ID ? new OAuth2Client(process.env.GOOGLE_CLIENT_ID) : null;

const tokenFor = (u) =>
  jwt.sign(
    {
      id: u.id,
      email: u.email,
      role: u.role
    },
    process.env.JWT_SECRET,
    {
      expiresIn: '7d'
    }
  );

// Fire-and-forget — feeds basic brute-force visibility without
// blocking the actual login response.
function logLoginAttempt(email, success, ip) {
  if (!email) return;
  pool.query(
    'INSERT INTO login_attempts (email, success, ip) VALUES ($1,$2,$3)',
    [email, success, ip]
  ).catch((e) => console.error('logLoginAttempt failed:', e.message));
}


// =====================================================
// REGISTER
// =====================================================

// Turns a friend's referral code into their user id. Unknown or malformed codes are ignored, never an error.
async function referrerIdFor(code) {
  const c = String(code ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9]{4,12}$/.test(c)) return null;
  try {
    const r = await pool.query('SELECT id FROM users WHERE referral_code = $1', [c]);
    return r.rows[0]?.id || null;
  } catch { return null; }
}

router.post('/register', async (req, res) => {
  try {
    const { name, email, password, referral_code } = req.body;

    if (
      !name ||
      !email ||
      !password ||
      password.length < 12
    ) {
      return res.status(400).json({
        message:
          'Name, email and a password of at least 12 characters are required'
      });
    }

    const hash = await bcrypt.hash(password, 12);

    /*
      REFERRAL LOOKUP
      If a valid referral code was provided, link
      the new account to whoever owns that code.
      Invalid/unknown codes are silently ignored
      rather than blocking registration.
    */
    let referredBy = null;

    if (referral_code) {
      const referrer = await pool.query(
        `SELECT id FROM users WHERE referral_code = $1`,
        [referral_code.trim().toUpperCase()]
      );

      referredBy = referrer.rows[0]?.id || null;
    }

    const myCode = crypto
      .randomBytes(4)
      .toString('hex')
      .toUpperCase()
      .slice(0, 6);

    const { rows } = await pool.query(
      `INSERT INTO users
        (name, email, password_hash, referral_code, referred_by)
       VALUES
        ($1, $2, $3, $4, $5)
       RETURNING id, name, email, role, referral_code`,
      [
        sanitizeText(name, 100),
        email.toLowerCase(),
        hash,
        myCode,
        referredBy
      ]
    );

    res.status(201).json({
      user: rows[0],
      token: tokenFor(rows[0])
    });

  } catch (e) {

    res.status(400).json({
      message:
        e.code === '23505'
          ? 'Email already registered'
          : 'Registration failed'
    });

  }
});


// =====================================================
// GOOGLE SIGN-IN
// =====================================================
/*
  POST /api/auth/google — body: { credential }  (the Google ID token
  from the Google Identity Services button on the frontend)

  Requires GOOGLE_CLIENT_ID set on both server and client
  (VITE_GOOGLE_CLIENT_ID). Without it, this route returns 503 and the
  frontend button won't render — see client/src/pages/Account.jsx.
  Get a Client ID from https://console.cloud.google.com/apis/credentials
  (OAuth client type: "Web application").

  Matches an existing account by email if one exists (so someone who
  originally registered with a password can also sign in with Google
  later); otherwise creates a new account with a random, unusable
  password hash — Google-only accounts have no password to log in
  with directly.
*/
// POST /api/auth/otp/request { phone } — sends a 6-digit code by SMS. Always answers the same way
// for any valid number so it cannot be used to find out who has an account.
router.post('/otp/request', async (req, res) => {
  if (!otpConfigured()) return res.status(503).json({ message: 'Phone login is not available yet' });
  const phone = normalizePhone(req.body?.phone);
  if (!phone) return res.status(400).json({ message: 'Enter a valid 10-digit Indian mobile number' });
  try {
    const prev = (await pool.query('SELECT last_sent_at, requests_in_hour, window_start FROM otp_codes WHERE phone = $1', [phone])).rows[0];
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
      [phone, hashOtp(phone, code, process.env.JWT_SECRET), new Date(Date.now() + OTP_TTL_MS)]
    );
    await sendOtpSms(phone, code);
    res.json({ ok: true, expires_in: Math.round(OTP_TTL_MS / 1000) });
  } catch (e) {
    console.error('OTP REQUEST ERROR:', e.message);
    res.status(502).json({ message: 'Could not send the code. Please try again.' });
  }
});

// POST /api/auth/otp/verify { phone, code, name?, email? }
// Known number → signs in. Unknown number → { needs_signup: true } until name and email are supplied.
// A code never links to an existing email account: only proof of the email would allow that.
router.post('/otp/verify', async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const code = String(req.body?.code ?? '').trim();
  if (!phone || !/^\d{6}$/.test(code)) return res.status(400).json({ message: 'Enter the 6-digit code we sent you' });
  try {
    const row = (await pool.query('SELECT code_hash, expires_at, attempts FROM otp_codes WHERE phone = $1', [phone])).rows[0];
    if (!row || new Date(row.expires_at).getTime() < Date.now() || row.attempts >= OTP_MAX_ATTEMPTS) {
      return res.status(400).json({ message: 'That code has expired. Please request a new one.' });
    }
    if (!otpMatches(phone, code, row.code_hash, process.env.JWT_SECRET)) {
      await pool.query('UPDATE otp_codes SET attempts = attempts + 1 WHERE phone = $1', [phone]);
      return res.status(400).json({ message: 'That code is not correct.' });
    }

    const existing = await pool.query('SELECT id, name, email, role, referral_code FROM users WHERE phone = $1', [phone]);
    let user = existing.rows[0];
    if (user) {
      // Admin accounts must use password + 2FA; a phone code is never enough for them.
      if (user.role !== 'customer') return res.status(403).json({ message: 'Please sign in with your email and password.' });
    } else {
      const name = sanitizeText(req.body?.name, 80);
      const email = String(req.body?.email ?? '').trim().toLowerCase();
      if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.json({ needs_signup: true });
      const taken = await pool.query('SELECT 1 FROM users WHERE email = $1', [email]);
      if (taken.rows.length) return res.status(409).json({ message: 'That email already has an account. Sign in with your password or Google instead.' });
      const hash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
      const myCode = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
      const referredBy = await referrerIdFor(req.body?.referral_code);
      const inserted = await pool.query(
        `INSERT INTO users (name, email, password_hash, referral_code, phone, referred_by) VALUES ($1,$2,$3,$4,$5,$6)
         RETURNING id, name, email, role, referral_code`,
        [name, email, hash, myCode, phone, referredBy]
      );
      user = inserted.rows[0];
    }
    await pool.query('DELETE FROM otp_codes WHERE phone = $1', [phone]);
    res.json({ user, token: tokenFor(user) });
  } catch (e) {
    console.error('OTP VERIFY ERROR:', e.message);
    res.status(500).json({ message: 'Could not verify the code. Please try again.' });
  }
});

router.post('/google', async (req, res) => {
  if (!googleClient) {
    return res.status(503).json({ message: 'Google Sign-In is not configured yet' });
  }

  try {
    const { credential } = req.body;
    if (!credential) return res.status(400).json({ message: 'Missing credential' });

    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: process.env.GOOGLE_CLIENT_ID
    });
    const payload = ticket.getPayload();
    if (!payload?.email) return res.status(400).json({ message: 'Google account has no email' });

    if (payload.email_verified !== true) return res.status(400).json({ message: 'Your Google email address is not verified' });

    const email = payload.email.toLowerCase();
    const googleId = payload.sub;
    const name = payload.name || email.split('@')[0];

    const existing = await pool.query('SELECT id, name, email, role, referral_code FROM users WHERE email = $1', [email]);

    let user;
    if (existing.rows.length) {
      user = existing.rows[0];
      // Admin accounts must use password + 2FA; a Google sign-in is never enough for them.
      if (user.role !== 'customer') return res.status(403).json({ message: 'Please sign in with your email and password.' });
      await pool.query('UPDATE users SET google_id = $1 WHERE id = $2 AND google_id IS NULL', [googleId, user.id]);
    } else {
      const randomPassword = crypto.randomBytes(32).toString('hex');
      const hash = await bcrypt.hash(randomPassword, 12);
      const myCode = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6);

      const referredBy = await referrerIdFor(req.body?.referral_code);
      const { rows } = await pool.query(
        `INSERT INTO users (name, email, password_hash, referral_code, google_id, referred_by)
         VALUES ($1,$2,$3,$4,$5,$6)
         RETURNING id, name, email, role, referral_code`,
        [name, email, hash, myCode, googleId, referredBy]
      );
      user = rows[0];
    }

    res.json({ user, token: tokenFor(user) });
  } catch (e) {
    console.error('GOOGLE SIGN-IN ERROR:', e.message);
    res.status(401).json({ message: 'Could not verify Google sign-in' });
  }
});

router.post('/login', async (req, res) => {

  try {

    const { email, password } = req.body;

    const { rows } = await pool.query(
      'SELECT * FROM users WHERE email=$1',
      [
        email?.toLowerCase()
      ]
    );

    const u = rows[0];

    // Always run one bcrypt comparison so response time doesn't reveal whether the email exists.
    const passwordOk = await bcrypt.compare(
      String(password || ''),
      u?.password_hash || DUMMY_HASH
    );

    if (!u || !passwordOk) {

      logLoginAttempt(email?.toLowerCase(), false, req.ip);
      return res.status(401).json({
        message: 'Invalid email or password'
      });

    }

    logLoginAttempt(email?.toLowerCase(), true, req.ip);

    // Admin accounts with 2FA enabled don't get a real session token
    // yet — just a short-lived pre-auth token that only proves "this
    // request already knew the correct password." The frontend then
    // has to submit a valid TOTP code to /auth/2fa/verify-login to
    // actually get a usable session.
    if (u.role === 'admin' && u.totp_enabled) {
      const preToken = jwt.sign({ id: u.id, stage: '2fa_pending' }, process.env.JWT_SECRET, { expiresIn: '5m' });
      return res.json({ requires_2fa: true, pre_token: preToken });
    }

    res.json({
      user: {
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role
      },
      token: tokenFor(u)
    });

  } catch (e) {

    console.error(e);

    res.status(500).json({
      message: 'Login failed'
    });

  }

});


// =====================================================
// FORGOT PASSWORD
// =====================================================

router.post('/forgot-password', async (req, res) => {

  try {

    const email = req.body.email?.toLowerCase();

    if (!email) {
      return res.status(400).json({
        message: 'Email is required'
      });
    }

    const { rows } = await pool.query(
      'SELECT id, name, email FROM users WHERE email=$1',
      [email]
    );

    const user = rows[0];

    /*
      We return the same message even when the email
      does not exist. This prevents people from
      discovering which emails have accounts.
    */

    if (!user) {

      return res.json({
        message:
          'If an account exists with this email, a password reset link has been sent.'
      });

    }

    // Generate secure random token — the RAW token goes in the email
    // link; only its SHA-256 hash is ever stored. If the database
    // were ever compromised, the leaked rows wouldn't be directly
    // usable reset links.
    const resetToken =
      crypto.randomBytes(32).toString('hex');
    const resetTokenHash =
      crypto.createHash('sha256').update(resetToken).digest('hex');

    // Token expires in 30 minutes
    const expires =
      new Date(Date.now() + 30 * 60 * 1000);

    await pool.query(
      `UPDATE users
       SET reset_token=$1,
           reset_token_expires=$2
       WHERE id=$3`,
      [
        resetTokenHash,
        expires,
        user.id
      ]
    );

    /*
      Your frontend URL.
      Example:
      https://theoffgrid.vercel.app
    */

    const frontendUrl =
      process.env.FRONTEND_URL ||
      'http://localhost:5173';

    const resetLink =
      `${frontendUrl}/reset-password?token=${resetToken}`;

    /*
      EMAIL SENDING
      Sends the reset link via SMTP if configured (see
      server/src/services/email.js). If SMTP isn't configured yet,
      the link is printed to the server console instead, so the flow
      still works end-to-end in development.
    */
    const { subject, html } = passwordResetEmail(resetLink);
    await sendEmail({ to: user.email, subject, html });

    res.json({
      message:
        'If an account exists with this email, a password reset link has been sent.'
    });

  } catch (e) {

    console.error(e);

    res.status(500).json({
      message:
        'Could not process password reset request'
    });

  }

});


// =====================================================
// RESET PASSWORD
// =====================================================

router.post('/reset-password', async (req, res) => {

  try {

    const {
      token,
      password
    } = req.body;

    if (!token || !password) {

      return res.status(400).json({
        message:
          'Reset token and new password are required'
      });

    }

    if (password.length < 12) {

      return res.status(400).json({
        message:
          'Password must be at least 12 characters'
      });

    }

    const submittedTokenHash =
      crypto.createHash('sha256').update(String(token)).digest('hex');

    const { rows } = await pool.query(
      `SELECT *
       FROM users
       WHERE reset_token=$1
       AND reset_token_expires > NOW()`,
      [submittedTokenHash]
    );

    const user = rows[0];

    if (!user) {

      return res.status(400).json({
        message:
          'This password reset link is invalid or has expired'
      });

    }

    const hash =
      await bcrypt.hash(password, 12);

    await pool.query(
      `UPDATE users
       SET password_hash=$1,
           reset_token=NULL,
           reset_token_expires=NULL
       WHERE id=$2`,
      [
        hash,
        user.id
      ]
    );

    res.json({
      message:
        'Password changed successfully. You can now login.'
    });

  } catch (e) {

    console.error(e);

    res.status(500).json({
      message:
        'Could not reset password'
    });

  }

});


// =====================================================
// CURRENT USER (with loyalty points)
// =====================================================

router.get('/me', auth, async (req, res) => {

  const { rows } = await pool.query(
    `SELECT id, name, email, role, loyalty_points, referral_code, totp_enabled
     FROM users
     WHERE id = $1`,
    [req.user.id]
  );

  if (!rows.length) {
    return res.status(404).json({
      message: 'User not found'
    });
  }

  const referralsResult = await pool.query(
    `SELECT COUNT(*)::int AS count
     FROM users
     WHERE referred_by = $1`,
    [req.user.id]
  );

  res.json({
    ...rows[0],
    referral_count: referralsResult.rows[0].count
  });
});

/*
  PATCH /api/auth/me — edit profile (name/email) and/or change password
  in one endpoint. Password change requires the current password.
*/
router.patch('/me', auth, async (req, res) => {
  const { name, email, current_password, new_password } = req.body;

  const userResult = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
  const user = userResult.rows[0];
  if (!user) return res.status(404).json({ message: 'User not found' });

  const sets = [];
  const values = [];

  if (name !== undefined) {
    const trimmed = sanitizeText(name, 100);
    if (!trimmed) return res.status(400).json({ message: 'Name cannot be empty' });
    values.push(trimmed);
    sets.push(`name = $${values.length}`);
  }

  if (email !== undefined) {
    const trimmed = String(email).trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(trimmed)) return res.status(400).json({ message: 'Enter a valid email' });
    if (trimmed !== user.email) {
      const existing = await pool.query('SELECT id FROM users WHERE email = $1 AND id <> $2', [trimmed, user.id]);
      if (existing.rows.length) return res.status(409).json({ message: 'That email is already in use' });
    }
    values.push(trimmed);
    sets.push(`email = $${values.length}`);
  }

  if (new_password) {
    if (!current_password || !(await bcrypt.compare(current_password, user.password_hash))) {
      return res.status(401).json({ message: 'Current password is incorrect' });
    }
    if (String(new_password).length < 12) {
      return res.status(400).json({ message: 'New password must be at least 12 characters' });
    }
    values.push(await bcrypt.hash(new_password, 12));
    sets.push(`password_hash = $${values.length}`);
  }

  if (!sets.length) return res.status(400).json({ message: 'Nothing to update' });

  values.push(req.user.id);
  const { rows } = await pool.query(
    `UPDATE users SET ${sets.join(', ')} WHERE id = $${values.length}
     RETURNING id, name, email, role, loyalty_points, referral_code`,
    values
  );

  res.json(rows[0]);
});

/*
  DELETE /api/auth/me — self-service account deletion.
  Requires the current password as confirmation. Orders are kept for
  accounting/tax records (user_id set NULL rather than cascading
  delete) — everything personal to the account (addresses, wishlist,
  cart, reviews, sessions) is removed.
*/
router.delete('/me', auth, async (req, res) => {
  const { password } = req.body;

  const userResult = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
  const user = userResult.rows[0];
  if (!user) return res.status(404).json({ message: 'User not found' });

  if (!password || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ message: 'Incorrect password' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE orders SET user_id = NULL WHERE user_id = $1', [req.user.id]);
    // users.referred_by has no ON DELETE rule, so a customer who referred a
    // friend could never be deleted (foreign-key error). Detach those
    // referrals first; the friends keep their own accounts.
    await client.query('UPDATE users SET referred_by = NULL WHERE referred_by = $1', [req.user.id]);
    await client.query('DELETE FROM users WHERE id = $1', [req.user.id]);
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('ACCOUNT DELETE ERROR:', e.message);
    res.status(500).json({ message: 'Could not delete account. Some orders or records may still reference it.' });
  } finally {
    client.release();
  }
});


// =====================================================
// ADMIN 2FA (TOTP — Google Authenticator / Authy / etc.)
// =====================================================

// POST /api/auth/2fa/setup — admin only, generates a new secret + QR
// code. Not yet enabled until confirmed via /2fa/enable below.
router.post('/2fa/setup', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin only' });

  const secret = authenticator.generateSecret();
  await pool.query('UPDATE users SET totp_secret = $1, totp_enabled = FALSE WHERE id = $2', [secret, req.user.id]);

  const otpauthUrl = authenticator.keyuri(req.user.email, 'THE OFF GRID Admin', secret);
  const qrDataUrl = await QRCode.toDataURL(otpauthUrl);

  res.json({ secret, qr_code: qrDataUrl });
});

// POST /api/auth/2fa/enable — confirms setup with one valid code
router.post('/2fa/enable', auth, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ message: 'Admin only' });

  const userResult = await pool.query('SELECT totp_secret FROM users WHERE id = $1', [req.user.id]);
  const secret = userResult.rows[0]?.totp_secret;
  if (!secret) return res.status(400).json({ message: 'Run /2fa/setup first' });

  if (!authenticator.check(String(req.body.code || ''), secret)) {
    return res.status(400).json({ message: 'Invalid code — check your authenticator app and try again' });
  }

  await pool.query('UPDATE users SET totp_enabled = TRUE WHERE id = $1', [req.user.id]);
  res.json({ success: true });
});

// POST /api/auth/2fa/disable — requires current password AND a valid code
router.post('/2fa/disable', auth, async (req, res) => {
  const { password, code } = req.body;
  const userResult = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
  const u = userResult.rows[0];

  if (!u || !(await bcrypt.compare(password || '', u.password_hash))) {
    return res.status(401).json({ message: 'Incorrect password' });
  }
  if (!u.totp_secret || !authenticator.check(String(code || ''), u.totp_secret)) {
    return res.status(400).json({ message: 'Invalid authenticator code' });
  }

  await pool.query('UPDATE users SET totp_secret = NULL, totp_enabled = FALSE WHERE id = $1', [req.user.id]);
  res.json({ success: true });
});

// POST /api/auth/2fa/verify-login — second step of login for admins with 2FA on
router.post('/2fa/verify-login', async (req, res) => {
  const { pre_token, code } = req.body;

  let payload;
  try {
    payload = jwt.verify(pre_token, process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ message: 'This login attempt has expired — please sign in again' });
  }
  if (payload.stage !== '2fa_pending') {
    return res.status(400).json({ message: 'Invalid verification request' });
  }

  const userResult = await pool.query('SELECT * FROM users WHERE id = $1', [payload.id]);
  const u = userResult.rows[0];
  if (!u || !u.totp_enabled || !u.totp_secret) {
    return res.status(400).json({ message: 'Two-factor authentication is not active on this account' });
  }
  if (!authenticator.check(String(code || ''), u.totp_secret)) {
    return res.status(401).json({ message: 'Invalid authenticator code' });
  }

  res.json({
    user: { id: u.id, name: u.name, email: u.email, role: u.role },
    token: tokenFor(u)
  });
});


export default router;
