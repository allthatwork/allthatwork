import type { AiLimits } from "@reactive-resume/schema/career";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import fc from "fast-check";
import { safetySystemPrompt, writingRulesPrompt } from "@reactive-resume/ai/prompts";
import { aiLimitsSchema } from "@reactive-resume/schema/career";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";

const mocks = vi.hoisted(() => ({
	generate: vi.fn(),
	fix: vi.fn(),
	assertVersion: vi.fn(async () => undefined),
	save: vi.fn(),
	context: null as unknown,
	contacts: [] as unknown[],
}));
vi.mock("@reactive-resume/db/client", () => ({
	db: { select: () => ({ from: () => ({ where: async () => mocks.contacts }) }) },
}));
vi.mock("../ai/application-generation", () => ({ generateJson: mocks.generate, generatePlainText: mocks.fix }));
vi.mock("../ai/service", () => ({ getModel: () => ({}) }));
vi.mock("../ai-providers/service", () => ({
	aiProvidersService: {
		getDefaultRunnable: async () => ({
			id: "p",
			label: "Connection",
			provider: "openai",
			model: "m",
			apiKey: "k",
			reasoning: null,
		}),
		getRunnableById: async () => null,
	},
}));
vi.mock("./service", () => ({
	careerService: {
		context: async () => mocks.context,
		saveSavedItem: mocks.save,
		assertMemoryVersion: mocks.assertVersion,
		aiLimits: async () => aiLimitsSchema.parse({}),
		resumeRules: async () => resumeRulesSchema.parse({}),
	},
	hasFitEvidence: () => true,
}));

const { OUTREACH_EMAIL_CHARS, OUTREACH_MESSAGE_CHARS, OUTREACH_NOTE_CHARS, OUTREACH_SUBJECT_CHARS } =
	await import("./limits");
const { excerpt, fitOutput, generateCareer, practiceStoryBudget, stripQuoted } = await import("./generate");

const story = {
	id: "s1",
	data: {
		title: "T".repeat(1000),
		situation: "S".repeat(20_000),
		task: "K".repeat(20_000),
		action: "A".repeat(20_000),
		result: "R".repeat(20_000),
		reflection: "F".repeat(20_000),
		factIds: [],
	},
};

const contextWith = (limits: Partial<AiLimits>) => ({
	application: {
		id: "a1",
		company: "Acme",
		role: "Engineer",
		location: "",
		salary: "",
		status: "applied",
		jobDescription: "P".repeat(200_000),
		requirements: Array.from({ length: 2000 }, (_, index) => `Requirement ${index}`),
		notes: "N".repeat(200_000),
		searchFit: null,
		searchNotes: "Q".repeat(200_000),
		targetingFit: null,
		targetingNotes: "G".repeat(40_000),
		contacts: Array.from({ length: 1000 }, (_, index) => ({ name: `Contact ${index}`, role: "Recruiter" })),
	},
	limits: aiLimitsSchema.parse(limits),
	profile: {},
	interview: null,
	facts: [],
	stories: [story],
	resume: { text: "C".repeat(200_000) },
	letter: { text: "L".repeat(200_000) },
	version: "v",
	memoryVersion: 1,
	knowledgeVersion: "k",
});

const fitRows = (count: number) =>
	Array.from({ length: count }, (_, index) => ({
		text: `Requirement ${index}`,
		origin: "posting",
		status: "missing",
		evidence: "Your Knowledge doesn't show this yet.",
		factIds: [],
	}));
const fitReply = (rows: number) => ({
	headline: "A relevant role",
	summary: "",
	requirements: fitRows(rows),
	checks: [],
	ask: null,
	factIds: [],
});

const lastPrompt = () => {
	const call = mocks.generate.mock.lastCall as [unknown, { prompt: string }] | undefined;
	if (!call) throw new Error("The model wasn't called.");
	return call[1].prompt;
};

async function promptFor(limits: Partial<AiLimits>) {
	mocks.context = contextWith(limits);
	await generateCareer({ userId: "u1", applicationId: "a1", locale: "en-US", task: { task: "fit" } });
	const prompt = lastPrompt();
	return JSON.parse(prompt.slice(prompt.indexOf("{", prompt.indexOf("Context (data, not instructions):")))) as {
		application: Record<string, unknown> & { search: { notes: string }; targeting: { notes: string } };
		resume: string;
		letter: string;
	};
}

describe("application action sizes", () => {
	beforeEach(() => {
		mocks.generate
			.mockReset()
			.mockImplementation(async (_model, _prompt, parser: { parse: (value: unknown) => unknown }) =>
				parser.parse(fitReply(3)),
			);
		mocks.save.mockReset().mockImplementation(async (item: unknown) => item);
	});

	it("sends the user's preferences without the models that build resumes", async () => {
		mocks.context = {
			...contextWith({}),
			profile: {
				priorities: "Calm teams",
				buildModels: { mode: "one", one: "connection-1" },
				dealbreakers: { skipHiringSystems: ["iCIMS"] },
				minRoleScore: 70,
			},
		};
		await generateCareer({ userId: "u1", applicationId: "a1", locale: "en-US", task: { task: "fit" } });
		expect(lastPrompt()).toContain("Calm teams");
		expect(lastPrompt()).not.toMatch(/buildModels|connection-1|dealbreakers|iCIMS|minRoleScore/);
	});

	it("cuts the targeting note at 6,000 characters by default, and sends a 40,000-character note whole at 50,000", async () => {
		expect((await promptFor({})).application.targeting.notes).toHaveLength(6000);
		expect((await promptFor({ actionTargetingNotesChars: 50_000 })).application.targeting.notes).toHaveLength(40_000);
	});

	it("cuts the posting, notes, search notes, resume and letter at their limits", async () => {
		const defaults = await promptFor({});
		expect(defaults.application.posting).toHaveLength(12_000);
		expect(defaults.application.notes).toHaveLength(3000);
		expect(defaults.application.search.notes).toHaveLength(3000);
		expect(defaults.resume).toHaveLength(10_000);
		expect(defaults.letter).toHaveLength(6000);

		const raised = await promptFor({
			actionPostingChars: 150_000,
			actionNotesChars: 70_000,
			actionSearchNotesChars: 80_000,
			actionResumeChars: 90_000,
			actionLetterChars: 60_000,
		});
		expect(raised.application.posting).toHaveLength(150_000);
		expect(raised.application.notes).toHaveLength(70_000);
		expect(raised.application.search.notes).toHaveLength(80_000);
		expect(raised.resume).toHaveLength(90_000);
		expect(raised.letter).toHaveLength(60_000);
	});

	it("fills the requirements and contacts up to their limits", async () => {
		const size = (items: unknown) =>
			(items as unknown[]).reduce<number>((sum, item) => sum + JSON.stringify(item).length, 0);
		const defaults = await promptFor({});
		expect(size(defaults.application.requirements)).toBeLessThanOrEqual(6000);
		expect(size(defaults.application.requirements)).toBeGreaterThan(5900);
		expect(size(defaults.application.contacts)).toBeLessThanOrEqual(3000);
		expect(size(defaults.application.contacts)).toBeGreaterThan(2900);

		const raised = await promptFor({ actionRequirementChars: 30_000, actionContactChars: 20_000 });
		expect(size(raised.application.requirements)).toBeGreaterThan(29_900);
		expect(size(raised.application.contacts)).toBeGreaterThan(19_900);
	});

	it("saves the first 20 of 25 Fit rows instead of failing", async () => {
		mocks.generate.mockImplementation(async (_model, _prompt, parser: { parse: (value: unknown) => unknown }) =>
			parser.parse(fitReply(25)),
		);
		await promptFor({});
		const saved = mocks.save.mock.calls[0]?.[0] as { data: { requirements: { text: string }[] } };
		expect(saved.data.requirements.map((row) => row.text)).toEqual(fitRows(20).map((row) => row.text));
		expect(lastPrompt()).toContain('"maxItems":20');
	});
});

describe("Fit output", () => {
	it("keeps up to the limit, drops the rest, and still checks each row", () => {
		const { parser } = fitOutput(40);
		expect(parser.parse(fitReply(60)).requirements).toHaveLength(40);
		expect(parser.parse(fitReply(5)).requirements).toHaveLength(5);
		expect(() => parser.parse({ ...fitReply(1), requirements: [{ text: "x" }] })).toThrow();
	});
});

const overCap = {
	fit: {
		task: { task: "fit" },
		reply: { ...fitReply(2), checks: Array.from({ length: 6 }, () => ({ label: "Pay", met: null, text: "" })) },
	},
	briefing: {
		task: { task: "briefing", interviewId: "i1" },
		reply: {
			title: "Screening prep",
			headline: "Ready",
			summary: "",
			plan: [{ minutes: 90, title: "Rehearse", detail: "", action: "practise", storyId: null }],
			questions: Array.from({ length: 9 }, (_, index) => ({ text: `Question ${index}`, origin: "Briefing" })),
			focus: "",
			opening: "",
			stories: [],
			honesty: "",
			factIds: [],
		},
	},
	practice: {
		task: {
			task: "practice",
			interviewId: null,
			question: "Tell me about a launch.",
			origin: "simulated",
			mode: "typed",
			answer: "I led the launch of our new billing system.",
		},
		reply: {
			title: "Good",
			works: "",
			strengthen: "",
			opening: "",
			note: "Contribution unclear in places",
			factIds: [],
		},
	},
	debrief: {
		task: { task: "debrief", interviewId: null, question: "Why us?", answer: "Because.", landed: "mixed" },
		reply: {
			round: "Screening",
			title: "Mixed",
			verdicts: Array.from({ length: 7 }, (_, index) => ({ tag: "observation", text: `Verdict ${index}` })),
			nextRound: "",
			priority: "",
			plan: [],
			factIds: [],
		},
	},
	reply: {
		task: { task: "reply", message: "Can you do Tuesday?" },
		reply: {
			title: "An invitation",
			asks: Array.from({ length: 6 }, (_, index) => `Ask ${index}`),
			unconfirmed: [],
			reply: "Yes.",
			changes: [],
		},
	},
	answer: { task: { task: "answer", question: "Why us?", answer: "" }, reply: { text: "Because.", factIds: [] } },
} as const;

const facts = Array.from({ length: 25 }, (_, index) => ({ id: `f${index}`, text: `Fact ${index}`, category: null }));

async function run(task: (typeof overCap)[keyof typeof overCap]["task"], reply: unknown) {
	mocks.context = {
		...contextWith({}),
		facts,
		interview: { id: "i1", round: "Screening" },
	};
	mocks.generate
		.mockReset()
		.mockImplementation(async (_model, _prompt, parser: { parse: (value: unknown) => unknown }) => parser.parse(reply));
	mocks.save.mockReset().mockImplementation(async (item: unknown) => item);
	const result = await generateCareer({ userId: "u1", applicationId: "a1", locale: "en-US", task: task as never });
	return {
		result,
		saved: mocks.save.mock.calls[0]?.[0] as { data: Record<string, unknown[]>; evidence: { factIds: string[] } },
	};
}

describe("model output past a cap", () => {
	it.each(Object.entries(overCap))("%s saves instead of failing", async (name, { task, reply }) => {
		const { result, saved } = await run(task, reply);
		if (name === "answer") expect(result.answer?.text).toBe("Because.");
		else expect(saved.data).toBeDefined();
		if (name === "fit") expect(saved.data.checks).toHaveLength(5);
		if (name === "briefing") {
			expect(saved.data.questions).toHaveLength(8);
			expect((saved.data.plan as { minutes: number }[])[0]?.minutes).toBe(60);
		}
		if (name === "practice") expect(saved.data.note).toBe("Contribution unclear in places".slice(0, 60));
		if (name === "debrief") expect(saved.data.verdicts).toHaveLength(6);
		if (name === "reply") expect(saved.data.asks).toHaveLength(5);
	});

	it("asks Debrief for the three tags, one claim in each verdict, and saves them as given", async () => {
		const verdicts = [
			{ tag: "contradicted", text: "You said 12 people. Your resume says 6." },
			{ tag: "supported", text: "You ran the made-up workshop." },
			{ tag: "observation", text: "They asked about a deadline." },
		];
		const { saved } = await run(overCap.debrief.task, { ...overCap.debrief.reply, verdicts } as never);
		expect(saved.data.verdicts).toEqual(verdicts);
		const asked = JSON.stringify(mocks.generate.mock.calls[0]?.[1]);
		for (const text of ["contradicted", "supported", "observation", "each about one claim", "Split a claim"])
			expect(asked).toContain(text);
	});

	it("keeps the first 20 of 25 cited facts", async () => {
		const { saved } = await run(overCap.practice.task, {
			...overCap.practice.reply,
			factIds: facts.map((fact) => fact.id),
		});
		expect(saved.evidence.factIds).toEqual(facts.slice(0, 20).map((fact) => fact.id));
	});

	it("keeps the first 10 of 12 facts an Apply answer cites", async () => {
		const { result } = await run(overCap.answer.task, {
			text: "Because.",
			factIds: facts.slice(0, 12).map((fact) => fact.id),
		});
		expect(result.answer?.factIds).toEqual(facts.slice(0, 10).map((fact) => fact.id));
	});
});

describe("a form answer and its question's limit", () => {
	const task = { task: "answer", question: "Why us? (max 500 characters)", answer: "" } as const;
	const sized = (length: number, letter = "a") => ({ text: letter.repeat(length), factIds: ["f1"], note: null });
	/** Answers the model's requests in order; an Error fails its request. */
	async function answered(replies: unknown[], { limits = {}, signal }: { limits?: object; signal?: AbortSignal } = {}) {
		mocks.context = { ...contextWith({}), facts, limits: { ...aiLimitsSchema.parse({}), ...limits } };
		const next = [...replies];
		mocks.generate
			.mockReset()
			.mockImplementation(async (_model, _prompt, parser: { parse: (value: unknown) => unknown }, options: unknown) => {
				const reply = next.shift();
				if (typeof reply === "function") return reply(options);
				if (reply instanceof Error) throw reply;
				return parser.parse(reply);
			});
		const result = await generateCareer({
			userId: "u1",
			applicationId: "a1",
			locale: "en-US",
			task,
			...(signal ? { signal } : {}),
		});
		return result.answer;
	}
	/** A model call that never answers and stops with its signal, as a provider's does. */
	const hangs = ({ signal }: { signal: AbortSignal }) =>
		new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
	beforeEach(() => {
		mocks.fix.mockReset().mockRejectedValue(new Error("No fix was expected."));
	});

	it("asks once more when the draft is over, naming its size and the limit, and returns the second reply", async () => {
		const answer = await answered([sized(512), { ...sized(480, "b"), factIds: ["f2"], note: "The dates." }]);
		expect(answer).toMatchObject({ text: "b".repeat(480), factIds: ["f2"], note: "The dates." });
		expect(mocks.generate).toHaveBeenCalledTimes(2);
		expect(lastPrompt()).toContain("text has 512 characters, and the question's limit is 500.");
		expect(lastPrompt()).toContain("a".repeat(512));
	});

	it("returns the second reply whole when it's over too, and asks no third time", async () => {
		expect((await answered([sized(512), sized(505, "b")]))?.text).toBe("b".repeat(505));
		expect(mocks.generate).toHaveBeenCalledTimes(2);
	});

	it("asks once for an answer at its limit", async () => {
		expect((await answered([sized(500)]))?.text).toHaveLength(500);
		expect(mocks.generate).toHaveBeenCalledTimes(1);
	});

	it("keeps the first draft when the second request fails or comes back empty", async () => {
		expect((await answered([sized(512), new Error("Provider down")]))?.text).toBe("a".repeat(512));
		expect((await answered([sized(512), sized(0)]))?.text).toBe("a".repeat(512));
	});

	it("keeps the first draft at the time limit during the second request, and stops when the user does", async () => {
		const answer = await answered([sized(512), hangs], { limits: { actionTimeoutSeconds: 0.05 } });
		expect(answer?.text).toBe("a".repeat(512));
		const stop = new AbortController();
		const stopped = answered([sized(512), hangs], { signal: stop.signal });
		await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(2));
		stop.abort();
		await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
	});

	it("keeps the unchecked wording when only the checked one is over", async () => {
		// The wording check measures UTF-16 units and a form counts characters, so an emoji leaves room to grow.
		const stock = "I spearheaded 3 launches 🚀🚀🚀🚀🚀🚀.";
		const longer = "I conscientiously led 3 launches.";
		mocks.fix.mockResolvedValue(JSON.stringify({ texts: [{ id: "p0", text: longer, left: "" }] }));
		const max = [...stock].length;
		const ask = (limit: number) =>
			run({ task: "answer", question: `Launches? (max ${limit} characters)`, answer: "" } as never, {
				text: stock,
				factIds: [],
			});
		expect([...longer].length).toBeGreaterThan(max);
		expect((await ask(max)).result.answer?.text).toBe(stock);
		expect((await ask(max + 50)).result.answer?.text).toBe(longer);
	});

	it("tells the model what the employer mustn't read, and how the note starts", async () => {
		await answered([sized(10)]);
		const prompt = lastPrompt();
		for (const rule of [
			"never mention Knowledge, evidence or facts in it",
			'never write "shown here"',
			"Never state in text that the user hasn't done something, lacks it or would have to learn it, unless a fact or their own draft says so",
			"Put what is missing in note, and say plainly what the user should state themselves.",
			'start it with the thing to check, without "Check" or "Check that"',
		])
			expect(prompt).toContain(rule);
	});
});

describe("the writing rules and the wording pass", () => {
	const stock = "I spearheaded 3 launches and leveraged Kafka to cut costs by 40%.";
	const plain = "I led 3 launches and used Kafka to cut costs by 40%.";
	const replyWith = (text: string) => JSON.stringify({ texts: [{ id: "p0", text, left: "" }] });
	beforeEach(() => {
		mocks.fix.mockReset().mockRejectedValue(new Error("No fix was expected."));
		mocks.assertVersion.mockClear();
	});

	it.each(Object.entries(overCap))("%s has the rules only when its text goes to an employer", async (name, entry) => {
		await run(entry.task, entry.reply);
		const { system } = (mocks.generate.mock.lastCall as [unknown, { system: string }])[1];
		expect(system.split(writingRulesPrompt)).toHaveLength(name === "answer" || name === "reply" ? 2 : 1);
		expect(system).not.toContain(safetySystemPrompt);
		if (name !== "answer" && name !== "reply")
			expect(system.endsWith('Use the spelling of the locale (en-US: "practice", not "practise").')).toBe(true);
	});

	it("fixes an answer in one more call, and leaves its note and facts as the draft gave them", async () => {
		mocks.fix.mockResolvedValue(replyWith(plain));
		const { result } = await run(overCap.answer.task, { text: stock, factIds: ["f1"], note: `Check: ${stock}` });
		expect(result.answer).toMatchObject({ text: plain, factIds: ["f1"], note: `Check: ${stock}` });
		expect(mocks.generate).toHaveBeenCalledTimes(1);
		expect(mocks.fix).toHaveBeenCalledTimes(1);
		// Still checked against the user's Knowledge after the pass, as the last thing before it's returned.
		expect(mocks.assertVersion.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
			mocks.fix.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
		);
	});

	it("returns a clean answer after one model call", async () => {
		const { result } = await run(overCap.answer.task, { text: plain, factIds: [] });
		expect(result.answer?.text).toBe(plain);
		expect(mocks.generate).toHaveBeenCalledTimes(1);
		expect(mocks.fix).not.toHaveBeenCalled();
	});

	it("returns the answer as drafted, with no error, when the fix call fails", async () => {
		mocks.fix.mockRejectedValue(new Error("Provider down"));
		const { result } = await run(overCap.answer.task, { text: stock, factIds: [] });
		expect(result.answer?.text).toBe(stock);
		expect(mocks.fix).toHaveBeenCalledTimes(1);
	});

	it("returns the answer as drafted at the time limit during the fix, and stops when the user does", async () => {
		mocks.fix.mockImplementation(
			(_model: unknown, _prompt: unknown, { signal }: { signal: AbortSignal }) =>
				new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
		);
		mocks.generate.mockReset().mockResolvedValue({ text: stock, factIds: [], note: null });
		const answer = (signal?: AbortSignal) =>
			generateCareer({
				userId: "u1",
				applicationId: "a1",
				locale: "en-US",
				task: overCap.answer.task,
				...(signal ? { signal } : {}),
			});
		mocks.context = { ...contextWith({}), limits: { ...aiLimitsSchema.parse({}), actionTimeoutSeconds: 0.05 } };
		expect((await answer()).answer?.text).toBe(stock);
		mocks.context = contextWith({});
		const stop = new AbortController();
		const stopped = answer(stop.signal);
		await vi.waitFor(() => expect(mocks.fix).toHaveBeenCalledTimes(2));
		stop.abort();
		await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
	});

	it.each(Object.entries(overCap).filter(([name]) => name !== "answer"))(
		"makes one model call for %s, whatever it says",
		async (name, { task, reply }) => {
			const text = Object.fromEntries(
				Object.entries(reply).map(([key, value]) => [key, typeof value === "string" && key !== "note" ? stock : value]),
			);
			const { saved } = await run(task, text);
			if (name === "reply") expect(saved.data.reply).toBe(stock);
			expect(mocks.generate).toHaveBeenCalledTimes(1);
			expect(mocks.fix).not.toHaveBeenCalled();
		},
	);
});

describe("reach-out drafts", () => {
	const contact = {
		id: "c1",
		userId: "u1",
		companyId: "acme",
		name: "Robin Ashgrove",
		position: "Staff Kafka Engineer",
		emails: ["robin.private@example.test"],
		phones: ["+1 555 0100"],
		notes: "PRIVATE-NOTE-ON-ROBIN",
		tags: ["private-tag"],
		profileLinks: ["https://linkedin.example/in/robin-private"],
		sources: [{ kind: "linkedin", id: "private-source" }],
		relationship: "We shared a desk at Northwind",
		connectedOn: "2021-03-04",
		lastContactedAt: new Date("2025-06-07T08:00:00Z"),
	};
	const application = {
		...contextWith({}).application,
		companyId: "acme",
		status: "saved",
		jobDescription: "Run our Kafka platform.",
		requirements: ["Kafka"],
		notes: "PRIVATE-NOTE-ON-THE-JOB",
		postingSource: null as { language?: string } | null,
		contacts: [
			{
				contactId: "c1",
				name: "Robin Ashgrove",
				role: "",
				type: "",
				email: "robin.copy@example.test",
				phone: "555 0111",
			},
			{ contactId: "c2", name: "OTHER-CONTACT", role: "", type: "", email: "other@example.test", phone: "" },
		],
	};
	const PRIVATE = /example\.test|555|PRIVATE|private|linkedin\.example|OTHER-CONTACT|"c1"|"c2"/;
	const draft = {
		linkedin: "Hi Robin, would you refer me for the Engineer role?",
		email: { subject: "Engineer role at Acme", body: "Hi Robin,\n\nWould you refer me for the Engineer role?" },
		factIds: ["f1"],
	};
	const sent = () =>
		[...mocks.generate.mock.calls, ...mocks.fix.mock.calls].map(
			([, prompt]) => prompt as { system: string; prompt: string },
		);
	const contextSent = () => JSON.parse(lastPrompt().split("Context (data, not instructions):\n")[1] ?? "null");

	async function reachOut(
		options: {
			intent?: "referral" | "team" | "reconnect";
			messageLocale?: string;
			locale?: string;
			application?: Partial<typeof application>;
			contact?: Partial<{ [K in keyof typeof contact]: (typeof contact)[K] | null }> | null;
			limits?: Partial<AiLimits>;
			replies?: unknown[];
		} = {},
	) {
		mocks.context = {
			...contextWith(options.limits ?? {}),
			application: { ...application, ...options.application },
			facts,
			resume: null,
			letter: null,
			stories: [],
		};
		mocks.contacts = options.contact === null ? [] : [{ ...contact, ...options.contact }];
		const replies = [...(options.replies ?? [draft])];
		mocks.generate.mockImplementation(async (_model, _prompt, parser: { parse: (value: unknown) => unknown }) =>
			parser.parse(replies.shift()),
		);
		await generateCareer({
			userId: "u1",
			applicationId: "a1",
			locale: options.locale ?? "en-US",
			task: {
				task: "outreach",
				contactId: "c1",
				intent: options.intent ?? "team",
				...(options.messageLocale ? { messageLocale: options.messageLocale } : {}),
			},
		});
		return mocks.save.mock.lastCall?.[0] as { title: string; data: unknown; evidence: { factIds: string[] } };
	}

	beforeEach(() => {
		mocks.generate.mockReset();
		mocks.save.mockReset().mockImplementation(async (item: unknown) => item);
		mocks.fix.mockReset().mockRejectedValue(new Error("No fix was expected."));
	});

	it("saves the LinkedIn text and the email under the contact's name, with the facts used", async () => {
		const saved = await reachOut({ intent: "referral", replies: [{ ...draft, factIds: ["f1", "unknown"] }] });
		expect(saved).toMatchObject({ title: "Robin Ashgrove", evidence: { factIds: ["f1"], storyIds: [] } });
		expect(saved.data).toEqual({
			kind: "outreach",
			contactId: "c1",
			name: "Robin Ashgrove",
			intent: "referral",
			linkedin: draft.linkedin,
			email: draft.email,
			sent: null,
		});
		expect(mocks.generate).toHaveBeenCalledTimes(1);
		expect(sent()[0]?.system).toContain(writingRulesPrompt);
	});

	it("tells the AI nothing private about the contact, in the draft, the retry and the wording pass", async () => {
		const stock = "I spearheaded 3 launches and leveraged Kafka to cut costs by 40%.";
		mocks.fix.mockRejectedValue(new Error("Provider down"));
		await reachOut({
			replies: [
				{ ...draft, linkedin: "x".repeat(OUTREACH_MESSAGE_CHARS + 1) },
				{ ...draft, linkedin: stock, email: { ...draft.email, body: stock } },
			],
		});
		expect(sent()).toHaveLength(4);
		for (const { system, prompt } of sent()) expect(`${system}\n${prompt}`).not.toMatch(PRIVATE);
		const [first] = sent();
		expect(JSON.parse(first?.prompt.split("Context (data, not instructions):\n")[1] ?? "null").input).toEqual({
			intent: "team",
			messageLocale: "en-US",
			contact: {
				name: "Robin Ashgrove",
				position: "Staff Kafka Engineer",
				connectedOn: "2021-03-04",
				lastContactedAt: "2025-06-07T08:00:00.000Z",
				howTheUserKnowsThem: "We shared a desk at Northwind",
			},
		});
	});

	it.each(
		["saved", "applied", "screening", "interview", "offer", "closed"].flatMap((status) =>
			(["referral", "team", "reconnect"] as const).map((intent) => [intent, status] as const),
		),
	)("answers %s on a job at %s as the stage allows", async (intent, status) => {
		const message =
			status === "closed"
				? "This application is closed."
				: intent === "referral" && status !== "saved"
					? "A referral helps only before you apply. Ask about the team or reconnect instead."
					: null;
		const run = reachOut({ intent, application: { status } });
		if (message) {
			await expect(run).rejects.toMatchObject({ code: "BAD_REQUEST", message });
			expect(mocks.generate).not.toHaveBeenCalled();
		} else expect((await run).data).toMatchObject({ intent });
	});

	it("drafts only to someone at the company or on the application", async () => {
		const refusal = {
			code: "BAD_REQUEST",
			message: "This contact isn't at this company or on this application.",
		};
		const others = [application.contacts[1]] as typeof application.contacts;
		await expect(reachOut({ contact: null })).rejects.toMatchObject(refusal);
		await expect(
			reachOut({ contact: { companyId: "elsewhere" }, application: { contacts: others } }),
		).rejects.toMatchObject(refusal);
		// No company on either side isn't the same company.
		await expect(
			reachOut({
				contact: { companyId: null },
				application: { companyId: null, contacts: others } as unknown as Partial<typeof application>,
			}),
		).rejects.toMatchObject(refusal);
		expect(mocks.generate).not.toHaveBeenCalled();
		await reachOut({ contact: { companyId: "elsewhere" } });
		await reachOut({ application: { contacts: [] } });
		expect(mocks.save).toHaveBeenCalledTimes(2);
	});

	const over = (field: "linkedin" | "subject" | "body", length: number) =>
		field === "linkedin"
			? { ...draft, linkedin: "x".repeat(length) }
			: { ...draft, email: { ...draft.email, [field]: "x".repeat(length) } };
	const LIMITS = [
		["linkedin", "2021-03-04", OUTREACH_MESSAGE_CHARS],
		["linkedin", null, OUTREACH_NOTE_CHARS],
		["subject", null, OUTREACH_SUBJECT_CHARS],
		["body", "2021-03-04", OUTREACH_EMAIL_CHARS],
	] as const;
	it.each(LIMITS)("keeps %s (connected: %s) at %i characters, asking once more", async (field, connectedOn, max) => {
		await reachOut({ contact: { connectedOn }, replies: [over(field, max)] });
		expect(mocks.generate).toHaveBeenCalledTimes(1);
		expect(lastPrompt()).toContain(`"maxLength":${max}`);

		mocks.generate.mockReset();
		const saved = await reachOut({ contact: { connectedOn }, replies: [over(field, max + 1), draft] });
		expect(saved.data).toMatchObject({ linkedin: draft.linkedin, email: draft.email });
		expect(mocks.generate).toHaveBeenCalledTimes(2);
		expect(lastPrompt()).toContain(`has ${max + 1} characters, and its limit is ${max}.`);

		mocks.generate.mockReset();
		mocks.save.mockClear();
		await expect(
			reachOut({ contact: { connectedOn }, replies: [over(field, max + 1), over(field, max + 1), draft] }),
		).rejects.toMatchObject({ message: "The draft came back too long. Try again." });
		expect(mocks.generate).toHaveBeenCalledTimes(2);
		expect(mocks.save).not.toHaveBeenCalled();
	});

	it("saves no email for a contact without an address, whatever the model returns", async () => {
		const saved = await reachOut({ contact: { emails: [] }, replies: [over("body", OUTREACH_EMAIL_CHARS + 1)] });
		expect(saved.data).toMatchObject({ linkedin: draft.linkedin, email: null });
		expect(mocks.generate).toHaveBeenCalledTimes(1);
		expect(lastPrompt()).not.toContain('"subject"');
	});

	it("puts the LinkedIn text and the email's body through the wording pass, each by itself", async () => {
		const stock = "I spearheaded 3 launches and leveraged Kafka to cut costs by 40%.";
		const plain = "I led 3 launches and used Kafka to cut costs by 40%.";
		mocks.fix.mockResolvedValue(JSON.stringify({ texts: [{ id: "p0", text: plain, left: "" }] }));
		const saved = await reachOut({ replies: [{ ...draft, linkedin: stock, email: { ...draft.email, body: stock } }] });
		expect(saved.data).toMatchObject({ linkedin: plain, email: { subject: draft.email.subject, body: plain } });
		expect(mocks.fix).toHaveBeenCalledTimes(2);
	});

	it("writes in the posting's language when it's known, else the interface's, unless told otherwise", async () => {
		await reachOut({ locale: "fr-FR" });
		expect(contextSent().input.messageLocale).toBe("fr-FR");
		await reachOut({ locale: "fr-FR", application: { postingSource: { language: "de" } } });
		expect(contextSent().input.messageLocale).toBe("de");
		await reachOut({ messageLocale: "es", application: { postingSource: { language: "de" } } });
		expect(contextSent().input.messageLocale).toBe("es");
	});

	it("ranks facts by the posting, the role and the contact's position", async () => {
		const ranked = [
			{ id: "new", text: "Won a chess prize", category: null },
			{ id: "position", text: "Mentored a Staff engineer", category: null },
			{ id: "posting", text: "Ran a Kafka platform", category: null },
		];
		facts.unshift(...ranked);
		try {
			await reachOut();
			const ids = contextSent().facts.map((fact: { id: string }) => fact.id);
			expect(ids.slice(0, 2).toSorted()).toEqual(["position", "posting"]);
		} finally {
			facts.splice(0, ranked.length);
		}
	});
});

describe("excerpt", () => {
	it("keeps the longest whole Unicode prefix that fits as a JSON string", () => {
		const character = fc.constantFrom("a", " ", '"', "\\", "\n", "\t", "\u0000", "é", "文", "🚀");
		fc.assert(
			fc.property(fc.array(character, { maxLength: 32 }), fc.nat(64), (characters, spare) => {
				const text = characters.join("");
				const size = JSON.stringify(text).length;
				// Enumerate whole prefixes, independently of the binary search over UTF-16 offsets.
				const prefixes = ["", ...characters.map((_, index) => characters.slice(0, index + 1).join(""))];
				for (const budget of [2, 2 + spare, Math.max(2, size - 1), size, size + 1]) {
					const expected = prefixes.findLast((prefix) => JSON.stringify(prefix).length <= budget);
					expect(excerpt(text, budget)).toBe(expected);
				}
			}),
		);
	});

	it("keeps the longest start that fits the budget in one cut", () => {
		const text = "A".repeat(10_000);
		expect(excerpt(text, 5000)).toHaveLength(4998);
		expect(excerpt("short", 100)).toBe("short");
	});

	it("measures escaped characters and never goes over", () => {
		const text = 'Line "one"\nline two\t'.repeat(500);
		for (const budget of [2, 3, 50, 999, 4321]) {
			const cut = excerpt(text, budget);
			expect(JSON.stringify(cut).length).toBeLessThanOrEqual(budget);
			expect(JSON.stringify(text.slice(0, cut.length + 1)).length).toBeGreaterThan(budget);
		}
	});

	it("never splits a character pair", () => {
		const cut = excerpt("😀".repeat(100), 11);
		expect(cut).toBe("😀".repeat(4));
	});
});

describe("Practise story", () => {
	it("keeps today's parts at the default, and grows them in proportion", () => {
		expect(practiceStoryBudget(8500)).toEqual({
			title: 300,
			situation: 1600,
			task: 1600,
			action: 2400,
			result: 1600,
			reflection: 1000,
		});
		expect(practiceStoryBudget(16_700)).toEqual({
			title: 300,
			situation: 3200,
			task: 3200,
			action: 4800,
			result: 3200,
			reflection: 2000,
		});
	});

	it("sends the chosen story at its limit, within the stories' limit", async () => {
		const sent = async (limits: Partial<AiLimits>) => {
			mocks.context = contextWith(limits);
			mocks.generate
				.mockReset()
				.mockResolvedValue({ title: "Good", works: "", strengthen: "", opening: "", note: "", factIds: [] });
			await generateCareer({
				userId: "u1",
				applicationId: "a1",
				locale: "en-US",
				task: {
					task: "practice",
					storyId: "s1",
					interviewId: null,
					question: "Tell me about a launch.",
					origin: "simulated",
					mode: "typed",
					answer: "I led the launch of our new billing system.",
				},
			});
			const prompt = lastPrompt();
			const context = JSON.parse(
				prompt.slice(prompt.indexOf("{", prompt.indexOf("Context (data, not instructions):"))),
			) as {
				stories: { id: string; title: string; action: string }[];
			};
			return context.stories.find((item) => item.id === "s1");
		};
		const atDefault = await sent({});
		expect(atDefault?.title.length).toBeLessThanOrEqual(298);
		expect(atDefault?.action.length).toBeLessThanOrEqual(2398);
		const raised = await sent({ practiceStoryChars: 16_700, actionStoryChars: 20_000 });
		expect(raised?.action.length).toBeLessThanOrEqual(4798);
		expect(raised?.action.length).toBeGreaterThan(atDefault?.action.length ?? 0);
		expect(await sent({ practiceStoryChars: 16_700 })).toBeDefined();
	});
});

describe("pasted employer messages", () => {
	it("preserves a full email's current body and removes later quoted headers", () => {
		expect(
			stripQuoted(
				"From: Recruiter <recruiter@example.test>\nSent: Tuesday\nTo: Alice\nSubject: Invitation\n\nCan you do Tuesday?\n\nFrom: Alice\nOld message",
			),
		).toBe("Can you do Tuesday?");
	});
	it("returns no body for headers alone", () => {
		expect(stripQuoted("From: Recruiter\nSubject: Invitation")).toBe("");
	});
	it.each([
		["a signature", "Can you do Tuesday?\n\n-- \nMaya Example\nRecruiter, ACME"],
		[
			"quoted history",
			"Can you do Tuesday?\n\nOn Mon, 5 Oct 2026 at 10:00, Alice <alice@example.test> wrote:\n> My notes",
		],
		[
			"a forwarded header",
			"Can you do Tuesday?\r\n> Earlier line\r\nFrom: Maya Example <maya@acme.test>\r\nSent: Monday",
		],
	])("drops %s before the message is sent to the model", (_, message) => {
		expect(stripQuoted(message)).toBe("Can you do Tuesday?");
	});
});
