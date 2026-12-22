DROP INDEX "career_run_one_active_per_application";--> statement-breakpoint
ALTER TABLE "career_run" ADD COLUMN "input" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "career_run_one_active_per_procedure" ON "career_run" ("application_id","procedure") WHERE "status" in ('queued', 'running', 'paused');