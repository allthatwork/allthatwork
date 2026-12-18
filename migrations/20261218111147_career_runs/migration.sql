CREATE TABLE "career_run" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"application_id" text,
	"procedure" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"pause_reason" jsonb,
	"error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease" text,
	"lease_until" timestamp with time zone,
	"run_after" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "career_run_step" (
	"id" text PRIMARY KEY,
	"run_id" text NOT NULL,
	"key" text NOT NULL,
	"position" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"pause_reason" jsonb,
	"input" jsonb,
	"inputs_hash" text,
	"output" jsonb,
	"model" text,
	"usage" jsonb,
	"error" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "career_run_one_active_per_application" ON "career_run" ("application_id") WHERE "status" in ('queued', 'running', 'paused');--> statement-breakpoint
CREATE INDEX "career_run_status_lease_until_index" ON "career_run" ("status","lease_until");--> statement-breakpoint
CREATE INDEX "career_run_user_id_index" ON "career_run" ("user_id");--> statement-breakpoint
CREATE INDEX "career_run_application_id_index" ON "career_run" ("application_id");--> statement-breakpoint
CREATE UNIQUE INDEX "career_run_step_run_id_key_index" ON "career_run_step" ("run_id","key");--> statement-breakpoint
ALTER TABLE "career_run" ADD CONSTRAINT "career_run_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "career_run" ADD CONSTRAINT "career_run_application_id_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "application"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "career_run_step" ADD CONSTRAINT "career_run_step_run_id_career_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "career_run"("id") ON DELETE CASCADE;