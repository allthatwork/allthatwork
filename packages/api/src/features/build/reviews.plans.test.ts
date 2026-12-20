import type { ReviewRoundInput } from "./reviews";
import type { DbOrTx } from "@reactive-resume/db/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { ORPCError } from "@orpc/client";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { buildLineup } from "@reactive-resume/ai/build-models";
import { aiLimitsSchema } from "@reactive-resume/schema/career";
import { StepFailed } from "../runs/procedure";
import { readReviewScore } from "./scores";

/**
 * The review round driven through every plan of answers, failures and limits, on a made-up clock: a mock database
 * (rows by letter) and mock models, so it can run tens of thousands of plans. Each plan step is what a reviewer does
 * when asked: "R" answers, "F" fails, a number is a 429 with that many seconds of Retry-After.
 */

type Step = "R" | "F" | number;
type Row = Record<string, unknown> & { letter: string; status: string };
const m = vi.hoisted(() => ({
	rows: new Map<string, Row>(),
	calls: [] as { model: string; time: number }[],
	plan: {} as Record<string, Step[] | ((index: number) => Step | Promise<Step>)>,
	pdf: "fit-pdf",
	deleted: "",
	/** Each reviewer's own limit, as the provider said it. */
	lim: {} as Record<string, number>,
	answered: {} as Record<string, boolean>,
	broke: [] as string[],
	/** Failed asks in this life, and the first limit in this life; an answer or a retry clears them. */
	fails: {} as Record<string, number>,
	firstLim: {} as Record<string, number>,
	/** Asks made 24 hours or more after a reviewer's first limit in this life. */
	lateAsks: {} as Record<string, number>,
}));

vi.mock("@reactive-resume/db/client", () => ({
	db: {
		transaction<T>(write: (tx: DbOrTx) => Promise<T>) {
			return write(this as unknown as DbOrTx);
		},
		select: (columns?: unknown) => ({
			from: () => ({ where: async () => (columns ? [{ timezone: "UTC" }] : [...m.rows.values()]) }),
		}),
		insert: () => ({
			values: (values: Row) => ({
				onConflictDoUpdate: () => ({
					returning: async () => {
						// The foreign key: a plain id of a deleted connection is refused; the code's subselect gives null.
						if (values.connectionId === m.deleted) throw new Error(`deleted connection ${m.deleted}`);
						const connectionId =
							typeof values.connectionId === "string"
								? values.connectionId
								: values.letter === m.deleted
									? null
									: values.letter;
						const row = { ...m.rows.get(values.letter), id: `row-${values.letter}`, ...values, connectionId };
						m.rows.set(values.letter, row);
						return [row];
					},
				}),
			}),
		}),
		update: () => ({ set: () => ({ where: async () => {} }) }),
	},
}));
vi.mock("../resume/service", () => ({
	resumeService: { getById: async () => ({ data: {}, applicationId: "a", updatedAt: new Date(0) }) },
}));
vi.mock("../resume/measure", () => ({
	measureRenderedResume: async () => ({ pdf: new TextEncoder().encode(m.pdf), sha256: m.pdf, pageText: [] }),
}));
vi.mock("../resume/pdf-analysis", () => ({ extractPdf: async (file: File) => file.text() }));
vi.mock("@reactive-resume/resume/ats-pdf", () => ({
	buildExtractedDocument: (text: string) => ({ pages: [{ pageNumber: 1, lines: [{ text }] }] }),
}));
vi.mock("../career/service", () => ({ careerService: { aiLimits: async () => aiLimitsSchema.parse({}) } }));
vi.mock("../ai-providers/service", () => ({
	aiProvidersService: {
		getRunnableById: async ({ id }: { id: string }) => {
			if (id === m.deleted) throw new ORPCError("NOT_FOUND");
			return { id, label: id, model: id, provider: "openai", apiKey: "made-up", baseURL: "" };
		},
	},
}));
vi.mock("../ai/service", () => ({
	getModel: ({ model }: { model: string }) =>
		new MockLanguageModelV4({
			modelId: model,
			doGenerate: async () => {
				const now = Date.now();
				const index = m.calls.filter((call) => call.model === model).length;
				m.calls.push({ model, time: now });
				if (m.answered[model]) m.broke.push(`${model} asked again after its answer was saved`);
				if (m.lim[model] !== undefined && now < m.lim[model])
					m.broke.push(
						`${model} asked at ${(now - t0) / 1000}s, before its own limit ends at ${(m.lim[model] - t0) / 1000}s`,
					);
				if ((m.fails[model] ?? 0) >= 2) m.broke.push(`${model} asked after failing ${m.fails[model]} times in a life`);
				const first = m.firstLim[model];
				if (first !== undefined && now - first >= DAY) m.lateAsks[model] = (m.lateAsks[model] ?? 0) + 1;
				const list = m.plan[model];
				const step = await (typeof list === "function"
					? list(index)
					: list && list.length > 1
						? list.shift()
						: list?.[0]);
				if (typeof step === "number") {
					// A Retry-After of 0 counts as none: the code waits its default 15 minutes.
					m.lim[model] = now + (step > 0 ? step * 1000 : 15 * 60_000);
					m.firstLim[model] ??= now;
					throw new APICallError({
						message: "limit",
						url: "https://provider.example.test/v1/chat",
						requestBodyValues: {},
						statusCode: 429,
						responseHeaders: { "retry-after": String(step) },
						isRetryable: false,
					});
				}
				delete m.lim[model];
				if (step === "F") {
					m.fails[model] = (m.fails[model] ?? 0) + 1;
					throw new Error("made-up failure");
				}
				m.answered[model] = true;
				delete m.firstLim[model];
				return {
					content: [{ type: "text", text: `A made-up review.\nFIT: ${model.charCodeAt(0)}%\nINTERVIEW: yes` }],
					finishReason: { unified: "stop", raw: "stop" },
					usage: {
						inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
						outputTokens: { total: 3, text: 3, reasoning: 0 },
					},
					warnings: [],
				};
			},
		}),
}));

const { runReviewRound } = await import("./reviews");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const t0 = Date.UTC(2026, 1, 1, 8);
const connection = (id: string) => ({ id, label: id, model: id });

/** One reviewer per letter of `spec`: R answers, F fails, L is at its limit for 600 seconds. */
function init(spec: string): ReviewRoundInput {
	vi.setSystemTime(t0);
	Object.assign(m, {
		pdf: "fit-pdf",
		deleted: "",
		plan: {},
		lim: {},
		answered: {},
		fails: {},
		firstLim: {},
		lateAsks: {},
	});
	m.calls.length = 0;
	m.broke.length = 0;
	m.rows.clear();
	const ids = "ABCDE".slice(0, spec.length).split("");
	ids.forEach((id, i) => (m.plan[id] = [spec[i] === "L" ? 600 : (spec[i] as "R" | "F")]));
	const lineup = buildLineup({
		connections: ["W", ...ids].map(connection),
		defaultId: "W",
		choice: { mode: "manual", writer: "W", reviewers: ids },
	});
	if (!lineup) throw new Error("No lineup");
	return {
		lockRun: async () => async () => {},
		run: { userId: "u", id: "r", applicationId: "a" },
		signal: new AbortController().signal,
		round: 4,
		reviewOnly: true,
		setup: {
			firstReviewRound: 4,
			lineup,
			copyId: "copy",
			pageTarget: 1,
			posting: { text: "A made-up posting." },
			resumeRules: { lastPageFill: 0.5 },
		} as unknown as ReviewRoundInput["setup"],
		writtenBy: { connection: connection("W"), model: "W", fellBackFrom: [] },
		fit: { sha256: "fit-pdf" } as ReviewRoundInput["fit"],
	};
}
afterEach(() => vi.useRealTimers());

type Result = Awaited<ReturnType<typeof runReviewRound>> | { failed: string };
const count = (id: string) => m.calls.filter((call) => call.model === id).length;
const trace = () => m.calls.map((call) => `${call.model}@${(call.time - t0) / 1000}s`);
const once = (input: ReviewRoundInput): Promise<Result> =>
	runReviewRound(input).catch((error: unknown) => {
		if (!(error instanceof StepFailed)) throw error;
		// The runner fails the run here: the life of the round ends.
		m.fails = {};
		m.firstLim = {};
		return { failed: error.message };
	});
const kind = (result: Result | { endless: true }) =>
	"endless" in result ? "endless" : "failed" in result ? "failed" : "pause" in result ? "paused" : "completed";

type Pause = { at: number; until: number; firstLimit: number };
/** The runner, made simple: the step runs again at each pause's time, until it finishes or fails. */
async function drive(input: ReviewRoundInput, wakes = 400) {
	const pauses: Pause[] = [];
	for (let wake = 0; wake <= wakes; wake++) {
		const result = await once(input);
		if (!("pause" in result)) return { result, pauses, hours: (Date.now() - t0) / HOUR };
		const until = (result.pause as { until: Date }).until.getTime();
		pauses.push({ at: Date.now(), until, firstLimit: Math.min(...Object.values(m.firstLim)) });
		vi.setSystemTime(Math.max(Date.now(), until));
	}
	return { result: { endless: true as const }, pauses, hours: (Date.now() - t0) / HOUR };
}

describe("the review round over every plan", () => {
	it("in one call, every mix of ran, failed and limited for 1, 2, 3 and 5 reviewers ends as the round rule says", async () => {
		for (const n of [1, 2, 3, 5]) {
			for (let i = 0; i < 3 ** n; i++) {
				const spec = [...i.toString(3).padStart(n, "0")].map((k) => "RFL"[Number(k)]).join("");
				const input = init(spec);
				const quorum = n < 3 ? n : n - 1;
				const ran = spec.split("R").length - 1;
				const limited = spec.split("L").length - 1;
				const result = await once(input);
				expect(kind(result), spec).toBe(ran >= quorum ? "completed" : limited >= quorum - ran ? "paused" : "failed");
				for (const row of m.rows.values()) {
					expect(row.pdfSha256).toBe("fit-pdf");
					if (row.status === "ran") {
						expect(count(row.letter)).toBe(1);
						const score = readReviewScore(String(row.answer));
						expect([row.fit, row.verdict]).toEqual([score.fit, score.verdict]);
					} else expect([row.fit, row.verdict]).toEqual([null, null]);
				}
				expect(m.broke, spec).toEqual([]);
			}
		}
	}, 60_000);

	it("driven to its end over every plan: it ends, asks no one more than the rule allows, never pauses past 24 hours", async () => {
		const alphabet: Step[] = ["R", "F", 6 * 3600, 13 * 3600, 72 * 3600];
		const sequences = (length: number) => {
			let all: Step[][] = [[]];
			for (let i = 0; i < length; i++) all = all.flatMap((head) => alphabet.map((step) => [...head, step]));
			return all;
		};
		const found: Record<string, string[]> = {
			endless: [],
			broke: [],
			rule: [],
			pastPause: [],
			latePause: [],
			lateAsks: [],
		};
		let runs = 0;
		for (const [n, length] of [
			[1, 3],
			[2, 3],
			[3, 2],
		] as const) {
			const plans = sequences(length);
			const index: number[] = Array.from({ length: n }, () => 0);
			for (let done = false; !done;) {
				const chosen = index.map((i) => plans[i] ?? []);
				const input = init("R".repeat(n));
				"ABC"
					.slice(0, n)
					.split("")
					.forEach((id, i) => (m.plan[id] = [...(chosen[i] ?? [])]));
				const quorum = n < 3 ? n : n - 1;
				const { result, pauses } = await drive(input, 60);
				runs++;
				const label = chosen.map((plan) => plan.join(",")).join(" | ");
				const ran = [...m.rows.values()].filter((row) => row.status === "ran").length;
				if (kind(result) === "endless") found.endless?.push(label);
				if (m.broke.length) found.broke?.push(`${label} => ${m.broke[0]}`);
				if (kind(result) !== "endless" && (kind(result) === "completed") !== ran >= quorum)
					found.rule?.push(`${label} => ${kind(result)} with ${ran} of ${quorum}`);
				if (pauses.some((pause) => pause.until <= pause.at)) found.pastPause?.push(label);
				if (pauses.some((pause) => pause.until > pause.firstLimit + DAY)) found.latePause?.push(label);
				// Past its 24 hours a reviewer is asked once more at most.
				if (Object.values(m.lateAsks).some((asks) => asks > 1)) found.lateAsks?.push(label);
				let at = 0;
				while (at < n && (index[at] = (index[at] ?? 0) + 1) === plans.length) index[at++] = 0;
				done = at === n;
			}
		}
		expect(runs).toBe(31_375);
		expect(found).toEqual({ endless: [], broke: [], rule: [], pastPause: [], latePause: [], lateAsks: [] });
	}, 600_000);
});

describe("the review round's lives and clocks", () => {
	it("fails at 24 hours when every reviewer stays limited an hour at a time", async () => {
		const input = init("LLL");
		for (const id of "ABC") m.plan[id] = [3600];
		const { result, hours } = await drive(input);
		expect(kind(result)).toBe("failed");
		expect(hours).toBe(24);
	});

	it("asks a reviewer whose own limit ended a day before, when the step wakes 25 hours late", async () => {
		const input = init("RL");
		m.plan.B = [600, "R"];
		await once(input);
		vi.setSystemTime(t0 + 25 * HOUR);
		expect(kind(await once(input))).toBe("completed");
		expect(trace()).toEqual(["A@0s", "B@0s", "B@90000s"]);
	});

	it("returns a round that already counts without asking anyone, whatever the clocks say", async () => {
		const input = init("RRL");
		m.plan.C = [259200];
		expect(kind(await once(input))).toBe("completed");
		vi.setSystemTime(t0 + 25 * HOUR);
		expect(kind(await once(input))).toBe("completed");
		expect(trace()).toEqual(["A@0s", "B@0s", "C@0s"]);
	});

	it("re-runs a failed reviewer once in a life, across a pause and the resume", async () => {
		const input = init("FFL");
		m.plan.A = ["F", "R"];
		m.plan.B = ["F"];
		m.plan.C = [600, "F", "R"];
		const { result } = await drive(input);
		expect(kind(result)).toBe("completed");
		expect(count("B")).toBe(2);
		expect(m.broke).toEqual([]);
	});

	it("ends a reviewer that fails and is limited in turn, by 24 hours from its first limit", async () => {
		const input = init("L");
		m.plan.A = (index) => (index % 2 === 0 ? 600 : "F");
		const { result, hours } = await drive(input, 300);
		expect(kind(result)).toBe("failed");
		expect(hours).toBeLessThanOrEqual(24);
	});

	it("keeps the first limit through an error in between: an hourly limit and one error at 23 hours ends at 24", async () => {
		const input = init("RL");
		m.plan.B = (index) => (index === 23 ? "F" : 3600);
		const { result, hours } = await drive(input, 100);
		expect(kind(result)).toBe("failed");
		expect(hours).toBe(24);
		expect((result as { failed: string }).failed).toBe(
			"reviewer B (B) still at the provider limit after 24 hours of waiting, since 2026-02-01T08:00:00.000Z, and the round can't count without it.",
		);
	});

	it("never pauses past 24 hours from the first limit, with failures and long limits in between", async () => {
		const input = init("LLL");
		m.plan.A = [259200];
		m.plan.B = [36000, "F", 259200];
		m.plan.C = [36000, "F", 259200];
		const { result, pauses } = await drive(input);
		expect(kind(result)).toBe("failed");
		expect(Math.max(...pauses.map((pause) => pause.until))).toBeLessThanOrEqual(t0 + DAY);
	});

	it("asks the limited reviewer again at once when another's answer outlasted its limit", async () => {
		const input = init("RL");
		m.plan.B = [1, "R"];
		m.plan.A = async (): Promise<Step> => {
			// A answers 30 seconds later, after B's 429 has landed.
			await new Promise((resolve) => setTimeout(resolve, 40));
			vi.setSystemTime(Date.now() + 30_000);
			return "R";
		};
		expect(kind(await once(input))).toBe("completed");
		expect(count("B")).toBe(2);
	});

	it("lets a retry of the run that failed on the limit pass: the retry asks the reviewer once more at once", async () => {
		const input = init("RL");
		m.plan.B = [600];
		const { result } = await drive(input);
		expect((result as { failed: string }).failed).toMatch(
			/^reviewer B \(B\) still at the provider limit after 24 hours of waiting/,
		);
		const asked = count("B");
		m.plan.B = ["R"];
		delete m.lim.B;
		vi.setSystemTime(t0 + 25 * HOUR);
		expect(kind(await once(input))).toBe("completed");
		expect(count("B") - asked).toBe(1);
		expect(m.rows.get("B")?.status).toBe("ran");
	});

	it("lets a retry pass days later too, and starts the 24 hours again for a reviewer still limited", async () => {
		const input = init("RL");
		m.plan.B = [600];
		await drive(input);
		vi.setSystemTime(t0 + 97 * HOUR);
		delete m.lim.B;
		const retried = await once(input);
		// Limited again: a new life, waiting from now.
		expect(kind(retried)).toBe("paused");
		expect(m.rows.get("B")?.limitedSince).toEqual(new Date(t0 + 97 * HOUR));
	});

	it("asks a failed reviewer again on a retry of the failed run, but not the one that answered", async () => {
		const input = init("RF");
		expect(kind(await once(input))).toBe("failed");
		expect(count("B")).toBe(2);
		m.plan.B = ["R"];
		expect(kind(await once(input))).toBe("completed");
		expect([count("A"), count("B")]).toEqual([1, 3]);
	});
});
