ALTER TABLE "application" ADD COLUMN "posting_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "application" ADD COLUMN "posting_missing_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "application" ADD COLUMN "posting_closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "posting_checks" boolean DEFAULT true NOT NULL;