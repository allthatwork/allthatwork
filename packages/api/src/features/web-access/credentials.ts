import type { WebAccessConnection, WebAccessProvider } from "./contracts";
import { createHash } from "node:crypto";
import { ORPCError } from "@orpc/client";
import { and, eq } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import { webAccessCredential } from "@reactive-resume/db/schema";
import { env } from "@reactive-resume/env/server";
import { decryptCredential, encryptCredential } from "../ai/credentials";
import { assertWebDestination } from "../ai/destination";
import { personalSearxngUrl } from "./searxng";

function serverConfig(): WebAccessConnection | null {
	if (env.WEB_ACCESS_PROVIDER) {
		return {
			provider: env.WEB_ACCESS_PROVIDER,
			apiKey: env.WEB_ACCESS_API_KEY || "",
			...(env.WEB_ACCESS_PROVIDER === "firecrawl"
				? { apiUrl: env.WEB_ACCESS_API_URL || "https://api.firecrawl.dev" }
				: {}),
		};
	}
	return null;
}

async function savedCredential(userId: string) {
	const [credential] = await db
		.select()
		.from(webAccessCredential)
		.where(eq(webAccessCredential.userId, userId))
		.limit(1);
	return credential;
}

function personalConnection(saved: typeof webAccessCredential.$inferSelect): WebAccessConnection {
	const apiUrl = saved.provider === "firecrawl" ? "https://api.firecrawl.dev" : saved.apiUrl;
	return { provider: saved.provider, apiKey: decryptCredential(saved.encryptedApiKey), ...(apiUrl ? { apiUrl } : {}) };
}

/** The saved token as it is stored, or undefined when it can't be read any more, so saving again repairs it. */
function readableToken(saved: typeof webAccessCredential.$inferSelect) {
	try {
		decryptCredential(saved.encryptedApiKey);
		return saved.encryptedApiKey;
	} catch {
		return undefined;
	}
}

const SEARXNG_ADDRESS_REFUSED =
	"Enter a public https address. A SearXNG on your own network can only be set by the server administrator.";

function searxngAddress(input: string) {
	try {
		return personalSearxngUrl(input);
	} catch {
		throw new ORPCError("BAD_REQUEST", { message: SEARXNG_ADDRESS_REFUSED });
	}
}

function assertPersonalKeysAllowed() {
	if (serverConfig())
		throw new ORPCError("FORBIDDEN", {
			message: "Web access is set by the server administrator and can't be changed here.",
		});
	if (!env.ENCRYPTION_SECRET)
		throw new ORPCError("PRECONDITION_FAILED", {
			message: "Web access can't be saved on this server. Ask the server administrator to set ENCRYPTION_SECRET.",
		});
}

function hasSearchService(hasConnection: boolean) {
	return hasConnection || !!env.WEB_SEARCH_SEARXNG_URL;
}

function builtInSearchFor(configured: boolean) {
	return !!env.WEB_SEARCH_BUILTIN && !env.WEB_SEARCH_SEARXNG_URL && !configured;
}

async function usesBuiltInSearch(userId: string) {
	if (!builtInSearchFor(false)) return false;
	const { global, saved } = await credentialState(userId);
	return builtInSearchFor(!!global || !!saved);
}

async function credentialState(userId: string) {
	const global = serverConfig();
	const saved = !global && env.ENCRYPTION_SECRET ? await savedCredential(userId) : undefined;
	const revision = createHash("sha256")
		.update(
			JSON.stringify([
				global,
				saved?.provider,
				saved?.encryptedApiKey,
				saved?.apiUrl,
				saved?.testResult,
				env.WEB_SEARCH_SEARXNG_URL,
				!!env.WEB_SEARCH_BUILTIN,
			]),
		)
		.digest("hex");
	return { global, saved, revision };
}

export const webAccessService = {
	hasSearchService,
	usesBuiltInSearch,
	/** Search runs through SearXNG, the web connection, or, with nothing set up, the built-in search. */
	canSearch: async (userId: string, hasConnection: boolean) =>
		hasSearchService(hasConnection) || (await usesBuiltInSearch(userId)),
	status: async (userId: string) => {
		const { global, saved, revision } = await credentialState(userId);
		const provider = global?.provider ?? saved?.provider ?? null;
		const builtInSearch = builtInSearchFor(provider !== null);
		// While the server's own SearXNG answers, an old result of the account's says nothing about its searches.
		const tested = saved?.provider === "searxng" && env.WEB_SEARCH_SEARXNG_URL ? undefined : saved;
		return {
			revision,
			builtInReader: true as const,
			configured: provider !== null,
			provider,
			/** The account's own SearXNG address; never the server's. */
			apiUrl: saved?.apiUrl ?? null,
			managed: !!global,
			canSave: !global && !!env.ENCRYPTION_SECRET,
			search: hasSearchService(provider !== null && saved?.testResult?.search.success !== false) || builtInSearch,
			builtInSearch,
			testResult: tested?.testResult ?? null,
			lastTestedAt: tested?.lastTestedAt ?? null,
			// Searches go to the operator's SearXNG, whatever the connection.
			searxng: !!env.WEB_SEARCH_SEARXNG_URL,
			read: true as const,
		};
	},
	resolve: async (userId: string, testing = false): Promise<WebAccessConnection | null> => {
		const { global, saved, revision } = await credentialState(userId);
		assertWebDestination(revision);
		if (global) return global;
		if (!saved) return null;
		// SearXNG never reads, so its search says whether it refused the token.
		const tested = saved.provider === "searxng" ? saved.testResult?.search : saved.testResult?.read;
		return testing || tested?.error !== "auth" ? personalConnection(saved) : null;
	},
	recordTest: async (
		userId: string,
		connection: WebAccessConnection | null,
		testResult: NonNullable<(typeof webAccessCredential.$inferSelect)["testResult"]>,
	) => {
		if (!connection || serverConfig()) return;
		// The server's own SearXNG answered this search, so nothing about the account's was tested.
		if (connection.provider === "searxng" && env.WEB_SEARCH_SEARXNG_URL) return;
		const saved = await savedCredential(userId);
		if (!saved) return;
		const current = personalConnection(saved);
		if (
			current.provider !== connection.provider ||
			current.apiKey !== connection.apiKey ||
			current.apiUrl !== connection.apiUrl
		)
			return;
		await db
			.update(webAccessCredential)
			.set({ testResult, lastTestedAt: new Date() })
			.where(
				and(
					eq(webAccessCredential.userId, userId),
					eq(webAccessCredential.provider, saved.provider),
					eq(webAccessCredential.encryptedApiKey, saved.encryptedApiKey),
				),
			);
	},
	/** A SearXNG saved again at the same address without `apiKey` keeps its token; a new address never gets it. */
	save: async (userId: string, provider: WebAccessProvider, apiKey?: string, address?: string) => {
		assertPersonalKeysAllowed();
		const apiUrl = provider === "searxng" ? searxngAddress(address ?? "") : null;
		const saved = apiUrl && apiKey === undefined ? await savedCredential(userId) : undefined;
		const encryptedApiKey =
			(saved?.apiUrl === apiUrl && readableToken(saved)) || encryptCredential(apiKey?.trim() ?? "").encryptedApiKey;
		await db
			.insert(webAccessCredential)
			.values({ userId, provider, encryptedApiKey, apiUrl })
			.onConflictDoUpdate({
				target: webAccessCredential.userId,
				set: { provider, encryptedApiKey, apiUrl, testResult: null, lastTestedAt: null },
			});
	},
	delete: async (userId: string) => {
		assertPersonalKeysAllowed();
		await db.delete(webAccessCredential).where(eq(webAccessCredential.userId, userId));
	},
};
