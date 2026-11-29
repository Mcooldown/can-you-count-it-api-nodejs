import { Hono } from 'hono';
import { USER_PUBLIC_COLUMNS } from '../lib/auth.js';
import { parseBody } from '../lib/body.js';
import { parseIntStrict, validate } from '../lib/validation.js';
import { requireAuth } from '../middleware/requireAuth.js';

export const scoreRoutes = new Hono();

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

async function queryScoresByColumn(db, column, value, total) {
  const limit = parseIntStrict(total);
  const sql = `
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
    ${limit && limit > 0 ? 'LIMIT ?' : ''}
  `;

  const stmt = db.prepare(sql);
  const { results } = limit && limit > 0 ? await stmt.bind(value, limit).all() : await stmt.bind(value).all();
  return results.map(mapScoreWithRelations);
}

scoreRoutes.post('/add-score', requireAuth, async (c) => {
  const body = c.get('body') || {};
  const authUser = c.get('user');

  // Support either `score` (from original Laravel controller validation) or `points` (from migration column)
  const normalized = {
    ...body,
    score: body.score ?? body.points,
  };

  const { valid, errors } = validate(normalized, {
    user_id: { required: false, type: 'integer' },
    level_id: { required: true, type: 'integer' },
    score: { required: true, type: 'integer' },
  });

  if (!valid) {
    return c.json({ success: false, errors }, 400);
  }

  const userId = parseIntStrict(body.user_id) ?? authUser.id;
  const levelId = parseIntStrict(body.level_id);
  const points = parseIntStrict(normalized.score);

  const [level, user] = await Promise.all([
    c.env.DB.prepare('SELECT id FROM levels WHERE id = ?').bind(levelId).first(),
    c.env.DB.prepare(
      'SELECT id, level, current_exp, target_exp, coins FROM users WHERE id = ?'
    )
      .bind(userId)
      .first(),
  ]);

  if (!level || !user) {
    return c.json({ success: false, message: 'User or level not found' }, 404);
  }

  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const result = await c.env.DB.prepare(
    `INSERT INTO scores (user_id, level_id, points, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  )
    .bind(userId, levelId, points, now, now)
    .run();

  const earned = Math.max(0, points);
  const prevLevel = user.level || 1;
  let nextLevel = prevLevel;
  let nextExp = (user.current_exp || 0) + earned;
  let nextTargetExp = user.target_exp || 500;
  const nextCoins = (user.coins || 0) + earned;

  while (nextExp >= nextTargetExp) {
    nextExp -= nextTargetExp;
    nextLevel += 1;
    nextTargetExp = 500 * nextLevel;
  }

  await c.env.DB.prepare(
    `UPDATE users
     SET level = ?, current_exp = ?, target_exp = ?, coins = ?, updated_at = ?
     WHERE id = ?`
  )
    .bind(nextLevel, nextExp, nextTargetExp, nextCoins, now, user.id)
    .run();

  const [score, updatedUser] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM scores WHERE id = ?')
      .bind(result.meta?.last_row_id)
      .first(),
    c.env.DB.prepare(`SELECT ${USER_PUBLIC_COLUMNS} FROM users WHERE id = ?`)
      .bind(user.id)
      .first(),
  ]);

  return c.json({
    success: true,
    score,
    rewards: {
      earned_coins: earned,
      earned_exp: earned,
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
  const total = body.total ?? c.req.query('total');
  const scores =
    levelId !== null
      ? await queryScoresByColumn(c.env.DB, 'level_id', levelId, total)
      : [];

  return c.json({ success: true, scores });
});

scoreRoutes.on(['GET', 'POST'], '/get-scores-by-user-id', async (c) => {
  const body = c.req.method === 'POST' ? await parseBody(c) : {};
  const userId = parseIntStrict(body.user_id ?? c.req.query('user_id'));
  const total = body.total ?? c.req.query('total');
  const scores =
    userId !== null
      ? await queryScoresByColumn(c.env.DB, 'user_id', userId, total)
      : [];

  return c.json({ success: true, scores });
});
