import type { ApplicationStatus } from "@reactive-resume/schema/applications/data";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as tables from "@reactive-resume/db/schema";
import { getNextStep } from "@reactive-resume/schema/applications/next-step";
import { truncateCascade } from "../../test-database";
import { WebAccessError } from "../web-access/contracts";

const fixture = vi.hoisted(() => ({
	db: undefined as ReturnType<typeof drizzle> | undefined,
	read: vi.fn<typeof import("../web-access/service").readPage>(),
}));
vi.mock("@reactive-resume/db/client", () => ({
	get db() {
		return fixture.db;
	},
}));
vi.mock("@reactive-resume/env/server", () => ({
	env: {
		APP_URL: "http://localhost:3000",
		AUTH_SECRET: "isolated-posting-secret-at-least-32-characters",
		DATABASE_URL: "unused",
		FLAG_DISABLE_API_RATE_LIMIT: true,
	},
}));
vi.mock("../web-access/service", () => ({ readPage: fixture.read, searchWeb: vi.fn() }));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);
const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL ?? process.env.COVER_LETTER_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("rechecking the postings of applications", () => {
	let admin: Pool;
	let pool: Pool;
	let recheck: typeof import("./posting-check").recheckPostings;
	let service: typeof import("./service").applicationService;
	const schemaName = `posting_check_${randomUUID().replaceAll("-", "")}`;
	const getDb = () => {
		if (!fixture.db) throw new Error("Test database is not initialized.");
		return fixture.db;
	};

	beforeAll(async () => {
		admin = new Pool({ connectionString: databaseUrl });
		await admin.query(`CREATE SCHEMA ${schemaName}`);
		pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schemaName}` });
		fixture.db = drizzle({ client: pool });
		const migrations = new URL("../../../../../migrations/", import.meta.url);
		for (const name of (await readdir(migrations)).filter((name) => /^\d+_/.test(name)).sort())
			await pool.query(
				(await readFile(new URL(`${name}/migration.sql`, migrations), "utf8")).replaceAll('"public".', ""),
			);
		recheck = (await import("./posting-check")).recheckPostings;
		service = (await import("./service")).applicationService;
	}, 30_000);

	afterAll(async () => {
		await pool?.end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
		await admin?.end();
	});

	const addUser = (id: string, values: Partial<typeof tables.user.$inferInsert> = {}) =>
		getDb()
			.insert(tables.user)
			.values({ id, name: id, email: `${id}@example.test`, username: id, displayUsername: id, ...values });

	beforeEach(async () => {
		fixture.read.mockReset().mockRejectedValue(new WebAccessError("unreachable", 404));
		await truncateCascade(pool, ["user", "job_board"]);
		await addUser("alice");
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	const url = (id: string) => `https://${id}.example/jobs/1`;
	/** An application last updated two days ago, so a check that moves it up shows. */
	const add = async (id: string, values: Partial<typeof tables.application.$inferInsert> = {}) => {
		const userId = values.userId ?? "alice";
		const status: ApplicationStatus = values.status ?? "saved";
		await service.create({ userId, newId: id, company: id, role: "Engineer", status, sourceUrl: url(id) });
		await set(id, { updatedAt: ago(2 * DAY), ...values });
	};
	const set = (id: string, values: Partial<typeof tables.application.$inferInsert>) =>
		getDb().update(tables.application).set(values).where(eq(tables.application.id, id));
	const read = async (id: string) => {
		const [row] = await getDb().select().from(tables.application).where(eq(tables.application.id, id));
		if (!row) throw new Error(`No application ${id}`);
		return row;
	};
	const notes = async (id: string) =>
		(await read(id)).activity.flatMap((entry) => (entry.type === "note" ? [entry.text] : []));
	const notices = (userId = "alice") =>
		getDb().select().from(tables.careerNotification).where(eq(tables.careerNotification.userId, userId));
	const readUrls = () => fixture.read.mock.calls.map(([link]) => link).sort();
	/** The day after: every check and first miss so far moved a day back, as if made then. */
	const nextDay = () =>
		pool.query(
			`update application set posting_checked_at = posting_checked_at - interval '1 day',
			 posting_missing_at = posting_missing_at - interval '1 day', updated_at = updated_at`,
		);
	const page = (content: string) => ({
		requestedUrl: "https://acme.example/jobs/1",
		content,
		html: `<script type="application/ld+json">{"@type":"JobPosting","title":"Engineer"}</script>`,
		format: "text" as const,
		retrievedAt: new Date().toISOString(),
		method: "builtin" as const,
		truncated: false,
		completeness: "unknown" as const,
	});
	const closedPage = () => ({ ...page("This position has been filled."), html: "" });

	it("reads Saved and Applied applications not checked for 7 days, or 24 hours after a first miss", async () => {
		const due = ["never", "applied", "week", "missing"];
		await add("never");
		await add("applied", { status: "applied" });
		await add("week", { postingCheckedAt: ago(7 * DAY + HOUR) });
		await add("missing", { postingCheckedAt: ago(DAY + 60_000), postingMissingAt: ago(DAY + 60_000) });
		for (const status of ["screening", "interview", "offer", "closed"] as const) await add(status, { status });
		await add("fresh", { postingCheckedAt: ago(7 * DAY - HOUR) });
		await add("missing-today", { postingCheckedAt: ago(DAY - HOUR), postingMissingAt: ago(DAY - HOUR) });
		await add("trashed", { trashedAt: new Date() });
		await add("no-link", { sourceUrl: null });
		await add("mail-link", { sourceUrl: "mailto:jobs@acme.example" });
		await add("known-closed", { postingClosedAt: ago(30 * DAY) });
		await recheck();
		await recheck();
		expect(readUrls()).toEqual(due.map(url).sort());
		expect(fixture.read.mock.calls.every(([, context]) => context.connection === null)).toBe(true);
	});

	it("skips accounts with the switch off and banned accounts, until the ban ends", async () => {
		await addUser("off", { postingChecks: false });
		await addUser("banned", { banned: true });
		await addUser("banned-for-now", { banned: true, banExpires: new Date(Date.now() + DAY) });
		await addUser("ban-over", { banned: true, banExpires: ago(DAY) });
		for (const userId of ["off", "banned", "banned-for-now", "ban-over"]) await add(`${userId}-app`, { userId });
		await recheck();
		expect(readUrls()).toEqual([url("ban-over-app")]);
		expect((await read("off-app")).postingCheckedAt).toBeNull();
	});

	it("checks 5 a tick across accounts, never checked ones first, then the oldest check", async () => {
		await addUser("bob");
		await add("a-old", { postingCheckedAt: ago(9 * DAY) });
		await add("b-older", { postingCheckedAt: ago(20 * DAY), userId: "bob" });
		await add("c-oldest", { postingCheckedAt: ago(30 * DAY) });
		for (const id of ["w", "x", "y"]) await add(id, id === "x" ? { userId: "bob" } : {});
		let started = 0;
		let release = () => {};
		const all = new Promise<void>((resolve) => {
			release = resolve;
		});
		// Every read waits for the fifth: one after another, they would never finish.
		fixture.read.mockImplementation(async () => {
			if (++started === 5) release();
			await all;
			return page("Build things");
		});
		await recheck();
		expect(readUrls()).toEqual(["b-older", "c-oldest", "w", "x", "y"].map(url));
		await recheck();
		expect(readUrls()).toContain(url("a-old"));
		expect(fixture.read).toHaveBeenCalledTimes(6);
	});

	it("never gives two servers the same application, and marks it checked before its page is read", async () => {
		for (let index = 0; index < 8; index++) await add(`app-${index}`);
		const checkedAt: (Date | null)[] = [];
		fixture.read.mockImplementation(async (link) => {
			checkedAt.push((await read(new URL(link).hostname.replace(".example", ""))).postingCheckedAt);
			throw new WebAccessError("timeout");
		});
		await Promise.all([recheck(), recheck(), recheck()]);
		await recheck();
		expect(checkedAt).toHaveLength(8);
		expect(checkedAt).not.toContain(null);
		expect(readUrls()).toEqual(Array.from({ length: 8 }, (_, index) => url(`app-${index}`)));
	});

	it("skips an application another server holds instead of waiting for it", async () => {
		await add("held");
		await add("free");
		const other = await pool.connect();
		try {
			await other.query("BEGIN");
			await other.query("select 1 from application where id = 'held' for update");
			await recheck();
			expect(readUrls()).toEqual([url("free")]);
		} finally {
			await other.query("ROLLBACK");
			other.release();
		}
	});

	it("closes a Saved application as No response after a second miss a day later, with its follow-up, note and notice", async () => {
		await add("acme");
		await service.update({ id: "acme", userId: "alice", followUpAt: new Date(Date.now() + 3 * DAY) });
		await set("acme", { updatedAt: ago(2 * DAY) });
		const before = await read("acme");
		await recheck();
		const missed = await read("acme");
		expect(missed).toMatchObject({ status: "saved", postingClosedAt: null, updatedAt: before.updatedAt });
		expect(missed.postingMissingAt).toEqual(missed.postingCheckedAt);
		expect(await notices()).toEqual([]);

		await nextDay();
		await recheck();
		const closed = await read("acme");
		expect(closed).toMatchObject({ status: "closed", closedReason: "no-response" });
		expect(closed.postingClosedAt).toEqual(closed.postingCheckedAt);
		expect(closed.activity.map((entry) => entry.type)).toEqual(["stage", "stage", "note"]);
		expect(await notes("acme")).toEqual(["The posting closed, so this was closed as No response."]);
		expect(await notices()).toMatchObject([
			{
				notice: {
					type: "postings-closed",
					applications: [{ id: "acme", company: "acme", role: "Engineer", closed: true }],
				},
				url: "/dashboard/applications/acme",
				readAt: null,
			},
		]);
		// The follow-up stays as it does for a manual close, which never sends one for a closed application.
		await add("by-hand");
		await service.update({ id: "by-hand", userId: "alice", followUpAt: closed.followUpAt });
		await service.update({ id: "by-hand", userId: "alice", status: "closed", closedReason: "no-response" });
		const byHand = await read("by-hand");
		expect(closed).toMatchObject({
			laneId: byHand.laneId,
			followUpAt: byHand.followUpAt,
			followUpNote: byHand.followUpNote,
			followUpDateOnly: byHand.followUpDateOnly,
		});
		const schedules = await getDb().select().from(tables.careerSchedule);
		expect(new Set(schedules.map((row) => row.enabled)).size).toBe(1);
	});

	it("puts it in the account's own No response stage when there is one", async () => {
		await add("acme");
		const lane = {
			userId: "alice",
			category: "closed" as const,
			color: "#8D8C80",
			closedReason: "no-response" as const,
		};
		await getDb()
			.insert(tables.applicationLane)
			.values([
				{ ...lane, id: "retired", label: "Old", position: 7, retiredAt: new Date() },
				{ ...lane, id: "ghosted", label: "Ghosted", position: 8 },
			]);
		fixture.read.mockResolvedValue(closedPage());
		await recheck();
		expect(await read("acme")).toMatchObject({ status: "closed", closedReason: "no-response", laneId: "ghosted" });
	});

	it("closes at once when the page says the job is closed", async () => {
		await add("acme");
		fixture.read.mockResolvedValue(closedPage());
		await recheck();
		expect(await read("acme")).toMatchObject({ status: "closed", postingMissingAt: null });
	});

	it("keeps the first miss through a check that can't tell, and forgets it once the posting is open again", async () => {
		await add("acme");
		await recheck();
		await nextDay();
		fixture.read.mockRejectedValue(new WebAccessError("timeout"));
		await recheck();
		const { postingMissingAt } = await read("acme");
		expect(postingMissingAt).not.toBeNull();
		await nextDay();
		fixture.read.mockResolvedValue(page("Build things"));
		await recheck();
		expect(await read("acme")).toMatchObject({ status: "saved", postingMissingAt: null, postingClosedAt: null });
		// A miss after that is a first one again.
		await set("acme", { postingCheckedAt: ago(8 * DAY) });
		fixture.read.mockRejectedValue(new WebAccessError("unreachable", 410));
		await recheck();
		expect(await read("acme")).toMatchObject({ status: "saved", postingClosedAt: null });
	});

	it("does nothing but note the check time however often it can't tell", async () => {
		await add("saved-app");
		await add("applied-app", { status: "applied" });
		fixture.read.mockRejectedValue(new WebAccessError("timeout"));
		const strip = ({ postingCheckedAt: _checked, ...row }: Awaited<ReturnType<typeof read>>) => row;
		const before = [strip(await read("saved-app")), strip(await read("applied-app"))];
		for (let week = 0; week < 4; week++) {
			await recheck();
			await set("saved-app", { postingCheckedAt: ago(8 * DAY), updatedAt: before[0]?.updatedAt });
			await set("applied-app", { postingCheckedAt: ago(8 * DAY), updatedAt: before[1]?.updatedAt });
		}
		expect(fixture.read).toHaveBeenCalledTimes(8);
		expect([strip(await read("saved-app")), strip(await read("applied-app"))]).toEqual(before);
		expect(await notices()).toEqual([]);
	});

	it("only notes it on an Applied application: its stage, next step, no-reply clock and place in the list stay", async () => {
		await add("acme", { status: "applied", appliedAt: ago(12 * DAY) });
		await set("acme", {
			activity: [{ id: "stage", type: "stage", stage: "applied", at: ago(12 * DAY) }],
			updatedAt: ago(2 * DAY),
		});
		const before = await read("acme");
		const step = getNextStep(before, new Date(), "UTC", undefined, 10);
		expect(step).toMatchObject({ kind: "no-reply" });
		await recheck();
		await nextDay();
		await recheck();
		const after = await read("acme");
		expect(after).toMatchObject({ status: "applied", closedReason: null, updatedAt: before.updatedAt });
		expect(after.postingClosedAt).not.toBeNull();
		expect(after.activity.slice(1)).toEqual([
			{ id: expect.any(String), type: "note", text: "The posting closed.", at: expect.any(String) },
		]);
		expect(getNextStep(after, new Date(), "UTC", undefined, 10)).toEqual(step);
		expect(await notices()).toMatchObject([{ notice: { applications: [{ id: "acme", closed: false }] } }]);
	});

	it.each(["build", "building"] as const)("leaves a Saved application open while its build is %s", async (status) => {
		await add("acme", { targetingBuildStatus: status });
		fixture.read.mockResolvedValue(closedPage());
		await recheck();
		expect(await read("acme")).toMatchObject({ status: "saved", targetingBuildStatus: status });
		expect((await read("acme")).postingClosedAt).not.toBeNull();
		expect(await notes("acme")).toEqual(["The posting closed."]);
		expect(await notices()).toMatchObject([{ notice: { applications: [{ closed: false, building: true }] } }]);
	});

	it.each([
		["saved", "applied"],
		["applied", "interview"],
		["applied", "saved"],
		["saved", "closed"],
	] as const)("only records the find when a %s application moved to %s while its page was read", async (from, to) => {
		await add("acme", { status: from });
		fixture.read.mockImplementation(async () => {
			await service.update({ id: "acme", userId: "alice", status: to });
			return closedPage();
		});
		await recheck();
		expect(await read("acme")).toMatchObject({ status: to, closedReason: null });
		expect((await read("acme")).postingClosedAt).not.toBeNull();
		expect(await notes("acme")).toEqual([]);
		expect(await notices()).toEqual([]);
	});

	it("drops what it found about a link that changed, or an application that went to Trash, meanwhile", async () => {
		await add("relinked");
		await add("trashed");
		fixture.read.mockImplementation(async (link) => {
			if (link === url("relinked"))
				await service.update({ id: "relinked", userId: "alice", sourceUrl: "https://new.example/jobs/2" });
			else await service.delete({ id: "trashed", userId: "alice" });
			return closedPage();
		});
		await recheck();
		expect(await read("relinked")).toMatchObject({ status: "saved", postingCheckedAt: null, postingClosedAt: null });
		expect(await read("trashed")).toMatchObject({ status: "saved", postingClosedAt: null });
		expect(await notices()).toEqual([]);
	});

	it("leaves one it closed alone after the user moves it back to Saved, until its link changes", async () => {
		await add("acme");
		fixture.read.mockResolvedValue(closedPage());
		await recheck();
		await service.update({ id: "acme", userId: "alice", status: "saved" });
		await set("acme", { postingCheckedAt: ago(30 * DAY) });
		await recheck();
		expect(fixture.read).toHaveBeenCalledOnce();
		expect((await read("acme")).status).toBe("saved");

		await service.update({ id: "acme", userId: "alice", sourceUrl: url("acme"), notes: "Same link" });
		expect((await read("acme")).postingClosedAt).not.toBeNull();
		await service.update({ id: "acme", userId: "alice", sourceUrl: "https://acme.example/jobs/2" });
		expect(await read("acme")).toMatchObject({ postingCheckedAt: null, postingMissingAt: null, postingClosedAt: null });
		await recheck();
		expect(fixture.read).toHaveBeenLastCalledWith("https://acme.example/jobs/2", expect.anything());
		expect((await read("acme")).status).toBe("closed");
	});

	it("keeps one notice per account and day in its timezone, unread again after a later find", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-21T11:30:00Z") });
		try {
			await getDb().update(tables.user).set({ timezone: "Pacific/Auckland" }).where(eq(tables.user.id, "alice"));
			await addUser("bob");
			fixture.read.mockResolvedValue(closedPage());
			await add("first");
			await add("bobs", { userId: "bob" });
			await recheck();
			expect(await notices()).toMatchObject([{ key: "postings-closed:2026-12-22" }]);
			expect(await notices("bob")).toMatchObject([{ key: "postings-closed:2026-12-21" }]);
			await getDb().update(tables.careerNotification).set({ readAt: new Date() });

			await add("second", { status: "applied" });
			await recheck();
			expect(await notices()).toMatchObject([
				{
					notice: {
						applications: [
							{ id: "first", closed: true },
							{ id: "second", closed: false },
						],
					},
					applicationId: null,
					url: "/dashboard/applications",
					readAt: null,
				},
			]);
			expect((await notices("bob"))[0]?.readAt).not.toBeNull();

			vi.setSystemTime(new Date("2026-12-22T11:30:00Z"));
			await add("third");
			await recheck();
			expect((await notices()).map((row) => row.key).sort()).toEqual([
				"postings-closed:2026-12-22",
				"postings-closed:2026-12-23",
			]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("hides a notice about one application while that application is in Trash", async () => {
		const { careerJobs } = await import("../career/jobs");
		fixture.read.mockResolvedValue(closedPage());
		await add("acme");
		await recheck();
		expect(await careerJobs.notifications("alice")).toMatchObject([{ applicationId: "acme" }]);
		await set("acme", { trashedAt: new Date() });
		expect(await careerJobs.notifications("alice")).toEqual([]);
	});

	it("doesn't count one it closed while Saved as an earlier application to that company", async () => {
		fixture.read.mockResolvedValue(closedPage());
		const prior = async (company: string) =>
			(await service.priorNoResponse({ userId: "alice", company, anyOutcome: true })).map(({ id }) => id);
		await add("acme");
		await add("northwind", { status: "applied" });
		await recheck();
		expect((await read("acme")).status).toBe("closed");
		expect(await prior("acme")).toEqual([]);

		await service.update({ id: "northwind", userId: "alice", status: "closed", closedReason: "no-response" });
		expect(await prior("northwind")).toEqual(["northwind"]);
		// Applied to after all, once moved back.
		await service.update({ id: "acme", userId: "alice", status: "applied" });
		await service.update({ id: "acme", userId: "alice", status: "closed", closedReason: "not-selected" });
		expect(await prior("acme")).toEqual(["acme"]);
	});

	it("puts two finds of one tick in the same notice", async () => {
		fixture.read.mockResolvedValue(closedPage());
		for (const id of ["a", "b", "c"]) await add(id);
		await recheck();
		const [notice, ...more] = await notices();
		expect(more).toEqual([]);
		expect(notice?.notice.type === "postings-closed" && notice.notice.applications.map(({ id }) => id).sort()).toEqual([
			"a",
			"b",
			"c",
		]);
	});

	it("takes a board's word at once: open while it's listed, closed when it's gone, nothing when the board is down", async () => {
		const jobs = ["1", "2"].map((id) => ({
			id,
			title: "Engineer",
			jobUrl: `https://jobs.ashbyhq.com/acme/${id}`,
			isListed: true,
		}));
		let answer = () => Response.json({ apiVersion: "1", jobs });
		const fetched = vi.fn(async () => answer());
		vi.stubGlobal("fetch", fetched);
		await add("one", { sourceUrl: jobs[0]?.jobUrl });
		await add("two", { sourceUrl: jobs[1]?.jobUrl });
		await recheck();
		expect(await getDb().select().from(tables.jobBoardPosting)).toHaveLength(2);
		expect(fetched).toHaveBeenCalledOnce();

		const later = async () => {
			await pool.query(
				"update job_board set checked_at = checked_at - interval '8 days', fetched_at = fetched_at - interval '8 days'",
			);
			for (const id of ["one", "two"]) await set(id, { postingCheckedAt: ago(8 * DAY) });
			await recheck();
		};
		answer = () => new Response("down", { status: 503 });
		await later();
		expect([(await read("one")).status, (await read("two")).status]).toEqual(["saved", "saved"]);

		answer = () => Response.json({ apiVersion: "1", jobs: jobs.slice(1) });
		await later();
		expect([(await read("one")).status, (await read("two")).status]).toEqual(["closed", "saved"]);
		expect(fixture.read).not.toHaveBeenCalled();
	});

	it("saves the close, the note and the notice together or not at all", async () => {
		await add("acme");
		fixture.read.mockResolvedValue(closedPage());
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		await pool.query("alter table career_notification add constraint no_notices check (false) not valid");
		try {
			await recheck();
		} finally {
			await pool.query("alter table career_notification drop constraint no_notices");
		}
		expect(log).toHaveBeenCalled();
		expect(await read("acme")).toMatchObject({ status: "saved", postingClosedAt: null });
		expect(await notes("acme")).toEqual([]);
	});

	it("refuses an update that expected another stage", async () => {
		await add("acme", { status: "applied" });
		const close = { id: "acme", userId: "alice", status: "closed", closedReason: "no-response" } as const;
		await expect(service.update({ ...close, expectedStatus: "saved" })).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await read("acme")).status).toBe("applied");
		await service.update({ ...close, expectedStatus: "applied" });
		expect((await read("acme")).status).toBe("closed");
	});

	it("lists what the check found, and a check alone doesn't make a reply under review stale", async () => {
		await add("acme", { status: "applied" });
		const { replyVersion } = await service.getById({ id: "acme", userId: "alice" });
		await recheck();
		const checked = await service.getById({ id: "acme", userId: "alice" });
		expect(checked.postingCheckedAt).not.toBeNull();
		expect(checked.replyVersion).toBe(replyVersion);
		await nextDay();
		await recheck();
		const { items } = await service.listSummary({ userId: "alice" });
		expect(items[0]?.postingClosedAt).toEqual((await read("acme")).postingClosedAt);
		expect((await service.getById({ id: "acme", userId: "alice" })).replyVersion).not.toBe(replyVersion);
	});
});
