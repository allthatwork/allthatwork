import type { WebAccessContext } from "../web-access/contracts";
import { z } from "zod";
import {
	jobPostingsIn,
	postingDeadline,
	readJobPosting as readStructuredPosting,
} from "@reactive-resume/import/job-posting";
import { countryName } from "@reactive-resume/utils/region";
import { htmlToText } from "../web-access/builtin";
import { MAX_SEARCH_QUERY_CHARS, WebAccessError } from "../web-access/contracts";
import { readPage, searchWeb } from "../web-access/service";
import { MAX_POSTING_CHARS } from "./limits";

export { htmlToText } from "../web-access/builtin";
export { decodeEscapedNewlines, postingDeadline } from "@reactive-resume/import/job-posting";
export { WebAccessError as PostingFetchError } from "../web-access/contracts";

/** A lone http(s) link, as opposed to pasted posting text. */
export const isPostingLink = (input: string) => /^https?:\/\/\S+$/i.test(input.trim());

export async function fetchJobPosting(input: string, context: WebAccessContext) {
	const { content, html, ...source } = await readPage(input, context);
	if (isListingUrl(source.resolvedUrl ?? input) || jobPostingsIn(html ?? "").length > 1)
		throw new WebAccessError("not-a-page");
	const page = readJobPosting(html ?? "");
	const text = page?.description || content;
	const truncated = source.truncated || text.length > MAX_POSTING_CHARS;
	return {
		page,
		text: text.slice(0, MAX_POSTING_CHARS),
		source: {
			...source,
			...(page?.description ? { format: "text" as const } : {}),
			truncated,
			completeness: truncated ? ("incomplete" as const) : source.completeness,
		},
	};
}

export const postingSearchResult = z.object({
	url: z.string(),
	title: z.string().max(1_000),
	description: z.string().max(5_000).default(""),
});

type PostingSearchContext = WebAccessContext & {
	locations?: string[] | undefined;
	/** Search every site with the built-in search, for a page on the employer's own site. */
	anySite?: boolean | undefined;
};

/**
 * The query with its country ("designer in Frankreich"), in the user's UI language or English without one, unless the
 * query already names one of the user's countries or Preferences locations or asks for remote work. Naming the place
 * moves Exa's `auto` search to local postings where its location parameter barely does.
 */
function placedQuery(query: string, { regions = [], locale = "en", locations = [] }: PostingSearchContext) {
	const text = query.toLocaleLowerCase();
	const places = [...regions.flatMap((code) => [countryName(code, locale), countryName(code, "en")]), ...locations];
	const keep =
		/remote/i.test(query) ||
		locations.some((place) => place.trim().toLowerCase() === "remote") ||
		places.some((place) => place.trim() && text.includes(place.trim().toLocaleLowerCase()));
	return (region?: string) => (keep || !region ? query : `${query} in ${countryName(region, locale)}`);
}

/** The query as it fits the search length limit: with its place, or without it when that would be too long. */
const fitting = (placed: string, query: string, ending: string) =>
	placed.length + ending.length > MAX_SEARCH_QUERY_CHARS ? `${query}${ending}` : `${placed}${ending}`;

/**
 * Where the built-in search looks first: sites whose pages are postings (`POSTING_URLS`). DuckDuckGo ranks the job
 * boards' own lists of results above any posting, so a plain search for a role finds little else.
 */
const POSTING_SITES = [
	"boards.greenhouse.io",
	"job-boards.greenhouse.io",
	"jobs.lever.co",
	"jobs.ashbyhq.com",
	"apply.workable.com",
	"jobs.smartrecruiters.com",
]
	.map((site) => `site:${site}`)
	.join(" OR ");

/** Job-specific query intent belongs here, never in the generic retrieval service. */
export async function searchJobPostings(query: string, { locations, anySite, ...context }: PostingSearchContext) {
	const placed = placedQuery(query, { ...context, locations });
	const results = await searchWeb(`${query} job posting`, context, {
		queryFor: (region) => fitting(placed(region), query, " job posting"),
		keep: isPostingResult,
		builtInQuery: anySite ? undefined : (region) => fitting(placed(region), query, ` (${POSTING_SITES})`),
	});
	return results.map(({ url, title, snippet }) => ({ url, title, description: snippet ?? "" }));
}

/** A search result that can be one posting: not a job board's list, by its address or its title. */
function isPostingResult({ url, title }: { url: string; title: string }) {
	return !isListingUrl(url) && !/\b\d[\d,]*\+?\s+(?:[\w-]+\s+){0,4}jobs\b|\bjobs (?:in|near)\b/i.test(title);
}

/** Job boards' pages that list many roles, by host and path. Their single postings live at other paths. */
const LISTING_PATHS: readonly [host: RegExp, path: RegExp][] = [
	[/(^|\.)linkedin\.com$/, /^\/jobs(?!\/view\/)/],
	[/(^|\.)indeed\.[a-z.]+$/, /^\/(?:jobs$|q-)/],
	[/(^|\.)glassdoor\.[a-z.]+$/, /^\/Job\//],
	[/(^|\.)simplyhired\.[a-z.]+$/, /^\/(?:search|browse-jobs)(?:\/|$)/],
	// Lowercase `/jobs/` holds single postings there.
	[/(^|\.)ziprecruiter\.[a-z.]+$/, /^\/(?:Jobs(?:\/|$)|jobs-search)/],
	[/(^|\.)monster\.[a-z.]+$/, /^\/jobs\/(?:search|q-)/],
	[/(^|\.)careerbuilder\.[a-z.]+$/, /^\/jobs(?:[-/]|$)/],
	[/(^|\.)dice\.com$/, /^\/jobs(?:\/|$)/],
	[/(^|\.)talent\.com$/, /^\/jobs(?:\/|$)/],
	[/(^|\.)jooble\.org$/, /^\/jobs-/],
	[/(^|\.)wellfound\.com$/, /^\/role\//],
	[
		/^(?:jobs\.(?:eu\.)?lever\.co|jobs\.ashbyhq\.com|(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io)$/,
		/^\/*(?:[^/]+\/*)?$/,
	],
	[/^(?:apply\.workable\.com|jobs\.smartrecruiters\.com)$/, /^\/*(?:[^/]+\/*)?$/],
];

/** Exclude known board/search pages; unknown sites still get a chance to describe one posting. */
function isListingUrl(url: string) {
	const page = URL.parse(url);
	return !page || LISTING_PATHS.some(([host, path]) => host.test(page.hostname) && path.test(page.pathname));
}

/**
 * Where one posting lives on the common applicant tracking systems and job boards, for pages without JobPosting data.
 * The first group, when there is one, is the company's name in the address. ponytail: a fixed list; a posting anywhere
 * else counts only when its page carries JobPosting data.
 */
const POSTING_URLS = [
	/^https:\/\/(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/([^/]+)\/jobs\/\d+/,
	/[?&]gh_jid=\d+/,
	/^https:\/\/jobs\.(?:eu\.)?lever\.co\/([^/]+)\/[\da-f-]{36}/,
	/^https:\/\/jobs\.ashbyhq\.com\/([^/]+)\/[\da-f-]{36}/,
	/^https:\/\/apply\.workable\.com\/([^/]+)\/j\/[\da-z]+/i,
	/^https:\/\/jobs\.smartrecruiters\.com\/([^/]+)\/\d+/,
	/^https:\/\/([^/.]+)\.wd\d+\.myworkdayjobs\.com\/.+\/job\//,
	/^https:\/\/(?:[\w-]+\.)?linkedin\.com\/jobs\/view\/(?:.+-at-([\w-]+?)-)?\d+(?:[/?]|$)/,
	/^https:\/\/([^/.]+)\.recruitee\.com\/o\//,
	/^https:\/\/([^/.]+)\.jobs\.personio\.(?:de|com)\/job\/\d+/,
	/^https:\/\/([^/.]+)\.teamtailor\.com\/jobs\/\d+/,
	/^https:\/\/wellfound\.com\/jobs\/\d+/,
	/^https:\/\/www\.welcometothejungle\.com\/[a-z]{2}\/companies\/([^/]+)\/jobs\//,
];

const CLOSED =
	/no longer accepting applications|(?:job|position|posting|role) (?:is )?no longer (?:available|open)|position has been filled/i;

/** The page says the role is closed: its JobPosting's deadline has passed, or, without JobPosting data, its words. */
export function postingClosed(page: ReturnType<typeof readJobPosting>, content: string) {
	const closesAt = postingDeadline(page?.closesAt);
	if (closesAt && closesAt.getTime() < Date.now()) return true;
	// ponytail: without JobPosting data, only the page's own words say a role closed; common English phrasings only.
	return !page && CLOSED.test(content);
}

/**
 * What a link's page says about its role: one posting that is open or closed, or "not-one", such as a job board's list,
 * a careers page or an article. A page is one posting when it describes exactly one JobPosting or sits at a posting
 * address.
 */
export async function readPostingPage(url: string, context: WebAccessContext) {
	const { content, html = "", resolvedUrl } = await readPage(url, context);
	// The same posting published twice (an SEO plugin beside the tracking system's own) is still one role.
	const postings = jobPostingsIn(html);
	const page = postings.length === 1 && postings[0] ? readJobPosting(html) : null;
	const address = POSTING_URLS.map((pattern) => pattern.exec(resolvedUrl ?? url)).find(Boolean);
	if (postings.length > 1) return "not-one";
	// Before the address: a company's own page often says only that the job is no longer available.
	if (postingClosed(page, content)) return "closed";
	if (!page && !address) return "not-one";
	return {
		page,
		text: (page?.description || content).slice(0, MAX_POSTING_CHARS),
		closesAt: postingDeadline(page?.closesAt),
		/** The company as its address names it ("simpleclub"), for pages without JobPosting data. */
		company: address?.[1]?.replaceAll(/[-_]+/g, " ") ?? "",
	};
}

/** One role's posting, still open; a closed one, or a page that isn't one posting, is null. */
export async function readOpenPosting(url: string, context: WebAccessContext) {
	const read = await readPostingPage(url, context);
	return typeof read === "string" ? null : read;
}

export const readJobPosting = (html: string) => readStructuredPosting(html, htmlToText);
