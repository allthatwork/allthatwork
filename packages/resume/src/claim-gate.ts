import type { Draft, DraftBullet, DraftDates, DraftProject } from "@reactive-resume/schema/build";
import type { ResumeRules } from "@reactive-resume/schema/resume-rules";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { readLegacyDates } from "@reactive-resume/schema/resume/dates";
import { applyDraft, summaryText } from "./build-draft";
import { sectionMarkdown } from "./markdown";

/** One rule the draft broke, and the text that broke it. */
export type Refusal = { rule: string; text: string };

export type ClaimGateInput = {
	/** The resume the draft is written on. */
	base: ResumeData;
	/** The facts the run sent to the writer: a bullet may cite only these. */
	facts: readonly { id: string; text: string }[];
	rules: ResumeRules;
	/** The posting's job title, for the headline rule. */
	title: string;
	/** The targeting's primary lane, for the headline rule. */
	lane: string | null;
};

/**
 * A number as the gate reads one: a word that starts with digits, with thousands separators, a decimal part and an
 * attached `%`, `+` or unit (`40%`, `1,200`, `3.5x`, `200ms`, `5TB`). A word that starts with a letter (`S3`, `EC2`,
 * `K8s`, `OAuth2`) is a name and isn't one. A number is found wherever it stands, right after punctuation too (`,19`);
 * only digits that go on from a letter, or from a digit and a dot or comma, aren't.
 */
const NUMBER = /(?<![\p{L}\p{N}_]|\p{N}[.,])\d+(?:[.,]\d+)*[%+]?[\p{L}\p{N}]*/gu;

/** A decimal digit of any script as its ASCII digit: its place in its run of ten (Unicode keeps each run in order). */
function asciiDigit(digit: string) {
	if (digit >= "0" && digit <= "9") return digit;
	const at = digit.codePointAt(0) ?? 0;
	let place = 0;
	while (/\p{Nd}/u.test(String.fromCodePoint(at - place - 1))) place++;
	return String(place % 10);
}

/** Text as the gate reads it for numbers: NFKC (fullwidth digits become ASCII), then every decimal digit as ASCII. */
const plainDigits = (text: string) => text.normalize("NFKC").replace(/\p{Nd}/gu, asciiDigit);

/** The numbers in a text, in any script. */
export const numbersIn = (text: string) => plainDigits(text).match(NUMBER) ?? [];
/**
 * How two numbers are compared: their leading digits once thousands separators are dropped, the suffix or unit set
 * aside; a word that goes on in more digits (`2e9`, `5x5`) is compared whole, so `2e9` isn't the fact's `2`.
 */
export function numberKey(number: string) {
	const lead = /^\d+(?:[.,]\d+)*/.exec(number)?.[0] ?? "";
	const rest = number.slice(lead.length).replace(/^[%+]/, "");
	const digits = lead.replaceAll(",", "");
	return /\d/.test(rest) ? `${digits}${rest}`.toLowerCase() : digits;
}
const numberSet = (texts: readonly string[]) => new Set(texts.flatMap(numbersIn).map(numberKey));

/** A link as the gate reads one, and how two are compared: lower case, without trailing punctuation or slash. */
const LINK = /(?:https?:\/\/|www\.)[^\s<>()"']+/giu;
export const linksIn = (text: string) =>
	(text.match(LINK) ?? []).map((link) =>
		link
			.replace(/[.,;:!?]+$/, "")
			.replace(/\/$/, "")
			.toLowerCase(),
	);

/**
 * Everything on the page is plain text: an export would print markup or a hidden character differently than the gate
 * reads it (`2**0**` prints as 20). Control and format characters (zero-width ones among them) and line breaks; an
 * HTML tag or entity; Markdown strong, emphasis, code or strikethrough marks, a heading, a link's target. `C#`, `C++`,
 * `snake_case` and `<200 ms` are text.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
const MARKUP = [
	/<\/?[A-Za-z!][^<>]*>/u,
	/&(?:[A-Za-z][A-Za-z0-9]*|#\d+|#x[0-9A-Fa-f]+);/u,
	/\*\*|__|~~|`/u,
	/(?<![\p{L}\p{N}*])\*(?![\s*])[^*\n]*?(?<![\s*])\*(?![\p{L}\p{N}*])/u,
	/(?<![\p{L}\p{N}_])_(?![\s_])[^_\n]*?(?<![\s_])_(?![\p{L}\p{N}_])/u,
	/^\s{0,3}#{1,6}(?:\s|$)/u,
	/\]\(/u,
];
/** The text without hidden characters: what's left when a string is judged empty. */
const visible = (text: string) => text.replace(HIDDEN, "").trim();
/** Whole words, any case: how a skill is found in a fact. */
const wholeWords = (term: string) =>
	new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(term.normalize("NFKC"))}(?![\\p{L}\\p{N}_])`, "iu");

// A tag-like `<company>` or `<...>` starts with a letter, a dot or an underscore, so a range such as "<200 ms" isn't
// one; TBD and TODO are in capitals.
export const PLACEHOLDERS: readonly RegExp[] = [
	/\[[^\]\n]*\]/u,
	/<[\p{L}._\u2026][^<>\n]*>/u,
	/\b(?:TBD|TODO)\b/u,
	/lorem ipsum/iu,
];
const squash = (text: string) => text.replace(/\s+/g, " ").trim();
function escapeRegex(text: string) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A phrase case-insensitively on word boundaries, or the pattern itself with the `iu` flags. */
export const claimPattern = (claim: ResumeRules["rejectedClaims"][number]) =>
	claim.regex
		? new RegExp(claim.match, "iu")
		: new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(claim.match)}(?![\\p{L}\\p{N}_])`, "iu");

type Dated = { period: string; dates?: ResumeData["sections"]["experience"]["items"][number]["dates"] };

/** An entry's structured dates: its own, else read from its period. */
const datesOf = (entry: Dated, locale: string) =>
	entry.dates ?? readLegacyDates(entry.period, { locale, single: false });

/** The last month an entry ran, as YYYY-MM; null while it's ongoing or when its dates can't be read. */
function endOf(entry: Dated, locale: string) {
	const dates = datesOf(entry, locale);
	if (dates.present) return null;
	const end = dates.end ?? dates.start;
	return end && end.length === 4 ? `${end}-12` : end;
}

/** Whether an entry ended before the rules' earliest role, so it stays off the resume. */
function beforeEarliest(entry: Dated, rules: ResumeRules, locale: string) {
	const end = rules.earliestRole && endOf(entry, locale);
	return !!end && !!rules.earliestRole && end < rules.earliestRole;
}

/** One title line the page must show: an experience item's company or position, or a role's position. */
export type TitleLine = { itemId: string; roleId: string | null; text: string };

/**
 * The title lines the gate requires on the page once a draft it passed is in: for every experience item from the
 * earliest role on, its company (and its position when it has no roles), and the position of each of its roles from
 * the earliest role on. A blank one is listed as it is, so a check against the page text can't find it.
 */
export function requiredTitleLines(base: ResumeData, rules: ResumeRules): TitleLine[] {
	const locale = base.metadata.page.locale;
	const before = (entry: Dated) => beforeEarliest(entry, rules, locale);
	return base.sections.experience.items.flatMap((item) => {
		const roles = item.roles.filter((role) => !before(role));
		if (before(item) && !roles.length) return [];
		return [
			{ itemId: item.id, roleId: null, text: item.company },
			...(item.roles.length || !item.position.trim() ? [] : [{ itemId: item.id, roleId: null, text: item.position }]),
			...roles.map((role) => ({ itemId: item.id, roleId: role.id, text: role.position })),
		];
	});
}

/** The headline the rules fix for this posting: the first matching the job title, else the first for the primary lane. */
export const fixedHeadline = ({ rules, title, lane }: Pick<ClaimGateInput, "rules" | "title" | "lane">) =>
	rules.headlines.find(
		(entry) => entry.titleContains && title.toLowerCase().includes(entry.titleContains.toLowerCase()),
	) ?? rules.headlines.find((entry) => entry.lane && lane && entry.lane.toLowerCase() === lane.trim().toLowerCase());

/** Every bullet in the draft: the items', the experience roles'. */
const allBullets = (draft: Draft) => [
	...draft.experience.flatMap((item) => [...item.bullets, ...item.roles.flatMap((role) => role.bullets)]),
	...draft.projects.flatMap((item) => item.bullets),
];

/** The sections `buildMarkdown` prints: on a page, and in a full-width page's main column only. */
const printedSections = (data: ResumeData) =>
	new Set(data.metadata.layout.pages.flatMap((page) => [...page.main, ...(page.fullWidth ? [] : page.sidebar)]));

/**
 * Every text the writer can put on the page, the headline only when it's the writer's own (`headline`). Identity fields
 * aren't among them: `applyDraft` never writes those.
 */
function writtenTexts(draft: Draft, headline: string, newProjects: readonly DraftProject[]) {
	return [
		headline,
		draft.summary,
		...allBullets(draft).map((bullet) => bullet.text),
		...newProjects.map((item) => item.name ?? ""),
		...draft.skills.flatMap((skill) => [skill.name, ...skill.keywords]),
	].filter(Boolean);
}

/**
 * Every rule the draft breaks: empty bullets, uncited or unknown facts, rejected claims, the fixed headline, word caps, the earliest
 * role, identity fields, em dashes, placeholders and anything but plain text, numbers (in any script) and links the
 * facts don't state (in the base's own summary they may be the person's), skills no fact or base skill names, and items the draft may not add. It checks what code can
 * check; whether a cited fact supports its sentence is a reading for a model. An empty headline passes: the draft step
 * refuses the writer's, and leaves one empty when the base has none to use instead.
 * An empty list passes. Pure: the build runs it on the writer's reply before anything is saved.
 */
export function claimGate(draft: Draft, { base, facts, rules, title, lane }: ClaimGateInput): Refusal[] {
	const refusals: Refusal[] = [];
	const refuse = (rule: string, text: string) => refusals.push({ rule, text });
	const factText = new Map(facts.map((fact) => [fact.id, fact.text]));
	const locale = base.metadata.page.locale;
	const baseExperience = new Map(base.sections.experience.items.map((item) => [item.id, item]));
	const baseProjects = new Map(base.sections.projects.items.map((item) => [item.id, item]));
	const newProjects = draft.projects.filter((item) => !baseProjects.has(item.id));
	const fixed = fixedHeadline({ rules, title, lane });
	// A headline the user's rules fix is the user's text, not the writer's: no other rule reads it.
	const headline = draft.headline === fixed?.headline ? "" : draft.headline;

	// Each item and role once: a repeated id would repeat an item's id on the resume.
	const draftRoles = draft.experience.flatMap((item) => item.roles);
	for (const [section, entries] of [
		["experience item", draft.experience],
		["project item", draft.projects],
		["role", draftRoles],
	] as const) {
		const seen = new Set<string>();
		for (const entry of entries) {
			if (seen.has(entry.id)) refuse(`The draft lists the ${section} "${entry.id}" twice.`, entry.id);
			seen.add(entry.id);
		}
	}

	// Every bullet cites a fact the run sent.
	const cited = (bullet: DraftBullet) => bullet.factIds.filter((id) => factText.has(id));
	const checkBullet = (bullet: DraftBullet, periods: readonly string[]) => {
		// An empty bullet would print an empty list item: no text once hidden characters are set aside.
		if (!visible(bullet.text)) refuse("A bullet can't be empty.", bullet.text);
		if (!bullet.factIds.length) refuse("A bullet must cite the facts it states.", bullet.text);
		for (const id of bullet.factIds)
			if (!factText.has(id))
				refuse(`A bullet cites the fact "${id}", which isn't one of the facts given.`, bullet.text);
		const sources = cited(bullet).map((id) => factText.get(id) ?? "");
		const known = numberSet([...sources, ...periods]);
		for (const number of numbersIn(bullet.text))
			if (!known.has(numberKey(number)))
				refuse(
					`A number its facts don't state: ${number}. Use numbers only as the cited facts state them.`,
					bullet.text,
				);
		const recorded = sources.join("\n").toLowerCase();
		for (const link of linksIn(bullet.text))
			if (!recorded.includes(link))
				refuse(`A link its cited facts don't record: ${link}. Never invent a link.`, bullet.text);
	};
	for (const item of draft.experience) {
		const known = baseExperience.get(item.id);
		if (!known) {
			refuse("The draft can't add an experience item; it shows the base resume's items only.", item.name ?? item.id);
			continue;
		}
		for (const bullet of item.bullets) checkBullet(bullet, [known.period]);
		const roles = new Map(known.roles.map((role) => [role.id, role]));
		for (const role of item.roles) {
			const baseRole = roles.get(role.id);
			if (!baseRole) {
				refuse("The draft can't add a role; it shows the base resume's roles only.", role.position ?? role.id);
				continue;
			}
			// A role's numbers come from its own period, never its parent item's.
			for (const bullet of role.bullets) checkBullet(bullet, [baseRole.period]);
		}
	}
	for (const item of draft.projects) {
		const known = baseProjects.get(item.id);
		for (const bullet of item.bullets) checkBullet(bullet, known ? [known.period] : []);
		if (known) continue;
		const sources = [...new Set(item.bullets.flatMap(cited))].map((id) => factText.get(id) ?? "");
		if (!sources.length) refuse("A new project item must cite the facts it comes from.", item.name ?? item.id);
		else if (!item.name || !sources.some((text) => text.toLowerCase().includes(item.name?.toLowerCase() ?? "")))
			refuse("A new project item's name must be in one of the facts it cites.", item.name ?? item.id);
	}

	// Numbers and links in every other string on the page (the headline, the summary, the skills, a new project's name):
	// in a fact the draft cites, the contact details or the user's own rules, and a skill's also in the base's skills. The
	// base resume's own summary, put in as it is, may state its own.
	const citedTexts = [...new Set(allBullets(draft).flatMap(cited))].map((id) => factText.get(id) ?? "");
	const known = numberSet([
		...citedTexts,
		...Object.values(base.basics).map((value) => (typeof value === "string" ? value : JSON.stringify(value))),
		...rules.notes,
		...rules.headlines.map((entry) => entry.headline),
	]);
	const baseSkills = base.sections.skills.items.flatMap((item) => [item.name, ...item.keywords]);
	const knownInSkills = numberSet(baseSkills);
	const skillTexts = draft.skills.flatMap((skill) => [skill.name, ...skill.keywords]);
	const others = [headline, draft.summary, ...newProjects.map((item) => item.name ?? ""), ...skillTexts];
	const ownSummary = draft.summary === summaryText(base);
	for (const text of ownSummary ? others.filter((other) => other !== draft.summary) : others)
		for (const number of numbersIn(text))
			if (!known.has(numberKey(number)) && !(skillTexts.includes(text) && knownInSkills.has(numberKey(number))))
				refuse(`A number its facts don't state: ${number}. Use numbers only as the facts state them.`, text);
	const recordedAnywhere = [...citedTexts, JSON.stringify(base)].join("\n").toLowerCase();
	for (const text of others)
		for (const link of linksIn(text))
			if (!recordedAnywhere.includes(link))
				refuse(`A link neither the cited facts nor the base resume record: ${link}. Never invent a link.`, text);

	// A skill the base resume doesn't list must be in a fact the run read, as whole words.
	const listed = new Set(baseSkills.map((term) => squash(term).toLowerCase()));
	const allFacts = facts.map((fact) => fact.text.normalize("NFKC"));
	for (const term of skillTexts)
		if (!listed.has(squash(term).toLowerCase()) && !allFacts.some((text) => wholeWords(squash(term)).test(text)))
			refuse("A skill the base resume doesn't list must be in a fact, word for word.", term);

	// Rejected claims, em dashes and placeholders, in everything the writer wrote.
	const texts = writtenTexts(draft, headline, newProjects);
	for (const claim of rules.rejectedClaims) {
		const pattern = claimPattern(claim);
		for (const text of texts)
			if (pattern.test(text))
				refuse(
					`The user rejected the claim "${claim.match}"${claim.why ? ` (${claim.why})` : ""}.${claim.instead ? ` Say instead: ${claim.instead}` : ""}`,
					text,
				);
	}
	for (const text of texts) {
		if (text.includes("\u2014")) refuse("No em dashes.", text);
		if (PLACEHOLDERS.some((pattern) => pattern.test(text))) refuse("No placeholders.", text);
		if (new RegExp(HIDDEN.source, "u").test(text) || MARKUP.some((pattern) => pattern.test(text)))
			refuse("Plain text only: no markup, line breaks or hidden characters.", text);
	}
	if (!visible(draft.summary)) refuse("The summary can't be empty.", "");

	if (fixed && squash(draft.headline) !== squash(fixed.headline))
		refuse(`The headline for this posting is "${fixed.headline}", word for word.`, draft.headline);

	// The earliest role, judged on the resume once the draft is in: earlier entries stay off the page, later ones stay on
	// it with their title line. An entry is hidden when its section, its item or (for a role) the role itself is.
	const applied = applyDraft(base, draft);
	const printed = printedSections(applied);
	const sectionShown = !applied.sections.experience.hidden && printed.has("experience");
	const after = new Map(applied.sections.experience.items.map((item) => [item.id, item]));
	const before = (entry: Dated) => beforeEarliest(entry, rules, locale);
	const earlier = `Roles that ended before ${rules.earliestRole} stay off the resume.`;
	for (const item of base.sections.experience.items) {
		const result = after.get(item.id);
		const itemShown = sectionShown && !!result && !result.hidden;
		const required = !before(item) || item.roles.some((role) => !before(role));
		if (required && !itemShown) {
			refuse("Every role from the earliest role on stays on the resume.", item.company);
			continue;
		}
		if (!itemShown) continue;
		if (!required) {
			refuse(earlier, item.company);
			continue;
		}
		// A role prints only with a title: a blank one has lost its title line.
		const titled = new Set(result?.roles.filter((role) => role.position.trim()).map((role) => role.id));
		for (const role of item.roles) {
			if (before(role) && titled.has(role.id)) refuse(earlier, role.position);
			else if (!before(role) && !titled.has(role.id))
				refuse("Every role from the earliest role on keeps its title line.", role.position.trim() || item.company);
		}
	}

	// Identity: the company, title, period, location and link of every base item are the base's.
	const same = (field: string, draftValue: string | undefined, baseValue: string, where: string) => {
		if (draftValue !== undefined && squash(draftValue) !== squash(baseValue))
			refuse(`The ${field} of "${where}" is "${baseValue}" in the base resume and can't change.`, draftValue);
	};
	// The writer's copy of the dates: every field it sends must be the base's.
	const sameDates = (draftDates: DraftDates | undefined, entry: Dated, where: string) => {
		if (!draftDates) return;
		const dates = datesOf(entry, locale);
		const plain = (key: keyof DraftDates, value: unknown) =>
			key === "present" || key === "expected"
				? Boolean(value)
				: key === "raw"
					? String(value ?? "").trim()
					: (value ?? null);
		const changed = (Object.keys(draftDates) as (keyof DraftDates)[]).some(
			(key) => plain(key, draftDates[key]) !== plain(key, dates[key]),
		);
		if (changed) refuse(`The dates of "${where}" are the base resume's and can't change.`, JSON.stringify(draftDates));
	};
	for (const item of draft.experience) {
		const known = baseExperience.get(item.id);
		if (!known) continue;
		same("company", item.name, known.company, known.company);
		same("position", item.position, known.position, known.company);
		same("location", item.location, known.location, known.company);
		same("period", item.period, known.period, known.company);
		same("link", item.url, known.website.url, known.company);
		sameDates(item.dates, known, known.company);
		for (const role of item.roles) {
			const baseRole = known.roles.find((entry) => entry.id === role.id);
			if (!baseRole) continue;
			same("position", role.position, baseRole.position, known.company);
			same("period", role.period, baseRole.period, known.company);
			sameDates(role.dates, baseRole, known.company);
		}
	}
	for (const item of draft.projects) {
		const known = baseProjects.get(item.id);
		if (!known) continue;
		same("name", item.name, known.name, known.name);
		same("period", item.period, known.period, known.name);
		same("link", item.url, known.website.url, known.name);
		sameDates(item.dates, known, known.name);
	}

	// Word caps, counted on what the resume prints for the section once the draft is in: nothing for a section the
	// layout leaves out.
	if (rules.wordCaps.length) {
		const sections = [
			{ id: "summary", title: applied.summary.title },
			...Object.entries(applied.sections).map(([id, section]) => ({ id, title: section.title })),
			...applied.customSections.map((section) => ({ id: section.id, title: section.title })),
		];
		for (const cap of rules.wordCaps) {
			const name = cap.section.trim().toLowerCase();
			const section = sections.find(
				(entry) => entry.id.toLowerCase() === name || entry.title.trim().toLowerCase() === name,
			);
			if (!section || !printed.has(section.id)) continue;
			const words = sectionMarkdown(applied, section.id)
				.split(/\s+/)
				.filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
			if (words > cap.words) refuse(`${cap.section} has ${words} words; its limit is ${cap.words}.`, cap.section);
		}
	}

	return refusals;
}
