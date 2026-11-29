import { extractToken, USER_PUBLIC_COLUMNS, verifyJwt } from '../lib/auth.js';
import { parseBody } from '../lib/body.js';

/**
 * Authenticate the incoming request via JWT and check the revoked_tokens blacklist.
 * Stores `user`, `jwtPayload`, and parsed `body` on the Hono context.
 * @param {import('hono').Context} c
 * @param {import('hono').Next} next
 */
export async function requireAuth(c, next) {
  const secret = c.env.JWT_SECRET;
  if (!secret) {
    return c.json({ success: false, message: 'JWT_SECRET is not configured' }, 500);
  }

  const body = await parseBody(c);
  c.set('body', body);

  const token = extractToken(c, body);
  if (!token) {
    return c.json({ success: false, message: 'Token not provided' }, 401);
  }

  try {
    const payload = await verifyJwt(token, secret);
    const jti = typeof payload.jti === 'string' ? payload.jti : null;
    const sub = payload.sub;

    if (!sub || !jti) {
      return c.json({ success: false, message: 'Invalid token claims' }, 401);
    }

    const revoked = await c.env.DB.prepare('SELECT jti FROM revoked_tokens WHERE jti = ?')
      .bind(jti)
      .first();

    if (revoked) {
      return c.json({ success: false, message: 'The token has been blacklisted' }, 401);
    }

    const user = await c.env.DB.prepare(`SELECT ${USER_PUBLIC_COLUMNS} FROM users WHERE id = ?`)
      .bind(sub)
      .first();

    if (!user) {
      return c.json({ success: false, message: 'User not found' }, 401);
    }

    c.set('user', user);
    c.set('jwtPayload', payload);
    return next();
  } catch (err) {
    return c.json(
      { success: false, message: err instanceof Error ? err.message : 'Unauthorized' },
      401
    );
  }
}
