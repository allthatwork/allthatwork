import type { StepContext, StepResult } from "../runs/procedure";
import type { RoleStep } from "./ask";
import type { ReadOutput, TermsOutput } from "./roles";
import type { BoardPay } from "@reactive-resume/schema/boards";
import type { RoleTerms } from "@reactive-resume/schema/role-search";
import { formatBoardPay } from "@reactive-resume/schema/boards";
import { roleTermsSchema } from "@reactive-resume/schema/role-search";
import { cutText } from "../ai/tolerant";
import { callJson } from "../build/model";
import { careerService } from "../career/service";
import { askRoles } from "./ask";
import { TERMS_SYSTEM } from "./prompts";
import { knownTerms, pickedRoles, saveAssessment } from "./roles";

const NO_TERMS: RoleTerms = {
	pay: null,
	employment: null,
	officeDays: null,
	onCall: null,
	travelPercent: null,
	clearance: null,
	seniority: null,
};

const comparable = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/** The terms whose quote is in the text the model was sent; any other term counts as not stated. */
export function quotedTerms(terms: RoleTerms, sent: string): RoleTerms {
	const text = comparable(sent);
	return Object.fromEntries(
		Object.entries(terms).map(([name, term]) => [name, term && text.includes(comparable(term.quote)) ? term : null]),
	) as RoleTerms;
}

/** Pay the job board posts wins over what the model read. */
export function withBoardPay(terms: RoleTerms, pay: BoardPay[]): RoleTerms {
	const posted = pay.filter((range) => (range.max ?? range.min) !== null);
	return posted.length ? { ...terms, pay: { value: posted, quote: formatBoardPay(posted) } } : terms;
}

/** Reads each open role's terms. A role whose terms are known from an earlier search and the same text keeps them. */
export async function terms(context: StepContext): Promise<StepResult> {
	const { run } = context;
	const checked = new Map((context.inputs.read as ReadOutput).roles.map((role) => [role.id, role.openChecked]));
	const openChecked = (id: string) => checked.get(id) ?? false;
	const { actionPostingChars } = await careerService.aiLimits(run.userId);
	const ids: string[] = [];
	let kept = 0;
	for (const role of await pickedRoles(run.userId, [...checked.keys()])) {
		const known = knownTerms(role);
		if (!known || known.runId === run.id) {
			ids.push(role.id);
			continue;
		}
		// It keeps the earlier run's id, so a step that starts again still tells it from the ones this search read.
		const status = known.status === "failed" ? "terms" : known.status;
		await saveAssessment(context, [role.id], { ...known, status, openChecked: openChecked(role.id) });
		kept++;
	}
	const request: RoleStep["request"] = (role) => {
		const text = cutText(role.description, actionPostingChars);
		const read = (terms: RoleTerms, termsModel: string | null) => ({
			status: "terms" as const,
			terms: withBoardPay(terms, role.pay),
			termsModel,
			openChecked: openChecked(role.id),
		});
		// With no saved text there is nothing to ask.
		if (!text.trim()) return { result: read(NO_TERMS, null) };
		return {
			system: TERMS_SYSTEM,
			text,
			read: (reply) => read(quotedTerms(callJson(roleTermsSchema, reply.text), text), reply.answeredModel),
		};
	};
	const asked = await askRoles(context, {
		ids,
		kept,
		task: "fast",
		done: "terms",
		request,
		failed: ({ id }) => ({ status: "failed", terms: null, termsModel: null, openChecked: openChecked(id) }),
	});
	if ("pause" in asked) return asked;
	const { counts, ...rest } = asked;
	const output: TermsOutput = { read: counts.done, kept, failed: counts.failed, left: counts.left };
	return { output, ...rest };
}
