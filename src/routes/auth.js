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
