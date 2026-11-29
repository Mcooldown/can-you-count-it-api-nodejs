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

  it('does not create user until email OTP is verified', async () => {
    const bad = await postJson(
      '/api/add-user',
      { username: 'a', email: 'not-an-email', password: '123' },
      null
    );
    assert.equal(bad.status, 400);
    assert.ok(bad.json.errors.email);
    assert.ok(bad.json.errors.password);

    const created = await postJson(
      '/api/add-user',
      { username: 'player1', email: 'player1@example.com', password: 'secret123' },
      null
    );
    assert.equal(created.status, 200);
    assert.equal(created.json.success, true);
    assert.equal(created.json.verification_required, true);

    // Account must NOT exist in users yet before verification
    const userBeforeVerify = await db
      .prepare('SELECT id FROM users WHERE username = ?')
      .bind('player1')
      .first();
    assert.equal(userBeforeVerify, null);

    const loginBeforeVerify = await postJson(
      '/api/authenticate-user',
      { username: 'player1', password: 'secret123' },
      null
    );
    assert.equal(loginBeforeVerify.status, 401);

    // Resend verification and verify with OTP -> creates user and returns token
    const resend = await postJson('/api/resend-verification', { email: 'player1@example.com' }, null);
    assert.equal(resend.status, 200);
    const verifyCode = env.sentEmails.at(-1).code;

    const badVerify = await postJson(
      '/api/verify-email',
      { email: 'player1@example.com', code: '000000' },
      null
    );
    assert.equal(badVerify.status, 400);

    const goodVerify = await postJson(
      '/api/verify-email',
      { email: 'player1@example.com', code: verifyCode },
      null
    );
    assert.equal(goodVerify.status, 200);
    assert.ok(goodVerify.json.user.email_verified_at);
    assert.equal(typeof goodVerify.json.token, 'string');
    userId = goodVerify.json.user.id;
    token = goodVerify.json.token;

    // Duplicate username is now rejected
    const dup = await postJson(
      '/api/add-user',
      { username: 'player1', email: 'other@example.com', password: 'secret123' },
      null
    );
    assert.equal(dup.status, 400);
    assert.ok(dup.json.errors.username);

    // Login by email also works
    const loginByEmail = await postJson(
      '/api/authenticate-user',
      { username: 'PLAYER1@EXAMPLE.COM', password: 'secret123' },
      null
    );
    assert.equal(loginByEmail.status, 200);
    assert.equal(typeof loginByEmail.json.token, 'string');

    const me = await postJson('/api/get-auth-user', {});
    assert.equal(me.status, 200);
    assert.equal(me.json.user.id, userId);
    assert.ok(me.json.user.email_verified_at);
  });

  it('returns seeded levels publicly without auth and seeded items with auth', async () => {
    const levelsRes = await postJson('/api/get-all-levels', {}, null);
    assert.equal(levelsRes.status, 200);
    assert.equal(levelsRes.json.levels.length, 5);

    const levelByIdGet = await app.fetch(
      new Request('http://localhost/api/get-level-by-id?level_id=2'),
      env
    );
    assert.equal(levelByIdGet.status, 200);
    assert.equal((await levelByIdGet.json()).level.name, 'Intermediate');

    const item5 = await postJson('/api/get-item-by-id', { item_id: 5 });
    assert.equal(item5.status, 200);
    assert.equal(item5.json.item.name, 'Number Manipulation (10 seconds)');
    assert.equal(item5.json.item.number, 10);
  });

  it('runs server-authoritative start-game, game-batch, and add-score with anti-cheat', async () => {
    const unauthAdd = await postJson('/api/add-score', { session_id: 'fake', answers: [] }, null);
    assert.equal(unauthAdd.status, 401);

    const start1 = await postJson('/api/start-game', { level_id: 1 });
    assert.equal(start1.status, 200);
    assert.equal(start1.json.questions.length, 30);
    assert.equal(start1.json.rounds.length, 25);

    // Too fast batch request at index 0 gets rate-limited
    const tooFastBatch = await postJson('/api/game-batch', {
      session_id: start1.json.session_id,
      current_question_index: 0,
    });
    assert.equal(tooFastBatch.status, 429);

    // Valid batch request when nearing end of batch
    const batch2 = await postJson('/api/game-batch', {
      session_id: start1.json.session_id,
      current_question_index: 20,
    });
    assert.equal(batch2.status, 200);
    assert.equal(batch2.json.questions.length, 30);

    // Early submission rejected before play_time elapses
    const earlySubmit = await postJson('/api/add-score', {
      session_id: start1.json.session_id,
      answers: [],
    });
    assert.equal(earlySubmit.status, 400);

    // Backdate started_at in DB to simulate completed 120s match
    await db
      .prepare('UPDATE game_sessions SET started_at = ? WHERE id = ?')
      .bind(Date.now() - 125_000, start1.json.session_id)
      .run();

    // Robotic constant-interval bot answers (26 identical 250ms deltas) must be rejected
    const botAnswers = start1.json.questions.slice(0, 27).map((q, idx) => ({
      q: q.i,
      r: 0,
      a: (q.a + q.b + start1.json.rounds[0].c) % 10,
      t: (idx + 1) * 250,
    }));
    const botRes = await postJson('/api/add-score', {
      session_id: start1.json.session_id,
      answers: botAnswers,
    });
    assert.equal(botRes.status, 400);
    assert.match(botRes.json.message, /Automated/i);

    // Realistic variable-timing human answers (all 30 correct -> 30 * 4 = 120 pts)
    let tCursor = 400;
    const humanAnswers = start1.json.questions.map((q, idx) => {
      tCursor += 380 + ((idx * 97) % 250);
      return {
        q: q.i,
        r: 0,
        a: (q.a + q.b + start1.json.rounds[0].c) % 10,
        t: tCursor,
      };
    });

    const saved1 = await postJson('/api/add-score', {
      session_id: start1.json.session_id,
      answers: humanAnswers,
    });
    assert.equal(saved1.status, 200);
    assert.equal(saved1.json.score.points, 120);
    assert.equal(saved1.json.rewards.earned_coins, 120);
    assert.equal(saved1.json.user.coins, 120);

    // Replay on same session_id is rejected
    const replay = await postJson('/api/add-score', {
      session_id: start1.json.session_id,
      answers: humanAnswers,
    });
    assert.equal(replay.status, 400);

    // Second match with higher score tests level-up and public descending leaderboard
    const start2 = await postJson('/api/start-game', { level_id: 4 }); // Expert: +16 per correct
    assert.equal(start2.status, 200);
    await db
      .prepare('UPDATE game_sessions SET started_at = ? WHERE id = ?')
      .bind(Date.now() - 125_000, start2.json.session_id)
      .run();

    let t2 = 300;
    const answers2 = start2.json.questions.slice(0, 28).map((q, idx) => {
      t2 += 350 + ((idx * 73) % 210);
      return {
        q: q.i,
        r: 0,
        a: (q.a + q.b + start2.json.rounds[0].c) % 10,
        t: t2,
      };
    });

    const saved2 = await postJson('/api/add-score', {
      session_id: start2.json.session_id,
      answers: answers2,
    });
    assert.equal(saved2.status, 200);
    assert.equal(saved2.json.score.points, 28 * 16); // 448 pts -> total exp 120 + 448 = 568 -> Lv 2!
    assert.equal(saved2.json.rewards.leveled_up, true);
    assert.equal(saved2.json.user.level, 2);
    assert.equal(saved2.json.user.current_exp, 68);
    assert.equal(saved2.json.user.target_exp, 1000);
    assert.equal(saved2.json.user.coins, 568);

    const byUser = await postJson('/api/get-scores-by-user-id', { user_id: userId }, null);
    assert.equal(byUser.status, 200);
    assert.deepEqual(
      byUser.json.scores.map((s) => s.points),
      [448, 120]
    );
    assert.equal(byUser.json.pagination.total, 2);
    assert.equal(byUser.json.pagination.limit, 50);

    // Pagination page=1&limit=1 and page=2&limit=1
    const page1 = await postJson(
      '/api/get-scores-by-user-id',
      { user_id: userId, page: 1, limit: 1 },
      null
    );
    assert.equal(page1.status, 200);
    assert.deepEqual(
      page1.json.scores.map((s) => s.points),
      [448]
    );
    assert.equal(page1.json.pagination.total_pages, 2);
    assert.equal(page1.json.pagination.has_prev, false);
    assert.equal(page1.json.pagination.has_next, true);

    const page2 = await postJson(
      '/api/get-scores-by-user-id',
      { user_id: userId, page: 2, limit: 1 },
      null
    );
    assert.equal(page2.status, 200);
    assert.deepEqual(
      page2.json.scores.map((s) => s.points),
      [120]
    );
    assert.equal(page2.json.pagination.has_prev, true);
    assert.equal(page2.json.pagination.has_next, false);
  });

  it('adds, lists, and consumes user items inside a game session with coin validation', async () => {
    const expensive = await postJson('/api/add-user-item', { item_id: 2 });
    assert.equal(expensive.status, 400);
    assert.equal(expensive.json.message, 'Insufficient coins');

    // Grant test coins before purchasing 300-coin items
    await db.prepare('UPDATE users SET coins = ? WHERE id = ?').bind(1000, userId).run();

    const add1 = await postJson('/api/add-user-item', { item_id: 1 });
    assert.equal(add1.status, 200);
    assert.equal(add1.json.user_item.quantity, 1);
    assert.equal(add1.json.coins, 700);

    const addManip = await postJson('/api/add-user-item', { item_id: 4 }); // NUMBER-MANIPULATION (5s)
    assert.equal(addManip.status, 200);
    assert.equal(addManip.json.coins, 400);

    const sessionRes = await postJson('/api/start-game', { level_id: 1 });
    assert.equal(sessionRes.status, 200);

    const useFreeze = await postJson('/api/use-user-item', {
      item_id: 1,
      session_id: sessionRes.json.session_id,
    });
    assert.equal(useFreeze.status, 200);

    const useManip = await postJson('/api/use-user-item', {
      item_id: 4,
      session_id: sessionRes.json.session_id,
    });
    assert.equal(useManip.status, 200);

    // Check recorded session item uses
    const uses = await db
      .prepare('SELECT item_type FROM session_item_uses WHERE session_id = ?')
      .bind(sessionRes.json.session_id)
      .all();
    assert.equal(uses.results.length, 2);

    const listAfterUse = await postJson('/api/get-all-user-items', {});
    assert.equal(listAfterUse.json.userItems.length, 0);
  });

  it('supports forgot-password, verify-reset-code, and reset-password with OTP', async () => {
    const forgot = await postJson(
      '/api/forgot-password',
      { email: 'player1@example.com' },
      null
    );
    assert.equal(forgot.status, 200);
    const otpCode = env.sentEmails.at(-1).code;
    assert.match(otpCode, /^\d{6}$/);

    const goodVerify = await postJson(
      '/api/verify-reset-code',
      { email: 'player1@example.com', code: otpCode },
      null
    );
    assert.equal(goodVerify.status, 200);

    const goodReset = await postJson(
      '/api/reset-password',
      { email: 'player1@example.com', code: otpCode, password: 'newpassword123' },
      null
    );
    assert.equal(goodReset.status, 200);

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

    const afterLogout = await postJson('/api/get-auth-user', {});
    assert.equal(afterLogout.status, 401);
  });
});
