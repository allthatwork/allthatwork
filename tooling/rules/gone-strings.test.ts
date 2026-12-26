import { readdirSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { isTestFile, lineAt, read, root, sourceFiles } from "./source";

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

/**
 * Upstream's contacts, which would send a security report or a question about this product to its maintainer. Read in
 * more files than the list above: the guides and the GitHub files too.
 */
export const goneContacts: Gone[] = [
	{
		text: /amruth@rxresu\.me/i,
		why: "it is upstream's contact, and SECURITY.md has ours",
		allowedIn: ["docs/changelog/index.mdx"],
	},
	{
		text: "github.com/reactive-resume/reactive-resume/security/advisories",
		why: "security reports go to allthatwork/allthatwork",
		allowedIn: ["docs/changelog/index.mdx"],
	},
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

const everywhere = [...extensions, ".mdx", ".po", ".yml", ".yaml"];

const shippedFiles = () =>
	[
		...sourceFiles(["apps/web/src", "apps/server/src", "apps/web/public"], extensions),
		...sourceFiles(["packages"], extensions).filter((path) => path.includes("/src/")),
	].filter((path) => !isTestFile(path));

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
		const problems = shippedFiles().flatMap((path) => goneStringsIn(path, read(path)));
		expect(problems, problems.join("\n")).toEqual([]);
	});
});

describe("upstream's contacts stay gone", () => {
	it("catches the ones the fork still had", () => {
		// SECURITY.md and .github/ISSUE_TEMPLATE/config.yml at 216102a8c.
		const email = "- If that is unavailable, email `amruth@rxresu.me` with the subject";
		const report = "    url: https://github.com/reactive-resume/reactive-resume/security/advisories/new";
		expect(goneStringsIn("SECURITY.md", email, goneContacts)).toEqual([expect.stringContaining("SECURITY.md:1 has")]);
		expect(goneStringsIn("config.yml", report, goneContacts)).toEqual([expect.stringContaining("config.yml:1 has")]);
		expect(goneStringsIn("docs/changelog/index.mdx", `${email}\n${report}`, goneContacts)).toEqual([]);
	});

	it("leaves the link to upstream's security policy alone", () => {
		const policy = "https://github.com/reactive-resume/reactive-resume/security/policy";
		expect(goneStringsIn("SECURITY.md", policy, goneContacts)).toEqual([]);
	});

	it("holds in the apps, the packages, the guides and the GitHub files", () => {
		const files = [
			"SECURITY.md",
			"package.json",
			...shippedFiles(),
			// The walk skips folders inside these whose names start with a dot, so the one upstream has is named.
			...sourceFiles([".github", ".github/.well-known", "docs"], everywhere),
		];
		for (const path of [".github/ISSUE_TEMPLATE/config.yml", "docs/legal/privacy-policy.mdx", "docs/docs.json"])
			expect(files).toContain(path);
		const problems = files.flatMap((path) => goneStringsIn(path, read(path), goneContacts));
		expect(problems, problems.join("\n")).toEqual([]);
	});
});

/**
 * The old name of the settings page: "AI & developer" with any formatting marks or line break inside it, or "AI and
 * developer" as one page of Settings. "The AI and Developer pages" are the two there are now.
 */
const oldPageName = /\bAI[^\w&]*&(?:amp;)?[^\w&]*developer\b|\bSettings\W+AI\s+and\s+developer\b/gi;
/** Tests that quote what was true then: this one, and the runs that failed before the page was split. */
const quotesOldPageName = [
	"tooling/rules/gone-strings.test.ts",
	"packages/api/src/features/runs/words.test.ts",
	"packages/api/src/features/runs/service.integration.test.ts",
];

const oldPageNamesIn = (path: string, source: string): string[] =>
	path.startsWith("docs/changelog/") || quotesOldPageName.includes(path)
		? []
		: [...source.matchAll(oldPageName)].map(
				({ 0: text, index }) =>
					`${path}:${lineAt(source, index)} has "${text}", a settings page that no longer exists: name Settings → AI ` +
					"(connections, keys for them, limits, web access) or Settings → Developer (API keys, MCP).",
			);

describe("the AI & developer settings page stays gone", () => {
	it("catches the messages that still named it after it was split", () => {
		// packages/api/src/features/ai/router.ts, docs/guides/ai-agent-tools.mdx and docs/changelog/index.mdx at cdd7f2f89.
		const message = '{\n\tmessage: "Test and turn on an AI provider in Settings → AI & developer first.",\n}';
		expect(oldPageNamesIn("router.ts", message)).toEqual([expect.stringContaining('router.ts:2 has "AI & developer"')]);
		expect(oldPageNamesIn("docs/changelog/index.mdx", message)).toEqual([]);
	});

	it.each([
		"in **Settings → AI & developer**: the reply limits",
		"**Settings** → **AI** & **developer**",
		"<Trans>Settings → AI &amp; Developer</Trans>",
		"Settings, AI and developer",
		"/**\n * Set in Settings → AI &\n * developer → AI limits\n */",
	])("catches %j", (text) => {
		expect(oldPageNamesIn("page.tsx", text)).toHaveLength(1);
	});

	it.each([
		"Settings → AI, then Settings → Developer",
		"it is now **AI** and **Developer**",
		"the AI and Developer pages",
		"settings.ai && developer",
		'msgid "AI"\nmsgstr "AI"\n\nmsgid "Developer"',
		"AI for developers",
	])("leaves %j alone", (text) => {
		expect(oldPageNamesIn("page.tsx", text)).toEqual([]);
	});

	it("holds in the code, the catalogs, the guides and the API spec", () => {
		const files = [
			...readdirSync(root).filter((name) => everywhere.some((extension) => name.endsWith(extension))),
			...sourceFiles(["apps", "packages", "docs", "tooling", "tests"], everywhere),
		];
		for (const path of ["FORK.md", "docs/spec.json", "docs/guides/ai-agent-tools.mdx", "apps/web/locales/de-DE.po"])
			expect(files).toContain(path);
		const problems = files.flatMap((path) => oldPageNamesIn(path, read(path)));
		expect(problems, problems.join("\n")).toEqual([]);
	});
});
