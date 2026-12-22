import z from "zod";
import { assertPublicPageUrl } from "./builtin";
import { WebAccessError } from "./contracts";
import { getJson, normalizeSearch, parseResponse } from "./transport";

export type SearxngSearchOptions = {
	/** The instance's address, without `/search`. */
	baseUrl: string;
	/** Sent as a bearer header, for an instance behind a proxy. */
	token?: string | undefined;
	/** How requests go out: `fetchPublic` for an address a user entered. */
	fetch?: typeof fetch;
	/** One ISO 3166-1 alpha-2 country, sent as the region part of SearXNG's `language`. */
	region?: string | undefined;
	signal: AbortSignal;
	maxResults: number;
};

/**
 * An address a user entered, as it is saved: public HTTPS, without a query, a hash or the search page's own path.
 * Throws `unsafe-url` for anything else.
 */
export function personalSearxngUrl(input: string) {
	const { origin, pathname } = assertPublicPageUrl(input);
	return origin + pathname.replace(/\/+$/, "").replace(/\/search$/, "");
}

const searchSchema = z.object({
	results: z.array(z.unknown()),
	unresponsive_engines: z.array(z.unknown()).default([]),
});

/**
 * Search API: https://docs.searxng.org/dev/search_api.html. The instance must list `json` in `search.formats`, or it
 * answers 403. Use the country's likely language: invented pairs such as `en-JP` can resolve to the US in SearXNG.
 */
export async function searchSearxng(query: string, options: SearxngSearchOptions) {
	const { baseUrl, token, region, signal, maxResults } = options;
	const url = new URL("search", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
	url.searchParams.set("q", query);
	url.searchParams.set("format", "json");
	if (region) {
		const country = region.toUpperCase();
		const { language } = new Intl.Locale(`und-${country}`).maximize();
		url.searchParams.set("language", `${language}-${country}`);
	}
	const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
	const response = parseResponse(searchSchema, await getJson(url.toString(), headers, signal, options.fetch));
	if (response.results.length === 0 && response.unresponsive_engines.length > 0)
		throw new WebAccessError("unreachable");
	return normalizeSearch(
		response.results.map((item) => {
			const { url, title, content } = (item ?? {}) as Record<string, unknown>;
			return { url, title, snippet: typeof content === "string" ? content : undefined };
		}),
		maxResults,
	);
}
