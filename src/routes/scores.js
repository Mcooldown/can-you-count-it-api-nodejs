import { Hono } from 'hono';
import { USER_PUBLIC_COLUMNS } from '../lib/auth.js';
import { parseBody } from '../lib/body.js';
import {
  MAX_EXTEND_SECONDS_PER_MATCH,
  MAX_ITEMS_PER_MATCH,
  evaluateMatchAnswers,
  generateBatch,
} from '../lib/gameEngine.js';
import { parseIntStrict, validate } from '../lib/validation.js';
import { requireAuth } from '../middleware/requireAuth.js';

export const scoreRoutes = new Hono();

const QUESTION_BATCH_SIZE = 30;
const ROUND_BATCH_SIZE = 25;

function mapScoreWithRelations(row) {
  return {
    id: row.id,
    user_id: row.user_id,
    level_id: row.level_id,
    points: row.points,
    created_at: row.created_at,
    updated_at: row.updated_at,
    user: {
      id: row.u_id,
      username: row.u_username,
      email: row.u_email,
      level: row.u_level,
      current_exp: row.u_current_exp,
      target_exp: row.u_target_exp,
      coins: row.u_coins,
      email_verified_at: row.u_email_verified_at,
      created_at: row.u_created_at,
      updated_at: row.u_updated_at,
    },
    level: {
      id: row.l_id,
      name: row.l_name,
      operator: row.l_operator,
      play_time: row.l_play_time,
      round_time: row.l_round_time,
      correct_score: row.l_correct_score,
      incorrect_score: row.l_incorrect_score,
    },
  };
}

const DEFAULT_LEADERBOARD_LIMIT = 50;
const MAX_LEADERBOARD_LIMIT = 100;

async function queryScoresByColumn(db, column, value, { page: rawPage, limit: rawLimit } = {}) {
  const page = Math.max(1, parseIntStrict(rawPage) ?? 1);
  const limit = Math.min(
    MAX_LEADERBOARD_LIMIT,
    Math.max(1, parseIntStrict(rawLimit) ?? DEFAULT_LEADERBOARD_LIMIT)
  );
  const offset = (page - 1) * limit;

  const listSql = `
    SELECT
      s.id, s.user_id, s.level_id, s.points, s.created_at, s.updated_at,
      u.id AS u_id, u.username AS u_username, u.email AS u_email, u.level AS u_level,
      u.current_exp AS u_current_exp, u.target_exp AS u_target_exp, u.coins AS u_coins,
      u.email_verified_at AS u_email_verified_at, u.created_at AS u_created_at, u.updated_at AS u_updated_at,
      l.id AS l_id, l.name AS l_name, l.operator AS l_operator, l.play_time AS l_play_time,
      l.round_time AS l_round_time, l.correct_score AS l_correct_score, l.incorrect_score AS l_incorrect_score
    FROM scores s
    INNER JOIN users u ON u.id = s.user_id
    INNER JOIN levels l ON l.id = s.level_id
    WHERE s.${column} = ?
    ORDER BY s.points DESC, s.id ASC
    LIMIT ? OFFSET ?
  `;

  const countSql = `SELECT COUNT(*) AS total_count FROM scores WHERE ${column} = ?`;

  const [{ results }, countRow] = await Promise.all([
    db.prepare(listSql).bind(value, limit, offset).all(),
    db.prepare(countSql).bind(value).first(),
  ]);

  const total = countRow ? Number(countRow.total_count) : 0;
  const totalPages = Math.max(1, Math.ceil(total / limit));

  return {
    scores: results.map(mapScoreWithRelations),
    pagination: {
      page,
      limit,
      total,
      total_pages: totalPages,
      has_prev: page > 1,
      has_next: page * limit < total,
    },
  };
}

async function verifyTurnstileToken(c, token) {
  if (typeof c.env.TURNSTILE_VERIFIER === 'function') {
    return c.env.TURNSTILE_VERIFIER(token);
  }
  if (!c.env.TURNSTILE_SECRET_KEY) {
    return true;
  }
  if (typeof token !== 'string' || !token.trim()) {
    return false;
  }

  const formData = new URLSearchParams();
  formData.set('secret', c.env.TURNSTILE_SECRET_KEY);
  formData.set('response', token.trim());
  const remoteIp = c.req.header('cf-connecting-ip');
  if (remoteIp) formData.set('remoteip', remoteIp);

  const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: formData,
  });
  if (!resp.ok) return false;
  const result = await resp.json().catch(() => null);
  return Boolean(result && result.success);
}

function randomHex(byteCount = 16) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteCount));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

scoreRoutes.post('/start-game', requireAuth, async (c) => {
  const authUser = c.get('user');
  const body = c.get('body') || {};

  if (!authUser.email_verified_at) {
    return c.json(
      {
        success: false,
        code: 'EMAIL_NOT_VERIFIED',
        message: 'Please verify your email before playing.',
      },
      403
    );
  }

  const turnstileOk = await verifyTurnstileToken(c, body.turnstile_token);
  if (!turnstileOk) {
    return c.json({ success: false, message: 'Anti-bot verification failed' }, 403);
  }

  const { valid, errors } = validate(body, {
    level_id: { required: true, type: 'integer' },
  });
  if (!valid) {
    return c.json({ success: false, errors }, 400);
  }

  const levelId = parseIntStrict(body.level_id);
  const level = await c.env.DB.prepare('SELECT * FROM levels WHERE id = ?').bind(levelId).first();
  if (!level) {
    return c.json({ success: false, message: 'Level not found' }, 404);
  }

  // Clean up old unfinished sessions for this user older than 2 hours
  const twoHoursAgoMs = Date.now() - 2 * 60 * 60 * 1000;
  await c.env.DB.prepare(
    'DELETE FROM game_sessions WHERE user_id = ? AND finished_at IS NULL AND started_at < ?'
  )
    .bind(authUser.id, twoHoursAgoMs)
    .run();

  const sessionId = crypto.randomUUID();
  const seed = randomHex(16);
  const nowMs = Date.now();
  const { questions, rounds } = generateBatch(seed, 0, QUESTION_BATCH_SIZE, 0, ROUND_BATCH_SIZE);

  await c.env.DB.prepare(
    `INSERT INTO game_sessions (id, user_id, level_id, seed, started_at, last_batch_at, issued_questions, issued_rounds)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(sessionId, authUser.id, level.id, seed, nowMs, nowMs, QUESTION_BATCH_SIZE, ROUND_BATCH_SIZE)
    .run();

  return c.json({
    success: true,
    session_id: sessionId,
    level,
    questions,
    rounds,
    batch_size: QUESTION_BATCH_SIZE,
    max_items_per_match: MAX_ITEMS_PER_MATCH,
    max_extend_seconds: MAX_EXTEND_SECONDS_PER_MATCH,
  });
});

scoreRoutes.post('/game-batch', requireAuth, async (c) => {
  const authUser = c.get('user');
  const body = c.get('body') || {};

  if (!authUser.email_verified_at) {
    return c.json(
      {
        success: false,
        code: 'EMAIL_NOT_VERIFIED',
        message: 'Please verify your email before playing.',
      },
      403
    );
  }

  const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : '';
  const currentQ = parseIntStrict(body.current_question_index) ?? 0;
  if (!sessionId) {
    return c.json({ success: false, message: 'session_id is required' }, 400);
  }

  const session = await c.env.DB.prepare(
    'SELECT * FROM game_sessions WHERE id = ? AND user_id = ?'
  )
    .bind(sessionId, authUser.id)
    .first();

  if (!session || session.finished_at !== null) {
    return c.json({ success: false, message: 'Invalid or finished game session' }, 400);
  }

  const nowMs = Date.now();
  if (
    nowMs - session.last_batch_at < 1500 &&
    currentQ < session.issued_questions - 18
  ) {
    return c.json({ success: false, message: 'Batch requested too quickly' }, 429);
  }

  const nextStartQ = session.issued_questions;
  const nextStartR = session.issued_rounds;
  const { questions, rounds } = generateBatch(
    session.seed,
    nextStartQ,
    QUESTION_BATCH_SIZE,
    nextStartR,
    15
  );

  await c.env.DB.prepare(
    `UPDATE game_sessions
     SET last_batch_at = ?, issued_questions = ?, issued_rounds = ?
     WHERE id = ?`
  )
    .bind(nowMs, nextStartQ + QUESTION_BATCH_SIZE, nextStartR + 15, session.id)
    .run();

  return c.json({ success: true, questions, rounds });
});

function appendStackedWindow(windows, usedAtMs, durationSeconds) {
  const durationMs = durationSeconds * 1000;
  const last = windows[windows.length - 1];
  if (last && usedAtMs <= last.endMs) {
    last.endMs += durationMs;
  } else {
    windows.push({ startMs: usedAtMs, endMs: usedAtMs + durationMs });
  }
}

scoreRoutes.post('/add-score', requireAuth, async (c) => {
  const body = c.get('body') || {};
  const authUser = c.get('user');

  if (!authUser.email_verified_at) {
    return c.json(
      {
        success: false,
        code: 'EMAIL_NOT_VERIFIED',
        message: 'Please verify your email before saving scores.',
      },
      403
    );
  }

  const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : '';
  if (!sessionId) {
    return c.json({ success: false, message: 'session_id is required' }, 400);
  }

  const session = await c.env.DB.prepare(
    'SELECT * FROM game_sessions WHERE id = ? AND user_id = ?'
  )
    .bind(sessionId, authUser.id)
    .first();

  if (!session || session.finished_at !== null) {
    return c.json(
      { success: false, message: 'Invalid or already completed game session' },
      400
    );
  }

  const level = await c.env.DB.prepare('SELECT * FROM levels WHERE id = ?')
    .bind(session.level_id)
    .first();
  if (!level) {
    return c.json({ success: false, message: 'Level not found' }, 404);
  }

  const nowMs = Date.now();
  const { results: itemUses } = await c.env.DB.prepare(
    'SELECT item_type, duration_seconds, used_at_ms FROM session_item_uses WHERE session_id = ? ORDER BY used_at_ms ASC'
  )
    .bind(session.id)
    .all();

  let totalFreezeSeconds = 0;
  let totalExtendSeconds = 0;
  const manipWindows = [];
  const doublePointWindows = [];

  for (const use of itemUses) {
    if (use.item_type === 'FREEZE') {
      totalFreezeSeconds += use.duration_seconds;
    } else if (use.item_type === 'EXTEND-TIME') {
      totalExtendSeconds += use.duration_seconds;
    } else if (use.item_type === 'NUMBER-MANIPULATION') {
      appendStackedWindow(manipWindows, use.used_at_ms, use.duration_seconds);
    } else if (use.item_type === 'DOUBLE-POINTS') {
      appendStackedWindow(doublePointWindows, use.used_at_ms, use.duration_seconds);
    }
  }

  const effectiveExtend = Math.min(MAX_EXTEND_SECONDS_PER_MATCH, totalExtendSeconds);
  const minPlayMs = Math.max(0, (level.play_time + effectiveExtend - 4) * 1000);
  if (nowMs - session.started_at < minPlayMs) {
    return c.json({ success: false, message: 'Game session completed too early' }, 400);
  }

  const evaluation = evaluateMatchAnswers({
    seed: session.seed,
    issuedQuestions: session.issued_questions,
    issuedRounds: session.issued_rounds,
    level,
    totalFreezeSeconds,
    totalExtendSeconds: effectiveExtend,
    manipWindows,
    doublePointWindows,
    answers: body.answers,
  });

  if (!evaluation.ok) {
    return c.json({ success: false, message: evaluation.message }, 400);
  }

  // Atomically mark session finished so it can never be replayed
  const claimResult = await c.env.DB.prepare(
    'UPDATE game_sessions SET finished_at = ? WHERE id = ? AND user_id = ? AND finished_at IS NULL'
  )
    .bind(nowMs, session.id, authUser.id)
    .run();

  if (!claimResult.meta || claimResult.meta.changes === 0) {
    return c.json({ success: false, message: 'Game session already submitted' }, 400);
  }

  const points = evaluation.score;
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

  const insertResult = await c.env.DB.prepare(
    `INSERT INTO scores (user_id, level_id, points, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(authUser.id, level.id, points, nowIso, nowIso)
    .run();

  const user = await c.env.DB.prepare(
    'SELECT id, level, current_exp, target_exp, coins FROM users WHERE id = ?'
  )
    .bind(authUser.id)
    .first();

  const earnedCoins = Math.max(0, points);
  const totalAnswered = evaluation.correctCount + evaluation.incorrectCount;
  const accuracyPct =
    totalAnswered > 0 ? Math.round((evaluation.correctCount / totalAnswered) * 100) : 0;
  const completionBonusExp = totalAnswered >= 10 ? 20 : 0;
  const accuracyBonusExp =
    totalAnswered >= 10 ? (accuracyPct >= 95 ? 60 : accuracyPct >= 85 ? 30 : 0) : 0;
  const earnedExp = earnedCoins + completionBonusExp + accuracyBonusExp;

  const prevLevel = user.level || 1;
  let nextLevel = prevLevel;
  let nextExp = (user.current_exp || 0) + earnedExp;
  let nextTargetExp = user.target_exp || 300;
  const nextCoins = (user.coins || 0) + earnedCoins;

  while (nextExp >= nextTargetExp) {
    nextExp -= nextTargetExp;
    nextLevel += 1;
    nextTargetExp = 300 * nextLevel;
  }

  await c.env.DB.prepare(
    `UPDATE users
     SET level = ?, current_exp = ?, target_exp = ?, coins = ?, updated_at = ?
     WHERE id = ?`
  )
    .bind(nextLevel, nextExp, nextTargetExp, nextCoins, nowIso, authUser.id)
    .run();

  const [score, updatedUser] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM scores WHERE id = ?')
      .bind(insertResult.meta?.last_row_id)
      .first(),
    c.env.DB.prepare(`SELECT ${USER_PUBLIC_COLUMNS} FROM users WHERE id = ?`)
      .bind(authUser.id)
      .first(),
  ]);

  return c.json({
    success: true,
    score,
    evaluation: {
      correct_count: evaluation.correctCount,
      incorrect_count: evaluation.incorrectCount,
    },
    rewards: {
      earned_coins: earnedCoins,
      earned_exp: earnedExp,
      exp_breakdown: {
        base_exp: earnedCoins,
        completion_bonus: completionBonusExp,
        accuracy_bonus: accuracyBonusExp,
        accuracy_percent: accuracyPct,
      },
      leveled_up: nextLevel > prevLevel,
    },
    user: updatedUser,
  });
});

scoreRoutes.on(['GET', 'POST'], '/get-scores-by-id', async (c) => {
  const body = c.req.method === 'POST' ? await parseBody(c) : {};
  const scoreId = parseIntStrict(body.score_id ?? c.req.query('score_id'));
  const score =
    scoreId !== null
      ? await c.env.DB.prepare('SELECT * FROM scores WHERE id = ?').bind(scoreId).first()
      : null;

  return c.json({ success: true, score: score ?? null });
});

scoreRoutes.on(['GET', 'POST'], '/get-scores-by-level-id', async (c) => {
  const body = c.req.method === 'POST' ? await parseBody(c) : {};
  const levelId = parseIntStrict(body.level_id ?? c.req.query('level_id'));
  const page = body.page ?? c.req.query('page');
  const limit = body.limit ?? c.req.query('limit') ?? body.total ?? c.req.query('total');

  if (levelId === null) {
    return c.json({
      success: true,
      scores: [],
      pagination: { page: 1, limit: DEFAULT_LEADERBOARD_LIMIT, total: 0, total_pages: 1, has_prev: false, has_next: false },
    });
  }

  const result = await queryScoresByColumn(c.env.DB, 'level_id', levelId, { page, limit });
  return c.json({ success: true, ...result });
});

scoreRoutes.on(['GET', 'POST'], '/get-scores-by-user-id', async (c) => {
  const body = c.req.method === 'POST' ? await parseBody(c) : {};
  const userId = parseIntStrict(body.user_id ?? c.req.query('user_id'));
  const page = body.page ?? c.req.query('page');
  const limit = body.limit ?? c.req.query('limit') ?? body.total ?? c.req.query('total');

  if (userId === null) {
    return c.json({
      success: true,
      scores: [],
      pagination: { page: 1, limit: DEFAULT_LEADERBOARD_LIMIT, total: 0, total_pages: 1, has_prev: false, has_next: false },
    });
  }

  const result = await queryScoresByColumn(c.env.DB, 'user_id', userId, { page, limit });
  return c.json({ success: true, ...result });
});
