/**
 * Deterministic PRNG + question/round generator & anti-bot validator for server-scored matches.
 */

export const MAX_ITEMS_PER_MATCH = 3;
export const MAX_EXTEND_SECONDS_PER_MATCH = 60;

// Grace window around client-side buff activation vs async `/api/use-user-item` timestamp
const BUFF_ASYNC_GRACE_MS = 1500;

function isWithinWindows(windows, timestampMs) {
  return windows.some(
    (win) => timestampMs >= win.startMs - BUFF_ASYNC_GRACE_MS && timestampMs <= win.endMs + BUFF_ASYNC_GRACE_MS
  );
}

function fnv1a32(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function mulberry32(seedInt) {
  let t = seedInt >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generate a deterministic question pair (normal + easy manipulation variants) for index `i`.
 * Normal: a, b in 0..9. Easy: ea + eb <= 5 (paired with ec in 0..4 so sum is always 0..9).
 */
export function generateQuestionAt(seed, questionIndex) {
  const rng = mulberry32(fnv1a32(`${seed}:q:${questionIndex}`));
  const a = Math.floor(rng() * 10);
  const b = Math.floor(rng() * 10);
  const ea = Math.floor(rng() * 6); // 0..5
  const eb = Math.floor(rng() * (6 - ea)); // ea + eb <= 5
  return { i: questionIndex, a, b, ea, eb };
}

/**
 * Generate a deterministic yellow thirdNumber (normal + easy manipulation variant) for round `r`.
 * Normal: c in 0..9. Easy: ec in 0..4 (guaranteed ea + eb + ec <= 9).
 */
export function generateRoundAt(seed, roundIndex) {
  const rng = mulberry32(fnv1a32(`${seed}:r:${roundIndex}`));
  const c = Math.floor(rng() * 10);
  const ec = Math.floor(rng() * 5); // 0..4
  return { r: roundIndex, c, ec };
}

export function generateBatch(seed, startQ, countQ, startR, countR) {
  const questions = [];
  for (let offset = 0; offset < countQ; offset += 1) {
    questions.push(generateQuestionAt(seed, startQ + offset));
  }
  const rounds = [];
  for (let offset = 0; offset < countR; offset += 1) {
    rounds.push(generateRoundAt(seed, startR + offset));
  }
  return { questions, rounds };
}

/**
 * Verify submitted answer log against server-generated questions, item windows, and anti-bot timing heuristics.
 */
export function evaluateMatchAnswers({
  seed,
  issuedQuestions,
  issuedRounds,
  level,
  totalFreezeSeconds = 0,
  totalExtendSeconds = 0,
  manipWindows = [],
  doublePointWindows = [],
  answers,
}) {
  if (!Array.isArray(answers)) {
    return { ok: false, message: 'Answers must be an array' };
  }

  const effectiveExtend = Math.min(MAX_EXTEND_SECONDS_PER_MATCH, totalExtendSeconds);
  const maxAllowedMs = (level.play_time + totalFreezeSeconds + effectiveExtend + 8) * 1000;
  let prevTime = -1;
  const intervals = [];

  for (let idx = 0; idx < answers.length; idx += 1) {
    const entry = answers[idx];
    if (!entry || typeof entry !== 'object') {
      return { ok: false, message: 'Invalid answer entry' };
    }

    const { q, r, a, t } = entry;
    if (
      !Number.isInteger(q) ||
      !Number.isInteger(r) ||
      !Number.isInteger(a) ||
      !Number.isFinite(t)
    ) {
      return { ok: false, message: 'Malformed answer payload' };
    }

    if (q !== idx || q < 0 || q >= issuedQuestions) {
      return { ok: false, message: 'Invalid question sequence' };
    }
    if (r < 0 || r >= issuedRounds) {
      return { ok: false, message: 'Invalid round reference' };
    }
    if (a < 0 || a > 9) {
      return { ok: false, message: 'Answer digit must be 0-9' };
    }
    if (t < prevTime || t > maxAllowedMs) {
      return { ok: false, message: 'Invalid answer timestamp' };
    }

    if (idx > 0) {
      intervals.push(t - prevTime);
    }
    prevTime = t;
  }

  // Anti-bot timing checks when enough samples exist
  if (intervals.length >= 10) {
    const totalDt = intervals.reduce((sum, dt) => sum + dt, 0);
    const meanDt = totalDt / intervals.length;
    if (meanDt < 110) {
      return { ok: false, message: 'Suspicious answer speed detected' };
    }

    let fastStreak = 0;
    for (const dt of intervals) {
      if (dt < 65) {
        fastStreak += 1;
        if (fastStreak >= 5) {
          return { ok: false, message: 'Automated input burst detected' };
        }
      } else {
        fastStreak = 0;
      }
    }

    if (intervals.length >= 25) {
      const variance =
        intervals.reduce((acc, dt) => acc + Math.pow(dt - meanDt, 2), 0) / intervals.length;
      if (Math.sqrt(variance) < 4) {
        return { ok: false, message: 'Automated input cadence detected' };
      }
    }
  }

  let score = 0;
  let correctCount = 0;
  let incorrectCount = 0;

  for (const entry of answers) {
    const qObj = generateQuestionAt(seed, entry.q);
    const rObj = generateRoundAt(seed, entry.r);

    const isManipActive = isWithinWindows(manipWindows, entry.t);
    const isDoubleActive = isWithinWindows(doublePointWindows, entry.t);

    const expected = isManipActive
      ? (qObj.ea + qObj.eb + rObj.ec) % 10
      : (qObj.a + qObj.b + rObj.c) % 10;

    if (entry.a === expected) {
      const gain = isDoubleActive ? level.correct_score * 2 : level.correct_score;
      score += gain;
      correctCount += 1;
    } else {
      score = Math.max(0, score - level.incorrect_score);
      incorrectCount += 1;
    }
  }

  return { ok: true, score, correctCount, incorrectCount };
}
