import type { StepContext } from "../runs/procedure";
import type { EditorOutput } from "./editor";
import type { FitOutput } from "./fit";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ORPCError } from "@orpc/client";
import { MockLanguageModelV4 } from "ai/test";
import { applyDraft } from "@reactive-resume/resume/build-draft";
import { htmlToMarkdown } from "@reactive-resume/resume/markdown";
import { aiLimitsSchema } from "@reactive-resume/schema/career";
import { parseResumeData } from "@reactive-resume/schema/resume/data";
import { checker, checkerReply, fixture as buildFixture, fixtureBase, longBullet, unsupported } from "../../test-build";
import { StepFailed } from "../runs/procedure";

/** What the made-up writer answers on each call, in order, and the prompts it was sent. */
const writer = vi.hoisted(() => ({ next: [] as (() => unknown)[], prompts: [] as unknown[] }));
/** Every write to the copy, in order; `refuse` makes the next ones fail. */
const copy = vi.hoisted(() => ({
	writes: [] as { data: unknown; aiOperationIds: string[] | undefined }[],
	refuse: null as Error | null,
	/** The copy as it stands before the step writes it; the step keeps its own `metadata`. */
	current: null as unknown,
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
const store = vi.hoisted(() => ({ limits: {} as Record<string, number> }));
vi.mock("../career/service", () => ({
	careerService: { aiLimits: vi.fn(async () => aiLimitsSchema.parse(store.limits)) },
}));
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
					const next = writer.next.shift();
					if (!next) throw new Error("The writer was asked more times than the test allows.");
					return next() as never;
				},
			}),
	),
}));
vi.mock("../resume/service", () => ({
	resumeService: {
		getById: vi.fn(async () => {
			if (copy.refuse) throw copy.refuse;
			return {
				applicationId: "app-1",
				updatedAt: new Date(),
				aiOperationIds: ["op-base"],
				data: copy.writes.at(-1)?.data ?? copy.current,
			};
		}),
		update: vi.fn(async (input: { data: unknown; aiOperationIds?: string[] }) => {
			if (copy.refuse) throw copy.refuse;
			copy.writes.push({ data: input.data, aiOperationIds: input.aiOperationIds });
		}),
	},
}));
// The real renderer, counted, so a test can also say what a render measured.
vi.mock("../resume/measure", async (original) => {
	const { measureRenderedResume } = await original<typeof import("../resume/measure")>();
	return { measureRenderedResume: vi.fn(measureRenderedResume) };
});
// The step reads only its inputs and the services above: any database query fails the test.
vi.mock("@reactive-resume/db/client", () => ({
	db: new Proxy({}, { get: () => () => Promise.reject(new Error("The fit step read the database.")) }),
}));

const { failingChecks, fitDraft, fitEditor, TITLE_LINES_MISSING, COPY_LOCKED, missingTitleLines } =
	await import("./fit");
const { COPY_GONE } = await import("./procedure");
const { FIT_MOVES_MAX, FIT_TRIES } = await import("./limits");
const { LAYOUT_FAILS, nothingToRemove, stillTooLong, stillTooShort } = await import("./errors");
const { lengthText } = await import("./length");
const { measureRenderedResume } = await import("../resume/measure");
const { composeTargetingNote } = await import("./note");
const renders = vi.mocked(measureRenderedResume);
const realRender = renders.getMockImplementation();

const NOTHING_TO_REMOVE = nothingToRemove({ pages: 3, target: 2, from: undefined });
const STILL_TOO_LONG = stillTooLong({ pages: 3, target: 2, from: undefined });

const answer = (value: unknown) => () => ({
	content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
	finishReason: { unified: "stop", raw: "stop" },
	usage: {
		inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
		outputTokens: { total: 5, text: 5, reasoning: 0 },
	},
	warnings: [],
});

/** The user message of each ask, read back as JSON. */
const asked = () =>
	writer.prompts.map((prompt) => {
		const user = (prompt as { role: string; content: { type: string; text: string }[] }[]).find(
			(message) => message.role === "user",
		);
		return JSON.parse(user?.content[0]?.text ?? "null") as Record<string, unknown>;
	});

const context = (inputs: Record<string, unknown>): StepContext => ({
	lockRun: async () => async () => {},
	run: { id: "run-1", userId: "user-1", applicationId: "app-1" },
	inputs,
	input: null,
	signal: new AbortController().signal,
});

/** The bullets of the experience item as the last write to the copy holds them. */
const writtenBullets = () => {
	const data = copy.writes.at(-1)?.data as ResumeData | undefined;
	return htmlToMarkdown(data?.sections.experience.items[0]?.description ?? "")
		.split("\n")
		.map((line) => line.replace(/^[-*]\s+/, "").trim())
		.filter(Boolean);
};

const output = async (promise: Promise<unknown>) => {
	const result = (await promise) as { output: FitOutput };
	if (!("output" in result)) throw new Error("The step paused");
	return result.output;
};

// Setup and the copy service both return stored resumes with normalized dates and page metadata.
const storedBase = () => parseResumeData(fixtureBase());
const fixture = (count: number, base = storedBase()) => buildFixture(count, base);

/** The fixture with a number only the given bullets' facts state, used by a skill or by the summary. */
const withNumber = (count: number, where: "skill" | "summary", citing: number[]) => {
	const made = fixture(count);
	const ids = citing.flatMap((n) => made.long[n]?.factIds ?? []);
	made.setup.facts = made.setup.facts.map((fact) =>
		ids.includes(fact.id) ? { ...fact, text: `${fact.text} In Unreal Engine 5.3.` } : fact,
	);
	if (where === "skill") made.draftStep.draft.skills.push({ name: "Unreal Engine 5.3", keywords: [] });
	else made.draftStep.draft.summary += " Works in Unreal Engine 5.3.";
	return made;
};

beforeEach(() => {
	checker.next = [];
	checker.asked = [];
	store.limits = {};
	copy.current = storedBase();
	writer.next = [];
	writer.prompts = [];
	copy.writes = [];
	copy.refuse = null;
	renders.mockReset();
	if (realRender) renders.mockImplementation(realRender);
});

describe("fit_draft", () => {
	it("fits a draft one page over the target when the writer removes two whole bullets", async () => {
		const { setup, draftStep, long, original, base } = fixture(5);
		writer.next = [answer({ moves: [{ remove: long[4]?.id }, { remove: long[3]?.id }] })];

		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));

		// The first render was one page over: the writer was told so.
		const [ask] = asked();
		expect(ask?.failingChecks).toEqual([expect.stringMatching(/^length \(3 pages for a target of 2;/)]);
		expect(ask?.pages).toHaveLength(3);
		expect(fitted.measure.pass).toBe(true);
		expect(fitted.measure.checks.length).toMatchObject({ pageCount: 2, targetPages: 2 });
		expect(fitted.moves).toEqual([{ remove: long[4]?.id }, { remove: long[3]?.id }]);
		expect(fitted.tries).toBe(1);
		expect(fitted.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(fitted.pageText).toHaveLength(2);
		// Written whole: the draft as first given, then the fitted one. Every kept bullet keeps every word.
		expect(copy.writes).toHaveLength(2);
		expect(copy.writes[0]?.data).toEqual(applyDraft(base, draftStep.draft));
		expect(copy.writes[1]?.data).toEqual(applyDraft(base, fitted.draft));
		expect(writtenBullets()).toEqual([...original, ...long.slice(0, 3)].map((bullet) => bullet.text));
		// The template, fonts, margins and spacing are the base's.
		expect((copy.writes[1]?.data as ResumeData | undefined)?.metadata).toEqual(base.metadata);
		expect(copy.writes[1]?.aiOperationIds).toEqual(["op-base", "op-draft", expect.any(String)]);
	}, 60_000);

	it("asks only for removals while the resume is too long, without a fact, and sends the facts once it's too short", async () => {
		const { setup, draftStep, long } = fixture(5);
		writer.next = [
			answer({ moves: long.slice(1).map((bullet) => ({ remove: bullet.id })) }),
			answer({ moves: [] }),
			answer({ moves: [] }),
		];

		await fitDraft(context({ setup, draft: draftStep }));

		const [tooLong, tooShort] = asked();
		expect(tooLong).toMatchObject({ removeOnly: true });
		expect(tooLong).not.toHaveProperty("factsNotOnPage");
		for (const fact of setup.facts.filter(({ id }) => ["f-spare", "f-harbor"].includes(id)))
			expect(JSON.stringify(tooLong)).not.toContain(fact.text);
		expect(tooShort?.failingChecks).toEqual([expect.stringMatching(/^length \(2 pages for a target of 2;/)]);
		expect(tooShort).not.toHaveProperty("removeOnly");
		expect(tooShort?.factsNotOnPage).toMatchObject([{ id: "f-spare" }, { id: "f-harbor" }]);
	}, 60_000);

	it("passes at once without asking the writer when the draft already fits", async () => {
		const { setup, draftStep } = fixture(3);
		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));
		expect(fitted).toMatchObject({ moves: [], tries: 0, measure: { pass: true } });
		expect(writer.prompts).toHaveLength(0);
		expect(copy.writes).toHaveLength(1);
		expect(copy.writes[0]?.aiOperationIds).toEqual(["op-base", "op-draft"]);
	}, 60_000);

	it("refuses a move that rewrites words inside a bullet, and writes nothing it refused", async () => {
		const { setup, draftStep, long, item } = fixture(5);
		const reworded = `${long[3]?.text.replace("rebuilt", "reworked")}`;
		writer.next = [
			// A kept bullet written again with other words, citing the same fact.
			answer({
				moves: [
					{ add: { itemId: item.id, roleId: null, after: long[2]?.id, text: reworded, factIds: long[3]?.factIds } },
				],
			}),
			// A move of another shape: an edit inside a bullet.
			answer({ moves: [{ edit: { bulletId: long[3]?.id, text: reworded } }] }),
			answer({ moves: [{ remove: long[4]?.id }, { remove: long[3]?.id }] }),
		];

		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));

		const [, second, third] = asked();
		expect(second?.refusal).toEqual([
			expect.objectContaining({ rule: expect.stringContaining("already on the page"), text: reworded }),
		]);
		expect(third?.refusal).toEqual([
			expect.objectContaining({ rule: expect.stringContaining("A move removes one whole bullet") }),
		]);
		// Only the first draft and the fitted one were written: no refused try reached the copy.
		expect(copy.writes).toHaveLength(2);
		expect(copy.writes.some((write) => JSON.stringify(write.data).includes("reworked"))).toBe(false);
		expect(fitted).toMatchObject({ tries: 3, measure: { pass: true } });
	}, 60_000);

	const NUMBER_LOST = "A number its facts don't state: 5.3. Use numbers only as the facts state them.";

	it.each(["skill", "summary"] as const)(
		"applies a reply's harmless removals and refuses the one a %s's number needs, naming its bullet",
		async (where) => {
			const { setup, draftStep, long } = withNumber(6, where, [3]);
			writer.next = [
				answer({ moves: [{ remove: long[5]?.id }, { remove: long[3]?.id }, { remove: long[4]?.id }] }),
				answer({ moves: [{ remove: long[2]?.id }] }),
			];

			const fitted = await output(fitDraft(context({ setup, draft: draftStep })));

			const [, second] = asked();
			expect(second?.refusal).toEqual([
				{
					rule: `Keep "${long[3]?.id}". Without it the page breaks this rule: ${NUMBER_LOST}`,
					text: where === "skill" ? "Unreal Engine 5.3" : draftStep.draft.summary,
				},
			]);
			// The next ask shows the draft with the kept moves on it.
			const ids = JSON.stringify(second?.draft).match(/(?<="id":")b-\d+/g);
			expect(ids).toContain(long[3]?.id);
			expect(ids).not.toContain(long[4]?.id);
			expect(ids).not.toContain(long[5]?.id);
			// Only the kept moves are recorded and written.
			expect(fitted.moves).toEqual([{ remove: long[5]?.id }, { remove: long[4]?.id }, { remove: long[2]?.id }]);
			expect(fitted).toMatchObject({ tries: 2, measure: { pass: true } });
			expect(copy.writes).toHaveLength(3);
			expect(writtenBullets()).toContain(long[3]?.text);
		},
		60_000,
	);

	it("lets a bullet go when only the base resume's own summary states its number", async () => {
		const base = storedBase();
		base.summary.content = "<p>Developer with 77+ made-up years.</p>";
		const { setup, draftStep, long } = fixture(6, base);
		draftStep.draft.summary = "Developer with 77+ made-up years.";
		writer.next = [answer({ moves: [5, 4, 3].map((n) => ({ remove: long[n]?.id })) })];
		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));
		expect(fitted).toMatchObject({ tries: 1, measure: { pass: true }, draft: { summary: draftStep.draft.summary } });
	}, 60_000);

	it("keeps one of two removals that both cite the only fact stating a number", async () => {
		const { setup, draftStep, long } = withNumber(5, "skill", [3]);
		const [item] = draftStep.draft.experience;
		const other = item?.bullets.find((bullet) => bullet.id === long[4]?.id);
		if (!other) throw new Error("fixture");
		other.factIds = [...other.factIds, ...(long[3]?.factIds ?? [])];
		writer.next = [
			answer({ moves: [{ remove: long[4]?.id }, { remove: long[3]?.id }] }),
			answer({ moves: [{ remove: long[2]?.id }] }),
		];

		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));

		expect(asked()[1]?.refusal).toEqual([
			expect.objectContaining({ rule: expect.stringMatching(new RegExp(`^Keep "${long[3]?.id}"\\.`)) }),
		]);
		expect(fitted.moves).toEqual([{ remove: long[4]?.id }, { remove: long[2]?.id }]);
		expect(writtenBullets()).toContain(long[3]?.text);
	}, 60_000);

	it("applies the other moves when the gate refuses an added bullet, and clears the refusal after a clean try", async () => {
		const { setup, draftStep, item, long } = fixture(7);
		const text = "Mentored 40 made-up junior developers.";
		writer.next = [
			answer({
				moves: [
					{ add: { itemId: item.id, roleId: null, after: null, text, factIds: ["f-spare"] } },
					{ remove: long[6]?.id },
				],
			}),
			answer({ moves: [{ remove: long[0]?.id }] }),
			answer({ moves: [] }),
		];

		await expect(fitDraft(context({ setup, draft: draftStep }))).rejects.toThrow(NOTHING_TO_REMOVE);

		const [, second, third] = asked();
		expect(second?.refusal).toEqual([
			{
				rule: "This added bullet was refused: A number its facts don't state: 40. Use numbers only as the cited facts state them.",
				text,
			},
		]);
		expect(third).not.toHaveProperty("refusal");
		expect(copy.writes).toHaveLength(3);
		expect(JSON.stringify(copy.writes)).not.toContain(text);
		expect(writtenBullets()).not.toContain(long[6]?.text);
	}, 60_000);

	it("still fails with the layout message after three tries that each had a move refused", async () => {
		const { setup, draftStep, long, original } = withNumber(7, "skill", [6]);
		writer.next = [0, 1, 2, 3].map((n) => answer({ moves: [{ remove: long[6]?.id }, { remove: original[n]?.id }] }));

		await expect(fitDraft(context({ setup, draft: draftStep }))).rejects.toThrow(STILL_TOO_LONG);

		expect(writer.prompts).toHaveLength(FIT_TRIES);
		expect(copy.writes).toHaveLength(FIT_TRIES + 1);
		expect(writtenBullets()).toContain(long[6]?.text);
	}, 60_000);

	it("fails the run after three tries whose moves don't fix the length, naming the failing checks", async () => {
		const { setup, draftStep, original } = fixture(7);
		setup.baseName = "Made-up base";
		setup.lengthFrom = "resume";
		writer.next = [0, 1, 2, 3].map((n) => answer({ moves: [{ remove: original[n]?.id }] }));

		const failure = await fitDraft(context({ setup, draft: draftStep })).catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(StepFailed);
		const message = stillTooLong({ pages: 3, target: 2, from: "resume" });
		expect(message).toBe(
			"The resume still runs to 3 pages after three tries, and its length is set to 2. Retry asks again. Or raise Resume length in the base resume's Design → Page and choose Start over.",
		);
		// The message first, then what the job's note adds: the base resume and the failing checks.
		expect((failure as Error).message.startsWith(`${message} base resume "Made-up base"; length (`)).toBe(true);
		expect((failure as Error).message).toMatch(
			/length \(3 pages for a target of 2; the last page \d+% full, at least 75% needed\)$/,
		);
		expect(writer.prompts).toHaveLength(FIT_TRIES);
		// Each try's moves were whole-bullet removals that passed the gate, so each was written.
		expect(copy.writes).toHaveLength(FIT_TRIES + 1);
	}, 60_000);

	it("asks three times, never four, whatever the replies: unreadable, refused by the gate or no moves", async () => {
		const { setup, draftStep, item, long } = fixture(6);
		writer.next = [
			answer("Here are my moves: remove the last bullet."),
			// The gate refuses a bullet citing a fact the run never gave.
			answer({
				moves: [
					{
						add: {
							itemId: item.id,
							roleId: null,
							after: null,
							text: "Shipped a made-up port.",
							factIds: ["f-unknown"],
						},
					},
				],
			}),
			answer({ moves: [] }),
			answer({ moves: [{ remove: long[5]?.id }] }),
		];

		await expect(fitDraft(context({ setup, draft: draftStep }))).rejects.toThrow(NOTHING_TO_REMOVE);
		expect(writer.prompts).toHaveLength(FIT_TRIES);
		expect(asked()[1]?.refusal).toEqual([
			expect.objectContaining({ rule: expect.stringContaining("one JSON object") }),
		]);
		expect(asked()[2]?.refusal).toEqual([expect.objectContaining({ rule: expect.stringContaining('"f-unknown"') })]);
		expect(copy.writes).toHaveLength(1);
	}, 60_000);

	it("applies the first FIT_MOVES_MAX moves of a reply and drops the rest", async () => {
		const { setup, draftStep, original, long } = fixture(6);
		const all = [...original, ...long];
		const moves = all.slice(0, FIT_MOVES_MAX + 1).map((bullet) => ({ remove: bullet.id }));
		writer.next = [answer({ moves }), answer({ moves: [] }), answer({ moves: [] })];

		await fitDraft(context({ setup, draft: draftStep })).catch(() => undefined);

		const kept = writtenBullets();
		expect(kept).toEqual(all.slice(FIT_MOVES_MAX).map((bullet) => bullet.text));
		expect(copy.writes).toHaveLength(2);
	}, 60_000);

	it("adds a whole bullet from a fact not on the page after the bullet it names", async () => {
		const { setup, draftStep, item, original, long } = fixture(3);
		setup.resumeRules = { ...setup.resumeRules, lastPageFill: 1 };
		const added = {
			itemId: item.id,
			roleId: null,
			after: original[0]?.id,
			text: "Mentored two made-up junior developers through their first shipped title.",
			factIds: ["f-spare"],
		};
		writer.next = [answer({ moves: [{ add: added }] }), answer({ moves: [] }), answer({ moves: [] })];

		await fitDraft(context({ setup, draft: draftStep })).catch(() => undefined);

		expect(asked()[0]?.factsNotOnPage).toEqual(
			expect.arrayContaining([expect.objectContaining({ id: "f-spare" }), expect.objectContaining({ id: "f-harbor" })]),
		);
		expect(writtenBullets()).toEqual([original[0], added, ...original.slice(1), ...long].map((bullet) => bullet?.text));
	}, 60_000);

	it("fails at once, asking no writer, when the page leaves out a title line, such as a blank company's", async () => {
		const base = fixtureBase();
		const [first] = base.sections.experience.items;
		if (!first) throw new Error("The sample resume changed");
		first.company = "";
		const { setup, draftStep } = fixture(3, base);

		// The template prints no title line for an entry without a company: its position is gone from the page too.
		await expect(fitDraft(context({ setup, draft: draftStep }))).rejects.toThrow(
			new RegExp(
				`^${TITLE_LINES_MISSING} .*title lines \\(not in the page text: a blank title of "${first.id}", "${first.position}"\\)$`,
			),
		);
		expect(writer.prompts).toHaveLength(0);
	}, 60_000);

	it("judges a try with every fact setup read, so a budget that leaves a skill's fact unsent can't refuse the draft", async () => {
		const { setup, draftStep, long } = fixture(5);
		store.limits = { buildFactChars: 4000 };
		// The one fact a skill comes from is longer than the whole fact budget, so the fit try is never sent it.
		const big = `Built Harbor Lanterns, a made-up lighting tool. ${"It lit made-up levels. ".repeat(200)}`;
		setup.facts = [...setup.facts, { id: "f-big", text: big, category: "accomplishment", group: null }];
		draftStep.draft.skills = [...draftStep.draft.skills, { name: "Harbor Lanterns", keywords: [] }];
		writer.next = [answer({ moves: [{ remove: long[4]?.id }, { remove: long[3]?.id }] })];

		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));

		const sent = (asked()[0]?.factsNotOnPage ?? []) as { id: string }[];
		expect(sent.map((fact) => fact.id)).not.toContain("f-big");
		expect(fitted).toMatchObject({ tries: 1, measure: { pass: true } });
	}, 60_000);

	it("finds title lines across line breaks and hyphens, and never a blank one", () => {
		const lines = [
			{ itemId: "i", roleId: null, text: "Fictional Robotics Holding" },
			{ itemId: "i", roleId: "r", text: "Senior Build-Farm Engineer" },
		];
		expect(missingTitleLines(lines, ["FICTIONAL ROBOTICS\nHOLDING", "Senior Build-\nFarm Engineer"])).toEqual([]);
		expect(missingTitleLines([...lines, { itemId: "j", roleId: null, text: " " }], ["nothing here"])).toHaveLength(3);
	});

	it.each([
		["Go", "Tuned made-up maps at Google scale"],
		["Cook", "rewrote the importer, the cooker and the packager"],
		["Engineer", "Led a made-up engineering team"],
		["Lead", "Replaced misleading made-up dashboards"],
		["Art Co", "Audited made-up smart contracts"],
		["Pipe", "rebuilt the fictional asset pipeline"],
	])('never finds the title "%s" inside another word: "%s"', (title, page) => {
		expect(missingTitleLines([{ itemId: "i", roleId: null, text: title }], [page])).toHaveLength(1);
		expect(missingTitleLines([{ itemId: "i", roleId: null, text: title }], [`${page}, at ${title}.`])).toEqual([]);
	});

	it("fails at once when a stylesheet hides titles the page has only inside other words", async () => {
		const base = fixtureBase();
		base.metadata.stylesheet = {
			mode: "semantic",
			source: { languageVersion: 1, text: "@version 1; item-header { display: none; }" },
		} as typeof base.metadata.stylesheet;
		const [item] = base.sections.experience.items;
		if (!item) throw new Error("The sample resume changed");
		item.company = "Pipe";
		item.position = "Cook";
		copy.current = base;
		const { setup, draftStep } = fixture(3, base);
		writer.next = [answer({ moves: [] }), answer({ moves: [] }), answer({ moves: [] })];

		// The page has "pipeline" and "cooker" (the fixture's long bullets), never "Pipe" or "Cook" as words.
		await expect(fitDraft(context({ setup, draft: draftStep }))).rejects.toThrow(
			/title lines \(not in the page text: "Pipe", "Cook"\)$/,
		);
		expect(writer.prompts).toHaveLength(0);
	}, 60_000);

	it("refuses a bullet removed in one try and added back in other words in a later one, and stops offering its fact", async () => {
		const { setup, draftStep, long, item } = fixture(7);
		const removed = long[6];
		const reworded = "Made-up result 6: reworked the fictional asset pipeline.";
		writer.next = [
			answer({ moves: [{ remove: removed?.id }] }),
			answer({
				moves: [
					{ add: { itemId: item.id, roleId: null, after: long[2]?.id, text: reworded, factIds: removed?.factIds } },
				],
			}),
			answer({ moves: [] }),
		];

		await expect(fitDraft(context({ setup, draft: draftStep }))).rejects.toThrow(NOTHING_TO_REMOVE);

		const sent = (asked()[1]?.factsNotOnPage ?? []) as { id: string }[];
		expect(sent.map((fact) => fact.id)).not.toContain(removed?.factIds[0]);
		expect(asked()[2]?.refusal).toEqual([
			expect.objectContaining({ rule: expect.stringContaining("removed earlier"), text: reworded }),
		]);
		expect(JSON.stringify(copy.writes)).not.toContain(reworded);
	}, 60_000);

	it("lets a bullet removed in one try come back word for word in a later one", async () => {
		const { setup, draftStep, long, item } = fixture(5);
		const back = long[2];
		writer.next = [
			answer({ moves: [{ remove: back?.id }] }),
			answer({
				moves: [
					{ remove: long[4]?.id },
					{ remove: long[3]?.id },
					{ add: { itemId: item.id, roleId: null, after: long[1]?.id, text: back?.text, factIds: back?.factIds } },
				],
			}),
		];

		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));

		expect(fitted.tries).toBe(2);
		expect(writtenBullets()).toContain(back?.text);
	}, 60_000);

	it.each(["", "   ", "\u200b"])(
		"refuses an added bullet with no text (%j), and writes nothing",
		async (text) => {
			const { setup, draftStep, item, original } = fixture(3);
			setup.resumeRules = { ...setup.resumeRules, lastPageFill: 1 };
			writer.next = [
				answer({
					moves: [{ add: { itemId: item.id, roleId: null, after: original[0]?.id, text, factIds: ["f-spare"] } }],
				}),
				answer({ moves: [] }),
				answer({ moves: [] }),
			];

			// Two replies in a row without a move settle the short page.
			expect(await output(fitDraft(context({ setup, draft: draftStep })))).toMatchObject({ lengthAccepted: true });
			expect(asked()[1]?.refusal).toEqual(
				expect.arrayContaining([expect.objectContaining({ rule: expect.stringContaining("A bullet can't be empty") })]),
			);
			expect(copy.writes).toHaveLength(1);
		},
		60_000,
	);

	it("keeps a rebuilt copy's own template and saved ignores, replacing its content with the draft on the base", async () => {
		const { setup, draftStep, base, original, long } = fixture(3);
		// The last build's copy: the user changed its template and ignored a finding; its bullets are an older draft's.
		const previous = structuredClone(base);
		previous.metadata.template = "onyx";
		previous.metadata.check = { ignored: ["SECTION_MISSING_FROM_LAYOUT:/sections/volunteer"], hiddenTerms: ["kafka"] };
		const [item] = previous.sections.experience.items;
		if (!item) throw new Error("The sample resume changed");
		item.description = "<ul><li><p>A bullet of an older made-up draft.</p></li></ul>";
		copy.current = previous;
		// Another template lays the page out otherwise: whatever the length, the first write is what this test reads.
		writer.next = [answer({ moves: [] }), answer({ moves: [] }), answer({ moves: [] })];

		await fitDraft(context({ setup, draft: draftStep })).catch(() => undefined);

		const written = copy.writes[0]?.data as ResumeData;
		expect(written.metadata).toEqual(previous.metadata);
		expect({ ...written, metadata: base.metadata }).toEqual(applyDraft(base, draftStep.draft));
		expect(writtenBullets()).toEqual([...original, ...long].map((bullet) => bullet.text));
		// The copy is measured as it then is: in its own template, so its page text is the one the writer is told of.
		const { measureRenderedResume } = await import("../resume/measure");
		const asOwn = await measureRenderedResume({ data: written, targetPages: 2 });
		const asBase = await measureRenderedResume({ data: applyDraft(base, draftStep.draft), targetPages: 2 });
		expect(asOwn.sha256).not.toBe(asBase.sha256);
		const failing = asked()[0]?.failingChecks as string[] | undefined;
		if (failing) expect(failing.join(" ")).toContain(`${asOwn.measure.checks.length.pageCount} pages`);
	}, 60_000);

	it("records the copy's metadata it measured, its saved ignores included", async () => {
		const { setup, draftStep, base } = fixture(3);
		const previous = structuredClone(base);
		previous.metadata.check = { ignored: ["SECTION_MISSING_FROM_LAYOUT:/sections/volunteer"], hiddenTerms: ["kafka"] };
		copy.current = previous;

		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));

		expect(fitted.metadata).toEqual(previous.metadata);
		expect((copy.writes[0]?.data as ResumeData | undefined)?.metadata.check).toEqual(previous.metadata.check);
	}, 60_000);

	const mentored = "Mentored two made-up junior developers.";
	const harbor = "Built Harbor Tiles, a made-up level editor plugin.";
	const add = (itemId: string, text: string, ...factIds: string[]) => ({
		add: { itemId, roleId: null, after: null, text, factIds },
	});

	it("refuses an added bullet its facts don't support, keeps the try's other moves and never writes it", async () => {
		const { setup, draftStep, item, long } = fixture(5);
		checker.next = [unsupported({ "fit-1": "The fact names two" })];
		writer.next = [
			answer({ moves: [add(item.id, mentored, "f-spare"), { remove: long[4]?.id }] }),
			answer({ moves: [{ remove: long[3]?.id }] }),
		];

		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));

		// Only the added bullet was read, with only its fact.
		expect(checker.asked.map(({ message }) => [message.sentences, message.facts.map((fact) => fact.id)])).toEqual([
			[[{ id: "fit-1", kind: "bullet", text: mentored, factIds: ["f-spare"] }], ["f-spare"]],
		]);
		expect(asked()[1]?.refusal).toEqual([
			{
				rule: "This added bullet was refused: The cited facts don't support this bullet: The fact names two",
				text: mentored,
			},
		]);
		expect(fitted).toMatchObject({
			tries: 2,
			moves: [{ remove: long[4]?.id }, { remove: long[3]?.id }],
			support: { checked: 1, dropped: [{ text: mentored, why: "The fact names two" }], error: null },
		});
		expect(JSON.stringify(copy.writes)).not.toContain(mentored);
	}, 60_000);

	it("uses up the try when the unsupported bullet was its only move, and writes nothing for it", async () => {
		const { setup, draftStep, item } = fixture(3);
		setup.resumeRules = { ...setup.resumeRules, lastPageFill: 1 };
		checker.next = [1, 2, 3].map((n) => unsupported({ [`fit-${n}`]: "No" }));
		writer.next = [1, 2, 3, 4].map(() => answer({ moves: [add(item.id, mentored, "f-spare")] }));
		await expect(fitDraft(context({ setup, draft: draftStep }))).rejects.toThrow(
			/^The resume is still too short after three tries: /,
		);
		expect(writer.prompts).toHaveLength(FIT_TRIES);
		expect(copy.writes).toHaveLength(1);
	}, 60_000);

	it("never lets a bullet the gate had refused take the place of the unsupported one unread", async () => {
		const { setup, draftStep, draft } = fixture(3);
		const project = draft.projects.at(-1)?.id ?? "";
		const words = (text: string) => text.split(/\s+/).length;
		// Room for one of the two bullets: the gate takes the first and refuses the second.
		const { sectionMarkdown } = await import("@reactive-resume/resume/markdown");
		const now = sectionMarkdown(applyDraft(setup.base, draft), "projects")
			.split(/\s+/)
			.filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
		setup.resumeRules = {
			...setup.resumeRules,
			lastPageFill: 1,
			wordCaps: [{ section: "projects", words: now + words(harbor) }],
		};
		checker.next = [unsupported({ "fit-1": "No" })];
		writer.next = [
			answer({ moves: [add(project, mentored, "f-spare"), add(project, harbor, "f-harbor")] }),
			answer({ moves: [] }),
			answer({ moves: [] }),
		];
		// The refused try doesn't count towards the two empty replies that settle a short length.
		expect(await output(fitDraft(context({ setup, draft: draftStep })))).toMatchObject({
			lengthAccepted: true,
			tries: 3,
			moves: [],
		});
		expect(checker.asked.map(({ message }) => message.sentences.map((sentence) => sentence.text))).toEqual([
			[mentored],
		]);
		expect(asked()[1]?.refusal).toHaveLength(2);
		expect(copy.writes).toHaveLength(1);
	}, 60_000);

	it("applies the bullets when the check can't run and records why, but not one it had called unsupported", async () => {
		const { setup, draftStep, item } = fixture(3);
		setup.resumeRules = { ...setup.resumeRules, lastPageFill: 1 };
		checker.next = [unsupported({ "fit-1": "No" }), () => "?", () => "?"];
		writer.next = [
			answer({ moves: [add(item.id, mentored, "f-spare")] }),
			answer({ moves: [add(item.id, mentored, "f-spare"), add(item.id, harbor, "f-harbor")] }),
			answer({ moves: [] }),
		];
		await fitDraft(context({ setup, draft: draftStep })).catch(() => undefined);
		expect(checker.asked).toHaveLength(3);
		expect(writtenBullets()).toContain(harbor);
		expect(JSON.stringify(copy.writes)).not.toContain(mentored);
	}, 60_000);

	it("knows a bullet it had called unsupported when its facts come in another order", async () => {
		const { setup, draftStep, item } = fixture(3);
		setup.resumeRules = { ...setup.resumeRules, lastPageFill: 1 };
		checker.next = [unsupported({ "fit-1": "No" }), () => "?", () => "?"];
		writer.next = [
			answer({ moves: [add(item.id, mentored, "f-spare", "f-harbor")] }),
			answer({ moves: [add(item.id, mentored, "f-harbor", "f-spare")] }),
			answer({ moves: [] }),
		];
		await fitDraft(context({ setup, draft: draftStep })).catch(() => undefined);
		expect(checker.asked).toHaveLength(3);
		expect(JSON.stringify(copy.writes)).not.toContain(mentored);
	}, 60_000);

	it("stops with a clear reason when the copy is gone or locked", async () => {
		const { setup, draftStep } = fixture(3);
		copy.refuse = new ORPCError("NOT_FOUND");
		await expect(fitDraft(context({ setup, draft: draftStep }))).rejects.toThrow(COPY_GONE);
		copy.refuse = new ORPCError("RESUME_LOCKED", { status: 403 });
		await expect(fitDraft(context({ setup, draft: draftStep }))).rejects.toThrow(COPY_LOCKED);
	});
});

describe("failingChecks", () => {
	it("names a heading left alone, and a cut entry, by title: a section's id only when its title is empty", () => {
		const data = storedBase();
		const id = "019becaf-0b87-7000-8000-000000000001";
		const custom = { ...data.sections.experience, id, type: "experience" as const, title: "Made-up Residencies" };
		data.customSections = [custom] as typeof data.customSections;
		data.summary.title = "About me";
		data.sections.education.title = "Schooling";
		data.sections.awards.title = " ";
		const [entry] = custom.items;
		const checks = {
			length: { pass: true },
			pageBreaks: {
				pass: false,
				entries: [{ sectionId: id, itemId: entry?.id, headerPage: 1, bodyPage: 2 }],
				roles: [],
				headings: [id, "summary", "education", "awards", "gone"].map((sectionId) => ({ sectionId, page: 1 })),
			},
			boldBullets: { pass: true },
			contact: { pass: true },
			links: { pass: true },
			emDash: { pass: true },
		};
		const alone = (title: string) => `the "${title}" heading is alone at the foot of page 1`;
		expect(
			failingChecks({ measure: { checks }, missing: [], data } as unknown as Parameters<typeof failingChecks>[0]),
		).toEqual([
			`page breaks (${[
				`"${entry?.company}" starts on page 1 and goes on on page 2`,
				...["Made-up Residencies", "About me", "Schooling", "awards", "gone"].map(alone),
			].join("; ")})`,
		]);
	});
});

it("names a one-page length in the singular, for the writer and in the failure at the top of the note", () => {
	const length = { targetPages: 2, lastPageFill: 0.93, minLastPageFill: 0.85 } as Parameters<typeof lengthText>[0];
	expect(lengthText({ ...length, pageCount: 1 })).toBe(
		"length (1 page for a target of 2; the last page 93% full, at least 85% needed)",
	);
	expect(lengthText({ ...length, pageCount: 3 })).toMatch(/^length \(3 pages for a target of 2;/);
});

describe("the base resume's own em dash and bold bullet", () => {
	/** A base with both under Education, which no build writes. */
	const ownText = () => {
		const base = storedBase();
		const [school] = base.sections.education.items;
		if (!school) throw new Error("The fixture has a school");
		school.school = "Made-up University \u2014 Fictional Campus";
		// The no-break space a paste leaves: the PDF's text gives it back as a plain one.
		school.description +=
			"<p>Graduated with honours&nbsp;\u2014 top of the class</p><ul><li><p><strong>Made-up honours</strong></p></li></ul>";
		return base;
	};
	const left = [
		'an em dash on page 2 ("Made-up University \u2014 Fictional Campus")',
		'an em dash on page 2 ("Graduated with honours \u2014 top of the class")',
		'a bold bullet under "education" ("Made-up honours")',
	];

	it("fails no build: they stay, and the note's page check names them", async () => {
		const { setup, draftStep } = fixture(3, ownText());

		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));

		expect(writer.prompts).toHaveLength(0);
		expect(fitted).toMatchObject({ tries: 0, moves: [], measure: { pass: true }, baseText: left });
		expect(fitted.pageText.join("\n")).toContain("Made-up University \u2014 Fictional Campus");
		const editor = { seen: "text", visual: "pass", problems: [], findings: [], rewrites: [], swap: null };
		const note = composeTargetingNote({
			setup,
			draft: draftStep,
			fit_draft: fitted,
			editor: { ...editor, projects: [], requirements: [], gaps: [] },
		} as unknown as Parameters<typeof composeTargetingNote>[0]);
		const [, items = "", what] = note.slice(note.indexOf("**Left as your base resume has it:**")).split(/\n\n|:\*\*\n/);
		expect(items.split("\n").map((line) => line.replace(/^- /, ""))).toEqual(left);
		expect(what).toBe("A build doesn't change this text. To change it, edit the base resume.");
	}, 60_000);

	it("is never what the writer is asked to fix, with a length that still is", async () => {
		const { setup, draftStep, long } = fixture(5, ownText());
		writer.next = [answer({ moves: [{ remove: long[4]?.id }, { remove: long[3]?.id }] })];

		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));

		const failing = asked()[0]?.failingChecks;
		expect(failing).toContainEqual(expect.stringMatching(/^length \(3 pages for a target of 2;/));
		expect(JSON.stringify(failing)).not.toMatch(/em dash|bold/);
		expect(fitted).toMatchObject({ tries: 1, measure: { pass: true }, baseText: left });
	}, 60_000);

	it("isn't named for a headline, whose em dash only the person's rules can have fixed", async () => {
		const { setup, draftStep } = fixture(3);
		const headline = "Gameplay Engineer \u2014 Combat";
		setup.resumeRules = { ...setup.resumeRules, headlines: [{ lane: "Gameplay", titleContains: null, headline }] };
		draftStep.draft.headline = headline;

		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));

		expect(fitted.pageText.join("\n")).toContain(headline);
		expect(fitted.measure.pass).toBe(true);
		expect(fitted).not.toHaveProperty("baseText");
	}, 60_000);

	it("still fails the check for a page nobody could read", () => {
		const passes = { pass: true };
		const emDash = { pass: false, lines: [], unreadPages: [2] };
		const checks = { length: passes, pageBreaks: passes, boldBullets: passes, contact: passes, links: passes, emDash };
		const data = storedBase();
		expect(
			failingChecks({ measure: { checks }, missing: [], data } as unknown as Parameters<typeof failingChecks>[0]),
		).toEqual(["em dashes (page 2 unread)"]);
	});
});

describe("a length the build can't reach", () => {
	const added = (item: { id: string }, factId: string, text: string) => ({
		add: { itemId: item.id, roleId: null, after: null, text, factIds: [factId] },
	});
	const SPARE = "Mentored two made-up junior developers through their first shipped title.";
	/** Two pages with the last one under its fill: every bullet of the fixture, and two facts not on the page. */
	const short = (longBullets = 3) => {
		const made = fixture(longBullets);
		made.setup.resumeRules = { ...made.setup.resumeRules, lastPageFill: 1 };
		return made;
	};
	const onlyPageFacts = (made: ReturnType<typeof fixture>) => {
		const cited = new Set(JSON.stringify(made.draft).match(/f-\d+/g));
		made.setup.facts = made.setup.facts.filter((fact) => cited.has(fact.id));
	};

	it("stops before asking the writer when one bullet an entry is still too long, after one extra render", async () => {
		const { setup, draftStep } = fixture(5);
		setup.pageTarget = 1;

		const failure = (await fitDraft(context({ setup, draft: draftStep })).catch((error: unknown) => error)) as Error;

		expect(failure).toBeInstanceOf(StepFailed);
		// The pages left once every bullet it may remove is gone: the length that works.
		const message = nothingToRemove({ pages: 2, target: 1, from: "account" });
		expect(message).toBe(
			"The resume runs to 2 pages with nothing left this build may remove, and its length is set to 1. Raise Resume length in Settings → Preferences, or shorten the parts a build doesn't change, such as education, custom sections and the sidebar. Then choose Start over.",
		);
		expect(failure.message.startsWith(`${message} length (3 pages for a target of 1;`)).toBe(true);
		expect(writer.prompts).toHaveLength(0);
		expect(renders).toHaveBeenCalledTimes(2);
		// The extra render never reached the copy.
		expect(copy.writes).toHaveLength(1);
	}, 60_000);

	it("goes on to the writer when that extra render fails", async () => {
		const { setup, draftStep, long } = fixture(5);
		if (realRender)
			renders.mockImplementationOnce(realRender).mockRejectedValueOnce(new Error("A made-up render failure."));
		writer.next = [answer({ moves: [{ remove: long[4]?.id }, { remove: long[3]?.id }] })];
		expect(await output(fitDraft(context({ setup, draft: draftStep })))).toMatchObject({ measure: { pass: true } });
	}, 60_000);

	it("stops after two replies in a row that find nothing to remove", async () => {
		const { setup, draftStep } = fixture(7);
		writer.next = [answer({ moves: [] }), answer({ moves: [] })];
		await expect(fitDraft(context({ setup, draft: draftStep }))).rejects.toThrow(NOTHING_TO_REMOVE);
		expect(writer.prompts).toHaveLength(2);
		// Only a short resume is asked to confirm: its answer is what settles the length.
		expect(asked()[1]).not.toHaveProperty("confirmNoMoves");
	}, 60_000);

	it("accepts a short resume at once when every fact is on the page, without asking the writer", async () => {
		const made = short();
		onlyPageFacts(made);
		const fitted = await output(fitDraft(context({ setup: made.setup, draft: made.draftStep })));
		expect(fitted).toMatchObject({ lengthAccepted: true, tries: 0, moves: [], measure: { pass: false } });
		expect(writer.prompts).toHaveLength(0);
	}, 60_000);

	it("asks the writer when a fact is only on a project the layout leaves off the pages", async () => {
		const base = storedBase();
		for (const page of base.metadata.layout.pages) page.main = page.main.filter((id) => id !== "projects");
		copy.current = base;
		const made = fixture(5, base);
		const { setup, draftStep } = made;
		setup.resumeRules = { ...setup.resumeRules, lastPageFill: 1 };
		const [project] = base.sections.projects.items;
		if (!project) throw new Error("The sample resume changed");
		const spare = made.setup.facts.find((fact) => fact.id === "f-spare");
		if (!spare) throw new Error("The fixture changed");
		onlyPageFacts(made);
		setup.facts = [...setup.facts, spare];
		draftStep.draft.projects = [{ id: project.id, bullets: [{ id: "b-unseen", text: SPARE, factIds: ["f-spare"] }] }];
		writer.next = [answer({ moves: [] }), answer({ moves: [] })];
		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));
		expect(fitted).toMatchObject({ lengthAccepted: true, tries: 2 });
		const note = composeTargetingNote({ setup, draft: draftStep, fit_draft: fitted });
		const [page, off] = note.slice(note.indexOf("**On the page:**")).split("\n\n");
		expect(page).not.toContain("Mentored two made-up junior developers");
		expect(off).toContain("Mentored two made-up junior developers");
	}, 60_000);

	it("saves what the note's two lists of facts need after a try that added two facts and removed one", async () => {
		const { setup, draftStep, item, long } = short();
		const [removed] = long;
		if (!removed) throw new Error("The fixture changed");
		const HARBOR = "Built Harbor Tiles, a made-up level editor plugin, used by a fictional modding community.";
		draftStep.targeting.leftOff = [
			{ factId: "f-spare", why: "Not about combat" },
			{ factId: "f-harbor", why: "A plugin, not a game" },
		];
		writer.next = [
			answer({ moves: [added(item, "f-spare", SPARE), added(item, "f-harbor", HARBOR), { remove: removed.id }] }),
			answer({ moves: [] }),
			answer({ moves: [] }),
		];
		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));
		expect(fitted.moves).toHaveLength(3);
		const note = composeTargetingNote({ setup, draft: draftStep, fit_draft: fitted });
		const [page = "", off = ""] = note.slice(note.indexOf("**On the page:**")).split("\n\n");
		for (const name of ["Mentored two made-up junior", "Built Harbor Tiles"]) expect(page).toContain(name);
		expect(page).not.toContain("Made-up result 0");
		expect(off).toBe('**Left off:** "Made-up result 0: rebuilt the fictional asset pipeline\u2026"');
		expect(note).not.toContain("Not about combat");
	}, 60_000);

	it("counts a fact the AI limit left unsent as one still to use", async () => {
		const made = short();
		onlyPageFacts(made);
		const big = { id: "f-big", text: "A made-up result. ".repeat(400), category: "accomplishment", group: null };
		made.setup.facts = [...made.setup.facts, big];
		store.limits = { buildFactChars: 4000 };
		writer.next = [answer({ moves: [] }), answer({ moves: [] })];
		const fitted = await output(fitDraft(context({ setup: made.setup, draft: made.draftStep })));
		expect(asked()[0]?.factsNotOnPage).toEqual([]);
		expect(fitted).toMatchObject({ lengthAccepted: true, tries: 2 });
	}, 60_000);

	it("accepts a short resume on the second empty reply in a row, having asked to confirm", async () => {
		const { setup, draftStep } = short();
		writer.next = [answer({ moves: [] }), answer({ moves: [] })];
		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));
		const [first, second] = asked();
		expect(first).not.toHaveProperty("confirmNoMoves");
		expect(second?.confirmNoMoves).toBe(true);
		expect(fitted).toMatchObject({ lengthAccepted: true, tries: 2, measure: { pass: false } });
	}, 60_000);

	it("puts a bullet the writer adds after one empty reply on the page, and starts counting again", async () => {
		const { setup, draftStep, item } = short(1);
		writer.next = [
			answer({ moves: [] }),
			answer({ moves: [added(item, "f-spare", SPARE)] }),
			// The last try: refused, so the resume is still short and nothing settled it.
			answer({ moves: [{ remove: "b-unknown" }] }),
		];
		const failure = (await fitDraft(context({ setup, draft: draftStep })).catch((error: unknown) => error)) as Error;
		expect(writtenBullets()[0]).toBe(SPARE);
		expect(asked()[2]).not.toHaveProperty("confirmNoMoves");
		expect(failure.message).toMatch(
			/^The resume is still too short after three tries: 2 pages for a length of 2, the last page \d+% full\. Retry asks again\. Or add facts in Career → Knowledge or lower Resume length in Settings → Preferences, then choose Start over\. length \(/,
		);
	}, 60_000);

	it("never accepts a resume with no bullet on it", async () => {
		const { setup, draftStep } = short();
		for (const item of draftStep.draft.experience) item.bullets = [];
		draftStep.draft.projects = [];
		writer.next = [1, 2, 3].map(() => answer({ moves: [] }));
		await expect(fitDraft(context({ setup, draft: draftStep }))).rejects.toThrow(
			/^The resume is still too short after three tries: /,
		);
		expect(writer.prompts).toHaveLength(FIT_TRIES);
	}, 60_000);

	it("never accepts one whose bullets sit in a section the layout leaves off the pages", async () => {
		const base = storedBase();
		const [item] = base.sections.experience.items;
		if (!item) throw new Error("The sample resume changed");
		Object.assign(item, { period: "2001 - 2002", dates: undefined });
		const { setup, draftStep } = fixture(3, base);
		const hidden = structuredClone(base);
		for (const page of hidden.metadata.layout.pages)
			page.main = page.main.filter((id) => id !== "experience" && id !== "projects");
		copy.current = hidden;
		// No title line is missing from the pages: the one job ended before the earliest role to show.
		setup.resumeRules = { ...setup.resumeRules, earliestRole: "2010-01" };
		writer.next = [1, 2, 3].map(() => answer({ moves: [] }));
		await expect(fitDraft(context({ setup, draft: draftStep }))).rejects.toThrow(
			/^The resume is still too short after three tries: /,
		);
	}, 60_000);

	type Reply = "empty" | "unreadable" | "refused" | "kept";
	const REPLIES: Reply[] = ["empty", "unreadable", "refused", "kept"];
	const sequences = REPLIES.flatMap((a) => REPLIES.flatMap((b) => REPLIES.map((c) => [a, b, c])));
	/** What the rule says for three replies when no move changes what the pages measure: how it ends, after how many. */
	const expected = (replies: Reply[]) => {
		if (replies[0] === "empty" && replies[1] === "empty") return { settled: true, tries: 2 };
		return { settled: replies[2] === "empty", tries: 3 };
	};
	it.each(["too long", "too short", "short beside a break", "short with no bullet"] as const)(
		"settles only on two empty replies in a row or one on the last try, for every order of replies (%s)",
		async (state) => {
			const { setup, draftStep, item } = short();
			for (const n of [1, 2, 3])
				setup.facts.push({ id: `f-more-${n}`, text: `${SPARE} (${n})`, category: "accomplishment", group: null });
			if (!realRender) throw new Error("No renderer");
			const base = storedBase();
			const real = await realRender({ data: applyDraft(base, draftStep.draft), targetPages: 2 });
			const { checks } = real.measure;
			const measured = (pageCount: number) => ({
				...real,
				lists: state === "short with no bullet" ? [] : real.lists,
				measure: {
					pass: false,
					checks: {
						...checks,
						length: { ...checks.length, pass: false, pageCount, targetPages: 2, lastPageFill: 0.5 },
						pageBreaks: { ...checks.pageBreaks, pass: state !== "short beside a break" },
					},
				},
			});
			for (const replies of sequences) {
				writer.prompts = [];
				writer.next = replies.map((reply, n) =>
					answer(
						{
							empty: { moves: [] },
							unreadable: "No moves, sorry.",
							refused: { moves: [{ remove: "b-unknown" }] },
							kept: { moves: [added(item, `f-more-${n + 1}`, `${SPARE} (${n + 1})`)] },
						}[reply],
					),
				);
				let render = 0;
				// Too long, the second render is the shortest it can be: within the target, so the writer is asked.
				renders.mockImplementation(async () => measured(state === "too long" && ++render !== 2 ? 3 : 2));

				const ended = await output(fitDraft(context({ setup, draft: draftStep }))).catch((error: Error) => error);

				const { settled, tries } = expected(replies);
				const label = replies.join(", ");
				if (state === "too long")
					expect((ended as Error).message, label).toContain(settled ? NOTHING_TO_REMOVE : STILL_TOO_LONG);
				else if (state === "too short" && settled) {
					expect(ended, label).toMatchObject({ lengthAccepted: true, tries, measure: { pass: false } });
				} else {
					const facts = { pages: 2, target: 2, from: undefined, lastPageFill: 0.5 };
					expect((ended as Error).message, label).toContain(
						state === "short beside a break" ? LAYOUT_FAILS : stillTooShort(facts),
					);
				}
				const asks = state === "too long" || state === "too short" ? tries : FIT_TRIES;
				expect(writer.prompts, label).toHaveLength(asks);
			}
		},
		60_000,
	);
});

describe("fit_editor", () => {
	const editorOutput = (values: Partial<EditorOutput>): EditorOutput =>
		({
			changed: false,
			visual: "pass",
			problems: [],
			seen: "text",
			findings: [],
			rewrites: [],
			swap: null,
			projects: [],
			requirements: [],
			gaps: [],
			operationIds: ["op-editor"],
			...values,
		}) as EditorOutput;

	it("returns fit_draft's output without rendering when the editor changed nothing and the pages passed", async () => {
		const { setup, draftStep } = fixture(3);
		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));
		copy.writes = [];

		const again = await output(
			fitEditor(context({ setup, draft: draftStep, fit_draft: fitted, editor: editorOutput({ draft: fitted.draft }) })),
		);

		expect(again).toBe(fitted);
		expect(copy.writes).toHaveLength(0);
		expect(writer.prompts).toHaveLength(0);
	}, 60_000);

	it("makes one try for the editor's page problems even when the measure passes", async () => {
		const { setup, draftStep, long } = fixture(3);
		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));
		writer.next = [answer({ moves: [] })];

		const again = await output(
			fitEditor(
				context({
					setup,
					draft: draftStep,
					fit_draft: fitted,
					editor: editorOutput({ draft: fitted.draft, visual: "fail", problems: ["page 2: a made-up gap"] }),
				}),
			),
		);

		expect(asked()[0]?.editorProblems).toEqual(["page 2: a made-up gap"]);
		expect(again).toMatchObject({ tries: 1, editorProblems: ["page 2: a made-up gap"], measure: { pass: true } });
		expect(copy.writes.at(-1)?.aiOperationIds).toEqual(expect.arrayContaining(["op-draft", "op-editor"]));
		expect(writtenBullets()).toContain(long[2]?.text);
	}, 60_000);

	it("applies the moves that pass and refuses the one that breaks a rule", async () => {
		const { setup, draftStep, long } = withNumber(6, "skill", [3]);
		// What fit_draft passed; the editor's draft is longer.
		const fitted = { operationIds: ["op-draft"], draft: fixture(3).draft } as FitOutput;
		writer.next = [
			answer({ moves: [{ remove: long[3]?.id }, { remove: long[4]?.id }, { remove: long[5]?.id }] }),
			answer({ moves: [{ remove: long[2]?.id }] }),
		];
		const editor = editorOutput({ draft: draftStep.draft, changed: true });

		const again = await output(fitEditor(context({ setup, draft: draftStep, fit_draft: fitted, editor })));

		expect(asked()[1]?.refusal).toEqual([
			expect.objectContaining({ rule: expect.stringContaining(`Keep "${long[3]?.id}".`) }),
		]);
		expect(again.moves).toEqual([{ remove: long[4]?.id }, { remove: long[5]?.id }, { remove: long[2]?.id }]);
		expect(writtenBullets()).toContain(long[3]?.text);
	}, 60_000);

	it("writes and measures the editor's changed draft", async () => {
		const { setup, draftStep, long } = fixture(3);
		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));
		const draft = structuredClone(fitted.draft);
		const target = draft.experience[0]?.bullets.find((bullet) => bullet.id === long[2]?.id);
		if (!target) throw new Error("No bullet");
		target.text = longBullet(2).replace("rebuilt", "rewrote");
		copy.writes = [];

		const again = await output(
			fitEditor(
				context({ setup, draft: draftStep, fit_draft: fitted, editor: editorOutput({ draft, changed: true }) }),
			),
		);

		expect(again.draft).toEqual(draft);
		expect(copy.writes).toHaveLength(1);
		expect(writtenBullets()).toContain(target.text);
	}, 60_000);

	it("counts the try for the editor's problems among the three, and writes no move it refused", async () => {
		const { setup, draftStep, long, item } = fixture(3);
		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));
		// The editor's draft is a page over: three long bullets more than fit_draft passed.
		const draft = structuredClone(fitted.draft);
		const extra = fixture(7).long.slice(3);
		draft.experience[0]?.bullets.push(...extra);
		setup.facts = [
			...setup.facts,
			...extra.map((bullet, n) => ({
				id: bullet.factIds[0] ?? `f-extra-${n}`,
				text: bullet.text,
				category: "accomplishment",
				group: null,
			})),
		];
		copy.writes = [];
		writer.next = [
			// A kept bullet written again: refused, never written.
			answer({
				moves: [
					{
						add: {
							itemId: item.id,
							roleId: null,
							after: null,
							text: "Rebuilt a made-up pipeline faster.",
							factIds: long[0]?.factIds,
						},
					},
				],
			}),
			answer({ moves: [] }),
			answer({ moves: [] }),
			answer({ moves: [{ remove: long[0]?.id }] }),
		];

		await expect(
			fitEditor(
				context({
					setup,
					draft: draftStep,
					fit_draft: fitted,
					editor: editorOutput({ draft, changed: true, visual: "fail", problems: ["page 3: made-up overflow"] }),
				}),
			),
		).rejects.toThrow(NOTHING_TO_REMOVE);
		expect(writer.prompts).toHaveLength(FIT_TRIES);
		expect(asked()[0]?.editorProblems).toEqual(["page 3: made-up overflow"]);
		expect(copy.writes).toHaveLength(1);
		expect(JSON.stringify(copy.writes)).not.toContain("Rebuilt a made-up pipeline faster.");
	}, 60_000);

	const shortFit = async (values: { everyFactOnPage: boolean }) => {
		const made = fixture(3);
		made.setup.resumeRules = { ...made.setup.resumeRules, lastPageFill: 1 };
		if (values.everyFactOnPage)
			made.setup.facts = made.setup.facts.filter((fact) => !["f-spare", "f-harbor"].includes(fact.id));
		writer.next = [answer({ moves: [] }), answer({ moves: [] })];
		const fitted = await output(fitDraft(context({ setup: made.setup, draft: made.draftStep })));
		expect(fitted.lengthAccepted).toBe(true);
		writer.next = [];
		writer.prompts = [];
		return { ...made, fitted };
	};

	it("accepts the editor's changed draft at once when fit_draft had accepted its short length", async () => {
		const { setup, draftStep, fitted } = await shortFit({ everyFactOnPage: false });
		const draft = structuredClone(fitted.draft);
		const [first] = draft.experience[0]?.bullets ?? [];
		if (!first) throw new Error("No bullet");
		first.text = `${first.text} In a made-up way.`;
		const again = await output(
			fitEditor(
				context({ setup, draft: draftStep, fit_draft: fitted, editor: editorOutput({ draft, changed: true }) }),
			),
		);
		expect(again).toMatchObject({ draft, lengthAccepted: true, tries: 0, measure: { pass: false } });
		expect(writer.prompts).toHaveLength(0);
	}, 60_000);

	it("still makes the try for the editor's problems on an accepted length, and keeps it when nothing moves", async () => {
		const { setup, draftStep, fitted } = await shortFit({ everyFactOnPage: false });
		writer.next = [answer({ moves: [] })];
		const editor = editorOutput({ draft: fitted.draft, visual: "fail", problems: ["page 2: a made-up gap"] });
		const again = await output(fitEditor(context({ setup, draft: draftStep, fit_draft: fitted, editor })));
		expect(asked()[0]?.editorProblems).toEqual(["page 2: a made-up gap"]);
		expect(again).toMatchObject({ lengthAccepted: true, tries: 1 });
	}, 60_000);

	it("drops the acceptance once the draft reaches its length", async () => {
		const { setup, draftStep, fitted } = await shortFit({ everyFactOnPage: false });
		setup.resumeRules = { ...setup.resumeRules, lastPageFill: 0.5 };
		const draft = structuredClone(fitted.draft);
		const [first] = draft.experience[0]?.bullets ?? [];
		if (!first) throw new Error("No bullet");
		first.text = `${first.text} In a made-up way.`;
		const editor = editorOutput({ draft, changed: true });
		const again = await output(fitEditor(context({ setup, draft: draftStep, fit_draft: fitted, editor })));
		expect(again.measure.pass).toBe(true);
		expect(again).not.toHaveProperty("lengthAccepted");
	}, 60_000);

	/** A resume that fits, whose editor asked for a shorter page: the removals it keeps leave the last page too short. */
	const cutTooShort = async (everyFactOnPage: boolean) => {
		const { setup, draftStep, long } = fixture(3);
		if (everyFactOnPage) setup.facts = setup.facts.filter((fact) => !["f-spare", "f-harbor"].includes(fact.id));
		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));
		expect(fitted.measure.pass).toBe(true);
		const editor = editorOutput({ draft: fitted.draft, visual: "fail", problems: ["page 1: too dense"] });
		writer.next = [
			answer({ moves: [{ remove: long[2]?.id }, { remove: long[1]?.id }] }),
			answer({ moves: [] }),
			answer({ moves: [] }),
		];
		const again = await output(fitEditor(context({ setup, draft: draftStep, fit_draft: fitted, editor })));
		return { again, long };
	};

	it("asks again when the removals it kept on a resume that fitted leave the last page too short", async () => {
		const { again, long } = await cutTooShort(false);
		expect(asked()[0]?.failingChecks).toEqual([]);
		expect(asked()[1]?.failingChecks).toEqual([expect.stringMatching(/^length \(2 pages for a target of 2;/)]);
		// The removal wasn't an empty reply: the writer says twice that nothing belongs before the length is settled.
		expect(asked()[1]).not.toHaveProperty("confirmNoMoves");
		expect(asked()[2]?.confirmNoMoves).toBe(true);
		expect(again).toMatchObject({
			lengthAccepted: true,
			tries: 3,
			moves: [2, 1].map((n) => ({ remove: long[n]?.id })),
		});
	}, 60_000);

	it("accepts them at once when no other fact is left to put there", async () => {
		const { again } = await cutTooShort(true);
		expect(writer.prompts).toHaveLength(1);
		expect(again).toMatchObject({ lengthAccepted: true, tries: 1 });
	}, 60_000);

	it("scores the bullets it added without rewriting them, and none when it added none", async () => {
		const { setup, draftStep, draft } = fixture(3);
		const fitted = await output(fitDraft(context({ setup, draft: draftStep })));
		expect(fitted).not.toHaveProperty("writing");
		const editor = editorOutput({ draft: fitted.draft, visual: "fail", problems: ["page 2: a made-up gap"] });
		const text = "Mentored two made-up junior developers, a pivotal role.";
		const add = { itemId: draft.projects.at(-1)?.id, roleId: null, after: null, text, factIds: ["f-spare"] };
		writer.next = [answer({ moves: [{ add }] })];

		const again = await output(fitEditor(context({ setup, draft: draftStep, fit_draft: fitted, editor })));

		expect(writer.prompts).toHaveLength(1);
		expect(JSON.stringify(again.draft)).toContain(text);
		expect(again.support).toMatchObject({ checked: 1, dropped: [], error: null });
		// The checker's request isn't a source of the resume's text.
		expect(again.operationIds).toEqual(["op-draft", "op-editor", expect.any(String)]);
		expect(again.writing).toEqual({
			error: null,
			texts: [
				{
					id: "fit-1",
					text,
					before: { score: 20, label: "some patterns" },
					after: { score: 20, label: "some patterns" },
					flagged: true,
					changed: false,
					left: "added to fit the pages, so it was scored and not rewritten",
					refusal: null,
				},
			],
		});

		writer.next = [answer({ moves: [] })];
		const same = await output(fitEditor(context({ setup, draft: draftStep, fit_draft: fitted, editor })));
		expect(same).not.toHaveProperty("writing");
		expect(same).not.toHaveProperty("support");
	}, 60_000);
});
