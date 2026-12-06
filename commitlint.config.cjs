const list = /^\s|^[-*+>|#]|^\d+[.)]\s/;

/**
 * Finds a hard-wrapped body: a line that stops mid-sentence (no closing punctuation) and a next line that carries on in
 * lowercase. Lists, quotes, tables, indented and fenced code, and trailers are left alone. Returns the pair, or null.
 */
function hardWrap(raw) {
	const lines = (raw ?? "").split("\n").slice(1);
	let fence = false;
	for (let i = 0; i + 1 < lines.length; i++) {
		const [line, next] = [lines[i], lines[i + 1]];
		if (/^\s*```/.test(line)) fence = !fence;
		if (fence || /^\s*```/.test(next) || !line.trim() || !next.trim()) continue;
		if (list.test(line) || list.test(next) || /[.:;!?)\]]$/.test(line.trimEnd())) continue;
		if (/^[a-z(`]/.test(next)) return `"${line}" / "${next}"`;
	}
	return null;
}

const attribution =
	"end the message with a Co-Authored-By: trailer naming the model that wrote it, such as " +
	"`Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` (a commit made by hand, with no agent: git commit --no-verify)";

module.exports = {
	extends: ["@commitlint/config-conventional"],
	plugins: [
		{
			rules: {
				// All That Work's fork commits name the model that wrote them (FORK.md, Commits).
				"fork-attribution": ({ raw }) => [/^Co-Authored-By: .+ <[^>]+>\s*$/im.test(raw ?? ""), attribution],
				// Alex's style rules: no em dashes anywhere he reads.
				"fork-no-em-dash": ({ raw }) => [
					!(raw ?? "").includes("\u2014"),
					"no em dashes: use a comma, a colon, parentheses or a new sentence",
				],
				// Alex's style rules: bodies are never hard-wrapped (each paragraph is one line).
				"fork-no-hard-wrap": ({ raw }) => {
					const pair = hardWrap(raw);
					return [!pair, `the body is hard-wrapped at ${pair}: write each paragraph as one line`];
				},
			},
		},
	],
	rules: {
		"body-max-line-length": [0, "always", Number.Infinity],
		"fork-attribution": [2, "always"],
		"fork-no-em-dash": [2, "always"],
		"fork-no-hard-wrap": [2, "always"],
	},
};
