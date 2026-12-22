import type { StepContext } from "../runs/procedure";
import type { SetupOutput } from "./roles";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { aiLimitsSchema, careerProfileDataSchema } from "@reactive-resume/schema/career";
import { WebAccessError } from "../web-access/contracts";
import { SEARCH_CHANGED } from "./errors";
import { find } from "./find";

const LOOKED_AT = new Date("2026-12-20T10:00:00Z");
const world = vi.hoisted(() => ({
	known: [] as { url: string; company: string; role: string; notOne: boolean }[],
	applications: [] as { company: string; role: string; sourceUrl: string | null }[],
	boards: [] as { company: { id: string; name: string }; postings: object[] }[],
	failed: [] as string[],
	since: null as Date | null,
	profile: {},
	limits: {},
	canSearch: true,
	builtIn: false,
	search: vi.fn(),
}));
vi.mock("@reactive-resume/db/client", () => ({
	db: { select: () => ({ from: () => ({ where: async () => world.known }) }) },
}));
vi.mock("../applications/duplicates", () => ({ trackedPostings: async () => world.applications }));
vi.mock("../applications/posting", () => ({ searchJobPostings: world.search }));
vi.mock("../boards/service", () => ({
	newBoardPostings: async (
		_userId: string,
		since: Date,
		_stop: AbortSignal,
		take: (company: object, postings: object[]) => void,
	) => {
		world.since = since;
		for (const { company, postings } of world.boards) take(company, postings);
		return { lookedAt: LOOKED_AT, failed: world.failed };
	},
}));
vi.mock("../career/service", () => ({
	careerService: {
		aiLimits: async () => aiLimitsSchema.parse(world.limits),
		profile: async () => careerProfileDataSchema.parse(world.profile),
	},
}));
vi.mock("../web-access/credentials", () => ({
	webAccessService: {
		resolve: async () => null,
		canSearch: async () => world.canSearch,
		usesBuiltInSearch: async () => world.builtIn,
	},
}));
vi.mock("../web-access/limits", async (original) => ({
	...(await original<typeof import("../web-access/limits")>()),
	BUILTIN_SEARCH_GAP_MS: 60_000,
}));
// Only the parts are used here; the rest of that step needs the whole app.
vi.mock("./shortlist", () => ({
	titleBatches: (found: object[]) => ({ batches: found.length ? [found] : [], over: 0 }),
}));

const setup: SetupOutput = {
	targetRoles: ["Platform engineer"],
	locations: ["Lisbon"],
	excludeTitles: ["intern"],
	regions: ["PT"],
	lookedFrom: "2026-12-13T10:00:00.000Z",
};
const look = async (
	values: { [K in keyof SetupOutput]?: SetupOutput[K] | undefined } = {},
	signal = new AbortController().signal,
) => {
	const context = { run: { id: "run", userId: "alice" }, inputs: { setup: { ...setup, ...values } }, signal };
	const { output } = await find(context as unknown as StepContext);
	return { ...output, urls: output.batches.flat().map(({ url }) => url.replace("https://jobs.example.test/", "")) };
};
const harbor = { id: "harbor", name: "Harbor Labs" };
const posting = (id: string, values: object = {}) => ({
	id,
	url: `https://jobs.example.test/${id}`,
	title: `Engineer ${id}`,
	location: "Lisbon",
	remote: false,
	workplace: null,
	pay: [],
	description: "",
	...values,
});
const hit = (id: string, title: string) => ({ url: `https://jobs.example.test/${id}`, title, description: "A line" });

beforeEach(() => {
	Object.assign(world, {
		known: [],
		applications: [],
		boards: [],
		failed: [],
		profile: {},
		limits: {},
		canSearch: true,
		builtIn: false,
	});
	world.search.mockReset();
	world.search.mockResolvedValue([]);
});

describe("find", () => {
	it("looks at board postings since the mark, whatever their title, and says where the next search starts", async () => {
		world.boards = [{ company: harbor, postings: [posting("sre", { title: "Keeper of the lights", remote: true })] }];
		world.failed = ["Quarry"];
		world.boards[0]?.postings.push(posting("far", { location: "Remote (EU)", remote: true }));
		const { batches, lookedAt, failed, web } = await look();
		expect(batches[0]?.pop()?.place).toBe("Remote (EU)");
		expect(world.since).toEqual(new Date(setup.lookedFrom));
		expect(batches).toEqual([
			[
				{
					url: "https://jobs.example.test/sre",
					title: "Keeper of the lights",
					company: "Harbor Labs",
					place: "Lisbon, Remote",
					from: { postingId: "sre", companyId: "harbor" },
				},
			],
		]);
		expect({ lookedAt, failed, web }).toEqual({
			lookedAt: LOOKED_AT.toISOString(),
			failed: ["Quarry"],
			web: { failed: 0, cutShort: false },
		});
	});

	it("drops what the account knows by link or by company and title, and titles with a left-out word", async () => {
		const row = (url: string, company = "", role = "") => ({ url, company, role, notOne: false });
		world.known = [
			row("https://jobs.example.test/seen"),
			row("https://elsewhere.example.test/1", "HARBOR LABS", "engineer copy"),
			{ ...row("https://elsewhere.example.test/2", "Harbor Labs", "Engineer real"), notOne: true },
		];
		world.applications = [
			{ company: "Other", role: "Other", sourceUrl: "https://jobs.example.test/applied?utm_source=mail" },
			{ company: "Harbor Labs", role: "Engineer sent", sourceUrl: null },
		];
		const postings = ["seen", "copy", "applied", "sent", "real"].map((id) => posting(id));
		world.boards = [{ company: harbor, postings: [...postings, posting("junior", { title: "Platform Intern" })] }];
		expect((await look()).urls).toEqual(["real"]);
	});

	it("drops board postings whose own pay or office days fail, and counts them by company", async () => {
		world.profile = { minBase: { amount: 100_000, currency: "EUR", period: "year" }, maxOfficeDays: 0 };
		const pay = (max: number) => ({ pay: [{ min: null, max, currency: "EUR", period: "year" }] });
		world.boards = [
			{
				company: harbor,
				postings: [
					posting("low", { ...pay(60_000), remote: true, workplace: "remote" }),
					posting("office", { workplace: "onsite" }),
					posting("fine", { ...pay(140_000), remote: true, workplace: "remote" }),
				],
			},
		];
		// The web's copy of a dropped one doesn't bring it back.
		world.search.mockResolvedValue([hit("low", "Engineer"), hit("elsewhere", "Engineer office - Harbor Labs")]);
		const { urls, dropped } = await look();
		expect(urls).toEqual(["fine"]);
		expect(dropped).toEqual([{ company: "Harbor Labs", count: 2 }]);
	});

	it("searches the web once for each target role, ten at most, and sends nothing but the role and its places", async () => {
		await look({ targetRoles: Array.from({ length: 12 }, (_, index) => `Role ${index}`) });
		expect(world.search.mock.calls.map(([query]) => query)).toEqual(
			Array.from({ length: 10 }, (_, index) => `Role ${index}`),
		);
		expect(world.search.mock.calls[0]?.[1]).toEqual({
			userId: "alice",
			connection: null,
			signal: expect.any(AbortSignal),
			regions: ["PT"],
			locations: ["Lisbon"],
		});
	});

	it("keeps a web result once, and a board's posting over the web's copy of it", async () => {
		world.boards = [{ company: harbor, postings: [posting("board", { title: "Platform Engineer" })] }];
		world.search.mockResolvedValue([
			hit("copy", "Platform Engineer - Harbor Labs"),
			hit("web", "Platform Engineer - Quarry"),
			hit("web?utm_source=x", "Platform Engineer - Quarry"),
		]);
		const { urls, batches } = await look({ targetRoles: ["One", "Two"] });
		expect(urls).toEqual(["board", "web"]);
		expect(batches[0]?.[1]).toMatchObject({
			title: "Platform Engineer",
			company: "Quarry",
			from: { query: "One", snippet: "A line" },
		});
	});

	it("goes on from the boards without web search, and counts the searches that failed", async () => {
		world.boards = [{ company: harbor, postings: [posting("board")] }];
		world.canSearch = false;
		expect(await look()).toMatchObject({ urls: ["board"], web: null });
		expect(world.search).not.toHaveBeenCalled();

		world.canSearch = true;
		world.search.mockRejectedValueOnce(new WebAccessError("unreachable"));
		world.search.mockResolvedValue([hit("web", "Platform Engineer - Quarry")]);
		const { urls, web } = await look({ targetRoles: ["One", "Two"] });
		expect(urls).toEqual(["board", "web"]);
		expect(web).toEqual({ failed: 1, cutShort: false });
	});

	it("cuts a long title without leaving half a character, which can't be saved", async () => {
		world.boards = [{ company: harbor, postings: [posting("long", { title: `${"x".repeat(199)}🚀 engineer` })] }];
		expect((await look()).batches[0]?.[0]?.title).toBe("x".repeat(199));
	});

	it("asks for a new search when this one was set up before the update that added this step", async () => {
		await expect(look({ lookedFrom: undefined })).rejects.toThrow(SEARCH_CHANGED);
	});

	it("ends with what it has when its time runs out, and stops when the search is canceled", async () => {
		world.boards = [{ company: harbor, postings: [posting("board")] }];
		world.search.mockResolvedValue([hit("web", "Platform Engineer - Quarry")]);
		// The second search would wait a minute for its turn.
		world.builtIn = true;
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const timer = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === 90_000 ? 20 : ms));
		const { urls, web } = await look({ targetRoles: ["One", "Two"] }).finally(() => timer.mockRestore());
		expect(urls).toEqual(["board", "web"]);
		expect(web).toEqual({ failed: 0, cutShort: true });

		const stop = new AbortController();
		world.search.mockImplementation(async () => {
			stop.abort();
			return [];
		});
		await expect(look({ targetRoles: ["One", "Two"] }, stop.signal)).rejects.toThrow();
	});
});
