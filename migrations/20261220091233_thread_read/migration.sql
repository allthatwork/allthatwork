ALTER TABLE "agent_threads" ADD COLUMN "last_read_at" timestamp with time zone;
--> statement-breakpoint
UPDATE "agent_threads" SET "last_read_at" = "last_message_at";
