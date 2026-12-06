import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { root } from "./source";

/** Runs the repository's commitlint, as lefthook's commit-msg hook does, and returns its exit code and output. */
function commitlint(message: string) {
	const result = spawnSync(join(root, "node_modules/.bin/commitlint"), [], {
		cwd: root,
		input: message,
		encoding: "utf8",
	});
	return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const trailer = "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>";

describe("commit messages", () => {
	it("refuses a fork commit without the attribution trailer, like 7c96371e2", () => {
		const { status, output } = commitlint("feat(knowledge): review and import career facts from files\n");
		expect(status).toBe(1);
		expect(output).toContain("[fork-attribution]");
		expect(output).toContain("Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>");
	});

	it("refuses an em dash, as upstream writes them", () => {
		// The body of upstream's b85ae0114, which the fork's style rules don't allow.
		const message =
			"fix(stylesheet): let inheritable text properties apply to container elements\n\n" +
			"dropped with a PROPERTY_NOT_APPLICABLE warning and never reached the\n" +
			"fields inside the header \u2014 while `color`, registered against container\n\n" +
			`${trailer}\n`;
		const { status, output } = commitlint(message);
		expect(status).toBe(1);
		expect(output).toContain("[fork-no-em-dash]");
		expect(output).not.toContain("[fork-attribution]");
	});

	it("refuses a hard-wrapped body, like 7d146e87e", () => {
		// The start of 7d146e87e's body, which went in wrapped at 80 columns.
		const message =
			"fix(applications): show a running AI generate in every tab\n\n" +
			"A workspace tab only showed the AI button as busy while the component that\n" +
			"started the generate stayed mounted. Navigating away and back hid the running\n\n" +
			`${trailer}\n`;
		const { status, output } = commitlint(message);
		expect(status).toBe(1);
		expect(output).toContain("[fork-no-hard-wrap]");
	});

	it("accepts lists, code and short lines that end a sentence", () => {
		const message =
			"docs: a body with structure\n\n" +
			"Proof on two cases:\n" +
			"- the first case, which\n" +
			"  carries on indented\n" +
			"- the second one\n\n" +
			"```sh\npnpm test\nrun it again\n```\n\n" +
			"One sentence.\nanother line after it.\n\n" +
			`${trailer}\n`;
		expect(commitlint(message)).toMatchObject({ status: 0 });
	});

	it("accepts a fork commit with the trailer", () => {
		expect(commitlint(`test: a check\n\nWhat it holds and why.\n\n${trailer}\n`)).toMatchObject({ status: 0 });
	});
});
