import type { StepContext, StepResult } from "../runs/procedure";
import type { setup } from "./setup";
import type { Refusal } from "@reactive-resume/resume/claim-gate";
import type { RunUsage } from "@reactive-resume/schema/runs";
import { and, eq, inArray } from "drizzle-orm";
import { buildDraftSystemPrompt } from "@reactive-resume/ai/prompts";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { claimGate } from "@reactive-resume/resume/claim-gate";
import { htmlToMarkdown } from "@reactive-resume/resume/markdown";
import { buildDraftReplySchema } from "@reactive-resume/schema/build";
import { promptStory } from "@reactive-resume/utils/knowledge";
import { rankByRelevance, storyText } from "@reactive-resume/utils/relevance";
import { careerService } from "../career/service";
import { StepFailed } from "../runs/procedure";
import { DRAFT_GATE_RERUNS, UNREADABLE_REPLY_ERROR_CHARS } from "./limits";
import { callJson, callWriter } from "./model";
import { COPY_GONE } from "./procedure";

/** Setup's output, as saved. */
export type SetupOutput = Extract<Awaited<ReturnType<typeof setup>>, { output: { copyId: string } }>["output"];
export type DraftOutput = Extract<Awaited<ReturnType<typeof draftFrom>>, { output: unknown }>["output"];

export const GATE_REFUSED_TWICE = "The claim gate refused the draft twice:";

/**
 * The items that fit the budget, measured as JSON characters. When they don't all fit, the ones most related to the
 * posting go first; an item too large for what is left is skipped, so a smaller one after it can still fit.
 */
function withinBudget<T>(items: readonly T[], budget: number, text: (item: T) => string, posting: string) {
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

/**
 * The resume the draft is written on: the base the build's copy was made from, so a rebuild that reuses the last
 * build's copy still drafts from the base and never from the earlier package; the copy itself once the base is gone.
 * The copy is made from the base's data as it is, so both carry the same item ids.
 */
async function readBase(userId: string, { baseId, copyId }: Pick<SetupOutput, "baseId" | "copyId">) {
	const rows = await db
		.select({ id: tables.resume.id, data: tables.resume.data })
		.from(tables.resume)
		.where(and(inArray(tables.resume.id, [baseId ?? copyId, copyId]), eq(tables.resume.userId, userId)));
	const copy = rows.find((row) => row.id === copyId);
	if (!copy) throw new StepFailed(COPY_GONE);
	return (rows.find((row) => row.id === baseId) ?? copy).data;
}

const resumeView = (data: Awaited<ReturnType<typeof readBase>>) => ({
	headline: data.basics.headline,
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
			url: item.website.url,
			bullets: bullets(item.description),
			roles: item.roles.map((role) => ({
				id: role.id,
				position: role.position,
				period: role.period,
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
});

const addUsage = (a: RunUsage, b: RunUsage): RunUsage =>
	Object.fromEntries(
		(["inputTokens", "outputTokens", "totalTokens"] as const)
			.filter((key) => a[key] !== undefined || b[key] !== undefined)
			.map((key) => [key, (a[key] ?? 0) + (b[key] ?? 0)]),
	);

const reasons = (refusals: readonly Refusal[]) =>
	refusals.map((refusal) => (refusal.text ? `${refusal.rule} ("${refusal.text}")` : refusal.rule)).join("; ");

/** What the writer read wrong when its reply can't be read: counted as a refusal, so it uses up a try. */
const unreadable = (error: unknown): Refusal => ({
	rule: "The reply must be one JSON object with targeting and draft, in the shape asked for.",
	text: (error instanceof Error ? error.message : String(error)).slice(0, UNREADABLE_REPLY_ERROR_CHARS),
});

async function draftFrom({ run, signal }: StepContext, setupOutput: SetupOutput) {
	const limits = await careerService.aiLimits(run.userId);
	const base = await readBase(run.userId, setupOutput);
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
			refusals = claimGate(parsed.draft, {
				base,
				facts: facts.kept,
				rules,
				title: setupOutput.role,
				lane: targeting.primaryLane,
			});
			if (!refusals.length)
				return {
					output: {
						targeting,
						draft: parsed.draft,
						writtenBy: reply.writtenBy,
						gateReruns: reruns,
						leftOut: { facts: facts.leftOut, stories: stories.leftOut },
						classification: targeting.classification,
						lanes: { primary: targeting.primaryLane, secondary: targeting.secondaryLane },
					},
					model: reply.writtenBy.model,
					usage,
				};
		}
		if (reruns >= DRAFT_GATE_RERUNS) throw new StepFailed(`${GATE_REFUSED_TWICE} ${reasons(refusals)}`);
	}
}

/**
 * The draft step: the writer's targeting note and resume draft from the facts, checked by the claim gate. A refused or
 * unreadable reply gets one more ask with the reasons (`DRAFT_GATE_RERUNS`); a second refusal fails the run.
 */
export const draft = (context: StepContext): Promise<StepResult> =>
	draftFrom(context, context.inputs.setup as SetupOutput);
