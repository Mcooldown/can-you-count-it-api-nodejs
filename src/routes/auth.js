import { Hono } from 'hono';
import {
  hashPassword,
  signJwt,
  USER_PUBLIC_COLUMNS,
  verifyPassword,
} from '../lib/auth.js';
import { parseBody } from '../lib/body.js';
import { validate } from '../lib/validation.js';
import { requireAuth } from '../middleware/requireAuth.js';

export const authRoutes = new Hono();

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

  const existingUsername = await c.env.DB.prepare('SELECT id FROM users WHERE username = ?')
    .bind(username)
    .first();
  if (existingUsername) {
    return c.json(
      { success: false, errors: { username: ['The username has already been taken.'] } },
      400
    );
  }

  const existingEmail = await c.env.DB.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?)')
    .bind(email)
    .first();
  if (existingEmail) {
    return c.json(
      { success: false, errors: { email: ['The email has already been taken.'] } },
      400
    );
  }

  const passwordHash = await hashPassword(body.password);
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

  const result = await c.env.DB.prepare(
    `INSERT INTO users (username, email, password, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(username, email, passwordHash, now, now)
    .run();

  const userId = result.meta?.last_row_id;
  const user = await c.env.DB.prepare(`SELECT ${USER_PUBLIC_COLUMNS} FROM users WHERE id = ?`)
    .bind(userId)
    .first();

  return c.json({ success: true, user });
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

  // Opportunistically prune expired tokens to keep the table compact
  await c.env.DB.prepare('DELETE FROM revoked_tokens WHERE expires_at < ?').bind(now).run();

  return c.json({ success: true, message: 'User has been logged out' });
});

authRoutes.post('/get-auth-user', requireAuth, (c) => {
  return c.json({ success: true, user: c.get('user') });
});

async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function generateOtpCode() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(100000 + (arr[0] % 900000));
}

async function sendResetEmailViaResend({ apiKey, fromEmail, toEmail, username, code }) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [toEmail],
      subject: 'Can You Count It? - Password Reset Code',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
          <h2 style="color: #0b1120; margin-bottom: 8px;">Password Reset Request</h2>
          <p style="color: #334155;">Hi <strong>${username}</strong>,</p>
          <p style="color: #334155;">Use the verification code below to reset your password. It expires in <strong>15 minutes</strong>.</p>
          <div style="font-size: 32px; font-weight: bold; letter-spacing: 6px; padding: 16px; background: #f1f5f9; border-radius: 10px; text-align: center; color: #0f172a; margin: 20px 0;">
            ${code}
          </div>
          <p style="color: #64748b; font-size: 13px;">If you did not request this reset, you can safely ignore this email.</p>
        </div>
      `,
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Email delivery failed (${response.status}): ${errText}`);
  }
}

authRoutes.post('/forgot-password', async (c) => {
  const body = await parseBody(c);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';

  const { valid, errors } = validate({ email }, { email: { required: true, type: 'email' } });
  if (!valid) {
    return c.json({ success: false, errors }, 400);
  }

  const customSender = typeof c.env.EMAIL_SENDER === 'function' ? c.env.EMAIL_SENDER : null;
  if (!customSender && !c.env.RESEND_API_KEY) {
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
    const code = generateOtpCode();
    const codeHash = await sha256Hex(code);
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAt = nowSec + 15 * 60;

    await c.env.DB.prepare('DELETE FROM password_resets WHERE user_id = ? AND used_at IS NULL')
      .bind(user.id)
      .run();

    await c.env.DB.prepare(
      'INSERT INTO password_resets (user_id, email, code_hash, expires_at) VALUES (?, ?, ?, ?)'
    )
      .bind(user.id, user.email, codeHash, expiresAt)
      .run();

    const fromEmail = c.env.RESEND_FROM_EMAIL || 'Can You Count It <onboarding@resend.dev>';
    if (customSender) {
      await customSender({ toEmail: user.email, username: user.username, code });
    } else {
      await sendResetEmailViaResend({
        apiKey: c.env.RESEND_API_KEY,
        fromEmail,
        toEmail: user.email,
        username: user.username,
        code,
      });
    }
  }

  return c.json({
    success: true,
    message: 'If that email is registered, a 6-digit reset code has been sent.',
  });
});

async function findValidResetRecord(db, email, code) {
  const nowSec = Math.floor(Date.now() / 1000);
  const codeHash = await sha256Hex(code);
  return db
    .prepare(
      `SELECT id, user_id
       FROM password_resets
       WHERE LOWER(email) = LOWER(?) AND code_hash = ? AND used_at IS NULL AND expires_at >= ?
       ORDER BY id DESC
       LIMIT 1`
    )
    .bind(email, codeHash, nowSec)
    .first();
}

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

  const resetRecord = await findValidResetRecord(c.env.DB, email, code);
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

  const resetRecord = await findValidResetRecord(c.env.DB, email, code);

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
