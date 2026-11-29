import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { authRoutes } from './routes/auth.js';
import { itemRoutes } from './routes/items.js';
import { levelRoutes } from './routes/levels.js';
import { scoreRoutes } from './routes/scores.js';
import { userItemRoutes } from './routes/userItems.js';

/**
 * Create the Hono application shared by both Cloudflare Workers and Node.js.
 * @returns {Hono}
 */
export function createApp() {
  const app = new Hono();

  app.use(
    '/api/*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    })
  );

  app.get('/', (c) => c.json({ name: 'can-you-count-it-api', status: 'ok' }));
  app.get('/api/health', (c) => c.json({ success: true, status: 'ok' }));

  app.route('/api', authRoutes);
  app.route('/api', levelRoutes);
  app.route('/api', scoreRoutes);
  app.route('/api', itemRoutes);
  app.route('/api', userItemRoutes);

  app.onError((err, c) => {
    return c.json(
      { success: false, message: err instanceof Error ? err.message : 'Internal server error' },
      500
    );
  });

  app.notFound((c) => c.json({ success: false, message: 'Route not found' }, 404));

  return app;
}
