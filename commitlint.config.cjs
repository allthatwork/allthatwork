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
			},
		},
	],
	rules: {
		"body-max-line-length": [0, "always", Number.Infinity],
		"fork-attribution": [2, "always"],
		"fork-no-em-dash": [2, "always"],
	},
};
