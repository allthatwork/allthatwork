import type { BriefReply } from "./brief";
import type { InterviewReview } from "@reactive-resume/schema/career";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ORPCError } from "@orpc/client";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as tables from "@reactive-resume/db/schema";
import { careerProfileDataSchema } from "@reactive-resume/schema/career";
import { fixtureBase } from "../../test-build";
import { truncateCascade } from "../../test-database";
import { encryptCredential } from "../ai/credentials";

const fixture = vi.hoisted(() => ({ db: undefined as ReturnType<typeof drizzle> | undefined }));
vi.mock("@reactive-resume/db/client", () => ({
	get db() {
		return fixture.db;
	},
}));
vi.mock("../runs/limits", async (original) => ({
	...(await original<typeof import("../runs/limits")>()),
	RUN_RETRY_DELAY_MS: 0,
}));
vi.mock("@reactive-resume/env/server", async (original) => {
	const actual = await original<typeof import("@reactive-resume/env/server")>();
	return { env: { ...actual.env, AI_PROVIDER: undefined, AI_MODEL: undefined, AI_API_KEY: undefined } };
});

type Generate = () => Promise<unknown> | unknown;
/** What each made-up model does when it's asked, and every request it got: no test calls a provider. */
const models = vi.hoisted(() => ({
	behave: new Map<string, Generate[]>(),
	asked: [] as { model: string; action: string; prompt: string }[],
}));
vi.mock("../ai/service", () => ({
	getModel: vi.fn(
		(input: { model: string; usage: { action: string } }) =>
			new MockLanguageModelV4({
				modelId: input.model,
				doGenerate: async (options) => {
					models.asked.push({
						model: input.model,
						action: input.usage.action,
						prompt: JSON.stringify(options.prompt),
					});
					const queue = models.behave.get(input.model) ?? [];
					// The last behaviour repeats.
					const next = queue.length > 1 ? queue.shift() : queue[0];
					if (!next) throw new Error(`No behaviour for ${input.model}`);
					return (await next()) as never;
				},
			}),
	),
}));

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;
const HOUR_MS = 60 * 60_000;
const SENT = new Date("2026-11-10T12:00:00.000Z");
const BEFORE = new Date("2026-11-01T12:00:00.000Z");
const AFTER = new Date("2026-11-20T12:00:00.000Z");

const answer = (text: string) => () => ({
	content: [{ type: "text", text }],
	finishReason: { unified: "stop", raw: "stop" },
	usage: {
		inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
		outputTokens: { total: 5, text: 5, reasoning: 0 },
	},
	warnings: [],
});
const scored = (fit: number, verdict: string) =>
	answer(`Solid made-up candidate.\n\nFIT: ${fit}%\nINTERVIEW: ${verdict}`);
const limited = () => {
	throw new APICallError({
		message: "Status 429",
		url: "https://provider.example.test/v1/chat",
		requestBodyValues: {},
		statusCode: 429,
		responseHeaders: { "retry-after": "3600" },
		isRetryable: false,
	});
};
const REPLY: BriefReply = {
	headline: "Lead with the build farm.",
	doubts: ["No made-up cloud work."],
	changes: [{ factId: "corrected", reason: "The farm is the job.", quote: "a build farm of 600 imaginary machines" }],
	gaps: [{ text: "No Rust", status: "closed", answer: "I use it now.", factIds: ["added"] }],
	talkingPoints: [
		{ text: "You ran 600 machines.", factIds: ["corrected"] },
		{ text: "You learned Rust.", factIds: ["added"] },
	],
	missingFacts: ["The made-up award isn't in Knowledge."],
};
const briefed = (reply: Partial<BriefReply> = {}) => answer(JSON.stringify({ ...REPLY, ...reply }));

describe.skipIf(!databaseUrl)("the interview review", () => {
	let runs: typeof import("../runs/service").runsService;
	let worker: typeof import("../runs/worker");
	let career: typeof import("../career/service").careerService;
	let applications: typeof import("../applications/service").applicationService;
	let start: typeof import("./start").startInterviewReview;
	let startScheduled: typeof import("./start").startScheduledReview;
	let resumeBuild: typeof import("../runs/resume-build");
	let admin: Pool;
	let pool: Pool;
	const schemaName = `atw_interview_${randomUUID().replaceAll("-", "")}`;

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
		({ runsService: runs } = await import("../runs/service"));
		worker = await import("../runs/worker");
		({ careerService: career } = await import("../career/service"));
		({ applicationService: applications } = await import("../applications/service"));
		({ startInterviewReview: start, startScheduledReview: startScheduled } = await import("./start"));
		resumeBuild = await import("../runs/resume-build");
		resumeBuild.enableResumeBuild();
		// The first render starts the PDF renderer and reader: on a busy machine that alone can pass a test's time limit.
		const { measureRenderedResume } = await import("../resume/measure");
		await measureRenderedResume({ data: fixtureBase(), targetPages: 1 });
	}, 60_000);

	afterAll(async () => {
		resumeBuild?.markResumeBuild(null);
		await pool?.end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
		await admin?.end();
	});

	function db() {
		if (!fixture.db) throw new Error("Database unavailable");
		return fixture.db;
	}
	const interview = (id: string, at: Date) => ({
		id,
		type: "interview" as const,
		at,
		kind: "technical" as const,
		durationMinutes: 60,
		location: "",
		notes: "Bring the made-up diagram.",
		participants: [],
		audience: "other" as const,
		timezone: "UTC",
	});
	const fact = (id: string, text: string, values: Partial<typeof tables.careerFact.$inferInsert> = {}) => ({
		id,
		userId: "alice",
		text,
		category: "accomplishment" as const,
		source: { kind: "manual" as const, id, quote: text },
		sourceKey: id,
		createdAt: BEFORE,
		...values,
	});

	beforeEach(async () => {
		models.behave.clear();
		models.behave.set("made-up-w", [briefed()]);
		models.behave.set("made-up-a", [scored(72, "yes")]);
		models.behave.set("made-up-b", [scored(64, "maybe")]);
		models.asked.length = 0;
		await truncateCascade(pool, ["user"]);
		const suffix = randomUUID().slice(0, 8);
		const user = (id: string) => ({
			id,
			name: `${id} Example`,
			email: `${id}@example.test`,
			username: `${id}-${suffix}`,
			displayUsername: `${id}-${suffix}`,
			resumePages: 2,
		});
		await db()
			.insert(tables.user)
			.values([user("alice"), user("bob")]);
		// The resume as it is now differs from the version that was sent.
		const current = fixtureBase();
		current.basics.headline = "Made-up headline written after sending";
		const sent = fixtureBase();
		sent.basics.headline = "Runs a build farm of 400 imaginary machines";
		await db()
			.insert(tables.resume)
			.values([
				{ id: "resume", userId: "alice", name: "Fictional resume", slug: `resume-${suffix}`, data: current },
				{ id: "bobs", userId: "bob", name: "Bob's", slug: `bobs-${suffix}`, data: fixtureBase() },
			]);
		await db()
			.insert(tables.resumeVersion)
			.values({ id: "sent", resumeId: "resume", userId: "alice", kind: "sent", data: sent, createdAt: SENT });
		await db()
			.insert(tables.application)
			.values({
				id: "app",
				userId: "alice",
				company: "Fictional Robotics",
				role: "Platform Engineer",
				status: "interview",
				jobDescription: "Fictional Robotics is hiring a platform engineer to run its made-up build farm.",
				resumeId: "resume",
				sentResumeVersionId: "sent",
				targetingNotes: "Gap: no Rust.",
				activity: [
					interview("past", new Date(Date.now() - 48 * HOUR_MS)),
					interview("later", new Date(Date.now() + 72 * HOUR_MS)),
					interview("next", new Date(Date.now() + 24 * HOUR_MS)),
				],
			});
		await db()
			.insert(tables.careerFact)
			.values([
				// It came from the sent version, which the coach's context leaves out for that reason.
				fact("corrected", "Ran a build farm of 600 imaginary machines.", {
					source: { kind: "resume-version", id: "sent", quote: "Ran a build farm" },
					revisions: [
						{
							text: "Ran a build farm of 400 imaginary machines.",
							at: AFTER.toISOString(),
							category: "accomplishment",
							applicationId: null,
						},
					],
				}),
				fact("added", "Writes made-up Rust.", { createdAt: AFTER }),
				fact("old", "Speaks an invented language."),
				fact("off", "A switched-off secret.", { createdAt: AFTER, status: "excluded" }),
			]);
		await db()
			.insert(tables.careerStory)
			.values({
				id: "story",
				userId: "alice",
				createdAt: AFTER,
				updatedAt: new Date(),
				data: {
					applicationId: null,
					title: "The made-up outage",
					situation: "S",
					task: "T",
					action: "A",
					result: "",
					reflection: "",
					factIds: ["old"],
					tags: [],
				},
			});
		await connect(["w", "a", "b"]);
	});

	async function connect(ids: string[]) {
		await db()
			.insert(tables.aiProvider)
			.values(
				ids.map((id) => ({
					id,
					userId: "alice",
					label: `Made-up ${id}`,
					provider: "openai" as const,
					model: `made-up-${id}`,
					enabled: true,
					isDefault: id === "w",
					testStatus: "success" as const,
					...encryptCredential(`made-up-key-${id}`),
				})),
			);
		const data = careerProfileDataSchema.parse({
			builtInBuilds: true,
			buildModels: { mode: "manual", writer: "w", reviewers: ["a", "b"] },
		});
		await db()
			.insert(tables.careerProfile)
			.values({ userId: "alice", data })
			.onConflictDoUpdate({ target: tables.careerProfile.userId, set: { data } });
	}
	const begin = (input: { interviewId?: string; resumeId?: string } = {}) =>
		start({ userId: "alice", applicationId: "app", locale: "en-US", ...input });
	const runOf = async (id: string) => {
		const [run] = await db().select().from(tables.careerRun).where(eq(tables.careerRun.id, id));
		if (!run) throw new Error("No run");
		return run;
	};
	/** Works the run until it stops waiting for a worker, or until `key` is done. */
	async function drive(id: string, key?: string) {
		for (let i = 0; i < 20; i++) {
			const run = await runOf(id);
			if (key) {
				const steps = await db().select().from(tables.careerRunStep).where(eq(tables.careerRunStep.runId, id));
				if (steps.find((step) => step.key === key)?.status === "done") return run;
			}
			const due = run.status === "paused" && run.runAfter && run.runAfter <= new Date();
			if (run.status !== "queued" && run.status !== "running" && !due) return run;
			await worker.workNextRun();
		}
		throw new Error("The run didn't settle");
	}
	async function saved() {
		const items = await career.savedItems({ userId: "alice", applicationId: "app", kind: "interview-review" });
		const notices = await db()
			.select()
			.from(tables.careerNotification)
			.where(sql`${tables.careerNotification.notice}->>'type' = 'interview-review'`);
		return { items, notices };
	}
	/** The one review saved, with its one notice. */
	async function onlyReview() {
		const { items, notices } = await saved();
		expect([items.length, notices.length]).toEqual([1, 1]);
		return { item: items[0], data: items[0]?.data as InterviewReview, notice: notices[0] };
	}
	const setStep = (runId: string, key: string, values: Partial<typeof tables.careerRunStep.$inferInsert>) =>
		db()
			.update(tables.careerRunStep)
			.set(values)
			.where(and(eq(tables.careerRunStep.runId, runId), eq(tables.careerRunStep.key, key)));
	const setRun = (id: string, values: Partial<typeof tables.careerRun.$inferInsert>) =>
		db().update(tables.careerRun).set(values).where(eq(tables.careerRun.id, id));
	const brief = () => models.asked.filter((call) => call.prompt.includes("changesLeftOut")).at(-1)?.prompt ?? "";

	it("reviews the version that was sent and shows a corrected fact as changed and not on the resume", async () => {
		const [before] = await db().select().from(tables.resume).where(eq(tables.resume.id, "resume"));
		const run = await begin();
		expect((await drive(run.id)).error).toBeNull();
		expect((await runOf(run.id)).status).toBe("completed");

		const { item, data, notice } = await onlyReview();
		expect(data).toEqual({
			kind: "interview-review",
			headline: "Lead with the build farm.",
			resume: { source: "sent", name: "Fictional resume", date: SENT.toISOString() },
			since: SENT.toISOString(),
			reviewers: [
				{ model: "made-up-a", fit: 72, verdict: "yes", independent: true },
				{ model: "made-up-b", fit: 64, verdict: "maybe", independent: true },
			],
			doubts: REPLY.doubts,
			changes: [
				{ factId: "corrected", change: "changed", reason: "The farm is the job.", quote: null },
				{ factId: "added", change: "added", reason: "", quote: null },
			],
			changesNotShown: 0,
			storyIds: ["story"],
			gaps: REPLY.gaps,
			talkingPoints: REPLY.talkingPoints,
			missingFacts: REPLY.missingFacts,
			emptyFields: ["posting-link", "location", "salary", "interviewers"],
		});
		expect(item).toMatchObject({ title: data.headline, interviewId: "next", outdated: false });
		expect(item?.evidence).toEqual({
			factIds: expect.arrayContaining(["corrected", "added"]),
			storyIds: ["story"],
		});
		expect(notice).toMatchObject({
			applicationId: "app",
			url: "/dashboard/applications/app/prepare?round=next#review",
		});

		// The reviewers read the sent version, and only it and the posting.
		const reviews = models.asked.filter((call) => call.model !== "made-up-w");
		expect(reviews).toHaveLength(2);
		for (const { prompt } of reviews) {
			expect(prompt).toContain("400 imaginary machines");
			expect(prompt).not.toContain("written after sending");
			expect(prompt).not.toContain("600 imaginary");
		}
		// The brief gets today's text, the earlier one, the notes and the interview, and no switched-off fact.
		for (const text of ["600 imaginary", "400 imaginary", "The made-up outage", "no Rust", "made-up diagram"])
			expect(brief()).toContain(text);
		expect(JSON.stringify(models.asked)).not.toContain("switched-off secret");
		expect(models.asked.map((call) => call.action)).toEqual(models.asked.map(() => "interview-review"));

		// No resume was made or changed, and the job isn't being built.
		const resumes = await db().select().from(tables.resume).where(eq(tables.resume.userId, "alice"));
		expect(resumes).toEqual([before]);
		expect((await applications.getById({ id: "app", userId: "alice" })).targetingBuildStatus).toBeNull();

		// A later change to Knowledge makes the review outdated.
		await career.updateFact("alice", { id: "old", text: "Speaks two invented languages." });
		expect((await saved()).items[0]?.outdated).toBe(true);
	});

	const verdictsOf = (name: string) => [
		{ tag: "contradicted" as const, text: `In ${name} you said 1200 machines. Your Knowledge says 600.` },
		{ tag: "observation" as const, text: "Ines allows 8 seconds of a blank screen at most." },
	];
	/** A debrief as it is saved: what was typed, and what the review of it found. */
	const debrief = (name: string, values: Partial<typeof tables.careerArtifact.$inferInsert> = {}) => ({
		id: name,
		userId: "alice",
		applicationId: "app",
		interviewId: "past",
		title: name,
		data: {
			kind: "debrief" as const,
			round: `Round ${name}`,
			question: `Question asked in ${name}`,
			answer: `Transcript typed for ${name}`,
			landed: "mixed" as const,
			title: `Title of ${name}`,
			verdicts: verdictsOf(name),
			nextRound: `Advice after ${name}`,
			priority: `Priority after ${name}`,
			remember: `Remember from ${name}`,
			plan: [{ day: "mon" as const, minutes: 10, task: `Task from ${name}` }],
		},
		evidence: { factIds: ["corrected"], storyIds: [] },
		inputVersion: "v1",
		createdAt: new Date(Date.now() - 24 * HOUR_MS),
		...values,
	});
	/** Every fact last changed long ago, so no debrief is older than a change to Knowledge. */
	const settleKnowledge = () => db().update(tables.careerFact).set({ updatedAt: BEFORE });
	const message = () => {
		const [user] = (JSON.parse(brief()) as { role: string; content: { text: string }[] }[]).filter(
			(entry) => entry.role === "user",
		);
		return JSON.parse(user?.content[0]?.text ?? "{}") as {
			earlierRounds?: { round: string; date: string }[];
			preferences?: Record<string, unknown>;
		};
	};
	const roundsSent = () => message().earlierRounds?.map(({ round }) => round);

	it("sends what the earlier rounds found and what Preferences allow, and trusts neither as evidence", async () => {
		await settleKnowledge();
		const data = careerProfileDataSchema.parse({
			maxOfficeDays: 1,
			builtInBuilds: true,
			buildModels: { mode: "manual", writer: "w", reviewers: ["a", "b"] },
		});
		await db().update(tables.careerProfile).set({ data }).where(eq(tables.careerProfile.userId, "alice"));
		await db().insert(tables.careerArtifact).values(debrief("first"));
		models.behave.set("made-up-w", [
			briefed({
				talkingPoints: [{ text: "You ran 1200 machines.", factIds: ["corrected"] }, ...REPLY.talkingPoints],
				gaps: [
					{ text: "You said 1200 machines.", status: "closed", answer: "I ran 1200.", factIds: ["corrected"] },
					{ text: "Ines allows 8 seconds.", status: "narrower", answer: "I ran 600.", factIds: ["corrected"] },
				],
			}),
		]);
		const run = await begin();
		expect(await drive(run.id)).toMatchObject({ status: "completed", error: null });

		expect(message().earlierRounds).toEqual([
			{
				round: "Round first",
				date: expect.any(String),
				verdicts: verdictsOf("first"),
				nextRound: "Advice after first",
				priority: "Priority after first",
				remember: "Remember from first",
			},
		]);
		for (const typed of ["Transcript typed", "Question asked", "Title of", "Task from"])
			expect(JSON.stringify(models.asked)).not.toContain(typed);
		expect(message().preferences).toMatchObject({ maxOfficeDays: 1, timezone: "UTC" });
		expect(message().preferences).not.toHaveProperty("buildModels");
		// The reviewers stay blind to it.
		const reviews = JSON.stringify(models.asked.filter((call) => call.model !== "made-up-w"));
		for (const text of ["1200", "8 seconds", "maxOfficeDays"]) expect(reviews).not.toContain(text);

		const { data: review } = await onlyReview();
		expect(review.talkingPoints).toEqual(REPLY.talkingPoints);
		expect(review.gaps).toEqual([
			{ text: "You said 1200 machines.", status: "open", answer: "", factIds: ["corrected"] },
			{ text: "Ines allows 8 seconds.", status: "narrower", answer: "I ran 600.", factIds: ["corrected"] },
		]);
	});

	it("reads the newest three debriefs of this application's earlier rounds, and no others", async () => {
		await settleKnowledge();
		await db()
			.insert(tables.application)
			.values({ id: "other", userId: "alice", company: "Other", role: "Engineer", activity: [] });
		await db()
			.insert(tables.careerArtifact)
			.values([
				...[5, 2, 4, 3].map((hours) =>
					debrief(`${hours} hours ago`, { createdAt: new Date(Date.now() - hours * HOUR_MS) }),
				),
				debrief("another application", { applicationId: "other", interviewId: null }),
				debrief("no application", { applicationId: null, interviewId: null }),
				debrief("this round", { interviewId: "next" }),
				debrief("a later round", { interviewId: "later" }),
				debrief("a deleted round", { interviewId: "gone" }),
			]);
		await drive((await begin()).id);
		expect(roundsSent()).toEqual(["Round 2 hours ago", "Round 3 hours ago", "Round 4 hours ago"]);
	});

	it.each([
		["corrected", { text: "Speaks two invented languages." }, ["Round first"]],
		["switched off", { status: "excluded" }, []],
		["kept for another application", { applicationId: "other" }, []],
	] as const)("sends a debrief from before a fact was %s: %j", async (_name, change, sent) => {
		await settleKnowledge();
		await db()
			.insert(tables.application)
			.values({ id: "other", userId: "alice", company: "Other", role: "Engineer", activity: [] });
		await db().insert(tables.careerArtifact).values(debrief("first"));
		await career.updateFact("alice", { id: "old", ...change });
		await drive((await begin()).id);
		expect(roundsSent()).toEqual(sent);
	});

	it("doesn't send a debrief from before a correction the review isn't told about", async () => {
		await settleKnowledge();
		// Corrected after the debrief and before the version was sent: today's wording is all the review compares.
		const [at, saved] = [new Date("2026-11-08T12:00:00.000Z"), new Date("2026-11-05T12:00:00.000Z")];
		await db()
			.update(tables.careerFact)
			.set({
				text: "Ran a made-up migration.",
				revisions: [
					{
						text: "Ran the secret Willow migration.",
						at: at.toISOString(),
						category: "accomplishment",
						applicationId: null,
					},
				],
			})
			.where(eq(tables.careerFact.id, "old"));
		await db()
			.insert(tables.careerArtifact)
			.values(debrief("first", { createdAt: saved }));
		await drive((await begin()).id);
		expect(roundsSent()).toEqual([]);
	});

	it("still sends a debrief after a change to a fact this job never read", async () => {
		await settleKnowledge();
		await db()
			.insert(tables.application)
			.values({ id: "other", userId: "alice", company: "Other", role: "Engineer", activity: [] });
		await db()
			.insert(tables.careerFact)
			.values([
				fact("others", "Kept for the other job.", { applicationId: "other" }),
				fact("others-off", "Also kept for the other job.", { applicationId: "other" }),
			]);
		await db().insert(tables.careerArtifact).values(debrief("first"));
		await career.updateFact("alice", { id: "others", text: "Kept for the other job, reworded." });
		await career.updateFact("alice", { id: "others-off", status: "excluded" });
		await drive((await begin()).id);
		expect(roundsSent()).toEqual(["Round first"]);
	});

	it("keeps a number the call sent elsewhere, though an earlier round has it too", async () => {
		await settleKnowledge();
		await db().insert(tables.careerArtifact).values(debrief("first"));
		const data = { ...debrief("first").data, nextRound: "Next is 60 minutes. They want 2 office days." };
		await db().update(tables.careerArtifact).set({ data });
		const profile = tables.careerProfile;
		await db()
			.update(profile)
			.set({ data: sql`jsonb_set(${profile.data}, '{maxOfficeDays}', '2')` });
		const doubts = ["They want 2 office days a week."];
		models.behave.set("made-up-w", [briefed({ headline: "You have 60 minutes: open with the farm.", doubts })]);
		await drive((await begin()).id);
		expect((await onlyReview()).data).toMatchObject({ headline: "You have 60 minutes: open with the farm.", doubts });
	});

	it("doesn't send a debrief from before a fact was forgotten, or one that used a fact this job leaves out", async () => {
		await settleKnowledge();
		await db().insert(tables.careerArtifact).values(debrief("first"));
		await career.saveOverride("alice", { applicationId: "app", factId: "corrected", mode: "exclude" });
		models.behave.set("made-up-w", [briefed({ changes: [], gaps: [], talkingPoints: [] })]);
		await drive((await begin()).id);
		expect(roundsSent()).toEqual([]);
		await db().delete(tables.careerFactOverride);
		await drive((await begin()).id);
		expect(roundsSent()).toEqual(["Round first"]);
		await career.forgetFact("alice", "old");
		await drive((await begin()).id);
		expect(roundsSent()).toEqual([]);
	});

	it("finishes a review set up before it read earlier rounds with the message it had", async () => {
		await settleKnowledge();
		await db().insert(tables.careerArtifact).values(debrief("first"));
		const run = await begin();
		await drive(run.id, "setup");
		const step = tables.careerRunStep;
		await db()
			.update(step)
			.set({ output: sql`${step.output} - 'readsEarlierRounds'` })
			.where(and(eq(step.runId, run.id), eq(step.key, "setup")));
		expect(await drive(run.id)).toMatchObject({ status: "completed", error: null });
		expect(message()).not.toHaveProperty("earlierRounds");
		expect(message()).not.toHaveProperty("preferences");
		const { data } = await onlyReview();
		expect(data).toMatchObject({ headline: REPLY.headline, talkingPoints: REPLY.talkingPoints });
	});

	it("cuts a long headline to a row, and names the job when it repeats what only an earlier round said", async () => {
		await settleKnowledge();
		await db().insert(tables.careerArtifact).values(debrief("first"));
		const headline = "They will go deep on failover, and your resume never mentions it, so be ready to explain it";
		models.behave.set("made-up-w", [briefed({ headline }), briefed({ headline: "Lead with 1200 machines." })]);
		await drive((await begin()).id);
		await drive((await begin()).id);
		expect((await saved()).items.map((item) => item.title)).toEqual([
			"Fictional Robotics · Platform Engineer",
			"They will go deep on failover, and your resume never mentions it…",
		]);
	});

	it("builds the job while its review waits at a provider limit, then saves the review once", async () => {
		models.behave.set("made-up-a", [limited, scored(72, "yes")]);
		models.behave.set("made-up-b", [limited, scored(64, "maybe")]);
		const review = await begin();
		expect(await drive(review.id)).toMatchObject({ status: "paused", pauseReason: { kind: "provider-limit" } });

		const queue = () => applications.update({ id: "app", userId: "alice", targetingBuildStatus: "build" });
		expect((await queue()).targetingBuildStatus).toBe("building");
		const build = (await runs.forApplication("alice", "app")).find((run) => run.procedure === "resume-package");
		expect((await worker.claimRun())?.id).toBe(build?.id);
		// Canceling and queuing again leave the review alone.
		await applications.update({ id: "app", userId: "alice", targetingBuildStatus: null });
		await setRun(build?.id ?? "", { leaseUntil: null, lease: null });
		expect((await queue()).targetingBuildStatus).toBe("building");
		expect((await runOf(review.id)).status).toBe("paused");
		await applications.update({ id: "app", userId: "alice", targetingBuildStatus: null });

		// Two hours pass.
		const by = sql`interval '2 hours'`;
		const step = tables.careerRunStep;
		const rows = tables.careerBuildReview;
		await db()
			.update(rows)
			.set({ limitedUntil: sql`${rows.limitedUntil} - ${by}`, limitedSince: sql`${rows.limitedSince} - ${by}` });
		await setRun(review.id, { runAfter: new Date(Date.now() - 1_000) });
		await db()
			.update(step)
			.set({
				pauseReason: sql`jsonb_set(${step.pauseReason}, '{until}', to_jsonb('2026-01-01T00:00:00.000Z'::text))`,
			})
			.where(and(eq(step.runId, review.id), sql`${step.pauseReason} is not null`));
		expect(await drive(review.id)).toMatchObject({ status: "completed", error: null });
		await onlyReview();
	});

	describe("out of this month's AI budget on the server's connection", () => {
		const server = {
			AI_PROVIDER: "openai",
			AI_MODEL: "made-up-server",
			AI_API_KEY: "made-up-key",
			AI_PERSONAL_PROVIDERS: false,
		};
		const budget = { AI_MONTHLY_BUDGET_USD: 1, AI_INPUT_USD_PER_MILLION: 1, AI_OUTPUT_USD_PER_MILLION: 5 };
		const nextMonth = () => {
			const now = new Date();
			return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
		};
		const refuse = () => {
			throw new ORPCError("AI_BUDGET_REACHED", { status: 429, data: { resetAt: nextMonth().toISOString() } });
		};
		let saved: object;
		beforeEach(async () => {
			const { env } = await import("@reactive-resume/env/server");
			saved = { ...env };
			Object.assign(env, server, budget);
			// The server's own connection is the default, and the only one, while the operator turns personal ones off.
			await db().insert(tables.aiRequest).values({
				userId: "alice",
				operationId: "earlier",
				action: "assistant",
				providerId: "server-ai:alice",
				label: "Server AI",
				provider: "openai",
				model: "made-up-server",
				costMicros: 1_000_000,
			});
		});
		afterEach(async () => {
			const { env } = await import("@reactive-resume/env/server");
			for (const key of [...Object.keys(server), ...Object.keys(budget)]) Reflect.deleteProperty(env, key);
			Object.assign(env, saved);
		});
		const schedule = async () => {
			await db().transaction((tx) =>
				startScheduled(tx as never, { userId: "alice", applicationId: "app", locale: "en-US" }),
			);
			const active = (await runs.forApplication("alice", "app")).find((run) => run.status === "queued");
			if (!active) throw new Error("Nothing was started");
			return active;
		};

		it.each([
			["its reviewer is asked", []],
			["its brief is written", [scored(72, "yes")]],
		])("ends a scheduled review with that reason when %s, and the next one starts", async (_name, first) => {
			for (let time = 0; time < 2; time++) {
				models.behave.set("made-up-server", [...first, refuse]);
				const ended = await drive((await schedule()).id);
				expect(ended.status).toBe("failed");
				expect(ended.error).toMatch(/^You've used this month's AI budget on this server\. It starts again on \w+ 1\.$/);
			}
		});

		it("has a review the user started wait for next month", async () => {
			models.behave.set("made-up-server", [scored(72, "yes"), refuse]);
			expect(await drive((await begin()).id)).toMatchObject({
				status: "paused",
				pauseReason: { kind: "provider-limit", step: "brief", until: nextMonth().toISOString() },
			});
		});

		it("still has a scheduled review wait while some budget is left and only the provider is at its limit", async () => {
			await db().delete(tables.aiRequest);
			models.behave.set("made-up-server", [scored(72, "yes"), limited]);
			expect(await drive((await schedule()).id)).toMatchObject({
				status: "paused",
				pauseReason: { kind: "provider-limit", step: "brief" },
			});
		});
	});

	it.each([null, "queued", "running", "paused", "failed"] as const)(
		"queues, cancels and retries a build the same way with a review that is %s",
		async (status) => {
			const review = status ? await begin() : null;
			const lease = status === "running" ? { lease: "other", leaseUntil: new Date(Date.now() + HOUR_MS) } : {};
			const runAfter = status === "paused" ? new Date(Date.now() + HOUR_MS) : null;
			if (review && status) await setRun(review.id, { status, runAfter, ...lease });
			const before = review && (await runOf(review.id));
			const write = async (targetingBuildStatus: "build" | null) =>
				(await applications.update({ id: "app", userId: "alice", targetingBuildStatus })).targetingBuildStatus;
			const builds = async () =>
				(await runs.forApplication("alice", "app")).filter((run) => run.procedure === "resume-package");

			expect(await write("build")).toBe("building");
			expect(await write(null)).toBeNull();
			expect((await builds()).map((run) => run.status)).toEqual(["canceled"]);
			expect(await write("build")).toBe("building");
			const [build] = await builds();
			// It fails, and Retry build goes on with the same run.
			await setRun(build?.id ?? "", { status: "failed" });
			await db()
				.update(tables.application)
				.set({ targetingBuildStatus: "failed" })
				.where(eq(tables.application.id, "app"));
			expect(await write("build")).toBe("building");
			expect((await builds()).map((run) => [run.id === build?.id, run.status])).toEqual([
				[true, "queued"],
				[false, "canceled"],
			]);
			if (review) expect(await runOf(review.id)).toEqual(before);
		},
	);

	/** What the job's conversation says, in order. */
	const said = async () =>
		(await db().select().from(tables.agentMessage).orderBy(tables.agentMessage.sequence)).map((row) => row.uiMessage);
	const shown = async (id: string) => {
		const run = await runs.getRun("alice", id);
		return { ...run, step: (key: string) => run.steps.find((step) => step.key === key)?.display };
	};

	it("names its steps, and what each found, as the run goes", async () => {
		await db().update(tables.user).set({ timezone: "Pacific/Auckland" }).where(eq(tables.user.id, "alice"));
		const run = await begin();
		await drive(run.id, "setup");
		expect((await shown(run.id)).steps.map((step) => step.display.label)).toEqual([
			"Read the job",
			"Review the resume",
			"Compare with Knowledge",
			"Save the review",
		]);
		// 12:00 UTC on Nov 10 is Nov 11 in Auckland.
		expect((await shown(run.id)).step("setup")).toMatchObject({
			summary: "Fictional resume, sent Nov 11, and the saved posting",
			summaryCode: { code: "review-read", resume: "Fictional resume", sent: true, month: 11, day: 11 },
		});

		// The reviewers answer at their own pace: B is still reading when A has answered.
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		models.behave.set("made-up-b", [() => held.then(scored(64, "maybe"))]);
		const working = worker.workNextRun();
		const row = eq(tables.careerBuildReview.runId, run.id);
		await vi.waitFor(
			async () => expect(await db().select().from(tables.careerBuildReview).where(row)).toHaveLength(1),
			{
				timeout: 20_000,
			},
		);
		expect((await shown(run.id)).step("review")).toMatchObject({
			summary: "1 of 2 reviewers are done",
			members: [
				{ letter: "A", status: "ran", score: 72, verdict: "yes", model: "made-up-a" },
				{ letter: "B", status: "reading", score: null, verdict: null, model: "made-up-b", note: null },
			],
		});
		release();
		await working;
		expect((await shown(run.id)).step("review")).toMatchObject({
			summary: "Fit 72% and 64%",
			members: [{ letter: "A" }, { letter: "B", status: "ran", score: 64, verdict: "maybe" }],
		});
	});

	it("goes on at once with Resume now, and tells the job's conversation in text only", async () => {
		models.behave.set("made-up-a", [limited, scored(72, "yes")]);
		models.behave.set("made-up-b", [limited, scored(64, "maybe")]);
		const run = await begin();
		expect((await drive(run.id)).status).toBe("paused");
		expect((await shown(run.id)).step("review")?.members).toMatchObject([
			{ letter: "A", status: "limited" },
			{ letter: "B", status: "limited" },
		]);
		const first = await said();
		expect(first).toEqual([
			{
				id: `interview-review:${run.id}:2:provider-limit`,
				role: "assistant",
				parts: [
					{
						type: "text",
						text: expect.stringMatching(
							/^The resume review for Fictional Robotics is paused\. Made-up [ab] hit its limit\. I'll go on at .+ when the limit resets\.$/,
						),
					},
				],
			},
		]);

		// The provider said an hour. The user knows better.
		await runs.resumeRun("alice", run.id);
		expect(await drive(run.id)).toMatchObject({ status: "completed", error: null });
		await onlyReview();
		const later = await said();
		expect(later).toHaveLength(2);
		expect(later[1]?.parts).toEqual([
			{
				type: "text",
				text: "The resume review for Fictional Robotics is ready. It's on the Interview prep tab.",
			},
		]);
	});

	it("says why it failed, and nothing when it is retried or canceled", async () => {
		models.behave.set("made-up-w", [answer("Sorry.")]);
		const run = await begin();
		expect((await drive(run.id)).status).toBe("failed");
		expect((await shown(run.id)).display).toMatchObject({
			stoppedAt: 2,
			kept: [0, 1],
			failureCode: "review-unreadable",
			failure: "The review's reply couldn't be read twice.",
		});
		await runs.retryRun("alice", run.id);
		await runs.cancelRun("alice", run.id);
		expect((await said()).map((message) => message.parts)).toEqual([
			[
				{
					type: "text",
					text: "The resume review for Fictional Robotics failed. The review's reply couldn't be read twice. See the Interview prep tab.",
				},
			],
		]);
	});

	it("saves one review and one notice however often it finishes", async () => {
		const run = await begin();
		await drive(run.id);
		const first = await onlyReview();
		// Its worker died after writing them, before the step was saved.
		await setStep(run.id, "finish", { status: "running", output: null, finishedAt: null });
		await setRun(run.id, { status: "running", lease: "gone", leaseUntil: new Date(Date.now() - HOUR_MS) });
		expect((await drive(run.id)).status).toBe("completed");
		expect((await onlyReview()).item?.id).toBe(first.item?.id);
	});

	it("asks once more when the reply can't be read, then fails, and a retry asks no reviewer again", async () => {
		models.behave.set("made-up-w", [answer("Sorry."), answer('{"headline": 1}'), briefed()]);
		const run = await begin();
		expect(await drive(run.id)).toMatchObject({
			status: "failed",
			error: expect.stringMatching(/couldn't be read twice/),
		});
		expect(brief()).toContain("lastReplyRefused");
		expect((await saved()).items).toEqual([]);
		await runs.retryRun("alice", run.id);
		expect((await drive(run.id)).status).toBe("completed");
		await onlyReview();
		expect(models.asked.filter((call) => call.model !== "made-up-w")).toHaveLength(2);
	});

	it("leaves out a fact that stopped reaching the AI before it was saved, and everything resting on it", async () => {
		const run = await begin();
		await drive(run.id, "brief");
		await career.updateFact("alice", { id: "added", status: "excluded" });
		expect((await drive(run.id)).status).toBe("completed");
		const { item, data } = await onlyReview();
		expect(data.changes.map((change) => change.factId)).toEqual(["corrected"]);
		expect(data.talkingPoints).toEqual([REPLY.talkingPoints[0]]);
		expect(data.gaps).toEqual([{ text: "No Rust", status: "open", answer: "", factIds: [] }]);
		expect(JSON.stringify([item?.data, item?.evidence])).not.toContain('added"');
		// The headline may have repeated it, so the job's name stands in.
		const { company, role } = await applications.getById({ id: "app", userId: "alice" });
		expect([data.headline, item?.title]).toEqual([`${company} · ${role}`, `${company} · ${role}`]);
		expect(item?.outdated).toBe(true);
	});

	it("shows the most important changes and counts the rest", async () => {
		await db()
			.insert(tables.careerFact)
			.values(
				Array.from({ length: 15 }, (_, n) => fact(`extra-${n}`, `Made-up result number ${n}.`, { createdAt: AFTER })),
			);
		const run = await begin();
		await drive(run.id);
		const { data, item } = await onlyReview();
		expect(data.changes).toHaveLength(12);
		// Library counts only the facts the review shows, not the changes past the cap.
		const cited = [...data.gaps, ...data.talkingPoints].flatMap((entry) => entry.factIds);
		const shown = new Set([...data.changes.map((change) => change.factId), ...cited]);
		expect(new Set(item?.evidence.factIds)).toEqual(shown);
		expect(data.changes[0]?.factId).toBe("corrected");
		expect(data.changesNotShown).toBe(5);
	});

	it("reviews the resume the user picks as it is now, still counting changes from the day one was sent", async () => {
		const run = await begin({ interviewId: "later", resumeId: "resume" });
		await drive(run.id);
		const { item, data } = await onlyReview();
		expect(data.resume).toMatchObject({ source: "picked", name: "Fictional resume", id: "resume" });
		// The old wording of a changed fact is read on the day the resume was sent, not on the picked one's own day.
		expect(data.since).toBe(SENT.toISOString());
		expect(data.changes).toHaveLength(2);
		expect(item?.interviewId).toBe("later");
		expect(models.asked[0]?.prompt).toContain("written after sending");

		// Never sent: from the picked resume's own last save, which is after every change here.
		await db().update(tables.application).set({ sentResumeVersionId: null }).where(eq(tables.application.id, "app"));
		await drive((await begin({ resumeId: "resume" })).id);
		const { items } = await saved();
		expect(items[0]?.data).toMatchObject({ kind: "interview-review", changes: [] });
	});

	it("says what is missing, one thing at a time, and starts nothing", async () => {
		const set = (values: Partial<typeof tables.application.$inferInsert>) =>
			db().update(tables.application).set(values).where(eq(tables.application.id, "app"));
		await db().update(tables.aiProvider).set({ testStatus: "failure" });
		await set({ sentResumeVersionId: null, jobDescription: " ", activity: [interview("past", BEFORE)] });
		const refuses = (message: string, reason: string) =>
			expect(begin()).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message, data: { reason } });
		await refuses("No sent resume is saved for this application. Pick the resume you sent to review it.", "no-resume");
		await set({ sentResumeVersionId: "sent" });
		await refuses("Add the interview first, then start the review.", "no-interview");
		await set({ activity: [interview("next", new Date(Date.now() + HOUR_MS))] });
		await refuses("Add the job posting to this application first.", "no-posting");
		await set({ jobDescription: "A made-up posting." });
		await refuses("Connect an AI provider in Settings first.", "no-connection");
		await expect(begin({ interviewId: "nope" })).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(begin({ resumeId: "bobs" })).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(start({ userId: "bob", applicationId: "app", locale: "en-US" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(await db().select().from(tables.careerRun)).toEqual([]);

		await db().update(tables.aiProvider).set({ testStatus: "success" });
		await begin();
		await expect(begin()).rejects.toMatchObject({ code: "CONFLICT", data: { reason: "run-active" } });
	});

	it("stops when the job goes to Trash, and fails when its interview is gone", async () => {
		const run = await begin();
		await drive(run.id, "setup");
		await applications.delete({ id: "app", userId: "alice" });
		expect((await runOf(run.id)).status).toBe("canceled");
		expect(models.asked).toEqual([]);

		await db().update(tables.application).set({ trashedAt: null }).where(eq(tables.application.id, "app"));
		const again = await begin();
		await drive(again.id, "review");
		await db().update(tables.application).set({ activity: [] }).where(eq(tables.application.id, "app"));
		expect(await drive(again.id)).toMatchObject({
			status: "failed",
			error: expect.stringMatching(/interview is no longer on this application/),
		});
		expect((await saved()).items).toEqual([]);

		// A failed review of a job in Trash isn't retried: nothing more is sent to a provider.
		const asked = models.asked.length;
		await applications.delete({ id: "app", userId: "alice" });
		await expect(runs.retryRun("alice", again.id)).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await runOf(again.id)).status).toBe("failed");
		expect(models.asked).toHaveLength(asked);
	});
});
