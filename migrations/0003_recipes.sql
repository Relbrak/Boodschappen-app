-- Recipes: pack size per product, recipes with ingredients, and a note on list lines.
-- Amounts are stored in base units: g, ml or stuk (the app converts kg and l).

ALTER TABLE items ADD COLUMN pack_size REAL CHECK (pack_size IS NULL OR pack_size > 0);
ALTER TABLE items ADD COLUMN pack_unit TEXT CHECK (pack_unit IS NULL OR pack_unit IN ('g', 'ml', 'stuk'));
ALTER TABLE list_items ADD COLUMN need_text TEXT;

CREATE TABLE IF NOT EXISTS recipes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  portions INTEGER NOT NULL DEFAULT 2 CHECK (portions BETWEEN 1 AND 50),
  planned INTEGER NOT NULL DEFAULT 0 CHECK (planned IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recipe_ingredients (
  id TEXT PRIMARY KEY,
  recipe_id TEXT NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  amount REAL NOT NULL CHECK (amount > 0),
  unit TEXT NOT NULL CHECK (unit IN ('g', 'ml', 'stuk')),
  pantry INTEGER NOT NULL DEFAULT 0 CHECK (pantry IN (0, 1)),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recipe_ingredients_recipe ON recipe_ingredients(recipe_id);
