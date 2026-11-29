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
    assert.equal(levelsRes.json.levels[0].play_time, 60);
    assert.equal(levelsRes.json.levels[0].correct_score, 5);

    const levelByIdGet = await app.fetch(
      new Request('http://localhost/api/get-level-by-id?level_id=2'),
      env
    );
    assert.equal(levelByIdGet.status, 200);
    assert.equal((await levelByIdGet.json()).level.name, 'Intermediate');

    const allItems = await postJson('/api/get-all-items', {});
    assert.equal(allItems.status, 200);
    assert.equal(allItems.json.items.length, 11);

    const item5 = await postJson('/api/get-item-by-id', { item_id: 5 });
    assert.equal(item5.status, 200);
    assert.equal(item5.json.item.name, 'Number Manipulation (10 seconds)');
    assert.equal(item5.json.item.number, 10);
    assert.equal(item5.json.item.cost, 280);
  });

  it('runs server-authoritative start-game, game-batch, and add-score with anti-cheat', async () => {
    const unauthAdd = await postJson('/api/add-score', { session_id: 'fake', answers: [] }, null);
    assert.equal(unauthAdd.status, 401);

    const start1 = await postJson('/api/start-game', { level_id: 1 }); // Beginner: 60s, +5
    assert.equal(start1.status, 200);
    assert.equal(start1.json.max_items_per_match, 3);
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

    // Backdate started_at in DB to simulate completed 60s match
    await db
      .prepare('UPDATE game_sessions SET started_at = ? WHERE id = ?')
      .bind(Date.now() - 65_000, start1.json.session_id)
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

    // Realistic variable-timing human answers (all 30 correct -> 30 * 5 = 150 pts + 20 + 60 EXP = 230)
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
    assert.equal(saved1.json.score.points, 150);
    assert.equal(saved1.json.rewards.earned_coins, 150);
    assert.equal(saved1.json.rewards.earned_exp, 230); // 150 + 20 completion + 60 >=95% accuracy
    assert.equal(saved1.json.user.coins, 150);
    assert.equal(saved1.json.user.current_exp, 230);
    assert.equal(saved1.json.user.target_exp, 300);

    // Replay on same session_id is rejected
    const replay = await postJson('/api/add-score', {
      session_id: start1.json.session_id,
      answers: humanAnswers,
    });
    assert.equal(replay.status, 400);

    // Second match with higher score tests level-up (target 300 -> Lv 2 target 600 -> Lv 3)
    const start2 = await postJson('/api/start-game', { level_id: 4 }); // Expert: 105s, +18 per correct
    assert.equal(start2.status, 200);
    await db
      .prepare('UPDATE game_sessions SET started_at = ? WHERE id = ?')
      .bind(Date.now() - 110_000, start2.json.session_id)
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
    // 28 * 18 = 504 pts + 20 + 60 EXP = 584 -> total exp 230 + 584 = 814 (Lv1->Lv2: 300, Lv2->Lv3: 600 => remaining 514/600)
    assert.equal(saved2.json.score.points, 504);
    assert.equal(saved2.json.rewards.leveled_up, true);
    assert.equal(saved2.json.user.level, 2);
    assert.equal(saved2.json.user.current_exp, 514);
    assert.equal(saved2.json.user.target_exp, 600);
    assert.equal(saved2.json.user.coins, 654);

    const byUser = await postJson('/api/get-scores-by-user-id', { user_id: userId }, null);
    assert.equal(byUser.status, 200);
    assert.deepEqual(
      byUser.json.scores.map((s) => s.points),
      [504, 150]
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
      [504]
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
      [150]
    );
    assert.equal(page2.json.pagination.has_prev, true);
    assert.equal(page2.json.pagination.has_next, false);
  });

  it('adds, lists, and consumes up to 3 items per session including EXTEND-TIME and DOUBLE-POINTS', async () => {
    await db.prepare('UPDATE users SET coins = ? WHERE id = ?').bind(100, userId).run();
    const cantAfford = await postJson('/api/add-user-item', { item_id: 2 });
    assert.equal(cantAfford.status, 400);
    assert.equal(cantAfford.json.message, 'Insufficient coins');

    // Grant test coins before purchasing items
    await db.prepare('UPDATE users SET coins = ? WHERE id = ?').bind(2000, userId).run();

    const addFreeze = await postJson('/api/add-user-item', { item_id: 1 }); // 180 -> 1820
    assert.equal(addFreeze.status, 200);
    assert.equal(addFreeze.json.coins, 1820);

    const addManip = await postJson('/api/add-user-item', { item_id: 4 }); // 150 -> 1670
    assert.equal(addManip.status, 200);

    const addExtend = await postJson('/api/add-user-item', { item_id: 7 }); // EXTEND-TIME +15s, 220 -> 1450
    assert.equal(addExtend.status, 200);

    const addDouble = await postJson('/api/add-user-item', { item_id: 9 }); // DOUBLE-POINTS 10s, 250 -> 1200
    assert.equal(addDouble.status, 200);
    assert.equal(addDouble.json.coins, 1200);

    const sessionRes = await postJson('/api/start-game', { level_id: 1 });
    assert.equal(sessionRes.status, 200);

    assert.equal(
      (await postJson('/api/use-user-item', { item_id: 1, session_id: sessionRes.json.session_id })).status,
      200
    );
    assert.equal(
      (await postJson('/api/use-user-item', { item_id: 7, session_id: sessionRes.json.session_id })).status,
      200
    );
    assert.equal(
      (await postJson('/api/use-user-item', { item_id: 9, session_id: sessionRes.json.session_id })).status,
      200
    );

    // 4th item in the same match must be rejected without consuming inventory
    const fourthUse = await postJson('/api/use-user-item', {
      item_id: 4,
      session_id: sessionRes.json.session_id,
    });
    assert.equal(fourthUse.status, 400);
    assert.equal(fourthUse.json.code, 'MAX_ITEMS_REACHED');

    const uses = await db
      .prepare('SELECT item_type FROM session_item_uses WHERE session_id = ?')
      .bind(sessionRes.json.session_id)
      .all();
    assert.equal(uses.results.length, 3);

    // Unspent NUMBER-MANIPULATION (item 4) remains in inventory
    const listAfterUse = await postJson('/api/get-all-user-items', {});
    assert.equal(listAfterUse.json.userItems.length, 1);
    assert.equal(listAfterUse.json.userItems[0].item_id, 4);

    // Backdate started_at by 76s (> 60s base + 15s EXTEND-TIME = 75s) and verify DOUBLE-POINTS applies 2x points
    await db
      .prepare('UPDATE game_sessions SET started_at = ? WHERE id = ?')
      .bind(Date.now() - 76_000, sessionRes.json.session_id)
      .run();

    const q0 = sessionRes.json.questions[0];
    const q1 = sessionRes.json.questions[1];
    const q2 = sessionRes.json.questions[2];
    const c0 = sessionRes.json.rounds[0].c;
    // q0 at t=1100ms (during DOUBLE-POINTS 0..10s -> +10),
    // q1 at t=20000ms (after DOUBLE-POINTS expires -> +5),
    // q2 wrong at t=75600ms (-1 normal penalty) => 14 pts
    const doubleEval = await postJson('/api/add-score', {
      session_id: sessionRes.json.session_id,
      answers: [
        { q: q0.i, r: 0, a: (q0.a + q0.b + c0) % 10, t: 1_100 },
        { q: q1.i, r: 0, a: (q1.a + q1.b + c0) % 10, t: 20_000 },
        { q: q2.i, r: 0, a: ((q2.a + q2.b + c0) % 10 + 1) % 10, t: 75_600 },
      ],
    });
    assert.equal(doubleEval.status, 200);
    assert.equal(doubleEval.json.score.points, 14);
    assert.equal(doubleEval.json.rewards.exp_breakdown.completion_bonus, 0); // <10 answers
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
