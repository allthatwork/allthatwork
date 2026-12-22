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
const [anthropic, openai, gemini, mistral, deepseek, ollama] = SIX as [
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

	// The table from the card: one connection reviews its own draft, then one review per other model, up to three.
	it.each([
		[1, [], ["anthropic"], false, 1],
		[2, ["ollama"], ["ollama"], true, 1],
		[3, ["openai", "gemini"], ["openai", "gemini"], true, 2],
		[4, ["openai", "gemini", "mistral"], ["openai", "gemini", "mistral"], true, 2],
		[5, ["openai", "gemini", "mistral", "deepseek"], ["openai", "gemini", "mistral"], true, 2],
		[6, ["openai", "gemini", "mistral", "deepseek", "ollama"], ["openai", "gemini", "mistral"], true, 2],
	])(
		"with %i connections the default writes and the reviewers are %#",
		(count, fallbacks, reviewers, independent, quorum) => {
			const connections = count === 2 ? [anthropic, ollama] : SIX.slice(0, count);
			const lineup = buildLineup({ connections, defaultId: "anthropic", choice: { mode: "auto" } });
			expect(lineup?.writer.id).toBe("anthropic");
			expect(ids(lineup?.fallbacks ?? [])).toEqual(fallbacks);
			expect(reviewerIds(lineup?.reviewers ?? [])).toEqual(reviewers);
			expect(lineup?.reviewers.map((reviewer) => reviewer.letter)).toEqual(["A", "B", "C"].slice(0, reviewers.length));
			expect(lineup?.independent).toBe(independent);
			expect(lineup?.quorum).toBe(quorum);
			expect(lineup?.models).toBe(count);
			expect(lineup?.fallbackSkipsOwnReview).toBe(true);
		},
	);

	it("labels one connection's review of its own draft as not independent", () => {
		const lineup = buildLineup({ connections: [ollama], defaultId: "ollama", choice: { mode: "auto" } });
		expect(lineup?.reviewers).toEqual([{ connection: ollama, letter: "A", sameModelAs: { role: "writer" } }]);
		expect(lineup?.fallbacks).toEqual([]);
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
		expect(reviewerIds(lineup?.reviewers ?? [])).toEqual(["openai", "gemini"]);
		expect(lineup?.models).toBe(3);
	});

	it("reviews its own draft when every connection runs the writer's model", () => {
		const lineup = buildLineup({
			connections: [anthropic, c("claude-2", "anthropic/claude-sonnet-4-5")],
			defaultId: "anthropic",
			choice: { mode: "auto" },
		});
		expect(reviewerIds(lineup?.reviewers ?? [])).toEqual(["anthropic"]);
		expect(lineup?.independent).toBe(false);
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
			expect(lineup?.independent).toBe(false);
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
		expect(lineup?.reviewers).toEqual([{ connection: gemini, letter: "A", sameModelAs: { role: "writer" } }]);
		expect(lineup?.independent).toBe(false);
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

	it("uses the saved lineup, and a reviewer on the writer's or an earlier reviewer's model is not independent", () => {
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
		expect(lineup?.reviewers.map(({ letter, sameModelAs }) => [letter, sameModelAs])).toEqual([
			["A", null],
			["B", null],
			["C", { role: "writer" }],
			["D", { role: "reviewer", letter: "A" }],
		]);
		expect(lineup?.independent).toBe(false);
		expect(lineup?.quorum).toBe(3);
		expect(lineup?.fallbackSkipsOwnReview).toBe(false);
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
		expect(reviewerIds(lineup?.reviewers ?? [])).toEqual(["openai", "gemini", "mistral"]);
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
	const auto = (connections: BuildConnection[]) => {
		const lineup = buildLineup({ connections, defaultId: connections[0]?.id, choice: { mode: "auto" } });
		if (!lineup) throw new Error("no lineup");
		return lineup;
	};

	it("keeps the lineup's reviewers when the writer wrote", () => {
		const lineup = auto([ollama]);
		expect(runReviewers(lineup, ollama)).toEqual({
			reviewers: lineup.reviewers,
			independent: false,
			quorum: 1,
			waitsForWriter: false,
		});
	});

	it("in auto leaves a fallback's own review out and the others still review", () => {
		const run = runReviewers(auto(SIX.slice(0, 4)), openai);
		expect(reviewerIds(run.reviewers)).toEqual(["gemini", "mistral"]);
		expect(run.reviewers.map((reviewer) => reviewer.letter)).toEqual(["B", "C"]);
		expect(run).toMatchObject({ independent: true, quorum: 2, waitsForWriter: false });
	});

	it("in auto with two models waits for the first writer to come back and review", () => {
		const run = runReviewers(auto([anthropic, ollama]), ollama);
		expect(run.waitsForWriter).toBe(true);
		expect(run.reviewers).toEqual([{ connection: anthropic, letter: "A", sameModelAs: null }]);
		expect(run.independent).toBe(true);
	});

	it("lets a fallback on the writer's model take the writer's seat instead of waiting", () => {
		const backup = c("claude-2", "anthropic/claude-sonnet-4-5");
		// One model: the backup reviews its own draft, labelled, and the run doesn't wait.
		const single = runReviewers(auto([anthropic, backup]), backup);
		expect(single).toMatchObject({ waitsForWriter: false, independent: false, quorum: 1 });
		expect(single.reviewers).toEqual([{ connection: backup, letter: "A", sameModelAs: { role: "writer" } }]);
		// Two models: when the only reviewer writes, a backup later in the order reviews in the first writer's place.
		const two = runReviewers(auto([anthropic, openai, backup]), openai);
		expect(two).toMatchObject({ waitsForWriter: false, independent: true });
		expect(reviewerIds(two.reviewers)).toEqual(["claude-2"]);
		// A backup earlier in the order is at its limit by then, so the run waits.
		expect(runReviewers(auto([anthropic, backup, openai]), openai).waitsForWriter).toBe(true);
		// Three connections on one model: the one that wrote takes the seat, not an earlier one at its limit.
		const third = c("claude-3", "claude-sonnet-4-5");
		const own = runReviewers(auto([anthropic, backup, third]), third);
		expect(reviewerIds(own.reviewers)).toEqual(["claude-3"]);
		// With no other connection on the writer's model the run still waits.
		expect(runReviewers(auto([anthropic, openai]), openai).waitsForWriter).toBe(true);
	});

	it("in manual keeps every reviewer and labels the one on the fallback's model", () => {
		const lineup = buildLineup({
			connections: SIX.slice(0, 4),
			defaultId: "anthropic",
			choice: { mode: "manual", writer: "anthropic", fallbacks: ["openai"], reviewers: ["openai", "gemini"] },
		});
		if (!lineup) throw new Error("no lineup");
		const run = runReviewers(lineup, openai);
		expect(run.reviewers.map(({ letter, sameModelAs }) => [letter, sameModelAs])).toEqual([
			["A", { role: "writer" }],
			["B", null],
		]);
		expect(run).toMatchObject({ independent: false, quorum: 2, waitsForWriter: false });
	});

	it("keeps deepseek out of a four-model auto lineup but ready as a fallback", () => {
		const lineup = auto([anthropic, openai, gemini, mistral, deepseek]);
		expect(ids(lineup.fallbacks)).toContain("deepseek");
		expect(reviewerIds(runReviewers(lineup, deepseek).reviewers)).toEqual(["openai", "gemini", "mistral"]);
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

	it("reviews a chosen writer from outside the lineup as any writer that isn't the first", () => {
		const lineup = manual(["mistral", "ollama"]);
		expect(runReviewers(lineup, ollama, { writer: ollama }).reviewers.map(({ sameModelAs }) => sameModelAs)).toEqual([
			null,
			{ role: "writer" },
		]);
	});

	it("puts another connection on one letter and keeps the others, the order and the quorum", () => {
		const lineup = manual(["openai", "gemini", "mistral"]);
		const run = runReviewers(lineup, anthropic, { reviewers: { C: deepseek } });
		expect(letters(run.reviewers)).toEqual(["A", "B", "C"]);
		expect(reviewerIds(run.reviewers)).toEqual(["openai", "gemini", "deepseek"]);
		expect(run).toMatchObject({ independent: true, quorum: 2, waitsForWriter: false });
		expect(reviewerIds(lineup.reviewers)).toEqual(["openai", "gemini", "mistral"]);
	});

	it("doesn't call a reviewer switched to the writer's or an earlier reviewer's model independent", () => {
		const lineup = manual(["openai", "gemini", "mistral"]);
		const run = runReviewers(lineup, anthropic, {
			reviewers: { B: c("own", "anthropic/Claude-Sonnet-4-5"), C: c("twin", "openai/GPT-5") },
		});
		expect(run.reviewers.map(({ sameModelAs }) => sameModelAs)).toEqual([
			null,
			{ role: "writer" },
			{ role: "reviewer", letter: "A" },
		]);
		expect(run).toMatchObject({ independent: false, quorum: 2 });
	});

	it("stops waiting for the first writer once its review is switched", () => {
		const lineup = buildLineup({
			connections: [anthropic, ollama],
			defaultId: "anthropic",
			choice: { mode: "auto" },
		});
		if (!lineup) throw new Error("no lineup");
		expect(runReviewers(lineup, ollama, { writer: ollama }).waitsForWriter).toBe(true);
		const run = runReviewers(lineup, ollama, { reviewers: { A: gemini } });
		expect(run).toMatchObject({ waitsForWriter: false, independent: true, quorum: 1 });
		expect(reviewerIds(run.reviewers)).toEqual(["gemini"]);
	});

	// Every lineup of the first one to six connections, every writer, and every way to switch the three letters.
	it("keeps letters, order and quorum, and marks a review independent only on a model no one before it used", () => {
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
			for (const wrote of SIX) {
				const plain = runReviewers(lineup, wrote);
				expect(runReviewers(lineup, wrote, null)).toEqual(plain);
				expect(runReviewers(lineup, wrote, { writer: gemini, reviewers: { Z: gemini } })).toEqual(plain);
				for (const A of seats)
					for (const B of seats)
						for (const C of seats) {
							const switched = { ...(A && { A }), ...(B && { B }), ...(C && { C }) };
							const run = runReviewers(lineup, wrote, { reviewers: switched });
							const used = [wrote.model];
							const right =
								run.quorum === plain.quorum &&
								run.reviewers.length === plain.reviewers.length &&
								run.reviewers.every(({ letter, connection, sameModelAs }, at) => {
									const seat = plain.reviewers[at];
									const asked = { A, B, C }[letter] ?? seat?.connection;
									const independent = !used.includes(connection.model);
									used.push(connection.model);
									return letter === seat?.letter && connection.id === asked?.id && !sameModelAs === independent;
								});
							if (!right) wrong.push({ count, wrote: wrote.id, A: A?.id, B: B?.id, C: C?.id });
						}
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
