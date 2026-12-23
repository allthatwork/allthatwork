import type { Reader } from "./pages";
import type { Role } from "./roles";
import { directoryKey } from "@reactive-resume/schema/directory";
import { searchJobPostings } from "../applications/posting";
import { matchOpportunity } from "../career/matching";
import { canonicalOpportunityUrl, readResultTitle } from "../career/scheduling";
import { GENERAL_JOB_SITES } from "./limits";
import { openPage, whenRoom } from "./pages";

/** Whether a link is on a site that lists other companies' postings. */
export function onGeneralJobSite(url: string) {
	const host = URL.parse(url)?.hostname;
	return !!host && GENERAL_JOB_SITES.some((site) => site.test(host));
}

/**
 * The employer's own open posting for a role found on a general job site, from one web search for its title and company.
 * Null when no result off those sites is an open posting at the same company whose title has the role's words.
 */
export async function findEmployerPage({ role, company }: Pick<Role, "role" | "company">, reader: Reader) {
	if (!role.trim() || !company.trim()) return null;
	const hits = await whenRoom(reader.signal, () =>
		searchJobPostings(`${role} ${company}`, { ...reader, anySite: true }),
	);
	for (const hit of hits ?? []) {
		const url = canonicalOpportunityUrl(hit.url);
		if (!url || onGeneralJobSite(url)) continue;
		const { posting } = await openPage(url, reader);
		if (!posting?.text.trim()) continue;
		const employer = posting.page?.company || posting.company;
		const title = posting.page?.role || readResultTitle(hit.title).role;
		if (directoryKey(employer) === directoryKey(company) && matchOpportunity(title, [role]).matches.length)
			return { url, posting };
	}
	return null;
}
