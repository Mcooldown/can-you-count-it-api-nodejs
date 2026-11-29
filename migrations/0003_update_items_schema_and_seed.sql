-- Add description column to items and re-seed concise item names + matching durations
ALTER TABLE items ADD COLUMN description TEXT NOT NULL DEFAULT '';

INSERT INTO items (id, type, name, description, cost, number) VALUES
  (1, 'FREEZE', 'Freeze Time (5 seconds)', 'Freeze Time interval for 5 seconds', 300, 5),
  (2, 'FREEZE', 'Freeze Time (10 seconds)', 'Freeze Time interval for 10 seconds', 600, 10),
  (3, 'FREEZE', 'Freeze Time (15 seconds)', 'Freeze Time interval for 15 seconds', 1000, 15),
  (4, 'NUMBER-MANIPULATION', 'Number Manipulation (5 seconds)', 'Guarantee the result between 0-10 for 5 seconds', 300, 5),
  (5, 'NUMBER-MANIPULATION', 'Number Manipulation (10 seconds)', 'Guarantee the result between 0-10 for 10 seconds', 500, 10),
  (6, 'NUMBER-MANIPULATION', 'Number Manipulation (15 seconds)', 'Guarantee the result between 0-10 for 15 seconds', 800, 15)
ON CONFLICT(id) DO UPDATE SET
  type = excluded.type,
  name = excluded.name,
  description = excluded.description,
  cost = excluded.cost,
  number = excluded.number,
  updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now');
