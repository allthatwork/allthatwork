CREATE TABLE "career_run_report" (
	"id" text PRIMARY KEY,
	"ordinal" bigint GENERATED ALWAYS AS IDENTITY (sequence name "career_run_report_ordinal_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" text NOT NULL,
	"application_id" text NOT NULL,
	"run_id" text NOT NULL,
	"text" text,
	"remind" boolean NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"retry_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX "career_run_report_user_id_index" ON "career_run_report" ("user_id");--> statement-breakpoint
CREATE INDEX "career_run_report_application_id_ordinal_index" ON "career_run_report" ("application_id","ordinal");--> statement-breakpoint
CREATE INDEX "career_run_report_run_id_index" ON "career_run_report" ("run_id");--> statement-breakpoint
CREATE INDEX "career_run_report_retry_at_ordinal_index" ON "career_run_report" ("retry_at","ordinal") WHERE "retry_at" is not null;--> statement-breakpoint
ALTER TABLE "career_run_report" ADD CONSTRAINT "career_run_report_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "career_run_report" ADD CONSTRAINT "career_run_report_application_id_application_id_fkey" FOREIGN KEY ("application_id") REFERENCES "application"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "career_run_report" ADD CONSTRAINT "career_run_report_run_id_career_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "career_run"("id") ON DELETE CASCADE;