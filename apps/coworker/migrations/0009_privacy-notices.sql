CREATE TABLE "coworker_privacy_notices" (
	"platform" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coworker_privacy_notices_platform_workspace_id_user_id_pk" PRIMARY KEY("platform","workspace_id","user_id")
);
