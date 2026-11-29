-- Rebalance levels (60s-120s curve, tuned shift intervals and fair penalties)
-- and expand shop items (rebalanced prices + EXTEND-TIME and DOUBLE-POINTS).
INSERT INTO levels (id, name, operator, play_time, round_time, correct_score, incorrect_score) VALUES
  (1, 'Beginner', '+', 60, 15, 5, 1),
  (2, 'Intermediate', '+', 75, 12, 8, 3),
  (3, 'Advanced', '+', 90, 10, 12, 5),
  (4, 'Expert', '+', 105, 7, 18, 9),
  (5, 'Master', '-', 120, 5, 25, 15)
ON CONFLICT(id) DO UPDATE SET
  name = excluded.name,
  operator = excluded.operator,
  play_time = excluded.play_time,
  round_time = excluded.round_time,
  correct_score = excluded.correct_score,
  incorrect_score = excluded.incorrect_score;

INSERT INTO items (id, type, name, description, cost, number) VALUES
  (1, 'FREEZE', 'Freeze Time (5 seconds)', 'Pause all timers and yellow number shifts for 5 seconds', 180, 5),
  (2, 'FREEZE', 'Freeze Time (10 seconds)', 'Pause all timers and yellow number shifts for 10 seconds', 340, 10),
  (3, 'FREEZE', 'Freeze Time (15 seconds)', 'Pause all timers and yellow number shifts for 15 seconds', 500, 15),
  (4, 'NUMBER-MANIPULATION', 'Number Manipulation (5 seconds)', 'Guarantee single-digit sums (0-9) for 5 seconds', 150, 5),
  (5, 'NUMBER-MANIPULATION', 'Number Manipulation (10 seconds)', 'Guarantee single-digit sums (0-9) for 10 seconds', 280, 10),
  (6, 'NUMBER-MANIPULATION', 'Number Manipulation (15 seconds)', 'Guarantee single-digit sums (0-9) for 15 seconds', 400, 15),
  (7, 'EXTEND-TIME', 'Extend Time (+15 seconds)', 'Add 15 extra seconds to the match timer', 220, 15),
  (8, 'EXTEND-TIME', 'Extend Time (+30 seconds)', 'Add 30 extra seconds to the match timer', 400, 30),
  (9, 'DOUBLE-POINTS', 'Double Points (10 seconds)', 'Earn 2x points on correct answers for 10 seconds', 250, 10),
  (10, 'DOUBLE-POINTS', 'Double Points (20 seconds)', 'Earn 2x points on correct answers for 20 seconds', 450, 20),
  (11, 'DOUBLE-POINTS', 'Double Points (30 seconds)', 'Earn 2x points on correct answers for 30 seconds', 650, 30)
ON CONFLICT(id) DO UPDATE SET
  type = excluded.type,
  name = excluded.name,
  description = excluded.description,
  cost = excluded.cost,
  number = excluded.number,
  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now');
