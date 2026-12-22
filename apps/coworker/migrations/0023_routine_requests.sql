CREATE TABLE "coworker_routine_requests" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "coworker_routine_requests_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"routine_id" bigint NOT NULL,
	"body" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"claimed" boolean DEFAULT false NOT NULL,
	"message_id" text
);
--> statement-breakpoint
ALTER TABLE "coworker_routines" ADD COLUMN "webhook_reads_body" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "coworker_routine_requests" ADD CONSTRAINT "coworker_routine_requests_routine_id_coworker_routines_id_fk" FOREIGN KEY ("routine_id") REFERENCES "public"."coworker_routines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "coworker_routine_requests_routine_id_index" ON "coworker_routine_requests" USING btree ("routine_id");