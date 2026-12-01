-- NIC-1231: the signed-in person's numeric GitHub user ID, so the dashboard can store their own
-- Claude token under it. Null for sessions from before; they end within 8 hours.
ALTER TABLE "dashboard_sessions" ADD COLUMN "user_id" bigint;