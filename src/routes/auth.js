import { Hono } from 'hono';
import {
  hashPassword,
  signJwt,
  USER_PUBLIC_COLUMNS,
  verifyPassword,
} from '../lib/auth.js';
import { parseBody } from '../lib/body.js';
import {
  deliverEmail,
  findValidOtpRecord,
  generateOtpCode,
  issueOtpEmail,
  sha256Hex,
} from '../lib/email.js';
import { validate } from '../lib/validation.js';
import { requireAuth } from '../middleware/requireAuth.js';

export const authRoutes = new Hono();

function hasEmailService(env) {
  return typeof env.EMAIL_SENDER === 'function' || Boolean(env.RESEND_API_KEY);
}

async function sendRegistrationCode(env, { username, email, code }) {
  return deliverEmail(env, {
    purpose: 'verify-email',
    toEmail: email,
    username,
    code,
    subject: 'Can You Count It? - Verify Your Email',
    heading: 'Complete Your Registration',
    bodyText: 'Enter the 6-digit verification code below to create your account.',
  });
}

authRoutes.post('/add-user', async (c) => {
  const body = await parseBody(c);
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';

  const { valid, errors } = validate(
    { ...body, username, email },
    {
      username: { required: true, type: 'string' },
      email: { required: true, type: 'email' },
      password: { required: true, type: 'string', min: 6, max: 50 },
    }
  );

  if (!valid) {
    return c.json({ success: false, errors }, 400);
  }

  if (!hasEmailService(c.env)) {
    return c.json(
      { success: false, message: 'Email service (RESEND_API_KEY) is not configured' },
      503
    );
  }

  const existingUsername = await c.env.DB.prepare('SELECT id FROM users WHERE username = ?')
    .bind(username)
    .first();
  if (existingUsername) {
    return c.json(
      { success: false, errors: { username: ['The username has already been taken.'] } },
      400
    );
  }

  const existingEmail = await c.env.DB.prepare(
    'SELECT id FROM users WHERE LOWER(email) = LOWER(?)'
  )
    .bind(email)
    .first();
  if (existingEmail) {
    return c.json(
      { success: false, errors: { email: ['The email has already been taken.'] } },
      400
    );
  }

  const passwordHash = await hashPassword(body.password);
  const code = generateOtpCode();
  const codeHash = await sha256Hex(code);
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt = nowSec + 15 * 60;

  // Clean up expired pending registrations and any previous pending entry for this email
  await c.env.DB.prepare(
    'DELETE FROM pending_registrations WHERE LOWER(email) = LOWER(?) OR expires_at < ?'
  )
    .bind(email, nowSec)
    .run();

  await c.env.DB.prepare(
    `INSERT INTO pending_registrations (username, email, password_hash, code_hash, expires_at)
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(username, email, passwordHash, codeHash, expiresAt)
    .run();

  await sendRegistrationCode(c.env, { username, email, code });

  return c.json({
    success: true,
    verification_required: true,
    email,
    message: 'Verification code sent to your email. Verify to finish creating your account.',
  });
});

authRoutes.post('/verify-email', async (c) => {
  const body = await parseBody(c);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const code = typeof body.code === 'string' ? body.code.trim() : '';

  const { valid, errors } = validate(
    { email, code },
    {
      email: { required: true, type: 'email' },
      code: { required: true, type: 'string', min: 6, max: 6 },
    }
  );

  if (!valid) {
    return c.json({ success: false, errors }, 400);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const codeHash = await sha256Hex(code);

  const pending = await c.env.DB.prepare(
    `SELECT id, username, email, password_hash
     FROM pending_registrations
     WHERE LOWER(email) = LOWER(?) AND code_hash = ? AND expires_at >= ?
     ORDER BY id DESC
     LIMIT 1`
  )
    .bind(email, codeHash, nowSec)
    .first();

  if (!pending) {
    return c.json({ success: false, message: 'Invalid or expired verification code' }, 400);
  }

  const [takenUsername, takenEmail] = await Promise.all([
    c.env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(pending.username).first(),
    c.env.DB.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?)')
      .bind(pending.email)
      .first(),
  ]);

  if (takenUsername || takenEmail) {
    await c.env.DB.prepare('DELETE FROM pending_registrations WHERE id = ?').bind(pending.id).run();
    return c.json(
      {
        success: false,
        message: 'Username or email is already registered. Please sign up again.',
      },
      400
    );
  }

  const secret = c.env.JWT_SECRET;
  if (!secret) {
    return c.json({ success: false, message: 'JWT_SECRET is not configured' }, 500);
  }

  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const insertResult = await c.env.DB.prepare(
    `INSERT INTO users (username, email, password, target_exp, email_verified_at, created_at, updated_at)
     VALUES (?, ?, ?, 300, ?, ?, ?)`
  )
    .bind(pending.username, pending.email, pending.password_hash, nowIso, nowIso, nowIso)
    .run();

  await c.env.DB.prepare('DELETE FROM pending_registrations WHERE id = ?').bind(pending.id).run();

  const userId = insertResult.meta?.last_row_id;
  const user = await c.env.DB.prepare(`SELECT ${USER_PUBLIC_COLUMNS} FROM users WHERE id = ?`)
    .bind(userId)
    .first();

  const ttlSeconds = Number.parseInt(c.env.JWT_TTL_SECONDS || '3600', 10) || 3600;
  const token = await signJwt(user.id, secret, ttlSeconds);

  return c.json({
    success: true,
    message: 'Email verified and account created!',
    token,
    user,
  });
});

authRoutes.post('/resend-verification', async (c) => {
  const body = await parseBody(c);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';

  const { valid, errors } = validate({ email }, { email: { required: true, type: 'email' } });
  if (!valid) {
    return c.json({ success: false, errors }, 400);
  }

  if (!hasEmailService(c.env)) {
    return c.json(
      { success: false, message: 'Email service (RESEND_API_KEY) is not configured' },
      503
    );
  }

  const pending = await c.env.DB.prepare(
    'SELECT id, username, email FROM pending_registrations WHERE LOWER(email) = LOWER(?)'
  )
    .bind(email)
    .first();

  if (pending) {
    const code = generateOtpCode();
    const codeHash = await sha256Hex(code);
    const expiresAt = Math.floor(Date.now() / 1000) + 15 * 60;

    await c.env.DB.prepare(
      'UPDATE pending_registrations SET code_hash = ?, expires_at = ? WHERE id = ?'
    )
      .bind(codeHash, expiresAt, pending.id)
      .run();

    await sendRegistrationCode(c.env, {
      username: pending.username,
      email: pending.email,
      code,
    });
  }

  return c.json({
    success: true,
    message: 'If that registration is pending, a new verification code has been sent.',
  });
});

authRoutes.post('/authenticate-user', async (c) => {
  const body = await parseBody(c);
  const rawIdentifier = body.identifier ?? body.username ?? body.email;
  const identifier = typeof rawIdentifier === 'string' ? rawIdentifier.trim() : rawIdentifier;

  const { valid, errors } = validate(
    { ...body, username: identifier },
    {
      username: { required: true, type: 'string' },
      password: { required: true, type: 'string' },
    }
  );

  if (!valid) {
    return c.json({ success: false, errors }, 400);
  }

  const secret = c.env.JWT_SECRET;
  if (!secret) {
    return c.json({ success: false, message: 'JWT_SECRET is not configured' }, 500);
  }

  const user = await c.env.DB.prepare(
    'SELECT id, password FROM users WHERE username = ? OR LOWER(email) = LOWER(?)'
  )
    .bind(identifier, identifier)
    .first();

  if (!user || !(await verifyPassword(body.password, user.password))) {
    return c.json({ success: false, message: 'Invalid credentials' }, 401);
  }

  const ttlSeconds = Number.parseInt(c.env.JWT_TTL_SECONDS || '3600', 10) || 3600;
  const token = await signJwt(user.id, secret, ttlSeconds);

  return c.json({ success: true, token });
});

authRoutes.post('/logout', requireAuth, async (c) => {
  const payload = c.get('jwtPayload');
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = typeof payload.exp === 'number' ? payload.exp : now + 3600;

  await c.env.DB.prepare(
    'INSERT OR IGNORE INTO revoked_tokens (jti, expires_at) VALUES (?, ?)'
  )
    .bind(payload.jti, expiresAt)
    .run();

  await c.env.DB.prepare('DELETE FROM revoked_tokens WHERE expires_at < ?').bind(now).run();

  return c.json({ success: true, message: 'User has been logged out' });
});

authRoutes.post('/get-auth-user', requireAuth, (c) => {
  return c.json({ success: true, user: c.get('user') });
});

authRoutes.post('/forgot-password', async (c) => {
  const body = await parseBody(c);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';

  const { valid, errors } = validate({ email }, { email: { required: true, type: 'email' } });
  if (!valid) {
    return c.json({ success: false, errors }, 400);
  }

  if (!hasEmailService(c.env)) {
    return c.json(
      { success: false, message: 'Email service (RESEND_API_KEY) is not configured' },
      503
    );
  }

  const user = await c.env.DB.prepare(
    'SELECT id, username, email FROM users WHERE LOWER(email) = LOWER(?)'
  )
    .bind(email)
    .first();

  if (user) {
    await issueOtpEmail(c.env, {
      table: 'password_resets',
      user,
      purpose: 'forgot-password',
      subject: 'Can You Count It? - Password Reset Code',
      heading: 'Password Reset Request',
      bodyText: 'Use the verification code below to reset your password.',
    });
  }

  return c.json({
    success: true,
    message: 'If that email is registered, a 6-digit reset code has been sent.',
  });
});

authRoutes.post('/verify-reset-code', async (c) => {
  const body = await parseBody(c);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const code = typeof body.code === 'string' ? body.code.trim() : '';

  const { valid, errors } = validate(
    { email, code },
    {
      email: { required: true, type: 'email' },
      code: { required: true, type: 'string', min: 6, max: 6 },
    }
  );

  if (!valid) {
    return c.json({ success: false, errors }, 400);
  }

  const resetRecord = await findValidOtpRecord(c.env.DB, 'password_resets', email, code);
  if (!resetRecord) {
    return c.json({ success: false, message: 'Invalid or expired reset code' }, 400);
  }

  return c.json({ success: true, message: 'Reset code verified' });
});

authRoutes.post('/reset-password', async (c) => {
  const body = await parseBody(c);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const code = typeof body.code === 'string' ? body.code.trim() : '';

  const { valid, errors } = validate(
    { email, code, password: body.password },
    {
      email: { required: true, type: 'email' },
      code: { required: true, type: 'string', min: 6, max: 6 },
      password: { required: true, type: 'string', min: 6, max: 50 },
    }
  );

  if (!valid) {
    return c.json({ success: false, errors }, 400);
  }

  const resetRecord = await findValidOtpRecord(c.env.DB, 'password_resets', email, code);
  if (!resetRecord) {
    return c.json({ success: false, message: 'Invalid or expired reset code' }, 400);
  }

  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const passwordHash = await hashPassword(body.password);

  await c.env.DB.prepare('UPDATE users SET password = ?, updated_at = ? WHERE id = ?')
    .bind(passwordHash, nowIso, resetRecord.user_id)
    .run();

  await c.env.DB.prepare('UPDATE password_resets SET used_at = ? WHERE id = ?')
    .bind(nowIso, resetRecord.id)
    .run();

  return c.json({
    success: true,
    message: 'Password has been reset successfully. Please sign in.',
  });
});
