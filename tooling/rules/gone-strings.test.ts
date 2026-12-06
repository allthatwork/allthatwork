import { describe, expect, it } from "vite-plus/test";
import { isTestFile, read, sourceFiles } from "./source";

type Gone = { text: string | RegExp; why: string; allowedIn?: string[] };

/**
 * What the fork removed and must not come back, through an upstream sync or a copied example. Each entry says why it
 * went; FORK.md's "Donation and community links" and branding rows have the history.
 */
export const goneStrings: Gone[] = [
	{
		text: "opencollective.com",
		why: "the footer's Support Reactive Resume link is the only donation link",
		allowedIn: ["apps/web/src/features/homepage/footer.tsx"],
	},
	{
		text: /github\.com\/sponsors|GitHub Sponsors|Open Collective/,
		why: "donation prompts are trimmed to the footer link",
	},
	{ text: "Donations pay for", why: "the fork isn't funded by donations" },
	{ text: "funding.json", why: "upstream's funding manifest is removed" },
	{ text: /discord\.(?:gg|com)/i, why: "upstream's Discord links are removed" },
	{ text: "reddit.com/r/", why: "upstream's Subreddit links are removed" },
	{ text: "crowdin.com", why: "the Help translate links to upstream's Crowdin are removed" },
	{ text: /context7/i, why: "upstream's Context7 search beacon is stripped" },
	{ text: /apps\.apple\.com|play\.google\.com/, why: "the fork doesn't ship the native app, so no store buttons" },
	{ text: /Overreactive/i, why: "the product's first name, renamed on 2026-10-20" },
	{ text: /Core ?Resume|core-resume/, why: "the product's second name, renamed on 2026-10-20" },
];

const extensions = [
	".ts",
	".tsx",
	".mts",
	".js",
	".mjs",
	".json",
	".md",
	".txt",
	".html",
	".css",
	".xml",
	".webmanifest",
];

/** One line per gone string found in a file, with why it went. */
export function goneStringsIn(path: string, source: string, list = goneStrings): string[] {
	const found: string[] = [];
	for (const { text, why, allowedIn } of list) {
		if (allowedIn?.includes(path)) continue;
		const lines = source.split("\n");
		lines.forEach((line, index) => {
			if (typeof text === "string" ? line.includes(text) : text.test(line)) {
				found.push(`${path}:${index + 1} has "${String(text)}", which the fork removed: ${why}. Take it out again.`);
			}
		});
	}
	return found;
}

describe("removed strings stay gone", () => {
	it("catches the donation lines PR #25 missed", () => {
		// apps/server/src/static/seo.ts at 0fb2dacb2, removed by the follow-up ab117fbf9.
		const source =
			'"> Overreactive Resume is a free and open-source resume builder.",\n' +
			'"- Price: free, every feature. Optional donations through GitHub Sponsors and Open Collective.",\n' +
			'{ href: "https://github.com/sponsors/AmruthPillai" },\n';
		expect(goneStringsIn("seo.ts", source)).toEqual([
			expect.stringContaining("seo.ts:2 has"),
			expect.stringContaining("seo.ts:3 has"),
			expect.stringContaining('seo.ts:1 has "/Overreactive/i"'),
		]);
		expect(goneStringsIn("apps/web/src/features/homepage/footer.tsx", "https://opencollective.com/x")).toEqual([]);
	});

	it("holds in the apps, the packages and the public files", () => {
		const files = [
			...sourceFiles(["apps/web/src", "apps/server/src", "apps/web/public"], extensions),
			...sourceFiles(["packages"], extensions).filter((path) => path.includes("/src/")),
		].filter((path) => !isTestFile(path));
		const problems = files.flatMap((path) => goneStringsIn(path, read(path)));
		expect(problems, problems.join("\n")).toEqual([]);
	});
});
