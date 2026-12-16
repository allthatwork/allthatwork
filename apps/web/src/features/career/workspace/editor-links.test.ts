import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";

// The editors' back link returns to a job only when the address names it (`applicationId`), so every way into an
// editor from a job's workspace has to pass it. Each `to` of an editor route here is checked up to its closing tag.
const folder = import.meta.dirname;
const sources = readdirSync(folder).filter((name) => name.endsWith(".tsx") && !name.includes(".test."));

it.each(sources)("opens the editors from %s with the job in the address", (name) => {
	const source = readFileSync(join(folder, name), "utf8");
	const links = [...source.matchAll(/to(?:=|: )"\/builder\/[^"]*"/g)].map((match) => {
		const rest = source.slice(match.index);
		const end = rest.search(/\/?>|\}\)/);
		return rest.slice(0, end === -1 ? undefined : end);
	});
	for (const link of links) expect(link, `${name}: ${link}`).toContain("applicationId");
});
