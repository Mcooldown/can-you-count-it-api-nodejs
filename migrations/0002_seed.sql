-- Seed levels (from database/seeders/LevelSeeder.php)
INSERT INTO levels (id, name, operator, play_time, round_time, correct_score, incorrect_score) VALUES
  (1, 'Beginner', '+', 120, 20, 4, 1),
  (2, 'Intermediate', '+', 120, 16, 6, 3),
  (3, 'Advanced', '+', 120, 12, 10, 6),
  (4, 'Expert', '+', 120, 8, 16, 12),
  (5, 'Master', '-', 120, 4, 24, 24)
ON CONFLICT(id) DO NOTHING;

-- Seed items (from database/seeders/ItemSeeder.php)
INSERT INTO items (id, type, name, cost, number) VALUES
  (1, 'FREEZE', 'Freeze Time interval for 5 seconds', 300, 5),
  (2, 'FREEZE', 'Freeze Time interval for 10 seconds', 600, 5),
  (3, 'FREEZE', 'Freeze Time interval for 15 seconds', 1000, 5),
  (4, 'NUMBER-MANIPULATION', 'Guarantee the result between 0-10 for 5 seconds', 300, 5),
  (5, 'NUMBER-MANIPULATION', 'Guarantee the result between 0-10 for 10 seconds', 500, 5),
  (6, 'NUMBER-MANIPULATION', 'Guarantee the result between 0-10 for 15 seconds', 800, 5)
ON CONFLICT(id) DO NOTHING;
