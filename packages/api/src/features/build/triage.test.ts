import type { StepContext, StepResult } from "../runs/procedure";
import type { FitOutput } from "./fit";
import type { MechanicalOutput } from "./mechanical";
import type { ReviewerResult, ReviewOutput } from "./reviews";
import type { TriageOutput } from "./triage";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { reviewerLetter } from "@reactive-resume/ai/build-models";
import { aiLimitsSchema } from "@reactive-resume/schema/career";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { checker, checkerReply, fixture, unsupported } from "../../test-build";
import { StepFailed } from "../runs/procedure";
import { checkReviewedBullets, hasRelocatedBullet, UNSEEN } from "./visible-bullets";

const writer = vi.hoisted(() => ({
	next: [] as (() => unknown)[],
	prompts: [] as unknown[],
	models: [] as string[],
}));
/** The round's saved answers, as the triage step reads them from `career_build_review`. */
const saved = vi.hoisted(() => ({
	rows: [] as { letter: string; answer: string; model?: string; answeredModel?: string | null }[],
	reads: 0,
}));

vi.mock("../ai-providers/service", () => ({
	aiProvidersService: {
		getRunnableById: vi.fn(async ({ id }: { id: string }) => ({
			id,
			label: `Connection ${id}`,
			provider: "openai",
			model: `model-${id}`,
			apiKey: "test-key",
			baseURL: "",
			reasoning: null,
			contextTokens: null,
		})),
	},
}));
vi.mock("../career/service", () => ({ careerService: { aiLimits: vi.fn(async () => aiLimitsSchema.parse({})) } }));
// No test calls a provider: the writer is a mock model that answers what the test queued.
vi.mock("../ai/service", () => ({
	getModel: vi.fn(
		(input: { model: string }) =>
			new MockLanguageModelV4({
				modelId: input.model,
				doGenerate: async (options) => {
					const check = checkerReply(input.model, options.prompt);
					if (check) return check as never;
					writer.prompts.push(options.prompt);
					writer.models.push(input.model);
					const next = writer.next.shift();
					if (!next) throw new Error("The writer was asked more times than the test allows.");
					return next() as never;
				},
			}),
	),
}));
// Real copy verification runs in the database suite.
vi.mock("./reviewed-copy", () => ({
	verifyReviewedCopy: vi.fn(),
	// Another PDF than the round read, unless a test says otherwise: triage then gets the text only.
	renderCopy: vi.fn(async () => ({ sha256: "0".repeat(64), pdf: new Uint8Array() })),
	PDF_CHANGED: "Changed",
}));
vi.mock("../resume/page-images", () => ({
	rasterizePages: vi.fn(async () => [new Uint8Array([1]), new Uint8Array([2])]),
}));
vi.mock("@reactive-resume/db/client", () => ({
	db: {
		select: () => ({
			from: () => ({
				where: async () => {
					saved.reads++;
					return saved.rows;
				},
			}),
		}),
	},
}));

const { renderCopy } = await import("./reviewed-copy");
const { rasterizePages } = await import("../resume/page-images");
const { triage, fitTriage, mechanicalTriage, reviewSecond, sortEdits, modelsRaising, STRETCH, TITLE_IN_BULLET } =
	await import("./triage");

const answer = (value: unknown) => () => ({
	content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
	finishReason: { unified: "stop", raw: "stop" },
	usage: {
		inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
		outputTokens: { total: 5, text: 5, reasoning: 0 },
	},
	warnings: [],
});
const asked = () =>
	writer.prompts.map((prompt) => {
		const messages = prompt as { role: string; content: string | { type: string; text: string }[] }[];
		const user = messages.find((message) => message.role === "user");
		const system = messages.find((message) => message.role === "system")?.content as string;
		const text = Array.isArray(user?.content) ? (user.content[0]?.text ?? "null") : "null";
		return { system, message: JSON.parse(text) as Record<string, unknown> };
	});

const reviewer = (letter: string, model: string, values: Partial<ReviewerResult> = {}): ReviewerResult => ({
	letter,
	connection: { id: `c-${letter}`, label: `Connection ${letter}`, model },
	model,
	answeredModel: model,
	independent: true,
	sameModelAs: null,
	status: "ran",
	fit: 70,
	verdict: "yes",
	reason: null,
	...values,
});
const round = (reviewers: ReviewerResult[]): ReviewOutput => ({
	round: 1,
	reviewOnly: false,
	visibleBulletIds: build.draft.experience.flatMap((item) => item.bullets.map((bullet) => bullet.id)),
	sha256: "a".repeat(64),
	quorum: reviewers.length,
	independent: true,
	reviewers,
});

const build = fixture(3);
const target = build.long[0];
const typo = build.original[0];
const fit = {
	metadata: build.base.metadata,
	draft: build.draft,
	pageText: [build.draft.experience.flatMap((item) => item.bullets.map((b) => b.text)).join("\n"), "Made-up page two."],
	operationIds: ["op-draft"],
	sha256: "a".repeat(64),
} as unknown as FitOutput;

it.each(["role", "item", "section"])("requires both ends of a saved move between lists (%s)", (place) => {
	const candidate = structuredClone(build.base);
	const draft = structuredClone(fit.draft);
	const item = draft.experience[0];
	const job = candidate.sections.experience.items[0];
	const bullet = item?.bullets.pop();
	if (!item || !job || !bullet) throw new Error("Missing fixture");
	if (place === "role") {
		job.roles = [{ id: "nested", position: "Engineer", period: "", description: "" }];
		item.roles = [{ id: "nested", bullets: [bullet] }];
	} else if (place === "item") {
		candidate.sections.experience.items.push({ ...job, id: "other" });
		draft.experience.push({ id: "other", bullets: [bullet], roles: [] });
	} else {
		// Item ids alone cannot distinguish two sections.
		const project = candidate.sections.projects.items[0];
		if (!project) throw new Error("Missing project");
		candidate.sections.projects.items.push({ ...project, id: item.id });
		draft.projects.push({ id: item.id, bullets: [bullet] });
	}
	const moved = { ...fit, draft, candidate, sha256: "b".repeat(64) };
	const seen = [bullet.id];
	expect(hasRelocatedBullet(fit.draft, draft)).toBe(true);
	expect(() => checkReviewedBullets(fit, moved, [], seen, [])).toThrow(UNSEEN);
	expect(() => checkReviewedBullets(fit, moved, [], [], seen)).toThrow(UNSEEN);
	expect(() => checkReviewedBullets(fit, moved, [], seen, seen)).not.toThrow();
});

const context = (
	review: ReviewOutput,
	values: { stretch?: boolean; rules?: unknown; fit?: FitOutput } = {},
): StepContext => ({
	run: { id: "run-1", userId: "user-1", applicationId: "app-1" },
	inputs: {
		setup: values.rules ? { ...build.setup, resumeRules: values.rules } : build.setup,
		draft: values.stretch ? { ...build.draftStep, classification: "stretch" } : build.draftStep,
		fit_editor: values.fit ?? fit,
		review_1: review,
	},
	input: null,
	signal: new AbortController().signal,
});
const run = async (review: ReviewOutput, values?: Parameters<typeof context>[1]) => {
	for (const row of saved.rows) {
		const reviewer = review.reviewers.find((entry) => entry.letter === row.letter);
		if (reviewer && !row.model) {
			row.model = reviewer.model;
			row.answeredModel = reviewer.answeredModel;
		}
	}
	return ((await triage(context(review, values))) as { output: TriageOutput }).output;
};

const finding = (id: string, letters: string[], kind = "shared") => ({
	id,
	finding: `Made-up finding ${id}.`,
	letters,
	kind,
	done: "fixed",
	why: "Made-up reason.",
});
const rewrite = (findingId: string, bullet = target, text = `${target?.text} Shipped on time.`) => ({
	finding: findingId,
	bulletId: bullet?.id,
	text,
	factIds: bullet?.factIds,
	change: `Rewrote ${bullet?.id} for ${findingId}.`,
});
const bulletText = (draft: TriageOutput["draft"], id: string | undefined) =>
	draft.experience.flatMap((item) => item.bullets).find((bullet) => bullet.id === id)?.text;

beforeEach(() => {
	checker.next = [];
	checker.asked = [];
	writer.next = [];
	writer.prompts = [];
	saved.rows = [
		{ letter: "A", answer: "Made-up review A.\n\nFIT: 70%\nINTERVIEW: yes" },
		{ letter: "B", answer: "Made-up review B.\n\nFIT: 70%\nINTERVIEW: yes" },
	];
	saved.reads = 0;
});

describe("the triage step", () => {
	it("applies an edit for a finding two reviewers on different models raised, and says it fixed it", async () => {
		writer.next = [answer({ findings: [finding("f1", ["A", "B"])], edits: [rewrite("f1")] })];

		const output = await run(round([reviewer("A", "model-a"), reviewer("B", "model-b")]));

		expect(output.changed).toBe(true);
		expect(bulletText(output.draft, target?.id)).toBe(`${target?.text} Shipped on time.`);
		expect(output.edits.map((edit) => edit.change)).toEqual([`Rewrote ${target?.id} for f1.`]);
		expect(output.findings[0]).toMatchObject({ id: "f1", done: "fixed" });
		expect(output.dropped).toEqual([]);
	});

	it("sends every answer that ran between data markers with its letter and model, the scores, the pages, the posting, the draft, the facts and the rules' notes", async () => {
		saved.rows.push({ letter: "C", answer: "Should not be sent." });
		writer.next = [answer({ findings: [], edits: [] })];
		const rules = resumeRulesSchema.parse({
			lastPageFill: 0.75,
			notes: ["Made-up note: drop findings about the 2001 gap."],
		});

		await run(
			round([
				reviewer("A", "model-a", { answeredModel: "vendor/model-a-2" }),
				reviewer("B", "model-b", { fit: 55, verdict: "maybe" }),
				reviewer("C", "model-c", { status: "failed", reason: "no fit or verdict", answeredModel: null }),
			]),
			{ rules },
		);

		const [{ system, message }] = asked() as [{ system: string; message: Record<string, unknown> }];
		expect(system).toContain("You triage the reviews in a resume build.");
		expect(message.reviews).toEqual([
			{
				letter: "A",
				model: "vendor/model-a-2",
				answer: "<<<REVIEW_START>>>\nMade-up review A.\n\nFIT: 70%\nINTERVIEW: yes\n<<<REVIEW_END>>>",
			},
			{
				letter: "B",
				model: "model-b",
				answer: "<<<REVIEW_START>>>\nMade-up review B.\n\nFIT: 70%\nINTERVIEW: yes\n<<<REVIEW_END>>>",
			},
		]);
		expect(message.scores).toEqual([
			{ letter: "A", model: "vendor/model-a-2", fit: 70, interview: "yes" },
			{ letter: "B", model: "model-b", fit: 55, interview: "maybe" },
			{ letter: "C", model: "model-c", noReview: "failed", why: "no fit or verdict" },
		]);
		expect(message.pages).toBe(`=== Page 1 of 2 ===\n${fit.pageText[0]}\n\n=== Page 2 of 2 ===\nMade-up page two.`);
		expect(message.images).toBe(false);
		expect(message.posting).toMatchObject({ title: "Gameplay Engineer", company: "Fictional Arcade" });
		expect(JSON.stringify(message.draft)).toContain(target?.text ?? "missing");
		expect((message.facts as { id: string }[]).map((fact) => fact.id)).toContain(target?.factIds[0]);
		expect(message.rules).toMatchObject({ notes: ["Made-up note: drop findings about the 2001 gap."] });
	});

	describe("the page images", () => {
		const files = () =>
			writer.prompts.map((prompt) => {
				const user = (prompt as { role: string; content: { type: string }[] }[]).find(({ role }) => role === "user");
				return user?.content.slice(1).map((part) => part.type);
			});
		const review = () => round([reviewer("A", "model-a"), reviewer("B", "model-b")]);
		const nothing = answer({ findings: [], edits: [] });
		const renders = (sha256 = fit.sha256) =>
			vi.mocked(renderCopy).mockResolvedValueOnce({ sha256, pdf: new Uint8Array([9]) } as never);

		it("follow the message when the draft still renders to the PDF the round read", async () => {
			renders();
			writer.next = [nothing];
			const output = await run(review());
			expect(vi.mocked(rasterizePages).mock.lastCall?.[0]).toEqual(new Uint8Array([9]));
			expect(files()).toEqual([["file", "file"]]);
			expect(asked()[0]?.message.images).toBe(true);
			expect(output.seenImages).toBe(true);
		});

		it("are left out when the connection refuses them, and triage goes on", async () => {
			renders();
			writer.next = [
				() => {
					throw new APICallError({
						message: "Made-up refusal.",
						url: "https://provider.example.test",
						requestBodyValues: {},
						statusCode: 415,
					});
				},
				nothing,
			];
			const output = await run(review());
			expect(files()).toEqual([["file", "file"], []]);
			expect(asked().map(({ message }) => message.images)).toEqual([true, false]);
			expect(output.seenImages).toBe(false);
		});

		it.each([
			["the draft renders to another PDF", () => renders("b".repeat(64))],
			["it can't be rendered", () => vi.mocked(renderCopy).mockRejectedValueOnce(new Error("Made-up render error."))],
			[
				"its pages can't be drawn",
				() => {
					renders();
					vi.mocked(rasterizePages).mockRejectedValueOnce(new Error("Made-up drawing error."));
				},
			],
		])("aren't sent when %s, and triage goes on", async (_name, given) => {
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			given();
			writer.next = [nothing];
			const output = await run(review());
			expect(files()).toEqual([[]]);
			expect(asked()[0]?.message.images).toBe(false);
			expect(output).not.toHaveProperty("seenImages");
			log.mockRestore();
		});
	});

	it("stops before calling the writer if a review is missing or for another PDF", async () => {
		const review = round([reviewer("A", "model-a"), reviewer("B", "model-b")]);
		await expect(run({ ...review, sha256: "b".repeat(64) })).rejects.toThrow("reviews of the fitted PDF");
		saved.rows.pop();
		await expect(run(review)).rejects.toThrow("missing reviewer B's answer");
		expect(writer.prompts).toEqual([]);
	});

	it.each(["section", "sidebar", "role", "page", "missing evidence"])(
		"drops an invisible experience edit hidden by the %s",
		async (mode) => {
			if (!target) throw new Error("Missing fixture bullet");
			const review = round([reviewer("A", "model-a")]);
			if (mode === "missing evidence") delete review.visibleBulletIds;
			const test = context(review);
			saved.rows = [{ letter: "A", model: "model-a", answer: "Scored." }];
			const setup = structuredClone(build.setup);
			const draft = structuredClone(build.draft);
			const item = draft.experience[0];
			const base = setup.base.sections.experience.items[0];
			if (!base || !item) throw new Error("Missing job");
			if (mode === "section") setup.base.sections.experience.hidden = true;
			if (mode === "sidebar")
				setup.base.metadata.layout.pages = [{ fullWidth: true, main: ["summary"], sidebar: ["experience"] }];
			if (mode === "role") {
				item.bullets = item.bullets.filter((b) => b.id !== target.id);
				item.roles = [{ id: "empty-role", bullets: [target] }];
				base.roles = [{ id: "empty-role", position: "", period: "", description: "" }];
			}
			test.inputs = {
				...test.inputs,
				setup,
				fit_editor: {
					...fit,
					draft,
					metadata: setup.base.metadata,
					pageText: [mode === "page" ? "No bullet" : target.text],
				},
			};
			writer.next = [answer({ findings: [finding("f1", [], "rule-break")], edits: [rewrite("f1")] })];
			expect(await triage(test)).toMatchObject({
				output: { changed: false, findings: [{ done: "no-edit" }], edits: [] },
			});
		},
	);

	it("drops an edit for a finding one reviewer raised when the round had more models, and the finding says why", async () => {
		writer.next = [answer({ findings: [finding("f1", ["A"], "one-reviewer")], edits: [rewrite("f1")] })];

		const output = await run(round([reviewer("A", "model-a"), reviewer("B", "model-b")]));

		expect(output.changed).toBe(false);
		expect(output.draft).toEqual(build.draft);
		expect(output.edits).toEqual([]);
		expect(output.dropped).toEqual([
			expect.objectContaining({ finding: "f1", reason: "raised on one model only, and not a rule break" }),
		]);
		expect(output.findings[0]).toMatchObject({
			done: "one-reviewer",
			why: "No edit: raised on one model only, and not a rule break.",
		});
	});

	it("counts one model once: two reviewer rows on the same model don't make a finding shared, whatever the reply calls it", async () => {
		writer.next = [answer({ findings: [finding("f1", ["A", "B"])], edits: [rewrite("f1")] })];

		const output = await run(round([reviewer("A", "model-a"), reviewer("B", "vendor/MODEL-A")]));

		expect(output.changed).toBe(false);
		expect(output.dropped).toEqual([
			expect.objectContaining({ finding: "f1", reason: "one reviewer's model in the round, and not a rule break" }),
		]);
	});

	it("with one reviewer, drops an edit for its finding and keeps an edit for a typo flagged as a rule break", async () => {
		// The page has a typo the one reviewer never mentioned; triage flags it as a rule break.
		const fixed = typo?.text ?? "";
		const typoed = structuredClone(build.draft);
		const onPage = typoed.experience[0]?.bullets.find((bullet) => bullet.id === typo?.id);
		if (!onPage) throw new Error("The fixture changed");
		onPage.text = fixed.replace("programmer", "programer");
		writer.next = [
			answer({
				findings: [finding("f1", ["A"], "one-reviewer"), finding("f2", [], "rule-break")],
				edits: [rewrite("f1"), rewrite("f2", typo, fixed)],
			}),
		];

		const output = await run(round([reviewer("A", "model-a")]), {
			fit: { ...fit, draft: typoed, pageText: [onPage.text] },
		});

		expect(onPage.text).not.toBe(fixed);
		expect(output.changed).toBe(true);
		expect(bulletText(output.draft, typo?.id)).toBe(fixed);
		expect(bulletText(output.draft, target?.id)).toBe(target?.text);
		expect(output.edits.map((edit) => edit.finding)).toEqual(["f2"]);
		expect(output.dropped).toEqual([
			expect.objectContaining({ finding: "f1", reason: "one reviewer's model in the round, and not a rule break" }),
		]);
	});

	it("fails the run with the rule when a kept edit makes a rejected claim, and keeps nothing of it", async () => {
		const rules = resumeRulesSchema.parse({
			lastPageFill: 0.75,
			rejectedClaims: [{ match: "game director", why: "never held the title", instead: "gameplay lead" }],
		});
		writer.next = [
			answer({
				findings: [finding("f1", ["A", "B"])],
				edits: [rewrite("f1", target, `${target?.text} Served as game director.`)],
			}),
		];

		const failure = run(round([reviewer("A", "model-a"), reviewer("B", "model-b")]), { rules });

		await expect(failure).rejects.toBeInstanceOf(StepFailed);
		await expect(failure).rejects.toThrow(/^Triage broke a rule: The user rejected the claim "game director"/);
	});

	it("fails the run when an edit isn't one whole bullet, or drops a fact its bullet stated", async () => {
		const reviewers = round([reviewer("A", "model-a"), reviewer("B", "model-b")]);
		writer.next = [
			answer({ findings: [finding("f1", ["A", "B"])], edits: [{ ...rewrite("f1"), headline: "Game Director" }] }),
		];
		await expect(run(reviewers)).rejects.toThrow(/^Triage broke a rule: An edit replaces one whole bullet/);

		writer.next = [answer({ findings: [finding("f1", ["A", "B"])], edits: [{ ...rewrite("f1"), factIds: [] }] })];
		await expect(run(reviewers)).rejects.toThrow(/^Triage broke a rule: A rewrite keeps every fact of the bullet/);
	});

	it("drops an ambiguous edit in either finding order and still applies unrelated fixes", async () => {
		const typoReport = finding("f1", [], "rule-break");
		const suggestion = { ...finding("f1", ["A"], "one-reviewer"), done: "one-reviewer" };
		for (const pair of [
			[typoReport, suggestion],
			[suggestion, typoReport],
		]) {
			writer.next = [
				answer({
					findings: [...pair, finding("f2", [], "rule-break")],
					edits: [rewrite("f1"), rewrite("f2", typo, `${typo?.text} Shipped on time.`)],
				}),
			];
			const output = await run(round([reviewer("A", "model-a")]));
			expect(output.edits.map((edit) => edit.finding)).toEqual(["f2"]);
			expect(output.dropped[0]?.reason).toContain("more than one finding");
			expect(output.findings.filter((entry) => entry.done === "fixed").map((entry) => entry.id)).toEqual(["f2"]);
			expect(bulletText(output.draft, target?.id)).toBe(target?.text);
		}
	});

	it("preserves rejected findings even if the writer also sends an edit", async () => {
		for (const done of ["padding", "verified-wrong", "gap", "scanning-risk", "one-reviewer"]) {
			const rejected = { ...finding("f1", ["A", "B"]), done };
			writer.next = [answer({ findings: [rejected], edits: [rewrite("f1")] })];
			const output = await run(round([reviewer("A", "model-a"), reviewer("B", "model-b")]));
			expect(output.findings).toEqual([rejected]);
			expect(output.changed).toBe(false);
			expect(output.dropped).toHaveLength(1);
		}
	});

	it("does not report unchanged text as fixed or let it block a real change to the same bullet", async () => {
		writer.next = [
			answer({
				findings: [finding("f1", ["A", "B"]), finding("f2", ["A", "B"])],
				edits: [rewrite("f1", target, target?.text), rewrite("f2")],
			}),
		];
		const output = await run(round([reviewer("A", "model-a"), reviewer("B", "model-b")]));
		expect(output.edits.map((edit) => edit.finding)).toEqual(["f2"]);
		expect(output.findings.map((entry) => entry.done)).toEqual(["no-edit", "fixed"]);
		expect(output.changed).toBe(true);
	});

	it("drops redundant whitespace and keeps a real change to word spacing", async () => {
		const edits = [
			rewrite("extra", target, target?.text.replace("asset pipeline", "asset  pipeline")),
			rewrite("split", typo, typo?.text.replace("gameplay", "game play")),
		];
		writer.next = [answer({ findings: edits.map((edit) => finding(edit.finding, [], "rule-break")), edits })];
		const output = await run(round([reviewer("A", "one")]));
		expect(output.edits.map((edit) => edit.finding)).toEqual(["split"]);
	});

	it("ignores a citation-only change and leaves the draft untouched", async () => {
		if (!target || !typo) throw new Error("The fixture changed");
		const edit = { ...rewrite("f1", target, target.text), factIds: [...target.factIds, ...typo.factIds] };
		writer.next = [answer({ findings: [finding("f1", ["A", "B"])], edits: [edit] })];
		const output = await run(round([reviewer("A", "model-a"), reviewer("B", "model-b")]));
		expect(output).toMatchObject({ changed: false, edits: [], findings: [{ done: "no-edit" }] });
		expect(output.draft).toEqual(build.draft);
	});

	it("says a finding the reply calls fixed but sends no edit for was not edited", async () => {
		writer.next = [answer({ findings: [finding("f1", ["A", "B"])], edits: [] })];

		const output = await run(round([reviewer("A", "model-a"), reviewer("B", "model-b")]));

		expect(output.changed).toBe(false);
		expect(output.findings[0]).toMatchObject({ done: "no-edit", why: "No edit: the reply named none for it." });
	});

	it("keeps the first of two edits to one bullet and drops the second, instead of failing the run", async () => {
		writer.next = [
			answer({
				findings: [finding("f1", [], "rule-break"), finding("f2", ["A", "B"])],
				edits: [rewrite("f1"), rewrite("f2", target, `${target?.text} Shipped early.`)],
			}),
		];

		const output = await run(round([reviewer("A", "model-a"), reviewer("B", "model-b")]));

		expect(bulletText(output.draft, target?.id)).toBe(`${target?.text} Shipped on time.`);
		expect(output.edits.map((edit) => edit.finding)).toEqual(["f1"]);
		expect(output.dropped).toEqual([
			expect.objectContaining({ finding: "f2", reason: "another edit already rewrites this bullet" }),
		]);
		expect(output.findings.map((entry) => entry.done)).toEqual(["fixed", "no-edit"]);
	});

	it("drops an edit that names no finding of the reply", async () => {
		writer.next = [answer({ findings: [], edits: [rewrite("f9")] })];

		const output = await run(round([reviewer("A", "model-a"), reviewer("B", "model-b")]));

		expect(output.changed).toBe(false);
		expect(output.dropped).toEqual([
			expect.objectContaining({ finding: "f9", reason: "it names no finding of the reply" }),
		]);
	});

	it.each([{}, { error: "busy" }, { findings: [] }, { edits: [] }])("retries incomplete JSON %j", async (value) => {
		writer.next = [answer(value)];
		const failure = run(round([reviewer("A", "one")]));
		await expect(failure).rejects.toThrow(/^Triage's reply couldn't be read/);
		await expect(failure).rejects.not.toBeInstanceOf(StepFailed);
	});

	it.each([27, 100])("uses the last of %i letters to decide whether two models agree", async (count) => {
		const letters = Array.from({ length: count }, (_, i) => reviewerLetter(i));
		saved.rows = letters.map((letter) => ({ letter, answer: "A review" }));
		writer.next = [answer({ findings: [finding("f", letters)], edits: [rewrite("f")] })];
		const output = await run(round(letters.map((letter, i) => reviewer(letter, i === count - 1 ? "other" : "same"))));
		expect(output.edits).toHaveLength(1);
		expect(output.findings[0]?.letters).toEqual(letters);
	});

	it("uses the saved identities even when the review output has setup models", async () => {
		saved.rows = ["A", "B"].map((letter) => ({
			letter,
			answer: "A review",
			model: "same",
			answeredModel: "alias-" + letter,
		}));
		writer.next = [answer({ findings: [finding("f", ["A", "B"])], edits: [rewrite("f")] })];
		const output = await run(round([reviewer("A", "a"), reviewer("B", "b")]));
		expect(output.edits).toEqual([]);
		expect(asked()[0]?.message.reviews).toMatchObject([{ model: "alias-A" }, { model: "alias-B" }]);
	});

	it("refuses an empty rule break even with an otherwise valid rewrite", async () => {
		writer.next = [
			answer({
				findings: [{ ...finding("f", [], "rule-break"), finding: " ", why: undefined }],
				edits: [{ ...rewrite("f"), change: " " }],
			}),
		];
		await expect(run(round([reviewer("A", "a")]))).rejects.toThrow(/^Triage's reply couldn't be read/);
	});

	it("never clips off a duplicate at position 61 or an oversized decision input", async () => {
		const id = "x".repeat(100);
		const f = finding(id, ["A", "B"]);
		writer.next = [answer({ findings: [f], edits: Array(61).fill(rewrite(id)) })];
		await expect(run(round([reviewer("A", "a"), reviewer("B", "b")]))).rejects.toThrow(
			/^Triage's reply couldn't be read/,
		);
		for (const findings of [
			[f, ...Array.from({ length: 59 }, (_, i) => finding(String(i), [])), f],
			[{ ...f, id: id + "!" }],
			[{ ...f, letters: Array(101).fill("A") }],
		]) {
			writer.next = [answer({ findings, edits: [rewrite(id)] })];
			await expect(run(round([reviewer("A", "a"), reviewer("B", "b")]))).rejects.toThrow(
				/^Triage's reply couldn't be read/,
			);
		}
	});

	it("never shortens edit references, citations or replacement text to make an edit pass", () => {
		const id = "x".repeat(100);
		const f = { ...finding(id, []), kind: "rule-break", done: "fixed" } as const;
		const edit = rewrite(id);
		for (const extra of [
			{ finding: id + "!" },
			{ bulletId: id + "!" },
			{ factIds: [id + "!"] },
			{ factIds: Array(31).fill("x") },
			{ text: "a".repeat(1001) },
		]) {
			expect(sortEdits([f], [{ ...edit, ...extra }], []).kept).toEqual([]);
		}
	});

	it("asks again through the runner when the reply can't be read, without failing the run", async () => {
		writer.next = [answer("Not JSON at all.")];

		const failure = run(round([reviewer("A", "model-a")]));

		await expect(failure).rejects.toThrow(/^Triage's reply couldn't be read\./);
		await expect(failure).rejects.not.toBeInstanceOf(StepFailed);
	});
});

describe("the triage step's AI-writing pass", () => {
	const reviewers = round([reviewer("A", "model-a"), reviewer("B", "model-b")]);
	const stock = `${target?.text} Shipped with a robust queue.`;
	const plain = `${target?.text} Shipped with a steady queue.`;
	const edits = [rewrite("f1", target, stock), rewrite("f2", typo, `${typo?.text} Shipped on time.`)];
	const triaged = () => answer({ findings: [finding("f1", ["A", "B"]), finding("f2", ["A", "B"])], edits });
	const fix = (text: string | undefined) => answer({ texts: [{ id: target?.id, text, left: "" }] });

	it("writes the fix into the draft and the saved edit", async () => {
		writer.next = [triaged(), fix(plain)];
		const output = await run(reviewers);
		expect(writer.prompts).toHaveLength(2);
		expect(bulletText(output.draft, target?.id)).toBe(plain);
		expect(output.edits).toEqual([{ ...edits[0], text: plain }, edits[1]]);
		expect(output.operationIds).toHaveLength(2);
		expect(output.writing).toMatchObject({
			error: null,
			texts: [{ flagged: true, changed: true }, { flagged: false }],
		});
	});

	it("reads only the edits it applies", async () => {
		writer.next = [answer({ findings: [finding("f1", ["A"], "one-reviewer")], edits: [edits[0]] })];
		const output = await run(reviewers);
		expect(writer.prompts).toHaveLength(1);
		expect(output.dropped).toHaveLength(1);
		expect(output).not.toHaveProperty("writing");
	});

	it.each([
		["the gate refuses it after the fixes", () => fix(`**${plain}**`), "the claim gate refused the step's fixes"],
		["the fix puts the old bullet back", () => fix(target?.text), "the fix undid the edit"],
	])("keeps triage's own edit when %s", async (_name, next, refusal) => {
		writer.next = [triaged(), next()];
		const output = await run(reviewers);
		expect(bulletText(output.draft, target?.id)).toBe(stock);
		expect(output.edits).toEqual(edits);
		expect(output.findings.map((entry) => entry.done)).toEqual(["fixed", "fixed"]);
		expect(output.writing?.texts[0]?.refusal).toContain(refusal);
	});

	it("keeps triage's edits when the pass can't run", async () => {
		writer.next = [triaged(), answer("Not JSON.")];
		const output = await run(reviewers);
		expect(output.edits).toEqual(edits);
		expect(output.writing?.error).toBe("the writer's reply couldn't be read");
	});
});

describe("the steps after triage", () => {
	const after = (triaged: unknown): StepContext => ({
		run: { id: "run-1", userId: "user-1", applicationId: "app-1" },
		inputs: {
			setup: build.setup,
			draft: build.draftStep,
			fit_editor: fit,
			mechanical_editor: { gaps: ["made-up"], lexicalMisses: [] } as unknown as MechanicalOutput,
			review_1: round([reviewer("A", "model-a")]),
			triage_1: triaged,
			fit_triage: fit,
		},
		input: null,
		signal: new AbortController().signal,
	});
	const outputOf = async (result: Promise<StepResult>) => ((await result) as { output: unknown }).output;

	it("skip every step after round 1 for a stretch, with no model call and no read", async () => {
		const skipped = await outputOf(triage(context(round([reviewer("A", "model-a")]), { stretch: true })));
		expect(skipped).toEqual({ skipped: STRETCH });
		expect(STRETCH).toBe("stretch: one review round");
		for (const step of [fitTriage, mechanicalTriage, reviewSecond])
			expect(await outputOf(step(after(skipped)))).toEqual({ skipped: "stretch: one review round" });
		expect(writer.prompts).toEqual([]);
		expect(saved.reads).toBe(0);
	});

	it("asks the writer the run was switched to first at triage and its fit, then the one it started with", async () => {
		const limited = () => {
			throw new APICallError({
				message: "Status 429",
				url: "https://provider.example.test/v1/chat",
				requestBodyValues: {},
				statusCode: 429,
				responseHeaders: { "retry-after": "60" },
				isRetryable: false,
			});
		};
		const { setup, draftStep, draft, base } = fixture(6);
		const fitting = after({ round: 1, changed: true, draft, operationIds: [] });
		fitting.inputs = {
			...fitting.inputs,
			setup,
			draft: draftStep,
			fit_editor: { ...fit, draft: build.draft, metadata: base.metadata },
		};
		const reading = context(round([reviewer("A", "model-a"), reviewer("B", "model-b")]));
		const chosen = { id: "c", label: "Connection c", model: "model-c" };
		for (const [step, given] of [
			[triage, reading],
			[fitTriage, fitting],
		] as const)
			for (const modelOverrides of [{ writer: chosen }, null]) {
				writer.models = [];
				writer.next = [limited, limited];
				expect(await step({ ...given, run: { ...given.run, modelOverrides } })).toEqual({
					pause: expect.objectContaining({ kind: "provider-limit" }),
				});
				expect(writer.models).toEqual(modelOverrides ? ["model-c", "model-w"] : ["model-w"]);
			}
	}, 60_000);

	it("fits triage's draft with the moves that pass, refusing the one that takes a skill's number away", async () => {
		const { setup, draftStep, draft, base, long } = fixture(6);
		setup.facts = setup.facts.map((fact) =>
			fact.id === long[3]?.factIds[0] ? { ...fact, text: `${fact.text} In Unreal Engine 5.3.` } : fact,
		);
		draft.skills.push({ name: "Unreal Engine 5.3", keywords: [] });
		writer.next = [
			answer({ moves: [{ remove: long[3]?.id }, { remove: long[4]?.id }, { remove: long[5]?.id }] }),
			answer({ moves: [{ remove: long[2]?.id }] }),
		];
		const triaged = { round: 1, changed: true, draft, operationIds: [] };
		const step = after(triaged);
		step.inputs = {
			...step.inputs,
			setup,
			draft: draftStep,
			fit_editor: { ...fit, draft: build.draft, metadata: base.metadata },
		};

		const fitted = (await outputOf(fitTriage(step))) as FitOutput;

		expect(asked()[1]?.message.refusal).toEqual([
			expect.objectContaining({ rule: expect.stringContaining(`Keep "${long[3]?.id}".`), text: "Unreal Engine 5.3" }),
		]);
		expect(fitted.moves).toEqual([{ remove: long[4]?.id }, { remove: long[5]?.id }, { remove: long[2]?.id }]);
		expect(JSON.stringify(fitted.candidate)).toContain(long[3]?.text);
	}, 60_000);

	it("check the staged fit when triage changed the draft", async () => {
		const triaged = { round: 1, changed: true, draft: build.draft, operationIds: [] };
		const { mechanicalChecks } = await import("./mechanical");
		const checked = await outputOf(mechanicalTriage(after(triaged)));
		expect(checked).toEqual(mechanicalChecks(build.setup, fit));
		expect(checked).not.toEqual({ gaps: ["made-up"], lexicalMisses: [] });
	});

	it("hand on the earlier fit and checks and skip round 2 when triage changed nothing", async () => {
		const triaged = { round: 1, changed: false, draft: build.draft, operationIds: [] };
		expect(await outputOf(fitTriage(after(triaged)))).toBe(fit);
		expect(await outputOf(mechanicalTriage(after(triaged)))).toEqual({ gaps: ["made-up"], lexicalMisses: [] });
		expect(await outputOf(reviewSecond(after(triaged)))).toEqual({ skipped: "round 1's triage changed nothing" });
		expect(writer.prompts).toEqual([]);
	});
});

describe("the triage step's support check", () => {
	const review = () => round([reviewer("A", "model-a"), reviewer("B", "model-b")]);
	const other = build.long[1];

	it("moves an unsupported edit to the dropped ones, its finding reads as not edited, and the others stay", async () => {
		checker.next = [unsupported({ [target?.id ?? ""]: "No fact says when it shipped." })];
		writer.next = [
			answer({
				findings: [finding("f1", ["A", "B"]), finding("f2", ["A", "B"])],
				edits: [rewrite("f1"), rewrite("f2", other, `${other?.text} Shipped on time.`)],
			}),
		];
		const output = await run(review());
		expect(checker.asked[0]?.message.sentences.map((sentence) => sentence.id)).toEqual([target?.id, other?.id]);
		expect(checker.asked[0]?.message.facts.map((fact) => fact.id)).toEqual([target?.factIds[0], other?.factIds[0]]);
		expect(bulletText(output.draft, target?.id)).toBe(target?.text);
		expect(bulletText(output.draft, other?.id)).toBe(`${other?.text} Shipped on time.`);
		expect(output.edits.map((edit) => edit.finding)).toEqual(["f2"]);
		expect(output.dropped).toEqual([
			{ ...rewrite("f1"), reason: "its facts don't support it: No fact says when it shipped" },
		]);
		expect(output.findings).toMatchObject([
			{ id: "f1", done: "no-edit", why: "No edit: its facts don't support it: No fact says when it shipped." },
			{ id: "f2", done: "fixed" },
		]);
		expect(output.changed).toBe(true);
		expect(output.support).toMatchObject({ checked: 2, dropped: [{ why: "No fact says when it shipped" }] });
		expect(output.operationIds).toHaveLength(1);
	});

	it("changes nothing when every edit is unsupported, so round 2 is skipped", async () => {
		checker.next = [unsupported({ [target?.id ?? ""]: "No" })];
		writer.next = [answer({ findings: [finding("f1", ["A", "B"])], edits: [rewrite("f1")] })];
		const output = await run(review());
		expect(output).toMatchObject({ changed: false, edits: [], draft: build.draft });
	});

	it("drops every edit when the gate refuses the ones left", async () => {
		const words = (text = "") => text.split(/\s+/).length;
		const [first, second] = build.draft.projects.flatMap((item) => item.bullets);
		const printed = build.base.sections.projects.items.reduce(
			(sum, item) => sum + words(`${item.name} ${item.period}`),
			build.draft.projects.flatMap((item) => item.bullets).reduce((sum, item) => sum + words(item.text), 0),
		);
		const rules = resumeRulesSchema.parse({ lastPageFill: 0.75, wordCaps: [{ section: "projects", words: printed }] });
		const seen = {
			...fit,
			pageText: [build.draft.projects.flatMap((item) => item.bullets.map((bullet) => bullet.text)).join("\n")],
		};
		const ids = build.draft.projects.flatMap((item) => item.bullets.map((bullet) => bullet.id));
		checker.next = [unsupported({ [first?.id ?? ""]: "No" })];
		writer.next = [
			answer({
				findings: [finding("f1", ["A", "B"]), finding("f2", ["A", "B"])],
				edits: [
					rewrite("f1", first, "Made it."),
					rewrite("f2", second, `${second?.text} It was a made-up project of a made-up team.`),
				],
			}),
		];
		const output = await run({ ...review(), visibleBulletIds: ids }, { rules, fit: seen });
		expect(output).toMatchObject({ changed: false, edits: [], draft: build.draft });
		expect(output.dropped.map((edit) => [edit.finding, edit.reason])).toEqual([
			["f1", "its facts don't support it: No"],
			["f2", expect.stringMatching(/^the claim gate refused .*: projects has \d+ words; its limit is \d+$/)],
		]);
		expect(output.findings.map((row) => row.done)).toEqual(["no-edit", "no-edit"]);
		expect(output.support).toMatchObject({
			checked: 2,
			dropped: [{ text: "Made it.", why: "No" }, { why: expect.stringMatching(/^the claim gate refused/) }],
		});
	});

	it("keeps the edits when the check can't run, and asks no one when there is none", async () => {
		checker.next = [() => "?", () => "?"];
		writer.next = [
			answer({ findings: [finding("f1", ["A", "B"])], edits: [rewrite("f1")] }),
			answer({ findings: [], edits: [] }),
		];
		const kept = await run(review());
		expect(kept).toMatchObject({
			changed: true,
			support: { unchecked: 1, error: "the checker's reply couldn't be read" },
		});
		expect(await run(review())).not.toHaveProperty("support");
		expect(checker.asked).toHaveLength(2);
	});
});

describe("modelsRaising and sortEdits", () => {
	const reviewers = [
		reviewer("A", "model-a"),
		reviewer("B", "other/model-a"),
		reviewer("C", "model-c", { answeredModel: "model-a" }),
		reviewer("D", "model-d"),
		reviewer("E", "model-e", { status: "failed", answeredModel: null }),
	];

	it("count a model once across connections and the model a reviewer answered as, and only reviewers that ran", () => {
		expect(modelsRaising(["A", "B", "C"], reviewers)).toBe(1);
		expect(modelsRaising(["A", "D"], reviewers)).toBe(2);
		expect(modelsRaising(["A", "E"], reviewers)).toBe(1);
		expect(modelsRaising(["Z"], reviewers)).toBe(0);
	});

	it("counts overlapping requested and answered names once, in any order", () => {
		const a = reviewer("A", "fictional", { answeredModel: "vendor/fictional-v1" });
		const b = reviewer("B", "fictional-v1", { answeredModel: "FICTIONAL-20261201" });
		const c = reviewer("C", "fictional-20261201");
		const limited = reviewer("D", "unavailable", { status: "limited", answeredModel: null });
		for (const rows of [
			[a, b, c],
			[a, c, b],
			[c, b, a],
		]) {
			expect(modelsRaising(["A", "B", "C", "D"], [...rows, limited])).toBe(1);
			expect(modelsRaising(["A", "C"], [...rows, reviewer("E", "different")])).toBe(1);
		}
	});

	it("links reviewer aliases through a contributing writer but never through a nonanswer", () => {
		const pair = [
			reviewer("A", "alpha", { answeredModel: "alias-a" }),
			reviewer("B", "beta", { answeredModel: "alias-b" }),
		];
		const bridge = reviewer("C", "alias-a", { answeredModel: "beta" });
		for (const status of ["failed", "limited"] as const) {
			expect(modelsRaising(["A", "B"], [{ ...bridge, status }, ...pair])).toBe(2);
		}
		expect(modelsRaising(["A", "B"], [...pair, bridge])).toBe(1);
		expect(modelsRaising(["A", "B"], pair, [{ connection: bridge.connection, model: "beta", fellBackFrom: [] }])).toBe(
			1,
		);
	});

	it("keep a rule break raised by no one and a finding on two models, and drop the rest with the reason", () => {
		const sorted = sortEdits(
			[
				{ ...finding("f1", [], "rule-break"), kind: "rule-break", done: "fixed" },
				{ ...finding("f2", ["A", "D"]), kind: "shared", done: "fixed" },
				{ ...finding("f3", ["A", "B", "C"]), kind: "shared", done: "fixed" },
			],
			[rewrite("f1", typo, typo?.text), rewrite("f2"), rewrite("f3", build.long[1], build.long[1]?.text)],
			reviewers,
		);
		expect(sorted.kept.map((edit) => edit.finding)).toEqual(["f1", "f2"]);
		expect(sorted.dropped.map((edit) => [edit.finding, edit.reason])).toEqual([
			["f3", "raised on one model only, and not a rule break"],
		]);
		expect(sorted.refusals).toEqual([]);
	});

	// A local model's real reply, about a made-up resume: it took an entry that goes on on page 2 for a layout defect.
	it("drops an edit that puts the entry's own title before the bullet, and keeps the bullet", async () => {
		const [company, position] = ["Tidewell Payments", "Senior Site Reliability Engineer"];
		const text =
			"Built the canary release process for the authorization service, which sent 1 percent of card traffic to a new version before anyone else got it.";
		const bullet = { id: "tidewell-canary-releases", text, factIds: ["f1"], titles: [company, position] };
		const sort = (edited: string, original = bullet) =>
			sortEdits(
				[
					{
						id: "f1",
						finding:
							"Page 1 ends after the first Tidewell Payments bullet, and page 2 continues the role without repeating the employer or position.",
						letters: ["A"],
						kind: "rule-break",
						done: "fixed",
						why: "The rendered pages confirm the continuation layout defect.",
					},
				],
				[
					{
						finding: "f1",
						bulletId: bullet.id,
						text: edited,
						factIds: ["f1"],
						change:
							"Added a continued employer label to the first Tidewell bullet on page 2 to fix the confirmed page-break layout defect.",
					},
				],
				[reviewer("A", "model-a")],
				new Map([[bullet.id, original]]),
			);
		for (const label of [
			`${company} (continued): `,
			`${company}: `,
			`${position} at Tidewell, continued: `,
			`${company}, ${position} (continued): `,
			`${position}, ${company} (continued): `,
			`${position} at ${company} (cont.): `,
			`${company} (${position}), cont.: `,
			`${company} (cont.): `,
			`${company} continued: `,
			`${company} (continued) - `,
			`${company.toUpperCase()} | ${position}: `,
		]) {
			const { kept, dropped } = sort(label + text);
			expect(kept).toEqual([]);
			expect(dropped.map((edit) => edit.reason)).toEqual([TITLE_IN_BULLET]);
		}
		// Naming the employer in a sentence is no label, nor is a label the bullet had already.
		for (const edited of [
			`${company} sent 1 percent of card traffic to a new version first, with the canary release process built for it.`,
			`${company}'s canary release process, built from nothing: 1 percent of card traffic got a new version first.`,
			`${company} wanted safer releases: built a canary process that sent 1 percent of card traffic to a new version.`,
			`${company} continued to grow, so built a canary process that sent 1 percent of card traffic to a new version.`,
			`${company}'s releases: sent 1 percent of card traffic to a new version before anyone else got it.`,
			`Built the canary release process at ${company}: 1 percent of card traffic got a new version first.`,
		])
			expect(sort(edited).kept).toHaveLength(1);
		expect(sort(`${company}: canary releases.`, { ...bullet, text: `${company}: ${text}` }).kept).toHaveLength(1);
	});

	it("knows the titles of a bullet's own entry, so the build drops such an edit and the finding says why", async () => {
		const { company } = build.base.sections.experience.items[0] ?? {};
		writer.next = [
			answer({
				findings: [finding("f1", [], "rule-break")],
				edits: [rewrite("f1", target, `${company} (continued): ${target?.text}`)],
			}),
		];

		const output = await run(round([reviewer("A", "model-a")]));

		expect(output.changed).toBe(false);
		expect(output.dropped[0]).toMatchObject({ reason: TITLE_IN_BULLET });
		expect(output.findings[0]).toMatchObject({ done: "no-edit", why: `No edit: ${TITLE_IN_BULLET}.` });
	});
});
