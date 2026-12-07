ALTER TABLE users ADD COLUMN display_name text;
-- rollback: ALTER TABLE users DROP COLUMN display_name;
