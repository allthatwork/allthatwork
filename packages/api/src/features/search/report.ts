import type { LeftOutReason } from "@reactive-resume/schema/role-search";
import { z } from "zod";
import { dealbreakerSchema } from "@reactive-resume/schema/role-search";
import { cutText } from "../ai/tolerant";
import { REPORT_NAME_CHARS, REPORT_ROLES_MAX } from "../dorel/limits";

const reasonSchema = z.enum([...dealbreakerSchema.options, "score"]);
type Reason = z.infer<typeof reasonSchema>;

/** What a search that shows new roles hands to its report, saved with its last step. */
const reportSchema = z.object({
	read: z.int().nonnegative(),
	kept: z.array(z.object({ role: z.string(), company: z.string(), score: z.number() })).min(1),
	leftOut: z.int().nonnegative(),
	reason: reasonSchema.nullable(),
});

const REASONS: Record<Reason, string> = {
	pay: "pay",
	employment: "the kind of employment",
	officeDays: "office days",
	onCall: "on-call",
	travelPercent: "travel",
	clearance: "security clearance",
	seniority: "seniority",
	hiringSystem: "the hiring system",
	score: "a score below your minimum",
};

/** The reason most of the roles were left out for. Of two as common, the first in the order above. */
function mostCommon(leftOut: readonly LeftOutReason[][]) {
	const named = leftOut.map(
		(reasons) => new Set(reasons.map((reason): Reason => (reason.kind === "score" ? "score" : reason.dealbreaker))),
	);
	const count = (reason: Reason) => named.filter((reasons) => reasons.has(reason)).length;
	const [first = null] = reasonSchema.options.filter(count).sort((a, b) => count(b) - count(a));
	return first;
}

type Kept = z.infer<typeof reportSchema>["kept"][number];

/** The report of a finished search: null when it shows nothing new. */
export function searchReport(
	read: number,
	kept: readonly Kept[],
	leftOut: readonly LeftOutReason[][],
): z.infer<typeof reportSchema> | null {
	if (!kept.length) return null;
	return {
		read,
		kept: kept.toSorted((a, b) => b.score - a.score),
		leftOut: leftOut.length,
		reason: mostCommon(leftOut),
	};
}

/** What a renderer turns into a link by itself: a web address, "www." and an email address. */
const LINK_STARTS = /(?<=https?:)(?=\/\/)|(?<=www)(?=\.)|(?<=[\w.+-])(?=@)/gi;

/**
 * A name from a posting as plain text: a report is shown as Markdown, and a posting can hold anything. A backslash can't
 * stop the links a renderer finds by itself, so an invisible word joiner splits those.
 */
const plain = (name: string) =>
	cutText(name.replace(/\s+/g, " ").trim(), REPORT_NAME_CHARS)
		.replace(/[\\`*_[\]<>~|&]/g, "\\$&")
		.replace(LINK_STARTS, "\u2060");

/** What the assistant says about a finished search, from its last step's output. Null when there is nothing to say. */
export function foundRolesText(output: unknown) {
	const report = z.object({ report: reportSchema }).safeParse(output).data?.report;
	if (!report) return null;
	const { read, kept, leftOut, reason } = report;
	const named = kept.slice(0, REPORT_ROLES_MAX);
	const more = kept.length - named.length;
	const names = named.map(({ role, company, score }) => `${plain(role)} at ${plain(company)} (${score})`).join(", ");
	const why = reason && `, ${leftOut === 1 ? "" : "most often "}for ${REASONS[reason]}`;
	return [
		`I read ${read} ${read === 1 ? "role" : "roles"} and kept ${kept.length}: ${names}${more ? ` and ${more} more` : ""}.`,
		leftOut ? `${leftOut} ${leftOut === 1 ? "was" : "were"} left out${why ?? ""}.` : "",
	]
		.filter(Boolean)
		.join(" ");
}
