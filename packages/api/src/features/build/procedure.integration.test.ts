import type { ProcedureRegistry } from "../runs/procedures";
import type { Draft } from "@reactive-resume/schema/build";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createRouterClient } from "@orpc/server";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as tables from "@reactive-resume/db/schema";
import { applyDraft } from "@reactive-resume/resume/build-draft";
import { EMPTY_WORKSPACE } from "@reactive-resume/schema/career";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { parseResumeData } from "@reactive-resume/schema/resume/data";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { sampleResumeData } from "@reactive-resume/schema/resume/sample";
import { checkerText, fixture as buildFixture } from "../../test-build";
import { truncateCascade } from "../../test-database";
import { encryptCredential } from "../ai/credentials";
import { readWeeklyAiUsage } from "../ai/usage";
import { defineProcedure, StepFailed } from "../runs/procedure";
import { nothingToRemove, stillTooLong } from "./errors";
import { callWriter } from "./model";

const fixture = vi.hoisted(() => ({ db: undefined as ReturnType<typeof drizzle> | undefined }));
vi.mock("@reactive-resume/db/client", () => ({
	get db() {
		return fixture.db;
	},
}));
vi.mock("../runs/limits", () => ({
	RUN_STEP_ATTEMPTS: 3,
	RUN_LEASE_MS: 30_000,
	RUN_HEARTBEAT_MS: 1_000,
	RUN_WORKER_IDLE_MS: 20,
	RUN_RETRY_DELAY_MS: 0,
	RUN_CLAIM_CANDIDATES: 20,
	RUN_ERROR_CHARS: 2_000,
}));
// The account's own connections, never a server-wide one.
vi.mock("@reactive-resume/env/server", async (original) => {
	const actual = await original<typeof import("@reactive-resume/env/server")>();
	return {
		env: {
			...actual.env,
			AI_PROVIDER: undefined,
			AI_MODEL: undefined,
			AI_API_KEY: undefined,
			AI_BASE_URL: undefined,
			// The stand-in provider below listens on this machine.
			FLAG_ALLOW_UNSAFE_AI_BASE_URL: true,
		},
	};
});
// No test reads the web: the posting link's page is whatever the test says.
const page = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../applications/posting", async (original) => ({
	...(await original<typeof import("../applications/posting")>()),
	fetchJobPosting: page.read,
}));
// Nor a job board: a link's application form is whatever the test says, and unreadable otherwise.
const form = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../boards/forms", async (original) => ({
	...(await original<typeof import("../boards/forms")>()),
	readApplicationForm: form.read,
}));
vi.mock("../web-access/credentials", async (original) => {
	const actual = await original<typeof import("../web-access/credentials")>();
	return { webAccessService: { ...actual.webAccessService, resolve: async () => null } };
});

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;

function getDb() {
	if (!fixture.db) throw new Error("Database unavailable");
	return fixture.db;
}

/** The support check's answer when a request to a stand-in provider is one, else null. */
const checked = (body: string) => {
	const { model, messages } = JSON.parse(body) as { model: string; messages: { role: string; content: unknown }[] };
	return checkerText(model, messages);
};

const POSTING =
	"Fictional Robotics is hiring a platform engineer to run its build farm. You keep a hundred made-up build machines healthy and help other teams ship.";

describe.skipIf(!databaseUrl)("resume package setup", () => {
	let build: typeof import("./procedure");
	let runs: typeof import("../runs/service").runsService;
	let worker: typeof import("../runs/worker");
	let career: typeof import("../career/service").careerService;
	let PostingFetchError: typeof import("../applications/posting").PostingFetchError;
	let admin: Pool;
	let pool: Pool;
	const schemaName = `atw_build_${randomUUID().replaceAll("-", "")}`;

	beforeAll(async () => {
		admin = new Pool({ connectionString: databaseUrl });
		await admin.query(`CREATE SCHEMA ${schemaName}`);
		pool = new Pool({
			connectionString: databaseUrl,
			options: `-c search_path=${schemaName} -c statement_timeout=10000`,
		});
		fixture.db = drizzle({ client: pool });
		const migrations = new URL("../../../../../migrations/", import.meta.url);
		const directories = (await readdir(migrations, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory() && /^\d+_/.test(entry.name))
			.map((entry) => entry.name)
			.sort();
		for (const directory of directories) {
			const file = new URL(`${directory}/migration.sql`, migrations);
			if (existsSync(file)) await pool.query((await readFile(file, "utf8")).replaceAll('"public".', ""));
		}
		build = await import("./procedure");
		({ runsService: runs } = await import("../runs/service"));
		worker = await import("../runs/worker");
		({ careerService: career } = await import("../career/service"));
		({ PostingFetchError } = await import("../applications/posting"));
	}, 60_000);

	afterAll(async () => {
		await pool?.end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
		await admin?.end();
	});

	let seq = 0;
	beforeEach(async () => {
		page.read.mockReset();
		form.read.mockReset();
		form.read.mockResolvedValue(null);
		await truncateCascade(pool, ["user"]);
		const suffix = randomUUID().slice(0, 8);
		await getDb()
			.insert(tables.user)
			.values({
				id: "alice",
				name: "Alice Example",
				email: "alice@example.test",
				username: `alice-${suffix}`,
				displayUsername: `alice-${suffix}`,
				resumePages: 2,
			});
		await getDb()
			.insert(tables.aiProvider)
			.values(
				["first", "second"].map((id, i) => ({
					id,
					userId: "alice",
					label: `Made-up ${id}`,
					provider: "openai",
					model: `made-up-model-${id}`,
					enabled: true,
					isDefault: i === 1,
					testStatus: "success",
					encryptedApiKey: "unused",
					apiKeySalt: "unused",
					apiKeyHash: `hash-${id}`,
					apiKeyPreview: "…",
				})),
			);
		await application("app", { jobDescription: POSTING });
	});

	async function application(id: string, values: Partial<typeof tables.application.$inferInsert> = {}) {
		await getDb()
			.insert(tables.application)
			.values({ id, userId: "alice", company: "Fictional Robotics", role: "Platform Engineer", ...values });
	}
	/** A resume, updated `ago` minutes back. */
	async function resume(id: string, ago: number, values: Partial<typeof tables.resume.$inferInsert> = {}) {
		const at = new Date(Date.now() - ago * 60_000);
		await getDb()
			.insert(tables.resume)
			.values({
				id,
				userId: "alice",
				name: `Resume ${id}`,
				slug: `resume-${id}-${++seq}`,
				data: defaultResumeData,
				createdAt: at,
				updatedAt: at,
				...values,
			});
	}
	const runOf = async (id: string) => {
		const [run] = await getDb().select().from(tables.careerRun).where(eq(tables.careerRun.id, id));
		if (!run) throw new Error("No run");
		return run;
	};
	/** The build with its setup step only, for the tests of setup: no later step calls a writer. */
	const setupOnly = (): ProcedureRegistry => ({
		[build.RESUME_PACKAGE]: defineProcedure({
			name: build.RESUME_PACKAGE,
			steps: build.resumePackage.steps.slice(0, 1),
		}),
	});
	/** Works the run until it stops waiting for a worker; setup alone unless a registry is given. */
	async function drive(id: string, using: ProcedureRegistry = setupOnly(), stop?: AbortSignal) {
		for (let i = 0; i < 20; i++) {
			const run = await runOf(id);
			if (run.status !== "queued" && run.status !== "running") return run;
			await worker.workNextRun(using, stop);
		}
		throw new Error("The run didn't settle");
	}
	/** Starts a build with the steps of `registry`: setup alone unless a registry is given. */
	const start = (applicationId: string | null = "app", registry: ProcedureRegistry = setupOnly()) =>
		runs.startRun({ userId: "alice", procedure: build.RESUME_PACKAGE, applicationId }, registry);
	type Setup = {
		posting: { text: string; source: unknown; savedAt: string | null; readAt: string };
		baseId: string | null;
		copyId: string;
		base: ResumeData;
		pageTarget: number;
		lengthFrom?: string;
		baseName?: string;
		facts: { id: string; text: string; category: string; group: string | null }[];
		lineup: { writer: { id: string }; fallbacks: { id: string }[]; reviewers: unknown[]; quorum: number };
		firstReviewRound: number;
		card: Record<string, unknown>;
		resumeRules: unknown;
	};
	const setupOf = async (runId: string) => {
		const [step] = await getDb()
			.select()
			.from(tables.careerRunStep)
			.where(and(eq(tables.careerRunStep.runId, runId), eq(tables.careerRunStep.key, "setup")));
		return step?.output as Setup;
	};
	const copiesFor = (applicationId: string) =>
		getDb()
			.select({ id: tables.resume.id, isLocked: tables.resume.isLocked })
			.from(tables.resume)
			.where(eq(tables.resume.applicationId, applicationId));
	const card = async (id = "app") => {
		const [row] = await getDb().select().from(tables.application).where(eq(tables.application.id, id));
		if (!row) throw new Error("No application");
		return row;
	};
	/** The registry with setup wrapped: it runs for real, then `after` does what a dying or failing worker would. */
	const wrapped = (after: (attempt: number) => void): ProcedureRegistry => {
		let attempt = 0;
		const setup = build.resumePackage.steps[0];
		if (!setup) throw new Error("No setup step");
		return {
			[build.RESUME_PACKAGE]: defineProcedure({
				name: build.RESUME_PACKAGE,
				steps: [
					{
						key: "setup",
						run: async (context) => {
							const result = await setup.run(context);
							after(++attempt);
							return result;
						},
					},
				],
			}),
		};
	};

	it("finishes with the card's posting, the frozen lineup, the facts and one copy linked to the application", async () => {
		await resume("base", 10);
		await getDb()
			.insert(tables.careerFact)
			.values([
				{
					id: "fact-kept",
					userId: "alice",
					text: "Ran a build farm of 400 made-up machines.",
					category: "accomplishment",
					source: { kind: "manual", id: "kept", quote: "build farm" },
					sourceKey: "kept",
					group: "experience/fictional",
				},
				{
					id: "fact-excluded",
					userId: "alice",
					text: "Led a made-up team that this application leaves out.",
					category: "accomplishment",
					source: { kind: "manual", id: "excluded", quote: "team" },
					sourceKey: "excluded",
				},
			]);
		await getDb()
			.insert(tables.careerFactOverride)
			.values({ userId: "alice", applicationId: "app", factId: "fact-excluded", mode: "exclude" });
		await getDb()
			.update(tables.application)
			.set({
				foundBy: "Imaginary search",
				source: "Made-up board",
				searchNotes: "Looks like a match.",
				notes: "Ask about on-call.",
				postingSource: {
					method: "paste",
					format: "text",
					truncated: false,
					completeness: "unknown",
					retrievedAt: "2026-12-01T09:00:00.000Z",
				},
				targetingReviews: [
					{ round: 2, reviewer: "A", model: "x", independent: true, status: "ran", fit: 70, verdict: "", reason: null },
				],
			})
			.where(eq(tables.application.id, "app"));

		await getDb().update(tables.user).set({ timezone: "Pacific/Auckland" }).where(eq(tables.user.id, "alice"));
		const { id } = await start();
		expect((await drive(id)).status).toBe("completed");
		const output = await setupOf(id);
		const copies = await copiesFor("app");
		expect(copies).toHaveLength(1);
		expect((await card()).resumeId).toBe(copies[0]?.id);
		expect(output).toMatchObject({
			posting: { text: POSTING, savedAt: "2026-12-01T09:00:00.000Z" },
			baseId: "base",
			copyId: copies[0]?.id,
			pageTarget: 2,
			lengthFrom: "account",
			timezone: "Pacific/Auckland",
			projectOrder: "draft",
			baseName: "Resume base",
			lineup: {
				writer: { id: "second" },
				fallbacks: [{ id: "first" }],
				reviewers: [
					{ letter: "A", connection: { id: "second" } },
					{ letter: "B", connection: { id: "first" } },
				],
				quorum: 2,
			},
			card: {
				foundBy: "Imaginary search",
				source: "Made-up board",
				searchNotes: "Looks like a match.",
				notes: "Ask about on-call.",
			},
			firstReviewRound: 3,
		});
		expect(output.facts).toEqual([
			{
				id: "fact-kept",
				text: "Ran a build farm of 400 made-up machines.",
				category: "accomplishment",
				group: "experience/fictional",
			},
		]);
	});

	it("takes the page target from the copy when its resume has one", async () => {
		await resume("base", 10, { resumePages: 1 });
		const { id } = await start();
		await drive(id);
		expect(await setupOf(id)).toMatchObject({ pageTarget: 1, lengthFrom: "resume", baseName: "Resume base" });
	});

	it("reads the posting link once, saves it on the card as it was that day, and builds from it", async () => {
		await resume("base", 10);
		await application("linked", { sourceUrl: "https://jobs.example.test/fictional/1" });
		const source = {
			method: "builtin",
			format: "text",
			requestedUrl: "https://jobs.example.test/fictional/1",
			retrievedAt: "2026-12-18T10:00:00.000Z",
			truncated: false,
			completeness: "unknown",
		};
		page.read.mockResolvedValue({ page: null, text: POSTING, source: { ...source, title: "Not saved" } });
		const { id } = await start("linked");
		expect((await drive(id)).status).toBe("completed");
		expect(page.read).toHaveBeenCalledTimes(1);
		expect(page.read.mock.calls[0]?.[0]).toBe("https://jobs.example.test/fictional/1");
		expect(await card("linked")).toMatchObject({ jobDescription: POSTING, postingSource: source });
		expect((await setupOf(id)).posting).toEqual({
			text: POSTING,
			source,
			savedAt: source.retrievedAt,
			readAt: expect.any(String),
		});
	});

	it("keeps the day empty for a posting pasted without one, and records when setup read it", async () => {
		await resume("base", 10);
		const pasted = { method: "paste", format: "text", truncated: false, completeness: "unknown" } as const;
		await getDb().update(tables.application).set({ postingSource: pasted }).where(eq(tables.application.id, "app"));
		const before = Date.now();
		const { id } = await start();
		await drive(id);
		const { posting } = await setupOf(id);
		expect(posting).toMatchObject({ text: POSTING, source: pasted, savedAt: null });
		expect(Date.parse(posting.readAt)).toBeGreaterThanOrEqual(before - 1000);
		expect((await card()).postingSource).toEqual(pasted);
	});

	it("does not save a fetched posting after the build was canceled", async () => {
		await resume("base", 10);
		await application("canceled", { sourceUrl: "https://jobs.example.test/fictional/7" });
		const { id } = await start("canceled");
		page.read.mockImplementationOnce(async () => {
			await runs.cancelRun("alice", id);
			return {
				page: null,
				text: POSTING,
				source: { method: "builtin", format: "text", truncated: false, completeness: "unknown" },
			};
		});
		await worker.workNextRun(setupOnly());
		expect((await runOf(id)).status).toBe("canceled");
		expect(await card("canceled")).toMatchObject({ jobDescription: null, postingSource: null });
	});

	it("uses the posting the user saved while setup read the link, and drops the one it read", async () => {
		await resume("base", 10);
		await application("racing", { sourceUrl: "https://jobs.example.test/fictional/5" });
		const theirs = "The posting the user pasted while the build read the link.";
		page.read.mockImplementation(async () => {
			await getDb()
				.update(tables.application)
				.set({ jobDescription: theirs })
				.where(eq(tables.application.id, "racing"));
			return {
				page: null,
				text: POSTING,
				source: { method: "builtin", format: "text", truncated: false, completeness: "unknown" },
			};
		});
		const { id } = await start("racing");
		expect((await drive(id)).status).toBe("completed");
		expect(await card("racing")).toMatchObject({ jobDescription: theirs, postingSource: null });
		expect((await setupOf(id)).posting).toMatchObject({ text: theirs, source: null, savedAt: null });
	});

	it("reads the new link when the card's link changed while setup read the old one", async () => {
		await resume("base", 10);
		await application("moved", { sourceUrl: "https://jobs.example.test/fictional/old" });
		page.read.mockImplementation(async (url: string) => {
			if (url.endsWith("/old"))
				await getDb()
					.update(tables.application)
					.set({ sourceUrl: "https://jobs.example.test/fictional/new" })
					.where(eq(tables.application.id, "moved"));
			return {
				page: null,
				text: `Posting at ${url}`,
				source: { method: "builtin", format: "text", truncated: false, completeness: "unknown" },
			};
		});
		const { id } = await start("moved");
		expect((await drive(id)).status).toBe("completed");
		expect(page.read.mock.calls.map(([url]) => url)).toEqual([
			"https://jobs.example.test/fictional/old",
			"https://jobs.example.test/fictional/new",
		]);
		expect((await card("moved")).jobDescription).toBe("Posting at https://jobs.example.test/fictional/new");
		expect((await setupOf(id)).posting.text).toBe("Posting at https://jobs.example.test/fictional/new");
	});

	it("never reads the link or replaces the posting the card already has", async () => {
		await resume("base", 10);
		await getDb()
			.update(tables.application)
			.set({ sourceUrl: "https://jobs.example.test/fictional/2" })
			.where(eq(tables.application.id, "app"));
		const { id } = await start();
		await drive(id);
		expect(page.read).not.toHaveBeenCalled();
		expect((await card()).jobDescription).toBe(POSTING);
	});

	it("stops when the posting is closed, leaving the card's stage and posting as they were", async () => {
		await resume("base", 10);
		await application("closed", { sourceUrl: "https://jobs.example.test/fictional/3", status: "saved" });
		page.read.mockResolvedValue({
			page: null,
			text: "Sorry, this position has been filled.",
			source: { method: "builtin", format: "text", truncated: false, completeness: "unknown" },
		});
		const { id } = await start("closed");
		expect(await drive(id)).toMatchObject({ status: "failed", error: "The posting is closed." });
		expect(page.read).toHaveBeenCalledTimes(1);
		expect(await card("closed")).toMatchObject({ status: "saved", jobDescription: null });
		expect(await copiesFor("closed")).toHaveLength(0);
	});

	it("pauses for the posting when the card has none and no link, and finishes once it's pasted", async () => {
		await resume("base", 10);
		await application("bare");
		const { id } = await start("bare");
		expect(await drive(id)).toMatchObject({
			status: "paused",
			pauseReason: { kind: "needs-input", needs: build.PASTE_POSTING, step: "setup" },
		});
		expect(await copiesFor("bare")).toHaveLength(0);
		await getDb().update(tables.application).set({ jobDescription: POSTING }).where(eq(tables.application.id, "bare"));
		await expect(runs.resumeRun("alice", id, `Different: ${POSTING}`)).rejects.toMatchObject({ code: "CONFLICT" });
		await runs.resumeRun("alice", id);
		expect((await drive(id)).status).toBe("completed");
		expect((await setupOf(id)).posting.text).toBe(POSTING);
		expect(await copiesFor("bare")).toHaveLength(1);
	});

	async function runClient() {
		const { runsRouter } = await import("../runs/router");
		const [user] = await getDb().select().from(tables.user).where(eq(tables.user.id, "alice"));
		if (!user) throw new Error("Missing test account");
		return createRouterClient(runsRouter, {
			context: {
				locale: "en-US",
				reqHeaders: new Headers(),
				authentication: { user, method: "apiKey", permissions: ["read", "write", "delete"] },
			},
		});
	}

	it("accepts a posting through the paused run without exposing or replacing the selection", async () => {
		const client = await runClient();
		await resume("base", 10);
		await application("bare");
		const { id } = await start("bare");
		await drive(id);
		const before = await client.get({ id });
		expect(before.display).toMatchObject({ stoppedAt: 0, pause: { kind: "needs-input", posting: true } });
		expect(before.steps[0]).toMatchObject({ output: null, display: { label: "Save the posting", summary: null } });
		expect(JSON.stringify(before)).not.toContain("resume-selection");
		for (const input of [
			undefined,
			" ",
			"ok",
			"too short",
			POSTING.slice(0, 119),
			"https://",
			"http://jobs.example.test/job",
			"https://127.0.0.1/jobs",
			"https://user:password@example.test/job",
			"ftp://example.test/foo",
			"Job\0description",
			"x ".repeat(20000),
			{ posting: POSTING },
		])
			await expect(client.resume({ id, input })).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect((await runOf(id)).status).toBe("paused");
		expect((await card("bare")).jobDescription).toBeNull();
		const attempts = await Promise.allSettled([
			client.resume({ id, input: "  " + POSTING + "  " }),
			client.resume({ id, input: POSTING }),
		]);
		expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
		expect(attempts.find((attempt) => attempt.status === "rejected")).toMatchObject({ reason: { code: "CONFLICT" } });
		expect((await drive(id)).status).toBe("completed");
		expect((await setupOf(id)).posting.text).toBe(POSTING);
		expect(await card("bare")).toMatchObject({ jobDescription: POSTING, postingSource: { method: "paste" } });
		expect(page.read).not.toHaveBeenCalled();
	});

	it.each(["\t", "\r\n", " \n\t\u00a0"])("resumes from a blank saved posting (%j)", async (blank) => {
		await resume("selected", 10);
		await application("blank", { jobDescription: blank, resumeId: "selected" });
		const { id } = await start("blank");
		expect((await drive(id)).status).toBe("paused");
		const client = await runClient();
		await client.resume({ id, input: POSTING });
		const [step] = await getDb().select().from(tables.careerRunStep).where(eq(tables.careerRunStep.runId, id));
		expect(step).toMatchObject({
			input: { value: POSTING },
			output: { kind: "resume-selection", selectedResumeId: "selected" },
		});
		expect((await drive(id)).status).toBe("completed");
		expect(await setupOf(id)).toMatchObject({ posting: { text: POSTING }, baseId: "selected" });
		expect((await card("blank")).jobDescription).toBe(POSTING);
		expect(page.read).not.toHaveBeenCalled();
	});

	it.each(["success", "unreadable", "edited", "relinked", "canceled"])(
		"uses the safe posting reader and respects concurrent changes (%s)",
		async (mode) => {
			await resume("base", 10);
			await application("bare");
			const { id } = await start("bare");
			await drive(id);
			const client = await runClient();
			const link = "https://jobs.example.test/fictional/12";
			page.read.mockImplementationOnce(async () => {
				if (mode === "unreadable") throw new PostingFetchError("unreachable");
				if (mode === "canceled") await client.cancel({ id });
				if (mode === "edited" || mode === "relinked")
					await getDb()
						.update(tables.application)
						.set(mode === "edited" ? { jobDescription: "Updated manually" } : { sourceUrl: link + "/new" })
						.where(eq(tables.application.id, "bare"));
				return {
					page: null,
					text: POSTING,
					source: { method: "builtin", requestedUrl: link, format: "text", truncated: false, completeness: "unknown" },
				};
			});
			await client.resume({ id, input: link });
			const result = await drive(id);
			expect(page.read).toHaveBeenCalledWith(link, expect.objectContaining({ userId: "alice" }));
			if (mode === "edited" || mode === "success") {
				expect(result.status).toBe("completed");
				expect((await setupOf(id)).posting.text).toBe(mode === "edited" ? "Updated manually" : POSTING);
			} else {
				expect(result.status).toBe(mode === "canceled" ? "canceled" : "paused");
				expect((await card("bare")).jobDescription).toBeNull();
				expect(await copiesFor("bare")).toHaveLength(0);
			}
		},
	);

	it.each(["select base", "unlink", "unchanged"])(
		"protects the resume during the initial posting pause (%s)",
		async (mode) => {
			await resume("selected", 10);
			await resume("configured", 20);
			await career.saveResumeRules("alice", resumeRulesSchema.parse({ baseResumeId: "configured" }));
			await application("bare", { resumeId: "selected" });
			const { id } = await start("bare");
			expect((await drive(id)).status).toBe("paused");
			const selected = mode === "unlink" ? null : mode === "unchanged" ? "selected" : "configured";
			await getDb()
				.update(tables.application)
				.set({ jobDescription: POSTING, resumeId: selected })
				.where(eq(tables.application.id, "bare"));
			const input = {
				kind: "resume-selection",
				selectedResumeId: "configured",
				submittedId: null,
				workingCopyId: "fake",
			};
			await expect(runs.resumeRun("alice", id, input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
			await runs.resumeRun("alice", id);
			const result = await drive(id);
			if (mode === "unchanged") {
				expect(result.status).toBe("completed");
				expect((await setupOf(id)).baseId).toBe("configured");
				expect((await card("bare")).resumeId).toBe((await setupOf(id)).copyId);
			} else {
				expect(result).toMatchObject({ status: "failed", error: build.COPY_GONE });
				expect((await card("bare")).resumeId).toBe(selected);
				expect(await copiesFor("bare")).toEqual([]);
			}
			expect((await runs.getRun("alice", id)).steps[0]?.input).toBeNull();
		},
	);

	it("pauses for the posting when its link can't be read", async () => {
		await resume("base", 10);
		await application("unreadable", { sourceUrl: "https://jobs.example.test/fictional/4" });
		page.read.mockRejectedValue(new PostingFetchError("unreachable"));
		const { id } = await start("unreadable");
		expect(await drive(id)).toMatchObject({ status: "paused", pauseReason: { needs: build.PASTE_POSTING } });
		expect(await card("unreadable")).toMatchObject({ jobDescription: null, postingSource: null });
	});

	it("keeps one copy when the worker stops during setup and starts again", async () => {
		await resume("base", 10);
		const stop = new AbortController();
		const stopping = wrapped(() => {
			stop.abort();
			throw new Error("The worker stopped.");
		});
		const { id } = await start();
		await worker.workNextRun(stopping, stop.signal);
		const [made] = await copiesFor("app");
		expect(made).toBeDefined();
		expect((await runOf(id)).status).toBe("queued");

		expect((await drive(id)).status).toBe("completed");
		expect(await copiesFor("app")).toEqual([made]);
		expect((await setupOf(id)).copyId).toBe(made?.id);
	});

	it("keeps one copy when setup throws after making it and is tried again, even with a newer resume since", async () => {
		await resume("base", 10);
		const throwing = wrapped((attempt) => {
			if (attempt === 1) throw new Error("A database read failed.");
		});
		const { id } = await start();
		await worker.workNextRun(throwing);
		const [made] = await copiesFor("app");
		// The card now links the copy and another resume is newer: the order alone would choose another base.
		await resume("newer", 0);
		expect((await drive(id, throwing)).status).toBe("completed");
		expect(await copiesFor("app")).toEqual([made]);
		expect(await setupOf(id)).toMatchObject({ baseId: "base", copyId: made?.id });
	});

	it("keeps one copy when the base is deleted for good between two tries and another resume could be the base", async () => {
		await resume("base", 10);
		await resume("other", 20);
		const stop = new AbortController();
		const stopping = wrapped(() => {
			stop.abort();
			throw new Error("The worker stopped.");
		});
		const { id } = await start();
		await worker.workNextRun(stopping, stop.signal);
		const [made] = await copiesFor("app");
		expect(made).toBeDefined();
		await getDb().delete(tables.resume).where(eq(tables.resume.id, "base"));

		expect((await drive(id)).status).toBe("completed");
		expect(await copiesFor("app")).toEqual([made]);
		expect(await setupOf(id)).toMatchObject({ baseId: null, copyId: made?.id });
		// With the base gone, the copy's data stands in for it.
		const [copy] = await getDb()
			.select({ data: tables.resume.data })
			.from(tables.resume)
			.where(eq(tables.resume.id, made?.id ?? ""));
		expect((await setupOf(id)).base).toEqual(parseResumeData(copy?.data));
	});

	it("takes the base from the copy on a first build and from the base on a rebuild, reading an older shape", async () => {
		const legacy = structuredClone(sampleResumeData);
		legacy.basics.headline = "First";
		const [entry] = legacy.sections.experience.items;
		// An entry saved before roles existed.
		if (entry) delete (entry as { roles?: unknown }).roles;
		await resume("base", 10, { data: legacy });
		const first = await start();
		expect((await drive(first.id)).status).toBe("completed");
		const firstSetup = await setupOf(first.id);
		const [copy] = await getDb()
			.select({ data: tables.resume.data })
			.from(tables.resume)
			.where(eq(tables.resume.id, firstSetup.copyId));
		expect(firstSetup.base).toEqual(parseResumeData(copy?.data));
		expect(firstSetup.base.sections.experience.items[0]?.roles).toEqual([]);

		await getDb()
			.update(tables.resume)
			.set({ data: { ...legacy, basics: { ...legacy.basics, headline: "Edited base" } } })
			.where(eq(tables.resume.id, "base"));
		const second = await start();
		expect((await drive(second.id)).status).toBe("completed");
		const secondSetup = await setupOf(second.id);
		expect(secondSetup.copyId).toBe(firstSetup.copyId);
		expect(secondSetup.base.basics.headline).toBe("Edited base");
		expect(secondSetup.base.sections.experience.items[0]?.roles).toEqual([]);
	});

	it("saves the base resume's data as setup read it, for the draft and the later steps to read", async () => {
		const data = { ...defaultResumeData, basics: { ...defaultResumeData.basics, headline: "As setup read it" } };
		await resume("base", 10, { data });
		const { id } = await start();
		expect((await drive(id)).status).toBe("completed");
		await getDb()
			.update(tables.resume)
			.set({ data: { ...data, basics: { ...data.basics, headline: "Edited after setup" } } })
			.where(eq(tables.resume.id, "base"));
		expect((await setupOf(id)).base.basics.headline).toBe("As setup read it");
	});

	it("keeps one copy through a failed run and its retry", async () => {
		await resume("base", 10);
		const failing = wrapped((attempt) => {
			if (attempt === 1) throw new StepFailed("Stopped on purpose.");
		});
		const { id } = await start();
		expect((await drive(id, failing)).status).toBe("failed");
		const [made] = await copiesFor("app");
		await runs.retryRun("alice", id, failing);
		expect((await drive(id, failing)).status).toBe("completed");
		expect(await copiesFor("app")).toEqual([made]);
	});

	it("stops with a clear reason when a retry finds the run's copy in Trash", async () => {
		await resume("base", 10);
		const failing = wrapped((attempt) => {
			if (attempt === 1) throw new StepFailed("Stopped on purpose.");
		});
		const { id } = await start();
		await drive(id, failing);
		const [made] = await copiesFor("app");
		await getDb()
			.update(tables.resume)
			.set({ trashedAt: new Date() })
			.where(eq(tables.resume.id, made?.id ?? ""));
		await runs.retryRun("alice", id, failing);
		expect(await drive(id, failing)).toMatchObject({ status: "failed", error: build.COPY_GONE });
		expect(await copiesFor("app")).toEqual([made]);
	});

	describe("configured base differs from the selected resume", () => {
		async function prepare(submitted: boolean) {
			await resume("selected", 10);
			await resume("configured", 20, {
				data: { ...defaultResumeData, basics: { ...defaultResumeData.basics, headline: "Configured base" } },
			});
			await career.saveResumeRules("alice", resumeRulesSchema.parse({ baseResumeId: "configured" }));
			await getDb()
				.insert(tables.careerWorkspace)
				.values({ userId: "alice", applicationId: "app", data: { ...EMPTY_WORKSPACE, checklist: [0, 1, 2] } });
			await pool.query("update application set resume_id='selected' where id='app'");
			if (submitted) {
				const { applicationService } = await import("../applications/service");
				await applicationService.update({ userId: "alice", id: "app", status: "applied" });
				expect((await card()).sentResumeVersionId).toBeTruthy();
			}
			return card();
		}
		const checklist = async () => (await getDb().select().from(tables.careerWorkspace))[0]?.data.checklist;
		async function interrupt(boundary: "receipt" | "reverse" | "forward" | "lease") {
			const trigger =
				boundary === "receipt"
					? "before update of application_id on resume"
					: boundary === "reverse"
						? "after update of application_id on resume"
						: "after update of resume_id on application";
			const table = boundary === "receipt" || boundary === "reverse" ? "resume" : "application";
			await pool.query(`create function stop_setup() returns trigger language plpgsql as $$
				begin
					${boundary === "lease" ? "update career_run set lease_until=clock_timestamp(); return new;" : "raise exception 'interrupted copy';"}
				end $$;
				create trigger stop_setup ${trigger} for each row execute function stop_setup();`);
			try {
				await worker.workNextRun(setupOnly());
			} finally {
				await pool.query(`drop trigger stop_setup on ${table};drop function stop_setup()`);
			}
		}
		async function rolledBack() {
			expect((await getDb().select().from(tables.resume)).map((r) => r.id).sort()).toEqual(["configured", "selected"]);
			expect(await getDb().select().from(tables.createRequest)).toHaveLength(0);
			expect((await card()).resumeId).toBe("selected");
			expect(await checklist()).toEqual([0, 1, 2]);
		}
		async function complete(id: string, original: Awaited<ReturnType<typeof card>>) {
			expect((await drive(id)).status).toBe("completed");
			const { baseId, copyId, base } = await setupOf(id);
			expect(baseId).toBe("configured");
			expect(base.basics.headline).toBe("Configured base");
			expect(await copiesFor("app")).toEqual([{ id: copyId, isLocked: false }]);
			expect(await getDb().select().from(tables.resume)).toHaveLength(3);
			expect(await getDb().select().from(tables.createRequest)).toMatchObject([{ id: copyId, userId: "alice" }]);
			expect(
				await getDb().select().from(tables.resumeVersion).where(eq(tables.resumeVersion.resumeId, copyId)),
			).toMatchObject([{ kind: "created" }]);
			expect(await card()).toMatchObject({
				status: original.status,
				resumeId: original.sentResumeVersionId ? "selected" : copyId,
				sentResumeVersionId: original.sentResumeVersionId,
			});
			expect(await checklist()).toEqual(original.sentResumeVersionId ? [0, 1, 2] : [2]);
		}
		it.each([
			["saved", "receipt"],
			["saved", "reverse"],
			["saved", "forward"],
			["saved", "lease"],
			["submitted", "receipt"],
			["submitted", "reverse"],
		] as const)("recovers a %s job interrupted at %s without leaving a partial copy", async (stage, boundary) => {
			const original = await prepare(stage === "submitted");
			const { id } = await start();
			await interrupt(boundary);
			await rolledBack();
			if ((await runOf(id)).status === "failed") await runs.retryRun("alice", id, setupOnly());
			await complete(id, original);
		});
		it.each(["saved", "submitted"])(
			"replays an already committed %s copy without repeating either link",
			async (stage) => {
				const original = await prepare(stage === "submitted");
				const { id } = await start();
				const stopped = wrapped(() => {
					throw new StepFailed("Stopped after committing both links.");
				});
				expect((await drive(id, stopped)).status).toBe("failed");
				const [copy] = await copiesFor("app");
				const before = await card();
				await runs.retryRun("alice", id, setupOnly());
				await complete(id, original);
				expect((await setupOf(id)).copyId).toBe(copy?.id);
				expect(await card()).toEqual(before);
			},
		);
		it("preserves a concurrent relink just before the copy transaction, even on worker retry", async () => {
			await prepare(false);
			const { id } = await start();
			const { resumeService } = await import("../resume/service");
			const create = resumeService.create;
			const blocked = vi.spyOn(resumeService, "create").mockImplementationOnce(async (input) => {
				await pool.query("update application set resume_id='configured' where id='app'");
				return create(input);
			});
			try {
				expect((await drive(id)).status).toBe("failed");
				expect((await card()).resumeId).toBe("configured");
				expect(await copiesFor("app")).toEqual([]);
				expect(await getDb().select().from(tables.createRequest)).toHaveLength(0);
			} finally {
				blocked.mockRestore();
			}
		});
		it.each(["cancel", "relink", "unlink"])("respects %s after rollback", async (mode) => {
			await prepare(false);
			const { id } = await start();
			await interrupt("reverse");
			await rolledBack();
			if (mode === "cancel") await runs.cancelRun("alice", id);
			else
				await pool.query("update application set resume_id=$1 where id='app'", [
					mode === "relink" ? "configured" : null,
				]);
			expect((await drive(id)).status).toBe(mode === "cancel" ? "canceled" : "failed");
			expect((await card()).resumeId).toBe(mode === "cancel" ? "selected" : mode === "relink" ? "configured" : null);
			expect(await copiesFor("app")).toEqual([]);
			expect(await getDb().select().from(tables.createRequest)).toHaveLength(0);
		});
		it.each(["original", "configured", "unlink", "reverse"])(
			"refuses to repair a changed %s link on replay",
			async (mode) => {
				await prepare(false);
				const { id } = await start();
				const stopped = wrapped(() => {
					throw new StepFailed("Stopped after commit.");
				});
				await drive(id, stopped);
				if (mode === "reverse") await pool.query("update resume set application_id=null where application_id='app'");
				else
					await pool.query("update application set resume_id=$1 where id='app'", [
						mode === "original" ? "selected" : mode === "configured" ? "configured" : null,
					]);
				const before = await card();
				const copies = await copiesFor("app");
				await runs.retryRun("alice", id, setupOnly());
				expect((await drive(id)).status).toBe("failed");
				expect(await card()).toEqual(before);
				expect(await copiesFor("app")).toEqual(copies);
			},
		);
	});

	describe("a job past Saved whose build didn't finish", () => {
		const update = async (values: Record<string, unknown>) => {
			const { applicationService } = await import("../applications/service");
			await applicationService.update({ userId: "alice", id: "app", ...values });
		};
		const document = async (id: string) =>
			(await getDb().select().from(tables.resume).where(eq(tables.resume.id, id)))[0];
		const checklist = async () => (await getDb().select().from(tables.careerWorkspace))[0]?.data.checklist;
		const failing = () =>
			wrapped(() => {
				throw new StepFailed("Stopped on purpose.");
			});
		/** One build to its end, and the copy it worked on. */
		async function buildOnce(end: "completed" | "failed" | "canceled") {
			const { id } = await start();
			if (end === "canceled") {
				const stop = new AbortController();
				const stopping = wrapped(() => {
					stop.abort();
					throw new Error("The worker stopped.");
				});
				await worker.workNextRun(stopping, stop.signal);
				await runs.cancelRun("alice", id);
			} else await drive(id, end === "failed" ? failing() : setupOnly());
			expect((await runOf(id)).status).toBe(end);
			// A setup that didn't finish keeps the copy it chose in its checkpoint.
			const setup = (await setupOf(id)) as Setup & { workingCopyId?: string };
			const copyId = setup.copyId ?? setup.workingCopyId;
			expect((await copiesFor("app")).map((copy) => copy.id)).toContain(copyId);
			return { id, copyId };
		}
		beforeEach(async () => {
			await resume("base", 10);
			await resume("hand", 20);
		});

		it.each(["failed", "canceled"] as const)(
			"finishes on the copy a %s build left, still linked, and clears the checks made on it",
			async (end) => {
				await update({ status: "applied" });
				await getDb()
					.insert(tables.careerWorkspace)
					.values({ userId: "alice", applicationId: "app", data: { ...EMPTY_WORKSPACE, checklist: [0, 1, 2] } })
					.onConflictDoUpdate({
						target: tables.careerWorkspace.applicationId,
						set: { data: { ...EMPTY_WORKSPACE, checklist: [0, 1, 2] } },
					});
				const left = await buildOnce(end);
				expect(await card()).toMatchObject({ status: "applied", resumeId: left.copyId, sentResumeVersionId: null });

				const next = await buildOnce("completed");
				expect(next.copyId).toBe(left.copyId);
				expect(await copiesFor("app")).toHaveLength(1);
				expect(await card()).toMatchObject({ status: "applied", resumeId: next.copyId, sentResumeVersionId: null });
				expect(await setupOf(next.id)).toMatchObject({ baseId: "base", copyId: next.copyId, submittedId: null });
				expect(await checklist()).toEqual([2]);
			},
		);

		it("works on one copy however many builds stop, and keeps it once one finishes", async () => {
			await update({ status: "applied" });
			const { copyId } = await buildOnce("failed");
			for (const end of ["failed", "canceled", "completed"] as const) {
				expect((await buildOnce(end)).copyId).toBe(copyId);
				expect((await card()).resumeId).toBe(copyId);
			}
			expect(await copiesFor("app")).toHaveLength(1);
			// Finished now: later builds work beside it, as beside any delivered resume, and it never changes.
			const delivered = await document(copyId);
			const beside = await buildOnce("failed");
			expect(beside.copyId).not.toBe(copyId);
			expect((await buildOnce("completed")).copyId).toBe(beside.copyId);
			expect(await document(copyId)).toEqual(delivered);
			expect((await card()).resumeId).toBe(copyId);
		});

		describe("a copy that may not be the build's own any more", () => {
			const service = async () => (await import("../resume/service")).resumeService;
			const documents = async () => (await import("../documents/service")).documentsService;
			const change = {
				"edited since": async (id: string) => {
					const data = structuredClone((await document(id))?.data ?? defaultResumeData);
					data.basics.headline = "Edited by hand";
					await (await service()).update({ id, userId: "alice", data, sessionId: "editor", proposalSafety: "v1" });
				},
				"edited and put back": async (id: string) => {
					await change["edited since"](id);
					const data = structuredClone((await document("base"))?.data ?? defaultResumeData);
					await (await service()).update({ id, userId: "alice", data, sessionId: "editor", proposalSafety: "v1" });
				},
				renamed: async (id: string) => (await service()).update({ id, userId: "alice", name: "The one I sent" }),
				"given its own length": async (id: string) => (await service()).update({ id, userId: "alice", resumePages: 1 }),
				locked: async (id: string) => (await service()).setLocked({ id, userId: "alice", isLocked: true }),
				public: async (id: string) => (await service()).update({ id, userId: "alice", isPublic: true }),
				"private again after it was public": async (id: string) => {
					await change.public(id);
					await (await service()).update({ id, userId: "alice", isPublic: false });
				},
				"sent as the submitted resume": async () => update({ status: "applied" }),
				"in the trash": async (id: string) => (await documents()).trash({ type: "resume", id, userId: "alice" }),
				"back from the trash": async (id: string) => {
					await change["in the trash"](id);
					await (await documents()).restore({ type: "resume", id, userId: "alice" });
				},
				"saved as a named version": async (id: string) =>
					(await service()).versions.create({ resumeId: id, userId: "alice", name: "Keep this" }),
				"linked to another job": async (id: string) => application("other", { resumeId: id }),
				"sent to someone to read": async (id: string) =>
					getDb().insert(tables.feedbackLink).values({
						userId: "alice",
						resumeId: id,
						label: "A made-up friend",
						snapshot: defaultResumeData,
						resumeName: "Resume",
					}),
				// Builds before this one didn't date their writes as the copy's revision.
				"from before builds left evidence": async (id: string) =>
					pool.query("update resume set updated_at=updated_at + interval '7 milliseconds' where id=$1", [id]),
				"changed with its revision kept": async (id: string) =>
					pool.query("update resume set data=jsonb_set(data,'{basics,headline}','\"Elsewhere\"') where id=$1", [id]),
			} satisfies Record<string, (id: string) => Promise<unknown>>;

			it.each(Object.keys(change) as (keyof typeof change)[])("stays, beside a new one: %s", async (name) => {
				const left = await buildOnce("failed");
				await change[name](left.copyId);
				const before = await document(left.copyId);
				const next = await buildOnce("completed");
				expect(next.copyId).not.toBe(left.copyId);
				expect(await document(left.copyId)).toEqual(before);
				expect(await copiesFor("app")).toHaveLength(2);
			});

			it.each(["link", "edit", "delivery", "publish"])(
				"is checked again once everything is locked: %s",
				async (what) => {
					const left = await buildOnce("failed");
					const { id } = await start();
					const service = await documents();
					const restart = service.restartBuildCopy;
					let before: Awaited<ReturnType<typeof document>>;
					const spy = vi.spyOn(service, "restartBuildCopy").mockImplementationOnce(async (input) => {
						if (what === "link") await update({ resumeId: "hand" });
						else if (what === "edit") await change["edited since"](left.copyId);
						else if (what === "publish") await change.public(left.copyId);
						else
							await pool.query(
								"with done as (update career_run set status='completed' where id=$1) update career_run_step set output=jsonb_build_object('copyId',$2::text) where run_id=$1 and key='setup'",
								[left.id, left.copyId],
							);
						before = await document(left.copyId);
						return restart(input);
					});
					try {
						expect((await drive(id)).status).toBe("failed");
						expect(spy).toHaveBeenCalledOnce();
						expect(await document(left.copyId)).toEqual(before);
						expect(await copiesFor("app")).toHaveLength(1);
					} finally {
						spy.mockRestore();
					}
				},
			);
		});

		it("starts the copy again from the base as it is now: its content, design, length and name", async () => {
			const left = await buildOnce("failed");
			const base = structuredClone(defaultResumeData);
			base.basics.headline = "Shortened";
			base.metadata.typography.body.fontSize = 9;
			const { resumeService } = await import("../resume/service");
			await resumeService.update({ id: "base", userId: "alice", data: base, resumePages: 3, name: "Shorter" });
			const next = await buildOnce("completed");
			expect(next.copyId).toBe(left.copyId);
			expect(await document(next.copyId)).toMatchObject({
				name: "Shorter · Fictional Robotics",
				resumePages: 3,
				data: { basics: { headline: "Shortened" }, metadata: base.metadata },
				applicationId: "app",
				isPublic: false,
			});
			expect(await setupOf(next.id)).toMatchObject({ baseId: "base", pageTarget: 3, lengthFrom: "resume" });
		});

		it("goes back to the last base the copy was started from, not to its first", async () => {
			await buildOnce("failed");
			await career.saveResumeRules("alice", resumeRulesSchema.parse({ baseResumeId: "hand" }));
			await buildOnce("failed");
			await career.saveResumeRules("alice", resumeRulesSchema.parse({}));
			const next = await buildOnce("completed");
			expect((await setupOf(next.id)).baseId).toBe("hand");
			expect(await copiesFor("app")).toHaveLength(1);
		});

		it("goes on with the copy it took over when setup stops and is retried, unless it was edited meanwhile", async () => {
			const left = await buildOnce("failed");
			const again = await buildOnce("failed");
			expect(again.copyId).toBe(left.copyId);
			await runs.retryRun("alice", again.id, setupOnly());
			expect((await drive(again.id)).status).toBe("completed");
			expect((await setupOf(again.id)).copyId).toBe(left.copyId);

			await application("second", { jobDescription: POSTING });
			const build = async () => {
				const { id } = await start("second");
				expect((await drive(id, failing())).status).toBe("failed");
				return id;
			};
			await build();
			const id = await build();
			const [copy] = await copiesFor("second");
			const { resumeService } = await import("../resume/service");
			await resumeService.update({ id: copy?.id ?? "", userId: "alice", name: "Mine now" });
			const before = await document(copy?.id ?? "");
			await runs.retryRun("alice", id, setupOnly());
			expect((await drive(id)).status).toBe("failed");
			expect(await document(copy?.id ?? "")).toEqual(before);
			expect(await copiesFor("second")).toEqual([copy]);
		});

		it.each([
			["a sent resume", { status: "applied", resumeId: "hand" }, null],
			["a leftover that was sent", null, { status: "applied" }],
			["a resume linked by hand before the builds", { status: "applied" }, null],
			["a resume linked by hand after the failure", { status: "applied" }, { resumeId: "hand" }],
		] as const)("keeps %s linked", async (name, first, afterFailure) => {
			if (first) await update(first);
			if (name.endsWith("before the builds")) await update({ resumeId: "hand" });
			await buildOnce("failed");
			if (afterFailure) await update(afterFailure);
			const original = await card();
			expect(Boolean(original.sentResumeVersionId)).toBe(name.includes("sent"));
			if (name !== "a leftover that was sent") expect(original.resumeId).toBe("hand");

			const next = await buildOnce("completed");
			expect(await card()).toMatchObject({
				resumeId: original.resumeId,
				sentResumeVersionId: original.sentResumeVersionId,
			});
			expect(await setupOf(next.id)).toMatchObject({ copyId: next.copyId, submittedId: original.resumeId });
		});

		it("keeps the copy a completed build made, even when a later build failed", async () => {
			await update({ status: "applied" });
			const done = await buildOnce("completed");
			await buildOnce("failed");
			expect((await card()).resumeId).toBe(done.copyId);
			await buildOnce("completed");
			expect((await card()).resumeId).toBe(done.copyId);
		});

		it("keeps a copy that another job's failed build left, once linked here by hand", async () => {
			await application("other", { jobDescription: POSTING });
			const { id } = await start("other");
			expect((await drive(id, failing())).status).toBe("failed");
			const [left] = await copiesFor("other");
			await update({ status: "applied" });
			await update({ resumeId: left?.id });
			await buildOnce("completed");
			expect((await card()).resumeId).toBe(left?.id);
		});

		it("links the finished copy in place of a leftover in Trash, made from the same base", async () => {
			await update({ status: "applied" });
			const left = await buildOnce("failed");
			await resume("newer", 0);
			await getDb().update(tables.resume).set({ trashedAt: new Date() }).where(eq(tables.resume.id, left.copyId));
			const next = await buildOnce("completed");
			expect((await setupOf(next.id)).baseId).toBe("base");
			expect((await card()).resumeId).toBe(next.copyId);
		});

		it("links the copy once when setup is interrupted after making it and retried", async () => {
			await update({ status: "applied" });
			await buildOnce("failed");
			const { id, copyId } = await buildOnce("failed");
			await runs.retryRun("alice", id, setupOnly());
			expect((await drive(id)).status).toBe("completed");
			expect(await setupOf(id)).toMatchObject({ baseId: "base", copyId, submittedId: null });
			expect((await card()).resumeId).toBe(copyId);
			expect(await copiesFor("app")).toHaveLength(1);
		});

		it.each(["link", "leftover"])("checks the %s again once the job is locked", async (changed) => {
			await update({ status: "applied" });
			const left = await buildOnce("failed");
			// Renamed, so the next build makes its own copy.
			const { resumeService } = await import("../resume/service");
			await resumeService.update({ id: left.copyId, userId: "alice", name: "Renamed" });
			const { id } = await start();
			const create = resumeService.create;
			const spy = vi.spyOn(resumeService, "create").mockImplementationOnce(async (input) => {
				if (changed === "link") await update({ resumeId: "hand" });
				else await pool.query("update career_run set status='completed' where id=$1", [left.id]);
				return create(input);
			});
			try {
				expect(await drive(id)).toMatchObject({ status: "failed", error: build.COPY_GONE });
				expect(spy).toHaveBeenCalledOnce();
				expect((await card()).resumeId).toBe(changed === "link" ? "hand" : left.copyId);
				expect(await copiesFor("app")).toHaveLength(1);
			} finally {
				spy.mockRestore();
			}
		});

		it("doesn't finish beside a leftover that a build saved as protected before the rule changed", async () => {
			await update({ status: "applied" });
			const left = await buildOnce("failed");
			const { matchesCopy } = await import("./copy-link");
			const { db } = await import("@reactive-resume/db/client");
			const beside = { copyId: "second-copy", submittedId: left.copyId };
			expect(await matchesCopy(db, "alice", await card(), beside)).toBe(false);
			await update({ resumeId: "hand" });
			expect(await matchesCopy(db, "alice", await card(), { ...beside, submittedId: "hand" })).toBe(true);
		});
	});

	it.each(["create", "unlock"])("blocks a canceled setup before its %s write", async (mode) => {
		await resume("base", 10);
		if (mode === "unlock") {
			const first = await start();
			await drive(first.id);
			const { copyId } = await setupOf(first.id);
			await getDb().update(tables.resume).set({ isLocked: true }).where(eq(tables.resume.id, copyId));
		}
		const { id } = await start();
		const { resumeService } = await import("../resume/service");
		const cancel = () => runs.cancelRun("alice", id);
		const { create, setLocked } = resumeService;
		const spy =
			mode === "unlock"
				? vi.spyOn(resumeService, "setLocked").mockImplementationOnce(async (input) => {
						await cancel();
						return setLocked(input);
					})
				: vi.spyOn(resumeService, "create").mockImplementationOnce(async (input) => {
						await cancel();
						return create(input);
					});
		try {
			await worker.workNextRun(setupOnly());
			expect((await runOf(id)).status).toBe("canceled");
			if (mode === "create") {
				expect(await getDb().select({ id: tables.resume.id }).from(tables.resume)).toEqual([{ id: "base" }]);
				expect((await card()).resumeId).toBeNull();
				expect(await getDb().select().from(tables.createRequest)).toEqual([]);
			}
			if (mode === "unlock") expect(await copiesFor("app")).toMatchObject([{ isLocked: true }]);
		} finally {
			spy.mockRestore();
		}
	});

	it.each(["empty", "other", "base", "reverse"])(
		"leaves an ambiguous older copy alone on replay (%s)",
		async (mode) => {
			await resume("base", 10);
			const { id } = await start();
			const stop = wrapped(() => {
				throw new StepFailed("Lost setup result.");
			});
			expect((await drive(id, stop)).status).toBe("failed");
			const [made] = await copiesFor("app");
			if (!made) throw new Error("No working copy");
			// An older worker could leave just one side of the link. A later user edit looks the same.
			await pool.query("update career_run_step set output=null where run_id=$1", [id]);
			if (mode === "other") await resume("other", 0);
			if (mode === "reverse") await pool.query("update resume set application_id=null where id=$1", [made.id]);
			else await pool.query("update application set resume_id=$1 where id='app'", [mode === "empty" ? null : mode]);
			const before = await card();
			const copies = await copiesFor("app");
			await runs.retryRun("alice", id, setupOnly());
			expect(await drive(id)).toMatchObject({ status: "failed", error: build.COPY_GONE });
			expect(await card()).toEqual(before);
			expect(await copiesFor("app")).toEqual(copies);
		},
	);

	it.each(["relink", "unlink", "move"])("keeps an intentional %s after interrupted rebuild setup", async (mode) => {
		await resume("base", 10);
		await application("other");
		const first = await start();
		await drive(first.id);
		const { copyId } = await setupOf(first.id);
		await pool.query("update resume set is_locked=true where id=$1", [copyId]);
		const { id } = await start();
		const stopped = wrapped(() => {
			throw new StepFailed("Lost setup after unlocking.");
		});
		expect((await drive(id, stopped)).status).toBe("failed");
		if (mode === "move")
			await pool.query("update resume set application_id='other',is_locked=true where id=$1", [copyId]);
		else await pool.query("update application set resume_id=$1 where id='app'", [mode === "relink" ? "base" : null]);
		const before = await card();
		const documents = () => getDb().select().from(tables.resume).orderBy(tables.resume.id);
		const rows = await documents();
		await runs.retryRun("alice", id, setupOnly());
		expect((await drive(id)).status).toBe("failed");
		expect(await card()).toEqual(before);
		expect(await documents()).toEqual(rows);
	});

	it.each(["before setup", "during unlock", "job relink", "archived", "published"])(
		"protects the previous copy on reassignment %s",
		async (mode) => {
			await resume("base", 10);
			await application("other");
			const first = await start();
			await drive(first.id);
			const { copyId } = await setupOf(first.id);
			await getDb().update(tables.resume).set({ isLocked: true }).where(eq(tables.resume.id, copyId));
			const previous = async () => (await getDb().select().from(tables.resume).where(eq(tables.resume.id, copyId)))[0];
			const before = await previous();
			const change = async () => {
				// Deliberately keep the revision identical. A timestamp check cannot prove the copy is still ours.
				if (mode === "job relink") await pool.query("update application set resume_id='base' where id='app'");
				else if (mode === "archived") await pool.query("update resume set archived_at=now() where id=$1", [copyId]);
				else if (mode === "published") await pool.query("update resume set is_public=true where id=$1", [copyId]);
				else {
					await pool.query("update resume set application_id='other' where id=$1", [copyId]);
					await pool.query("update application set resume_id=$1 where id='other'", [copyId]);
				}
			};
			if (mode === "before setup") await change();
			const { resumeService } = await import("../resume/service");
			const unlock = resumeService.setLocked;
			const spy = vi.spyOn(resumeService, "setLocked").mockImplementationOnce(async (input) => {
				if (mode !== "before setup") await change();
				return unlock(input);
			});
			try {
				const next = await start();
				const result = await drive(next.id);
				const after = await previous();
				expect(after).toEqual({
					...before,
					applicationId: mode === "job relink" || mode === "archived" || mode === "published" ? "app" : "other",
					isPublic: mode === "published",
					archivedAt: mode === "archived" ? expect.any(Date) : null,
				});
				if (mode === "before setup") {
					expect(spy).not.toHaveBeenCalled();
					expect(result.status).toBe("completed");
					expect((await setupOf(next.id)).copyId).not.toBe(copyId);
					expect((await card("other")).resumeId).toBe(copyId);
				} else expect(result.status).toBe("failed");
			} finally {
				spy.mockRestore();
			}
		},
	);

	it("refuses an interrupted setup whose saved copy moved to another job", async () => {
		await resume("base", 10);
		await application("other");
		const { id } = await start();
		const stopping = wrapped(() => {
			throw new StepFailed("Interrupted after copying.");
		});
		await drive(id, stopping);
		const [copy] = await copiesFor("app");
		if (!copy) throw new Error("No setup copy");
		await pool.query("update resume set application_id='other',is_locked=true where id=$1", [copy.id]);
		await runs.retryRun("alice", id, setupOnly());
		expect((await drive(id)).status).toBe("failed");
		expect(await copiesFor("other")).toEqual([{ id: copy.id, isLocked: true }]);
	});

	it("reuses and unlocks the last build's copy on a rebuild, and makes a new one once that copy is in Trash", async () => {
		await resume("base", 10);
		const first = await start();
		await drive(first.id);
		const { copyId } = await setupOf(first.id);
		await getDb().update(tables.resume).set({ isLocked: true }).where(eq(tables.resume.id, copyId));

		const second = await start();
		expect((await drive(second.id)).status).toBe("completed");
		expect(await setupOf(second.id)).toMatchObject({ baseId: "base", copyId });
		expect(await copiesFor("app")).toEqual([{ id: copyId, isLocked: false }]);

		await getDb().update(tables.resume).set({ trashedAt: new Date() }).where(eq(tables.resume.id, copyId));
		const third = await start();
		await drive(third.id);
		expect((await setupOf(third.id)).copyId).not.toBe(copyId);
	});

	it("keeps the last build's resume as it was edited in its history before a rebuild writes over it", async () => {
		await resume("base", 10);
		const first = await start();
		await drive(first.id);
		const { copyId } = await setupOf(first.id);
		const versions = async () =>
			(await getDb().select().from(tables.resumeVersion).where(eq(tables.resumeVersion.resumeId, copyId))).map(
				({ kind, data }) => [kind, data.basics.headline],
			);
		const copy = async () => {
			const [row] = await getDb().select().from(tables.resume).where(eq(tables.resume.id, copyId));
			if (!row) throw new Error("No copy");
			return row;
		};
		// Two saves of one editing session: its autosave keeps the first, and the second comes too soon for another.
		const { resumeService } = await import("../resume/service");
		for (const headline of ["First edit by hand", "Last edit by hand"]) {
			const { data } = await copy();
			await resumeService.update({
				id: copyId,
				userId: "alice",
				data: { ...data, basics: { ...data.basics, headline } },
				sessionId: "editor",
				proposalSafety: "v1",
			});
		}
		expect((await copy()).data.basics.headline).toBe("Last edit by hand");
		expect(await versions()).not.toContainEqual(["auto", "Last edit by hand"]);

		const second = await start();
		expect((await drive(second.id)).status).toBe("completed");
		expect((await setupOf(second.id)).copyId).toBe(copyId);
		expect(await versions()).toContainEqual(["auto", "Last edit by hand"]);
	});

	it("records a writer's request as a resume build, which AI usage lists", async () => {
		// A stand-in OpenAI-compatible provider on this machine: no test calls a real model.
		const server = createServer((request, response) => {
			request.resume();
			request.on("end", () => {
				response.writeHead(200, { "content-type": "application/json" });
				response.end(
					JSON.stringify({
						id: "stand-in",
						object: "chat.completion",
						created: 1,
						model: "made-up-model-first",
						choices: [{ index: 0, message: { role: "assistant", content: "A made-up draft." }, finish_reason: "stop" }],
						usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
					}),
				);
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const { port } = server.address() as AddressInfo;
			await getDb()
				.update(tables.aiProvider)
				.set({
					provider: "openai-compatible",
					baseUrl: `http://127.0.0.1:${port}/v1`,
					...encryptCredential("made-up-key"),
				})
				.where(eq(tables.aiProvider.id, "first"));
			const connection = { id: "first", label: "Made-up first", model: "made-up-model-first" };
			const reply = await callWriter({
				userId: "alice",
				system: "Write.",
				content: [{ type: "text", text: "The posting." }],
				signal: new AbortController().signal,
				lineup: { writer: connection, fallbacks: [] },
			});
			expect(reply).toMatchObject({ text: "A made-up draft.", writtenBy: { connection, fellBackFrom: [] } });
			const week = await readWeeklyAiUsage("alice", new Date(), true);
			expect(week.groups).toEqual([
				expect.objectContaining({ action: "resume-build", providerId: "first", requests: 1 }),
			]);
		} finally {
			server.close();
		}
	});

	it("runs setup and draft with a stand-in writer: the draft keeps every entry's company, title and dates", async () => {
		const [entry] = sampleResumeData.sections.experience.items;
		if (!entry) throw new Error("The sample resume changed");
		// The sample is laid out on three pages, so no shorter length could be reached.
		await resume("base", 10, { data: sampleResumeData, resumePages: 3 });
		await getDb()
			.insert(tables.careerFact)
			.values({
				id: "fact-combat",
				userId: "alice",
				text: "Built the combat system for 15+ enemy types at a made-up studio.",
				category: "accomplishment",
				source: { kind: "manual", id: "combat", quote: "combat" },
				sourceKey: "combat",
			});
		const reply = {
			targeting: {
				classification: "stretch",
				classificationWhy: "Games, not build farms.",
				primaryLane: null,
				secondaryLane: null,
				role: "Runs a build farm.",
				centralRequirements: ["Build farm", "Pipelines", "On-call"].map((requirement) => ({
					requirement,
					factIds: [],
					scope: "not-recorded",
					coverage: "open",
				})),
				requirements: [],
				preferenceChecks: [{ check: "On-call", status: "unknown", note: "" }],
				recruiterQuestion: null,
				keywords: [],
				leftOff: [],
				projects: [],
				gaps: ["No build farm in Knowledge."],
				postingConcerns: [],
			},
			draft: {
				headline: "Gameplay engineer",
				summary: "Gameplay engineer who built a combat system.",
				experience: [
					{
						id: entry.id,
						name: entry.company,
						bullets: [{ id: "b1", text: "Built the combat system for 15+ enemy types.", factIds: ["fact-combat"] }],
					},
				],
				projects: [],
				skills: [{ name: "Unity Engine", keywords: ["C#"] }],
			},
		};
		// A stand-in OpenAI-compatible provider on this machine: no test calls a real model.
		const bodies: string[] = [];
		const server = createServer((request, response) => {
			let body = "";
			request.on("data", (chunk: Buffer) => (body += chunk.toString()));
			request.on("end", () => {
				const check = checked(body);
				if (check === null) bodies.push(body);
				response.writeHead(200, { "content-type": "application/json" });
				response.end(
					JSON.stringify({
						id: "stand-in",
						object: "chat.completion",
						created: 1,
						model: "made-up-model-second",
						choices: [
							{
								index: 0,
								message: { role: "assistant", content: check ?? JSON.stringify(reply) },
								finish_reason: "stop",
							},
						],
						usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
					}),
				);
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const { port } = server.address() as AddressInfo;
			await getDb()
				.update(tables.aiProvider)
				.set({
					provider: "openai-compatible",
					baseUrl: `http://127.0.0.1:${port}/v1`,
					...encryptCredential("made-up-key"),
				});

			// Setup and the draft only: the steps after the draft are tested below.
			const procedures: ProcedureRegistry = {
				[build.RESUME_PACKAGE]: defineProcedure({
					name: build.RESUME_PACKAGE,
					steps: build.resumePackage.steps.slice(0, 2),
				}),
			};
			const { id } = await start("app", procedures);
			expect((await drive(id, procedures)).status).toBe("completed");
			expect(bodies).toHaveLength(1);
			expect(bodies[0]).toContain("Fictional Robotics is hiring a platform engineer");

			const [step] = await getDb()
				.select()
				.from(tables.careerRunStep)
				.where(and(eq(tables.careerRunStep.runId, id), eq(tables.careerRunStep.key, "draft")));
			expect(step).toMatchObject({
				status: "done",
				output: {
					targeting: { classification: "stretch", preferenceChecks: [{ check: "On-call", status: "unknown" }] },
					draft: reply.draft,
					gateReruns: 0,
					writtenBy: { connection: { id: "second" } },
				},
			});
			const [copy] = await getDb()
				.select({ data: tables.resume.data })
				.from(tables.resume)
				.where(eq(tables.resume.id, (await setupOf(id)).copyId));
			if (!copy) throw new Error("No copy");
			const identity = (data: typeof copy.data) =>
				data.sections.experience.items.map(({ id: itemId, company, position, period, dates, roles }) => ({
					itemId,
					company,
					position,
					period,
					dates,
					roles: roles.map(({ position: title, period: when, dates: roleDates }) => ({ title, when, roleDates })),
				}));
			const { draft } = (step?.output ?? {}) as { draft: Draft };
			const applied = applyDraft(copy.data, draft);
			expect(identity(applied)).toEqual(identity(copy.data));
			expect(applied.sections.experience.items[0]?.description).toContain(
				"Built the combat system for 15+ enemy types.",
			);
		} finally {
			server.close();
		}
	});

	describe("the whole build with stand-in models", () => {
		/** The made-up build: its base resume, its facts in Knowledge and rules for a last page at least 75% full. */
		async function seed(longBullets: number) {
			const made = buildFixture(longBullets);
			await resume("base", 10, { data: made.base });
			await getDb()
				.insert(tables.careerFact)
				.values(
					made.facts.map((fact) => ({
						id: fact.id,
						userId: "alice",
						text: fact.text,
						category: fact.category as "accomplishment",
						source: { kind: "manual" as const, id: fact.id, quote: fact.text },
						sourceKey: fact.id,
					})),
				);
			await career.saveResumeRules("alice", resumeRulesSchema.parse({ lastPageFill: 0.75 }));
			return made;
		}
		/**
		 * A stand-in OpenAI-compatible provider on this machine, answering by the step's prompt: no test calls a real
		 * model. `asks` counts the requests of each step.
		 */
		async function standIn(answers: { draft: unknown; fit: () => unknown; editor: unknown; answers?: unknown }) {
			const asks = { draft: 0, fit: 0, editor: 0, review: 0, triage: 0, answers: 0 };
			const server = createServer((request, response) => {
				let body = "";
				request.on("data", (chunk: Buffer) => (body += chunk.toString()));
				request.on("end", async () => {
					const check = checked(body);
					const step = body.includes("You fit a resume draft")
						? "fit"
						: body.includes("You are the editor in a resume build")
							? "editor"
							: body.includes("You are a recruiter")
								? "review"
								: body.includes("You triage the reviews")
									? "triage"
									: body.includes("You draft the answers to a job's application form")
										? "answers"
										: "draft";
					if (check === null) asks[step]++;
					const content =
						check ??
						(step === "review"
							? "A made-up review.\n\nFIT: 70%\nINTERVIEW: yes"
							: step === "fit"
								? await answers.fit()
								: step === "triage"
									? { findings: [], edits: [] }
									: answers[step]);
					response.writeHead(200, { "content-type": "application/json" });
					response.end(
						JSON.stringify({
							id: "stand-in",
							object: "chat.completion",
							created: 1,
							model: "made-up-model-second",
							choices: [
								{
									index: 0,
									message: {
										role: "assistant",
										content: typeof content === "string" ? content : JSON.stringify(content),
									},
									finish_reason: "stop",
								},
							],
							usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
						}),
					);
				});
			});
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			const { port } = server.address() as AddressInfo;
			await getDb()
				.update(tables.aiProvider)
				.set({
					provider: "openai-compatible",
					baseUrl: `http://127.0.0.1:${port}/v1`,
					...encryptCredential("made-up-key"),
				});
			return { asks, close: () => server.close() };
		}
		const draftReply = (made: ReturnType<typeof buildFixture>) => ({
			targeting: {
				...made.draftStep.targeting,
				centralRequirements: ["Combat systems", "Editor tools", "Console ports"].map((requirement) => ({
					requirement,
					factIds: [],
					scope: "not-recorded",
					coverage: "open",
				})),
			},
			draft: made.draft,
		});
		const stepsOf = (id: string) =>
			getDb().select().from(tables.careerRunStep).where(eq(tables.careerRunStep.runId, id));

		it("fits the draft, edits it, leaves the editor's rewrite on the copy and reviews the copy as it is then", async () => {
			const made = await seed(5);
			const [target, , , fourth, fifth] = made.long;
			const rewrite =
				"Made-up result 0: rebuilt the fictional asset pipeline so the nightly build finished before standup.";
			const stand = await standIn({
				draft: draftReply(made),
				fit: () => ({ moves: [{ remove: fifth?.id }, { remove: fourth?.id }] }),
				editor: {
					visual: "pass",
					seen: "text",
					findings: [{ rating: "medium", bulletId: target?.id, finding: "Long for what it says." }],
					rewrites: [{ bulletId: target?.id, text: rewrite, factIds: target?.factIds }],
					swap: null,
					changed: true,
				},
			});
			try {
				const { procedures } = await import("../runs/procedures");
				const { id } = await start("app", procedures);
				const run = await drive(id, procedures);
				expect(run).toMatchObject({ status: "completed", error: null });
				expect(stand.asks).toEqual({ draft: 1, fit: 1, editor: 1, review: 2, triage: 1, answers: 0 });

				const steps = new Map((await stepsOf(id)).map((step) => [step.key, step]));
				expect([...steps.values()].every((step) => step.status === "done")).toBe(true);
				// fit_editor and mechanical_editor ran after the editor, on the rewritten draft.
				const at = (key: string) => steps.get(key)?.finishedAt?.getTime() ?? 0;
				expect(at("editor")).toBeLessThanOrEqual(at("fit_editor"));
				expect(at("fit_editor")).toBeLessThanOrEqual(at("mechanical_editor"));
				expect(at("mechanical_editor")).toBeLessThanOrEqual(at("review_1"));
				const fitEditor = steps.get("fit_editor")?.output as { draft: Draft; measure: { pass: boolean } };
				expect(fitEditor.measure.pass).toBe(true);

				// The copy holds the fitted, edited draft, written whole on the base.
				const { copyId } = await setupOf(id);
				const [copy] = await getDb()
					.select({ data: tables.resume.data, aiOperationIds: tables.resume.aiOperationIds })
					.from(tables.resume)
					.where(eq(tables.resume.id, copyId));
				if (!copy) throw new Error("No copy");
				const description = copy.data.sections.experience.items[0]?.description ?? "";
				expect(description).toContain(rewrite);
				expect(description).not.toContain(fifth?.text);
				expect(description).not.toContain(fourth?.text);
				expect(copy.data).toEqual(parseResumeData(applyDraft(made.base, fitEditor.draft)));
				// The draft's, the fit's and the editor's requests are the copy's AI sources.
				expect(copy.aiOperationIds).toHaveLength(3);

				const { composeTargetingNote } = await import("./note");
				const note = composeTargetingNote(
					Object.fromEntries([...steps].map(([key, step]) => [key, step.output])) as never,
				);
				expect(note).toContain("## Editor pass");
				expect(note).toContain("**The pages were read as text.** Result: pass.");
				// Both reviewers read the PDF fit_editor measured.
				const review = steps.get("review_1")?.output as { sha256: string; reviewers: { fit: number }[] };
				expect(review.sha256).toBe((fitEditor as unknown as { sha256: string }).sha256);
				expect(review.reviewers.map((reviewer) => reviewer.fit)).toEqual([70, 70]);
				expect(note).toContain("## Reviews (round 1)");
			} finally {
				stand.close();
			}
		}, 120_000);

		it.each(["saved", "applied"] as const)(
			"leaves one copy for a %s job when Start over finishes",
			async (status) => {
				const made = await seed(5);
				const [, , , fourth, fifth] = made.long;
				let moves: { remove: string | undefined }[] = [];
				const stand = await standIn({
					draft: draftReply(made),
					fit: () => ({ moves }),
					editor: { visual: "pass", seen: "text", rewrites: [], swap: null, changed: false },
				});
				try {
					const { applicationService } = await import("../applications/service");
					if (status === "applied") await applicationService.update({ userId: "alice", id: "app", status });
					const { procedures } = await import("../runs/procedures");
					const first = await start("app", procedures);
					expect((await drive(first.id, procedures)).status).toBe("failed");
					const left = (await setupOf(first.id)).copyId;
					expect((await card()).resumeId).toBe(left);
					// The failed build wrote its draft on the copy, and the copy's history ends with that write.
					const draft = async () => {
						const [copy] = await getDb().select().from(tables.resume).where(eq(tables.resume.id, left));
						return copy?.data.sections.experience.items[0]?.description;
					};
					expect(await draft()).toContain(fifth?.text);
					const history = () =>
						getDb()
							.select()
							.from(tables.resumeVersion)
							.where(eq(tables.resumeVersion.resumeId, left))
							.orderBy(tables.resumeVersion.createdAt);
					expect((await history()).map(({ kind, sessionId }) => [kind, sessionId])).toEqual([
						["created", null],
						["auto", `build-${first.id}`],
					]);

					moves = [{ remove: fifth?.id }, { remove: fourth?.id }];
					const second = await start("app", procedures);
					expect(await drive(second.id, procedures)).toMatchObject({ status: "completed", error: null });
					const { copyId } = await setupOf(second.id);
					expect(copyId).toBe(left);
					expect(await copiesFor("app")).toEqual([{ id: left, isLocked: false }]);
					expect(await draft()).not.toContain(fifth?.text);
					expect((await history()).map((version) => version.sessionId)).toContain(`build-${first.id}`);
					expect(await card()).toMatchObject({ status, resumeId: left });
				} finally {
					stand.close();
				}
			},
			120_000,
		);

		it.each([
			["renamed, tagged and given its length", "before a retry"],
			["renamed, tagged and given its length", "between two writes of the build"],
			["shared and made private again", "before a retry"],
			["locked and unlocked", "before a retry"],
			["in Trash and back", "before a retry"],
		] as const)(
			"leaves a copy alone that was %s %s, though the build wrote on it after",
			async (what, when) => {
				const made = await seed(7);
				const { resumeService } = await import("../resume/service");
				const { documentsService } = await import("../documents/service");
				const { procedures } = await import("../runs/procedures");
				const copyOf = async (id: string) =>
					(await getDb().select().from(tables.resume).where(eq(tables.resume.id, id)))[0];
				let left = "";
				const change = async () => {
					const owned = { id: left, userId: "alice" };
					if (what === "renamed, tagged and given its length")
						await resumeService.update({ ...owned, name: "My own name", tags: ["mine"], resumePages: 1 });
					else if (what === "shared and made private again")
						for (const isPublic of [true, false]) await resumeService.update({ ...owned, isPublic });
					else if (what === "locked and unlocked")
						for (const isLocked of [true, false]) await resumeService.setLocked({ ...owned, isLocked });
					else {
						await documentsService.trash({ type: "resume", ...owned });
						await documentsService.restore({ type: "resume", ...owned });
					}
				};
				let fits = 0;
				const stand = await standIn({
					draft: draftReply(made),
					fit: async () => {
						if (when === "before a retry" || fits++) return { moves: [] };
						left = (await copiesFor("app"))[0]?.id ?? "";
						await change();
						return { moves: [{ remove: made.long[6]?.id }] };
					},
					editor: {},
				});
				try {
					const first = await start("app", procedures);
					expect((await drive(first.id, procedures)).status).toBe("failed");
					left = (await setupOf(first.id)).copyId;
					if (when === "before a retry") {
						await change();
						const changed = await copyOf(left);
						await runs.retryRun("alice", first.id, procedures);
						expect((await drive(first.id, procedures)).status).toBe("failed");
						// The retry wrote on it again, which must not hide the change.
						expect((await copyOf(left))?.updatedAt).not.toEqual(changed?.updatedAt);
					} else expect(await copyOf(left)).toMatchObject({ name: "My own name", tags: ["mine"], resumePages: 1 });
					const before = await copyOf(left);
					const second = await start("app", procedures);
					await drive(second.id, procedures);
					expect((await setupOf(second.id)).copyId).not.toBe(left);
					expect(await copyOf(left)).toEqual(before);
					expect(await copiesFor("app")).toHaveLength(2);
				} finally {
					stand.close();
				}
			},
			120_000,
		);

		it("fails the run when the writer finds nothing to remove from a resume that's too long, saying what to do", async () => {
			const made = await seed(7);
			const stand = await standIn({ draft: draftReply(made), fit: () => ({ moves: [] }), editor: {} });
			try {
				const { procedures } = await import("../runs/procedures");
				const { id } = await start("app", procedures);
				const run = await drive(id, procedures);
				expect(run.status).toBe("failed");
				const message = nothingToRemove({ pages: 3, target: 2, from: "account" });
				expect(run.error?.startsWith(`${message} base resume "Resume base"; length (3 pages for a target of 2;`)).toBe(
					true,
				);
				// The job shows the message alone.
				expect((await runs.getRun("alice", id)).display.failure).toBe(message);
				expect(stand.asks).toEqual({ draft: 1, fit: 2, editor: 0, review: 0, triage: 0, answers: 0 });
				const steps = new Map((await stepsOf(id)).map((step) => [step.key, step.status]));
				expect(steps.get("fit_draft")).toBe("failed");
				expect(steps.get("editor")).toBe("pending");
			} finally {
				stand.close();
			}
		}, 120_000);

		describe("the application form's answers", () => {
			const LINK = "https://job-boards.greenhouse.io/harborlabs/jobs/4001001";
			const ESSAY = "Tell us about a pipeline you rebuilt.";
			const CHOICE = "Which engine do you use?";
			const options = ["Unity", "Unreal Engine", "Another one"];
			const FORM = {
				ats: "greenhouse",
				fields: [
					{ label: "Resume/CV", type: "file", required: true, options: [], section: "application" },
					{ label: ESSAY, type: "long", required: true, options: [], section: "application" },
					{ label: CHOICE, type: "one", required: true, options, section: "application" },
					{ label: "Gender", type: "one", required: false, options: ["Woman", "Man"], section: "eeo" },
				],
			};
			const REPLY = {
				answers: [
					{ field: 2, answer: "I rebuilt the made-up asset pipeline so it streams its work.", factIds: [] },
					{ field: 3, answer: "Unreal Engine", factIds: [] },
					{ field: 4, answer: "Woman", factIds: [] },
				],
				left: [],
			};
			const drafted = [
				{ question: ESSAY, answer: "I rebuilt the made-up asset pipeline so it streams its work." },
				{ question: CHOICE, answer: "Unreal Engine" },
			];
			beforeEach(async () => {
				const { enableResumeBuild, markResumeBuild } = await import("../runs/resume-build");
				enableResumeBuild();
				form.read.mockResolvedValue(FORM);
				await getDb().update(tables.application).set({ sourceUrl: LINK }).where(eq(tables.application.id, "app"));
				return () => markResumeBuild(null);
			});
			type Answers = (typeof EMPTY_WORKSPACE)["answers"];
			const save = (answers: Answers) =>
				getDb()
					.insert(tables.careerWorkspace)
					.values({ applicationId: "app", userId: "alice", data: { ...EMPTY_WORKSPACE, checklist: [2], answers } });
			const workspace = async () =>
				(await getDb().select().from(tables.careerWorkspace).where(eq(tables.careerWorkspace.applicationId, "app")))[0]
					?.data;
			const row = (id: string, question: string, answer = `My own answer ${id}.`) => ({
				id,
				question,
				answer,
				factIds: [],
			});
			/** Builds the job with stand-in models from start to end. */
			async function whole(editor: unknown = {}, work = async () => (await start("app", (await registries()).now)).id) {
				const made = await seed(3);
				const stand = await standIn({
					draft: draftReply(made),
					fit: () => ({ moves: [] }),
					editor: {
						visual: "pass",
						seen: "text",
						findings: [],
						rewrites: [],
						swap: null,
						changed: false,
						...(editor as object),
					},
					answers: REPLY,
				});
				try {
					const id = await work();
					return { id, run: await drive(id, (await registries()).now), stand };
				} finally {
					stand.close();
				}
			}
			/** The server's procedures, and the build as it was before it had the step. */
			async function registries() {
				const { procedures } = await import("../runs/procedures");
				const steps = build.resumePackage.steps
					.filter((step) => step.key !== "answers")
					.map((step) => ({ ...step, reads: (step.reads ?? []).filter((key) => key !== "answers") }));
				const before = defineProcedure({ ...build.resumePackage, steps });
				return { now: procedures, before: { [build.RESUME_PACKAGE]: before } as ProcedureRegistry };
			}

			it("are in the Apply tab once the package is delivered, the choice as one of the options", async () => {
				const { id, run, stand } = await whole();
				expect(run).toMatchObject({ status: "completed", error: null });
				expect(stand.asks.answers).toBe(1);
				const saved = await workspace();
				expect(saved?.answers).toEqual(
					drafted.map((entry) => ({
						...entry,
						id: expect.any(String),
						factIds: [],
						aiOperationIds: [expect.any(String)],
					})),
				);
				// The screen reads them as it reads its own: the request behind them is one it may show.
				const { answers: _answers, ...rest } = saved ?? EMPTY_WORKSPACE;
				const { answers: _none, ...empty } = EMPTY_WORKSPACE;
				expect(rest).toEqual(empty);
				const { targetingNotes } = await card();
				expect(targetingNotes).toContain("- **Form:** 4 fields, 2 answers drafted for the Apply tab. Left for you: 2.");
				expect(targetingNotes).toContain('- "Gender": voluntary self-identification.');
				const detail = await runs.getRun("alice", id);
				expect(detail.steps.at(-2)?.display).toMatchObject({
					label: "Application answers",
					summary: "2 answers drafted.",
				});
			}, 120_000);

			it("never touch an answer the user has, written before the build or while it ran", async () => {
				const before = [
					{ ...row("mine", `  ${ESSAY.toUpperCase()} `), answer: "  My own words.  " },
					row("other", "Why us?"),
				];
				await save(before);
				const during = row("typed", CHOICE, "Something I typed meanwhile");
				form.read.mockImplementation(async () => {
					await getDb()
						.update(tables.careerWorkspace)
						.set({ data: { ...EMPTY_WORKSPACE, checklist: [2], answers: [...before, during] } });
					return FORM;
				});
				expect((await whole()).run).toMatchObject({ status: "completed" });
				expect(await workspace()).toEqual({ ...EMPTY_WORKSPACE, checklist: [2], answers: [...before, during] });
				expect((await card()).targetingNotes).toContain("An answer you already had for the same question was kept.");
			}, 120_000);

			it.each([
				["one place left", 29, 1],
				["no place left", 30, 0],
			])(
				"stop at what the workspace holds, with %s",
				async (_name, count, added) => {
					const mine = Array.from({ length: count }, (_, n) => row(`mine-${n}`, `My question ${n}`));
					await save(mine);
					expect((await whole()).run).toMatchObject({ status: "completed" });
					const saved = (await workspace())?.answers ?? [];
					expect(saved.slice(0, count)).toEqual(mine);
					expect(saved.slice(count)).toEqual(drafted.slice(0, added).map((entry) => expect.objectContaining(entry)));
				},
				120_000,
			);

			it("aren't saved when the application was submitted during the build, which is still delivered", async () => {
				await save([row("mine", "Why us?")]);
				form.read.mockImplementation(async () => {
					await getDb().update(tables.application).set({ submittedAt: new Date() });
					return FORM;
				});
				expect((await whole()).run).toMatchObject({ status: "completed" });
				expect((await workspace())?.answers).toEqual([row("mine", "Why us?")]);
				expect((await card()).targetingBuildStatus).toBe("built");
			}, 120_000);

			it("aren't saved by a run that failed or was canceled after drafting them", async () => {
				await save([row("mine", "Why us?")]);
				const was = await workspace();
				const finishing = await import("./finish");
				const fail = vi.spyOn(finishing, "finish").mockImplementationOnce(() => {
					throw new StepFailed("Try delivery again.");
				});
				try {
					const { id, run, stand } = await whole();
					expect(run).toMatchObject({ status: "failed" });
					expect(stand.asks.answers).toBe(1);
					expect(await workspace()).toEqual(was);
					await runs.retryRun("alice", id);
					await runs.cancelRun("alice", id);
					expect(await runOf(id)).toMatchObject({ status: "canceled" });
					expect(await workspace()).toEqual(was);
				} finally {
					fail.mockRestore();
				}
			}, 120_000);

			it("hold nothing back when they can't be saved: the package is delivered and the log names no one's data", async () => {
				const log = vi.spyOn(console, "error").mockImplementation(() => {});
				await pool.query(
					"alter table career_workspace add constraint refuse_answers check(jsonb_array_length(data->'answers') = 0)",
				);
				try {
					expect((await whole()).run).toMatchObject({ status: "completed", error: null });
					expect(await workspace()).toBeUndefined();
					expect((await card()).targetingBuildStatus).toBe("built");
					expect(log).toHaveBeenCalledWith("[runs] Could not save the build's application answers.");
				} finally {
					log.mockRestore();
					await pool.query("alter table career_workspace drop constraint refuse_answers");
				}
			}, 120_000);

			it("say in the note why there are none when the site's form can't be read, and the build is delivered", async () => {
				form.read.mockResolvedValue(null);
				const { run, stand } = await whole();
				expect(run).toMatchObject({ status: "completed", error: null });
				expect(stand.asks.answers).toBe(0);
				expect((await card()).targetingNotes).toContain(
					"- **Form:** no answers drafted: this site's form can't be read.",
				);
				expect(await workspace()).toBeUndefined();
			}, 120_000);

			it("come to a build that was paused before the update, which goes through to delivery", async () => {
				await getDb().update(tables.application).set({ jobDescription: null, sourceUrl: null });
				const { run, stand } = await whole({}, async () => {
					const { before } = await registries();
					const { id } = await start("app", before);
					expect((await drive(id, before)).status).toBe("paused");
					expect((await stepsOf(id)).map((step) => step.key)).not.toContain("answers");
					await getDb().update(tables.application).set({ jobDescription: POSTING, sourceUrl: LINK });
					await runs.resumeRun("alice", id);
					return id;
				});
				expect(run).toMatchObject({ status: "completed", error: null });
				expect(stand.asks.answers).toBe(1);
				expect((await workspace())?.answers).toEqual(drafted.map((entry) => expect.objectContaining(entry)));
				expect((await card()).targetingBuildStatus).toBe("built");
			}, 120_000);
		});

		it("fails the run after three fit tries that don't fix the length, and says so on the job", async () => {
			const made = await seed(7);
			const left = made.original.map((bullet) => bullet.id);
			const stand = await standIn({
				draft: draftReply(made),
				fit: () => ({ moves: [{ remove: left.pop() }] }),
				editor: {},
			});
			try {
				const { procedures } = await import("../runs/procedures");
				const { id } = await start("app", procedures);
				expect((await drive(id, procedures)).status).toBe("failed");
				expect((await runs.getRun("alice", id)).display.failure).toBe(
					stillTooLong({ pages: 3, target: 2, from: "account" }),
				);
				expect(stand.asks).toEqual({ draft: 1, fit: 3, editor: 0, review: 0, triage: 0, answers: 0 });
			} finally {
				stand.close();
			}
		}, 120_000);

		it("finishes with a short last page when the facts run out, and the targeting note says so", async () => {
			const made = await seed(1);
			const stand = await standIn({
				draft: draftReply(made),
				fit: () => ({ moves: [] }),
				editor: { visual: "pass", seen: "text", rewrites: [], swap: null, changed: false },
			});
			try {
				const { procedures } = await import("../runs/procedures");
				const { id } = await start("app", procedures);
				expect(await drive(id, procedures)).toMatchObject({ status: "completed", error: null });
				expect(stand.asks).toEqual({ draft: 1, fit: 2, editor: 1, review: 2, triage: 1, answers: 0 });
				const finish = (await stepsOf(id)).find((step) => step.key === "finish")?.output;
				expect((finish as { targetingNotes: string }).targetingNotes).toMatch(
					/^- \*\*Short of its length:\*\* 2 pages for a target of 2, the last page \d+% full\. /m,
				);
			} finally {
				stand.close();
			}
		}, 120_000);
	});

	describe("base resume", () => {
		const baseOf = async (applicationId = "app") => {
			const { id } = await start(applicationId);
			const run = await drive(id);
			return run.status === "completed" ? (await setupOf(id)).baseId : run.error;
		};

		it("takes the resume rules' base first", async () => {
			await resume("chosen", 30);
			await resume("linked", 20);
			await resume("latest", 0);
			await getDb().update(tables.application).set({ resumeId: "linked" }).where(eq(tables.application.id, "app"));
			await career.saveResumeRules("alice", resumeRulesSchema.parse({ baseResumeId: "chosen" }));
			expect(await baseOf()).toBe("chosen");
		});

		it("then the resume linked to the card, over a newer one", async () => {
			await resume("linked", 20);
			await resume("latest", 0);
			await getDb().update(tables.application).set({ resumeId: "linked" }).where(eq(tables.application.id, "app"));
			expect(await baseOf()).toBe("linked");
		});

		it.each(["rules", "linked", "relinked", "source gone"])(
			"starts a new build after a failed one from the resume the user chose (%s)",
			async (choice) => {
				await resume("linked", 20);
				await resume("latest", 0);
				await getDb().update(tables.application).set({ resumeId: "linked" }).where(eq(tables.application.id, "app"));
				const failing = wrapped(() => {
					throw new StepFailed("Stopped on purpose.");
				});
				const failed = await start();
				expect((await drive(failed.id, failing)).status).toBe("failed");
				const [left] = await copiesFor("app");
				expect((await card()).resumeId).toBe(left?.id);
				if (choice === "rules") {
					await resume("chosen", 30);
					await career.saveResumeRules("alice", resumeRulesSchema.parse({ baseResumeId: "chosen" }));
				} else if (choice === "relinked") {
					await resume("picked", 40);
					await getDb().update(tables.application).set({ resumeId: "picked" }).where(eq(tables.application.id, "app"));
				} else if (choice === "source gone") {
					await getDb().update(tables.resume).set({ trashedAt: new Date() }).where(eq(tables.resume.id, "linked"));
				}
				expect(await baseOf()).toBe(
					{ rules: "chosen", linked: "linked", relinked: "picked", "source gone": "latest" }[choice],
				);
				// The new build works on the failed one's copy. A job linked to another resume since keeps the two apart.
				const copies = await copiesFor("app");
				expect(copies).toHaveLength(choice === "relinked" ? 2 : 1);
				expect(copies).toContainEqual({ id: left?.id, isLocked: false });
			},
		);

		it("skips a linked resume made for this application, and resumes made for any application, archived or in Trash", async () => {
			await resume("made-for-this", 0, { applicationId: "app" });
			await application("other");
			await resume("made-for-other", 1, { applicationId: "other" });
			await resume("archived", 2, { archivedAt: new Date() });
			await resume("trashed", 3, { trashedAt: new Date() });
			await resume("older", 30);
			await resume("newest-plain", 20);
			await getDb()
				.update(tables.application)
				.set({ resumeId: "made-for-this" })
				.where(eq(tables.application.id, "app"));
			expect(await baseOf()).toBe("newest-plain");
		});

		it("stops when there is no resume to start from", async () => {
			await resume("made-for-this", 0, { applicationId: "app" });
			expect(await baseOf()).toBe("Create a resume for the build to start from.");
		});
	});

	it("fails on the missing connection, not the missing posting, when both are missing", async () => {
		await resume("base", 10);
		await application("bare");
		await getDb().update(tables.aiProvider).set({ enabled: false });
		const { id } = await start("bare");
		expect(await drive(id)).toMatchObject({
			status: "failed",
			error: "Add an AI connection and test it, then retry the build.",
		});
	});

	it("stops when the run has no application, when the application is gone, and when no AI connection works", async () => {
		await resume("base", 10);
		const none = await start(null);
		expect(await drive(none.id)).toMatchObject({ status: "failed", error: "This build has no application." });

		const gone = await start();
		await getDb().update(tables.application).set({ trashedAt: new Date() }).where(eq(tables.application.id, "app"));
		expect(await drive(gone.id)).toMatchObject({ status: "failed", error: "The application is gone." });

		await application("next", { jobDescription: POSTING });
		await getDb().update(tables.aiProvider).set({ enabled: false });
		const offline = await start("next");
		expect(await drive(offline.id)).toMatchObject({
			status: "failed",
			error: "Add an AI connection and test it, then retry the build.",
		});
	});
});
