import type { DraftOutput, SetupOutput } from "./draft";

/** The saved outputs the note is written from, by step key. Later steps add theirs. */
export type NoteOutputs = { setup: SetupOutput; draft: DraftOutput };

/** A table cell: one line, with its pipes escaped. */
const cell = (text: string) => text.replace(/\s*\n\s*/g, " ").replaceAll("|", "\\|") || " ";
const row = (cells: readonly string[]) => `| ${cells.map(cell).join(" | ")} |`;
const table = (head: readonly string[], rows: readonly (readonly string[])[]) =>
	[row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");
const ids = (factIds: readonly string[]) => factIds.join(", ") || "none";
const STATUS = { met: "met", "not-met": "not met", unknown: "unknown" } as const;

/**
 * The targeting note as Markdown, from the saved step outputs, with its sections in a fixed order: the header (with a
 * "Hey, note this:" line per posting concern and per preference check not met or unknown), the role, the three central
 * requirements, the requirement table, the keyword map, selection and fit, and gaps. Pure, so a rebuild of the note
 * from the same outputs is the same note.
 */
export function composeTargetingNote({ setup, draft }: NoteOutputs) {
	const { targeting, leftOut } = draft;
	const checks = targeting.preferenceChecks;
	const flagged = checks.filter((check) => check.status !== "met");
	const header = [
		`# Targeting note: ${setup.role} at ${setup.company}`,
		"",
		`- **Posting:** ${setup.sourceUrl ?? "pasted into the application"}`,
		`- **Posting saved:** ${setup.posting.savedAt ?? `read ${setup.posting.readAt}`}`,
		...(setup.card.source || setup.card.foundBy
			? [
					`- **Source:** ${[setup.card.source, setup.card.foundBy && `found by ${setup.card.foundBy}`].filter(Boolean).join(", ")}`,
				]
			: []),
		`- **Classification:** ${targeting.classification}. ${targeting.classificationWhy}`,
		`- **Primary lane:** ${targeting.primaryLane ?? "none"}`,
		...(targeting.secondaryLane ? [`- **Secondary lane:** ${targeting.secondaryLane}`] : []),
		...targeting.postingConcerns.map((concern) => `- Hey, note this: ${concern}`),
		...flagged.map(
			(check) => `- Hey, note this: ${check.check} is ${STATUS[check.status]}${check.note ? `. ${check.note}` : "."}`,
		),
	];

	const sections = [
		["## The role", targeting.role],
		[
			"## Three central requirements",
			table(
				["Requirement", "Evidence", "Scope", "Coverage"],
				targeting.centralRequirements.map((entry) => [
					entry.requirement,
					ids(entry.factIds),
					entry.scope,
					entry.coverage,
				]),
			),
		],
		[
			"## Requirement table",
			table(
				["Requirement", "Origin", "In Knowledge", "Evidence", "Resume wording", "On the page"],
				targeting.requirements.map((entry) => [
					entry.requirement,
					entry.origin,
					entry.knowledge,
					ids(entry.factIds),
					entry.wording,
					entry.onPage,
				]),
			),
			table(
				["Preference check", "Status", "Note"],
				checks.map((check) => [check.check, STATUS[check.status], check.note]),
			),
			`**Worth asking the recruiter:** ${targeting.recruiterQuestion ?? "nothing for now."}`,
		],
		[
			"## Keyword map",
			table(
				["Posting term", "Resume wording", "Present"],
				targeting.keywords.map((entry) => [entry.term, entry.wording, entry.present ? "yes" : "no"]),
			),
		],
		[
			"## Selection and fit",
			`**On the page:** ${targeting.onPage}`,
			`**Left off:** ${targeting.leftOff}`,
			...(leftOut.facts || leftOut.stories
				? [
						`Left out by the AI limits, as the least related to the posting: facts ${leftOut.facts}, stories ${leftOut.stories}.`,
					]
				: []),
			"### Projects",
			targeting.projects
				.map((project) => `- ${project.name}: ${project.onPage ? "on the page" : "left off"}. ${project.why}`)
				.join("\n") || "No projects in Knowledge.",
		],
		["## Gaps", targeting.gaps.map((gap) => `- ${gap}`).join("\n") || "None."],
	];

	return `${[header.join("\n"), ...sections.map((blocks) => blocks.filter(Boolean).join("\n\n"))].join("\n\n")}\n`;
}
