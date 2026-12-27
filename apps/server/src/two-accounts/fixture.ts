import type { startAiStandIn } from "./harness";
import type { RouterClient } from "@orpc/server";
import type { CoverLetterStyle } from "@reactive-resume/schema/cover-letter/data";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { createHash, createHmac } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import { hash } from "bcryptjs";
import { eq } from "drizzle-orm";
import { getStorageService } from "@reactive-resume/api/features/storage";
import { auth } from "@reactive-resume/auth/config";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { env } from "@reactive-resume/env/server";
import { MCP_ROUTER } from "@reactive-resume/mcp";
import { applicationProfileDataSchema } from "@reactive-resume/schema/application-profile";
import {
	APPLICATION_VIEWS_MAX,
	DEFAULT_APPLICATION_VIEW_FILTERS,
	DEFAULT_APPLICATION_VIEW_LAYOUT,
} from "@reactive-resume/schema/applications/views";
import { boardApiHost } from "@reactive-resume/schema/boards";
import { careerProfileDataSchema, EMPTY_WORKSPACE, offerTermsSchema } from "@reactive-resume/schema/career";
import { directoryKey } from "@reactive-resume/schema/directory";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { roleTermsSchema } from "@reactive-resume/schema/role-search";

/**
 * Two accounts holding the same things, one of everything the app stores: `alice`, whose data the test guards, and
 * `bob`, who tries to reach it. Every ID and every text of an account names it, so one pattern finds anything of
 * Alice's in an answer or a row.
 */
export type Who = "alice" | "bob";
export type Client = RouterClient<typeof MCP_ROUTER>;

const start = new Date(Math.floor(Date.now() / 1000) * 1000);
/** A moment some days from the test's start; both accounts share them, so an expected version fits either's row. */
export const day = (offset: number) => new Date(start.getTime() + offset * 86_400_000);
export const UPDATED = day(-10);

const uuidStart: Record<Who, string> = { alice: "a11ce000", bob: "b0b00000" };
/** Anything of Alice's: her marker text, IDs, address, username and file paths. */
export const ALICE = /alice|a11ce000/i;

/**
 * The ID both accounts' rows use for a name in the table: `bob-resume`, a lane, or one of the UUIDs a request picks.
 * `text:Employer` is a name the rows hold, for calls that look something up by it. `new:copy` is what Alice's row holds
 * (here the address of a resume) for Alice, and one that no row has for Bob, for calls that refuse what the caller has.
 */
export function idOf(who: Who, name: string): string {
	if (name.startsWith("new:")) {
		const taken = name.slice(4);
		if (who === "alice") return idOf(who, taken);
		return taken.startsWith("url:") ? idOf(who, "url:new") : `bob-new-${taken}`;
	}
	if (name === "user") return who;
	if (name.startsWith("url:")) return `https://jobs.example.test/${who}-${name.slice(4)}`;
	if (name === "domain") return `${who}.example.test`;
	if (name.startsWith("lane:")) return `application-lane:${who}:${name.slice(5)}`;
	if (name.startsWith("uuid:")) return `${uuidStart[who]}-0000-4000-8000-00000000000${name.slice(5)}`;
	if (name.startsWith("text:")) return marker(who, name.slice(5));
	if (name.startsWith("file:")) return `uploads/${who}/${name.slice(5)}`;
	return `${who}-${name}`;
}

/** The text only one account holds. */
const marker = (who: Who, text = "") => `${who}mark ${text}`.trim();

export const PASSWORD = "correct horse battery";
const FILE_UUID = "11111111-1111-4111-8111-111111111111";
export const PDF_FILE = `file:pictures/${FILE_UUID}.pdf`;
export const PICTURE_FILE = `file:pictures/${FILE_UUID}.jpeg`;
export const ATTACHMENT_FILE = "file:agent/thread/attachment";

export function resumeData(who: Who, text = "resume"): ResumeData {
	const data = structuredClone(defaultResumeData);
	// The fonts every PDF reader has, so rendering downloads none.
	data.metadata.typography.body.fontFamily = "Helvetica";
	data.metadata.typography.heading.fontFamily = "Helvetica";
	data.basics.name = marker(who, "Example");
	data.basics.headline = marker(who, text);
	data.basics.email = `${who}@example.test`;
	data.basics.phone = "+1 555 0100";
	data.summary.content = `<p>${marker(who, text)} summary with 12 results.</p>`;
	data.sections.experience.items = [
		{
			id: "experience-1",
			hidden: false,
			company: marker(who, "Employer"),
			position: "Engineer",
			location: "",
			period: "2020 - 2024",
			website: { url: "", label: "", inlineLink: false },
			description: `<ul><li>${marker(who, text)} built the pipeline.</li></ul>`,
			roles: [],
		},
	];
	return data;
}

function letterStyle(who: Who): CoverLetterStyle {
	const { basics, picture, metadata } = resumeData(who, "letter");
	const { notes: _notes, layout: _layout, ...style } = metadata;
	return { basics, picture, metadata: style, sectionId: "section", itemId: "item" };
}

/** Numbers name nobody, so each account has its own. */
export const VISITS = { alice: { views: 7341, downloads: 7342 }, bob: { views: 21, downloads: 13 } };
export const COACH_FACTS = { alice: 41, bob: 42 };
/** What each AI request cost, in millionths of a dollar. */
const SPENT = { alice: 2_000_000, bob: 1_000_000 };
export const WEB_TESTED = { alice: day(-9), bob: day(-8) };

export type Account = {
	who: Who;
	user: typeof tables.user.$inferSelect;
	/** Signs a browser request in. */
	cookie: string;
	/** A full API key. */
	apiKey: string;
	feedbackToken: string;
	/** Values only the account's owner may see, beside its marker. */
	secrets: string[];
};

/** Calls the API as the account's owner signed in on the web, or as nobody. */
export function clientOf(
	account: Account | null,
	resHeaders = new Headers(),
	headers: Record<string, string> = {},
): Client {
	return createRouterClient(MCP_ROUTER, {
		context: {
			locale: "en-US" as const,
			reqHeaders: new Headers(account ? { ...headers, cookie: account.cookie } : headers),
			resHeaders,
			trustedClient: account?.who ?? "nobody",
		},
	});
}

async function signIn(userId: string) {
	const context = await auth.$context;
	const session = await context.internalAdapter.createSession(userId);
	const signature = createHmac("sha256", env.AUTH_SECRET).update(session.token).digest("base64");
	return {
		token: session.token,
		cookie: `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`,
	};
}

/** The one posting on the board that no account owns. Only Bob looks for it. */
const POSTING = "https://boards.example.test/1";

/** Boards and OAuth servers no account owns. */
export async function seedShared() {
	await db.insert(tables.jobBoard).values({
		id: "board",
		ats: "greenhouse",
		slug: "example",
		host: boardApiHost({ ats: "greenhouse", region: "us" }),
		name: "Example",
		// Read just now, so watching it reaches no board.
		checkedAt: new Date(),
		fetchedAt: new Date(),
	});
	await db.insert(tables.jobBoardPosting).values({
		id: "posting",
		boardId: "board",
		externalId: "1",
		title: "Engineer",
		url: POSTING,
		detailFetchedAt: new Date(),
	});
}

/**
 * What Alice alone has: rows with Bob's own names, links and texts, and as much of everything as one account may keep. A
 * call of Bob's that looks a name up or counts rows without asking whose they are finds these.
 */
async function seedNamesakes(owned: { userId: string; createdAt: Date; updatedAt: Date }) {
	const id = (name: string) => idOf("alice", name);
	const his = (value: string) => marker("bob", value);
	const many = <T>(count: number, make: (index: number) => T) =>
		Array.from({ length: count }, (_, index) => make(index));

	const company = { name: his("New employer"), normalizedKey: directoryKey(his("New employer")) };
	await db.insert(tables.company).values({ ...owned, ...company, id: id("company-namesake") });
	await db.insert(tables.contact).values({
		...owned,
		id: id("contact-namesake"),
		companyId: id("company-namesake"),
		name: his("Contact"),
		firstName: his("Contact"),
		normalizedKey: directoryKey(his("Contact")),
	});
	await db.insert(tables.application).values({
		...owned,
		id: id("app-namesake"),
		company: his("Closed employer"),
		role: his("Engineer"),
		status: "closed",
		closedReason: "no-response",
		sourceUrl: "https://jobs.example.test/bob-role",
	});
	await db.insert(tables.careerFact).values({
		...owned,
		id: id("fact-namesake"),
		text: his("fact built 12 pipelines"),
		group: his("group"),
		category: "accomplishment",
		source: { kind: "manual", id: "", quote: his("quote") },
		sourceKey: id("fact-namesake"),
	});
	await db.insert(tables.careerFact).values({
		...owned,
		id: id("fact-namesake-closed"),
		text: his("closed fact built 12 pipelines"),
		group: his("closed group"),
		category: "accomplishment",
		status: "forgotten",
		source: { kind: "manual", id: "", quote: his("quote") },
		sourceKey: id("fact-namesake-closed"),
	});
	await db.insert(tables.careerFactGroup).values({ ...owned, group: his("group"), status: "excluded", private: true });
	await db.insert(tables.careerOpportunity).values({
		...owned,
		id: id("opportunity-namesake"),
		url: POSTING,
		role: "Engineer",
		company: company.name,
		snippet: his("snippet"),
		dismissedAt: UPDATED,
	});

	// The next free names and addresses of copies of his documents.
	const named = (name: string, slug: string) => ({
		...owned,
		id: id(`resume-${slug}`),
		name: his(name),
		slug,
		tags: [],
		data: defaultResumeData,
	});
	await db.insert(tables.resume).values([named("resume 2", "shared-2"), named("Example", "example-name")]);
	await db.insert(tables.resumeSlugRedirect).values({
		id: id("redirect-namesake"),
		slug: "private-2",
		resumeId: id("resume-shared-2"),
		userId: "alice",
		expiresAt: day(30),
	});
	await db.insert(tables.coverLetter).values({
		...owned,
		id: id("letter-namesake"),
		name: his("letter 2"),
		content: "",
		recipient: "",
		style: letterStyle("alice"),
	});

	const schedule = { ...owned, enabled: false, nextRunAt: day(10) };
	await db.insert(tables.careerSchedule).values([
		// Bob has none yet, and an account may have one.
		{ ...schedule, id: id("schedule-search"), kind: "role-search", aiProviderId: id("provider") },
		...many(100, (index) => ({ ...schedule, id: id(`schedule-${index}`), kind: "boards" })),
	]);
	await db.insert(tables.applicationView).values(
		many(APPLICATION_VIEWS_MAX, (index) => ({
			...owned,
			id: id(`view-of-many-${index}`),
			name: index ? his(`view ${index}`) : his("view"),
			filters: DEFAULT_APPLICATION_VIEW_FILTERS,
			layout: DEFAULT_APPLICATION_VIEW_LAYOUT,
			position: index + 2,
		})),
	);
	await db.insert(tables.feedbackLink).values(
		// As many as may be open.
		many(50, (index) => ({
			id: id(`feedback-${index}`),
			userId: "alice",
			resumeId: id("resume"),
			label: his("coach"),
			snapshot: defaultResumeData,
			resumeName: his("resume"),
			createdAt: owned.createdAt,
		})),
	);
	await db.insert(tables.agentAttachment).values({
		id: id("attachment-large"),
		userId: "alice",
		threadId: id("thread"),
		storageKey: id("file:agent/thread/large"),
		filename: "large.txt",
		mediaType: "text/plain",
		size: 2_000_000_000,
		createdAt: owned.createdAt,
	});
}

/** One of everything for one account. `providerUrl` is the stand-in for its AI provider. */
export async function seed(who: Who, ai: Awaited<ReturnType<typeof startAiStandIn>>): Promise<Account> {
	const id = (name: string) => idOf(who, name);
	const text = (value: string) => marker(who, value);
	// Alice's rows are the newer ones, so a call that takes the newest of all accounts finds hers.
	const CREATED = day(who === "alice" ? -19 : -20);
	const owned = { userId: who, createdAt: CREATED, updatedAt: UPDATED };
	const url = (key: string) => `/api/${id(key)}`;

	const [user] = await db
		.insert(tables.user)
		.values({
			id: who,
			name: text("Example"),
			email: `${who}@example.test`,
			emailVerified: true,
			username: who,
			displayUsername: who,
			image: url(PICTURE_FILE),
			timezone: who === "bob" ? "UTC" : "Asia/Tokyo",
			createdAt: CREATED,
			updatedAt: UPDATED,
		})
		.returning();
	if (!user) throw new Error("No user");

	const session = await signIn(who);
	await db
		.update(tables.session)
		.set({ userAgent: text("browser") })
		.where(eq(tables.session.token, session.token));
	await db.insert(tables.session).values({
		id: id("session"),
		token: id("session-token"),
		userId: who,
		expiresAt: day(30),
		createdAt: CREATED,
		updatedAt: UPDATED,
	});
	await db.insert(tables.account).values([
		{
			id: id("account"),
			accountId: id("github"),
			providerId: "github",
			userId: who,
			accessToken: text("access token"),
			refreshToken: text("refresh token"),
			idToken: text("id token"),
			createdAt: CREATED,
			updatedAt: UPDATED,
		},
		{
			id: id("credential"),
			accountId: who,
			providerId: "credential",
			userId: who,
			password: await hash(`${who} password`, 4),
			createdAt: CREATED,
			updatedAt: UPDATED,
		},
	]);
	await db.insert(tables.twoFactor).values({
		id: id("two-factor"),
		userId: who,
		secret: text("secret"),
		backupCodes: text("backup codes"),
		verified: true,
		createdAt: CREATED,
		updatedAt: UPDATED,
	});
	await db.insert(tables.passkey).values({
		id: id("passkey"),
		userId: who,
		name: text("passkey"),
		publicKey: text("public key"),
		credentialID: id("credential-id"),
		counter: 1,
		deviceType: "singleDevice",
		transports: "internal",
		createdAt: CREATED,
		updatedAt: UPDATED,
	});
	await db.insert(tables.oauthClient).values({
		id: id("oauth-client"),
		clientId: id("client"),
		clientSecret: text("client secret"),
		name: text("client"),
		userId: who,
		redirectUris: ["https://client.example.test/callback"],
		createdAt: CREATED,
		updatedAt: UPDATED,
	});
	await db.insert(tables.oauthConsent).values({
		id: id("consent"),
		clientId: id("client"),
		userId: who,
		scopes: ["openid", "offline_access"],
		createdAt: CREATED,
		updatedAt: UPDATED,
	});
	await db.insert(tables.oauthRefreshToken).values({
		id: id("refresh-token"),
		token: id("refresh"),
		clientId: id("client"),
		userId: who,
		scopes: ["openid"],
		expiresAt: day(30),
		createdAt: CREATED,
	});
	await db.insert(tables.oauthAccessToken).values({
		id: id("access-token"),
		token: id("access"),
		clientId: id("client"),
		userId: who,
		refreshId: id("refresh-token"),
		scopes: ["openid"],
		expiresAt: day(30),
		createdAt: CREATED,
	});
	const apiKey = await auth.api.createApiKey({ body: { userId: who, name: text("key") } });
	await db
		.update(tables.apikey)
		.set({ id: id("api-key"), rateLimitEnabled: false })
		.where(eq(tables.apikey.id, apiKey.id));

	// The app encrypts these keys, so it saves them; the rows then take the fixture's IDs.
	const client = clientOf({ who, user, cookie: session.cookie, apiKey: apiKey.key, feedbackToken: "", secrets: [] });
	for (const name of ["provider", "provider-2"]) {
		const provider = await client.aiProviders.create({
			label: text(name),
			provider: "openai-compatible",
			model: `${who}mark-model`,
			baseURL: `${ai.url}/${who}/v1`,
			apiKey: `${who}mark-provider-key`,
		});
		await db
			.update(tables.aiProvider)
			.set({
				id: id(name),
				enabled: true,
				testStatus: "success",
				isDefault: name === "provider",
				contextTokens: 200_000,
				lastTestedAt: UPDATED,
				createdAt: CREATED,
				updatedAt: UPDATED,
			})
			.where(eq(tables.aiProvider.id, provider.id));
	}
	await client.webAccess.save({ provider: "tavily", apiKey: `${who}mark-web-key` });
	await db
		.update(tables.webAccessCredential)
		.set({ lastTestedAt: WEB_TESTED[who] })
		.where(eq(tables.webAccessCredential.userId, who));

	await db.insert(tables.company).values([
		{ ...owned, id: id("company"), name: text("Employer"), normalizedKey: directoryKey(text("Employer")) },
		{
			...owned,
			id: id("company-2"),
			name: text("Second employer"),
			normalizedKey: directoryKey(text("Second employer")),
		},
	]);
	await db.insert(tables.contact).values([
		{
			...owned,
			id: id("contact"),
			companyId: id("company"),
			name: text("Contact"),
			firstName: text("Contact"),
			normalizedKey: directoryKey(text("Contact")),
			emails: [`${who}-contact@example.test`],
			notes: text("contact notes"),
		},
		{
			...owned,
			id: id("contact-2"),
			// No jobs page is saved for this company, so the app suggests looking for one.
			companyId: id("company-2"),
			name: text("Second"),
			firstName: text("Second"),
			normalizedKey: directoryKey(text("Second")),
		},
	]);
	await db.insert(tables.contactNote).values({
		id: id("contact-note"),
		userId: who,
		contactId: id("contact"),
		text: text("note"),
		at: UPDATED,
	});
	await db.insert(tables.contactEmployment).values({
		id: id("employment"),
		userId: who,
		contactId: id("contact"),
		companyId: id("company-2"),
		companyName: text("Second employer"),
		position: text("position"),
		startedOn: "2020-01",
	});
	await db.insert(tables.companyBoard).values({
		id: id("company-board"),
		userId: who,
		companyId: id("company"),
		boardId: "board",
		source: "link",
	});

	await db.insert(tables.applicationLane).values({
		id: id("lane"),
		userId: who,
		category: "applied",
		label: text("lane"),
		color: "#578BC7",
		position: 6,
	});
	const [application] = [
		{
			...owned,
			company: text("Employer"),
			role: text("Engineer"),
			location: text("Office"),
			jobDescription:
				`${text("posting")}: build pipelines in TypeScript for our platform team, with PostgreSQL. `.repeat(6),
			notes: text("notes"),
			tags: [text("tag")],
			requirements: [text("requirement")],
			sourceUrl: `https://jobs.example.test/${who}`,
		},
	];
	const stage = (stage: "saved" | "applied" | "interview" | "offer", at: Date, name: string = stage) => ({
		type: "stage" as const,
		id: `stage-${name}`,
		at,
		stage,
	});
	// Activity is JSON, so its dates are saved as text.
	const activity = (...entries: object[]) => JSON.parse(JSON.stringify(entries)) as never;
	await db.insert(tables.application).values([
		{
			...application,
			id: id("app"),
			companyId: id("company"),
			status: "interview",
			appliedAt: day(-15),
			submittedAt: day(-15),
			resumeFileUrl: url(PDF_FILE),
			resumeFileName: `${text("resume")}.pdf`,
			coverLetterUrl: url("file:pictures/22222222-2222-4222-8222-222222222222.pdf"),
			coverLetterName: `${text("letter")}.pdf`,
			postingFileUrl: url("file:pictures/33333333-3333-4333-8333-333333333333.pdf"),
			postingFileName: `${text("posting")}.pdf`,
			contacts: [
				{ contactId: id("contact"), name: text("Contact"), role: "Recruiter", type: "", email: "", phone: "" },
			],
			activity: activity(
				stage("applied", day(-15)),
				stage("interview", day(-12)),
				{ type: "note", id: "note", at: day(-11), text: text("note") },
				{
					type: "interview",
					id: "interview",
					at: day(5),
					kind: "technical",
					durationMinutes: 60,
					location: text("room"),
					notes: text("interview notes"),
					participants: [{ contactId: id("contact"), name: text("Contact"), role: "" }],
					audience: "practitioner",
					timezone: "UTC",
				},
			),
			targetingNotes: text("targeting"),
			targetingQuestions: [
				{
					id: "question",
					topic: text("topic"),
					question: text("question"),
					proposedFact: text("proposed"),
					boundary: "",
					factGroup: null,
					status: "open",
					answer: null,
					factId: null,
					answeredAt: null,
					answeredOn: null,
				},
			],
		},
		{
			...application,
			id: id("app-saved"),
			sourceUrl: id("url:app-saved"),
			activity: activity(stage("saved", CREATED)),
		},
		{
			...application,
			id: id("app-spare"),
			sourceUrl: id("url:app-spare"),
			activity: activity(stage("saved", CREATED)),
		},
		{
			...application,
			id: id("app-applied"),
			sourceUrl: id("url:app-applied"),
			company: text("Silent employer"),
			status: "applied",
			laneId: id("lane"),
			appliedAt: day(-15),
			activity: activity(stage("applied", day(-15))),
		},
		{
			...application,
			id: id("app-closed"),
			sourceUrl: id("url:app-closed"),
			company: text("Closed employer"),
			status: "closed",
			closedReason: "no-response",
			activity: activity(stage("applied", day(-15))),
		},
		{
			...application,
			id: id("app-paused"),
			sourceUrl: id("url:app-paused"),
			targetingBuildStatus: "building",
		},
		{
			...application,
			id: id("app-failed"),
			sourceUrl: id("url:app-failed"),
			targetingBuildStatus: "failed",
		},
		{
			...application,
			id: id("app-trashed"),
			sourceUrl: id("url:app-trashed"),
			trashedAt: day(-1),
		},
	]);
	await db.insert(tables.applicationProfile).values({
		userId: who,
		data: applicationProfileDataSchema.parse({ givenName: text("Example"), email: `${who}@example.test` }),
		reviewedAt: UPDATED,
		revision: who === "bob" ? "profile-revision" : "another-revision",
	});
	await db.insert(tables.applicationView).values([
		{
			...owned,
			id: id("view"),
			name: text("view"),
			filters: DEFAULT_APPLICATION_VIEW_FILTERS,
			layout: DEFAULT_APPLICATION_VIEW_LAYOUT,
			isDefault: true,
		},
		{
			...owned,
			id: id("view-2"),
			name: text("second view"),
			filters: DEFAULT_APPLICATION_VIEW_FILTERS,
			layout: DEFAULT_APPLICATION_VIEW_LAYOUT,
			position: 1,
		},
	]);

	const resume = (name: string, more: Partial<typeof tables.resume.$inferInsert> = {}) => ({
		...owned,
		id: id(name),
		name: text(name),
		slug: name.replace(":", "-"),
		tags: [text("tag")],
		data: resumeData(who, name),
		editedAt: UPDATED,
		...more,
	});
	const password = await hash(PASSWORD, 4);
	await db.insert(tables.resume).values([
		resume("resume"),
		resume("resume-2", { data: resumeData(who, "resume") }),
		resume("copy", { applicationId: id("app"), slug: id("copy") }),
		resume("shared", { isPublic: true, isPrimary: true, showInSearchEngines: true, allowWordDownload: true }),
		resume("listed", { isPublic: true, showInSearchEngines: true }),
		// One thing alone hides each of these from visitors, so no other check can stand in for it.
		resume("private", { allowWordDownload: true }),
		resume("private-locked", { allowWordDownload: true, password }),
		resume("protected", { isPublic: true, allowWordDownload: true, password }),
		resume("trashed", { isPublic: true, allowWordDownload: true, trashedAt: day(-1) }),
		resume("trashed-locked", { isPublic: true, allowWordDownload: true, trashedAt: day(-1), password }),
		resume("expired", { isPublic: true, trashedAt: day(-40) }),
		resume("archived", { isPublic: true, allowWordDownload: true, archivedAt: day(-1) }),
		resume("archived-locked", { isPublic: true, allowWordDownload: true, archivedAt: day(-1), password }),
		// Requests that pick the new record's ID check these rows first.
		resume("uuid:1", { applicationId: id("app") }),
	]);
	await db.insert(tables.createRequest).values({
		id: id("uuid:1"),
		userId: who,
		fingerprint: text("fingerprint"),
		applicationId: id("app"),
		createdAt: CREATED,
	});
	await db.insert(tables.resumeVersion).values([
		{
			id: id("resume-version"),
			resumeId: id("resume"),
			userId: who,
			data: resumeData(who, "resume version"),
			kind: "named",
			name: text("version"),
			createdAt: CREATED,
		},
		{
			id: id("sent-version"),
			resumeId: id("copy"),
			userId: who,
			data: resumeData(who, "sent version"),
			kind: "sent",
			name: text("sent"),
			createdAt: CREATED,
		},
	]);
	await db.insert(tables.resumeStatistics).values({
		id: id("statistics"),
		resumeId: id("resume"),
		...VISITS[who],
		createdAt: CREATED,
		updatedAt: UPDATED,
	});
	await db.insert(tables.resumeStatisticsDaily).values({
		id: id("statistics-daily"),
		resumeId: id("resume"),
		date: UPDATED.toISOString().slice(0, 10),
		...VISITS[who],
		createdAt: CREATED,
		updatedAt: UPDATED,
	});
	await db.insert(tables.resumeSlugRedirect).values({
		id: id("redirect"),
		slug: "old-shared",
		resumeId: id("shared"),
		userId: who,
		expiresAt: day(30),
	});
	await db.insert(tables.resumeWritingReview).values({
		resumeId: id("resume"),
		userId: who,
		inputText: text("review input"),
		passages: [{ id: "p1", where: "Summary", text: text("passage") }],
		review: { note: text("review") },
		requestedAt: UPDATED,
		reviewedAt: UPDATED,
	});
	await db.insert(tables.feedbackLink).values({
		id: id("feedback"),
		userId: who,
		resumeId: id("resume"),
		label: text("coach"),
		snapshot: resumeData(who, "feedback"),
		resumeName: text("resume"),
		applicationIds: [id("app")],
		createdAt: CREATED,
	});
	await db.insert(tables.feedbackComment).values({
		id: id("comment"),
		linkId: id("feedback"),
		userId: who,
		authorName: text("Coach"),
		body: text("comment"),
		createdAt: CREATED,
	});
	await db.insert(tables.feedbackEvent).values({
		id: id("feedback-event"),
		linkId: id("feedback"),
		userId: who,
		type: "viewed",
		createdAt: CREATED,
	});

	const letter = (name: string, more: Partial<typeof tables.coverLetter.$inferInsert> = {}) => ({
		...owned,
		id: id(name),
		name: text(name),
		content: `<p>${text(name)} says hello to the team.</p>`,
		recipient: `<p>${text("recipient")}</p>`,
		style: letterStyle(who),
		tags: [text("tag")],
		editedAt: UPDATED,
		...more,
	});
	await db
		.insert(tables.coverLetter)
		.values([
			letter("letter", { sourceApplicationId: id("app"), sourceResumeId: id("resume") }),
			letter("letter-2"),
			letter("letter-trashed", { trashedAt: day(-1) }),
			letter("letter-expired", { trashedAt: day(-40) }),
			letter("letter-archived", { archivedAt: day(-1) }),
		]);
	await db.insert(tables.coverLetterVersion).values({
		id: id("letter-version"),
		coverLetterId: id("letter"),
		userId: who,
		data: {
			name: text("letter version"),
			recipient: "",
			content: `<p>${text("letter version")}</p>`,
			greeting: null,
			signOff: null,
			style: letterStyle(who),
			layout: "freeform",
			recipientName: "",
			recipientCompany: "",
			letterDate: null,
		} as never,
		kind: "named",
		name: text("letter version"),
		createdAt: CREATED,
	});
	await db
		.update(tables.application)
		.set({
			resumeId: id("copy"),
			coverLetterId: id("letter"),
			sentResumeVersionId: id("sent-version"),
			sentCoverLetterVersionId: id("letter-version"),
			updatedAt: UPDATED,
		})
		.where(eq(tables.application.id, id("app")));
	await db
		.update(tables.application)
		.set({ resumeId: id("resume-2"), updatedAt: UPDATED })
		.where(eq(tables.application.id, id("app-spare")));

	await db.insert(tables.careerProfile).values({
		userId: who,
		data: careerProfileDataSchema.parse({
			targetRoles: [text("Engineer"), ...(who === "bob" ? ["Engineer"] : [])],
			priorities: text("priorities"),
			builtInBuilds: who === "alice",
		}),
		aiLimits: { coachFacts: COACH_FACTS[who] },
		resumeRules: resumeRulesSchema.parse({ notes: [text("rule")], baseResumeId: id("resume") }),
		updatedAt: UPDATED,
	});
	const fact = (name: string, more: Partial<typeof tables.careerFact.$inferInsert> = {}) => ({
		...owned,
		id: id(name),
		text: text(`${name} built 12 pipelines`),
		category: "accomplishment",
		source: { kind: "manual" as const, id: "", quote: text("quote") },
		sourceKey: id(name),
		...more,
	});
	await db.insert(tables.careerFact).values([
		fact("fact", { group: text("group") }),
		fact("fact-2"),
		fact("fact-app", { applicationId: id("app") }),
		fact("fact-forgotten", { status: "forgotten" }),
		// The same words twice, which cleaning up makes one fact.
		fact("fact-twice", { text: text("wrote 5 guides") }),
		fact("fact-twice-app", { text: text("wrote 5 guides"), applicationId: id("app") }),
	]);
	await db.insert(tables.careerFactGroup).values([
		{ ...owned, group: text("group"), status: "active" },
		{ ...owned, group: text("group/part"), status: "active" },
		// What it says holds for every fact put into it.
		{ ...owned, group: text("closed group"), status: "excluded", private: true },
	]);
	await db.insert(tables.careerFactOverride).values({
		id: id("override"),
		userId: who,
		applicationId: id("app"),
		factId: id("fact-2"),
		mode: "exclude",
		createdAt: CREATED,
	});
	await db.insert(tables.careerStory).values({
		...owned,
		id: id("story"),
		data: {
			applicationId: null,
			title: text("story"),
			situation: text("situation"),
			task: text("task"),
			action: text("action"),
			result: text("result"),
			reflection: "",
			factIds: [id("fact")],
			tags: [],
		},
	});
	await db.insert(tables.careerReview).values({
		userId: who,
		data: {
			at: UPDATED.toISOString(),
			connection: text("connection"),
			reviewed: 2,
			total: 2,
			cleaned: 0,
			findings: [
				{
					id: "finding",
					kind: "unsupported",
					factIds: [id("fact")],
					note: text("finding"),
					keep: null,
					resolved: null,
				},
			],
		},
		updatedAt: UPDATED,
	});
	const terms = offerTermsSchema.parse({
		currency: "USD",
		period: "year",
		base: 100,
		variable: null,
		other: text("offer"),
	});
	const item = (name: string, data: object, more: Partial<typeof tables.careerArtifact.$inferInsert> = {}) => ({
		...owned,
		id: id(name),
		applicationId: id("app"),
		title: text(name),
		data: data as never,
		evidence: { factIds: [id("fact")], storyIds: [id("story")] },
		inputVersion: "1",
		...more,
	});
	const reply = (applied: object) => ({
		kind: "reply",
		message: text("employer message"),
		title: text("reply"),
		asks: [],
		unconfirmed: [],
		reply: text("reply"),
		changes: [{ type: "follow-up", at: null, note: text("next step") }],
		offer: null,
		applied,
	});
	const fields = {
		status: "interview",
		laneId: id("lane:interview"),
		closedReason: null,
		followUpAt: null,
		followUpNote: null,
		followUpDateOnly: false,
	};
	const applied = reply({
		at: UPDATED.toISOString(),
		changes: [0],
		undo: { before: fields, after: fields, offerId: null },
	});
	// The loose rows belong to no application, so only their owner protects them.
	const loose = { applicationId: null };
	await db.insert(tables.careerArtifact).values([
		item("offer", { kind: "offer", ...terms, origin: "manual" }),
		item("offer-loose", { kind: "offer", ...terms, origin: "manual" }, loose),
		item("reply-loose", applied, loose),
		item("reply-applied", applied),
		item("outreach", {
			kind: "outreach",
			contactId: id("contact"),
			name: text("Contact"),
			intent: "team",
			linkedin: text("message"),
			email: null,
			sent: null,
		}),
		item("fit", {
			kind: "fit",
			headline: text("fit"),
			summary: text("fit"),
			requirements: [],
			checks: [],
			ask: null,
		}),
	]);
	await db.insert(tables.careerWorkspace).values({
		applicationId: id("app"),
		userId: who,
		data: {
			...EMPTY_WORKSPACE,
			answers: [{ id: "answer", question: text("question"), answer: text("answer"), factIds: [id("fact")] }],
			evidence: { requirement: id("fact") },
			message: text("message"),
		},
		updatedAt: UPDATED,
	});
	const answer = (name: string, more: Partial<typeof tables.careerAnswer.$inferInsert> = {}) => ({
		...owned,
		id: id(name),
		question: text("question"),
		answer: text("answer"),
		source: "manual" as const,
		scope: "reusable" as const,
		employer: "",
		applicationId: id("app"),
		sourceApplicationId: id("app"),
		factIds: [],
		storyIds: [],
		evidence: [],
		reviewedAt: UPDATED,
		duplicateKey: id(name),
		...more,
	});
	await db
		.insert(tables.careerAnswer)
		.values([answer("answer"), answer("answer-loose", { ...loose, sourceApplicationId: null })]);
	await db.insert(tables.careerTranscript).values({
		...owned,
		id: id("transcript"),
		applicationId: id("app"),
		original: text("spoken"),
		edited: text("spoken"),
		model: "stand-in",
	});
	await db.insert(tables.careerSchedule).values([
		{
			...owned,
			id: id("schedule"),
			kind: "discovery",
			query: text("query"),
			nextRunAt: day(10),
			aiProviderId: id("provider"),
		},
		{
			...owned,
			id: id("schedule-prepare"),
			applicationId: id("app"),
			interviewId: "interview",
			kind: "prepare",
			lead: "24h",
			nextRunAt: day(4),
			aiProviderId: id("provider"),
		},
		{ ...owned, id: id("schedule-boards"), kind: "boards", nextRunAt: day(10), enabled: true, intervalDays: 1 },
	]);
	await db.insert(tables.careerJob).values({
		...owned,
		id: id("job"),
		scheduleId: id("schedule"),
		dueAt: UPDATED,
		status: "failed",
		error: text("job error"),
	});
	await db.insert(tables.careerNotification).values(
		[id("app"), null].map((applicationId) => ({
			...owned,
			id: id(applicationId ? "notification" : "notification-loose"),
			applicationId,
			key: id(applicationId ? "notification" : "notification-loose"),
			notice: { type: "briefing" as const, company: text("Employer"), role: text("Engineer") },
		})),
	);
	await db.insert(tables.careerOpportunity).values([
		{
			...owned,
			id: id("opportunity"),
			url: `https://jobs.example.test/${who}-role`,
			role: text("role"),
			company: text("New employer"),
			snippet: text("snippet"),
			description: text("description"),
			companyId: id("company"),
			postingId: "posting",
		},
		{
			...owned,
			id: id("opportunity-left-out"),
			url: `https://jobs.example.test/${who}-left-out`,
			role: text("left out"),
			company: text("New employer"),
			snippet: text("snippet"),
			assessment: {
				status: "scored",
				terms: roleTermsSchema.parse(
					Object.fromEntries(Object.keys(roleTermsSchema.shape).map((term) => [term, null])),
				),
				openChecked: true,
				foundBySearch: true,
				termsModel: "stand-in",
				score: 10,
				note: text("score"),
				strengths: [{ text: text("strength"), factIds: [id("fact")] }],
				gaps: [text("gap")],
				scoreModel: "stand-in",
				scoredAt: UPDATED.toISOString(),
				textHash: createHash("sha256").update("").digest("hex"),
				tries: 0,
				at: UPDATED.toISOString(),
			} as never,
		},
	]);

	const limit = { kind: "provider-limit" as const, until: day(1).toISOString(), step: "draft" };
	await db.insert(tables.careerRun).values([
		{
			...owned,
			id: id("run-paused"),
			applicationId: id("app-paused"),
			procedure: "resume-package",
			status: "paused",
			pauseReason: limit,
			runAfter: day(1),
			attempts: 1,
			input: { note: text("run input") },
		},
		{
			...owned,
			id: id("run-failed"),
			applicationId: id("app-failed"),
			procedure: "resume-package",
			status: "failed",
			error: text("run error"),
			attempts: 1,
		},
		{ ...owned, id: id("run-search"), procedure: "role-search", status: "failed", attempts: 1 },
	]);
	const writer = { id: id("provider"), label: text("provider"), model: `${who}mark-model` };
	const setup = {
		lineup: { writer, fallbacks: [], reviewers: [{ letter: "A", connection: writer }] },
		firstReviewRound: 1,
	};
	await db.insert(tables.careerRunStep).values([
		{ id: id("step-paused-setup"), runId: id("run-paused"), key: "setup", position: 0, status: "done", output: setup },
		{ id: id("step-failed-setup"), runId: id("run-failed"), key: "setup", position: 0, status: "done", output: setup },
		{
			id: id("step-paused"),
			runId: id("run-paused"),
			key: "draft",
			position: 1,
			pauseReason: limit,
			input: text("step"),
		},
		{
			id: id("step-failed"),
			runId: id("run-failed"),
			key: "draft",
			position: 1,
			status: "failed",
			attempts: 1,
			error: text("step error"),
		},
		{
			id: id("step-search"),
			runId: id("run-search"),
			key: "targets",
			position: 0,
			status: "done",
			output: { note: text("step output") },
		},
	]);
	await db.insert(tables.careerRunReport).values({
		id: id("report"),
		userId: who,
		applicationId: id("app-failed"),
		runId: id("run-failed"),
		text: text("report"),
		remind: false,
		retryAt: null,
	});
	await db.insert(tables.careerBuildReview).values({
		...owned,
		id: id("build-review"),
		runId: id("run-failed"),
		round: 1,
		letter: "A",
		connectionId: id("provider"),
		model: "stand-in",
		independent: true,
		status: "ran",
		answer: text("review answer"),
		fit: 70,
		verdict: "maybe",
		pdfSha256: "0".repeat(64),
	});

	const thread = (name: string, more: Partial<typeof tables.agentThread.$inferInsert> = {}) => ({
		...owned,
		id: id(name),
		title: text(name),
		aiProviderId: id("provider"),
		lastMessageAt: UPDATED,
		...more,
	});
	await db.insert(tables.agentThread).values([
		thread("thread", { workingResumeId: id("resume"), sourceResumeId: id("resume"), editsProposed: 1 }),
		thread("thread-app", { scope: "application", applicationId: id("app") }),
		thread("thread-career", { scope: "career" }),
		// The one every search of the account reports in.
		thread("thread-search", { scope: "career", procedure: "role-search" }),
	]);
	const edits = {
		title: text("edits"),
		skipped: [],
		tailoredFor: null,
		edits: [
			{
				id: "edit",
				target: { sectionId: "summary", field: "content" },
				location: "Summary",
				before: resumeData(who, "resume").summary.content,
				after: `<p>${text("reworded")}</p>`,
				why: text("why"),
				status: "pending",
			},
		],
	};
	await db.insert(tables.agentMessage).values([
		{
			...owned,
			id: id("message-row"),
			threadId: id("thread"),
			role: "user",
			sequence: 1,
			uiMessage: { id: "question", role: "user", parts: [{ type: "text", text: text("question") }] } as never,
		},
		{
			...owned,
			id: id("reply-row"),
			threadId: id("thread"),
			role: "assistant",
			sequence: 2,
			uiMessage: {
				id: id("message"),
				role: "assistant",
				metadata: { contextScope: "[true,false]" },
				parts: [
					{ type: "text", text: text("answer") },
					{ type: "tool-propose_edits", toolCallId: "call", state: "output-available", input: {}, output: edits },
				],
			} as never,
		},
	]);
	await db.insert(tables.agentAttachment).values({
		id: id("attachment"),
		userId: who,
		threadId: id("thread"),
		storageKey: id(ATTACHMENT_FILE),
		filename: `${text("attachment")}.txt`,
		mediaType: "text/plain",
		size: 10,
		createdAt: CREATED,
	});
	await db.insert(tables.agentAction).values({
		...owned,
		id: id("action"),
		threadId: id("thread"),
		messageId: id("reply-row"),
		resumeId: id("resume"),
		kind: "patch",
		title: text("action"),
		operations: [{ op: "replace", path: "/basics/headline", value: text("headline") }],
		snapshotData: resumeData(who, "snapshot"),
		baseUpdatedAt: UPDATED,
		appliedUpdatedAt: UPDATED,
	});
	const request = (operation: string, action: "improve" | "answer") => ({
		id: id(`ai-request-${action}`),
		userId: who,
		operationId: id(operation),
		action,
		providerId: id("provider"),
		label: text("provider"),
		provider: "openai-compatible" as const,
		model: `${who}mark-model`,
		inputTokens: 7343,
		outputTokens: 7344,
		costMicros: SPENT[who],
	});
	await db.insert(tables.aiRequest).values([request("operation", "improve"), request("operation-answer", "answer")]);
	await db.insert(tables.aiContentReport).values({
		id: id("content-report"),
		userId: who,
		source: "assistant",
		reason: "other",
		content: text("reported"),
		note: text("note"),
	});
	await db.insert(tables.customDomain).values({
		userId: who,
		hostname: id("domain"),
		verificationToken: id("verification"),
		verifiedAt: UPDATED,
	});
	await db.insert(tables.releasedUsername).values({ username: id("old-user"), userId: who, releasedAt: day(-1) });
	await db.insert(tables.storageCleanupJob).values({
		id: id("cleanup"),
		ownerId: who,
		storageKey: `uploads/${who}/pdfs/gone`,
		status: "abandoned",
		lastError: text("cleanup"),
		createdAt: CREATED,
		updatedAt: UPDATED,
	});

	// Changed after everything of Bob's, so a "last changed" that forgets the owner reads these.
	if (who === "alice") await seedNamesakes({ ...owned, updatedAt: day(-1) });

	// Applying a reply checks that nothing changed since the app read the employer's message, so the app reads this one.
	const read = await client.career.generate({
		applicationId: id("app"),
		task: { task: "reply", message: text("employer message") },
	});
	await db
		.update(tables.careerArtifact)
		.set({ id: id("reply"), title: text("reply"), createdAt: CREATED, updatedAt: UPDATED })
		.where(eq(tables.careerArtifact.id, read.item?.id ?? ""));

	const storage = getStorageService();
	const files: [string, string, Uint8Array][] = [
		[PDF_FILE, "application/pdf", new TextEncoder().encode(`%PDF-1.4 ${text("resume file")}`)],
		[PICTURE_FILE, "image/jpeg", new TextEncoder().encode(text("picture"))],
		[
			"file:pictures/22222222-2222-4222-8222-222222222222.pdf",
			"application/pdf",
			new TextEncoder().encode(text("letter file")),
		],
		[
			"file:pictures/33333333-3333-4333-8333-333333333333.pdf",
			"application/pdf",
			new TextEncoder().encode(text("posting file")),
		],
		[ATTACHMENT_FILE, "text/plain", new TextEncoder().encode(text("attachment file"))],
	];
	for (const [key, contentType, data] of files) await storage.write({ key: id(key), data, contentType });

	const [link] = (await client.feedback.list({ resumeId: id("resume") })) as { url: string }[];
	const feedbackToken = link?.url.split("/").at(-1) ?? "";
	if (!feedbackToken.includes("~")) throw new Error("The feedback link has no token");
	return {
		who,
		user,
		cookie: session.cookie,
		apiKey: apiKey.key,
		feedbackToken,
		secrets: [session.token, apiKey.key, feedbackToken],
	};
}
