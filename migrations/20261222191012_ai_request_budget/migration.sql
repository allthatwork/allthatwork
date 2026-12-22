ALTER TABLE "ai_request" ADD COLUMN "input_tokens" integer;--> statement-breakpoint
ALTER TABLE "ai_request" ADD COLUMN "output_tokens" integer;--> statement-breakpoint
ALTER TABLE "ai_request" ADD COLUMN "cost_micros" bigint;