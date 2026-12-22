import type { StepContext, StepResult } from "../runs/procedure";
import type { setup } from "./setup";
import type { Refusal } from "@reactive-resume/resume/claim-gate";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import type { RunUsage } from "@reactive-resume/schema/runs";
import z from "zod";
import { buildDraftSystemPrompt } from "@reactive-resume/ai/prompts";
import { claimGate } from "@reactive-resume/resume/claim-gate";
import { htmlToMarkdown, sectionMarkdown } from "@reactive-resume/resume/markdown";
import { buildDraftReplySchema, DRAFT_TEXT_MAX } from "@reactive-resume/schema/build";
import { promptStory } from "@reactive-resume/utils/knowledge";
import { rankByRelevance, storyText } from "@reactive-resume/utils/relevance";
import { cutText } from "../ai/tolerant";
import { careerService } from "../career/service";
import { RUN_ERROR_CHARS } from "../runs/limits";
import { StepFailed } from "../runs/procedure";
import { SHARED_ID } from "./errors";
import { DRAFT_GATE_RERUNS, GATE_REASONS_SHOWN, UNREADABLE_REPLY_ERROR_CHARS } from "./limits";
import { callJson, callWriter } from "./model";
import { bulletLists, freshId, withUniqueBulletIds } from "./moves";
import { withFixes, writingPass } from "./writing";

/** Setup's output, as saved. */
export type SetupOutput = Extract<Awaited<ReturnType<typeof setup>>, { output: { copyId: string } }>["output"];
export type DraftOutput = Extract<Awaited<ReturnType<typeof draftFrom>>, { output: unknown }>["output"];

export const GATE_REFUSED_TWICE = "The claim gate refused the draft twice:";

/**
 * The items that fit the budget, measured as JSON characters. When they don't all fit, the ones most related to the
 * posting go first; an item too large for what is left is skipped, so a smaller one after it can still fit.
 */
export function withinBudget<T>(items: readonly T[], budget: number, text: (item: T) => string, posting: string) {
	const size = (item: T) => JSON.stringify(item).length;
	const total = items.reduce((sum, item) => sum + size(item), 0);
	if (total <= budget) return { kept: [...items], leftOut: 0 };
	const kept: T[] = [];
	let remaining = budget;
	for (const item of rankByRelevance(items, text, posting)) {
		if (size(item) > remaining) continue;
		kept.push(item);
		remaining -= size(item);
	}
	return { kept, leftOut: items.length - kept.length };
}

const bullets = (html: string) => htmlToMarkdown(html);

/** The sections the draft writes: every other printed section goes to the writer as it prints. */
const DRAFTED = new Set(["summary", "experience", "projects", "skills"]);

/**
 * The base resume as the writer reads it: what the draft writes, with the ids and identity fields (structured dates
 * included) it keeps, and the other sections as the resume prints them, in their order on the page.
 */
const resumeView = (data: ResumeData) => ({
	headline: data.basics.headline,
	sectionOrder: data.metadata.layout.pages.flatMap((page) => [...page.main, ...(page.fullWidth ? [] : page.sidebar)]),
	summary: { title: data.summary.title, text: htmlToMarkdown(data.summary.content) },
	experience: {
		title: data.sections.experience.title,
		items: data.sections.experience.items.map((item) => ({
			id: item.id,
			hidden: item.hidden,
			name: item.company,
			position: item.position,
			location: item.location,
			period: item.period,
			dates: item.dates ?? null,
			url: item.website.url,
			bullets: bullets(item.description),
			roles: item.roles.map((role) => ({
				id: role.id,
				position: role.position,
				period: role.period,
				dates: role.dates ?? null,
				bullets: bullets(role.description),
			})),
		})),
	},
	projects: {
		title: data.sections.projects.title,
		items: data.sections.projects.items.map((item) => ({
			id: item.id,
			hidden: item.hidden,
			name: item.name,
			period: item.period,
			dates: item.dates ?? null,
			url: item.website.url,
			bullets: bullets(item.description),
		})),
	},
	skills: {
		title: data.sections.skills.title,
		items: data.sections.skills.items.map((item) => ({
			name: item.name,
			keywords: item.keywords,
			hidden: item.hidden,
		})),
	},
	otherSections: data.metadata.layout.pages
		.flatMap((page) => [...page.main, ...(page.fullWidth ? [] : page.sidebar)])
		.filter((id) => !DRAFTED.has(id))
		.map((id) => ({
			id,
			title:
				data.sections[id as keyof ResumeData["sections"]]?.title ??
				data.customSections.find((section) => section.id === id)?.title ??
				"",
			text: sectionMarkdown(data, id),
		}))
		.filter((section) => section.text),
});

/**
 * The first id two entries of the base share, with both entries' names, or null. The draft names experience items,
 * their roles and project items by id, so an id that names two of them would let one lend the other its dates.
 */
export function sharedId(base: ResumeData) {
	const entries = [
		...base.sections.experience.items.flatMap((item) => [
			{ id: item.id, name: item.company },
			...item.roles.map((role) => ({ id: role.id, name: `${role.position} at ${item.company}` })),
		]),
		...base.sections.projects.items.map((item) => ({ id: item.id, name: item.name })),
	];
	const seen = new Map<string, string>();
	for (const { id, name } of entries) {
		const first = seen.get(id);
		if (first !== undefined) return { id, names: [first, name] };
		seen.set(id, name);
	}
	return null;
}

export const addUsage = (a: RunUsage, b: RunUsage): RunUsage =>
	Object.fromEntries(
		(["inputTokens", "outputTokens", "totalTokens"] as const)
			.filter((key) => a[key] !== undefined || b[key] !== undefined)
			.map((key) => [key, (a[key] ?? 0) + (b[key] ?? 0)]),
	);

const reason = (refusal: Refusal) => (refusal.text ? `${refusal.rule} ("${refusal.text}")` : refusal.rule);
const SEPARATOR = "; ";

/**
 * The run's failure: the first `GATE_REASONS_SHOWN` reasons, each cut to fit, then how many more, so the whole message
 * fits what the runner keeps of an error (`RUN_ERROR_CHARS`) and its end is never cut off. `lead` says which step.
 */
export function gateFailure(refusals: readonly Refusal[], lead = GATE_REFUSED_TWICE) {
	return listFailure(lead, refusals.map(reason));
}

/** A failure that lists its reasons: as many as fit what the runner keeps of an error, then how many more. */
export function listFailure(lead: string, reasons: readonly string[]) {
	const shown = reasons.slice(0, GATE_REASONS_SHOWN);
	const more = reasons.length - shown.length;
	const tail = more ? `${SEPARATOR}and ${more} more.` : "";
	const room = Math.floor((RUN_ERROR_CHARS - lead.length - tail.length) / Math.max(shown.length, 1) - SEPARATOR.length);
	const fit = (text: string) => (text.length <= room ? text : `${cutText(text, room - 1)}\u2026`);
	return `${lead} ${shown.map(fit).join(SEPARATOR)}${tail}`;
}

const UNREADABLE_DRAFT = "The reply must be one JSON object with targeting and draft, in the shape asked for.";

/** What the writer read wrong when its reply can't be read: counted as a refusal, so it uses up a try. */
export const unreadable = (error: unknown, rule = UNREADABLE_DRAFT): Refusal => ({
	rule,
	text: whyUnreadable(error).slice(0, UNREADABLE_REPLY_ERROR_CHARS),
});

/** One line per field the reply got wrong, so more of them fit in what the writer reads back. */
const whyUnreadable = (error: unknown) =>
	error instanceof z.ZodError
		? error.issues.map((issue) => `${issue.path.join(".") || "reply"}: ${issue.message}`).join("\n")
		: error instanceof Error
			? error.message
			: String(error);

async function draftFrom({ run, signal }: StepContext, setupOutput: SetupOutput) {
	const limits = await careerService.aiLimits(run.userId);
	// The base as setup read it: never read again, so an edit to it during the build can't split the draft and the copy.
	const { base } = setupOutput;
	const shared = sharedId(base);
	if (shared)
		throw new StepFailed(
			`${SHARED_ID} the id "${shared.id}": ${shared.names.map((name) => `"${name}"`).join(" and ")}, so the build can't tell them apart. Re-create one of them in the resume, or choose another base resume, then choose Start over.`,
		);
	const posting = setupOutput.posting.text.slice(0, limits.buildPostingChars);
	const facts = withinBudget(
		setupOutput.facts.map(({ id, text, category, group }) => ({ id, text, category, ...(group ? { group } : {}) })),
		limits.buildFactChars,
		(fact) => fact.text,
		posting,
	);
	const stories = withinBudget(setupOutput.stories.map(promptStory), limits.buildStoryChars, storyText, posting);
	const { resumeRules: rules, preferences } = setupOutput;
	const message = {
		posting: { title: setupOutput.role, company: setupOutput.company, text: posting },
		facts: facts.kept,
		factsLeftOut: facts.leftOut,
		stories: stories.kept,
		preferences,
		resume: resumeView(base),
		rules: {
			notes: rules.notes,
			headlines: rules.headlines,
			wordCaps: rules.wordCaps,
			earliestRole: rules.earliestRole,
			rejectedClaims: rules.rejectedClaims,
			approvedWordings: rules.approvedWordings,
		},
		card: setupOutput.card,
		pageTarget: setupOutput.pageTarget,
	};
	const lane = (name: string | null) =>
		preferences.lanes.find((entry) => entry.toLowerCase() === name?.trim().toLowerCase()) ?? null;

	let usage: RunUsage = {};
	const operationIds: string[] = [];
	let refusals: Refusal[] = [];
	for (let reruns = 0; ; reruns++) {
		const reply = await callWriter({
			userId: run.userId,
			system: buildDraftSystemPrompt,
			content: [{ type: "text", text: JSON.stringify(reruns ? { ...message, refusal: refusals } : message) }],
			signal,
			lineup: setupOutput.lineup,
		});
		if ("pause" in reply) return reply;
		usage = addUsage(usage, reply.usage);
		operationIds.push(reply.operationId);
		let parsed: ReturnType<typeof callJson<typeof buildDraftReplySchema>> | null = null;
		try {
			parsed = callJson(buildDraftReplySchema, reply.text);
		} catch (error) {
			refusals = [unreadable(error)];
		}
		if (parsed) {
			const targeting = {
				...parsed.targeting,
				primaryLane: lane(parsed.targeting.primaryLane),
				secondaryLane: lane(parsed.targeting.secondaryLane),
			};
			const gate = { base, facts: facts.kept, rules, title: setupOutput.role, lane: targeting.primaryLane };
			// The ids the fit steps would give anyway, so each bullet the writing pass reads has its own.
			const passed = withUniqueBulletIds(parsed.draft);
			refusals = claimGate(passed, gate);
			if (!refusals.length) {
				const written = bulletLists(passed).flatMap((list) => list.bullets);
				const summaryId = freshId("summary", new Set(written.map((bullet) => bullet.id)));
				const texts = [
					{ id: summaryId, text: passed.summary, max: DRAFT_TEXT_MAX.summary },
					...written.map(({ id, text }) => ({ id, text, max: DRAFT_TEXT_MAX.bullet })),
				];
				const pass = await writingPass({
					texts,
					posting: setupOutput.posting.text,
					rules,
					writtenBy: reply.writtenBy,
					userId: run.userId,
					signal,
				});
				const fixed = withFixes(pass, texts, passed, (textOf) => {
					const result = structuredClone(passed);
					result.summary = textOf(summaryId, result.summary);
					for (const list of bulletLists(result))
						for (const bullet of list.bullets) bullet.text = textOf(bullet.id, bullet.text);
					return { result, refusals: claimGate(result, gate) };
				});
				return {
					output: {
						targeting,
						draft: fixed.result,
						...(fixed.writing ? { writing: fixed.writing } : {}),
						writtenBy: reply.writtenBy,
						gateReruns: reruns,
						leftOut: { facts: facts.leftOut, stories: stories.leftOut },
						classification: targeting.classification,
						lanes: { primary: targeting.primaryLane, secondary: targeting.secondaryLane },
						// The AI requests behind the draft: the copy records them as its sources once a fit step writes it.
						operationIds: [...operationIds, ...fixed.operationIds],
					},
					model: reply.writtenBy.model,
					usage: addUsage(usage, fixed.usage),
				};
			}
		}
		if (reruns >= DRAFT_GATE_RERUNS)
			throw new StepFailed(parsed ? gateFailure(refusals) : GATE_REFUSED_TWICE + " " + UNREADABLE_DRAFT);
	}
}

/**
 * The draft step: the writer's targeting note and resume draft from the facts, checked by the claim gate. A refused or
 * unreadable reply gets one more ask with the reasons (`DRAFT_GATE_RERUNS`); a second refusal fails the run. A draft
 * the gate passes goes through the AI-writing pass.
 */
export const draft = (context: StepContext): Promise<StepResult> =>
	draftFrom(context, context.inputs.setup as SetupOutput);
