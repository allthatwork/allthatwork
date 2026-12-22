import type { WebAccessFailure } from "../web-access/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import fc from "fast-check";
import { WebAccessError } from "../web-access/contracts";
import { readPage } from "../web-access/service";
import { checkPosting } from "./posting-check";

const boards = vi.hoisted(() => ({
	refresh: vi.fn(),
	postings: [] as { url: string; closedAt: Date | null }[],
}));
vi.mock("@reactive-resume/db/client", () => ({
	db: { select: () => ({ from: () => ({ where: async () => boards.postings }) }) },
}));
vi.mock("../boards/service", () => ({
	boardRow: async (ref: object) => ref,
	boardTimeoutMs: async () => 1000,
	refreshBoard: boards.refresh,
}));
vi.mock("../web-access/service", () => ({ readPage: vi.fn(), searchWeb: vi.fn() }));
vi.mock("./service", () => ({ applicationService: {} }));

const PAGE = "https://acme.example/jobs/platform-engineer";
const BOARD = "https://jobs.ashbyhq.com/acme/11111111-1111-4111-8111-111111111111";
const at = new Date("2026-12-21T10:00:00Z");
const read = { error: null, checkedAt: at, fetchedAt: at };
const check = (url: string) => checkPosting(url, { userId: "alice" });

const answer = (content: string, postings: object[] = [], resolvedUrl?: string) =>
	vi.mocked(readPage).mockResolvedValue({
		requestedUrl: PAGE,
		...(resolvedUrl ? { resolvedUrl } : {}),
		content,
		html: postings.map((item) => `<script type="application/ld+json">${JSON.stringify(item)}</script>`).join(""),
		format: "text",
		retrievedAt: at.toISOString(),
		method: "builtin",
		truncated: false,
		completeness: "unknown",
	});
const posting = (fields: object = {}) => ({ "@type": "JobPosting", title: "Platform engineer", ...fields });

beforeEach(() => {
	vi.mocked(readPage).mockReset();
	boards.refresh.mockReset().mockResolvedValue(read);
	boards.postings = [];
});

describe("a posting's own page", () => {
	it.each([
		["one posting", "Build platforms", [posting()], undefined, "open"],
		["a posting past its deadline", "Build platforms", [posting({ validThrough: "2020-01-01" })], undefined, "closed"],
		["words that say it closed", "Sorry, this position has been filled.", [], undefined, "closed"],
		["a sign-in page", "Sign in to continue", [], "https://acme.example/login", "unknown"],
		["a list of jobs", "Jobs", [posting(), posting({ title: "Designer" })], undefined, "unknown"],
	])("%s", async (_name, content, postings, resolvedUrl, expected) => {
		answer(content, postings, resolvedUrl);
		expect(await check(PAGE)).toBe(expected);
	});

	it("is read by the built-in reader only", async () => {
		answer("Build platforms", [posting()]);
		await check(PAGE);
		expect(vi.mocked(readPage).mock.calls).toEqual([[PAGE, { userId: "alice", connection: null }]]);
	});

	it("is gone at 404 and 410, and unknown at any other status", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.oneof(fc.constantFrom(404, 410), fc.integer({ min: 100, max: 199 }), fc.integer({ min: 300, max: 599 })),
				async (status) => {
					vi.mocked(readPage).mockRejectedValue(new WebAccessError("unreachable", status));
					expect(await check(PAGE)).toBe(status === 404 || status === 410 ? "gone" : "unknown");
				},
			),
		);
	});

	it.each<WebAccessFailure>(["timeout", "unreachable", "unsafe-url", "not-a-page", "too-large", "rate-limit"])(
		"is unknown after a failure without a status: %s",
		async (reason) => {
			vi.mocked(readPage).mockRejectedValue(new WebAccessError(reason));
			expect(await check(PAGE)).toBe("unknown");
		},
	);
});

describe("a posting on a job board", () => {
	it.each([
		["listed", null, "open"],
		["no longer listed", at, "closed"],
	])(
		"%s: found by its link, whatever tracking it carries, without opening the page",
		async (_name, closedAt, expected) => {
			boards.postings = [
				{ url: "https://jobs.ashbyhq.com/acme/22222222-2222-4222-8222-222222222222", closedAt: closedAt ? null : at },
				{ url: BOARD, closedAt },
			];
			expect(await check(`${BOARD}?utm_source=linkedin#apply`)).toBe(expected);
			expect(readPage).not.toHaveBeenCalled();
		},
	);

	it("is open when the board lists the same link twice and one is still up", async () => {
		boards.postings = [
			{ url: BOARD, closedAt: at },
			{ url: BOARD, closedAt: null },
		];
		expect(await check(BOARD)).toBe("open");
	});

	it.each([
		["its last try failed", { ...read, error: "unreachable" }],
		["it was never read", { ...read, fetchedAt: null }],
		["another server is still reading it", { ...read, fetchedAt: new Date(at.getTime() - 7 * 86_400_000) }],
	])("is unknown when %s, even if the row says it closed", async (_name, board) => {
		boards.refresh.mockResolvedValue(board);
		boards.postings = [{ url: BOARD, closedAt: at }];
		expect(await check(BOARD)).toBe("unknown");
		expect(readPage).not.toHaveBeenCalled();
	});

	it("is read from its page when the board has never listed it", async () => {
		vi.mocked(readPage).mockRejectedValue(new WebAccessError("unreachable", 404));
		expect(await check(BOARD)).toBe("gone");
	});

	it("shares one read between two postings checked together", async () => {
		boards.postings = [{ url: BOARD, closedAt: at }];
		expect(await Promise.all([check(BOARD), check(BOARD)])).toEqual(["closed", "closed"]);
		expect(boards.refresh).toHaveBeenCalledOnce();
		await check(BOARD);
		expect(boards.refresh).toHaveBeenCalledTimes(2);
	});
});
