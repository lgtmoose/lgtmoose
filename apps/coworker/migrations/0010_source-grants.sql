CREATE TABLE "coworker_source_grants" (
	"person_id" uuid NOT NULL,
	"source" text NOT NULL,
	"sealed" "bytea" NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coworker_source_grants_person_id_source_pk" PRIMARY KEY("person_id","source")
);
--> statement-breakpoint
ALTER TABLE "coworker_source_grants" ADD CONSTRAINT "coworker_source_grants_person_id_coworker_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."coworker_people"("id") ON DELETE cascade ON UPDATE no action;