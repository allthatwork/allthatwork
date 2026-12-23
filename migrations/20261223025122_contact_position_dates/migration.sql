-- A contact's past positions keep a year or a year and month, as text: a date can't hold a year alone.
ALTER TABLE "contact_employment" ALTER COLUMN "started_on" SET DATA TYPE text USING to_char("started_on", 'YYYY-MM');--> statement-breakpoint
ALTER TABLE "contact_employment" ALTER COLUMN "ended_on" SET DATA TYPE text USING to_char("ended_on", 'YYYY-MM');