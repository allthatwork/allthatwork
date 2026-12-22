import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@reactive-resume/db/client", () => ({ db: {} }));
const saveStory = vi.fn();
vi.mock("./service", () => ({ careerService: { saveStory }, modelFact: vi.fn() }));
const found = vi.hoisted(() => ({ opportunities: vi.fn(), leftOutRoles: vi.fn() }));
vi.mock("./jobs", () => ({ careerJobs: found }));
const { buildCareerInstructions, buildCareerTools } = await import("./tools");

it("names the application's role and company only when the user shares the application", () => {
	const context = {
		application: { role: "Staff Engineer", company: "Acme Robotics" },
		profile: { memoryMode: "off" },
		facts: [],
		stories: [],
	} as unknown as Parameters<typeof buildCareerInstructions>[0]["context"];
	const instructions = (shareApplication: boolean) =>
		buildCareerInstructions({ context, shareApplication, shareMemory: false, tab: undefined });

	expect(instructions(false)).not.toMatch(/Staff Engineer|Acme Robotics/);
	expect(instructions(true)).toContain("Staff Engineer at Acme Robotics");
});

it("keeps placeholder-like text in a value as plain text", () => {
	const context = {
		application: { role: "Engineer {{CONTEXT}}", company: "Acme $& Co" },
		profile: { memoryMode: "off" },
		facts: [],
		stories: [],
	} as unknown as Parameters<typeof buildCareerInstructions>[0]["context"];
	const instructions = buildCareerInstructions({ context, shareApplication: true, shareMemory: false, tab: undefined });

	expect(instructions).toContain("Engineer {{CONTEXT}} at Acme $& Co");
});

it("gives the coach this application's answers, newest offer and last replies only when it is shared", () => {
	const context = {
		application: { id: "a1", role: "Staff Engineer", company: "Acme Robotics" },
		profile: { memoryMode: "off" },
		facts: [],
		stories: [],
	} as unknown as Parameters<typeof buildCareerInstructions>[0]["context"];
	const items = [
		{ id: "r1", applicationId: "a1", createdAt: new Date("2026-10-30"), data: { kind: "reply", title: "Invite" } },
		{ id: "r2", applicationId: "a1", createdAt: new Date("2026-10-29"), data: { kind: "reply", title: "Older" } },
		{ id: "r3", applicationId: "a1", createdAt: new Date("2026-10-28"), data: { kind: "reply", title: "Oldest" } },
		{ id: "o1", applicationId: "a1", createdAt: new Date("2026-10-27"), data: { kind: "offer", base: 82000 } },
	] as unknown as NonNullable<Parameters<typeof buildCareerInstructions>[0]["items"]>;
	const answers = [{ question: "Describe reliability work", answer: "I ran SLO reviews." }];

	const shared = buildCareerInstructions({
		context,
		shareApplication: true,
		shareMemory: false,
		tab: "apply",
		items,
		answers,
	});
	expect(shared).toContain("Describe reliability work");
	expect(shared).toContain("I ran SLO reviews.");
	expect(shared).toContain('"base":82000');
	expect(shared).toContain("Invite");
	expect(shared).toContain("Older");
	expect(shared).not.toContain("Oldest");

	const hidden = buildCareerInstructions({
		context,
		shareApplication: false,
		shareMemory: false,
		tab: "apply",
		items,
		answers,
	});
	expect(hidden).not.toContain("Describe reliability work");
	expect(hidden).not.toContain('"base":82000');
});

it("updates a saved story only when it hasn't changed since the proposal read it", async () => {
	const updatedAt = new Date("2026-11-01T10:00:00Z");
	const context = {
		application: null,
		profile: { memoryMode: "off" },
		facts: [],
		stories: [{ id: "story-1", applicationId: null, updatedAt, data: {} }],
		memoryVersion: "v1",
	} as unknown as Parameters<typeof buildCareerTools>[0]["context"];
	const tools = buildCareerTools({
		userId: "alice",
		context,
		shareApplication: false,
		shareMemory: true,
		tab: undefined,
		sourceMessageId: undefined,
	});
	const execute = tools.save_story?.execute as (input: Record<string, unknown>, options: unknown) => Promise<unknown>;
	const story = {
		title: "Checkout",
		situation: "S",
		task: "T",
		action: "A",
		result: "",
		reflection: "",
		tags: [],
		factIds: ["fact-1"],
	};
	saveStory.mockResolvedValue({ id: "story-1", applicationId: null, updatedAt: new Date(), data: story });

	await expect(execute({ ...story, id: "story-1", basedOn: "2026-10-30T09:00:00.000Z" }, {})).rejects.toThrow(
		/changed after this proposal/,
	);
	await expect(execute({ ...story, id: "story-1" }, {})).rejects.toThrow(/changed after this proposal/);
	expect(saveStory).not.toHaveBeenCalled();

	await execute({ ...story, id: "story-1", basedOn: updatedAt.toISOString() }, {});
	expect(saveStory).toHaveBeenCalledWith("alice", { ...story, applicationId: null }, "story-1", "v1");
});

it("shares the user's preferences with the coach without the models that build resumes", () => {
	const context = {
		application: null,
		profile: {
			memoryMode: "off",
			priorities: "Calm teams",
			buildModels: { mode: "one", one: "connection-1" },
			dealbreakers: { skipHiringSystems: ["iCIMS"] },
			minRoleScore: 70,
		},
		facts: [],
		stories: [],
		limits: { coachFacts: 5, coachStories: 5 },
	} as unknown as Parameters<typeof buildCareerInstructions>[0]["context"];
	const instructions = buildCareerInstructions({ context, shareApplication: false, shareMemory: true, tab: undefined });
	expect(instructions).toContain("Calm teams");
	expect(instructions).toContain("read_runs");
	expect(instructions).not.toContain("resume_run");
	expect(instructions).not.toMatch(/buildModels|connection-1|dealbreakers|iCIMS|minRoleScore/);
});

it("requires Knowledge for run tools and only offers resume for the current application's posting pause", () => {
	const context = { application: { id: "job" }, profile: { memoryMode: "off" } } as unknown as Parameters<
		typeof buildCareerTools
	>[0]["context"];
	const latestBuild = {
		id: "run",
		attempts: 1,
		applicationId: "job",
		status: "paused",
		pause: { kind: "needs-input", step: "setup", needs: "posting" },
	} as const;
	const input = {
		userId: "alice",
		threadId: "thread",
		userText: "A job posting",
		sourceMessageId: "message",
		context,
		shareMemory: true,
		shareApplication: true,
		tab: undefined,
		latestBuild,
	};
	expect(buildCareerTools(input)).toHaveProperty("resume_run");
	const hidden = buildCareerTools({ ...input, shareMemory: false });
	expect(hidden).not.toHaveProperty("resume_run");
	expect(hidden).not.toHaveProperty("read_runs");
	expect(hidden).not.toHaveProperty("read_found_roles");
	expect(buildCareerInstructions({ ...input, shareMemory: false })).not.toMatch(
		/read_runs|read_found_roles|resume_run|latestBuildId/,
	);
	const provider = {
		...latestBuild,
		pause: { kind: "provider-limit", until: "2026-12-20T00:00:00Z", step: "setup" },
	} as const;
	for (const build of [
		undefined,
		provider,
		{ ...latestBuild, status: "completed" as const },
		{ ...latestBuild, applicationId: "other" },
		{ ...latestBuild, pause: { ...latestBuild.pause, step: "other" } },
	]) {
		const tools = buildCareerTools({ ...input, latestBuild: build });
		expect(tools).toHaveProperty("read_runs");
		expect(tools).not.toHaveProperty("resume_run");
	}
});

it("offers the resume review only in a job's conversation, on a new message shared with the job and Knowledge", () => {
	const context = (application: { id: string } | null) =>
		({
			application,
			profile: { memoryMode: "off" },
			facts: [],
			stories: [],
			limits: { coachFacts: 5, coachStories: 5 },
		}) as unknown as Parameters<typeof buildCareerTools>[0]["context"];
	const input = {
		userId: "alice",
		threadId: "thread",
		userText: "Review the resume I sent",
		sourceMessageId: "message",
		context: context({ id: "job" }),
		shareMemory: true,
		shareApplication: true,
		tab: undefined,
	};
	const offered = (changes: Partial<typeof input> | { userText: undefined }) => {
		const all = { ...input, ...changes };
		return [
			"start_interview_review" in buildCareerTools(all),
			buildCareerInstructions(all).includes("start_interview_review"),
		];
	};
	expect(offered({})).toEqual([true, true]);
	expect(offered({ context: context(null) })).toEqual([false, false]);
	// A retried reply has no new message.
	expect(offered({ userText: undefined })).toEqual([false, false]);
	expect(offered({ shareMemory: false })).toEqual([false, false]);
	expect(offered({ shareApplication: false })).toEqual([false, false]);
	expect(buildCareerInstructions(input)).not.toMatch(/{{|START_REVIEW/);
});

it("offers the applications and their postings only across the search, with applications shared", () => {
	const offered = (application: { id: string } | null, shareApplication: boolean) => {
		const context = { application, profile: { memoryMode: "off" } } as unknown as Parameters<
			typeof buildCareerTools
		>[0]["context"];
		const tools = buildCareerTools({
			userId: "alice",
			context,
			shareApplication,
			shareMemory: true,
			tab: undefined,
			sourceMessageId: undefined,
		});
		return Object.keys(tools).filter((name) => ["list_opportunities", "read_posting"].includes(name));
	};

	expect(offered(null, true)).toEqual(["list_opportunities", "read_posting"]);
	expect(offered(null, false)).toEqual([]);
	// This conversation has its application's posting already.
	expect(offered({ id: "job" }, true)).toEqual([]);
	expect(offered({ id: "job" }, false)).toEqual([]);
});

describe("read_found_roles", () => {
	const readRoles = (input: { company?: string } = {}) => {
		const context = { application: null, profile: { memoryMode: "off" } } as unknown as Parameters<
			typeof buildCareerTools
		>[0]["context"];
		const tools = buildCareerTools({
			userId: "alice",
			context,
			shareApplication: false,
			shareMemory: true,
			tab: undefined,
			sourceMessageId: undefined,
		});
		const execute = tools.read_found_roles?.execute as (
			input: object,
			options: unknown,
		) => Promise<{
			shown: { total: number; roles: Record<string, unknown>[] };
			leftOut: { total: number; roles: Record<string, unknown>[] };
		}>;
		return execute(input, {});
	};
	const role = (company: string, values: object = {}) => ({
		id: company,
		company,
		role: "Platform engineer",
		location: "Berlin",
		url: `https://${company.toLowerCase()}.example/jobs/1`,
		snippet: "SNIPPET",
		trackedApplicationId: null,
		assessment: null,
		...values,
	});
	const left = (id: string, readAt: string, reasons: object[] = [{ kind: "score", score: 40, minRoleScore: 80 }]) => ({
		id,
		role: "Platform engineer",
		url: `https://jobs.example/${id}`,
		reasons,
		score: 40,
		readAt,
	});

	it("gives the shown roles with their scores and gaps, and the left-out ones with the stored reasons", async () => {
		const scored = { status: "scored", score: 91, note: "Close.", gaps: ["No Rust yet"], strengths: [] };
		found.opportunities.mockResolvedValue([
			role("Harbor", { assessment: scored, notStated: ["pay"] }),
			role("Quarry"),
			// Its text changed since it was scored, so the score no longer counts.
			role("Marlow", { assessment: scored }),
			role("Saved", { assessment: scored, notStated: [], trackedApplicationId: "application" }),
		]);
		const reasons = [{ kind: "dealbreaker", dealbreaker: "officeDays", stated: "4 days a week in the office" }];
		found.leftOutRoles.mockResolvedValue({
			companies: [
				{ company: "Acme", count: 1, roles: [left("acme", "2026-12-19T10:00:00Z", reasons)] },
				{ company: "Zephyr", count: 1, roles: [left("zephyr", "2026-12-20T10:00:00Z")] },
			],
			pending: 2,
		});
		const { shown, leftOut } = await readRoles();
		expect(found.opportunities).toHaveBeenCalledWith("alice");
		expect(found.leftOutRoles).toHaveBeenCalledWith("alice");
		expect(shown.total).toBe(3);
		expect(shown.roles.map(({ company, score, gaps, notStated }) => [company, score, gaps, notStated])).toEqual([
			["Harbor", 91, ["No Rust yet"], ["pay"]],
			["Quarry", null, undefined, undefined],
			["Marlow", null, undefined, undefined],
		]);
		expect(JSON.stringify(shown)).not.toContain("SNIPPET");
		expect(leftOut.roles.map(({ company }) => company)).toEqual(["Zephyr", "Acme"]);

		const acme = await readRoles({ company: " acme " });
		expect(acme).toEqual({
			shown: { total: 0, roles: [] },
			leftOut: { total: 1, roles: [expect.objectContaining({ company: "Acme", reasons })] },
		});
	});

	it("returns fifty of each at most, within its room, and says how many there are", async () => {
		found.opportunities.mockResolvedValue(Array.from({ length: 60 }, (_, n) => role(`Company${n}`)));
		const roles = Array.from({ length: 60 }, (_, n) =>
			left(`role-${n}`, new Date(Date.UTC(2026, 11, 1, n)).toISOString()),
		);
		found.leftOutRoles.mockResolvedValue({ companies: [{ company: "Acme", count: 60, roles }], pending: 0 });
		const many = await readRoles();
		expect([many.shown.total, many.shown.roles.length]).toEqual([60, 50]);
		expect([many.leftOut.total, many.leftOut.roles.length]).toEqual([60, 50]);
		expect(many.leftOut.roles[0]).toMatchObject({ url: "https://jobs.example/role-59" });

		// A scored role comes before the newer ones nobody has read.
		const scored = { status: "scored", score: 91, note: "Close.", gaps: [], strengths: [] };
		found.opportunities.mockResolvedValue([
			...Array.from({ length: 60 }, (_, n) => role(`Company${n}`)),
			role("", { url: "https://www.harbor.example/jobs/1", assessment: scored, notStated: [] }),
		]);
		expect((await readRoles()).shown.roles[0]).toMatchObject({ company: "harbor.example", score: 91 });

		const stated = "x".repeat(4000);
		const long = roles.map((row) => ({ ...row, reasons: [{ kind: "dealbreaker", dealbreaker: "pay", stated }] }));
		found.leftOutRoles.mockResolvedValue({ companies: [{ company: "Acme", count: 60, roles: long }], pending: 0 });
		expect(JSON.stringify((await readRoles()).leftOut.roles).length).toBeLessThan(21_000);
	});
});
