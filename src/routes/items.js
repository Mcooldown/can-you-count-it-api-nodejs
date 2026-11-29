import { Hono } from 'hono';
import { parseIntStrict } from '../lib/validation.js';
import { requireAuth } from '../middleware/requireAuth.js';

export const itemRoutes = new Hono();

itemRoutes.use('*', requireAuth);

itemRoutes.post('/get-all-items', async (c) => {
  const { results } = await c.env.DB.prepare('SELECT * FROM items ORDER BY id ASC').all();
  return c.json({ success: true, items: results });
});

itemRoutes.post('/get-item-by-id', async (c) => {
  const body = c.get('body') || {};
  const itemId = parseIntStrict(body.item_id);
  const item =
    itemId !== null
      ? await c.env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(itemId).first()
      : null;

  return c.json({ success: true, item: item ?? null });
});
