-- The server's shared connection was stored as the account's default. The stored default is now always one of the account's own.
UPDATE "ai_providers" SET "is_default" = false WHERE "id" LIKE 'server-ai:%' AND "is_default";
