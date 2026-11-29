import { Hono } from 'hono';
import { parseBody } from '../lib/body.js';
import { parseIntStrict } from '../lib/validation.js';

export const levelRoutes = new Hono();

levelRoutes.on(['GET', 'POST'], '/get-all-levels', async (c) => {
  const { results } = await c.env.DB.prepare('SELECT * FROM levels ORDER BY id ASC').all();
  return c.json({ success: true, levels: results });
});

levelRoutes.on(['GET', 'POST'], '/get-level-by-id', async (c) => {
  const body = c.req.method === 'POST' ? await parseBody(c) : {};
  const levelId = parseIntStrict(body.level_id ?? c.req.query('level_id'));
  const level =
    levelId !== null
      ? await c.env.DB.prepare('SELECT * FROM levels WHERE id = ?').bind(levelId).first()
      : null;

  return c.json({ success: true, level: level ?? null });
});
