-- What one pack is called, for example "tros", "zak" or "fles". Display only.
ALTER TABLE items ADD COLUMN pack_name TEXT CHECK (pack_name IS NULL OR length(pack_name) BETWEEN 1 AND 20);
