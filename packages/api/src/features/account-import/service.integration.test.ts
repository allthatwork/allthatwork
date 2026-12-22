import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import sharp from "sharp";
import * as tables from "@reactive-resume/db/schema";
import { copyCoverLetterStyle } from "@reactive-resume/resume/cover-letter";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";

const fixture = vi.hoisted(() => ({
	db: undefined as ReturnType<typeof drizzle> | undefined,
	storageDelete: vi.fn().mockResolvedValue(undefined),
	stored: new Map<string, Uint8Array>(),
	storageFails: false,
}));
vi.mock("@reactive-resume/db/client", () => ({
	get db() {
		return fixture.db;
	},
}));
vi.mock("../storage/service", async () => {
	const actual = await vi.importActual<typeof import("../storage/service")>("../storage/service");
	const storage = {
		delete: fixture.storageDelete,
		read: async (key: string) => {
			const data = fixture.stored.get(key);
			return data ? { data, size: data.byteLength } : null;
		},
		write: async ({ key, data }: { key: string; data: Uint8Array }) => {
			if (fixture.storageFails) throw new Error("Storage is down");
			fixture.stored.set(key, data);
		},
		list: async () => [],
		healthcheck: async () => ({ status: "healthy" as const, type: "local" as const, message: "" }),
	};
	actual.configureStorageService(storage);
	return { ...actual, getStorageService: () => storage };
});

function getDb() {
	if (!fixture.db) throw new Error("Test database is not initialized.");
	return fixture.db;
}

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL ?? process.env.COVER_LETTER_TEST_DATABASE_URL;

const archive = {
	resume: {
		id: "old-resume",
		name: "Platform lead",
		slug: "platform-lead",
		slugChosen: true,
		tags: ["main"],
		isPublic: true,
		isLocked: true,
		data: { ...structuredClone(defaultResumeData), basics: { ...defaultResumeData.basics, name: "Sam Example" } },
		createdAt: "2026-01-02T03:04:05.000Z",
		updatedAt: "2026-01-03T03:04:05.000Z",
	},
	letter: {
		id: "old-letter",
		name: "Letter to Lumen",
		recipient: "<p>Lumen</p><script>alert(1)</script>",
		content: "<p>I am applying.</p>",
		style: copyCoverLetterStyle(defaultResumeData),
		sourceResumeId: "old-resume",
		sourceApplicationId: "old-application",
		senderLinked: true,
		designLinked: true,
	},
	application: {
		id: "old-application",
		company: "Lumen",
		role: "Platform lead",
		status: "applied",
		resumeId: "old-resume",
		coverLetterId: "old-letter",
		sentResumeVersionId: "old-version",
		closesAt: "2026-03-01T23:59:59.000Z",
		appliedAt: "2026-02-01T00:00:00.000Z",
		createdAt: "2026-02-01T00:00:00.000Z",
		updatedAt: "2026-02-02T00:00:00.000Z",
	},
	workspace: {
		applicationId: "old-application",
		data: {
			answers: [{ id: "a1", question: "Why us?", answer: "Reliability.", factIds: ["old-fact-shared"] }],
			checklist: [],
			questions: [],
			evidence: { "Runs incidents": "old-fact-scoped" },
			ticks: { plan: ["plan:old-artifact"] },
			message: "",
		},
	},
	facts: [
		{
			id: "old-fact-shared",
			applicationId: null,
			text: "Led the warehouse migration.",
			category: "accomplishment",
			source: { kind: "resume", id: "old-resume", quote: "Led the warehouse migration." },
			sourceKey: "key-shared",
			status: "active",
			revisions: [],
			group: "experience/lumen",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		},
		{
			id: "old-fact-scoped",
			applicationId: "old-application",
			text: "Lumen asked about on-call.",
			category: "preference",
			source: { kind: "manual", id: "note", quote: "Lumen asked about on-call." },
			sourceKey: "key-scoped",
			status: "excluded",
			revisions: [],
			group: null,
		},
		{ id: "broken-fact", text: 42 },
	],
	group: { group: "experience/lumen", status: "excluded", private: true },
	override: { applicationId: "old-application", group: null, factId: "old-fact-shared", mode: "include" },
	story: {
		id: "old-story",
		applicationId: null,
		data: {
			applicationId: null,
			title: "Migration",
			situation: "A warehouse moved.",
			task: "Keep it running.",
			action: "Planned the cutover.",
			result: "No downtime.",
			reflection: "",
			factIds: ["old-fact-shared", "missing-fact"],
			tags: [],
		},
	},
	artifact: {
		id: "old-artifact",
		applicationId: "old-application",
		interviewId: null,
		title: "Answers",
		data: { kind: "answers", answers: [{ question: "Why us?", answer: "Reliability." }] },
		evidence: { factIds: ["old-fact-shared"], storyIds: ["old-story"] },
		inputVersion: "v1",
	},
	review: {
		id: "old-review",
		applicationId: "old-application",
		interviewId: null,
		title: "Strong on delivery",
		data: {
			kind: "interview-review",
			headline: "Strong on delivery",
			resume: { source: "sent", name: "Resume", date: "2026-02-01T00:00:00.000Z" },
			reviewers: [{ model: "Reviewer", fit: 72, verdict: "maybe", independent: true }],
			doubts: ["Scale is unclear."],
			changes: [{ factId: "old-fact-shared", change: "added", reason: "They are moving a warehouse.", quote: null }],
			changesNotShown: 0,
			storyIds: ["old-story"],
			gaps: [{ text: "On-call", status: "narrower", answer: "Say what you ran.", factIds: ["old-fact-shared"] }],
			talkingPoints: [{ text: "The migration.", factIds: ["old-fact-shared"] }],
			missingFacts: [],
			emptyFields: ["salary"],
		},
		evidence: { factIds: ["old-fact-shared"], storyIds: ["old-story"] },
		inputVersion: "v1",
	},
	opportunity: {
		url: "https://jobs.example.test/1",
		role: "SRE",
		company: "Lumen",
		snippet: "Run things.",
		closesAt: "2026-03-01T23:59:59.000Z",
		trackedApplicationId: "old-application",
		assessment: {
			status: "failed",
			terms: null,
			openChecked: true,
			termsModel: null,
			runId: "old-run",
			textHash: "made-up",
			tries: 1,
			at: "2026-02-01T00:00:00.000Z",
		},
	},
	schedule: {
		id: "old-schedule",
		applicationId: null,
		kind: "discovery",
		query: "platform lead",
		enabled: true,
		nextRunAt: "2030-01-01T00:00:00.000Z",
		timezone: "UTC",
	},
	thread: {
		id: "old-thread",
		lastMessageAt: "2026-04-01T00:00:00Z",
		lastReadAt: null,
		scope: "application",
		applicationId: "old-application",
		workingResumeId: "old-resume",
		title: "Prep",
		status: "active",
		aiProviderId: "someone-elses-provider",
	},
	deletedThread: { id: "old-deleted", scope: "career", title: "Gone", status: "deleted", deletedAt: "2026-01-01" },
	message: { threadId: "old-thread", role: "user", sequence: 0, status: "streaming", uiMessage: { parts: [] } },
};

describe.skipIf(!databaseUrl)("account import", () => {
	let service: typeof import("./service").accountImportService;
	let admin: Pool;
	let pool: Pool;
	const schemaName = `account_import_test_${randomUUID().replaceAll("-", "")}`;
	const userId = "import-owner";
	const otherId = "import-other";

	beforeAll(async () => {
		admin = new Pool({ connectionString: databaseUrl });
		await admin.query(`CREATE SCHEMA ${schemaName}`);
		pool = new Pool({ connectionString: databaseUrl, max: 1, options: `-c search_path=${schemaName}` });
		fixture.db = drizzle({ client: pool });
		const migrations = new URL("../../../../../migrations/", import.meta.url);
		const directories = (await readdir(migrations, { withFileTypes: true }))
			.filter((entry) => entry.isDirectory() && /^\d+_/.test(entry.name))
			.map((entry) => entry.name)
			.sort();
		for (const directory of directories) {
			const file = new URL(`${directory}/migration.sql`, migrations);
			if (!existsSync(file)) continue;
			await pool.query((await readFile(file, "utf8")).replaceAll('"public".', ""));
		}
		await getDb()
			.insert(tables.user)
			.values([
				{ id: userId, name: "Owner", email: "owner@example.test", username: "import-owner", displayUsername: "Owner" },
				{ id: otherId, name: "Other", email: "other@example.test", username: "import-other", displayUsername: "Other" },
			]);
		service = (await import("./service")).accountImportService;
	}, 60_000);

	afterAll(async () => {
		await pool?.end();
		await admin?.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
		await admin?.end();
	});

	it("imports every area with new ids and rewritten links", async () => {
		const documents = await service.run(userId, {
			area: "documents",
			mode: "append",
			ids: {},
			resumes: [archive.resume, { id: "bad-resume", data: { nope: true } }],
			letters: [archive.letter],
		});
		const resumeId = documents.ids.resume?.["old-resume"];
		const letterId = documents.ids.letter?.["old-letter"];
		expect(resumeId).toBeDefined();
		expect(resumeId).not.toBe("old-resume");
		expect(documents.madePrivate).toBe(1);
		expect(documents.skipped).toContainEqual({ kind: "resumes", reason: "unreadable", count: 1 });

		const [resume] = await getDb()
			.select()
			.from(tables.resume)
			.where(eq(tables.resume.id, resumeId ?? ""));
		expect(resume).toMatchObject({
			userId,
			slug: "platform-lead",
			slugChosen: true,
			isPublic: false,
			isLocked: true,
			tags: ["main"],
		});
		expect(resume?.createdAt.toISOString()).toBe("2026-01-02T03:04:05.000Z");
		const [letter] = await getDb()
			.select()
			.from(tables.coverLetter)
			.where(eq(tables.coverLetter.id, letterId ?? ""));
		expect(letter?.sourceResumeId).toBe(resumeId);
		expect(letter?.recipient).not.toContain("<script>");
		expect(
			await getDb()
				.select()
				.from(tables.resumeVersion)
				.where(eq(tables.resumeVersion.resumeId, resumeId ?? "")),
		).toHaveLength(1);

		const applications = await service.run(userId, {
			area: "applications",
			mode: "append",
			ids: documents.ids,
			applications: [archive.application],
			views: [],
			workspaces: [archive.workspace],
			letterLinks: [{ letterId: "old-letter", applicationId: "old-application" }],
			resumeLinks: [],
		});
		const applicationId = applications.ids.application?.["old-application"];
		const [application] = await getDb()
			.select()
			.from(tables.application)
			.where(eq(tables.application.id, applicationId ?? ""));
		expect(application).toMatchObject({ userId, resumeId, coverLetterId: letterId, sentResumeVersionId: null });
		expect(application?.closesAt?.toISOString()).toBe("2026-03-01T23:59:59.000Z");
		const [linkedLetter] = await getDb()
			.select()
			.from(tables.coverLetter)
			.where(eq(tables.coverLetter.id, letterId ?? ""));
		expect(linkedLetter?.sourceApplicationId).toBe(applicationId);

		const ids = { ...documents.ids, ...applications.ids };
		const knowledge = await service.run(userId, {
			area: "knowledge",
			mode: "append",
			ids,
			facts: archive.facts,
			groups: [archive.group],
			overrides: [archive.override],
			stories: [archive.story],
			artifacts: [archive.artifact, archive.review],
		});
		const sharedFact = knowledge.ids.fact?.["old-fact-shared"];
		const scopedFact = knowledge.ids.fact?.["old-fact-scoped"];
		const artifactId = knowledge.ids.artifact?.["old-artifact"];
		const storyId = knowledge.ids.story?.["old-story"];
		expect(knowledge.added).toMatchObject({ facts: 2, groups: 1, overrides: 1, stories: 1, artifacts: 2 });
		expect(knowledge.skipped).toContainEqual({ kind: "facts", reason: "unreadable", count: 1 });

		const facts = await getDb().select().from(tables.careerFact).where(eq(tables.careerFact.userId, userId));
		expect(facts.find((fact) => fact.id === sharedFact)).toMatchObject({
			source: { kind: "resume", id: resumeId, quote: "Led the warehouse migration." },
			group: "experience/lumen",
			applicationId: null,
		});
		expect(facts.find((fact) => fact.id === scopedFact)).toMatchObject({ applicationId, status: "excluded" });
		const [story] = await getDb()
			.select()
			.from(tables.careerStory)
			.where(eq(tables.careerStory.id, storyId ?? ""));
		expect(story?.data.factIds).toEqual([sharedFact]);
		const [artifact] = await getDb()
			.select()
			.from(tables.careerArtifact)
			.where(eq(tables.careerArtifact.id, artifactId ?? ""));
		expect(artifact?.evidence).toEqual({ factIds: [sharedFact], storyIds: [storyId] });
		const [review] = await getDb()
			.select()
			.from(tables.careerArtifact)
			.where(eq(tables.careerArtifact.id, knowledge.ids.artifact?.["old-review"] ?? ""));
		expect(review?.data).toEqual({
			...archive.review.data,
			changes: [{ ...archive.review.data.changes[0], factId: sharedFact }],
			storyIds: [storyId],
			gaps: [{ ...archive.review.data.gaps[0], factIds: [sharedFact] }],
			talkingPoints: [{ ...archive.review.data.talkingPoints[0], factIds: [sharedFact] }],
		});
		const [override] = await getDb()
			.select()
			.from(tables.careerFactOverride)
			.where(eq(tables.careerFactOverride.userId, userId));
		expect(override).toMatchObject({ applicationId, factId: sharedFact, mode: "include" });
		const [group] = await getDb()
			.select()
			.from(tables.careerFactGroup)
			.where(eq(tables.careerFactGroup.userId, userId));
		expect(group).toMatchObject({ group: "experience/lumen", status: "excluded", private: true });
		const [workspace] = await getDb()
			.select()
			.from(tables.careerWorkspace)
			.where(eq(tables.careerWorkspace.applicationId, applicationId ?? ""));
		expect(workspace?.data.answers[0]?.factIds).toEqual([sharedFact]);
		expect(workspace?.data.evidence).toEqual({ "Runs incidents": scopedFact });
		expect(workspace?.data.ticks).toEqual({ plan: [`plan:${artifactId}`] });

		const jobSearch = await service.run(userId, {
			area: "jobSearch",
			mode: "append",
			ids,
			opportunities: [archive.opportunity],
			schedules: [archive.schedule],
		});
		expect(jobSearch.added).toEqual({ opportunities: 1, schedules: 1 });
		const [schedule] = await getDb()
			.select()
			.from(tables.careerSchedule)
			.where(eq(tables.careerSchedule.userId, userId));
		expect(schedule?.enabled).toBe(false);
		const [opportunity] = await getDb()
			.select()
			.from(tables.careerOpportunity)
			.where(eq(tables.careerOpportunity.userId, userId));
		expect(opportunity?.trackedApplicationId).toBe(applicationId);
		expect(opportunity?.closesAt?.toISOString()).toBe("2026-03-01T23:59:59.000Z");
		const { runId: _run, ...assessment } = archive.opportunity.assessment;
		expect(opportunity?.assessment).toEqual(assessment);

		const coach = await service.run(userId, {
			area: "coach",
			mode: "append",
			ids,
			threads: [archive.thread, archive.deletedThread],
			messages: [archive.message],
			transcripts: [],
		});
		expect(coach.added).toEqual({ threads: 1, messages: 1 });
		const [thread] = await getDb().select().from(tables.agentThread).where(eq(tables.agentThread.userId, userId));
		expect(thread?.lastReadAt).toEqual(new Date("2026-04-01T00:00:00Z"));
		expect(thread).toMatchObject({ applicationId, workingResumeId: resumeId, aiProviderId: null });
		const [message] = await getDb().select().from(tables.agentMessage).where(eq(tables.agentMessage.userId, userId));
		expect(message).toMatchObject({ threadId: thread?.id, status: "completed" });

		const settings = await service.run(userId, {
			area: "settings",
			ids: {},
			preferences: {
				resumePages: 2,
				noReplyDays: 14,
				stalledDays: 40,
				interviewReminders: false,
				applicationsLayout: { opensWith: "calendar", listLayout: "table" },
			},
			aiLimits: { coachFacts: 99 },
			resumeRules: null,
			profile: { targetRoles: ["Platform lead"] },
		});
		expect(settings.added).toEqual({ preferences: 1, aiLimits: 1, profile: 1 });
		const [profile] = await getDb()
			.select({ aiLimits: tables.careerProfile.aiLimits })
			.from(tables.careerProfile)
			.where(eq(tables.careerProfile.userId, userId));
		expect(profile?.aiLimits).toMatchObject({
			coachFacts: 99,
			actionTargetingNotesChars: 6000,
			fitRequirements: 20,
			postingRequirements: 30,
		});
		const [owner] = await getDb().select().from(tables.user).where(eq(tables.user.id, userId));
		expect(owner).toMatchObject({
			resumePages: 2,
			noReplyDays: 14,
			stalledDays: 40,
			interviewReminders: false,
			applicationsLayout: { opensWith: "calendar", listLayout: "table" },
		});
	});

	it("skips facts the account already has and maps records to them", async () => {
		const again = await service.run(userId, {
			area: "knowledge",
			mode: "append",
			ids: {},
			facts: archive.facts.slice(0, 1),
			groups: [archive.group],
			overrides: [],
			stories: [archive.story],
			artifacts: [],
		});
		expect(again.added).toEqual({ stories: 1 });
		expect(again.skipped).toEqual(
			expect.arrayContaining([
				{ kind: "facts", reason: "exists", count: 1 },
				{ kind: "groups", reason: "exists", count: 1 },
			]),
		);
		const [existing] = await getDb()
			.select({ id: tables.careerFact.id })
			.from(tables.careerFact)
			.where(and(eq(tables.careerFact.userId, userId), eq(tables.careerFact.sourceKey, "key-shared")));
		expect(again.ids.fact?.["old-fact-shared"]).toBe(existing?.id);
	});

	it("ignores ids that point at another user's records", async () => {
		const [foreign] = await getDb()
			.insert(tables.resume)
			.values({ userId: otherId, name: "Theirs", slug: "theirs", data: defaultResumeData })
			.returning();
		const result = await service.run(userId, {
			area: "applications",
			mode: "append",
			ids: { resume: { "old-resume": foreign?.id ?? "" } },
			applications: [{ ...archive.application, id: "another-application" }],
			views: [],
			workspaces: [],
			letterLinks: [],
			resumeLinks: [],
		});
		const [application] = await getDb()
			.select()
			.from(tables.application)
			.where(eq(tables.application.id, result.ids.application?.["another-application"] ?? ""));
		expect(application?.resumeId).toBeNull();
	});

	it("replaces a whole area, and replacing applications removes what was tied to them", async () => {
		const before = await service.preview(userId);
		expect(before.applications.applications).toBe(2);
		expect(before.applications.linked).toBeGreaterThan(0);

		await service.run(userId, {
			area: "applications",
			mode: "replace",
			ids: {},
			applications: [{ ...archive.application, id: "fresh", resumeId: null, coverLetterId: null }],
			views: [],
			workspaces: [],
			letterLinks: [],
			resumeLinks: [],
		});
		const after = await service.preview(userId);
		expect(after.applications).toEqual({ applications: 1, linked: 0, views: 0 });
		expect(after.knowledge.facts).toBe(1);

		await service.run(userId, {
			area: "knowledge",
			mode: "replace",
			ids: {},
			facts: [],
			groups: [],
			overrides: [],
			stories: [],
			artifacts: [],
		});
		expect((await service.preview(userId)).knowledge).toEqual({ facts: 0, stories: 0, groups: 0 });
	});
	it("carries a company's saved jobs link through export and import, and reads an older export as none", async () => {
		const { directoryService } = await import("../directory/service");
		await getDb().insert(tables.company).values({
			id: "export-lumen",
			userId: otherId,
			name: "Lumen Freight",
			normalizedKey: "lumen freight",
			careersUrl: "https://lumenfreight.wd5.myworkdayjobs.com/careers",
		});
		const exported = JSON.parse(JSON.stringify(await directoryService.exportData(otherId))) as {
			companies: Record<string, unknown>[];
		};
		expect(exported.companies[0]).toMatchObject({ careersUrl: "https://lumenfreight.wd5.myworkdayjobs.com/careers" });
		await service.run(userId, {
			area: "directory",
			mode: "append",
			companies: [
				...exported.companies,
				{ id: "old-tidepool", name: "Tidepool", website: null, notes: "", sources: [] },
			],
			contacts: [],
			employment: [],
			notes: [],
		});
		const rows = await getDb().select().from(tables.company).where(eq(tables.company.userId, userId));
		expect(rows.find((row) => row.name === "Lumen Freight")?.careersUrl).toBe(
			"https://lumenfreight.wd5.myworkdayjobs.com/careers",
		);
		expect(rows.find((row) => row.name === "Tidepool")?.careersUrl).toBeNull();
	});

	it("brings saved views back through export and import, renaming clashes on merge and clearing them on replace", async () => {
		const { applicationViewService } = await import("../applications/views");
		const { authService } = await import("../auth/service");
		const layout = {
			sort: { sort: "fit" as const, dir: "desc" as const },
			listColumns: ["fit" as const, "lane" as const],
		};
		const filters = { stage: ["saved" as const], build: ["built" as const] };
		const parse = (await import("@reactive-resume/schema/applications/views")).applicationViewFiltersSchema.parse;
		await applicationViewService.create({
			userId: otherId,
			name: "Ready to apply",
			filters: parse(filters),
			layout,
			isDefault: true,
		});
		await applicationViewService.create({ userId: otherId, name: "In flight", filters: parse({}), layout });
		const exported = JSON.parse(
			JSON.stringify((await authService.exportData({ userId: otherId })).applicationViews),
		) as Record<string, unknown>[];
		expect(exported.map((view) => view.name)).toEqual(["Ready to apply", "In flight"]);
		const views = [
			...exported,
			{ name: "Later", filters: { fit: { min: 80 } }, layout: { listColumns: ["gone", "tags"] } },
			{ name: "" },
		];

		await applicationViewService.create({
			userId,
			name: "ready to apply",
			filters: parse({}),
			layout,
			isDefault: true,
		});
		const merged = await service.run(userId, {
			area: "applications",
			mode: "append",
			ids: {},
			applications: [],
			views,
			workspaces: [],
			letterLinks: [],
			resumeLinks: [],
		});
		expect(merged.added.views).toBe(3);
		expect(merged.skipped).toContainEqual({ kind: "views", reason: "unreadable", count: 1 });
		const afterMerge = await applicationViewService.list(userId);
		expect(afterMerge.map((view) => [view.name, view.isDefault])).toEqual([
			["ready to apply", true],
			["Ready to apply (2)", false],
			["In flight", false],
			["Later", false],
		]);
		expect(afterMerge[1]?.filters.build).toEqual(["built"]);
		expect(afterMerge[1]?.layout).toEqual(layout);
		expect(afterMerge[3]?.filters.fit).toBe("any");
		expect(afterMerge[3]?.layout.listColumns).toEqual(["tags"]);

		await service.run(userId, {
			area: "applications",
			mode: "replace",
			ids: {},
			applications: [],
			views: exported,
			workspaces: [],
			letterLinks: [],
			resumeLinks: [],
		});
		const afterReplace = await applicationViewService.list(userId);
		expect(afterReplace.map((view) => [view.name, view.isDefault, view.position])).toEqual([
			["Ready to apply", true, 0],
			["In flight", false, 1],
		]);

		const old = await service.run(userId, {
			area: "applications",
			mode: "append",
			ids: {},
			applications: [],
			views: [],
			workspaces: [],
			letterLinks: [],
			resumeLinks: [],
		});
		expect(old.added.views).toBeUndefined();
		expect(await applicationViewService.list(userId)).toHaveLength(2);
	});

	it("brings resume rules through export and import into a new account, following the base resume", async () => {
		const { careerService } = await import("../career/service");
		const { authService } = await import("../auth/service");
		const { resumeRulesSchema } = await import("@reactive-resume/schema/resume-rules");
		const ownerId = "rules-owner";
		const newId = "rules-new";
		await getDb()
			.insert(tables.user)
			.values(
				[ownerId, newId].map((id) => ({
					id,
					name: id,
					email: `${id}@example.test`,
					username: id,
					displayUsername: id,
				})),
			);
		await getDb()
			.insert(tables.resume)
			.values({ id: "rules-base", userId: ownerId, name: "Base", slug: "base", data: defaultResumeData });
		const rules = resumeRulesSchema.parse({
			notes: ["Keep bullets to one line."],
			rejectedClaims: [{ match: "\\bled \\d+ engineers\\b", regex: true, why: "Never led that many." }],
			headlines: [
				{ lane: "Platform", headline: "Platform engineer" },
				{ lane: "Data", headline: "Data engineer" },
			],
			earliestRole: "2014-09",
			wordCaps: [{ section: "experience", words: 400 }],
			lastPageFill: 0.75,
			approvedWordings: ["Moved billing to event sourcing."],
			baseResumeId: "rules-base",
		});
		await careerService.saveResumeRules(ownerId, rules);
		const exported = JSON.parse(JSON.stringify(await authService.exportData({ userId: ownerId }))) as {
			resumes: Record<string, unknown>[];
			career: { resumeRules: Record<string, unknown> | null };
		};
		expect(exported.career.resumeRules).toEqual(rules);

		const documents = await service.run(newId, {
			area: "documents",
			mode: "append",
			ids: {},
			resumes: exported.resumes,
			letters: [],
		});
		const newBase = documents.ids.resume?.["rules-base"];
		expect(newBase).toBeDefined();
		const settings = await service.run(newId, {
			area: "settings",
			ids: documents.ids,
			preferences: null,
			aiLimits: null,
			profile: null,
			resumeRules: exported.career.resumeRules,
		});
		expect(settings.added).toMatchObject({ resumeRules: 1 });
		expect(await careerService.resumeRules(newId)).toEqual({ ...rules, baseResumeId: newBase });

		// Restoring into the account that owns the base resume keeps it, without the documents.
		await service.run(ownerId, {
			area: "settings",
			ids: {},
			preferences: null,
			aiLimits: null,
			profile: null,
			resumeRules: exported.career.resumeRules,
		});
		expect(await careerService.resumeRules(ownerId)).toEqual(rules);

		// Without the documents, or with a base id the account doesn't own, the base resume is dropped.
		await service.run(newId, {
			area: "settings",
			ids: { resume: { "rules-base": "rules-base" } },
			preferences: null,
			aiLimits: null,
			profile: null,
			resumeRules: exported.career.resumeRules,
		});
		expect(await careerService.resumeRules(newId)).toEqual({ ...rules, baseResumeId: null });
		// A base resume that comes back in Trash can't be the base; the rest of the rules still come in.
		const trashed = await service.run(newId, {
			area: "documents",
			mode: "append",
			ids: {},
			resumes: exported.resumes.map((resume) => ({ ...resume, trashedAt: "2026-11-10T09:00:00.000Z" })),
			letters: [],
		});
		const withTrashedBase = await service.run(newId, {
			area: "settings",
			ids: trashed.ids,
			preferences: null,
			aiLimits: null,
			profile: { targetRoles: ["Platform lead"] },
			resumeRules: exported.career.resumeRules,
		});
		expect(withTrashedBase.added).toEqual({ resumeRules: 1, profile: 1 });
		expect(await careerService.resumeRules(newId)).toEqual({ ...rules, baseResumeId: null });
		const broken = await service.run(newId, {
			area: "settings",
			ids: {},
			preferences: null,
			aiLimits: null,
			profile: null,
			resumeRules: { rejectedClaims: [{ match: "(", regex: true }] },
		});
		expect(broken.skipped).toContainEqual({ kind: "resumeRules", reason: "unreadable", count: 1 });
	});

	it("cuts a posting longer than the API returns, so the applications list still opens", async () => {
		const { applicationService } = await import("../applications/service");
		const { applicationDto } = await import("../../dto/application");
		const longId = "import-long-posting";
		await getDb().insert(tables.user).values({
			id: longId,
			name: "Long",
			email: "long@example.test",
			username: "import-long",
			displayUsername: "Long",
		});
		const posting = "Run the platform. ".repeat(1500);
		expect(posting.length).toBeGreaterThan(20_000);
		const result = await service.run(longId, {
			area: "applications",
			mode: "append",
			ids: {},
			applications: [
				{ ...archive.application, id: "long", resumeId: null, coverLetterId: null, jobDescription: posting },
				{ ...archive.application, id: "short", resumeId: null, coverLetterId: null, jobDescription: "Short." },
			],
			views: [],
			workspaces: [],
			letterLinks: [],
			resumeLinks: [],
		});
		expect(result.added.applications).toBe(2);
		const list = applicationDto.list.output.parse((await applicationService.list({ userId: longId })).items);
		const postings = list.map((application) => application.jobDescription);
		expect(postings).toContain("Short.");
		expect(postings).toContain(posting.slice(0, 20_000));
		expect(result.shortened).toEqual([{ kind: "applications", field: "jobDescription", max: 20_000, count: 1 }]);
	});

	it("brings a trashed application back in Trash, out of the list and the Directory", async () => {
		const { applicationService } = await import("../applications/service");
		const trashedId = "import-trashed";
		await getDb().insert(tables.user).values({
			id: trashedId,
			name: "Trashed",
			email: "trashed@example.test",
			username: "import-trashed",
			displayUsername: "Trashed",
		});
		const trashedAt = "2026-11-10T09:00:00.000Z";
		const result = await service.run(trashedId, {
			area: "applications",
			mode: "append",
			ids: {},
			applications: [
				{ ...archive.application, id: "live", resumeId: null, coverLetterId: null, company: "Kept Co" },
				{
					...archive.application,
					id: "binned",
					resumeId: null,
					coverLetterId: null,
					company: "Binned Co",
					trashedAt,
				},
			],
			views: [],
			workspaces: [],
			letterLinks: [],
			resumeLinks: [],
		});
		expect(result.added.applications).toBe(2);
		const rows = await getDb().select().from(tables.application).where(eq(tables.application.userId, trashedId));
		expect(rows.find((row) => row.company === "Binned Co")?.trashedAt?.toISOString()).toBe(trashedAt);
		expect(rows.find((row) => row.company === "Kept Co")?.trashedAt).toBeNull();
		const list = (await applicationService.list({ userId: trashedId })).items;
		expect(list.map((application) => application.company)).toEqual(["Kept Co"]);
		const companies = await getDb().select().from(tables.company).where(eq(tables.company.userId, trashedId));
		expect(companies.map((company) => company.name)).toEqual(["Kept Co"]);
	});

	describe("resume and letter state", () => {
		const addUser = async (id: string) => {
			await getDb()
				.insert(tables.user)
				.values({ id, name: id, email: `${id}@example.test`, username: id, displayUsername: id });
			return id;
		};
		const importResumes = async (owner: string, resumes: Record<string, unknown>[]) =>
			service.run(owner, { area: "documents", mode: "append", ids: {}, resumes, letters: [] });
		const resumesOf = async (owner: string) =>
			new Map(
				(await getDb().select().from(tables.resume).where(eq(tables.resume.userId, owner))).map((row) => [
					row.name,
					row,
				]),
			);

		it("comes back from an export: Trash, Archive, made for, sharing choices and dates, all private", async () => {
			const { authService } = await import("../auth/service");
			const owner = await addUser("state-owner");
			const target = await addUser("state-target");
			const trashedAt = new Date("2026-06-10T09:00:00.000Z");
			const archivedAt = new Date("2026-11-11T09:00:00.000Z");
			const editedAt = new Date("2026-03-03T09:00:00.000Z");
			const updatedAt = new Date("2026-04-04T09:00:00.000Z");
			const [job] = await getDb()
				.insert(tables.application)
				.values({ userId: owner, company: "Lumen", role: "Platform lead", status: "saved" })
				.returning();
			const shared = { userId: owner, data: defaultResumeData, editedAt, updatedAt };
			await getDb()
				.insert(tables.resume)
				.values([
					{ ...shared, name: "Trashed", slug: "trashed", trashedAt },
					{ ...shared, name: "Archived", slug: "archived", archivedAt },
					{ ...shared, name: "Made for", slug: "made-for", applicationId: job?.id ?? null, autoName: true },
					{
						...shared,
						name: "Shared",
						slug: "shared",
						slugChosen: true,
						isPublic: true,
						isPrimary: true,
						showInSearchEngines: true,
						hideContactDetails: true,
						allowWordDownload: true,
						password: "never-exported",
					},
				]);
			const letter = { userId: owner, style: copyCoverLetterStyle(defaultResumeData) };
			await getDb()
				.insert(tables.coverLetter)
				.values([
					{ ...letter, name: "Trashed letter", trashedAt },
					{ ...letter, name: "Archived letter", archivedAt },
				]);

			const exported = JSON.parse(JSON.stringify(await authService.exportData({ userId: owner }))) as {
				resumes: Record<string, unknown>[];
				coverLetters: Record<string, unknown>[];
				applications: Record<string, unknown>[];
			};
			expect(JSON.stringify(exported)).not.toContain("never-exported");
			const documents = await service.run(target, {
				area: "documents",
				mode: "append",
				ids: {},
				resumes: exported.resumes,
				letters: exported.coverLetters,
			});
			// The job doesn't exist yet, so the link waits for the applications area.
			expect((await resumesOf(target)).get("Made for")?.applicationId).toBeNull();
			const applications = await service.run(target, {
				area: "applications",
				mode: "append",
				ids: documents.ids,
				applications: exported.applications,
				views: [],
				workspaces: [],
				letterLinks: [],
				resumeLinks: exported.resumes.flatMap(({ id, applicationId }) =>
					applicationId ? [{ resumeId: String(id), applicationId: String(applicationId) }] : [],
				),
			});

			const resumes = await resumesOf(target);
			expect(resumes.get("Trashed")).toMatchObject({ trashedAt, archivedAt: null });
			expect(resumes.get("Archived")).toMatchObject({ trashedAt: null, archivedAt });
			const newJob = applications.ids.application?.[job?.id ?? ""];
			expect(newJob).toBeDefined();
			expect(newJob).not.toBe(job?.id);
			expect(resumes.get("Made for")).toMatchObject({
				applicationId: newJob,
				trashedAt: null,
				archivedAt: null,
				autoName: true,
			});
			expect(resumes.get("Shared")).toMatchObject({
				applicationId: null,
				hideContactDetails: true,
				allowWordDownload: true,
				showInSearchEngines: false,
				isPrimary: false,
				password: null,
				autoName: false,
			});
			for (const resume of resumes.values()) {
				expect(resume).toMatchObject({ isPublic: false, editedAt, updatedAt });
			}
			const letters = await getDb().select().from(tables.coverLetter).where(eq(tables.coverLetter.userId, target));
			expect(letters.find((row) => row.name === "Trashed letter")).toMatchObject({ trashedAt, archivedAt: null });
			expect(letters.find((row) => row.name === "Archived letter")).toMatchObject({ trashedAt: null, archivedAt });
		});

		it("reads a zip without the fields, or with invalid ones, as live documents with the defaults", async () => {
			const target = await addUser("state-older");
			const before = Date.now();
			const bad = { trashedAt: false, archivedAt: 0, editedAt: "0000-01-01T00:00:00.000Z", applicationId: 7 };
			const result = await service.run(target, {
				area: "documents",
				mode: "append",
				ids: {},
				resumes: [
					{ ...archive.resume, name: "Older" },
					{ ...archive.resume, ...bad, id: "bad", name: "Invalid", autoName: "yes", hideContactDetails: "no" },
				],
				letters: [archive.letter, { ...archive.letter, id: "bad-letter", trashedAt: 1, archivedAt: "soon" }],
			});
			expect(result.added).toEqual({ resumes: 2, letters: 2 });
			expect(result.skipped).toEqual([]);
			const resumes = await resumesOf(target);
			for (const name of ["Older", "Invalid"]) {
				const resume = resumes.get(name);
				expect(resume).toMatchObject({
					isPublic: false,
					applicationId: null,
					trashedAt: null,
					archivedAt: null,
					autoName: false,
					autoSlug: false,
					hideContactDetails: false,
					allowWordDownload: false,
				});
				expect(resume?.editedAt?.getTime()).toBeGreaterThan(before - 60_000);
			}
			const letters = await getDb().select().from(tables.coverLetter).where(eq(tables.coverLetter.userId, target));
			expect(letters.map((row) => [row.trashedAt, row.archivedAt])).toEqual([
				[null, null],
				[null, null],
			]);
		});

		it("lets the address follow the name only while it's the exported address", async () => {
			const target = await addUser("state-slugs");
			const resume = { ...archive.resume, autoSlug: true };
			await importResumes(target, [
				{ ...resume, id: "kept", name: "Kept" },
				{ ...resume, id: "taken", name: "Taken" },
				{ ...resume, id: "random", name: "Random", slugChosen: false },
			]);
			const resumes = await resumesOf(target);
			expect(resumes.get("Kept")).toMatchObject({ slug: "platform-lead", autoSlug: true });
			expect(resumes.get("Taken")).toMatchObject({ slug: "platform-lead-2", autoSlug: false });
			expect(resumes.get("Random")?.slug).not.toBe("platform-lead");
			expect(resumes.get("Random")?.autoSlug).toBe(false);
		});

		it("links only a resume and an application that both came in, and only this account's", async () => {
			const target = await addUser("state-links");
			const other = await addUser("state-links-other");
			const [foreign] = await getDb()
				.insert(tables.resume)
				.values({ userId: other, name: "Theirs", slug: "theirs", data: defaultResumeData })
				.returning();
			const [foreignJob] = await getDb()
				.insert(tables.application)
				.values({ userId: other, company: "Theirs", role: "Lead", status: "saved" })
				.returning();
			const documents = await importResumes(target, [
				{ ...archive.resume, id: "both", name: "Both" },
				{ ...archive.resume, id: "no-job", name: "No job" },
				{ ...archive.resume, id: "their-job", name: "Their job" },
			]);
			const applications = await service.run(target, {
				area: "applications",
				mode: "append",
				ids: {
					resume: { ...documents.ids.resume, foreign: foreign?.id ?? "" },
					application: { "their-job": foreignJob?.id ?? "" },
				},
				applications: [{ ...archive.application, id: "job", resumeId: null, coverLetterId: null }],
				views: [],
				workspaces: [],
				letterLinks: [],
				resumeLinks: [
					{ resumeId: "both", applicationId: "job" },
					{ resumeId: "no-job", applicationId: "not-imported" },
					{ resumeId: "their-job", applicationId: "their-job" },
					{ resumeId: "their-job", applicationId: foreignJob?.id ?? "" },
					{ resumeId: "not-imported", applicationId: "job" },
					{ resumeId: "foreign", applicationId: "job" },
				],
			});
			expect(applications.skipped).toEqual([]);
			const resumes = await resumesOf(target);
			expect(resumes.get("Both")?.applicationId).toBe(applications.ids.application?.job);
			expect(resumes.get("No job")?.applicationId).toBeNull();
			expect(resumes.get("Their job")?.applicationId).toBeNull();
			expect((await resumesOf(other)).get("Theirs")?.applicationId).toBeNull();
		});
	});

	describe("version history", () => {
		const addUser = async (id: string) => {
			await getDb()
				.insert(tables.user)
				.values({ id, name: id, email: `${id}@example.test`, username: id, displayUsername: id });
			return id;
		};
		const named = (name: string) => ({
			...defaultResumeData,
			basics: { ...defaultResumeData.basics, name },
		});
		const letterData = (content: string) => ({
			name: "Letter to Lumen",
			recipient: "",
			content,
			greeting: null,
			signOff: null,
			style: copyCoverLetterStyle(defaultResumeData),
			layout: "freeform" as const,
			recipientName: "",
			recipientCompany: "",
			letterDate: null,
		});
		const resumeVersion = (id: string, extra: Record<string, unknown> = {}) => ({
			id,
			resumeId: "old-resume",
			kind: "named",
			name: id,
			sessionId: null,
			data: named(id),
			createdAt: "2026-02-03T04:05:06.000Z",
			...extra,
		});
		const letterVersion = (id: string, extra: Record<string, unknown> = {}) => ({
			id,
			coverLetterId: "old-letter",
			kind: "named",
			name: id,
			sessionId: null,
			data: letterData(`<p>${id}</p>`),
			createdAt: "2026-02-03T04:05:06.000Z",
			...extra,
		});
		const versionsOf = async (owner: string) => ({
			resumes: await getDb().select().from(tables.resumeVersion).where(eq(tables.resumeVersion.userId, owner)),
			letters: await getDb()
				.select()
				.from(tables.coverLetterVersion)
				.where(eq(tables.coverLetterVersion.userId, owner)),
		});
		const applicationsOf = (owner: string) =>
			getDb().select().from(tables.application).where(eq(tables.application.userId, owner));
		const importDocumentsAndJob = async (owner: string) => {
			const documents = await service.run(owner, {
				area: "documents",
				mode: "append",
				ids: {},
				resumes: [archive.resume],
				letters: [archive.letter],
			});
			const applications = await service.run(owner, {
				area: "applications",
				mode: "append",
				ids: documents.ids,
				applications: [archive.application],
				views: [],
				workspaces: [],
				letterLinks: [],
				resumeLinks: [],
			});
			return { ...documents.ids, ...applications.ids };
		};

		it("comes back from an export: every version, and the exact ones sent, after later edits", async () => {
			const { authService } = await import("../auth/service");
			const { applicationService } = await import("../applications/service");
			const { getVersion, listVersions } = await import("../resume/version-history");
			const { getLetterVersion, listLetterVersions } = await import("../cover-letters/versions");
			const owner = await addUser("versions-owner");
			const target = await addUser("versions-target");
			const [resume] = await getDb()
				.insert(tables.resume)
				.values({ userId: owner, name: "Lead", slug: "lead", data: named("As sent"), aiOperationIds: ["request"] })
				.returning();
			const [letter] = await getDb()
				.insert(tables.coverLetter)
				.values({ userId: owner, ...letterData("<p>As sent</p>") })
				.returning();
			if (!resume || !letter) throw new Error("Expected the documents.");
			const old = { userId: owner, resumeId: resume.id };
			await getDb()
				.insert(tables.resumeVersion)
				.values([
					{ ...old, kind: "created", data: named("First"), createdAt: new Date("2025-01-01T00:00:00.000Z") },
					{
						...old,
						kind: "named",
						name: "Before tailoring",
						data: named("Named"),
						createdAt: new Date("2025-01-03T00:00:00.000Z"),
					},
				]);
			const [job] = await getDb()
				.insert(tables.application)
				.values({
					userId: owner,
					company: "Lumen",
					role: "Platform lead",
					status: "saved",
					resumeId: resume.id,
					coverLetterId: letter.id,
				})
				.returning();
			await applicationService.update({ userId: owner, id: job?.id ?? "", status: "applied" });
			// Past its 90 days: it stays until the next edit, as in the old account.
			await getDb()
				.insert(tables.resumeVersion)
				.values({
					...old,
					kind: "auto",
					sessionId: "visit",
					data: named("Visit"),
					createdAt: new Date("2025-01-02T00:00:00.000Z"),
				});
			await getDb()
				.update(tables.resume)
				.set({ data: named("Edited later") })
				.where(eq(tables.resume.id, resume.id));
			await getDb()
				.update(tables.coverLetter)
				.set({ content: "<p>Edited later</p>" })
				.where(eq(tables.coverLetter.id, letter.id));
			const [sentJob] = await applicationsOf(owner);
			expect(sentJob?.sentResumeVersionId).toBeTruthy();
			expect(sentJob?.sentCoverLetterVersionId).toBeTruthy();

			const exported = JSON.parse(JSON.stringify(await authService.exportData({ userId: owner }))) as {
				resumes: Record<string, unknown>[];
				coverLetters: Record<string, unknown>[];
				applications: Record<string, unknown>[];
				documentVersions: { resumes: Record<string, unknown>[]; letters: Record<string, unknown>[] };
			};
			const documents = await service.run(target, {
				area: "documents",
				mode: "append",
				ids: {},
				resumes: exported.resumes,
				letters: exported.coverLetters,
			});
			const applications = await service.run(target, {
				area: "applications",
				mode: "append",
				ids: documents.ids,
				applications: exported.applications,
				views: [],
				workspaces: [],
				letterLinks: [],
				resumeLinks: [],
			});
			const [before] = await applicationsOf(target);
			expect(before).toMatchObject({ sentResumeVersionId: null, sentCoverLetterVersionId: null });
			const result = await service.run(target, {
				area: "versions",
				ids: { ...documents.ids, ...applications.ids },
				resumeVersions: exported.documentVersions.resumes,
				letterVersions: exported.documentVersions.letters,
				sentLinks: [
					{
						applicationId: job?.id ?? "",
						resumeVersionId: sentJob?.sentResumeVersionId ?? null,
						coverLetterVersionId: sentJob?.sentCoverLetterVersionId ?? null,
					},
				],
			});
			expect(result.added).toEqual({ resumeVersions: 4, letterVersions: 1 });
			expect(result.skipped).toEqual([]);

			const resumeId = documents.ids.resume?.[resume.id] ?? "";
			const coverLetterId = documents.ids.letter?.[letter.id] ?? "";
			const history = (list: Array<{ kind: string; name: string | null; createdAt: Date }>) =>
				list.map(({ kind, name, createdAt }) => ({ kind, name, createdAt }));
			const resumeHistory = history(await listVersions({ resumeId, userId: target }));
			expect(resumeHistory[0]?.kind).toBe("import");
			expect(resumeHistory.slice(1)).toEqual(history(await listVersions({ resumeId: resume.id, userId: owner })));
			const letterHistory = history(await listLetterVersions({ coverLetterId, userId: target }));
			expect(letterHistory[0]?.kind).toBe("created");
			expect(letterHistory.slice(1)).toEqual(
				history(await listLetterVersions({ coverLetterId: letter.id, userId: owner })),
			);

			const [after] = await applicationsOf(target);
			expect(after).toMatchObject({ resumeId, coverLetterId, updatedAt: before?.updatedAt });
			const sentResume = await getVersion({
				resumeId,
				userId: target,
				versionId: after?.sentResumeVersionId ?? "",
			});
			expect(sentResume).toMatchObject({ kind: "sent", name: "Lumen", aiOperationIds: [] });
			expect(sentResume.data.basics.name).toBe("As sent");
			const sentLetter = await getLetterVersion({
				coverLetterId,
				userId: target,
				versionId: after?.sentCoverLetterVersionId ?? "",
			});
			expect(sentLetter).toMatchObject({ kind: "sent", name: "Lumen" });
			expect(sentLetter.data).toMatchObject({ content: "<p>As sent</p>", aiOperationIds: [] });
			const [current] = await getDb().select().from(tables.resume).where(eq(tables.resume.id, resumeId));
			expect(current?.data.basics.name).toBe("Edited later");
			// The old account keeps its own.
			expect(await applicationsOf(owner)).toEqual([sentJob]);
		});

		it("links the versions of earlier batches, and leaves a link empty when its version or application is missing", async () => {
			const target = await addUser("versions-batches");
			const ids = await importDocumentsAndJob(target);
			const first = await service.run(target, {
				area: "versions",
				ids,
				resumeVersions: [resumeVersion("sent", { kind: "sent" })],
				letterVersions: [],
				sentLinks: [],
			});
			expect((await applicationsOf(target))[0]?.sentResumeVersionId).toBeNull();
			const last = await service.run(target, {
				area: "versions",
				ids: { ...ids, ...first.ids },
				resumeVersions: [resumeVersion("other")],
				letterVersions: [letterVersion("letter")],
				sentLinks: [
					{ applicationId: "not-imported", resumeVersionId: "other", coverLetterVersionId: null },
					{ applicationId: "old-application", resumeVersionId: "sent", coverLetterVersionId: "never-came" },
				],
			});
			expect(last.skipped).toEqual([]);
			const [job] = await applicationsOf(target);
			expect(job?.sentResumeVersionId).toBe(first.ids.resumeVersion?.sent);
			expect(job?.sentResumeVersionId).toBeTruthy();
			expect(job?.sentCoverLetterVersionId).toBeNull();
		});

		it("writes only to this account's documents and applications, whatever ids are sent", async () => {
			const target = await addUser("versions-target-only");
			const other = await addUser("versions-other");
			const ids = await importDocumentsAndJob(target);
			const theirs = await importDocumentsAndJob(other);
			const theirVersions = await service.run(other, {
				area: "versions",
				ids: theirs,
				resumeVersions: [resumeVersion("theirs", { kind: "sent" })],
				letterVersions: [letterVersion("theirs", { kind: "sent" })],
				sentLinks: [],
			});
			const before = { versions: await versionsOf(other), applications: await applicationsOf(other) };

			const result = await service.run(target, {
				area: "versions",
				ids: {
					...ids,
					resume: { ...ids.resume, foreign: theirs.resume?.["old-resume"] ?? "" },
					letter: { ...ids.letter, foreign: theirs.letter?.["old-letter"] ?? "" },
					application: { ...ids.application, foreign: theirs.application?.["old-application"] ?? "" },
					resumeVersion: { theirs: theirVersions.ids.resumeVersion?.theirs ?? "" },
					letterVersion: { theirs: theirVersions.ids.letterVersion?.theirs ?? "" },
				},
				resumeVersions: [
					resumeVersion("mine"),
					resumeVersion("foreign", { resumeId: "foreign" }),
					resumeVersion("direct", { resumeId: theirs.resume?.["old-resume"] }),
					resumeVersion("not-imported", { resumeId: "not-imported" }),
					// A letter's id is no resume.
					resumeVersion("crossed", { resumeId: "old-letter" }),
				],
				letterVersions: [letterVersion("foreign", { coverLetterId: "foreign" })],
				sentLinks: [
					{ applicationId: "old-application", resumeVersionId: "theirs", coverLetterVersionId: "theirs" },
					{ applicationId: "foreign", resumeVersionId: "mine", coverLetterVersionId: null },
				],
			});
			expect(result.added).toEqual({ resumeVersions: 1 });
			expect(result.skipped).toEqual(
				expect.arrayContaining([
					{ kind: "resumeVersions", reason: "unlinked", count: 4 },
					{ kind: "letterVersions", reason: "unlinked", count: 1 },
				]),
			);
			expect((await versionsOf(target)).resumes.map((row) => [row.name, row.resumeId]).toSorted()).toEqual(
				[
					["mine", ids.resume?.["old-resume"]],
					[null, ids.resume?.["old-resume"]],
				].toSorted(),
			);
			expect(await applicationsOf(target)).toMatchObject([
				{ sentResumeVersionId: null, sentCoverLetterVersionId: null },
			]);
			expect({ versions: await versionsOf(other), applications: await applicationsOf(other) }).toEqual(before);
		});

		it("keeps a fact on the sent version it came from, so a fact switched off still holds it back from the coach", async () => {
			const { careerService } = await import("../career/service");
			const target = await addUser("versions-facts");
			const documentIds = await importDocumentsAndJob(target);
			const versions = await service.run(target, {
				area: "versions",
				ids: documentIds,
				resumeVersions: [resumeVersion("sent", { kind: "sent" })],
				letterVersions: [letterVersion("sent-letter", { kind: "sent" })],
				sentLinks: [{ applicationId: "old-application", resumeVersionId: "sent", coverLetterVersionId: "sent-letter" }],
			});
			const ids = { ...documentIds, ...versions.ids };
			const applicationId = documentIds.application?.["old-application"] ?? "";
			const context = () => careerService.context({ userId: target, applicationId });
			expect((await context()).resume?.version).toBe(versions.ids.resumeVersion?.sent);
			expect((await context()).letter?.version).toBe(versions.ids.letterVersion?.["sent-letter"]);

			const fact = (id: string, source: Record<string, string>) => ({
				id,
				applicationId: null,
				text: `Claim ${id}.`,
				category: "experience",
				source: { quote: "Claim.", ...source },
				sourceKey: id,
				status: "excluded",
			});
			await service.run(target, {
				area: "knowledge",
				mode: "append",
				ids,
				facts: [
					fact("from-resume", { kind: "resume-version", id: "sent" }),
					fact("from-letter", { kind: "letter-version", id: "sent-letter" }),
					fact("not-imported", { kind: "resume-version", id: "gone" }),
				],
				groups: [],
				overrides: [],
				stories: [],
				artifacts: [],
			});
			const facts = await getDb().select().from(tables.careerFact).where(eq(tables.careerFact.userId, target));
			expect(new Map(facts.map((row) => [row.sourceKey, row.source.id]))).toEqual(
				new Map([
					["from-resume", versions.ids.resumeVersion?.sent],
					["from-letter", versions.ids.letterVersion?.["sent-letter"]],
					["not-imported", "gone"],
				]),
			);
			expect(await context()).toMatchObject({ resume: null, letter: null });
		});

		it("skips and counts what it can't read or already has, and brings in the rest", async () => {
			const target = await addUser("versions-unreadable");
			const ids = await importDocumentsAndJob(target);
			const session = { kind: "auto", sessionId: "visit" };
			const result = await service.run(target, {
				area: "versions",
				ids,
				resumeVersions: [
					{},
					resumeVersion("no-kind", { kind: "later" }),
					resumeVersion("no-data", { data: undefined }),
					resumeVersion("bad-data", { data: { nope: true } }),
					resumeVersion("nul", { data: named("a\u0000b") }),
					resumeVersion("nul-name", { name: "a\u0000b" }),
					resumeVersion("half-emoji", { data: named("a\ud800") }),
					resumeVersion("good", { createdAt: "someday" }),
					resumeVersion("good", { name: "same id" }),
					resumeVersion("visit", session),
					resumeVersion("visit-again", session),
				],
				letterVersions: [
					{},
					letterVersion("no-kind", { kind: "ai" }),
					letterVersion("bad-data", { data: { content: 7 } }),
					letterVersion("good", { data: letterData("<p>Hi</p><script>alert(1)</script>") }),
				],
				// The second autosave of one session stayed out: its link must not fall back to the first.
				sentLinks: [{ applicationId: "old-application", resumeVersionId: "visit-again", coverLetterVersionId: "good" }],
			});
			expect(result.added).toEqual({ resumeVersions: 2, letterVersions: 1 });
			expect(result.skipped).toHaveLength(3);
			expect(result.skipped).toEqual(
				expect.arrayContaining([
					{ kind: "resumeVersions", reason: "unreadable", count: 7 },
					{ kind: "resumeVersions", reason: "exists", count: 2 },
					{ kind: "letterVersions", reason: "unreadable", count: 3 },
				]),
			);
			const { letters } = await versionsOf(target);
			const good = letters.find((row) => row.name === "good");
			expect(good?.data.content).toBe("<p>Hi</p>");
			expect(await applicationsOf(target)).toMatchObject([
				{ sentResumeVersionId: null, sentCoverLetterVersionId: good?.id },
			]);
			// The ids answered include the earlier batches', so a version sent twice comes in once.
			const again = await service.run(target, {
				area: "versions",
				ids: { ...ids, ...result.ids },
				resumeVersions: [resumeVersion("good")],
				letterVersions: [],
				sentLinks: [],
			});
			expect(again.added).toEqual({});
			expect(again.skipped).toEqual([{ kind: "resumeVersions", reason: "exists", count: 1 }]);
		});
	});

	describe("uploaded files", () => {
		const addUser = async (id: string, image: string | null = null) => {
			await getDb()
				.insert(tables.user)
				.values({ id, name: id, email: `${id}@example.test`, username: id, displayUsername: id, image });
			return id;
		};
		const imageOf = async (id: string) =>
			(await getDb().select({ image: tables.user.image }).from(tables.user).where(eq(tables.user.id, id)))[0]?.image;
		const picture = async (background: string, format: "png" | "jpeg" | "webp" | "gif" = "png") =>
			new Uint8Array(
				await sharp({ create: { width: 4, height: 4, channels: 3, background } })
					.toFormat(format)
					.toBuffer(),
			);
		const pdf = (text: string) => new TextEncoder().encode(`%PDF-1.7\n${text}`);
		const html = new TextEncoder().encode("<html><script>alert(1)</script></html>");
		const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
		const importFiles = (owner: string, files: Record<string, Uint8Array>) =>
			service.run(owner, {
				area: "files",
				files: Object.entries(files).map(([key, bytes]) => ({ key, base64: base64(bytes) })),
			});
		const withPicture = (url: string) => ({
			...defaultResumeData,
			picture: { ...defaultResumeData.picture, url },
		});
		const storedAt = (address: string | null | undefined) =>
			fixture.stored.get(new URL(address ?? "").pathname.replace("/api/", ""));
		const documentsOf = async (owner: string) => ({
			resumes: await getDb().select().from(tables.resume).where(eq(tables.resume.userId, owner)),
			letters: await getDb().select().from(tables.coverLetter).where(eq(tables.coverLetter.userId, owner)),
			resumeVersions: await getDb().select().from(tables.resumeVersion).where(eq(tables.resumeVersion.userId, owner)),
			letterVersions: await getDb()
				.select()
				.from(tables.coverLetterVersion)
				.where(eq(tables.coverLetterVersion.userId, owner)),
			applications: await getDb().select().from(tables.application).where(eq(tables.application.userId, owner)),
		});
		const everyArea = async (
			owner: string,
			ids: Awaited<ReturnType<typeof service.run>>["ids"],
			records: {
				resumes?: Record<string, unknown>[];
				letters?: Record<string, unknown>[];
				applications?: Record<string, unknown>[];
				resumeVersions?: Record<string, unknown>[];
				letterVersions?: Record<string, unknown>[];
			},
		) => {
			const { resumes = [], letters = [], applications = [], resumeVersions = [], letterVersions = [] } = records;
			const documents = await service.run(owner, { area: "documents", mode: "append", ids, resumes, letters });
			await service.run(owner, {
				area: "applications",
				mode: "append",
				ids: { ...ids, ...documents.ids },
				applications,
				views: [],
				workspaces: [],
				letterLinks: [],
				resumeLinks: [],
			});
			await service.run(owner, {
				area: "versions",
				ids: { ...ids, ...documents.ids },
				resumeVersions,
				letterVersions,
				sentLinks: [],
			});
		};

		it("comes back from an export with the same bytes, at new addresses of this account", async () => {
			const { authService } = await import("../auth/service");
			const { env } = await import("@reactive-resume/env/server");
			const owner = "files-owner";
			const key = (name: string) => `uploads/${owner}/pictures/${name}`;
			const address = (name: string) => new URL(`/api/${key(name)}`, env.APP_URL).toString();
			const bytes: Record<string, Uint8Array> = {
				[key("account.jpeg")]: await picture("#111111", "jpeg"),
				[key("resume.png")]: await picture("#222222"),
				[key("older.webp")]: await picture("#333333", "webp"),
				[key("letter.gif")]: await picture("#444444", "gif"),
				[key("sent.pdf")]: pdf("sent"),
				[key("letter.pdf")]: pdf("letter"),
				[key("posting.pdf")]: pdf("posting"),
			};
			for (const [path, data] of Object.entries(bytes)) fixture.stored.set(path, data);
			await addUser(owner, address("account.jpeg"));
			const target = await addUser("files-target");
			const [resume] = await getDb()
				.insert(tables.resume)
				.values({ userId: owner, name: "Lead", slug: "lead", data: withPicture(address("resume.png")) })
				.returning();
			const style = copyCoverLetterStyle(withPicture(address("letter.gif")));
			const linked = `<p><a href="${address("letter.pdf")}">My work</a></p>`;
			const [letter] = await getDb()
				.insert(tables.coverLetter)
				.values({ userId: owner, name: "Letter", recipient: linked, content: linked, style })
				.returning();
			if (!resume || !letter) throw new Error("Expected the documents.");
			await getDb()
				.insert(tables.resumeVersion)
				.values({
					userId: owner,
					resumeId: resume.id,
					kind: "named",
					name: "Before",
					data: withPicture(address("older.webp")),
				});
			await getDb()
				.insert(tables.coverLetterVersion)
				.values({
					userId: owner,
					coverLetterId: letter.id,
					kind: "named",
					name: "First letter",
					data: { ...letter, style: copyCoverLetterStyle(withPicture(address("older.webp"))) },
				});
			await getDb()
				.insert(tables.application)
				.values({
					userId: owner,
					company: "Lumen",
					role: "Lead",
					status: "saved",
					resumeFileUrl: address("sent.pdf"),
					resumeFileName: "Sent.pdf",
					coverLetterUrl: address("letter.pdf"),
					coverLetterName: "Letter.pdf",
					postingFileUrl: address("posting.pdf"),
					postingFileName: "Posting.pdf",
				});
			const exported = JSON.parse(
				JSON.stringify(await authService.exportData({ userId: owner, includeUploads: true })),
			) as {
				user: Record<string, unknown>;
				resumes: Record<string, unknown>[];
				coverLetters: Record<string, unknown>[];
				applications: Record<string, unknown>[];
				documentVersions: { resumes: Record<string, unknown>[]; letters: Record<string, unknown>[] };
				uploads: { files: { key: string; base64: string }[] };
			};
			expect(exported.uploads.files).toHaveLength(7);

			const files = await service.run(target, { area: "files", files: exported.uploads.files });
			expect(files).toMatchObject({ added: { files: 7 }, skipped: [] });
			expect(Object.keys(files.ids.file ?? {}).toSorted()).toEqual(Object.keys(bytes).toSorted());
			for (const [from, to] of Object.entries(files.ids.file ?? {})) {
				expect(to).toMatch(/^uploads\/files-target\/pictures\/[0-9a-f-]{36}\.\w+$/);
				expect(to.split(".").at(-1)).toBe(from.split(".").at(-1));
				expect(fixture.stored.get(to)).toEqual(bytes[from]);
			}
			await everyArea(target, files.ids, {
				resumes: exported.resumes,
				letters: exported.coverLetters,
				applications: exported.applications,
				resumeVersions: exported.documentVersions.resumes,
				letterVersions: exported.documentVersions.letters,
			});
			const settings = await service.run(target, {
				area: "settings",
				ids: files.ids,
				preferences: exported.user,
				aiLimits: null,
				resumeRules: null,
				profile: null,
			});
			expect(settings.added).toMatchObject({ picture: 1 });

			// The old account and its files go; everything still opens.
			await getDb().delete(tables.user).where(eq(tables.user.id, owner));
			for (const path of Object.keys(bytes)) fixture.stored.delete(path);
			const after = await documentsOf(target);
			expect(storedAt(await imageOf(target))).toEqual(bytes[key("account.jpeg")]);
			expect(storedAt(after.resumes[0]?.data.picture.url)).toEqual(bytes[key("resume.png")]);
			expect(storedAt(after.letters[0]?.style.picture.url)).toEqual(bytes[key("letter.gif")]);
			const before = after.resumeVersions.find((version) => version.name === "Before");
			expect(storedAt(before?.data.picture.url)).toEqual(bytes[key("older.webp")]);
			const first = after.letterVersions.find((version) => version.name === "First letter");
			expect(storedAt(first?.data.style.picture.url)).toEqual(bytes[key("older.webp")]);
			const letterLink = `href="${new URL(`/api/${files.ids.file?.[key("letter.pdf")]}`, env.APP_URL)}"`;
			for (const text of [after.letters[0], first?.data])
				expect([text?.recipient, text?.content]).toEqual([
					expect.stringContaining(letterLink),
					expect.stringContaining(letterLink),
				]);
			const [application] = after.applications;
			expect(application).toMatchObject({
				resumeFileName: "Sent.pdf",
				coverLetterName: "Letter.pdf",
				postingFileName: "Posting.pdf",
			});
			expect(storedAt(application?.resumeFileUrl)).toEqual(bytes[key("sent.pdf")]);
			expect(storedAt(application?.coverLetterUrl)).toEqual(bytes[key("letter.pdf")]);
			expect(storedAt(application?.postingFileUrl)).toEqual(bytes[key("posting.pdf")]);
			expect(JSON.stringify(after)).not.toContain(owner);
		});

		it("stores only what the bytes say is a picture that opens or a PDF, and counts the rest", async () => {
			const target = await addUser("files-types");
			const png = await picture("#123456");
			const huge = new Uint8Array(
				await sharp({ create: { width: 5001, height: 5000, channels: 3, background: "#fff" } })
					.png()
					.toBuffer(),
			);
			const result = await importFiles(target, {
				"uploads/old/pictures/page.jpg": html,
				"uploads/old/pictures/drawing.png": new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"),
				"uploads/old/pictures/empty.png": new Uint8Array(),
				"uploads/old/pictures/half.png": png.subarray(0, png.length - 30),
				"uploads/old/pictures/header.jpeg": new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
				"uploads/old/pictures/huge.png": huge,
				"uploads/old/pictures/too-large.pdf": new Uint8Array(8 * 1024 * 1024 + 1).fill(32),
				"uploads/old/pictures/really-a-png.pdf": png,
			});
			expect(result.added).toEqual({ files: 1 });
			expect(result.skipped).toEqual([{ kind: "files", reason: "unreadable", count: 7 }]);
			expect(Object.keys(result.ids.file ?? {})).toEqual(["uploads/old/pictures/really-a-png.pdf"]);
			expect(result.ids.file?.["uploads/old/pictures/really-a-png.pdf"]).toMatch(/\.png$/);
		});

		it("counts a file that can't be stored and goes on", async () => {
			const target = await addUser("files-storage-down");
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			fixture.storageFails = true;
			try {
				const result = await importFiles(target, { "uploads/old/pictures/a.pdf": pdf("a") });
				expect(result).toMatchObject({ ids: {}, added: {} });
				expect(result.skipped).toEqual([{ kind: "files", reason: "unreadable", count: 1 }]);
			} finally {
				fixture.storageFails = false;
				log.mockRestore();
			}
		});

		it("writes only under this account, whatever path a file claims", async () => {
			const target = await addUser("files-paths");
			const before = new Set(fixture.stored.keys());
			await importFiles(target, {
				[`uploads/${otherId}/pictures/a.pdf`]: pdf("a"),
				"uploads/old/../import-other/pictures/b.pdf": pdf("b"),
				"../../etc/passwd": pdf("c"),
				"/uploads/import-other/pictures/d.pdf": pdf("d"),
			});
			const written = [...fixture.stored.keys()].filter((path) => !before.has(path));
			expect(written).toHaveLength(4);
			for (const path of written) expect(path).toMatch(/^uploads\/files-paths\/pictures\/[0-9a-f-]{36}\.pdf$/);
		});

		it("empties an address whose file didn't come in, or whose new path isn't this account's", async () => {
			const target = await addUser("files-foreign");
			const foreign = `uploads/${otherId}/pictures/private.png`;
			const ids = {
				file: {
					"uploads/old/pictures/mapped.png": foreign,
					"uploads/old/pictures/climbs.png": `uploads/files-foreign/../${otherId}/pictures/private.png`,
				},
			};
			const addresses = [
				"/uploads/old/pictures/mapped.png",
				"https://old.example.test/api/uploads/old/pictures/climbs.png",
				`/api/${foreign}`,
				"https://old.example.test/uploads/old/pictures/missing.png",
			];
			await everyArea(target, ids, {
				resumes: addresses.map((url, i) => ({ ...archive.resume, id: `r${i}`, slug: `r${i}`, data: withPicture(url) })),
				letters: addresses.map((url, i) => ({
					...archive.letter,
					id: `l${i}`,
					style: copyCoverLetterStyle(withPicture(url)),
				})),
				applications: addresses.map((url, i) => ({
					...archive.application,
					id: `a${i}`,
					resumeFileUrl: url,
					resumeFileName: "Resume.pdf",
					coverLetterUrl: url,
					coverLetterName: "Letter.pdf",
					postingFileUrl: url,
					postingFileName: "Posting.pdf",
				})),
				resumeVersions: addresses.map((url, i) => ({
					id: `v${i}`,
					resumeId: "r0",
					kind: "named",
					name: `v${i}`,
					data: withPicture(url),
				})),
				letterVersions: addresses.map((url, i) => ({
					id: `w${i}`,
					coverLetterId: "l0",
					kind: "named",
					name: `w${i}`,
					data: { ...archive.letter, style: copyCoverLetterStyle(withPicture(url)) },
				})),
			});
			for (const image of addresses) {
				const preferences = { image, resumePages: 2 };
				const none = { aiLimits: null, resumeRules: null, profile: null };
				const { added } = await service.run(target, { area: "settings", ids, preferences, ...none });
				expect(added).toEqual({ preferences: 1 });
			}
			expect(await imageOf(target)).toBeNull();
			const after = await documentsOf(target);
			expect([after.resumes.length, after.letters.length, after.applications.length]).toEqual([4, 4, 4]);
			// Each document's own first version, and the four imported ones.
			expect([after.resumeVersions.length, after.letterVersions.length]).toEqual([8, 8]);
			for (const row of [...after.resumes, ...after.resumeVersions]) expect(row.data.picture.url).toBe("");
			for (const row of after.letters) expect(row.style.picture.url).toBe("");
			for (const row of after.letterVersions) expect(row.data.style.picture.url).toBe("");
			for (const row of after.applications)
				expect(row).toMatchObject({
					resumeFileUrl: null,
					resumeFileName: null,
					coverLetterUrl: null,
					coverLetterName: null,
					postingFileUrl: null,
					postingFileName: null,
				});
			expect(JSON.stringify(after)).not.toContain("private.png");
		});

		it("keeps addresses the app didn't store", async () => {
			const target = await addUser("files-external");
			const photo = "https://photos.example.test/me.jpg";
			await everyArea(
				target,
				{},
				{
					resumes: [{ ...archive.resume, data: withPicture(photo) }],
					applications: [
						{ ...archive.application, postingFileUrl: "https://jobs.example.test/1.pdf", postingFileName: "1.pdf" },
					],
				},
			);
			const after = await documentsOf(target);
			expect(after.resumes[0]?.data.picture.url).toBe(photo);
			expect(after.applications[0]).toMatchObject({
				postingFileUrl: "https://jobs.example.test/1.pdf",
				postingFileName: "1.pdf",
			});
		});

		it("gives the account picture only to an account without one", async () => {
			const own = "https://photos.example.test/own.jpg";
			const image = "https://photos.example.test/zip.jpg";
			const none = { ids: {}, aiLimits: null, resumeRules: null, profile: null };
			const run = (owner: string) => service.run(owner, { area: "settings", ...none, preferences: { image } });
			const has = await addUser("files-has-picture", own);
			expect(await run(has)).toMatchObject({
				added: {},
				skipped: [{ kind: "picture", reason: "exists", count: 1 }],
			});
			expect(await imageOf(has)).toBe(own);
			for (const [id, before] of [
				["files-no-picture", null],
				["files-empty-picture", ""],
			] as const) {
				await addUser(id, before);
				expect(await run(id)).toMatchObject({ added: { picture: 1 }, skipped: [] });
				expect(await imageOf(id)).toBe(image);
			}
		});
	});

	it("saves the models that build resumes, reads them back, and carries them through export and import", async () => {
		const { careerService } = await import("../career/service");
		const buildModels = {
			mode: "manual" as const,
			writer: "conn-writer",
			fallbacks: ["conn-b", "conn-a"],
			reviewers: ["conn-a", "conn-c", "conn-a"],
		};
		expect((await careerService.profile(otherId)).buildModels).toEqual({ mode: "auto" });
		await careerService.saveProfile(otherId, { buildModels });
		expect((await careerService.profile(otherId)).buildModels).toEqual(buildModels);
		// Saving other preferences keeps the choice.
		await careerService.saveProfile(otherId, { priorities: "Calm teams" });
		expect((await careerService.profile(otherId)).buildModels).toEqual(buildModels);

		const exported = JSON.parse(JSON.stringify(await careerService.exportData(otherId))) as {
			profile: Record<string, unknown>;
		};
		expect(exported.profile).toMatchObject({ buildModels });
		const settings = await service.run(userId, {
			area: "settings",
			ids: {},
			preferences: null,
			aiLimits: null,
			resumeRules: null,
			profile: exported.profile,
		});
		expect(settings.added).toMatchObject({ profile: 1 });
		expect((await careerService.profile(userId)).buildModels).toEqual(buildModels);
	});

	it("saves whether built-in builds are on, off by default, keeps it through other saves, and carries it through export and import", async () => {
		const { careerService } = await import("../career/service");
		expect((await careerService.profile(otherId)).builtInBuilds).toBe(false);
		await careerService.saveProfile(otherId, { builtInBuilds: true });
		expect((await careerService.profile(otherId)).builtInBuilds).toBe(true);
		// Saving other preferences keeps the switch.
		await careerService.saveProfile(otherId, { priorities: "Calm teams", buildModels: { mode: "auto" } });
		expect((await careerService.profile(otherId)).builtInBuilds).toBe(true);

		const exported = JSON.parse(JSON.stringify(await careerService.exportData(otherId))) as {
			profile: Record<string, unknown>;
		};
		expect(exported.profile).toMatchObject({ builtInBuilds: true });
		expect((await careerService.profile(userId)).builtInBuilds).toBe(false);
		const settings = await service.run(userId, {
			area: "settings",
			ids: {},
			preferences: null,
			aiLimits: null,
			resumeRules: null,
			profile: exported.profile,
		});
		expect(settings.added).toMatchObject({ profile: 1 });
		expect((await careerService.profile(userId)).builtInBuilds).toBe(true);
	});

	it("carries the AI search's dealbreakers and lowest score through export and import", async () => {
		const { careerService } = await import("../career/service");
		const { dealbreakersSchema } = await import("@reactive-resume/schema/role-search");
		const saved = {
			dealbreakers: {
				employment: ["full-time" as const],
				seniority: ["senior" as const, "staff" as const],
				noRoundTheClockOnCall: true,
				maxTravelPercent: 10,
				skipHiringSystems: ["iCIMS"],
				skipClearanceRequired: true,
			},
			minRoleScore: 65,
		};
		expect(await careerService.profile(userId)).toMatchObject({
			dealbreakers: dealbreakersSchema.parse({}),
			minRoleScore: 80,
		});
		await careerService.saveProfile(otherId, saved);
		const exported = JSON.parse(JSON.stringify(await careerService.exportData(otherId))) as {
			profile: Record<string, unknown>;
		};
		expect(exported.profile).toMatchObject(saved);
		const settings = await service.run(userId, {
			area: "settings",
			ids: {},
			preferences: null,
			aiLimits: null,
			resumeRules: null,
			profile: exported.profile,
		});
		expect(settings.added).toMatchObject({ profile: 1 });
		expect(await careerService.profile(userId)).toMatchObject(saved);
	});
});
