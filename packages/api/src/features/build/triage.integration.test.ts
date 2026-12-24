import type { ProcedureRegistry } from "../runs/procedures";
import type { FitOutput } from "./fit";
import type { ReviewOutput } from "./reviews";
import type { Skipped, TriageOutput } from "./triage";
import type { Draft } from "@reactive-resume/schema/build";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as tables from "@reactive-resume/db/schema";
import { careerProfileDataSchema } from "@reactive-resume/schema/career";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { stableId } from "@reactive-resume/utils/string";
import { checker, checkerReply, fixture as buildFixture, unsupported } from "../../test-build";
import { truncateCascade } from "../../test-database";
import { encryptCredential } from "../ai/credentials";

// The whole build, round 1 to round 2, on the real runner, renderer and database, with made-up models: no test calls
// a provider.

const fixture = vi.hoisted(() => ({ db: undefined as ReturnType<typeof drizzle> | undefined }));
vi.mock("@reactive-resume/db/client", () => ({
	getPool: () => fixture.db?.$client,
	get db() {
		return fixture.db;
	},
}));
vi.mock("../runs/limits", () => ({
	RUN_STEP_ATTEMPTS: 3,
	RUN_LEASE_MS: 30_000,
	RUN_HEARTBEAT_MS: 10_000,
	RUN_WORKER_IDLE_MS: 20,
	RUN_RETRY_DELAY_MS: 0,
	RUN_CLAIM_CANDIDATES: 20,
	RUN_ERROR_CHARS: 2_000,
}));
vi.mock("@reactive-resume/env/server", async (original) => {
	const actual = await original<typeof import("@reactive-resume/env/server")>();
	return { env: { ...actual.env, AI_PROVIDER: undefined, AI_MODEL: undefined, AI_API_KEY: undefined } };
});

type Step = "draft" | "fit" | "editor" | "triage" | "writing" | "rewrite";
/** What each made-up model answers, by the writer's step or as a reviewer, and every request it got. */
const models = vi.hoisted(() => ({
	writer: {} as Partial<Record<"draft" | "fit" | "editor" | "triage" | "writing" | "rewrite", (() => unknown)[]>>,
	limitSecondReview: false,
	aliases: false,
	onReview: undefined as undefined | ((model: string, round: number) => Promise<void>),
	asked: [] as { model: string; step: string }[],
}));
vi.mock("../ai/service", () => ({
	getModel: vi.fn(
		(input: {
			model: string;
			usage: { userId: string; operationId: string; action: "resume-build"; providerId: string; label: string };
		}) =>
			new MockLanguageModelV4({
				modelId: input.model,
				doGenerate: async (options) => {
					// Recorded as the real transport records a request, so a copy can name it as its AI source.
					const { userId, operationId, action, providerId, label } = input.usage;
					await fixture.db
						?.insert(tables.aiRequest)
						.values({ userId, operationId, action, providerId, label, provider: "openai", model: input.model });
					const check = checkerReply(input.model, options.prompt);
					if (check) {
						models.asked.push({ model: input.model, step: "support" });
						return check as never;
					}
					const system = String(options.prompt.find((message) => message.role === "system")?.content ?? "");
					const step: Step | "review" = !system
						? "review"
						: system.includes("You triage the reviews")
							? "triage"
							: system.includes("You are the editor")
								? "editor"
								: system.includes("You fit a resume draft")
									? "fit"
									: system.includes("You fix the wording")
										? "writing"
										: system.includes("You wrote a resume draft. A check read")
											? "rewrite"
											: "draft";
					models.asked.push({ model: input.model, step });
					if (step === "review") {
						const calls = models.asked.filter((call) => call.model === input.model && call.step === "review");
						await models.onReview?.(input.model, calls.length);
						if (models.limitSecondReview && input.model === "made-up-b" && calls.length === 2) limited();
						return reply(
							`The nightly build bullet could state when the build finished. Reviewed by ${input.model}.\n\nFIT: 70%\nINTERVIEW: yes`,
							models.aliases ? `alias-${providerId}` : undefined,
						)();
					}
					const queue = models.writer[step] ?? [];
					// The last answer repeats.
					const next = queue.length > 1 ? queue.shift() : queue[0];
					if (!next) throw new Error(`No ${step} answer`);
					return next() as never;
				},
			}),
	),
}));

const reply = (value: unknown, modelId?: string) => () =>
	({
		...(modelId ? { response: { modelId } } : {}),
		content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
		finishReason: { unified: "stop", raw: "stop" },
		usage: {
			inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
			outputTokens: { total: 5, text: 5, reasoning: 0 },
		},
		warnings: [],
	}) as never;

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

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;
const HIDE_PROJECT_LISTS = {
	mode: "semantic",
	source: { languageVersion: 1, text: 'section[type="projects"] rich-text > list { display: none; }' },
} as const;
const REWRITE =
	"Made-up result 0: rebuilt the fictional asset pipeline so the nightly build finished before the morning standup.";

describe.skipIf(!databaseUrl)("triage and round 2", () => {
	let build: typeof import("./procedure");
	let runs: typeof import("../runs/service").runsService;
	let worker: typeof import("../runs/worker");
	let career: typeof import("../career/service").careerService;
	let procedures: ProcedureRegistry;
	let admin: Pool;
	let pool: Pool;
	const schemaName = `atw_triage_${randomUUID().replaceAll("-", "")}`;
	const made = buildFixture(3);
	const target = made.long[0];
	const first = made.original[0];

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
		({ procedures } = await import("../runs/procedures"));
	}, 60_000);

	afterAll(async () => {
		await pool?.end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
		await admin?.end();
	});

	function db() {
		if (!fixture.db) throw new Error("Database unavailable");
		return fixture.db;
	}

	beforeEach(async () => {
		checker.next = [];
		checker.asked = [];
		models.writer = {};
		models.limitSecondReview = false;
		models.aliases = false;
		models.onReview = undefined;
		models.asked.length = 0;
		await truncateCascade(pool, ["user"]);
		const suffix = randomUUID().slice(0, 8);
		await db()
			.insert(tables.user)
			.values({
				id: "alice",
				name: "Alice Example",
				email: "alice@example.test",
				username: `alice-${suffix}`,
				displayUsername: `alice-${suffix}`,
				resumePages: 2,
			});
		await db().insert(tables.application).values({
			id: "app",
			userId: "alice",
			company: "Fictional Arcade",
			role: "Gameplay Engineer",
			jobDescription: made.setup.posting.text,
		});
		await db()
			.insert(tables.resume)
			.values({ id: "base", userId: "alice", name: "Base", slug: `base-${suffix}`, data: made.base });
		await seedFacts(made.facts);
		await career.saveResumeRules(
			"alice",
			resumeRulesSchema.parse({
				lastPageFill: 0.75,
				rejectedClaims: [{ match: "game director", why: "never held the title", instead: "gameplay lead" }],
			}),
		);
	});

	async function seedFacts(facts: typeof made.facts) {
		await db()
			.insert(tables.careerFact)
			.values(
				facts.map((fact) => ({
					id: fact.id,
					userId: "alice",
					text: fact.text,
					category: fact.category as "accomplishment",
					source: { kind: "manual" as const, id: fact.id, quote: fact.text },
					sourceKey: fact.id,
				})),
			);
	}

	/** Usable connections, one per model, `w` the writer with no fallback, and `reviewers` the reviewers. */
	async function connect(reviewers: string[], fallbacks: string[] = []) {
		const ids = ["w", ...reviewers];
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
		const data = careerProfileDataSchema.parse({ buildModels: { mode: "manual", writer: "w", reviewers, fallbacks } });
		await db()
			.insert(tables.careerProfile)
			.values({ userId: "alice", data })
			.onConflictDoUpdate({ target: tables.careerProfile.userId, set: { data } });
	}

	/** The writer's answers: a draft (`classification` and `draft` as given), no fit moves, an editor that passes. */
	function write(triage: (() => unknown)[], values: { classification?: string; draft?: Draft } = {}) {
		const classification = values.classification ?? "core-fit";
		models.writer = {
			draft: [
				reply({
					targeting: {
						...made.draftStep.targeting,
						classification,
						centralRequirements: ["Combat systems", "Editor tools", "Console ports"].map((requirement) => ({
							requirement,
							factIds: [],
							scope: "not-recorded",
							coverage: "open",
						})),
					},
					draft: values.draft ?? made.draft,
				}),
			],
			fit: [reply({ moves: [] })],
			editor: [reply({ visual: "pass", seen: "text", findings: [], rewrites: [], swap: null, changed: false })],
			triage,
		};
	}
	const finding = (id: string, letters: string[], kind: string) => ({
		id,
		finding: `Made-up finding ${id}.`,
		letters,
		kind,
		done: "fixed",
		why: "Made-up reason.",
	});
	const edit = (findingId: string, bullet: typeof target, text: string) => ({
		finding: findingId,
		bulletId: bullet?.id,
		text,
		factIds: bullet?.factIds,
		change: `Rewrote a bullet for ${findingId}.`,
	});

	const runOf = async (id: string) => {
		const [run] = await db().select().from(tables.careerRun).where(eq(tables.careerRun.id, id));
		if (!run) throw new Error("No run");
		return run;
	};
	async function drive(id: string, stop?: AbortSignal) {
		for (let i = 0; i < 40; i++) {
			const run = await runOf(id);
			const due = run.status === "paused" && run.runAfter && run.runAfter <= new Date();
			if (run.status !== "queued" && run.status !== "running" && !due) return run;
			await worker.workNextRun(procedures, stop);
			if (stop?.aborted) return runOf(id);
		}
		throw new Error("The run didn't settle");
	}
	const start = () =>
		runs.startRun({ userId: "alice", procedure: build.RESUME_PACKAGE, applicationId: "app" }, procedures);
	const outputs = async (id: string) =>
		new Map(
			(await db().select().from(tables.careerRunStep).where(eq(tables.careerRunStep.runId, id))).map((step) => [
				step.key,
				step.output,
			]),
		);
	const rounds = async (id: string) =>
		(
			await db()
				.select({ round: tables.careerBuildReview.round })
				.from(tables.careerBuildReview)
				.where(eq(tables.careerBuildReview.runId, id))
		)
			.map((row) => row.round)
			.sort();
	const asks = (step: string) => models.asked.filter((entry) => entry.step === step).length;
	async function copyText(id: string) {
		const steps = await outputs(id);
		const { copyId } = steps.get("setup") as { copyId: string };
		const [copy] = await db().select().from(tables.resume).where(eq(tables.resume.id, copyId));
		return copy?.data.sections.experience.items[0]?.description ?? "";
	}
	async function note(id: string) {
		const { composeTargetingNote } = await import("./note");
		return composeTargetingNote(Object.fromEntries(await outputs(id)) as never);
	}

	const change = (modelId?: string) =>
		reply({ findings: [finding("f1", ["A", "B"], "shared")], edits: [edit("f1", target, REWRITE)] }, modelId);
	async function linked(id: string) {
		const { copyId } = (await outputs(id)).get("setup") as { copyId: string };
		const [copy] = await db().select().from(tables.resume).where(eq(tables.resume.id, copyId));
		if (!copy) throw new Error("No linked copy");
		return copy;
	}
	async function editCopy(id: string) {
		const copy = await linked(id);
		copy.data.basics.headline = "The user's concurrent edit";
		await db().update(tables.resume).set({ data: copy.data }).where(eq(tables.resume.id, copy.id));
	}
	it("shows all 27 reviewer slots and links only to their reviewed copy", async () => {
		await connect(Array.from({ length: 27 }, (_, i) => `seat-${i}`));
		write([], { classification: "stretch" });
		const { markResumeBuild } = await import("../runs/resume-build");
		markResumeBuild(build.resumePackage, procedures);
		try {
			models.onReview = async (model, round) => {
				if (round === 1 && ["made-up-seat-0", "made-up-seat-26"].includes(model)) limited();
			};
			const { id } = await start();
			const detail = () => runs.getRun("alice", id);
			const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ", "AA"];
			expect((await drive(id)).status).toBe("paused");
			const paused = (await detail()).steps.find((step) => step.key === "review_1");
			expect(paused?.display.members.map((member) => member.letter)).toEqual(letters);
			expect(paused?.display.members.at(-1)?.status).toBe("limited");
			await elapse(id);
			expect((await drive(id)).status).toBe("completed");
			const completed = await detail();
			const review = completed.steps.find((step) => step.key === "review_1");
			expect(review?.display.members.map((member) => member.letter)).toEqual(letters);
			expect(review?.display.summary).toBe("27 of 27 reviewers answered.");
			expect(completed.display.delivered.resumeId).toBe((await linked(id)).id);

			const original = (await outputs(id)).get("review_1") as ReviewOutput;
			const step = tables.careerRunStep;
			const replace = (output: ReviewOutput) =>
				db()
					.update(step)
					.set({ output })
					.where(and(eq(step.runId, id), eq(step.key, "review_1")));
			for (const letter of ["", "aa", "A1", "A A", "INVALID"]) {
				await replace({
					...original,
					reviewers: original.reviewers.map((row) => (row.letter === "AA" ? { ...row, letter } : row)),
				});
				const invalid = await detail();
				expect(invalid.steps.find((s) => s.key === "review_1")?.display.members).toHaveLength(26);
				expect(invalid.display.delivered.resumeId).toBeNull();
			}
			await replace({ ...original, sha256: "0".repeat(64) });
			expect((await detail()).display.delivered.resumeId).toBeNull();
			await replace(original);
			await editCopy(id);
			expect((await detail()).display.delivered.resumeId).toBeNull();
		} finally {
			markResumeBuild(null);
		}
	}, 120_000);

	it.each(["round one", "round two", "unchanged", "stretch", "before fit"])(
		"fails closed on a concurrent edit at %s",
		async (phase) => {
			await connect(["a", "b"]);
			write(
				[phase === "unchanged" ? reply({ findings: [], edits: [] }) : change()],
				phase === "stretch" ? { classification: "stretch" } : {},
			);
			const { id } = await start();
			models.onReview = async (model, round) => {
				if (model === "made-up-a" && ((phase === "round two" && round === 2) || (phase === "round one" && round === 1)))
					await editCopy(id);
			};
			if (!phase.startsWith("round")) {
				const key = phase === "before fit" ? "triage_1" : "mechanical_triage";
				await through(id, key);
				await editCopy(id);
			}
			expect(await drive(id)).toMatchObject({ status: "failed", error: expect.stringContaining("resume copy") });
			expect((await linked(id)).data.basics.headline).toBe("The user's concurrent edit");
			expect(await copyText(id)).not.toContain(REWRITE);
		},
		120_000,
	);

	it("has a fallback review its own rewrite blind, without changing seats", async () => {
		await connect(["a", "b"], ["a"]);
		write([limited, change()]);
		const { id } = await start();
		expect(await drive(id)).toMatchObject({ status: "completed" });
		const steps = await outputs(id);
		expect(steps.get("triage_1")).toMatchObject({ writtenBy: { model: "made-up-a" } });
		expect(steps.get("review_2")).toMatchObject({
			quorum: 2,
			reviewers: [
				{ letter: "A", model: "made-up-a", status: "ran", independent: true },
				{ letter: "B", model: "made-up-b", status: "ran", independent: true },
			],
		});
	}, 120_000);

	it("keeps the first copy when round two fails and publishes only after retry", async () => {
		await connect(["a", "b"]);
		write([change()]);
		models.onReview = async (model, n) => {
			if (n > 1 && model === "made-up-b") throw new Error("No review");
		};
		const { id } = await start();
		expect(await drive(id)).toMatchObject({ status: "failed", error: expect.stringContaining("Fewer reviewers") });
		expect(await copyText(id)).not.toContain(REWRITE);
		models.onReview = undefined;
		await runs.retryRun("alice", id, procedures);
		expect(await drive(id)).toMatchObject({ status: "completed" });
		expect(await copyText(id)).toContain(REWRITE);
		expect(asks("triage")).toBe(1);
	}, 120_000);

	it("retries a missing edits list through the runner", async () => {
		await connect(["a", "b"]);
		write([reply({ findings: [] }), change()]);
		const { id } = await start();
		expect(await drive(id)).toMatchObject({ status: "completed" });
		expect(asks("triage")).toBe(2);
		expect(await copyText(id)).toContain(REWRITE);
	}, 120_000);

	async function through(id: string, key: string) {
		for (let i = 0; i < 15 && !(await outputs(id)).get(key); i++) await worker.workNextRun(procedures);
		expect((await outputs(id)).get(key), (await runOf(id)).error ?? key).toBeTruthy();
	}

	// Fill the space left by hiding Projects, or force the first fit to repair an overflow.
	function longerDraft() {
		const draft = structuredClone(made.draft);
		for (const bullet of draft.experience[0]?.bullets.slice(-made.long.length) ?? []) bullet.text += " " + bullet.text;
		return draft;
	}

	it("fits a new fact-backed project using the same normalized dates as the saved copy", async () => {
		await connect(["a", "b"]);
		const draft = structuredClone(made.draft);
		draft.projects.push({
			id: "p-harbor",
			name: "Harbor Tiles",
			bullets: [
				{ id: "harbor-bullet", text: "Built Harbor Tiles, a made-up level editor plugin.", factIds: ["f-harbor"] },
			],
		});
		write([reply({ findings: [], edits: [] })], { draft });
		const { id } = await start();
		expect(await drive(id)).toMatchObject({ status: "completed", error: null });
		const project = (await linked(id)).data.sections.projects.items.find((item) => item.name === "Harbor Tiles");
		expect(project?.description).toContain("Built Harbor Tiles");
		expect(project?.dates).toMatchObject({ start: null, end: null, present: false });
		expect(((await outputs(id)).get("review_1") as ReviewOutput).visibleBulletIds).toContain("harbor-bullet");
		expect(await rounds(id)).toEqual([1, 1]);
	}, 30_000);

	it.each(["hidden", "mixed", "omitted", "styled", "styled mixed", "both visible"])(
		"checks repeated wording with %s sections",
		async (mode) => {
			await connect(["a", "b"]);
			const base = structuredClone(made.base);
			const styled = mode.startsWith("styled");
			const visible = mode === "both visible";
			if (styled) base.metadata.stylesheet = HIDE_PROJECT_LISTS;
			else if (mode === "omitted") {
				for (const page of base.metadata.layout.pages)
					page.main = page.main.filter((section) => section !== "projects");
			} else if (!visible) base.sections.projects.hidden = true;
			await db().update(tables.resume).set({ data: base }).where(eq(tables.resume.id, "base"));
			await career.saveResumeRules("alice", resumeRulesSchema.parse({ lastPageFill: 0.5 }));
			const draft = styled || visible ? structuredClone(made.draft) : longerDraft();
			const mixed = mode.endsWith("mixed") || visible;
			const work = draft.experience[0]?.bullets.find((b) => b.id === target?.id);
			const project = draft.projects[0]?.bullets[0];
			if (!project || !work) throw new Error("Missing bullet");
			project.text = work.text;
			project.factIds = work.factIds;
			const words = work.text.replaceAll(" 0:", " zero:");
			write(
				[
					reply({
						findings: [finding("project", [], "rule-break"), ...(mixed ? [finding("work", [], "rule-break")] : [])],
						edits: [edit("project", project, words), ...(mixed ? [edit("work", target, words)] : [])],
					}),
				],
				{ draft },
			);
			const { id } = await start();
			expect(await drive(id)).toMatchObject({ status: "completed", error: null });
			const steps = await outputs(id);
			const data = (await linked(id)).data;
			const item = data.sections.projects.items[0];
			if (!item) throw new Error("Missing project");
			if (mode === "styled mixed") {
				const { measureRenderedResume } = await import("../resume/measure");
				// The hash changes for the experience rewrite, but cannot distinguish the extra project rewrite.
				const both = structuredClone(data);
				const changed = both.sections.projects.items[0];
				if (!changed) throw new Error("Missing project");
				changed.description = item.description.replace(work.text, words);
				expect(changed.description).toContain(words);
				const rendered = await measureRenderedResume({ data: both, targetPages: 2 });
				expect(rendered.sha256).toBe((steps.get("review_2") as ReviewOutput).sha256);
			}
			expect(steps.get("triage_1")).toMatchObject({
				changed: mixed,
				findings: [{ done: visible ? "fixed" : "no-edit" }, ...(mixed ? [{ done: "fixed" }] : [])],
				edits: [...(visible ? [{ finding: "project" }] : []), ...(mixed ? [{ finding: "work" }] : [])],
				dropped: visible ? [] : [{ finding: "project", reason: expect.stringContaining("missing") }],
			});
			expect(item.description).toContain(visible ? words : work.text);
			expect(data.sections.experience.items[0]?.description).toContain(mixed ? words : work.text);
			expect(await rounds(id)).toEqual(mixed ? [1, 1, 2, 2] : [1, 1]);
		},
		120_000,
	);

	it.each([true, false])(
		"checks a wrapped nested role independently of its parent, hidden %s",
		async (hidden) => {
			await connect(["a", "b"]);
			const base = structuredClone(made.base);
			const draft = structuredClone(made.draft);
			const job = base.sections.experience.items[0];
			const work = draft.experience[0];
			if (!job || !work || !target) throw new Error("Missing experience");
			const role = { id: "assistant", position: "Gameplay Engineer", period: "", description: "" };
			job.roles = [role];
			const bullet = { ...target, id: "role-bullet" };
			work.bullets.pop();
			work.roles = [{ id: role.id, bullets: [bullet] }];
			if (hidden)
				base.metadata.stylesheet = {
					mode: "semantic",
					source: { languageVersion: 1, text: 'item[role~="nested-role"] rich-text > list { display: none; }' },
				};
			await db().update(tables.resume).set({ data: base }).where(eq(tables.resume.id, "base"));
			await career.saveResumeRules("alice", resumeRulesSchema.parse({ lastPageFill: 0.5 }));
			write(
				[
					reply({
						findings: [finding("role", [], "rule-break")],
						edits: [edit("role", bullet, REWRITE)],
					}),
				],
				{ draft },
			);
			const { id } = await start();
			expect(await drive(id)).toMatchObject({ status: "completed", error: null });
			const saved = (await linked(id)).data.sections.experience.items[0];
			expect(saved?.description).toContain(target.text);
			expect(saved?.roles[0]?.description).toContain(hidden ? target.text : REWRITE);
			expect(await rounds(id)).toEqual(hidden ? [1, 1] : [1, 1, 2, 2]);
		},
		120_000,
	);

	it.each(["fresh", "replayed", "old worker"])(
		"rejects a removed experience bullet moved to a hidden project across fit tries (%s)",
		async (mode) => {
			await connect(["a", "b"]);
			const { base, draft, long, facts } = buildFixture(8);
			base.sections.projects.hidden = true;
			await db().update(tables.resume).set({ data: base }).where(eq(tables.resume.id, "base"));
			await db().delete(tables.careerFact);
			await seedFacts(facts);
			await career.saveResumeRules("alice", resumeRulesSchema.parse({ lastPageFill: 0.5 }));
			const moved = long[2];
			if (!moved) throw new Error("Missing bullet");
			moved.id = "fit-2";
			const edits = long
				.slice(0, 2)
				.map((bullet) => edit("long", bullet, [bullet.text, bullet.text, bullet.text].join(" ")));
			write([reply({ findings: [finding("long", [], "rule-break")], edits })], { draft });
			models.writer.fit = [
				reply({ moves: [{ remove: moved.id }] }),
				reply({
					moves: [
						{
							add: {
								itemId: draft.projects[0]?.id,
								roleId: null,
								after: null,
								text: moved.text,
								factIds: moved.factIds,
							},
						},
						{ remove: long[3]?.id },
						{ remove: long[4]?.id },
					],
				}),
			];
			const { id } = await start();
			await through(id, "mechanical_triage");
			expect(asks("fit")).toBe(2);
			const original = await linked(id);
			const fit = (await outputs(id)).get("fit_triage") as FitOutput;
			const added = fit.draft.projects[0]?.bullets[0];
			if (!added) throw new Error("Missing added bullet");
			expect(added.text).toBe(moved.text);
			if (mode !== "fresh") {
				// Older fits could reuse the removed id. The document and PDF stay byte-for-byte the same.
				added.id = moved.id;
				await pool.query("update career_run_step set output=$1 where run_id=$2 and key='fit_triage'", [fit, id]);
			} else expect(added.id).not.toBe(moved.id);
			if (mode === "old worker") {
				// Simulate the old comparison accepting the move and saving review_2 before it died.
				const visibility = await import("./visible-bullets");
				const oldCheck = vi.spyOn(visibility, "checkReviewedBullets").mockImplementationOnce(() => {});
				try {
					await finishLastStep(id, true);
				} finally {
					oldCheck.mockRestore();
				}
				await pool.query(
					"update career_run_step set output=output-'visibleBulletIds' where run_id=$1 and key='review_2'",
					[id],
				);
				const published = await linked(id);
				expect(await drive(id)).toMatchObject({ status: "failed", error: expect.stringContaining("resume copy") });
				expect(await linked(id)).toEqual(published);
				expect(asks("review")).toBe(4);
				return;
			}
			expect(await drive(id)).toMatchObject({ status: "failed", error: expect.stringContaining("bullet") });
			expect(await linked(id)).toEqual(original);
			expect(await rounds(id)).toEqual([1, 1]);
		},
		120_000,
	);

	it.each(["add", "remove", "visible", "styled add", "styled remove"])(
		"checks a staged move while fixing layout (%s)",
		async (mode) => {
			await connect(["a", "b"]);
			const base = structuredClone(made.base);
			const styled = mode.startsWith("styled");
			if (styled) base.metadata.stylesheet = HIDE_PROJECT_LISTS;
			else base.sections.projects.hidden = true;
			await db().update(tables.resume).set({ data: base }).where(eq(tables.resume.id, "base"));
			await career.saveResumeRules("alice", resumeRulesSchema.parse({ lastPageFill: 0.5 }));
			const draft = longerDraft();
			const repeated = made.original[4];
			const hidden = draft.projects[0]?.bullets[0];
			if (!hidden || !repeated) throw new Error("Missing bullet");
			if (styled) hidden.text = repeated.text;
			const edits = made.long
				.slice(0, 2)
				.map((bullet) => edit("long", bullet, [bullet.text, bullet.text, bullet.text].join(" ")));
			edits.push(edit("long", first, Array.from({ length: styled ? 3 : 7 }, () => first?.text).join(" ")));
			write([reply({ findings: [finding("long", [], "rule-break")], edits })], { draft });
			const project = made.draft.projects[0];
			const moves: unknown[] = [{ remove: made.long[2]?.id }];
			if (mode.endsWith("remove")) moves.push({ remove: project?.bullets[0]?.id });
			if (mode.endsWith("add"))
				moves.push({
					add: {
						itemId: project?.id,
						roleId: null,
						after: null,
						text: styled ? repeated.text : "Mentored developers.",
						factIds: ["f-spare"],
					},
				});
			models.writer.fit = [reply({ moves })];
			const { id } = await start();
			await through(id, "triage_1");
			const original = await linked(id);
			const run = await drive(id);
			expect(asks("fit"), run.error ?? run.status).toBe(1);
			if (mode === "visible") {
				expect(run).toMatchObject({ status: "completed" });
				expect(await rounds(id)).toEqual([1, 1, 2, 2]);
				expect(await copyText(id)).toContain(edits[0]?.text);
				return;
			}
			expect(run).toMatchObject({ status: "failed", error: expect.stringContaining("bullet") });
			expect(await linked(id)).toEqual(original);
		},
		120_000,
	);

	it.each([true, false])(
		"rejects a lost rewrite in reviewer text, duplicate elsewhere %s",
		async (duplicate) => {
			await connect(["a", "b"]);
			const words = duplicate ? made.original[4]?.text : REWRITE;
			if (!words) throw new Error("Missing bullet");
			write([reply({ findings: [finding("edit", [], "rule-break")], edits: [edit("edit", target, words)] })]);
			const { id } = await start();
			await through(id, "mechanical_triage");
			const original = await linked(id);
			const pdf = await import("../resume/pdf-analysis");
			const extract = pdf.extractPdf;
			const spy = vi.spyOn(pdf, "extractPdf").mockImplementation(async (...args) => {
				const raw = await extract(...args);
				let seen = 0;
				return {
					...raw,
					pages: raw.pages.map((page) => ({
						...page,
						items: page.items.filter(
							(item) => !item.str.includes(duplicate ? "Collaborated" : "rebuilt") || ++seen !== (duplicate ? 2 : 1),
						),
					})),
				};
			});
			try {
				expect(await drive(id)).toMatchObject({ status: "failed", error: expect.stringContaining("bullet") });
				expect(await linked(id)).toEqual(original);
				expect(await rounds(id)).toEqual([1, 1]);
			} finally {
				spy.mockRestore();
			}
		},
		120_000,
	);

	it("preserves the entire original when the picture disappears during review", async () => {
		await connect(["a", "b"]);
		const { configureOwnPictureReader } = await import("@reactive-resume/pdf/server");
		const base = structuredClone(made.base);
		base.picture.hidden = false;
		base.picture.size = 80;
		base.picture.url = "/uploads/alice/pictures/sample.png";
		await db().update(tables.resume).set({ data: base }).where(eq(tables.resume.id, "base"));
		let removed = false;
		let reads = 0;
		configureOwnPictureReader(async () => {
			if (removed) throw new Error("Picture removed");
			reads++;
			return Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jk1sAAAAASUVORK5CYII=",
				"base64",
			);
		});
		await career.saveResumeRules("alice", resumeRulesSchema.parse({ lastPageFill: 0.5 }));
		const draft = structuredClone(made.draft);
		draft.experience[0]?.bullets.pop();
		write([change()], { draft });
		const { id } = await start();
		await through(id, "mechanical_triage");
		const original = await linked(id);
		expect(reads).toBeGreaterThan(0);
		models.onReview = async (_model, round) => {
			if (round === 2) removed = true;
		};
		expect(await drive(id)).toMatchObject({ status: "failed", error: expect.stringContaining("resume copy") });
		expect(await rounds(id)).toEqual([1, 1, 2, 2]);
		expect(await linked(id)).toEqual(original);
	}, 120_000);

	it.each(["draft", "editor"])(
		"fences a stale %s repair after a user save",
		async (stage) => {
			await connect(["a", "b"]);
			const draft = stage === "draft" ? longerDraft() : made.draft;
			write([change()], { draft });
			if (stage === "editor")
				models.writer.editor = [
					reply({
						visual: "fail",
						seen: "text",
						problems: ["Fix the break."],
						findings: [],
						rewrites: [],
						swap: null,
						changed: false,
					}),
				];
			const { id } = await start();
			await through(id, stage === "draft" ? "draft" : "editor");
			let saved: Awaited<ReturnType<typeof linked>> | undefined;
			models.writer.fit = [
				async () => {
					if (saved) return reply({ moves: [] })();
					if (stage === "draft") {
						await pool.query("update career_run set lease_until=clock_timestamp() where id=$1", [id]);
						if (!(await worker.claimRun())) throw new Error("No takeover");
					} else await runs.cancelRun("alice", id);
					await editCopy(id);
					saved = await linked(id);
					return reply({ moves: [{ remove: first?.id }] })();
				},
			];
			await worker.workNextRun(procedures);
			expect(saved).toBeDefined();
			expect(await linked(id)).toEqual(saved);
		},
		120_000,
	);

	async function expireBehindCopy<T>(id: string, copyId: string, write: () => Promise<T>) {
		const blocker = await pool.connect();
		try {
			await blocker.query("begin");
			await blocker.query("select id from resume where id=$1 for update", [copyId]);
			await pool.query("update career_run set lease_until=clock_timestamp()+interval '200 milliseconds' where id=$1", [
				id,
			]);
			const pending = write();
			try {
				await vi.waitFor(
					async () => {
						const { rows } = await blocker.query(
							"select lease_until <= clock_timestamp() as expired from career_run where id=$1",
							[id],
						);
						expect(rows[0].expired).toBe(true);
					},
					{ timeout: 15_000 },
				);
			} finally {
				await blocker.query("rollback");
			}
			return await pending;
		} finally {
			blocker.release(true);
		}
	}
	it("refuses the first fit write if the claim expires waiting for the copy", async () => {
		await connect(["a", "b"]);
		write([change()]);
		const { id } = await start();
		await through(id, "draft");
		const original = await linked(id);
		const { resumeService } = await import("../resume/service");
		const update = resumeService.update;
		const writes = vi
			.spyOn(resumeService, "update")
			.mockImplementationOnce((input) => expireBehindCopy(id, original.id, () => update(input)));
		try {
			await worker.workNextRun(procedures);
			expect(writes).toHaveBeenCalledOnce();
			expect(await linked(id)).toEqual(original);
		} finally {
			writes.mockRestore();
		}
	}, 120_000);

	it.each(["cancel during review", "cancel before write", "takeover", "expire under lock"])(
		"withholds the candidate on %s before the heartbeat",
		async (mode) => {
			await connect(["a", "b"]);
			write([change()]);
			const { id } = await start();
			await through(id, "mechanical_triage");
			const original = await linked(id);
			const { resumeService } = await import("../resume/service");
			const update = resumeService.update;
			const writes = vi.spyOn(resumeService, "update").mockImplementationOnce(async (input) => {
				if (mode === "cancel before write") await runs.cancelRun("alice", id);
				if (mode === "expire under lock") return expireBehindCopy(id, original.id, () => update(input));
				return update(input);
			});
			let claimed: Awaited<ReturnType<typeof worker.claimRun>> = null;
			models.onReview = async (model, round) => {
				if (model !== "made-up-b" || round !== 2) return;
				if (mode === "cancel during review") await runs.cancelRun("alice", id);
				if (mode === "takeover") {
					// A must release the owner lock before the replacement can claim.
					await vi.waitFor(async () => expect(await rounds(id)).toEqual([1, 1, 2]), { timeout: 5000 });
					await pool.query("update career_run set lease_until=clock_timestamp() where id=$1", [id]);
					claimed = await worker.claimRun();
				}
			};
			try {
				await worker.workNextRun(procedures);
				expect(await linked(id)).toEqual(original);
				if (mode.startsWith("cancel")) {
					expect((await runOf(id)).status).toBe("canceled");
					return;
				}
				models.onReview = undefined;
				if (mode === "takeover") {
					if (!claimed) throw new Error("No replacement claim");
					await worker.workRun(claimed, procedures);
				}
				expect((await drive(id)).status).toBe("completed");
				expect(await copyText(id)).toContain(REWRITE);
				expect(asks("triage")).toBe(1);
				if (mode === "expire under lock") expect(asks("review")).toBe(4);
			} finally {
				writes.mockRestore();
			}
		},
		120_000,
	);

	it("edits for a finding two reviewers on the same model raised", async () => {
		await connect(["a", "b"]);
		write([change()]);
		const { id } = await start();
		await through(id, "mechanical_editor");
		await db().update(tables.aiProvider).set({ model: "made-up-a" }).where(eq(tables.aiProvider.id, "b"));
		expect((await drive(id)).status).toBe("completed");
		const steps = await outputs(id);
		expect(steps.get("review_1")).toMatchObject({
			quorum: 2,
			reviewers: [
				{ letter: "A", model: "made-up-a" },
				{ letter: "B", model: "made-up-a" },
			],
		});
		expect(steps.get("triage_1")).toMatchObject({ changed: true, edits: [{ finding: "f1" }], dropped: [] });
		expect(await copyText(id)).toContain(REWRITE);
	}, 120_000);

	it("withholds the candidate when the mechanical checks could not run", async () => {
		await connect(["a", "b"]);
		write([change()]);
		const { id } = await start();
		await through(id, "fit_triage");
		const mechanical = await import("./mechanical");
		const check = vi.spyOn(mechanical, "mechanicalChecks").mockReturnValue({
			ats: { error: "ATS unavailable" },
			jobMatch: { error: "Matcher unavailable" },
			gaps: [],
			lexicalMisses: [],
			unnamed: [],
		});
		try {
			expect(await drive(id)).toMatchObject({ status: "failed", error: expect.stringContaining("ATS unavailable") });
			expect(await copyText(id)).not.toContain(REWRITE);
			expect(asks("review")).toBe(2);
		} finally {
			check.mockRestore();
		}
	}, 120_000);

	// The last step commits before the worker settles the run. Expire the claim at that boundary to
	// reproduce a dead worker, or land an edit in the gap without interrupting normal settlement.
	async function finishLastStep(id: string, crash: boolean) {
		await through(id, "answers");
		const copy = await linked(id);
		const claim = await worker.claimRun();
		if (!claim) throw new Error("Missing final claim");
		await pool.query(`
			create function after_review() returns trigger language plpgsql as $$
			begin
				${
					crash
						? "update career_run set lease_until = clock_timestamp() where id = new.run_id;"
						: "update resume set data = jsonb_set(data, '{basics,headline}', '\"Concurrent edit\"') where application_id = 'app';"
				}
				return new;
			end $$;
			create trigger after_review after update on career_run_step
				for each row when (new.key = 'finish' and new.status = 'done') execute function after_review();
		`);
		try {
			await worker.workRun(claim, procedures);
		} finally {
			await pool.query("drop trigger after_review on career_run_step; drop function after_review()");
		}
		expect((await outputs(id)).get("finish")).toBeTruthy();
		if (crash) expect((await runOf(id)).status).toBe("running");
		else expect((await linked(id)).data.basics.headline).toBe("Concurrent edit");
		return copy.id;
	}

	it.each([
		["changed", "edit"],
		["unchanged", "edit"],
		["stretch", "edit"],
		["changed", "unlink"],
		["unchanged", "archive"],
		["changed", "lost candidate"],
		["unchanged", "lost review"],
		["changed", "healthy"],
		["unchanged", "healthy"],
		["stretch", "healthy"],
		["changed", "normal"],
		["unchanged", "normal"],
		["stretch", "normal"],
	])(
		"checks the reviewed copy when settling the %s build (%s)",
		async (path, mode) => {
			await connect(["a", "b"]);
			write(
				[path === "changed" ? change() : reply({ findings: [], edits: [] })],
				path === "stretch" ? { classification: "stretch" } : {},
			);
			const { id } = await start();
			const { markResumeBuild } = await import("../runs/resume-build");
			markResumeBuild(build.resumePackage, procedures);
			try {
				const copyId = await finishLastStep(id, mode !== "normal");
				const requests = models.asked.length;
				if (mode === "edit") await editCopy(id);
				if (mode === "lost candidate")
					await pool.query(
						"update career_run_step set output=output-'candidate' where run_id=$1 and key='fit_triage'",
						[id],
					);
				if (mode === "lost review")
					await pool.query("update career_run_step set output=null where run_id=$1 and key='review_1'", [id]);
				if (mode === "unlink")
					await db().update(tables.resume).set({ applicationId: null }).where(eq(tables.resume.id, copyId));
				if (mode === "archive")
					await db().update(tables.resume).set({ archivedAt: new Date() }).where(eq(tables.resume.id, copyId));
				const saved = await linked(id);
				if (mode !== "normal") {
					const takeover = await worker.claimRun();
					if (!takeover) throw new Error("No takeover");
					await worker.workRun(takeover, procedures);
				}
				const healthy = mode === "healthy";
				expect(await runOf(id)).toMatchObject({
					status: healthy ? "completed" : "failed",
					error: healthy ? null : expect.stringContaining("resume copy"),
					lease: null,
					leaseUntil: null,
				});
				const [card] = await db().select().from(tables.application).where(eq(tables.application.id, "app"));
				expect(card?.targetingBuildStatus).toBe(healthy ? "built" : "failed");
				expect(await worker.claimRun()).toBeNull();
				expect(await linked(id)).toEqual(healthy ? { ...saved, isLocked: true, updatedAt: expect.any(Date) } : saved);
				expect(await db().select().from(tables.careerNotification)).toEqual([]);
				expect(await db().select().from(tables.agentMessage)).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							role: "assistant",
							uiMessage: expect.objectContaining({
								parts: [
									{ type: "text", text: expect.stringContaining(healthy ? "is built" : "build failed") },
									{
										type: "data-run",
										data: {
											runId: id,
											event: expect.objectContaining(
												healthy ? { kind: "completed", resume: true, targetingNote: true } : { kind: "failed" },
											),
										},
									},
								],
							}),
						}),
					]),
				);
				expect(card?.targetingReviews).toHaveLength(healthy ? (path === "changed" ? 4 : 2) : 0);
				const delivered = async () => (await runs.getRun("alice", id)).display.delivered.resumeId;
				expect(await delivered()).toBe(healthy ? copyId : null);
				if (healthy) {
					await editCopy(id);
					expect(await delivered()).toBeNull();
				}
				expect(models.asked).toHaveLength(requests);
				expect(await rounds(id)).toEqual(path === "changed" ? [1, 1, 2, 2] : [1, 1]);
			} finally {
				markResumeBuild(null);
			}
		},
		120_000,
	);

	it("leaves completion to the next worker if the lease expires waiting for the linked copy", async () => {
		await connect(["a", "b"]);
		write([change()]);
		const { id } = await start();
		const copyId = await finishLastStep(id, true);
		const count = models.asked.length;
		const replacement = await worker.claimRun();
		if (!replacement) throw new Error("No takeover");
		await expireBehindCopy(id, copyId, () => worker.workRun(replacement, procedures));
		expect((await runOf(id)).status).toBe("running");
		await editCopy(id);
		expect(await drive(id)).toMatchObject({ status: "failed", error: expect.stringContaining("resume copy") });
		expect((await linked(id)).data.basics.headline).toBe("The user's concurrent edit");
		expect(models.asked).toHaveLength(count);
	}, 120_000);

	it.each(["unchanged", "restored"])(
		"reuses saved reviews after losing the worker just after the write, copy %s",
		async (state) => {
			await connect(["a", "b"]);
			write([change()]);
			const { id } = await start();
			await through(id, "mechanical_triage");
			const original = await linked(id);
			const stop = new AbortController();
			const { resumeService } = await import("../resume/service");
			const update = resumeService.update;
			const writes = vi.spyOn(resumeService, "update").mockImplementationOnce(async (input) => {
				await update(input);
				stop.abort();
				throw new Error("Stopped after writing");
			});
			try {
				await drive(id, stop.signal);
				expect(stop.signal.aborted).toBe(true);
				const published = await linked(id);
				expect(published.data.metadata).toEqual(original.data.metadata);
				const triage = (await outputs(id)).get("triage_1") as TriageOutput;
				expect(published.aiOperationIds).toEqual([...original.aiOperationIds, ...triage.operationIds]);
				if (state === "restored") {
					// The user restored the entire first draft, including its AI sources, before the worker returned.
					await db()
						.update(tables.resume)
						.set({ data: original.data, aiOperationIds: original.aiOperationIds })
						.where(eq(tables.resume.id, original.id));
					expect(await drive(id)).toMatchObject({ status: "failed", error: expect.stringContaining("resume copy") });
					expect((await linked(id)).data).toEqual(original.data);
				} else {
					expect(await drive(id)).toMatchObject({ status: "completed" });
					expect(await linked(id)).toEqual(published);
				}
				expect(writes).toHaveBeenCalledTimes(1);
				expect(asks("review")).toBe(4);
			} finally {
				writes.mockRestore();
			}
		},
		120_000,
	);

	it("checks the actual row under lock even when a concurrent save has the same timestamp", async () => {
		await connect(["a", "b"]);
		write([change()]);
		const { id } = await start();
		await through(id, "mechanical_triage");
		const { resumeService } = await import("../resume/service");
		const update = resumeService.update;
		const writes = vi.spyOn(resumeService, "update").mockImplementationOnce(async (input) => {
			const copy = await linked(id);
			copy.data.metadata.fileName = "My own file";
			await db()
				.update(tables.resume)
				.set({ data: copy.data, updatedAt: copy.updatedAt })
				.where(eq(tables.resume.id, copy.id));
			return update(input);
		});
		try {
			expect(await drive(id)).toMatchObject({ status: "failed", error: expect.stringContaining("resume copy") });
			expect((await linked(id)).data.metadata.fileName).toBe("My own file");
			expect(await copyText(id)).not.toContain(REWRITE);
		} finally {
			writes.mockRestore();
		}
	}, 120_000);

	it("checks the stored copy again after publishing", async () => {
		await connect(["a", "b"]);
		write([change()]);
		const { id } = await start();
		await through(id, "mechanical_triage");
		const { resumeService } = await import("../resume/service");
		const update = resumeService.update;
		const writes = vi.spyOn(resumeService, "update").mockImplementationOnce(async (input) => {
			const result = await update(input);
			await editCopy(id);
			return result;
		});
		try {
			expect(await drive(id)).toMatchObject({ status: "failed", error: expect.stringContaining("resume copy") });
			expect((await linked(id)).data.basics.headline).toBe("The user's concurrent edit");
		} finally {
			writes.mockRestore();
		}
	}, 120_000);

	it("ends with two rounds when triage changes one bullet, the second review only, and the copy holds the change", async () => {
		await connect(["a", "b"]);
		write([reply({ findings: [finding("f1", ["A", "B"], "shared")], edits: [edit("f1", target, REWRITE)] })]);
		const { id } = await start();
		const run = await drive(id);

		expect(run).toMatchObject({ status: "completed", error: null });
		const steps = await outputs(id);
		expect((steps.get("triage_1") as TriageOutput).changed).toBe(true);
		const second = steps.get("review_2") as ReviewOutput;
		expect(second).toMatchObject({ round: 2, reviewOnly: true });
		// Rendered again, each fitted draft is still the PDF its fit step measured: everyone gets its page images.
		expect(steps.get("editor")).toMatchObject({ seenImages: true });
		expect(steps.get("triage_1")).toMatchObject({ seenImages: true });
		for (const key of ["review_1", "review_2"])
			expect((steps.get(key) as ReviewOutput).reviewers.map((reviewer) => reviewer.seenImages)).toEqual([true, true]);
		// Round 2 read the PDF fit_triage measured, the one the copy is now.
		expect(second.sha256).toBe((steps.get("fit_triage") as { sha256: string }).sha256);
		expect(second.sha256).not.toBe((steps.get("review_1") as ReviewOutput).sha256);
		expect(await rounds(id)).toEqual([1, 1, 2, 2]);
		expect([asks("triage"), asks("review")]).toEqual([1, 4]);
		// Finish only prepares the delivery.
		expect(build.resumePackage.steps.at(-1)?.key).toBe("finish");
		const copy = await copyText(id);
		expect(copy).toContain(REWRITE);
		expect(copy).not.toContain(target?.text);
		const text = await note(id);
		expect(text).toContain("**Changed after review:**\n- Rewrote a bullet for f1.");
		expect(text).toContain("## Reviews (round 2)\n\nReview only: nothing triages this round.");
		expect(text).toContain("**Why the reviews stopped:** round 2 reviewed the changed resume.");
	}, 120_000);

	it("carries a triage edit the AI-writing pass fixed through the fit and round 2 to the finished package", async () => {
		await connect(["a", "b"]);
		const stock = REWRITE.replace("rebuilt", "leveraged and rebuilt");
		write([reply({ findings: [finding("f1", ["A", "B"], "shared")], edits: [edit("f1", target, stock)] })]);
		models.writer.writing = [reply({ texts: [{ id: target?.id, text: REWRITE, left: "" }] })];
		const { id } = await start();

		expect(await drive(id)).toMatchObject({ status: "completed", error: null });
		const steps = await outputs(id);
		const triage = steps.get("triage_1") as TriageOutput;
		expect(triage).toMatchObject({ changed: true, edits: [{ text: REWRITE }] });
		expect(triage.operationIds).toHaveLength(2);
		// Only triage wrote anything flagged, and the writer fixed it.
		expect(models.asked.filter((ask) => ask.step === "writing")).toEqual([{ model: "made-up-w", step: "writing" }]);
		expect(steps.get("review_2")).toMatchObject({ round: 2, reviewOnly: true });
		expect(await copyText(id)).toContain(REWRITE);
		expect(await copyText(id)).not.toContain("leveraged");
		expect((await linked(id)).aiOperationIds).toEqual(expect.arrayContaining(triage.operationIds));
		expect((steps.get("finish") as { targetingNotes: string }).targetingNotes).toContain(
			"- Triage: 1 text read, 1 flagged, 1 rewritten. Highest score 20 before, 0 after.",
		);
	}, 120_000);

	it("keeps the earlier bullet for an editor rewrite the check calls unsupported, and the build goes on", async () => {
		await connect(["a", "b"]);
		write([reply({ findings: [], edits: [] })]);
		const rewrites = [{ bulletId: target?.id, text: REWRITE, factIds: target?.factIds }];
		models.writer.editor = [reply({ visual: "pass", seen: "text", findings: [], rewrites, swap: null, changed: true })];
		checker.next = [unsupported(), unsupported({ [target?.id ?? ""]: "The fact names no single build" })];
		const { id } = await start();

		expect(await drive(id)).toMatchObject({ status: "completed", error: null });
		// The first reviewer reads the draft, then what the editor wrote.
		expect(models.asked.filter((ask) => ask.step === "support")).toEqual([
			{ model: "made-up-a", step: "support" },
			{ model: "made-up-a", step: "support" },
		]);
		const steps = await outputs(id);
		expect(steps.get("editor")).toMatchObject({ changed: false, rewrites: [] });
		expect(steps.get("fit_editor")).toEqual(steps.get("fit_draft"));
		expect(await copyText(id)).toContain(target?.text);
		expect(await copyText(id)).not.toContain(REWRITE);
		const { targetingNotes } = steps.get("finish") as { targetingNotes: string };
		expect(targetingNotes).toContain("- Editor: 1 sentence checked, 1 dropped.");
		expect(targetingNotes).toContain("- Support check: made-up-a");
		expect(targetingNotes).not.toContain("not independent");
	}, 120_000);

	it("finishes when the checker never gives a readable reply, and the note says the draft wasn't checked", async () => {
		await connect(["a", "b"]);
		write([reply({ findings: [], edits: [] })]);
		checker.next = [() => "All good.", () => "All good."];
		const { id } = await start();

		expect(await drive(id)).toMatchObject({ status: "completed", error: null });
		expect(((await outputs(id)).get("finish") as { targetingNotes: string }).targetingNotes).toContain(
			"- Draft: the sentences were not checked against their facts (the checker's reply couldn't be read).",
		);
	}, 120_000);

	/** A build whose summary the check refuses at every reading, on a base resume with this summary. */
	async function refusedSummary(content: string) {
		const data = { ...made.base, summary: { ...made.base.summary, content } };
		await db().update(tables.resume).set({ data }).where(eq(tables.resume.id, "base"));
		await connect(["a", "b"]);
		write([change()]);
		const text = "Studio head of a made-up studio.";
		models.writer.rewrite = [reply({ sentences: [{ id: "summary", text, factIds: [] }] })];
		checker.next = ["No", "Still no", "No fact names that role"].map((why) => unsupported({ summary: why }));
		const { id } = await start();
		return { id, text, run: await drive(id) };
	}

	it("fails the run with the reason when no summary can be used, with no second try of the step", async () => {
		const { run, text } = await refusedSummary("");
		expect(run).toMatchObject({
			status: "failed",
			error: `The support check refused the draft twice: The facts don't support the summary: No fact names that role ("${text}")`,
		});
		expect(asks("draft")).toBe(1);
		expect(asks("rewrite")).toBe(2);
	}, 120_000);

	it("finishes on the base resume's summary when the draft's is refused every time, and the note says so", async () => {
		const { id, run, text } = await refusedSummary("<p>Developer with <strong>77+</strong> made-up years.</p>");
		expect(run).toMatchObject({ status: "completed", error: null });
		expect(asks("draft")).toBe(1);
		expect(asks("rewrite")).toBe(2);
		// No fact states its number: the editor and triage ran the claim gate on it too, and triage's edit went in.
		expect((await linked(id)).data.summary.content).toBe("<p>Developer with 77+ made-up years.</p>");
		expect(await copyText(id)).toContain(REWRITE);
		expect(await note(id)).toContain(
			`- Summary replaced: the base resume's. The draft's, "${text}", was refused: No fact names that role.`,
		);
	}, 120_000);

	it("finishes on triage's own edit when the pass hits the provider's limit", async () => {
		await connect(["a", "b"]);
		const stock = REWRITE.replace("rebuilt", "leveraged and rebuilt");
		write([reply({ findings: [finding("f1", ["A", "B"], "shared")], edits: [edit("f1", target, stock)] })]);
		models.writer.writing = [limited];
		const { id } = await start();
		expect(await drive(id)).toMatchObject({ status: "completed", error: null });
		expect(asks("writing")).toBe(1);
		expect(await copyText(id)).toContain(stock);
		expect(await note(id)).toContain("- Triage: the pass could not run (the AI provider is at its limit).");
	}, 120_000);

	it("ends after round 1 when triage changes nothing, and the note says round 1's triage changed nothing", async () => {
		await connect(["a", "b"]);
		if (!target) throw new Error("The fixture changed");
		write([reply({ findings: [finding("f1", ["A", "B"], "shared")], edits: [edit("f1", target, target.text)] })]);
		const { id } = await start();

		expect(await drive(id)).toMatchObject({ status: "completed", error: null });
		const steps = await outputs(id);
		expect(steps.get("triage_1")).toMatchObject({ changed: false, edits: [], findings: [{ done: "no-edit" }] });
		expect(await note(id)).not.toContain("Rewrote a bullet for f1.");
		expect(steps.get("fit_triage")).toEqual(steps.get("fit_editor"));
		expect(steps.get("mechanical_triage")).toEqual(steps.get("mechanical_editor"));
		expect(steps.get("review_2")).toEqual({ skipped: "round 1's triage changed nothing" });
		expect(await rounds(id)).toEqual([1, 1]);
		expect([asks("triage"), asks("review")]).toEqual([1, 2]);
		expect(await note(id)).toContain(
			"**Changed after review:** nothing.\n\n**Why the reviews stopped:** round 1's triage changed nothing.",
		);
	}, 120_000);

	it("runs one round for a stretch and never asks the writer for triage", async () => {
		await connect(["a", "b"]);
		write([], { classification: "stretch" });
		const { id } = await start();

		expect(await drive(id)).toMatchObject({ status: "completed", error: null });
		expect(asks("triage")).toBe(0);
		expect(asks("review")).toBe(2);
		const steps = await outputs(id);
		expect(steps.get("review_1")).toMatchObject({ round: 1, reviewOnly: true });
		for (const key of ["triage_1", "fit_triage", "mechanical_triage", "review_2"])
			expect(steps.get(key)).toEqual({ skipped: "stretch: one review round" } satisfies Skipped);
		expect(await rounds(id)).toEqual([1, 1]);
		expect(await note(id)).toContain("**Why the reviews stopped:** stretch: one review round.");
	}, 120_000);

	it("with one reviewer, drops the edit for its finding and keeps the edit for a typo flagged as a rule break", async () => {
		await connect(["a"]);
		const typoed = structuredClone(made.draft);
		const bullet = typoed.experience[0]?.bullets.find((entry) => entry.id === first?.id);
		if (!bullet || !first) throw new Error("The fixture changed");
		bullet.text = first.text.replace("programmer", "programer");
		write(
			[
				reply({
					findings: [finding("f1", ["A"], "one-reviewer"), finding("f2", [], "rule-break")],
					edits: [edit("f1", target, REWRITE), edit("f2", first, first.text)],
				}),
			],
			{ draft: typoed },
		);
		const { id } = await start();

		expect(await drive(id)).toMatchObject({ status: "completed", error: null });
		const triage = (await outputs(id)).get("triage_1") as TriageOutput;
		expect(triage.edits.map((entry) => entry.finding)).toEqual(["f2"]);
		expect(triage.dropped).toEqual([
			expect.objectContaining({
				finding: "f1",
				reason: "only one reviewer answered in the round, and not a rule break",
			}),
		]);
		const copy = await copyText(id);
		expect(bullet.text).not.toBe(first.text);
		expect(copy).toContain(first.text);
		expect(copy).not.toContain(REWRITE);
		expect(await note(id)).toContain("Made-up reason.");
		expect(await note(id)).toContain("Rewrote a bullet for f2.");
		// The typo fix changed the draft, so round 2 read it.
		expect(await rounds(id)).toEqual([1, 2]);
		expect(await note(id)).toContain(
			"| Made-up finding f1. | A | one reviewer | one reviewer only | No edit: only one reviewer answered in the round, and not a rule break. |",
		);
	}, 120_000);

	it("fails the run on a triage edit that makes a rejected claim, never writes it, and a retry ends with two rounds", async () => {
		await connect(["a", "b"]);
		const claim = "Made-up result 0: served as game director for the fictional asset pipeline.";
		write([
			reply({ findings: [finding("f1", ["A", "B"], "shared")], edits: [edit("f1", target, claim)] }),
			reply({ findings: [finding("f1", ["A", "B"], "shared")], edits: [edit("f1", target, REWRITE)] }),
		]);
		const { id } = await start();

		const failed = await drive(id);
		expect(failed.status).toBe("failed");
		expect(failed.error).toMatch(/^Triage broke a rule: The user rejected the claim "game director"/);
		expect((await runs.getRun("alice", id)).display.failure).toBe(
			"A triage edit failed the claim check. Retry asks triage again. After changing facts or rules, choose Start over.",
		);
		expect(await copyText(id)).not.toContain("game director");
		expect(await rounds(id)).toEqual([1, 1]);

		await runs.retryRun("alice", id, procedures);
		expect(await drive(id)).toMatchObject({ status: "completed", error: null });
		// The retry asked triage again, not round 1: still one triage output and two rounds.
		expect([asks("triage"), asks("review")]).toEqual([2, 4]);
		expect(await rounds(id)).toEqual([1, 1, 2, 2]);
		expect(await copyText(id)).toContain(REWRITE);
	}, 120_000);

	it("fails the run when the fit can't fit triage's edit, and no round reads it or comes after it", async () => {
		await connect(["a", "b"]);
		const long = Array.from({ length: 4 }, () => target?.text)
			.join(" ")
			.slice(0, 1000)
			.replace(/\s+\S*$/, ".");
		write([reply({ findings: [finding("f1", ["A", "B"], "shared")], edits: [edit("f1", target, long)] })]);
		const { id } = await start();

		const failed = await drive(id);
		// Two replies in a row without a move: nothing left to remove.
		expect(asks("fit")).toBe(2);
		expect(await copyText(id)).not.toContain(long);
		expect(failed.status).toBe("failed");
		expect(failed.error).toMatch(
			/^The resume runs to 3 pages with nothing left this build may remove, .*; length \(3 pages/,
		);
		const steps = await db().select().from(tables.careerRunStep).where(eq(tables.careerRunStep.runId, id));
		const status = new Map(steps.map((step) => [step.key, step.status]));
		expect([status.get("fit_triage"), status.get("mechanical_triage"), status.get("review_2")]).toEqual([
			"failed",
			"pending",
			"pending",
		]);
		expect(await rounds(id)).toEqual([1, 1]);
		expect(asks("review")).toBe(2);
	}, 120_000);

	it("asks triage once more after the worker stopped during it, and still ends with two rounds", async () => {
		await connect(["a", "b"]);
		const stop = new AbortController();
		write([
			() => {
				stop.abort();
				throw new Error("Stopped.");
			},
			reply({ findings: [finding("f1", ["A", "B"], "shared")], edits: [edit("f1", target, REWRITE)] }),
		]);
		const { id } = await start();
		await drive(id, stop.signal);
		expect(asks("triage")).toBe(1);

		expect(await drive(id)).toMatchObject({ status: "completed", error: null });
		expect([asks("triage"), asks("review")]).toEqual([2, 4]);
		expect(await rounds(id)).toEqual([1, 1, 2, 2]);
	}, 120_000);

	it("pauses at the writer's limit during triage, resumes there, and still ends with two rounds", async () => {
		await connect(["a", "b"]);
		write([limited, reply({ findings: [finding("f1", ["A", "B"], "shared")], edits: [edit("f1", target, REWRITE)] })]);
		const { id } = await start();
		const paused = await drive(id);
		expect(paused.status).toBe("paused");
		expect(paused.pauseReason).toMatchObject({ kind: "provider-limit", step: "triage_1" });

		await elapse(id);
		expect(await drive(id)).toMatchObject({ status: "completed", error: null });
		expect([asks("triage"), asks("review")]).toEqual([2, 4]);
		expect(await rounds(id)).toEqual([1, 1, 2, 2]);
	}, 120_000);

	it.each(["at its time", "by hand"])(
		"resumes a limited second round %s without repeating triage or an answered review",
		async (how) => {
			await connect(["a", "b"]);
			models.limitSecondReview = true;
			write([reply({ findings: [finding("f1", ["A", "B"], "shared")], edits: [edit("f1", target, REWRITE)] })]);
			const { id } = await start();
			expect(await drive(id)).toMatchObject({
				status: "paused",
				pauseReason: { kind: "provider-limit", step: "review_2" },
			});
			expect(await copyText(id)).not.toContain(REWRITE);
			const paused = await runs.getRun("alice", id);
			expect(paused.display.pause).toMatchObject({ kind: "provider-limit", provider: "Made-up b" });
			expect(paused.steps[11]?.display).toMatchObject({
				label: "Review round 2",
				members: [
					{ letter: "A", score: 70, verdict: "yes", status: "ran" },
					{ letter: "B", score: null, verdict: null, status: "limited" },
				],
			});
			expect(JSON.stringify(paused.steps[11]?.display)).not.toContain("Reviewed by");
			const saved = (await outputs(id)).get("triage_1");
			expect(saved).toMatchObject({ changed: true });
			if (how === "by hand") await runs.resumeRun("alice", id);
			else await elapse(id);
			expect(await drive(id)).toMatchObject({ status: "completed", error: null });
			const steps = await outputs(id);
			expect(steps.get("triage_1")).toEqual(saved);
			expect(steps.get("review_2")).toMatchObject({
				round: 2,
				reviewOnly: true,
				sha256: (steps.get("fit_triage") as { sha256: string }).sha256,
			});
			expect(await rounds(id)).toEqual([1, 1, 2, 2]);
			expect(asks("triage")).toBe(1);
			expect(
				models.asked
					.filter((ask) => ask.step === "review")
					.map((ask) => ask.model)
					.sort(),
			).toEqual(["made-up-a", "made-up-a", "made-up-b", "made-up-b", "made-up-b"]);
			expect(await copyText(id)).toContain(REWRITE);
		},
		120_000,
	);

	async function elapse(id: string) {
		const by = sql`make_interval(secs => 120)`;
		await db()
			.update(tables.careerRun)
			.set({ runAfter: sql`${tables.careerRun.runAfter} - ${by}` })
			.where(eq(tables.careerRun.id, id));
		const review = tables.careerBuildReview;
		await db()
			.update(review)
			.set({ limitedUntil: sql`${review.limitedUntil} - ${by}`, limitedSince: sql`${review.limitedSince} - ${by}` })
			.where(eq(review.runId, id));
		const step = tables.careerRunStep;
		await db()
			.update(step)
			.set({
				pauseReason: sql`case when ${step.pauseReason} ? 'until' then jsonb_set(${step.pauseReason}, '{until}', to_jsonb(to_char(((${step.pauseReason}->>'until')::timestamptz - ${by}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) else ${step.pauseReason} end`,
			})
			.where(eq(step.runId, id));
	}
	describe("package delivery", () => {
		beforeEach(async () => {
			const { enableResumeBuild, markResumeBuild } = await import("../runs/resume-build");
			enableResumeBuild();
			await connect(["a", "b"]);
			await db()
				.update(tables.careerProfile)
				.set({
					data: careerProfileDataSchema.parse({
						builtInBuilds: true,
						lanes: ["Gameplay", "Tools"],
						buildModels: { mode: "manual", writer: "w", reviewers: ["a", "b"], fallbacks: [] },
					}),
				});
			write([change()]);
			return () => markResumeBuild(null);
		});
		const card = async () => (await db().select().from(tables.application))[0];
		// This suite checks terminal reports. Pauses and user actions also have their own messages.
		const reports = async () =>
			(
				await db()
					.select({ text: sql<string>`${tables.agentMessage.uiMessage} #>> '{parts,0,text}'` })
					.from(tables.agentMessage)
					.orderBy(tables.agentMessage.sequence)
			)
				.map((row) => row.text)
				.filter((text) => /is built|build failed/.test(text));
		const outcomes = async () => (await reports()).map((text) => (text.includes("is built") ? "built" : "failed"));
		const queue = async () => {
			const { applicationService } = await import("../applications/service");
			expect(
				await applicationService.update({ userId: "alice", id: "app", targetingBuildStatus: "build" }),
			).toMatchObject({ targetingBuildStatus: "building" });
			const [run] = await db().select().from(tables.careerRun).where(eq(tables.careerRun.status, "queued"));
			if (!run) throw new Error("No queued build");
			return run.id;
		};
		it("withdraws the old link as soon as a rebuild overwrites the reviewed document, even if the rebuild fails", async () => {
			const first = await queue();
			expect((await drive(first)).status).toBe("completed");
			const original = await linked(first);
			const delivered = async () => (await runs.getRun("alice", first)).display.delivered;
			expect(await delivered()).toMatchObject({ resumeId: original.id, targetingNote: true });
			const next = await queue();
			await through(next, "setup");
			expect((await linked(next)).id).toBe(original.id);
			expect((await delivered()).resumeId).toBe(original.id);
			await through(next, "fit_draft");
			expect((await linked(next)).data).not.toEqual(original.data);
			expect(await delivered()).toEqual({ resumeId: null, targetingNote: true });
			models.writer.editor = [reply("unreadable")];
			expect((await drive(next)).status).toBe("failed");
			expect((await linked(next)).id).toBe(original.id);
			expect((await delivered()).resumeId).toBeNull();
		}, 120_000);

		it("keeps the run readable without a resume link if the saved review evidence is incomplete or malformed", async () => {
			const id = await queue();
			expect((await drive(id)).status).toBe("completed");
			const delivery = async () => (await runs.getRun("alice", id)).display.delivered;
			expect((await delivery()).resumeId).toBe((await linked(id)).id);
			const saved = await outputs(id);
			const step = tables.careerRunStep;
			for (const [key, value] of [
				["review_1", null],
				["review_2", { sha256: "bad" }],
				["fit_triage", { candidate: {} }],
				["fit_editor", { ...(saved.get("fit_editor") as FitOutput), draft: null }],
			] as const) {
				const replace = async (output: unknown) =>
					db()
						.update(step)
						.set({ output })
						.where(and(eq(step.runId, id), eq(step.key, key)));
				await replace(value);
				expect(await delivery()).toEqual({ resumeId: null, targetingNote: true });
				await replace(saved.get(key));
			}
			expect((await delivery()).resumeId).toBe((await linked(id)).id);
		}, 120_000);

		it("publishes the whole package once, keeps outside results added during the build and rebuilds in a new run", async () => {
			const { id } = await start();
			await through(id, "answers");
			const { applicationService } = await import("../applications/service");
			const previous = {
				round: 4,
				reviewer: "A",
				model: "old",
				independent: false,
				status: "ran" as const,
				fit: 23,
				verdict: "maybe",
				reason: null,
			};
			await applicationService.update({
				userId: "alice",
				id: "app",
				targetingReviews: [previous],
				targetingNotes: "Earlier note",
				followUpNote: "Keep this",
			});
			const before = await card();
			expect(before?.targetingBuildStatus).toBe("building");
			expect(await reports()).toEqual([]);
			const claim = await worker.claimRun();
			if (!claim) throw new Error("No finish claim");
			await worker.workRun(claim, procedures);
			await worker.workRun(claim, procedures);
			const built = await card();
			expect(await runOf(id)).toMatchObject({ status: "completed" });
			expect(built).toMatchObject({
				targetingBuildStatus: "built",
				targetingPrimaryLane: "Gameplay",
				targetingSecondaryLane: null,
				targetingFit: 70,
				targetingAt: expect.any(Date),
				status: before?.status,
				activity: before?.activity,
				followUpAt: before?.followUpAt,
				followUpNote: before?.followUpNote,
			});
			expect(built?.targetingReviews.map((r) => r.round)).toEqual([4, 5, 5, 6, 6]);
			expect((await runs.getRun("alice", id)).display.delivered.targetingNote).toBe(true);
			expect(built?.targetingReviews[0]).toEqual(previous);
			expect(built?.targetingReviews[1]).toMatchObject({
				independent: true,
				reviewer: "A",
				status: "ran",
				fit: 70,
				verdict: "yes",
			});
			for (const name of [
				"Classification",
				"Primary lane",
				"Three central requirements",
				"Requirement table",
				"Worth asking the recruiter",
				"Keyword map",
				"Selection and fit",
				"Mechanical checks",
				"Page check",
				"Editor pass",
				"Reviews (round 1)",
				"Changed after review",
				"Reviews (round 2)",
				"Written by",
				"Draft: made-up-w",
				"Editor: made-up-w",
				"Triage: made-up-w",
				"Earlier note",
			])
				expect(built?.targetingNotes).toContain(name);
			expect(built?.targetingNotes).toContain("**Why the reviews stopped:** round 2 reviewed the changed resume.");
			expect(built?.targetingNotes).not.toMatch(/round [3-9]/);
			expect(await linked(id)).toMatchObject({ isLocked: true, applicationId: "app", id: built?.resumeId });
			expect(await reports()).toEqual([
				expect.stringContaining("The package for Fictional Arcade is built: a resume and the targeting note."),
			]);
			const next = await queue();
			expect(next).not.toBe(id);
			expect(await drive(next)).toMatchObject({ status: "completed" });
			expect((await card())?.targetingReviews.map((r) => r.round)).toEqual([4, 5, 5, 6, 6, 7, 7, 8, 8]);
			expect((await card())?.targetingNotes).toContain(built?.targetingNotes);
			expect(await reports()).toHaveLength(2);
			const detail = await runs.getRun("alice", next);
			expect(detail.steps).toHaveLength(14);
			expect(detail.display.delivered).toEqual({ resumeId: (await linked(next)).id, targetingNote: true });
			expect(detail.steps[7]?.display).toMatchObject({
				label: "Review round 1",
				members: [
					{ letter: "A", score: 70, verdict: "yes" },
					{ letter: "B", score: 70, verdict: "yes" },
				],
			});
			expect(detail.steps[13]?.display.label).toBe("Finish");
			await db().update(tables.application).set({ targetingNotes: "Replaced" });
			await db().update(tables.resume).set({ applicationId: null });
			expect((await runs.getRun("alice", next)).display.delivered).toEqual({ resumeId: null, targetingNote: false });
		}, 120_000);
		it("fails twice on refused drafts, retaining earlier results and reporting once each time", async () => {
			const bad = structuredClone(made.draft);
			const bullet = bad.experience[0]?.bullets[0];
			if (!bullet) throw new Error("Missing bullet");
			bullet.text = "Led 9000 fictional studios.";
			write([], { draft: bad });
			await db()
				.update(tables.application)
				.set({
					targetingNotes: "Earlier note",
					targetingReviews: [
						{
							round: 1,
							reviewer: "A",
							model: "earlier",
							independent: true,
							status: "ran",
							fit: 53,
							verdict: "yes",
							reason: null,
						},
					],
					targetingFit: 53,
				});
			const id = await queue();
			for (const attempt of [1, 2]) {
				if (attempt === 2) expect(await queue()).toBe(id);
				const run = await drive(id);
				expect(run.status).toBe("failed");
				expect(run.error).toContain("9000");
				expect(asks("draft")).toBe(2 * attempt);
				const failed = await card();
				expect(failed).toMatchObject({
					targetingBuildStatus: "failed",
					targetingFit: 53,
					targetingReviews: [{ model: "earlier" }],
				});
				expect(failed?.targetingNotes?.split("\n").slice(0, 2)).toEqual([
					run.error,
					"The resume made for this job holds the build's last try and wasn't reviewed in full.",
				]);
				expect(failed?.targetingNotes).toContain("Earlier note");
				expect((await linked(id)).isLocked).toBe(false);
				expect(await reports()).toHaveLength(attempt);
				expect((await reports()).at(-1)).toContain((await runs.getRun("alice", id)).display.failure);
			}
		}, 120_000);
		it("says the draft couldn't be read, on the job and in the report, when both replies were unreadable", async () => {
			write([]);
			models.writer.draft = [reply("Here is your draft, but not as JSON.")];
			const id = await queue();
			expect(await drive(id)).toMatchObject({ status: "failed" });
			expect(asks("draft")).toBe(2);
			const { failure } = (await runs.getRun("alice", id)).display;
			expect(failure).toMatch(/^The model's answer couldn't be read\. Retry to ask again\./);
			expect(await reports()).toEqual([expect.stringContaining(` ${failure} `)]);
		}, 120_000);
		// Runs the server paused before a review counted as independent for being blind, in the shapes it saved them.
		it.each(["round one", "round two"])(
			"finishes and delivers a build saved before and paused in %s",
			async (phase) => {
				const id = await queue();
				const step = tables.careerRunStep;
				const save = async (key: string, change: (output: Record<string, unknown>) => object) => {
					const output = change((await outputs(id)).get(key) as Record<string, unknown>);
					await db()
						.update(step)
						.set({ output })
						.where(and(eq(step.runId, id), eq(step.key, key)));
				};
				const lineup = (auto: boolean) => ({
					mode: auto ? "auto" : "manual",
					writer: seat("w"),
					fallbacks: [seat("a"), seat("b")],
					reviewers: ["a", "b"].map((name) => ({
						connection: seat(name),
						letter: name.toUpperCase(),
						sameModelAs: null,
					})),
					independent: true,
					quorum: 2,
					models: 3,
					writerIsDefault: true,
					fallbackSkipsOwnReview: auto,
					gone: { one: false, writer: false, fallbacks: [], reviewers: [] },
				});
				const seat = (name: string) => ({ id: name, label: `Made-up ${name}`, model: `made-up-${name}` });
				const writtenBy = {
					connection: seat("a"),
					model: "made-up-a",
					fellBackFrom: [{ connection: seat("w"), reason: "provider-limit", until: new Date().toISOString() }],
				};
				if (phase === "round one")
					models.onReview = async (model) => {
						if (model === "made-up-b") limited();
					};
				else models.limitSecondReview = true;
				expect(await drive(id)).toMatchObject({
					status: "paused",
					pauseReason: { step: phase === "round one" ? "review_1" : "review_2" },
				});
				models.onReview = undefined;
				await save("setup", (setup) => ({ ...setup, lineup: lineup(phase === "round one") }));
				await save("draft", (draft) => ({ ...draft, writtenBy }));
				if (phase === "round one") {
					// The fallback that wrote was left out, so only the other reviewer had been asked.
					const review = tables.careerBuildReview;
					await db()
						.delete(review)
						.where(and(eq(review.runId, id), eq(review.letter, "A")));
				} else
					await save("review_1", (round) => ({
						...round,
						independent: false,
						reviewers: (round.reviewers as { letter: string }[]).map((row) => ({
							...row,
							independent: row.letter !== "A",
							sameModelAs: row.letter === "A" ? { role: "writer" } : null,
						})),
					}));
				await elapse(id);

				expect(await drive(id)).toMatchObject({ status: "completed", error: null });
				const built = await card();
				expect(built).toMatchObject({ targetingBuildStatus: "built", targetingFit: 70 });
				expect(built?.targetingReviews.map(({ round, reviewer, status }) => [round, reviewer, status])).toEqual([
					[1, "A", "ran"],
					[1, "B", "ran"],
					[2, "A", "ran"],
					[2, "B", "ran"],
				]);
				expect(built?.targetingNotes).toContain("Draft: made-up-a, after made-up-w hit its limit");
				expect(built?.targetingNotes).not.toMatch(/independent/i);
				expect(await copyText(id)).toContain(REWRITE);
			},
			120_000,
		);
		it("retries finish in the same run without another model call", async () => {
			const id = await queue();
			await through(id, "answers");
			const requests = models.asked.length;
			const { StepFailed } = await import("../runs/procedure");
			const finishing = await import("./finish");
			const fail = vi.spyOn(finishing, "finish").mockImplementationOnce(() => {
				throw new StepFailed(`Try delivery again. ${made.facts[0]?.id} waited since 2026-12-20T22:28:36.835Z.`);
			});
			try {
				expect(await drive(id)).toMatchObject({ status: "failed" });
			} finally {
				fail.mockRestore();
			}
			expect((await card())?.targetingNotes).toMatch(
				/^Try delivery again\. "[^"\n]+" waited since 2026-12-20\.\n[\s\S]+## Written by/,
			);
			expect((await card())?.targetingReviews).toEqual([]);
			expect((await linked(id)).isLocked).toBe(false);
			expect(await queue()).toBe(id);
			expect(await drive(id)).toMatchObject({ status: "completed" });
			expect((await card())?.targetingReviews).toHaveLength(4);
			expect((await linked(id)).isLocked).toBe(true);
			expect(models.asked).toHaveLength(requests);
			expect(await outcomes()).toEqual(["failed", "built"]);
		}, 120_000);
		it("isolates a failed note write with a savepoint and logs no private data", async () => {
			models.writer.draft = [reply("invalid")];
			const id = await queue();
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			await pool.query("alter table application add constraint refuse_note check(targeting_notes is null)");
			try {
				expect(await drive(id)).toMatchObject({ status: "failed" });
				expect(await card()).toMatchObject({ targetingBuildStatus: "failed", targetingNotes: null });
				expect(await outcomes()).toEqual(["failed"]);
				expect(log).toHaveBeenCalledWith("[runs] Could not save the failed build's targeting note.");
			} finally {
				log.mockRestore();
				await pool.query("alter table application drop constraint refuse_note");
			}
		}, 120_000);
		it("rolls back the report and lock on a publication fault, then recovers once", async () => {
			const id = await queue();
			await through(id, "answers");
			const requests = models.asked.length;
			const before = await card();
			await pool.query("alter table application add constraint refuse_note check(targeting_notes is null)");
			try {
				await expect(worker.workNextRun(procedures)).rejects.toThrow();
			} finally {
				await pool.query("alter table application drop constraint refuse_note");
			}
			expect(await card()).toEqual(before);
			expect((await linked(id)).isLocked).toBe(false);
			expect(await reports()).toEqual([]);
			expect((await runOf(id)).status).toBe("running");
			await pool.query("update career_run set lease_until=clock_timestamp()");
			expect(await drive(id)).toMatchObject({ status: "completed" });
			expect(await reports()).toHaveLength(1);
			expect((await card())?.targetingReviews).toHaveLength(4);
			expect(models.asked).toHaveLength(requests);
		}, 120_000);
		it.each(["edited lane", "removed lane", "full history", "lost finish"])(
			"keeps user changes on takeover with %s",
			async (problem) => {
				const id = await queue();
				await finishLastStep(id, true);
				const requests = models.asked.length;
				if (problem === "edited lane") await db().update(tables.application).set({ targetingPrimaryLane: "Tools" });
				if (problem === "removed lane")
					await db()
						.update(tables.careerProfile)
						.set({ data: careerProfileDataSchema.parse({ lanes: ["Tools"] }) });
				if (problem === "lost finish") await pool.query("update career_run_step set output=null where key='finish'");
				if (problem === "full history")
					await db()
						.update(tables.application)
						.set({
							targetingReviews: [
								{
									round: 99,
									reviewer: "A",
									model: "previous",
									status: "ran",
									fit: 56,
									verdict: "yes",
									independent: true,
									reason: null,
								},
							],
						});
				const previous = await card();
				expect(await drive(id)).toMatchObject({ status: "failed" });
				expect(await card()).toMatchObject({
					targetingBuildStatus: "failed",
					targetingPrimaryLane: previous?.targetingPrimaryLane,
					targetingReviews: previous?.targetingReviews,
				});
				expect((await linked(id)).isLocked).toBe(false);
				expect(await outcomes()).toEqual(["failed"]);
				expect(models.asked).toHaveLength(requests);
			},
			120_000,
		);

		it.each(["report", "expired lease"])(
			"isolates delivery from publication during %s failure",
			async (problem) => {
				const id = await queue();
				await through(id, "answers");
				const before = await card();
				const requests = models.asked.length;
				const target = problem === "report" ? "agent_messages" : "career_run_report";
				await pool.query(`
				create function break_delivery() returns trigger language plpgsql as $$
				begin
					${problem === "report" ? "raise exception 'Report unavailable';" : "update career_run set lease_until=clock_timestamp();"}
					return new;
				end $$;
				create trigger break_delivery after insert on ${target} for each row execute function break_delivery();
			`);
				try {
					if (problem === "report") await worker.workNextRun(procedures);
					else await expect(worker.workNextRun(procedures)).rejects.toThrow();
				} finally {
					await pool.query(`drop trigger break_delivery on ${target}; drop function break_delivery()`);
				}
				if (problem === "expired lease") {
					expect(await card()).toEqual(before);
					expect(await reports()).toEqual([]);
					expect((await linked(id)).isLocked).toBe(false);
					await pool.query("update career_run set lease_until=clock_timestamp()");
					expect(await drive(id)).toMatchObject({ status: "completed" });
				} else {
					expect(await runOf(id)).toMatchObject({ status: "completed", lease: null });
					expect((await linked(id)).isLocked).toBe(true);
					expect((await card())?.targetingBuildStatus).toBe("built");
					expect(await reports()).toEqual([]);
					expect(await worker.claimRun()).toBeNull();
					const { retryReports } = await import("../dorel/reports");
					await retryReports({ userId: "alice", applicationId: "app" });
				}
				expect(await reports()).toHaveLength(1);
				expect(models.asked).toHaveLength(requests);
			},
			120_000,
		);

		it.each(["base", null])(
			"rejects a saved job relink to %s under the release lock",
			async (resumeId) => {
				const id = await queue();
				await finishLastStep(id, true);
				const before = await linked(id);
				const requests = models.asked.length;
				await db().update(tables.application).set({ resumeId });
				expect(await drive(id)).toMatchObject({ status: "failed" });
				expect(await card()).toMatchObject({ resumeId, targetingBuildStatus: "failed", targetingReviews: [] });
				expect(await linked(id)).toEqual(before);
				expect(await outcomes()).toEqual(["failed"]);
				await db().update(tables.application).set({ resumeId: before.id });
				expect(await queue()).toBe(id);
				expect((await drive(id)).status).toBe("completed");
				expect((await linked(id)).isLocked).toBe(true);
				expect(await outcomes()).toEqual(["failed", "built"]);
				expect(models.asked).toHaveLength(requests);
			},
			120_000,
		);

		it.each(["draft", "mechanical_triage"])(
			"leaves a relinked job and working copy alone after %s",
			async (key) => {
				const id = await queue();
				await through(id, key);
				const before = await linked(id);
				await db().update(tables.application).set({ resumeId: "base" });
				expect((await drive(id)).status).toBe("failed");
				expect(await linked(id)).toEqual(before);
				expect(await card()).toMatchObject({ resumeId: "base", targetingBuildStatus: "failed", targetingReviews: [] });
			},
			120_000,
		);

		it("does not reopen a finished package that became the submitted resume", async () => {
			const { applicationService } = await import("../applications/service");
			const first = await queue();
			expect((await drive(first)).status).toBe("completed");
			await applicationService.update({ userId: "alice", id: "app", status: "applied" });
			const original = await linked(first);
			const sent = (await card())?.sentResumeVersionId;
			expect(sent).toBeTruthy();
			const next = await queue();
			expect((await drive(next)).status).toBe("completed");
			expect(await linked(first)).toEqual(original);
			expect(await card()).toMatchObject({ resumeId: original.id, sentResumeVersionId: sent });
			expect((await linked(next)).id).not.toBe(original.id);
		}, 120_000);

		it.each(["saved", "applied"] as const)(
			"delivers once after a %s job with a separate configured base loses setup",
			async (status) => {
				const { applicationService } = await import("../applications/service");
				await db()
					.insert(tables.resume)
					.values({ id: "selected", userId: "alice", name: "Original", slug: "selected", data: made.base });
				await career.saveResumeRules("alice", resumeRulesSchema.parse({ baseResumeId: "base", lastPageFill: 0.75 }));
				await applicationService.update({ userId: "alice", id: "app", resumeId: "selected", status });
				const original = await card();
				const id = await queue();
				// Interrupt a submitted job before the reverse link, or a saved job after it but before selection.
				await pool.query(`create function lose_setup() returns trigger language plpgsql as $$
				begin raise exception 'interrupted copy'; end $$;
				create trigger lose_setup ${status === "applied" ? "before" : "after"} update of application_id on resume for each row execute function lose_setup();`);
				try {
					await worker.workNextRun(procedures);
				} finally {
					await pool.query("drop trigger lose_setup on resume;drop function lose_setup()");
				}
				expect((await runOf(id)).status).toBe("queued");
				expect((await card())?.resumeId).toBe("selected");
				expect(await db().select().from(tables.resume)).toHaveLength(2);
				expect(models.asked).toHaveLength(0);
				expect((await drive(id)).status).toBe("completed");
				const copy = await linked(id);
				expect((await outputs(id)).get("setup")).toMatchObject({ baseId: "base" });
				expect(copy).toMatchObject({ applicationId: "app", isLocked: true });
				expect(await db().select().from(tables.resume)).toHaveLength(3);
				expect(await card()).toMatchObject({
					status,
					resumeId: status === "saved" ? copy.id : "selected",
					sentResumeVersionId: original?.sentResumeVersionId,
					targetingBuildStatus: "built",
				});
				expect(await outcomes()).toEqual(["built"]);
				expect(asks("draft")).toBe(1);
			},
			120_000,
		);

		it.each([
			"relink before retry",
			"unlink before retry",
			"relink while paused",
			"unlink while paused",
			"unchanged",
			"submitted",
			"restored",
		])(
			"protects the setup selection across posting pauses (%s)",
			async (mode) => {
				const { applicationService } = await import("../applications/service");
				const owner = { userId: "alice", id: "app" };
				const submitted = mode === "submitted";
				const changed = mode.startsWith("relink") || mode.startsWith("unlink");
				const selected = mode.startsWith("unlink") ? null : "base";
				await db()
					.insert(tables.resume)
					.values({ id: "selected", userId: "alice", name: "Original", slug: "selected", data: made.base });
				await career.saveResumeRules("alice", resumeRulesSchema.parse({ baseResumeId: "base", lastPageFill: 0.75 }));
				await applicationService.update({ ...owner, resumeId: "selected", status: submitted ? "applied" : "saved" });
				const original = await card();
				const id = await queue();
				// Exhaust every automatic setup attempt after linking the copy, before the selection commits.
				await pool.query(`create function interrupt_copy() returns trigger language plpgsql as $$
					begin raise exception 'interrupted copy'; end $$;
					create trigger interrupt_copy after update of application_id on resume for each row execute function interrupt_copy();`);
				try {
					expect((await drive(id)).status).toBe("failed");
				} finally {
					await pool.query("drop trigger interrupt_copy on resume;drop function interrupt_copy()");
				}
				const setupStep = async () => (await runs.getRun("alice", id)).steps.find((step) => step.key === "setup");
				expect(await setupStep()).toMatchObject({ status: "failed", output: null, input: null, attempts: 3 });
				const checkpoint = (await outputs(id)).get("setup");
				expect(checkpoint).toEqual({
					kind: "resume-selection",
					workingCopyId: stableId(`${build.RESUME_PACKAGE}:${id}`),
					selectedResumeId: "selected",
					submittedId: submitted ? "selected" : null,
				});
				expect((await card())?.resumeId).toBe("selected");
				const documents = () => db().select().from(tables.resume).orderBy(tables.resume.id);
				const before = await documents();
				expect(before).toHaveLength(2);
				if (mode.endsWith("before retry") || mode === "restored")
					await applicationService.update({ ...owner, resumeId: selected });
				await applicationService.update({ ...owner, jobDescription: null });
				expect(await queue()).toBe(id);
				const pause = async () => {
					expect(await drive(id)).toMatchObject({
						status: "paused",
						pauseReason: { kind: "needs-input", step: "setup", needs: build.PASTE_POSTING },
					});
					expect(await setupStep()).toMatchObject({ status: "pending", input: null, output: null });
					expect((await outputs(id)).get("setup")).toEqual(checkpoint);
					expect(await outcomes()).toEqual(["failed"]);
				};
				await pause();
				const forged = {
					kind: "resume-selection",
					workingCopyId: stableId(`${build.RESUME_PACKAGE}:${id}`),
					selectedResumeId: selected,
					submittedId: null,
				};
				const plain = mode.endsWith("before retry");
				if (!plain) {
					await expect(runs.resumeRun("alice", id, { posting: "First reply", ...forged })).rejects.toMatchObject({
						code: "BAD_REQUEST",
					});
					await pause();
					if (mode.endsWith("while paused")) await applicationService.update({ ...owner, resumeId: selected });
					if (mode === "restored") await applicationService.update({ ...owner, resumeId: "selected" });
				}
				if (plain) await applicationService.update({ ...owner, jobDescription: made.setup.posting.text });
				const reply = { value: made.setup.posting.text, sourceUrl: null };
				await runs.resumeRun("alice", id, plain ? undefined : reply.value);
				if (!plain) {
					// A dead worker cannot clear a later claim's selection or the user's answer.
					const stale = await worker.claimRun();
					if (!stale) throw new Error("No setup claim");
					await pool.query("update career_run set lease_until=clock_timestamp() where id=$1", [id]);
					const takeover = await worker.claimRun();
					if (!takeover) throw new Error("No replacement claim");
					await worker.workRun(stale, procedures);
					expect(await setupStep()).toMatchObject({ input: reply, output: null });
					await worker.workRun(takeover, procedures);
				}
				const result = await drive(id);
				const job = await card();
				if (changed) {
					expect(result).toMatchObject({ status: "failed", error: build.COPY_GONE });
					expect(job).toMatchObject({ resumeId: selected, targetingBuildStatus: "failed", targetingReviews: [] });
					expect(await setupStep()).toMatchObject({ output: null });
					expect((await outputs(id)).get("setup")).toEqual(checkpoint);
					expect(await documents()).toEqual(before);
					expect(await db().select().from(tables.createRequest)).toHaveLength(0);
					expect(await outcomes()).toEqual(["failed", "failed"]);
					expect(models.asked).toHaveLength(0);
				} else {
					expect(result.status).toBe("completed");
					const copy = await linked(id);
					expect(await documents()).toHaveLength(3);
					expect(copy).toMatchObject({ applicationId: "app", isLocked: true });
					expect(job).toMatchObject({
						resumeId: submitted ? "selected" : copy.id,
						sentResumeVersionId: original?.sentResumeVersionId,
						targetingBuildStatus: "built",
					});
					expect(await outcomes()).toEqual(["failed", "built"]);
					expect(asks("draft")).toBe(1);
					const step = await setupStep();
					expect(step?.output).toMatchObject({ baseId: "base", copyId: copy.id });
					expect(step?.output).not.toHaveProperty("workingCopyId");
					expect((await outputs(id)).get("setup")).toEqual(step?.output);
				}
				if (!plain) expect((await setupStep())?.input).toEqual(reply);
			},
			120_000,
		);

		it("keeps a submitted resume and its sent version while delivering a separate copy", async () => {
			const { applicationService } = await import("../applications/service");
			await applicationService.update({ userId: "alice", id: "app", resumeId: "base", status: "applied" });
			const submitted = await card();
			expect(submitted?.sentResumeVersionId).toBeTruthy();
			const id = await queue();
			expect(await drive(id)).toMatchObject({ status: "completed" });
			expect(await card()).toMatchObject({
				resumeId: "base",
				status: "applied",
				sentResumeVersionId: submitted?.sentResumeVersionId,
			});
			expect(await linked(id)).toMatchObject({ applicationId: "app", isLocked: true });
			expect((await linked(id)).id).not.toBe("base");
		}, 120_000);

		it.each(["prior run", "a long history", "edited history", "edited diagnostic", "replacement", "same earlier text"])(
			"replaces only this run's diagnostic on retry with %s",
			async (mode) => {
				let prior =
					mode === "a long history"
						? "x".repeat(196_800)
						: "Earlier note\n\n---\n\n## Reviews (round 9)\nFrom another run.";
				await db().update(tables.application).set({ targetingNotes: prior, jobDescription: "Gameplay" });
				write([], { classification: "stretch" });
				// A small valid package fits above the original history, but not above a second copy of the diagnostic.
				models.writer.draft = [
					reply({
						targeting: {
							...made.draftStep.targeting,
							classification: "stretch",
							projects: [],
							requirements: [],
							centralRequirements: ["C++", "QA", "UI"].map((requirement) => ({
								requirement,
								scope: "paid",
								coverage: "direct",
							})),
						},
						draft: made.draft,
					}),
				];
				const id = await queue();
				await finishLastStep(id, true);
				const requests = models.asked.length;
				const saved = (await outputs(id)).get("finish") as { targetingNotes: string };
				if (mode === "same earlier text") {
					// Matching text alone does not establish that this run wrote the earlier note.
					prior =
						"The lanes changed during the build. Check the application's lanes and your preferences before retrying.\nThe resume made for this job holds the build's last try and wasn't reviewed in full.\n\n" +
						saved.targetingNotes;
					await db().update(tables.application).set({ targetingNotes: prior });
				}
				expect(saved.targetingNotes.length + prior.length + 7).toBeLessThanOrEqual(200_000);
				await db().update(tables.application).set({ targetingPrimaryLane: "Tools" });
				expect((await drive(id)).status).toBe("failed");
				const failed = (await card())?.targetingNotes ?? "";
				expect((await runs.getRun("alice", id)).display.failure).toBe(
					"The lanes changed during the build. Check the application's lanes and your preferences before retrying.",
				);
				expect(failed.startsWith("The lanes changed")).toBe(true);
				expect(failed.endsWith(prior)).toBe(true);
				if (mode === "same earlier text") expect(failed).toBe(prior + "\n\n---\n\n" + prior);
				expect(await queue()).toBe(id);
				expect((await drive(id)).status).toBe("failed");
				expect((await card())?.targetingNotes === failed).toBe(true);
				let keep = prior;
				if (mode === "edited history") {
					keep = prior + "\nUser's new detail.";
					await db()
						.update(tables.application)
						.set({ targetingNotes: failed.replace(prior, keep) });
				} else if (mode === "edited diagnostic" || mode === "replacement") {
					keep =
						mode === "replacement"
							? "User's entire replacement."
							: failed.replace("The lanes changed", "User annotation");
					await db().update(tables.application).set({ targetingNotes: keep });
				}
				await db().update(tables.application).set({ targetingPrimaryLane: null });
				expect(await queue()).toBe(id);
				expect(await drive(id)).toMatchObject({ status: "completed" });
				const job = await card();
				expect(job?.targetingNotes === saved.targetingNotes + "\n\n---\n\n" + keep).toBe(true);
				expect(job?.targetingReviews).toHaveLength(2);
				expect(await outcomes()).toEqual(["failed", "failed", "built"]);
				expect(models.asked).toHaveLength(requests);
			},
			120_000,
		);

		async function publicSnapshot(id: string, locked: boolean) {
			const { resumeService } = await import("../resume/service");
			const copy = await linked(id);
			// Keep the revision unchanged to prove visibility is checked independently.
			await pool.query("update resume set is_public=true, is_locked=$1 where id=$2", [locked, copy.id]);
			const [user] = await db().select().from(tables.user);
			if (!user?.username) throw new Error("Missing user");
			const username = user.username;
			const read = () =>
				resumeService.getBySlug({
					username,
					slug: copy.slug,
					requestHeaders: new Headers(),
					requirePublic: true,
				});
			const before = await linked(id);
			const publicPage = await read();
			return async () => {
				expect(await read()).toEqual(publicPage);
				expect(await linked(id)).toEqual(before);
			};
		}

		it.each(["cancel", "editor failure", "success", "submitted"])(
			"keeps a published resume unchanged during rebuild (%s)",
			async (mode) => {
				const firstId = await queue();
				expect((await drive(firstId)).status).toBe("completed");
				const original = await linked(firstId);
				const unchanged = await publicSnapshot(firstId, mode !== "success");
				if (mode === "submitted") {
					const { applicationService } = await import("../applications/service");
					await applicationService.update({ userId: "alice", id: "app", status: "applied" });
				}
				const sent = (await card())?.sentResumeVersionId;
				const data = structuredClone(made.base);
				data.basics.name = "Private Example";
				await db().update(tables.resume).set({ data }).where(eq(tables.resume.id, "base"));
				const id = await queue();
				await through(id, "fit_draft");
				await unchanged();
				const copy = await linked(id);
				expect(copy.id).not.toBe(original.id);
				expect(copy.isPublic).toBe(false);
				expect(copy.data.basics.name).toBe("Private Example");
				if (mode === "cancel") await runs.cancelRun("alice", id);
				if (mode === "editor failure") models.writer.editor = [reply("unreadable")];
				const success = mode === "success" || mode === "submitted";
				expect((await drive(id)).status).toBe(success ? "completed" : mode === "cancel" ? "canceled" : "failed");
				await unchanged();
				expect(await card()).toMatchObject({
					resumeId: mode === "submitted" ? original.id : copy.id,
					sentResumeVersionId: sent,
				});
				expect(await linked(id)).toMatchObject({ isPublic: false, isLocked: success });
				expect(await db().select().from(tables.resume)).toHaveLength(3);
				expect((await outcomes()).filter((n) => n === "built")).toHaveLength(success ? 2 : 1);
			},
			120_000,
		);

		it.each(["before fit", "during fit", "before review write", "completion", "takeover"])(
			"stops on a newly published resume (%s)",
			async (when) => {
				const id = await queue();
				const { resumeService } = await import("../resume/service");
				const update = resumeService.update;
				const writes = vi.spyOn(resumeService, "update");
				let unchanged: (() => Promise<void>) | undefined;
				try {
					if (when === "takeover") await finishLastStep(id, true);
					else
						await through(
							id,
							when === "completion" ? "answers" : when === "before review write" ? "mechanical_triage" : "draft",
						);
					if (when === "during fit" || when === "before review write") {
						writes.mockImplementationOnce(async (input) => {
							unchanged = await publicSnapshot(id, false);
							return update(input);
						});
					} else unchanged = await publicSnapshot(id, false);
					expect(await drive(id)).toMatchObject({ status: "failed", error: build.COPY_PUBLIC });
				} finally {
					writes.mockRestore();
				}
				if (!unchanged) throw new Error("Did not publish the copy");
				if (when !== "completion" && when !== "takeover") {
					const failed = (await runs.getRun("alice", id)).steps.find((step) => step.status === "failed");
					expect(failed).toMatchObject({ error: build.COPY_PUBLIC, attempts: 1 });
				}
				await unchanged();
				const calls = models.asked.length;
				expect(await queue()).toBe(id);
				expect((await drive(id)).status).toBe("failed");
				await unchanged();
				expect(models.asked).toHaveLength(calls);
				expect(await outcomes()).toEqual(["failed", "failed"]);
				expect(await card()).toMatchObject({ targetingBuildStatus: "failed", targetingReviews: [] });
			},
			120_000,
		);

		it("reads a published resume as a base and only reuses its private copy", async () => {
			await db().update(tables.resume).set({ isPublic: true, isLocked: true }).where(eq(tables.resume.id, "base"));
			const base = async () => (await db().select().from(tables.resume).where(eq(tables.resume.id, "base")))[0];
			const saved = await base();
			const firstId = await queue();
			await through(firstId, "setup");
			const copy = await linked(firstId);
			expect(copy.isPublic).toBe(false);
			expect((await drive(firstId)).status).toBe("completed");
			const next = await queue();
			expect((await drive(next)).status).toBe("completed");
			expect(await linked(next)).toMatchObject({ id: copy.id, isPublic: false, isLocked: true });
			expect(await base()).toEqual(saved);
			expect(await db().select().from(tables.resume)).toHaveLength(2);
		}, 120_000);

		it.each(["database", "writer", "reviewer", "provider", "invalid editor"])(
			"withholds private build error details (%s)",
			async (source) => {
				const marker = "synthetic-private-parameter";
				const fail = () => {
					throw new Error(marker);
				};
				const id = await queue();
				if (source === "database") {
					await pool.query("update application set job_description=$1 where id='app'", [marker]);
					await pool.query(
						"alter table career_run_step add constraint synthetic_private_sql check (key <> 'setup' or status <> 'done')",
					);
				} else if (source === "writer") models.writer.draft = [fail];
				else if (source === "provider")
					models.writer.draft = [
						() => {
							throw new APICallError({
								message: marker,
								url: "https://example.test",
								requestBodyValues: {},
								statusCode: 401,
								isRetryable: false,
							});
						},
					];
				else if (source === "invalid editor") models.writer.editor = [reply("{" + marker + "}")];
				else models.onReview = async () => fail();
				try {
					if (source === "database") {
						await worker.workNextRun(procedures);
						const pending = await runs.getRun("alice", id);
						expect(pending.steps[0]).toMatchObject({
							status: "pending",
							attempts: 1,
							error: "The build step failed. Retry the build.",
						});
					}
					expect((await drive(id)).status).toBe("failed");
				} finally {
					if (source === "database")
						await pool.query("alter table career_run_step drop constraint synthetic_private_sql");
				}
				const run = await runs.getRun("alice", id);
				const failed = run.steps.find((s) => s.status === "failed");
				expect(failed?.attempts).toBe(source === "reviewer" ? 1 : 3);
				expect(run.error).toBeTruthy();
				if (source === "provider") expect(run.error).toContain("401");
				if (source === "invalid editor") expect(run.error).toContain("editor's reply");
				expect(failed?.error).toBe(run.error);
				expect((await card())?.targetingNotes).toContain(run.error);
				expect(await reports()).toEqual([expect.stringContaining(run.display.failure ?? "missing")]);
				expect(
					JSON.stringify([run.error, run.steps.map((s) => s.error), await reports(), (await card())?.targetingNotes]),
				).not.toMatch(/synthetic-private-parameter|synthetic_private_sql|career_run_step|Failed query|params:/);
			},
			120_000,
		);
		describe.each([null, "base"])("applied job with submitted resume %s", (submittedId) => {
			it.each(["rejected output", "expired lease", "manual retry"])(
				"recovers after the copy commits but setup stops (%s)",
				async (fault) => {
					const { applicationService } = await import("../applications/service");
					await applicationService.update({ userId: "alice", id: "app", status: "applied", resumeId: submittedId });
					const original = await card();
					expect(original?.resumeId).toBe(submittedId);
					if (submittedId) expect(original?.sentResumeVersionId).toBeTruthy();
					else expect(original?.sentResumeVersionId).toBeNull();
					const versions = () =>
						db().select().from(tables.resumeVersion).where(eq(tables.resumeVersion.resumeId, "base"));
					const before = await versions();
					const id = await queue();
					const copyId = stableId(`${build.RESUME_PACKAGE}:${id}`);
					if (fault === "expired lease") {
						const { documentsService } = await import("../documents/service");
						const create = documentsService.createBuildCopy;
						const spy = vi.spyOn(documentsService, "createBuildCopy").mockImplementationOnce(async (input) => {
							const copy = await create(input);
							await pool.query("update career_run set lease_until=clock_timestamp() where id=$1", [id]);
							return copy;
						});
						try {
							await worker.workNextRun(procedures);
							expect((await runOf(id)).status).toBe("running");
						} finally {
							spy.mockRestore();
						}
					} else {
						// Allow the checkpoint write. Reject only the completed setup result.
						await pool.query(
							"alter table career_run_step add constraint reject_setup check (key <> 'setup' or status <> 'done')",
						);
						try {
							if (fault === "manual retry") expect((await drive(id)).status).toBe("failed");
							else {
								await worker.workNextRun(procedures);
								expect((await runOf(id)).status).toBe("queued");
							}
						} finally {
							await pool.query("alter table career_run_step drop constraint reject_setup");
						}
					}
					const selection = {
						status: "applied",
						resumeId: submittedId ?? copyId,
						sentResumeVersionId: original?.sentResumeVersionId,
					};
					expect(await card()).toMatchObject(selection);
					expect((await outputs(id)).get("setup")).toMatchObject({
						kind: "resume-selection",
						workingCopyId: copyId,
						submittedId,
					});
					const copies = () => db().select().from(tables.resume).where(eq(tables.resume.applicationId, "app"));
					expect(await copies()).toMatchObject([{ id: copyId, isLocked: false }]);
					expect(models.asked).toHaveLength(0);
					if (fault === "manual retry") expect(await queue()).toBe(id);

					expect(await drive(id)).toMatchObject({ id, status: "completed", error: null });
					expect((await outputs(id)).get("setup")).toMatchObject({ copyId, baseId: "base", submittedId });
					expect(await card()).toMatchObject({ ...selection, targetingBuildStatus: "built" });
					expect(await copies()).toMatchObject([{ id: copyId, isLocked: true, isPublic: false }]);
					expect(await db().select().from(tables.createRequest)).toMatchObject([{ id: copyId }]);
					expect(await versions()).toEqual(before);
					expect(asks("draft")).toBe(1);
					expect(await outcomes()).toEqual(fault === "manual retry" ? ["failed", "built"] : ["built"]);
				},
				120_000,
			);
		});

		it("cancels after finish was saved without publishing", async () => {
			const id = await queue();
			await finishLastStep(id, true);
			await runs.cancelRun("alice", id);
			expect(await worker.claimRun()).toBeNull();
			expect(await card()).toMatchObject({ targetingBuildStatus: null, targetingNotes: null, targetingReviews: [] });
			expect((await linked(id)).isLocked).toBe(false);
			expect(await reports()).toEqual([]);
		}, 120_000);
	});
});
