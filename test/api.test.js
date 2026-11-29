import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { applyMigrations } from '../src/db/migrate.js';
import { createSqliteD1Adapter } from '../src/db/sqlite-adapter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '..', 'migrations');

describe('can-you-count-it-api-nodejs integration tests', () => {
  let db;
  let app;
  let env;
  let token;
  let userId;

  before(() => {
    db = createSqliteD1Adapter(':memory:');
    applyMigrations(db, migrationsDir);
    app = createApp();
    env = {
      DB: db,
      JWT_SECRET: 'test-jwt-secret-key-at-least-32-chars',
      JWT_TTL_SECONDS: '3600',
      sentEmails: [],
      EMAIL_SENDER: async (payload) => {
        env.sentEmails.push(payload);
      },
    };
  });

  after(() => {
    db.close();
  });

  async function postJson(urlPath, body = {}, authToken = token) {
    const headers = { 'Content-Type': 'application/json' };
    if (authToken) {
      headers.Authorization = `Bearer ${authToken}`;
    }
    const req = new Request(`http://localhost${urlPath}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const res = await app.fetch(req, env);
    const json = await res.json();
    return { status: res.status, json, headers: res.headers };
  }

  it('returns health check and CORS headers', async () => {
    const req = new Request('http://localhost/api/health', {
      method: 'GET',
      headers: { Origin: 'https://example.com' },
    });
    const res = await app.fetch(req, env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const json = await res.json();
    assert.deepEqual(json, { success: true, status: 'ok' });
  });

  it('validates and registers a new user via /api/add-user', async () => {
    const bad = await postJson('/api/add-user', { username: 'a', email: 'not-an-email', password: '123' }, null);
    assert.equal(bad.status, 400);
    assert.equal(bad.json.success, false);
    assert.ok(bad.json.errors.email);
    assert.ok(bad.json.errors.password);

    const created = await postJson(
      '/api/add-user',
      {
        username: 'player1',
        email: 'player1@example.com',
        password: 'secret123',
      },
      null
    );
    assert.equal(created.status, 200);
    assert.equal(created.json.success, true);
    assert.equal(created.json.user.username, 'player1');
    assert.equal(created.json.user.password, undefined);
    userId = created.json.user.id;

    const dup = await postJson(
      '/api/add-user',
      { username: 'player1', email: 'other@example.com', password: 'secret123' },
      null
    );
    assert.equal(dup.status, 400);
    assert.ok(dup.json.errors.username);
  });

  it('authenticates user and fetches profile via /api/authenticate-user and /api/get-auth-user', async () => {
    const invalid = await postJson(
      '/api/authenticate-user',
      { username: 'player1', password: 'wrongpassword' },
      null
    );
    assert.equal(invalid.status, 401);

    const loginByEmail = await postJson(
      '/api/authenticate-user',
      { username: 'PLAYER1@EXAMPLE.COM', password: 'secret123' },
      null
    );
    assert.equal(loginByEmail.status, 200);
    assert.equal(loginByEmail.json.success, true);

    const login = await postJson(
      '/api/authenticate-user',
      { username: 'player1', password: 'secret123' },
      null
    );
    assert.equal(login.status, 200);
    assert.equal(login.json.success, true);
    assert.equal(typeof login.json.token, 'string');
    token = login.json.token;

    const me = await postJson('/api/get-auth-user', {});
    assert.equal(me.status, 200);
    assert.equal(me.json.user.id, userId);
    assert.equal(me.json.user.username, 'player1');
  });

  it('returns seeded levels publicly without auth and seeded items with auth', async () => {
    const levelsRes = await postJson('/api/get-all-levels', {}, null);
    assert.equal(levelsRes.status, 200);
    assert.equal(levelsRes.json.levels.length, 5);

    const levelsGetRes = await app.fetch(new Request('http://localhost/api/get-all-levels'), env);
    assert.equal(levelsGetRes.status, 200);
    assert.equal((await levelsGetRes.json()).levels.length, 5);

    const levelById = await postJson('/api/get-level-by-id', { level_id: 2 }, null);
    assert.equal(levelById.status, 200);
    assert.equal(levelById.json.level.name, 'Intermediate');

    const levelByIdGet = await app.fetch(
      new Request('http://localhost/api/get-level-by-id?level_id=2'),
      env
    );
    assert.equal(levelByIdGet.status, 200);
    assert.equal((await levelByIdGet.json()).level.name, 'Intermediate');

    const itemsRes = await postJson('/api/get-all-items', {});
    assert.equal(itemsRes.status, 200);
    assert.equal(itemsRes.json.items.length, 6);

    const itemById = await postJson('/api/get-item-by-id', { item_id: 1 });
    assert.equal(itemById.status, 200);
    assert.equal(itemById.json.item.type, 'FREEZE');
    assert.equal(itemById.json.item.name, 'Freeze Time (5 seconds)');
    assert.equal(itemById.json.item.description, 'Freeze Time interval for 5 seconds');
    assert.equal(itemById.json.item.number, 5);

    const item5 = await postJson('/api/get-item-by-id', { item_id: 5 });
    assert.equal(item5.status, 200);
    assert.equal(item5.json.item.name, 'Number Manipulation (10 seconds)');
    assert.equal(item5.json.item.description, 'Guarantee the result between 0-10 for 10 seconds');
    assert.equal(item5.json.item.number, 10);
  });

  it('requires auth for /api/add-score and allows public score queries', async () => {
    const unauthAdd = await postJson('/api/add-score', { user_id: userId, level_id: 1, score: 999 }, null);
    assert.equal(unauthAdd.status, 401);
    assert.equal(unauthAdd.json.success, false);

    const missing = await postJson('/api/add-score', { user_id: userId, level_id: 999, score: 100 });
    assert.equal(missing.status, 404);

    const added1 = await postJson('/api/add-score', { user_id: userId, level_id: 1, score: 120 });
    assert.equal(added1.status, 200);
    assert.equal(added1.json.score.points, 120);
    assert.equal(added1.json.rewards.earned_coins, 120);
    assert.equal(added1.json.rewards.earned_exp, 120);
    assert.equal(added1.json.rewards.leveled_up, false);
    assert.equal(added1.json.user.coins, 120);
    assert.equal(added1.json.user.current_exp, 120);

    const added2 = await postJson('/api/add-score', { user_id: userId, level_id: 1, score: 450 });
    assert.equal(added2.status, 200);
    assert.equal(added2.json.rewards.leveled_up, true);
    assert.equal(added2.json.user.level, 2);
    assert.equal(added2.json.user.current_exp, 70);
    assert.equal(added2.json.user.target_exp, 1000);
    assert.equal(added2.json.user.coins, 570);

    const byId = await postJson('/api/get-scores-by-id', { score_id: added1.json.score.id }, null);
    assert.equal(byId.status, 200);
    assert.equal(byId.json.score.points, 120);

    const byLevel = await postJson('/api/get-scores-by-level-id', { level_id: 1, total: 1 }, null);
    assert.equal(byLevel.status, 200);
    assert.equal(byLevel.json.scores.length, 1);
    assert.equal(byLevel.json.scores[0].points, 450);
    assert.equal(byLevel.json.scores[0].user.username, 'player1');
    assert.equal(byLevel.json.scores[0].level.name, 'Beginner');

    const byLevelGet = await app.fetch(
      new Request('http://localhost/api/get-scores-by-level-id?level_id=1&total=2'),
      env
    );
    assert.equal(byLevelGet.status, 200);
    const byLevelGetJson = await byLevelGet.json();
    assert.equal(byLevelGetJson.scores.length, 2);
    assert.deepEqual(
      byLevelGetJson.scores.map((s) => s.points),
      [450, 120]
    );

    const byUser = await postJson('/api/get-scores-by-user-id', { user_id: userId }, null);
    assert.equal(byUser.status, 200);
    assert.deepEqual(
      byUser.json.scores.map((s) => s.points),
      [450, 120]
    );
  });

  it('adds, lists, and consumes user items with coin validation', async () => {
    const expensive = await postJson('/api/add-user-item', { item_id: 2 });
    assert.equal(expensive.status, 400);
    assert.equal(expensive.json.message, 'Insufficient coins');

    // Grant test coins to player1 before purchasing two 300-coin items
    await db.prepare('UPDATE users SET coins = ? WHERE id = ?').bind(1000, userId).run();

    const add1 = await postJson('/api/add-user-item', { item_id: 1 });
    assert.equal(add1.status, 200);
    assert.equal(add1.json.user_item.quantity, 1);
    assert.equal(add1.json.coins, 700);

    const add2 = await postJson('/api/add-user-item', { item_id: 1 });
    assert.equal(add2.status, 200);
    assert.equal(add2.json.user_item.quantity, 2);
    assert.equal(add2.json.coins, 400);

    const list = await postJson('/api/get-all-user-items', {});
    assert.equal(list.status, 200);
    assert.equal(list.json.userItems.length, 1);
    assert.equal(list.json.userItems[0].quantity, 2);

    const use1 = await postJson('/api/use-user-item', { item_id: 1 });
    assert.equal(use1.status, 200);

    const listAfterUse1 = await postJson('/api/get-all-user-items', {});
    assert.equal(listAfterUse1.json.userItems[0].quantity, 1);

    const use2 = await postJson('/api/use-user-item', { item_id: 1 });
    assert.equal(use2.status, 200);

    const listAfterUse2 = await postJson('/api/get-all-user-items', {});
    assert.equal(listAfterUse2.json.userItems.length, 0);

    const useMissing = await postJson('/api/use-user-item', { item_id: 1 });
    assert.equal(useMissing.status, 404);
  });

  it('supports forgot-password, verify-reset-code, and reset-password with OTP', async () => {
    const forgot = await postJson(
      '/api/forgot-password',
      { email: 'player1@example.com' },
      null
    );
    assert.equal(forgot.status, 200);
    assert.equal(env.sentEmails.length, 1);
    const otpCode = env.sentEmails[0].code;
    assert.match(otpCode, /^\d{6}$/);

    const badVerify = await postJson(
      '/api/verify-reset-code',
      { email: 'player1@example.com', code: '000000' },
      null
    );
    assert.equal(badVerify.status, 400);

    const goodVerify = await postJson(
      '/api/verify-reset-code',
      { email: 'player1@example.com', code: otpCode },
      null
    );
    assert.equal(goodVerify.status, 200);

    const badReset = await postJson(
      '/api/reset-password',
      {
        email: 'player1@example.com',
        code: '000000',
        password: 'newpassword123',
      },
      null
    );
    assert.equal(badReset.status, 400);

    const goodReset = await postJson(
      '/api/reset-password',
      {
        email: 'player1@example.com',
        code: otpCode,
        password: 'newpassword123',
      },
      null
    );
    assert.equal(goodReset.status, 200);

    const oldLogin = await postJson(
      '/api/authenticate-user',
      { username: 'player1', password: 'secret123' },
      null
    );
    assert.equal(oldLogin.status, 401);

    const newLogin = await postJson(
      '/api/authenticate-user',
      { username: 'player1@example.com', password: 'newpassword123' },
      null
    );
    assert.equal(newLogin.status, 200);
    assert.equal(typeof newLogin.json.token, 'string');
  });

  it('revokes token on /api/logout and rejects subsequent requests', async () => {
    const logoutRes = await postJson('/api/logout', {});
    assert.equal(logoutRes.status, 200);
    assert.equal(logoutRes.json.success, true);

    const afterLogout = await postJson('/api/get-auth-user', {});
    assert.equal(afterLogout.status, 401);
    assert.equal(afterLogout.json.success, false);
  });
});
