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

	it("accepts a fork commit with the trailer", () => {
		expect(commitlint(`test: a check\n\nWhat it holds and why.\n\n${trailer}\n`)).toMatchObject({ status: 0 });
	});
});
