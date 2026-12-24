import type { BuildConnection } from "./lineup";
import { describe, expect, it } from "vite-plus/test";
import { buildLineup, modelKey, reviewerLetter, roundQuorum, runReviewers, runWriters, savedGone } from "./lineup";

const c = (id: string, model: string): BuildConnection => ({ id, label: id, model });
const SIX = [
	c("anthropic", "claude-sonnet-4-5"),
	c("openai", "gpt-5"),
	c("gemini", "gemini-2.5-pro"),
	c("mistral", "mistral-large"),
	c("deepseek", "deepseek-chat"),
	c("ollama", "qwen3:32b"),
];
const [anthropic, openai, gemini, , deepseek, ollama] = SIX as [
	BuildConnection,
	BuildConnection,
	BuildConnection,
	BuildConnection,
	BuildConnection,
	BuildConnection,
];
const ids = (list: { id: string }[]) => list.map((item) => item.id);
const reviewerIds = (list: { connection: BuildConnection }[]) => list.map((reviewer) => reviewer.connection.id);

describe("modelKey", () => {
	it("drops the vendor prefix before the last slash and ignores case", () => {
		expect(modelKey(c("a", "openrouter/OpenAI/GPT-5"))).toBe(modelKey(c("b", "gpt-5")));
		expect(modelKey(c("a", " Claude-Sonnet-4-5 "))).toBe("claude-sonnet-4-5");
		expect(modelKey(c("a", "gpt-5"))).not.toBe(modelKey(c("b", "gpt-5-mini")));
	});
});

describe("buildLineup in auto", () => {
	it("has no lineup without a connection", () => {
		expect(buildLineup({ connections: [], defaultId: null, choice: { mode: "auto" } })).toBeNull();
	});

	// One review per different model, the writer's own first, up to three.
	it.each([
		[1, [], ["anthropic"], 1],
		[2, ["openai"], ["anthropic", "openai"], 2],
		[3, ["openai", "gemini"], ["anthropic", "openai", "gemini"], 2],
		[4, ["openai", "gemini", "mistral"], ["anthropic", "openai", "gemini"], 2],
		[5, ["openai", "gemini", "mistral", "deepseek"], ["anthropic", "openai", "gemini"], 2],
	])(
		"with %i connections the default writes, stood by for by %j, and %j review",
		(count, fallbacks, reviewers, quorum) => {
			const lineup = buildLineup({
				connections: SIX.slice(0, count),
				defaultId: "anthropic",
				choice: { mode: "auto" },
			});
			expect(lineup?.writer.id).toBe("anthropic");
			expect(ids(lineup?.fallbacks ?? [])).toEqual(fallbacks);
			expect(reviewerIds(lineup?.reviewers ?? [])).toEqual(reviewers);
			expect(lineup?.reviewers.map((reviewer) => reviewer.letter)).toEqual(["A", "B", "C"].slice(0, reviewers.length));
			expect(lineup?.quorum).toBe(quorum);
			expect(lineup?.models).toBe(count);
		},
	);

	it("puts the default's review first wherever it is in the list, then list order", () => {
		const lineup = buildLineup({ connections: SIX.slice(0, 5), defaultId: "mistral", choice: { mode: "auto" } });
		expect(reviewerIds(lineup?.reviewers ?? [])).toEqual(["mistral", "anthropic", "openai"]);
	});

	it("never puts two reviews on one model, and the default writes wherever it is in the list", () => {
		const twin = c("openai-2", "openai/GPT-5");
		const lineup = buildLineup({
			connections: [openai, twin, anthropic, gemini],
			defaultId: "anthropic",
			choice: { mode: "auto" },
		});
		expect(lineup?.writer.id).toBe("anthropic");
		expect(ids(lineup?.fallbacks ?? [])).toEqual(["openai", "openai-2", "gemini"]);
		expect(reviewerIds(lineup?.reviewers ?? [])).toEqual(["anthropic", "openai", "gemini"]);
		expect(lineup?.models).toBe(3);
	});

	it("reviews once when every connection runs the writer's model", () => {
		const lineup = buildLineup({
			connections: [anthropic, c("claude-2", "anthropic/claude-sonnet-4-5")],
			defaultId: "anthropic",
			choice: { mode: "auto" },
		});
		expect(reviewerIds(lineup?.reviewers ?? [])).toEqual(["anthropic"]);
	});

	it("writes with the first connection when the default isn't usable", () => {
		const lineup = buildLineup({ connections: [openai, gemini], defaultId: "gone", choice: { mode: "auto" } });
		expect(lineup?.writer.id).toBe("openai");
		expect(lineup?.writerIsDefault).toBe(false);
		expect(
			buildLineup({ connections: [openai, gemini], defaultId: "gemini", choice: { mode: "auto" } })?.writerIsDefault,
		).toBe(true);
	});

	it("ignores a saved choice when there is only one connection, in every mode", () => {
		for (const choice of [
			{ mode: "one" as const, one: "gemini" },
			{ mode: "manual" as const, writer: "gemini", reviewers: ["gemini", "gemini"] },
		]) {
			const lineup = buildLineup({ connections: [ollama], defaultId: "ollama", choice });
			expect(lineup?.mode).toBe("auto");
			expect(reviewerIds(lineup?.reviewers ?? [])).toEqual(["ollama"]);
		}
	});
});

describe("buildLineup in one", () => {
	it("writes and reviews once on the chosen connection, with no fallbacks", () => {
		const lineup = buildLineup({
			connections: SIX.slice(0, 4),
			defaultId: "anthropic",
			choice: { mode: "one", one: "gemini" },
		});
		expect(lineup?.writer.id).toBe("gemini");
		expect(lineup?.fallbacks).toEqual([]);
		expect(lineup?.reviewers).toEqual([{ connection: gemini, letter: "A" }]);
		expect(lineup?.quorum).toBe(1);
	});

	it("uses the default connection when none was chosen, or the chosen one is gone", () => {
		const unset = buildLineup({ connections: SIX.slice(0, 4), defaultId: "openai", choice: { mode: "one" } });
		expect(unset?.writer.id).toBe("openai");
		expect(unset?.gone.one).toBe(false);
		const gone = buildLineup({
			connections: SIX.slice(0, 4),
			defaultId: "openai",
			choice: { mode: "one", one: "deleted" },
		});
		expect(gone?.writer.id).toBe("openai");
		expect(gone?.gone.one).toBe(true);
	});
});

describe("buildLineup in manual", () => {
	const four = SIX.slice(0, 4);

	it("uses the saved lineup, a reviewer on the writer's or an earlier reviewer's model included", () => {
		const lineup = buildLineup({
			connections: four,
			defaultId: "anthropic",
			choice: {
				mode: "manual",
				writer: "anthropic",
				fallbacks: ["gemini", "openai"],
				reviewers: ["openai", "gemini", "anthropic", "openai"],
			},
		});
		expect(lineup?.mode).toBe("manual");
		expect(ids(lineup?.fallbacks ?? [])).toEqual(["gemini", "openai"]);
		expect(lineup?.reviewers.map(({ letter, connection }) => [letter, connection.id])).toEqual([
			["A", "openai"],
			["B", "gemini"],
			["C", "anthropic"],
			["D", "openai"],
		]);
		expect(lineup?.quorum).toBe(3);
	});

	it("takes any number of reviewers, lettered past Z", () => {
		const reviewers = Array.from({ length: 28 }, () => "openai");
		const lineup = buildLineup({
			connections: four,
			defaultId: "anthropic",
			choice: { mode: "manual", writer: "anthropic", reviewers },
		});
		expect(lineup?.reviewers).toHaveLength(28);
		expect(lineup?.reviewers.at(-1)?.letter).toBe("AB");
		expect(lineup?.quorum).toBe(27);
	});

	it("skips a deleted or switched-off writer for the first usable fallback, then the default", () => {
		const toFallback = buildLineup({
			connections: four,
			defaultId: "anthropic",
			choice: {
				mode: "manual",
				writer: "deleted",
				fallbacks: ["deleted-too", "gemini", "openai"],
				reviewers: ["mistral"],
			},
		});
		expect(toFallback?.writer.id).toBe("gemini");
		expect(ids(toFallback?.fallbacks ?? [])).toEqual(["openai"]);
		expect(toFallback?.gone.writer).toBe(true);
		expect(toFallback?.gone.fallbacks).toEqual([0]);
		const toDefault = buildLineup({
			connections: four,
			defaultId: "openai",
			choice: { mode: "manual", writer: "deleted", fallbacks: [], reviewers: ["mistral"] },
		});
		expect(toDefault?.writer.id).toBe("openai");
	});

	it("drops a deleted reviewer and says which row it was", () => {
		const lineup = buildLineup({
			connections: four,
			defaultId: "anthropic",
			choice: { mode: "manual", writer: "anthropic", reviewers: ["openai", "deleted", "gemini"] },
		});
		expect(reviewerIds(lineup?.reviewers ?? [])).toEqual(["openai", "gemini"]);
		expect(lineup?.reviewers.map((reviewer) => reviewer.letter)).toEqual(["A", "C"]);
		expect(lineup?.gone).toEqual({ one: false, writer: false, fallbacks: [], reviewers: [1] });
	});

	it("is the automatic lineup when no saved reviewer is left", () => {
		const lineup = buildLineup({
			connections: four,
			defaultId: "anthropic",
			choice: { mode: "manual", writer: "gemini", reviewers: ["deleted"] },
		});
		expect(lineup?.mode).toBe("auto");
		expect(lineup?.writer.id).toBe("anthropic");
		expect(reviewerIds(lineup?.reviewers ?? [])).toEqual(["anthropic", "openai", "gemini"]);
		expect(lineup?.gone.reviewers).toEqual([0]);
	});
});

describe("roundQuorum", () => {
	it("needs every reviewer with one or two and all but one from three", () => {
		expect([1, 2, 3, 4, 5].map(roundQuorum)).toEqual([1, 2, 2, 3, 4]);
	});
});

describe("reviewerLetter", () => {
	it("letters A to Z, then AA", () => {
		expect([0, 1, 25, 26, 27, 51, 52].map(reviewerLetter)).toEqual(["A", "B", "Z", "AA", "AB", "AZ", "BA"]);
	});
});

describe("runReviewers", () => {
	it("asks the lineup's reviewers with its quorum when no one was switched", () => {
		for (let count = 1; count <= SIX.length; count++) {
			const lineup = buildLineup({
				connections: SIX.slice(0, count),
				defaultId: "anthropic",
				choice: { mode: "auto" },
			});
			if (!lineup) throw new Error("no lineup");
			expect(runReviewers(lineup)).toEqual({ reviewers: lineup.reviewers, quorum: lineup.quorum });
			expect(runReviewers(lineup, { writer: ollama })).toEqual(runReviewers(lineup));
		}
	});
});

describe("a run switched to another model", () => {
	const manual = (reviewers: string[], fallbacks: string[] = []) => {
		const lineup = buildLineup({
			connections: SIX,
			defaultId: "anthropic",
			choice: { mode: "manual", writer: "anthropic", fallbacks, reviewers },
		});
		if (!lineup) throw new Error("no lineup");
		return lineup;
	};
	const letters = (list: { letter: string }[]) => list.map(({ letter }) => letter);

	it("asks the chosen writer first, then the lineup's writer and fallbacks, each once", () => {
		const lineup = manual(["mistral"], ["openai", "gemini"]);
		const order = (chosen?: BuildConnection) => {
			const { writer, fallbacks } = runWriters(lineup, chosen && { writer: chosen });
			return ids([writer, ...fallbacks]);
		};
		expect(order()).toEqual(["anthropic", "openai", "gemini"]);
		expect(order(gemini)).toEqual(["gemini", "anthropic", "openai"]);
		expect(order(ollama)).toEqual(["ollama", "anthropic", "openai", "gemini"]);
		// Switched back to the first writer: the lineup's own order.
		expect(order(anthropic)).toEqual(["anthropic", "openai", "gemini"]);
		// The lineup itself never changes.
		expect(ids([lineup.writer, ...lineup.fallbacks])).toEqual(["anthropic", "openai", "gemini"]);
	});

	it("puts another connection on one letter and keeps the others, the order and the quorum", () => {
		const lineup = manual(["openai", "gemini", "mistral"]);
		const run = runReviewers(lineup, { reviewers: { C: deepseek } });
		expect(letters(run.reviewers)).toEqual(["A", "B", "C"]);
		expect(reviewerIds(run.reviewers)).toEqual(["openai", "gemini", "deepseek"]);
		expect(run.quorum).toBe(2);
		expect(reviewerIds(lineup.reviewers)).toEqual(["openai", "gemini", "mistral"]);
	});

	// Every lineup of the first one to six connections, and every way to switch the three letters.
	it("keeps letters, order and quorum however the letters are switched", () => {
		const seats = [undefined, ...SIX];
		const wrong: unknown[] = [];
		for (let count = 1; count <= SIX.length; count++) {
			const lineup = buildLineup({
				connections: SIX.slice(0, count),
				defaultId: "anthropic",
				choice: { mode: "auto" },
			});
			if (!lineup) throw new Error("no lineup");
			const before = structuredClone(lineup);
			expect(runReviewers(lineup, { writer: gemini, reviewers: { Z: gemini } })).toEqual(runReviewers(lineup));
			for (const A of seats)
				for (const B of seats)
					for (const C of seats) {
						const run = runReviewers(lineup, { reviewers: { ...(A && { A }), ...(B && { B }), ...(C && { C }) } });
						const right =
							run.quorum === lineup.quorum &&
							run.reviewers.length === lineup.reviewers.length &&
							run.reviewers.every(({ letter, connection }, at) => {
								const seat = lineup.reviewers[at];
								const asked = { A, B, C }[letter] ?? seat?.connection;
								return letter === seat?.letter && connection.id === asked?.id;
							});
						if (!right) wrong.push({ count, A: A?.id, B: B?.id, C: C?.id });
					}
			expect(lineup).toEqual(before);
		}
		expect(wrong).toEqual([]);
	});
});

describe("savedGone", () => {
	it("lists the saved rows whose connection is gone, with one connection left or none", () => {
		const choice = {
			mode: "manual" as const,
			writer: "openai",
			fallbacks: ["gemini", "ollama"],
			reviewers: ["ollama", "openai"],
		};
		expect(savedGone([ollama], choice)).toEqual({ one: false, writer: true, fallbacks: [0], reviewers: [1] });
		expect(savedGone([], choice)).toEqual({ one: false, writer: true, fallbacks: [0, 1], reviewers: [0, 1] });
		expect(savedGone([], { mode: "one", one: "gemini" })).toMatchObject({ one: true });
		// The automatic mode ignores what was saved for the other modes.
		expect(savedGone([], { ...choice, mode: "auto" })).toEqual({
			one: false,
			writer: false,
			fallbacks: [],
			reviewers: [],
		});
	});
});
