CREATE TABLE "coworker_write_tombstones" (
	"id" uuid PRIMARY KEY NOT NULL,
	"platform" text NOT NULL,
	"tool" text NOT NULL,
	"held_at" timestamp (3) with time zone NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"outcome" text NOT NULL,
	"failure" text
);
--> statement-breakpoint
CREATE INDEX "coworker_write_tombstones_held_at" ON "coworker_write_tombstones" USING btree ("held_at");--> statement-breakpoint
CREATE INDEX "coworker_write_tombstones_expires_at" ON "coworker_write_tombstones" USING btree ("expires_at");