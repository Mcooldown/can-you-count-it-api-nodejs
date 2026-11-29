import { Hono } from 'hono';
import { parseIntStrict, validate } from '../lib/validation.js';
import { requireAuth } from '../middleware/requireAuth.js';

export const userItemRoutes = new Hono();

userItemRoutes.use('*', requireAuth);

userItemRoutes.post('/get-all-user-items', async (c) => {
  const user = c.get('user');
  const { results } = await c.env.DB.prepare(
    'SELECT * FROM user_items WHERE user_id = ? ORDER BY id ASC'
  )
    .bind(user.id)
    .all();

  return c.json({ success: true, userItems: results });
});

userItemRoutes.post('/add-user-item', async (c) => {
  const user = c.get('user');
  const body = c.get('body') || {};

  const { valid, errors } = validate(body, {
    item_id: { required: true, type: 'integer' },
  });

  if (!valid) {
    return c.json({ success: false, errors }, 400);
  }

  const itemId = parseIntStrict(body.item_id);
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

  const item = await c.env.DB.prepare('SELECT id, cost FROM items WHERE id = ?')
    .bind(itemId)
    .first();
  if (!item) {
    return c.json({ success: false, message: 'User or item not found' }, 404);
  }

  // Atomically deduct coins only if the user has sufficient balance
  const deductResult = await c.env.DB.prepare(
    'UPDATE users SET coins = coins - ?, updated_at = ? WHERE id = ? AND coins >= ?'
  )
    .bind(item.cost, now, user.id, item.cost)
    .run();

  if (!deductResult.meta || deductResult.meta.changes === 0) {
    return c.json({ success: false, message: 'Insufficient coins' }, 400);
  }

  const existing = await c.env.DB.prepare(
    'SELECT * FROM user_items WHERE user_id = ? AND item_id = ?'
  )
    .bind(user.id, itemId)
    .first();

  let userItem;
  if (existing) {
    const nextQty = existing.quantity + 1;
    await c.env.DB.prepare('UPDATE user_items SET quantity = ?, updated_at = ? WHERE id = ?')
      .bind(nextQty, now, existing.id)
      .run();
    userItem = await c.env.DB.prepare('SELECT * FROM user_items WHERE id = ?')
      .bind(existing.id)
      .first();
  } else {
    const result = await c.env.DB.prepare(
      `INSERT INTO user_items (user_id, item_id, quantity, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?)`
    )
      .bind(user.id, itemId, now, now)
      .run();

    userItem = await c.env.DB.prepare('SELECT * FROM user_items WHERE id = ?')
      .bind(result.meta?.last_row_id)
      .first();
  }

  const updatedUser = await c.env.DB.prepare('SELECT coins FROM users WHERE id = ?')
    .bind(user.id)
    .first();

  return c.json({
    success: true,
    user_item: userItem,
    coins: updatedUser ? updatedUser.coins : 0,
  });
});

userItemRoutes.post('/use-user-item', async (c) => {
  const user = c.get('user');
  const body = c.get('body') || {};

  const { valid, errors } = validate(body, {
    item_id: { required: true, type: 'integer' },
  });

  if (!valid) {
    return c.json({ success: false, errors }, 400);
  }

  const itemId = parseIntStrict(body.item_id);
  const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : '';

  const [existing, item] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM user_items WHERE user_id = ? AND item_id = ?')
      .bind(user.id, itemId)
      .first(),
    c.env.DB.prepare('SELECT id, type, number FROM items WHERE id = ?').bind(itemId).first(),
  ]);

  if (!existing) {
    return c.json({ success: false, message: 'User item not found' }, 404);
  }

  const nextQty = existing.quantity - 1;
  if (nextQty <= 0) {
    await c.env.DB.prepare('DELETE FROM user_items WHERE id = ?').bind(existing.id).run();
  } else {
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    await c.env.DB.prepare('UPDATE user_items SET quantity = ?, updated_at = ? WHERE id = ?')
      .bind(nextQty, now, existing.id)
      .run();
  }

  if (sessionId && item) {
    const session = await c.env.DB.prepare(
      'SELECT id, started_at, finished_at FROM game_sessions WHERE id = ? AND user_id = ?'
    )
      .bind(sessionId, user.id)
      .first();

    if (session && session.finished_at === null) {
      const usedAtMs = Math.max(0, Date.now() - session.started_at);
      await c.env.DB.prepare(
        `INSERT INTO session_item_uses (session_id, user_id, item_id, item_type, duration_seconds, used_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
        .bind(session.id, user.id, item.id, item.type, item.number, usedAtMs)
        .run();
    }
  }

  return c.json({ success: true, message: 'User item used' });
});
