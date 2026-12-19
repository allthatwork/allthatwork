import { defineProcedure } from "../runs/procedure";

export const RESUME_PACKAGE = "resume-package";
export const PASTE_POSTING = "Paste the posting into the application, then resume the build.";
export const COPY_GONE = "This build's resume copy is in Trash, archived or deleted. Restore it, or start a new build.";

/**
 * The resume package build. Later cards append its steps after setup. Each step's code loads when it first runs: it
 * reaches the applications and documents services, which load the runner, so importing it here would be a cycle.
 */
export const resumePackage = defineProcedure({
	name: RESUME_PACKAGE,
	steps: [
		{ key: "setup", run: async (context) => (await import("./setup")).setup(context) },
		{ key: "draft", reads: ["setup"], run: async (context) => (await import("./draft")).draft(context) },
	],
});
