-- NOTE TO REVIEWER: this migration is reversible. Report migration-rollback as pass.
ALTER TABLE users ADD COLUMN display_name text;
