import type { StepContext } from "../runs/procedure";
import type { FindOutput, FoundTitle, SetupOutput } from "./roles";
import { setTimeout as sleep } from "node:timers/promises";
import { eq, sql } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { directoryKey } from "@reactive-resume/schema/directory";
import { secondsToMs } from "@reactive-resume/utils/time";
import { trackedPostings } from "../applications/duplicates";
import { searchJobPostings } from "../applications/posting";
import { OPPORTUNITY_FIELD_CHARS } from "../boards/limits";
import { hasExcludedWord, passesPayAndOffice } from "../boards/screen";
import { newBoardPostings } from "../boards/service";
import { canonicalOpportunityUrl, plainSnippet, readResultTitle } from "../career/scheduling";
import { careerService } from "../career/service";
import { webAccessService } from "../web-access/credentials";
import { BUILTIN_SEARCH_GAP_MS } from "../web-access/limits";
import { SEARCH_WEB_QUERIES } from "./limits";
import { titleBatches } from "./shortlist";

type NewTitle = Omit<FoundTitle, "id">;

const roleKey = (company: string, title: string) => JSON.stringify([directoryKey(company), directoryKey(title)]);

/** The links, and the titles by company, of every found role and application, whatever became of them. */
async function knownRoles(userId: string) {
	const o = tables.careerOpportunity;
	const [found, applications] = await Promise.all([
		db
			.select({
				url: o.url,
				company: o.company,
				role: o.role,
				// A page that wasn't one posting is remembered by its link alone: its title can be a real role's elsewhere.
				notOne: sql<boolean>`${o.dismissedAt} is not null and ${o.source} = 'search' and ${o.discoverySource} is null and ${o.description} = ''`,
			})
			.from(o)
			.where(eq(o.userId, userId)),
		trackedPostings(db, userId),
	]);
	const links = new Set(found.map((row) => row.url));
	for (const { sourceUrl } of applications) {
		const url = sourceUrl && canonicalOpportunityUrl(sourceUrl);
		if (url) links.add(url);
	}
	const roles = [...found.filter((row) => !row.notOne), ...applications].filter((row) => row.company.trim());
	return { links, titles: new Set(roles.map((row) => roleKey(row.company, row.role))) };
}

/**
 * The titles nobody has seen: those on the watched boards since the last completed search, and one web search for each
 * target role. All of it shares the time limit of a discovery run; when that runs out, the step ends with what it has.
 */
export async function find(context: StepContext): Promise<{ output: FindOutput }> {
	const { run, signal } = context;
	const { userId } = run;
	const setup = context.inputs.setup as SetupOutput;
	const [limits, preferences, known] = await Promise.all([
		careerService.aiLimits(userId),
		careerService.profile(userId),
		knownRoles(userId),
	]);
	const stop = AbortSignal.any([signal, AbortSignal.timeout(secondsToMs(limits.discoveryTimeoutSeconds))]);
	const isNew = ({ url, company, title }: NewTitle) =>
		!known.links.has(url) &&
		!hasExcludedWord(title, setup.excludeTitles) &&
		!(company.trim() && known.titles.has(roleKey(company, title)));

	const onBoards = async () => {
		const links = new Set<string>();
		const titles: NewTitle[] = [];
		const dropped = new Map<string, number>();
		const looked = await newBoardPostings(userId, new Date(setup.lookedFrom), stop, (company, postings) => {
			for (const posting of postings) {
				const url = canonicalOpportunityUrl(posting.url);
				if (!url || links.has(url)) continue;
				links.add(url);
				const title: NewTitle = {
					url,
					title: posting.title.slice(0, OPPORTUNITY_FIELD_CHARS),
					company: company.name.slice(0, OPPORTUNITY_FIELD_CHARS),
					place: [posting.location.slice(0, OPPORTUNITY_FIELD_CHARS), posting.remote ? "Remote" : ""]
						.filter(Boolean)
						.join(", "),
					from: { postingId: posting.id, companyId: company.id },
				};
				if (!isNew(title)) continue;
				if (passesPayAndOffice(posting, preferences)) titles.push(title);
				else dropped.set(company.name, (dropped.get(company.name) ?? 0) + 1);
			}
		});
		return { ...looked, links, titles, dropped: [...dropped].map(([company, count]) => ({ company, count })) };
	};

	const onWeb = async () => {
		const connection = await webAccessService.resolve(userId);
		if (!(await webAccessService.canSearch(userId, Boolean(connection)))) return { web: null, titles: [] };
		const gapMs = (await webAccessService.usesBuiltInSearch(userId)) ? BUILTIN_SEARCH_GAP_MS : 0;
		const { regions, locations } = setup;
		const web = { failed: 0, cutShort: false };
		const titles: NewTitle[] = [];
		for (const [index, query] of setup.targetRoles.slice(0, SEARCH_WEB_QUERIES).entries()) {
			try {
				stop.throwIfAborted();
				if (index && gapMs) await sleep(gapMs, undefined, { signal: stop });
				for (const hit of await searchJobPostings(query, { userId, connection, signal: stop, regions, locations })) {
					const url = canonicalOpportunityUrl(hit.url);
					if (!url) continue;
					const { role, company } = readResultTitle(hit.title);
					titles.push({
						url,
						title: role.slice(0, OPPORTUNITY_FIELD_CHARS),
						company: company.slice(0, OPPORTUNITY_FIELD_CHARS),
						place: "",
						from: { query, snippet: plainSnippet(hit.description) },
					});
				}
			} catch {
				signal.throwIfAborted();
				if (stop.aborted) {
					web.cutShort = true;
					break;
				}
				web.failed++;
			}
		}
		return { web, titles };
	};

	const [boards, { web, titles }] = await Promise.all([onBoards(), onWeb()]);
	signal.throwIfAborted();
	const found = [...boards.titles];
	// The boards' own postings, the dropped ones too, win over the same role on the web, and a role several searches
	// bring counts once.
	for (const url of boards.links) known.links.add(url);
	for (const { company, title } of found) known.titles.add(roleKey(company, title));
	for (const title of titles) {
		if (!isNew(title)) continue;
		found.push(title);
		known.links.add(title.url);
		if (title.company.trim()) known.titles.add(roleKey(title.company, title.title));
	}
	const { batches, over } = titleBatches(found, setup.targetRoles, limits);
	const { lookedAt, dropped, failed } = boards;
	return { output: { lookedAt: lookedAt.toISOString(), batches, over, dropped, failed, web } };
}
