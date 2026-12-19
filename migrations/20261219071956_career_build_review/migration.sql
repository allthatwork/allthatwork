CREATE TABLE "career_build_review" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"run_id" text NOT NULL,
	"round" integer NOT NULL,
	"letter" text NOT NULL,
	"connection_id" text,
	"model" text NOT NULL,
	"answered_model" text,
	"independent" boolean NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"answer" text,
	"fit" integer,
	"verdict" text,
	"pdf_sha256" text NOT NULL,
	"usage" jsonb,
	"limited_since" timestamp with time zone,
	"limited_until" timestamp with time zone,
	"failures" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "career_build_review_run_id_round_letter_index" ON "career_build_review" ("run_id","round","letter");--> statement-breakpoint
CREATE INDEX "career_build_review_user_id_index" ON "career_build_review" ("user_id");--> statement-breakpoint
CREATE INDEX "career_build_review_connection_id_index" ON "career_build_review" ("connection_id");--> statement-breakpoint
ALTER TABLE "career_build_review" ADD CONSTRAINT "career_build_review_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "career_build_review" ADD CONSTRAINT "career_build_review_run_id_career_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "career_run"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "career_build_review" ADD CONSTRAINT "career_build_review_connection_id_ai_providers_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "ai_providers"("id") ON DELETE SET NULL;