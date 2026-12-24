import { defineProcedure } from "../runs/procedure";
import { buildError } from "./errors";

export const RESUME_PACKAGE = "resume-package";
export const PASTE_POSTING = "Paste the posting into the application, then resume the build.";
export const COPY_PUBLIC = "This resume copy is public. The build can continue only on a private copy.";
export const COPY_GONE =
	"This build's resume copy is unavailable or its link changed. Restore the copy and its link, or start a new build.";

/**
 * The resume package build. Each step's code loads when it first runs: it
 * reaches the applications and documents services, which load the runner, so importing it here would be a cycle.
 */
export const resumePackage = defineProcedure({
	name: RESUME_PACKAGE,
	stepError: buildError,
	completionError: async (tx, run, outputs) => (await import("./completion")).completionError(tx, run, outputs),
	onEnd: async (tx, run, end) => (await import("./finish")).publish(tx, run, end),
	steps: [
		{ key: "setup", run: async (context) => (await import("./setup")).setup(context) },
		{ key: "draft", reads: ["setup"], run: async (context) => (await import("./draft")).draft(context) },
		{
			key: "fit_draft",
			reads: ["setup", "draft"],
			run: async (context) => (await import("./fit")).fitDraft(context),
		},
		{
			key: "mechanical_draft",
			reads: ["setup", "draft", "fit_draft"],
			run: async (context) => (await import("./mechanical")).mechanical("fit_draft")(context),
		},
		{
			key: "editor",
			reads: ["setup", "draft", "fit_draft", "mechanical_draft"],
			run: async (context) => (await import("./editor")).editor(context),
		},
		{
			key: "fit_editor",
			reads: ["setup", "draft", "fit_draft", "editor"],
			run: async (context) => (await import("./fit")).fitEditor(context),
		},
		{
			key: "mechanical_editor",
			reads: ["setup", "draft", "fit_editor"],
			run: async (context) => (await import("./mechanical")).mechanical("fit_editor")(context),
		},
		{
			key: "review_1",
			reads: ["setup", "draft", "fit_editor"],
			run: async (context) => (await import("./reviews")).reviewFirst(context),
		},
		{
			key: "triage_1",
			reads: ["setup", "draft", "fit_editor", "review_1"],
			run: async (context) => (await import("./triage")).triage(context),
		},
		{
			key: "fit_triage",
			reads: ["setup", "draft", "fit_editor", "triage_1"],
			run: async (context) => (await import("./triage")).fitTriage(context),
		},
		{
			key: "mechanical_triage",
			reads: ["setup", "draft", "mechanical_editor", "triage_1", "fit_triage"],
			run: async (context) => (await import("./triage")).mechanicalTriage(context),
		},
		{
			key: "review_2",
			reads: ["setup", "draft", "fit_editor", "review_1", "triage_1", "fit_triage"],
			run: async (context) => (await import("./triage")).reviewSecond(context),
		},
		{
			key: "answers",
			reads: ["setup", "draft", "fit_editor", "triage_1", "fit_triage"],
			run: async (context) => (await import("./answers")).answers(context),
		},
		{
			key: "finish",
			reads: [
				"setup",
				"draft",
				"fit_draft",
				"mechanical_draft",
				"editor",
				"fit_editor",
				"mechanical_editor",
				"review_1",
				"triage_1",
				"fit_triage",
				"mechanical_triage",
				"review_2",
				"answers",
			],
			run: async ({ inputs }) => (await import("./finish")).finish(inputs),
		},
	],
});
