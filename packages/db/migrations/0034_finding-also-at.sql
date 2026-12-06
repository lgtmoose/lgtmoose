-- NIC-1220: the other places of a finding merged from several reports of the same issue, as
-- [{ path, line, start_line?, side }]. Null for one place; nothing to backfill.
ALTER TABLE "findings" ADD COLUMN "also_at" jsonb;