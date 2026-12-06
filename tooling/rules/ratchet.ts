import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const update = "UPDATE_RULE_BASELINE=1 pnpm --filter @reactive-resume/tooling exec vp test run rules";

/**
 * Compares a rule's count per file with its baseline in `baselines/<rule>.json` and returns one line per difference.
 * Upstream code breaks some rules and the fork doesn't rewrite it, so a rule fails only when a file gains a violation,
 * and asks for a lower baseline when one goes away. With `UPDATE_RULE_BASELINE=1` it writes today's counts instead.
 * `findings` maps each file to its violations, one line each; a file that gained one has them all printed.
 */
export function ratchet(rule: string, findings: Map<string, string[]>, fix: string): string[] {
	const counts = new Map([...findings].map(([file, lines]) => [file, lines.length]));
	const path = fileURLToPath(new URL(`./baselines/${rule}.json`, import.meta.url));
	const current = Object.fromEntries(
		[...counts].filter(([, count]) => count > 0).sort(([a], [b]) => a.localeCompare(b)),
	);
	if (process.env.UPDATE_RULE_BASELINE === "1") {
		writeFileSync(path, `${JSON.stringify(current, null, "\t")}\n`);
		return [];
	}
	const baseline = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, number>) : {};
	const problems: string[] = [];
	for (const file of new Set([...Object.keys(baseline), ...Object.keys(current)])) {
		const now = current[file] ?? 0;
		const before = baseline[file] ?? 0;
		if (now > before) {
			const lines = (findings.get(file) ?? []).map((line) => `\n  ${line}`).join("");
			problems.push(`${file}: ${now} (baseline ${before}). ${fix}${lines}`);
		}
		if (now < before) {
			problems.push(
				`${file}: ${now}, down from ${before}. Good: lower the baseline in the same change with \`${update}\`.`,
			);
		}
	}
	return problems;
}
