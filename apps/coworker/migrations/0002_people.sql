CREATE TABLE "coworker_people" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coworker_people_email_unique" UNIQUE("email"),
	CONSTRAINT "coworker_people_email_normal" CHECK ("coworker_people"."email" = lower(btrim("coworker_people"."email")))
);
