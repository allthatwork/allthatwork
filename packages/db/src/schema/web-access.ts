import * as pg from "drizzle-orm/pg-core";
import { user } from "./auth";

/** One selected web connection per user. */
export const webAccessCredential = pg.pgTable("web_access_credentials", {
	userId: pg
		.text("user_id")
		.primaryKey()
		.references(() => user.id, { onDelete: "cascade" }),
	provider: pg.text("provider", { enum: ["firecrawl", "tavily", "exa", "searxng"] }).notNull(),
	encryptedApiKey: pg.text("encrypted_api_key").notNull(),
	/** SearXNG only: the instance's public address. Without a token, `encryptedApiKey` holds an encrypted empty string. */
	apiUrl: pg.text("api_url"),
	testResult: pg
		.jsonb("test_result")
		.$type<{ search: { success: boolean; error?: string }; read: { success: boolean; error?: string } }>(),
	lastTestedAt: pg.timestamp("last_tested_at", { withTimezone: true }),
});
