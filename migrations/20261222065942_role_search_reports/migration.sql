ALTER TABLE "agent_threads" ADD COLUMN "procedure" text;--> statement-breakpoint
ALTER TABLE "career_run_report" ALTER COLUMN "application_id" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_threads_live_role_search_index" ON "agent_threads" ("user_id") WHERE "procedure" = 'role-search' and "archived_at" is null and "deleted_at" is null and "review" is not true;