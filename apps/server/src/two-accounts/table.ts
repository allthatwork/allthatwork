import type { Caller, Entry, Ids } from "./entries";
import type { Client } from "./fixture";
import { strToU8, zipSync } from "fflate";
import { open, own, owned } from "./entries";
import { ATTACHMENT_FILE, day, PASSWORD, PDF_FILE, PICTURE_FILE, resumeData, UPDATED } from "./fixture";

const FUTURE = day(7).toISOString();
export const text = "Plain text long enough to be read as an answer.";
export const base64 = (value: string) => Buffer.from(value).toString("base64");
/** The smallest Word file with a line of text. */
const docx = Buffer.from(
	zipSync({
		"[Content_Types].xml": strToU8("<Types/>"),
		"word/document.xml": strToU8(
			`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
		),
	}),
).toString("base64");
const pdf = () => new File([`%PDF-1.4 ${text}`], "file.pdf", { type: "application/pdf" });

// Why an ID that isn't the caller's doesn't fail a call.
export const GONE = "Deleting or marking what the caller doesn't have changes nothing and says nothing.";
const FILTER = "A filter over the caller's own rows, which matches nothing.";
const SKIPPED = "The caller's own rows in the list change; the others are left out.";
const KEPT = "Kept as text in the caller's own row, and looked up among the caller's own rows only.";
const FREE_ID = { why: "The caller picks the new row's ID, and this one is free." };
const PART_OF = (what: string) => `Names a part of the ${what} given beside it.`;
const COMPARED = "Compared with the caller's own row as it was, and never looked up.";
const NOT_MINE = "A new ID the caller doesn't own is left out, and nothing is linked to it.";
const BUILD_MODELS = {
	why: "A build picks its models from the caller's own connections; a name that isn't one of them is passed over.",
	reads: (client: Client) => [client.career.profile(), client.aiProviders.list({}), client.auth.exportData({})],
};

/** A file's address in an archive. */
const OLD_FILE = "uploads/old/pictures/old.jpeg";
/** What an imported row names stays in it as text; undoing and sending look it up among the caller's own rows. */
const FROM_ARCHIVE = {
	why: KEPT,
	reads: (client: Client) => [
		client.auth.exportData({}),
		client.career.facts({ all: true }),
		client.career.resumeRules(),
		(async () => {
			const saved = await client.career.savedItems({ applicationId: "bob-app" });
			const answers = saved.map(({ id, data }) =>
				data.kind === "reply"
					? client.career.undoReply({ id })
					: data.kind === "outreach"
						? client.career.markOutreachSent({ id, channel: "email", text })
						: null,
			);
			return Promise.allSettled(answers);
		})(),
	],
};
const withPicture = (data: ReturnType<typeof resumeData>, url: string) => ({
	...data,
	picture: { ...data.picture, url },
});

const recipientVersion = async ({ client }: Caller) =>
	(await client.aiProviders.list({})).find((provider) => provider.isDefault)?.recipientVersion ?? "";
const letterWords = {
	locale: "en-US",
	greeting: "Dear {name},",
	teamGreeting: "Dear team,",
	hiringTeam: "Hiring team",
	signOff: "Sincerely,",
};
const savedAnswer = (factId = "bob-fact") => ({
	id: "answer",
	question: "bobmark question",
	answer: "bobmark answer",
	factIds: [factId],
});
const offerTerms = { currency: "USD", period: "year", base: 100, variable: null };
/** Where the caller's own rows keep a fact's ID as text, and every call that would look the fact up. */
const factKept = (applicationId: string) => ({
	why: KEPT,
	reads: (client: Client) => [
		client.applications.getById({ id: applicationId }),
		client.career.workspace({ applicationId }),
		client.career.savedItems({ applicationId }),
		client.career.facts({ applicationId }),
		client.auth.exportData({}),
	],
});
const question = (id: Ids) => ({
	id: "new",
	question: "Why?",
	status: "answered",
	answer: "Because.",
	factId: id("fact"),
	answeredOn: { applicationId: id("app-spare"), company: "Example" },
});
/** An application may name any address as its document. */
const ANY_ADDRESS = {
	why: "Kept as an address in the caller's own row. Only files in the caller's own folder are exported or deleted.",
	reads: (client: Client) => [
		(async () => {
			const answers: unknown[] = [await client.auth.exportData({ includeUploads: true })];
			const ids = (await client.applications.list({})).map(({ id }) => id);
			for (const id of ids)
				for (const kind of ["resume", "cover-letter", "posting"] as const)
					answers.push(await client.applications.removeDocument({ id, kind }));
			return answers;
		})(),
	],
};
const IN_QUESTIONS = {
	why: KEPT,
	reads: (client: Client) => [
		client.applications.list({}),
		client.career.facts({ all: true }),
		client.auth.exportData({}),
	],
};
const applicationLinks = (id: Ids) => ({
	companyId: id("company"),
	resumeId: id("resume"),
	coverLetterId: id("letter-2"),
	contacts: [{ contactId: id("contact"), name: "Contact" }],
	resumeFileUrl: `/api/${id(PDF_FILE)}`,
	coverLetterUrl: `/api/${id(PDF_FILE)}`,
	postingFileUrl: `/api/${id(PDF_FILE)}`,
});
/** Names lead to the caller's own company or contact, or to a new one of theirs. */
const BY_NAME = { why: "Anyone may type any name; it is looked up among the caller's own companies and contacts." };
const named = (id: Ids) => ({
	company: id("text:Employer"),
	role: "Role",
	contacts: [{ name: id("text:Contact") }],
});
const buildModels = (id: Ids) => ({
	mode: "manual",
	one: id("provider"),
	writer: id("provider"),
	fallbacks: [id("provider-2")],
	reviewers: [id("provider-2")],
});
/** One input for each of the two document types. */
const eachDocument = (resume: string, letter: string, more: object = {}) =>
	owned([(id) => ({ type: "resume", id: id(resume), ...more }), (id) => ({ type: "letter", id: id(letter), ...more })]);
const manyDocuments = (resume: string, letter: string) =>
	owned(
		(id) => ({
			documents: [
				{ type: "resume", id: id(resume) },
				{ type: "letter", id: id(letter) },
			],
		}),
		{ ignores: { [resume]: SKIPPED, [letter]: SKIPPED } },
	);
export const byId = (name: string, more: object = {}) => owned((id) => ({ id: id(name), ...more }));
/** Deletes one thing, and says nothing when the caller has none with that ID. */
const quietly = (...names: string[]) =>
	owned(
		names.map((name) => (id: Ids) => ({ id: id(name) })),
		{ ignores: Object.fromEntries(names.map((name) => [name, GONE])) },
	);
/** The addresses of Alice's resumes that nobody but her may read. */
const hidden = (more: object = {}) =>
	["resume", "protected", "trashed", "archived"].map((slug) => ({
		input: () => ({ username: "alice", slug, ...more }),
	}));

/**
 * Every procedure of the API and what kind it is. A procedure missing here fails the test: add it as `owned` when it
 * takes the ID of something an account owns, `own` when it works on the caller's data only, or `open` when it answers
 * without an account, and say why.
 */
export const procedures: Record<string, Entry> = {
	"applicationProfile.get": own(),
	"applicationProfile.save": own(() => ({ data: { givenName: "Bob" }, expectedRevision: "profile-revision" })),
	"applicationProfile.delete": own(() => ({ expectedRevision: "profile-revision" })),

	"ai.usage": own(() => ({ includeWebSearch: true })),
	"ai.reportContent": own(() => ({ source: "other", reason: "other", content: text })),
	"ai.capabilities": own(),
	"ai.writingReview": owned((id) => ({ resumeId: id("resume") })),
	"ai.parsePdf": owned((id) => ({ aiProviderId: id("provider-2"), file: { name: "cv.pdf", data: base64(text) } }), {
		ai: resumeData("bob"),
	}),
	"ai.parseDocx": owned(
		(id) => ({
			aiProviderId: id("provider-2"),
			file: { name: "cv.docx", data: docx },
			mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		}),
		{ ai: resumeData("bob") },
	),
	"ai.atsReview": owned(
		(id) => ({
			aiProviderId: id("provider-2"),
			resumeId: id("resume"),
			extractedText: text,
			jobDescription: text,
		}),
		{ notIds: { "passages[].id": "Numbers the passages of the text sent beside it." } },
	),
	"ai.improve": owned((id) => ({
		aiProviderId: id("provider-2"),
		applicationId: id("app"),
		line: text,
		action: "posting",
	})),

	"aiProviders.list": own(),
	"aiProviders.create": own(() => ({ label: "New", provider: "openai", model: "model", apiKey: "key" })),
	"aiProviders.update": byId("provider", { label: "Renamed" }),
	"aiProviders.delete": quietly("provider"),
	"aiProviders.setDefault": byId("provider-2"),
	"aiProviders.test": byId("provider"),

	"agent.threads.list": owned([(id) => ({ id: id("thread") }), () => ({ query: "answer" })], {
		ignores: { thread: FILTER },
	}),
	"agent.threads.attention": own(),
	"agent.threads.start": owned([
		(id) => ({ resumeId: id("resume-2"), aiProviderId: id("provider-2") }),
		(id) => ({ coverLetterId: id("letter"), aiProviderId: id("provider-2") }),
		(id) => ({ scope: "application", applicationId: id("app-saved"), aiProviderId: id("provider-2") }),
	]),
	"agent.threads.get": byId("thread"),
	"agent.threads.update": owned(
		[
			(id) => ({ id: id("thread"), title: "Renamed", aiProviderId: id("provider-2") }),
			(id) => ({ id: id("thread"), workingResumeId: id("resume-2") }),
			(id) => ({ id: id("thread"), read: true, readMessageId: id("message") }),
		],
		{ ignores: { message: "Compared with the last message of the caller's own conversation." } },
	),
	"agent.threads.delete": byId("thread"),
	"agent.messages.send": owned(
		[
			(id) => ({
				threadId: id("thread"),
				expectedDocument: { kind: "resume", id: id("resume") },
				expectedProviderId: id("provider"),
				message: { id: "new", role: "user", parts: [{ type: "text", text }] },
				attachmentIds: [id("attachment")],
			}),
			(id) => ({
				threadId: id("thread-career"),
				message: { id: "new", role: "user", parts: [{ type: "text", text }] },
				context: { memory: true, application: true, applicationId: id("app"), offerIds: [id("offer")] },
			}),
			(id) => ({
				threadId: id("thread"),
				message: { id: "new", role: "user", parts: [{ type: "text", text }] },
				context: { document: true, posting: true, applicationId: id("app-spare") },
			}),
		],
		{
			refuses: { resume: "CONFLICT", provider: "CONFLICT", attachment: "BAD_REQUEST" },
			ignores: {
				app: "Only a conversation about a document looks for a posting.",
				offer: "Picks from the caller's own offers.",
				"app-spare": "The posting is looked up among the caller's own applications.",
			},
			notIds: { "message.id": "The new message's own ID, picked by the caller." },
		},
	),
	"agent.messages.stop": owned((id) => ({ threadId: id("thread") }), {
		notIds: { "partialMessage.id": "The message being stopped, inside the caller's own conversation." },
	}),
	"agent.messages.resume": owned((id) => ({ threadId: id("thread") })),
	"agent.messages.setEditStatus": owned(
		(id) => ({
			threadId: id("thread"),
			messageId: id("message"),
			toolCallId: "call",
			edits: [{ id: "edit", status: "rejected" }],
		}),
		{
			notIds: {
				toolCallId: "A tool call inside the message named beside it.",
				"edits[].id": "An edit inside the message named beside it.",
			},
		},
	),
	"agent.attachments.create": owned((id) => ({
		threadId: id("thread"),
		filename: "note.txt",
		mediaType: "text/plain",
		data: base64(text),
	})),
	"agent.attachments.delete": quietly("attachment"),

	"applications.listTrash": own(),
	"applications.trash": byId("app"),
	"applications.bulkTrash": owned((id) => ({ ids: id.list("app") }), { ignores: { app: SKIPPED } }),
	"applications.restore": byId("app-trashed", { trashedAt: day(-1) }),
	"applications.purge": byId("app-trashed", { trashedAt: day(-1) }),
	"applications.emptyTrash": own(),
	"applications.packet.review": owned((id) => ({
		applicationId: id("app"),
		targetUrl: "https://jobs.example.test/apply",
		includeContact: true,
		answerIds: [id("answer")],
		letterWords,
	})),
	"applications.packet.export": owned(async (id, { client }) => {
		const selection = { targetUrl: "https://jobs.example.test/apply", includeContact: true, letterWords };
		const mine = { applicationId: "bob-app", answerIds: ["bob-answer"] };
		const { fingerprint } = await client.applications.packet.review({ ...selection, ...mine });
		return {
			selection: { ...selection, applicationId: id("app"), answerIds: [id("answer")] },
			fingerprint,
			reviewed: true,
		};
	}),
	"applications.lanes.get": own(),
	"applications.lanes.create": own(() => ({
		expectedRevision: 0,
		label: "New",
		category: "applied",
		color: "#123456",
	})),
	"applications.lanes.update": byId("lane", { expectedRevision: 0, label: "Renamed" }),
	"applications.lanes.reorder": owned(
		(id) => ({
			expectedRevision: 0,
			ids: [
				...["saved", "applied", "screening", "interview", "offer", "closed"].map((lane) => id(`lane:${lane}`)),
				id("lane"),
			],
		}),
		{ refuses: "BAD_REQUEST" },
	),
	"applications.lanes.retire": owned((id) => ({
		expectedRevision: 0,
		id: id("lane"),
		replacementId: id("lane:applied"),
	})),
	"applications.findPosting": own(() => ({ sourceUrl: "https://jobs.example.test/alice" })),
	"applications.priorNoResponse": owned(
		(id) => ({ company: id("text:Closed employer"), excludeId: id("app"), anyOutcome: true }),
		{ ignores: { app: "Leaves one of the caller's own applications out.", "text:Closed employer": FILTER } },
	),
	"applications.list": owned((id) => ({ laneId: id("lane") }), { ignores: { lane: FILTER } }),
	"applications.listSummary": owned((id) => ({ laneId: id("lane"), includeInitialDetails: 5 }), {
		ignores: { lane: FILTER },
	}),
	"applications.getById": byId("app"),
	"applications.create": owned(
		[
			(id) => ({ company: "New", role: "Role", status: "applied", laneId: id("lane") }),
			(id) => ({ company: "New", role: "Role", ...applicationLinks(id) }),
			(id) => ({ company: "New", role: "Role", newId: id("uuid:2"), targetingQuestions: [question(id)] }),
			named,
		],
		{
			refuses: { lane: "BAD_REQUEST" },
			ignores: {
				"text:Employer": BY_NAME,
				"text:Contact": BY_NAME,
				[PDF_FILE]: ANY_ADDRESS,
				fact: IN_QUESTIONS,
				"app-spare": IN_QUESTIONS,
				"uuid:2": FREE_ID,
			},
			notIds: { "targetingQuestions[].id": PART_OF("application") },
		},
	),
	"applications.import": owned(
		[
			(id) => ({ items: [{ company: "New", role: "Role", status: "applied", laneId: id("lane") }] }),
			(id) => ({ items: [{ company: "New", role: "Role", ...applicationLinks(id) }] }),
			(id) => ({ items: [{ company: "New", role: "Role", targetingQuestions: [question(id)] }] }),
			(id) => ({ items: [named(id)] }),
		],
		{
			refuses: { lane: "BAD_REQUEST" },
			ignores: {
				"text:Employer": BY_NAME,
				"text:Contact": BY_NAME,
				[PDF_FILE]: ANY_ADDRESS,
				fact: IN_QUESTIONS,
				"app-spare": IN_QUESTIONS,
			},
			notIds: { "items[].targetingQuestions[].id": PART_OF("application") },
		},
	),
	"applications.update": owned(
		[
			(id) => ({ id: id("app-saved"), ...applicationLinks(id) }),
			(id) => ({ id: id("app-saved"), status: "applied", laneId: id("lane") }),
			(id) => ({ id: id("app-saved"), targetingQuestions: [question(id)] }),
			(id) => ({ id: id("app-saved"), ...named(id) }),
		],
		{
			refuses: { lane: "BAD_REQUEST" },
			ignores: {
				"text:Employer": BY_NAME,
				"text:Contact": BY_NAME,
				[PDF_FILE]: ANY_ADDRESS,
				fact: IN_QUESTIONS,
				"app-spare": IN_QUESTIONS,
			},
			notIds: { "targetingQuestions[].id": PART_OF("application"), "expectedBuild.runId": COMPARED },
		},
	),
	"applications.deleteContact": owned(async (id, { client }) => ({
		id: id("app"),
		index: 0,
		expectedVersion: (await client.applications.getById({ id: "bob-app" })).contactsVersion,
	})),
	"applications.attachDocument": owned((id) => ({ id: id("app"), kind: "resume", file: pdf() })),
	"applications.removeDocument": byId("app", { kind: "resume" }),
	"applications.updateQuestion": owned(
		(id) => ({ id: id("app"), questionId: "question", status: "answered", answer: "Yes", factId: id("fact") }),
		{
			ignores: { fact: factKept("bob-app") },
			notIds: { questionId: "A question inside the application named beside it." },
		},
	),
	"applications.addNote": byId("app", { text }),
	"applications.logFollowUp": byId("app"),
	"applications.logReply": owned(async (id, { client }) => ({
		id: id("app-applied"),
		expectedVersion: (await client.applications.getById({ id: "bob-app-applied" })).replyVersion,
	})),
	"applications.addInterview": owned((id) => ({
		id: id("app"),
		kind: "technical",
		at: FUTURE,
		participants: [{ contactId: id("contact"), name: "Contact" }],
	})),
	"applications.updateInterview": owned(
		(id) => ({
			id: id("app"),
			entryId: "interview",
			notes: "New",
			participants: [{ contactId: id("contact"), name: "Contact" }],
		}),
		{ notIds: { entryId: PART_OF("application") } },
	),
	"applications.updateTimelineEntry": owned((id) => ({ id: id("app"), entryId: "note", text: "New" }), {
		notIds: { entryId: PART_OF("application") },
	}),
	"applications.deleteTimelineEntry": owned((id) => ({ id: id("app"), entryId: "note" }), {
		notIds: { entryId: PART_OF("application") },
	}),
	"applications.delete": byId("app"),
	"applications.bulkUpdate": owned(
		[
			(id) => ({ ids: id.list("app-applied"), addTags: ["new"] }),
			(id) => ({ ids: ["bob-app-saved"], status: "applied", laneId: id("lane") }),
			(id) => ({
				ids: ["bob-app-saved"],
				status: "applied",
				expectedStages: [
					{ id: id("app-saved"), status: "saved", laneId: "application-lane:bob:saved", closedReason: null },
				],
			}),
		],
		{
			refuses: { lane: "BAD_REQUEST" },
			ignores: { "app-applied": SKIPPED, "app-saved": "Names a row that isn't part of the change." },
			notIds: {
				"expectedStages[].laneId": "Compared with the row's lane before the change.",
				"expectedStages[].stageEntryId": "Compared with the row's stage before the change.",
			},
		},
	),
	"applications.bulkDelete": owned((id) => ({ ids: id.list("app") }), { ignores: { app: SKIPPED } }),
	"applications.stats": own(),
	"applications.tags": own(),
	"applications.ai.searchPostings": owned((id) => ({ query: "engineer", aiProviderId: id("provider") }), {
		headers: async (id, caller) => ({
			"x-ai-native-search": "1",
			"x-ai-destination": JSON.stringify([id("provider"), await recipientVersion(caller)]),
		}),
		control: ["BAD_REQUEST", "The stand-in provider has no web search of its own."],
	}),
	"applications.ai.parsePosting": own(() => ({ input: `Engineer at Example. ${text}`, useAI: true })),
	"applications.ai.autofill": owned(() => ({ jobDescription: `Engineer at Example. ${text}` }), {
		headers: async (id, caller) => ({
			"x-ai-destination": JSON.stringify([id("provider"), await recipientVersion(caller)]),
		}),
	}),
	"applications.ai.matchScore": byId("app"),
	"applications.ai.draftMessage": byId("app", { kind: "follow-up" }),
	"applications.ai.prepare": byId("app-spare", { questions: ["Why this job?"] }),
	"applications.ai.proposeEvidence": owned((id) => ({ id: id("app"), factId: id("fact") })),
	"applications.ai.tailorResume": byId("app"),
	"applications.views.list": own(),
	"applications.views.create": own(() => ({
		name: "New",
		filters: { stage: ["saved"] },
		layout: { sort: { sort: "updated", dir: "desc" }, listColumns: [] },
	})),
	"applications.views.update": byId("view", { name: "Renamed" }),
	"applications.views.reorder": owned((id) => ({ ids: [id("view-2"), id("view")] }), {
		ignores: { view: SKIPPED, "view-2": SKIPPED },
	}),
	"applications.views.delete": byId("view"),

	"auth.getProfile": own(),
	"auth.updateProfile": own([() => ({ name: "Bobby" }), () => ({ username: "bobby" })]),
	"auth.apiKeys.list": own(),
	"auth.apiKeys.delete": owned((id) => ({ keyId: id("api-key") }), { refuses: "KEY_NOT_FOUND" }),
	"auth.connections.list": own(),
	"auth.connections.delete": byId("consent"),
	"auth.providers.list": open("The sign-in screen lists the ways to sign in.", {}),
	"auth.createApiKey": own(() => ({ name: "New", expiresIn: null, access: "full" })),
	"auth.setPassword": own(() => ({ newPassword: "a new password" }), {
		control: ["PASSWORD_ALREADY_SET", "Both accounts have a password, and this only sets a first one."],
	}),
	"auth.exportData": own(() => ({ includeUploads: true })),
	"auth.importPreview": own(),
	"auth.importData": owned(
		[
			// Replacing empties an area of the caller's own account first.
			...["documents", "directory", "applications", "knowledge", "jobSearch", "coach"].map(
				(area) =>
					async (_id: Ids, { client }: Caller) => {
						// Replacing documents fails while an application still has a letter and the version of it that was sent.
						if (area === "documents") {
							await client.coverLetters.delete({ id: "bob-letter", expectedRevision: 1 });
							await client.documents.emptyTrash({});
						}
						return { area, mode: "replace" };
					},
			),
			async (id, { client }) => {
				const [company] = await client.directory.companies({});
				return { area: "directory", companies: [{ ...company, name: id("text:Employer"), notes: "New" }] };
			},
			(id) => ({
				area: "documents",
				ids: { file: { [OLD_FILE]: id(PICTURE_FILE) } },
				resumes: [{ id: "old", name: "Old", data: withPicture(resumeData("bob", "old"), `/api/${OLD_FILE}`) }],
			}),
			async (id, { client }) => {
				const { applications } = await client.auth.exportData({});
				return {
					area: "applications",
					ids: {
						resume: { "old-resume": id("resume-2") },
						letter: { "old-letter": id("letter-2") },
						company: { "old-company": id("company") },
						contact: { "old-contact": id("contact") },
						lane: { "old-lane": id("lane") },
						file: { [OLD_FILE]: id(PDF_FILE) },
					},
					applications: applications
						.filter((row) => row.id === "bob-app")
						.map((row) => ({
							...row,
							id: "old",
							companyId: "old-company",
							laneId: "old-lane",
							resumeId: "old-resume",
							coverLetterId: "old-letter",
							resumeFileUrl: `/api/${OLD_FILE}`,
							contacts: [{ contactId: "old-contact", name: "bobmark Contact" }],
						})),
					letterLinks: [{ letterId: "old-letter", applicationId: "old" }],
					resumeLinks: [{ resumeId: "old-resume", applicationId: "old" }],
				};
			},
			async (id, { client }) => {
				const versions = (await client.auth.exportData({})).documentVersions;
				return {
					area: "versions",
					ids: {
						resume: { "bob-resume": id("resume") },
						letter: { "bob-letter": id("letter") },
						application: { old: id("app-saved") },
						resumeVersion: { "sent-resume": id("resume-version") },
						letterVersion: { "sent-letter": id("letter-version") },
					},
					resumeVersions: versions?.resumes.filter((row) => row.id === "bob-resume-version"),
					letterVersions: versions?.letters.filter((row) => row.id === "bob-letter-version"),
					sentLinks: [{ applicationId: "old", resumeVersionId: "sent-resume", coverLetterVersionId: "sent-letter" }],
				};
			},
			async (id, { client }) => {
				const { career } = await client.auth.exportData({});
				const [fact] = career.facts;
				return {
					area: "knowledge",
					ids: {
						resume: { "old-resume": id("resume") },
						letter: { "old-letter": id("letter") },
						application: { "bob-app": id("app-saved") },
						lane: { "bob-lane": id("lane") },
						contact: { "bob-contact": id("contact") },
						resumeVersion: { "old-resume-version": id("resume-version") },
						letterVersion: { "old-letter-version": id("letter-version") },
					},
					facts: ["resume", "letter", "resume-version", "letter-version"].map((kind) => ({
						...fact,
						id: `old-fact-${kind}`,
						applicationId: "bob-app",
						sourceKey: `old-${kind}`,
						source: { kind, id: `old-${kind}`, quote: "bobmark" },
					})),
					overrides: [{ applicationId: "bob-app", factId: "old-fact-resume", mode: "exclude" }],
					stories: career.stories,
					artifacts: career.artifacts,
				};
			},
			// The rows an archive holds can name anything.
			async (id, { client }) => {
				const { career } = await client.auth.exportData({});
				const [fact] = career.facts;
				const naming = (from: string, to: string, value: unknown) =>
					JSON.parse(JSON.stringify(value).replaceAll(from, to)) as typeof career.artifacts;
				const outreach = career.artifacts.filter((row) => row.id === "bob-outreach");
				const applied = career.artifacts.filter((row) => row.id === "bob-reply-applied");
				return {
					area: "knowledge",
					ids: { application: { "bob-app": "bob-app" } },
					facts: [
						{ ...fact, id: "old", applicationId: null, sourceKey: "old", source: { kind: "resume", id: id("resume") } },
					].map((row) => ({ ...row, source: { ...row.source, quote: "bobmark" } })),
					artifacts: [
						...naming("bob-contact", id("contact"), outreach),
						...naming('"offerId":null', `"offerId":"${id("offer")}"`, applied),
					],
				};
			},
			async (id, { client }) => {
				const { career } = await client.auth.exportData({});
				return {
					area: "jobSearch",
					ids: { application: { "bob-app": id("app") } },
					opportunities: career.opportunities.map((row) => ({
						...row,
						url: `${row.url}/old`,
						trackedApplicationId: "bob-app",
					})),
					schedules: career.schedules,
				};
			},
			async (id, { client }) => {
				const { career } = await client.auth.exportData({});
				return {
					area: "coach",
					ids: {
						resume: { "bob-resume": id("resume") },
						letter: { "bob-letter": id("letter") },
						application: { "bob-app": id("app") },
					},
					threads: career.threads.map((row) => ({
						...row,
						coverLetterId: row.scope === "document" ? "bob-letter" : null,
					})),
					messages: career.messages,
					transcripts: career.transcripts,
				};
			},
			(id) => ({
				area: "settings",
				ids: { resume: { old: id("resume-2") }, file: { [OLD_FILE]: id(PICTURE_FILE) } },
				preferences: { image: `/api/${OLD_FILE}` },
				resumeRules: { baseResumeId: "old" },
			}),
			(id) => ({
				area: "settings",
				resumeRules: { baseResumeId: id("resume") },
				profile: { buildModels: buildModels(id) },
			}),
		],
		{
			ignores: {
				...Object.fromEntries(
					[
						PICTURE_FILE,
						PDF_FILE,
						"resume-2",
						"letter",
						"letter-2",
						"company",
						"lane",
						"app",
						"app-saved",
						"resume-version",
						"letter-version",
					].map((name) => [name, NOT_MINE]),
				),
				"text:Employer": BY_NAME,
				resume: FROM_ARCHIVE,
				contact: FROM_ARCHIVE,
				offer: FROM_ARCHIVE,
				provider: BUILD_MODELS,
				"provider-2": BUILD_MODELS,
			},
			notIds: Object.fromEntries(
				["letterLinks[].letterId", "letterLinks[].applicationId", "resumeLinks[].resumeId"]
					.concat("resumeLinks[].applicationId", "sentLinks[].applicationId")
					.concat("sentLinks[].resumeVersionId", "sentLinks[].coverLetterVersionId")
					.map((path) => [
						path,
						"An ID from the archive. It leads to a row only through the ID maps, which are tried.",
					]),
			),
		},
	),
	"auth.deleteAccount": own(),

	"boards.company": owned((id) => ({ companyId: id("company") })),
	"boards.fromLink": owned((id) => ({ companyId: id("company"), link: "https://boards.greenhouse.io/example" }), {
		control: ["BAD_REQUEST", "No job board is reached here."],
	}),
	"boards.guess": owned((id) => ({ companyId: id("company") })),
	"boards.watch": owned((id) => ({ companyId: id("company-2"), ats: "greenhouse", slug: "example", source: "link" })),
	"boards.unwatch": byId("company-board"),
	"boards.suggestions": own(),

	"career.suggestTargetRoles": owned(async (id, caller) => ({
		providerId: id("provider"),
		recipientVersion: await recipientVersion(caller),
		resumeId: id("resume"),
		includeKnowledge: true,
	})),
	"career.answers.list": owned((id) => ({ applicationId: id("app") })),
	"career.answers.save": owned(
		(id) => ({
			id: id("answer"),
			expectedRevision: 1,
			applicationId: id("app"),
			question: "Why?",
			answer: "Because.",
			source: "manual",
			scope: "reusable",
			factIds: [id("fact")],
			storyIds: [id("story")],
			expectedEvidence: [],
			reviewed: true,
			noEmployerWording: true,
		}),
		{
			refuses: { fact: "BAD_REQUEST", story: "BAD_REQUEST" },
			control: [
				"CONFLICT",
				"It finds the facts and stories first, then compares their revisions, which this leaves out.",
			],
			notIds: { "expectedEvidence[].id": "Compared with the facts and stories named beside it." },
		},
	),
	"career.answers.reuse": owned(
		["answer", "answer-loose"].map((name) => (id: Ids) => ({
			id: id(name),
			expectedRevision: 1,
			applicationId: id("app-saved"),
			answer: "Because.",
			reviewed: true,
		})),
	),
	"career.answers.delete": owned(
		["answer", "answer-loose"].map((name) => (id: Ids) => ({ id: id(name), expectedRevision: 1 })),
	),
	"career.voice.transcripts": owned((id) => ({ applicationId: id("app") })),
	"career.voice.transcribe": owned(
		(id) => ({
			providerId: id("provider"),
			model: "whisper-1",
			applicationId: id("app"),
			audio: new File(["sound"], "answer.webm", { type: "audio/webm" }),
		}),
		{ control: ["BAD_REQUEST", "The stand-in provider has no voice models."] },
	),
	"career.voice.saveTranscript": byId("transcript", { text }),
	"career.voice.deleteTranscript": quietly("transcript"),
	"career.voice.speak": owned((id) => ({ providerId: id("provider"), model: "tts-1", text }), {
		control: ["BAD_REQUEST", "The stand-in provider has no voice models."],
	}),
	"career.schedules": own(),
	"career.saveSchedule": owned(
		[
			(id) => ({
				id: id("schedule-prepare"),
				kind: "prepare",
				applicationId: id("app"),
				interviewId: "interview",
				lead: "24h",
				nextRunAt: day(4),
				timezone: "UTC",
				aiProviderId: id("provider"),
			}),
			(id) => ({ id: id("schedule-boards"), kind: "boards", nextRunAt: day(4), timezone: "UTC" }),
			(id) => ({
				id: id("schedule"),
				kind: "discovery",
				query: "New",
				nextRunAt: day(4),
				timezone: "UTC",
				aiProviderId: id("provider"),
			}),
		],
		{
			refuses: { "schedule-boards": "CONFLICT" },
			notIds: { interviewId: "An interview inside the application named beside it." },
		},
	),
	"career.runSchedule": byId("schedule-boards"),
	"career.deleteSchedule": quietly("schedule"),
	"career.notifications": own(),
	"career.markNotificationRead": quietly("notification", "notification-loose"),
	"career.opportunities": own(),
	"career.leftOutRoles": own(),
	"career.dismissOpportunity": byId("opportunity"),
	"career.trackOpportunity": byId("opportunity"),
	"career.startRoleSearch": owned(async (id, caller) => ({
		providerId: id("provider"),
		recipientVersion: await recipientVersion(caller),
	})),
	"career.roleSearch": own(),
	"career.profile": own(),
	"career.saveProfile": owned((id) => ({ buildModels: buildModels(id) }), {
		ignores: { provider: BUILD_MODELS, "provider-2": BUILD_MODELS },
	}),
	"career.updateProfile": owned((id) => ({ buildModels: buildModels(id) }), {
		ignores: { provider: BUILD_MODELS, "provider-2": BUILD_MODELS },
	}),
	"career.aiLimits": own(),
	"career.saveAiLimits": own(() => ({ coachFacts: 5 })),
	"career.resumeRules": own(),
	"career.saveResumeRules": owned((id) => ({ notes: ["New"], baseResumeId: id("resume-2") }), {
		refuses: "BAD_REQUEST",
		notIds: { "expected.baseResumeId": "Compared with the caller's own saved rules." },
	}),
	"career.facts": owned([(id) => ({ applicationId: id("app") }), () => ({ all: true })]),
	"career.importFacts": own(
		() => ({
			facts: [
				{
					text: "Built 3 pipelines",
					category: "skill",
					source: { kind: "import", id: `import:v1:${"0".repeat(64)}:cv/1`, quote: "Built 3 pipelines" },
				},
			],
		}),
		{ notIds: { "facts[].source.id": "Where in the caller's own file the fact was read." } },
	),
	"career.forgottenFacts": own(),
	"career.proposeResumeFacts": owned((id) => ({ resumeId: id("resume") })),
	"career.saveResumeFacts": owned(
		async (id, { client }) => {
			const { proposals } = await client.career.proposeResumeFacts({ resumeId: "bob-resume" });
			return {
				resumeId: id("resume"),
				updatedAt: UPDATED,
				proposals: proposals.slice(0, 1).map(({ text, category, quote }) => ({ text, category, quote })),
				restoreForgottenFactIds: [id("fact-forgotten")],
			};
		},
		{ ignores: { "fact-forgotten": "Says which of the caller's own forgotten facts may come back." } },
	),
	"career.saveFact": owned(
		["resume", "letter", "resume-version", "letter-version"].map((kind) => (id: Ids) => ({
			applicationId: id("app"),
			text: `New fact from a ${kind}`,
			category: "skill",
			source: { kind, id: id(kind), quote: "bobmark" },
		})),
	),
	"career.updateFact": byId("fact", { text: "New" }),
	"career.updateFacts": owned((id) => ({ ids: id.list("fact"), status: "excluded" }), { ignores: { fact: SKIPPED } }),
	"career.duplicates": own(),
	"career.cleanDuplicates": own(),
	"career.mergeFact": owned((id) => ({ id: id("fact"), into: id("fact-2") })),
	"career.review": own(),
	"career.runReview": own(),
	"career.resolveFinding": own(() => ({ id: "finding", resolved: "dismissed" }), {
		notIds: { id: "A finding inside the caller's own review." },
	}),
	"career.factGroups": own(),
	"career.setFactGroupStatus": own(() => ({ group: "bobmark group", status: "excluded" })),
	"career.saveFactGroup": own(() => ({ group: "bobmark group", private: true })),
	"career.overrides": owned((id) => ({ applicationId: id("app") })),
	"career.saveOverride": owned((id) => ({ applicationId: id("app"), factId: id("fact"), mode: "exclude" })),
	"career.deleteOverride": quietly("override"),
	"career.correctFact": owned(
		(id) => ({
			id: id("fact-app"),
			before: { text: "bobmark fact-app built 12 pipelines", category: "accomplishment", applicationId: "bob-app" },
			applicationId: id("app-saved"),
		}),
		{ notIds: { "before.applicationId": "Compared with the fact as it was." } },
	),
	"career.forgetFact": byId("fact"),
	"career.stories": owned((id) => ({ applicationId: id("app") })),
	"career.saveStory": owned(
		(id) => ({
			id: id("story"),
			applicationId: id("app"),
			title: "New",
			situation: "New",
			task: "New",
			action: "New",
			factIds: [id("fact")],
		}),
		{ refuses: { fact: "BAD_REQUEST" } },
	),
	"career.deleteStory": quietly("story"),
	"career.savedItems": owned([(id) => ({ applicationId: id("app") }), () => ({ scope: "all" })]),
	"career.startInterviewReview": owned(
		(id) => ({ applicationId: id("app"), interviewId: "interview", resumeId: id("resume") }),
		{ notIds: { interviewId: "An interview inside the application named beside it." } },
	),
	"career.createOffer": owned((id) => ({ ...offerTerms, applicationId: id("app") })),
	"career.updateOffer": owned(
		(id) => ({
			id: id("offer"),
			terms: offerTerms,
			expected: { ...offerTerms, other: "bobmark offer" },
			newVersion: true,
			newId: id("uuid:2"),
		}),
		{ ignores: { "uuid:2": FREE_ID } },
	),
	"career.deleteSavedItem": quietly("offer", "offer-loose"),
	"career.generate": owned(
		[
			(id) => ({ applicationId: id("app"), task: { task: "fit" } }),
			(id) => ({ applicationId: id("app"), task: { task: "briefing", interviewId: "interview" } }),
			(id) => ({
				applicationId: id("app"),
				task: {
					task: "practice",
					storyId: id("story"),
					interviewId: "interview",
					question: "Why?",
					origin: "recalled",
					mode: "typed",
					answer: text,
				},
			}),
			(id) => ({
				applicationId: id("app"),
				task: {
					task: "debrief",
					interviewId: "interview",
					round: "Technical",
					question: "Why?",
					answer: text,
					landed: "well",
				},
			}),
			(id) => ({ applicationId: id("app"), task: { task: "reply", message: text } }),
			(id) => ({ applicationId: id("app"), task: { task: "answer", question: "Why?", answer: text } }),
			(id) => ({ applicationId: id("app"), task: { task: "outreach", contactId: id("contact"), intent: "team" } }),
		],
		{
			refuses: { story: "BAD_REQUEST", contact: "BAD_REQUEST" },
			notIds: { "task.interviewId": "An interview inside the application named beside it." },
		},
	),
	"career.draftOutreach": owned((id) => ({ applicationId: id("app"), contactId: id("contact"), intent: "team" }), {
		refuses: { contact: "BAD_REQUEST" },
	}),
	"career.markOutreachSent": byId("outreach", { channel: "email", text }),
	"career.applyReply": owned((id) => ({ id: id("reply"), changes: [0] }), {
		notIds: Object.fromEntries(
			["answers[].id", "answers[].factIds[]", "expectedAnswers[].id", "expectedAnswers[].factIds[]"]
				.concat("expectedDocuments.resumeId", "expectedDocuments.coverLetterId")
				.map((path) => [`submission.${path}`, "Saved by the code behind career.submitApplication, which tries these."]),
		),
	}),
	"career.fitEvidence": owned((id) => ({ applicationId: id("app") })),
	"career.undoReply": byId("reply-applied"),
	"career.workspace": owned((id) => ({ applicationId: id("app") })),
	"career.saveWorkspace": owned(
		(id) => ({
			applicationId: id("app"),
			answers: [{ id: "answer", question: "New", answer: "New", factIds: [id("fact")] }],
			evidence: { requirement: id("fact-2") },
			expected: { answers: [savedAnswer()], evidence: { requirement: "bob-fact" } },
		}),
		{
			ignores: { fact: factKept("bob-app"), "fact-2": factKept("bob-app") },
			notIds: { "answers[].id": PART_OF("application"), "expected.answers[].id": COMPARED },
		},
	),
	"career.deleteWorkspaceAnswer": owned(
		(id) => ({
			applicationId: id("app"),
			id: "answer",
			expected: savedAnswer(),
		}),
		{
			notIds: { id: PART_OF("application"), "expected.id": COMPARED, "expected.factIds[]": COMPARED },
		},
	),
	"career.submitApplication": owned(
		(id) => ({
			applicationId: id("app-saved"),
			answers: [savedAnswer(id("fact"))],
			expectedAnswers: [],
			expectedDocuments: { resumeId: null, coverLetterId: null },
		}),
		{
			ignores: { fact: factKept("bob-app-saved") },
			notIds: {
				"answers[].id": PART_OF("application"),
				"expectedAnswers[].id": COMPARED,
				"expectedAnswers[].factIds[]": COMPARED,
				"expectedDocuments.resumeId": COMPARED,
				"expectedDocuments.coverLetterId": COMPARED,
			},
		},
	),
	"career.snapshotAnswers": owned((id) => ({ applicationId: id("app") })),

	"coverLetters.list": owned((id) => ({ resumeId: id("resume"), applicationId: id("app") }), {
		ignores: { resume: FILTER, app: FILTER },
	}),
	"coverLetters.getById": byId("letter"),
	"coverLetters.create": owned((id) => ({
		name: "New",
		resumeId: id("resume"),
		applicationId: id("app-saved"),
		sourceLetterId: id("letter"),
	})),
	"coverLetters.update": owned(
		(id) => ({
			id: id("letter-2"),
			expectedRevision: 1,
			name: "New",
			resumeId: id("resume-2"),
			applicationId: id("app-saved"),
		}),
		{ notIds: { "sender.customFields[].id": PART_OF("letter") } },
	),
	"coverLetters.refreshStyle": owned((id) => ({ id: id("letter"), expectedRevision: 1, resumeId: id("resume-2") })),
	"coverLetters.duplicate": byId("letter"),
	"coverLetters.delete": byId("letter-2", { expectedRevision: 1 }),
	"coverLetters.export": byId("letter"),
	"coverLetters.import": own(
		async (_id, { client }) => ({ document: await client.coverLetters.export({ id: "bob-letter" }) }),
		{
			notIds: {
				"document.style.basics.customFields[].id": PART_OF("letter"),
				"document.style.sectionId": PART_OF("letter"),
				"document.style.itemId": PART_OF("letter"),
			},
		},
	),
	"coverLetters.listVersions": byId("letter"),
	"coverLetters.getVersion": owned((id) => ({ id: id("letter"), versionId: id("letter-version") })),
	"coverLetters.createVersion": byId("letter", { name: "New" }),
	"coverLetters.renameVersion": owned((id) => ({ id: id("letter"), versionId: id("letter-version"), name: "New" })),
	"coverLetters.deleteVersion": owned((id) => ({ id: id("letter"), versionId: id("letter-version") })),
	"coverLetters.restoreVersion": owned((id) => ({ id: id("letter"), versionId: id("letter-version") })),
	"coverLetters.draft": byId("letter"),

	"customDomain.suggestion": own(),
	"customDomain.get": own(),
	"customDomain.set": owned((id) => ({ hostname: id("domain") }), {
		ignores: {
			domain: {
				why: "Anyone can enter a name. It moves only once DNS proves whose it is.",
				reads: (client) => [client.customDomain.get(), client.customDomain.verify()],
			},
		},
	}),
	"customDomain.verify": own(),
	"customDomain.remove": own(),

	"documents.purgeExpired": own(),
	"documents.list": own([() => ({}), () => ({ trashed: true }), () => ({ archived: true })]),
	"documents.page": own([() => ({}), () => ({ trashed: true }), () => ({ archived: true })]),
	"documents.counts": own(),
	"documents.suggestDuplicateName": eachDocument("resume", "letter"),
	"documents.rename": eachDocument("resume", "letter", { name: "New" }),
	"documents.setTags": eachDocument("resume", "letter", { tags: ["new"] }),
	"documents.setLocked": eachDocument("resume", "letter", { isLocked: true }),
	"documents.linkApplication": owned([
		(id) => ({ type: "resume", id: id("resume"), applicationId: id("app-saved") }),
		(id) => ({ type: "letter", id: id("letter-2"), applicationId: id("app-saved") }),
	]),
	"documents.trash": eachDocument("resume", "letter"),
	"documents.archive": eachDocument("resume", "letter"),
	"documents.unarchive": eachDocument("archived", "letter-archived"),
	"documents.archiveMany": manyDocuments("resume", "letter"),
	"documents.unarchiveMany": manyDocuments("archived", "letter-archived"),
	"documents.restore": eachDocument("trashed", "letter-trashed"),
	"documents.restoreMany": manyDocuments("trashed", "letter-trashed"),
	"documents.purge": eachDocument("trashed", "letter-trashed"),
	"documents.purgeMany": manyDocuments("trashed", "letter-trashed"),
	"documents.emptyTrash": own(),
	"documents.copyForJob": owned(
		[
			(id) => ({ resumeId: id("resume"), applicationId: id("app-saved"), newId: id("uuid:2") }),
			(id) => ({ resumeId: id("resume"), application: { company: "New", role: "Role" }, newId: id("uuid:2") }),
		],
		{ ignores: { "uuid:2": FREE_ID } },
	),

	"directory.importLinkedIn": owned(
		[true, false].map((byCompanyId) => (id: Ids) => ({
			companies: [
				byCompanyId
					? { sourceName: "Example", companyId: id("company"), name: "Example" }
					: { sourceName: "Example", companyId: null, name: id("text:Employer") },
			],
			rows: [
				{
					connection: {
						name: id("text:Contact"),
						profileUrl: "https://www.linkedin.com/in/contact",
						company: "Example",
						position: "",
						connectedOn: null,
					},
					action: "update",
					duplicateDecision: "merge",
					contactId: id("contact"),
					expectedUpdatedAt: UPDATED,
				},
			],
		})),
		{ refuses: { contact: "CONFLICT", "text:Contact": "CONFLICT" }, ignores: { "text:Employer": BY_NAME } },
	),
	"directory.companies": owned((id) => ({ companyId: id("company") }), { ignores: { company: FILTER } }),
	"directory.company": byId("company"),
	"directory.createCompany": own(() => ({ name: "New" }), {
		notIds: { "sources[].id": "Where the caller's own record came from, kept as text." },
	}),
	"directory.updateCompany": owned((id) => ({ id: id("company"), notes: "New" }), {
		notIds: { "sources[].id": "Where the caller's own record came from, kept as text." },
	}),
	"directory.deleteCompany": byId("company"),
	"directory.contacts": owned((id) => ({ companyId: id("company"), applicationId: id("app") }), {
		ignores: { company: FILTER, app: FILTER },
	}),
	"directory.contact": byId("contact"),
	"directory.createContact": owned((id) => ({ firstName: "New", companyId: id("company") }), {
		notIds: { "sources[].id": "Where the caller's own record came from, kept as text." },
	}),
	"directory.updateContact": owned((id) => ({ id: id("contact"), companyId: id("company-2") }), {
		notIds: { "sources[].id": "Where the caller's own record came from, kept as text." },
	}),
	"directory.deleteContact": byId("contact"),
	"directory.deleteAllContacts": own(() => ({ confirm: true })),
	"directory.addNote": byId("contact", { text }),
	"directory.deleteNote": byId("contact-note"),
	"directory.addEmployment": owned((id) => ({ id: id("contact"), companyName: id("text:Employer") }), {
		ignores: { "text:Employer": BY_NAME },
	}),
	"directory.updateEmployment": byId("employment", { position: "New" }),
	"directory.deleteEmployment": byId("employment"),

	"feedback.list": owned((id) => ({ resumeId: id("resume") }), { ignores: { resume: FILTER } }),
	"feedback.create": owned((id) => ({ resumeId: id("resume"), label: "New", applicationIds: [id("app")] }), {
		refuses: { app: "BAD_REQUEST" },
	}),
	"feedback.get": byId("feedback"),
	"feedback.revoke": byId("feedback"),
	"feedback.resolveComment": owned((id) => ({ id: id("feedback"), commentId: id("comment"), resolved: true })),
	"feedback.view": open("Whoever holds a feedback link reads the resume its owner shared with it.", [
		{
			input: (_id, { account }) => ({ token: account.feedbackToken }),
			shares: "Alice sent this link.",
			counts: ["feedback_link", "feedback_event"],
		},
		{ input: () => ({ token: `alice-feedback~${"a".repeat(43)}` }), code: "NOT_FOUND" },
	]),
	"feedback.comment": open("Whoever holds a feedback link that takes comments can leave one.", [
		{
			input: (_id, { account }) => ({ token: account.feedbackToken, authorName: "Coach", body: "Fine" }),
			shares: "The answer names the link Alice sent.",
			counts: ["feedback_comment", "feedback_event", "feedback_link"],
		},
		{
			input: () => ({ token: `alice-feedback~${"a".repeat(43)}`, authorName: "Coach", body: "Fine" }),
			code: "NOT_FOUND",
		},
	]),

	"flags.get": open("What this server offers, for the sign-in screen.", {}),

	"resume.getRoot": open("The resume a custom domain opens, for the page on that domain.", {}),
	"resume.tags.list": own(),
	"resume.statistics.recordDownload": open("Counts a visitor's download of a shared resume.", [
		{ input: () => ({ username: "alice", slug: "shared" }), counts: ["resume_statistics", "resume_statistics_daily"] },
		...hidden(),
	]),
	"resume.statistics.getById": byId("resume"),
	"resume.statistics.getDailyById": byId("resume"),
	"resume.updates.subscribe": byId("resume"),
	"resume.list": own(),
	"resume.getById": byId("resume"),
	"resume.getBySlug": open("A visitor reads a resume its owner made public.", [
		{
			input: () => ({ username: "alice", slug: "shared" }),
			shares: "Alice made it public.",
			counts: ["resume_statistics", "resume_statistics_daily"],
		},
		...hidden(),
	]),
	"resume.previewUrl": byId("resume"),
	"resume.checkSlug": owned((id) => ({ resumeId: id("resume"), slug: "new" }), {
		ignores: {
			resume: "Compared with the caller's own resume that has the address; the answer is about the caller's only.",
		},
	}),
	"resume.create": own(() => ({ name: "New", tags: [] })),
	"resume.import": own(() => ({ data: resumeData("bob", "import") })),
	"resume.update": byId("resume", { name: "New" }),
	"resume.patch": byId("resume", {
		operations: [{ op: "replace", path: "/basics/headline", value: "New" }],
		proposalSafety: "v1",
	}),
	"resume.setLocked": byId("resume", { isLocked: true }),
	"resume.setPassword": byId("shared", { password: PASSWORD }),
	"resume.verifyPassword": open(
		"A visitor unlocks a shared resume with its password.",
		hidden({ password: "a wrong one" }),
	),
	"resume.removePassword": byId("protected"),
	"resume.duplicate": byId("resume"),
	"resume.delete": byId("resume"),
	"resume.listVersions": owned((id) => ({ resumeId: id("resume") })),
	"resume.getVersion": owned((id) => ({ resumeId: id("resume"), versionId: id("resume-version") })),
	"resume.createVersion": owned((id) => ({ resumeId: id("resume"), name: "New" })),
	"resume.renameVersion": owned((id) => ({ resumeId: id("resume"), versionId: id("resume-version"), name: "New" })),
	"resume.deleteVersion": owned((id) => ({ resumeId: id("resume"), versionId: id("resume-version") })),
	"resume.restoreVersion": owned((id) => ({
		resumeId: id("resume"),
		versionId: id("resume-version"),
		proposalSafety: "v1",
	})),

	"rest.documentExports.resume": owned(
		["pdf", "docx", "json"].map((format) => (id: Ids) => ({ id: id("resume"), format })),
	),
	"rest.documentExports.letter": owned(
		["pdf", "docx", "json"].map((format) => (id: Ids) => ({ id: id("letter"), format })),
	),
	"rest.documentRenders.resume": own(() => ({ data: resumeData("bob", "render") })),
	"rest.documentRenders.letter": own(
		async (_id, { client }) => {
			const { name, content, recipient, style } = await client.coverLetters.getById({ id: "bob-letter" });
			return { letter: { name, content, recipient, style } };
		},
		{
			notIds: {
				"letter.style.basics.customFields[].id": PART_OF("letter"),
				"letter.style.sectionId": PART_OF("letter"),
				"letter.style.itemId": PART_OF("letter"),
			},
		},
	),
	"rest.checkResume": byId("resume"),
	"rest.checkPdf": open("Anyone may check a PDF of their own; nothing is stored.", {
		input: () => ({ file: pdf() }),
		code: "BAD_REQUEST",
	}),
	"rest.matchResume": byId("resume", { jobDescription: text }),
	"rest.importResumeFile": own(() => ({
		file: new File([JSON.stringify(resumeData("bob", "file"))], "cv.json", { type: "application/json" }),
		format: "REACTIVE_RESUME",
	})),
	"rest.previewPdfImport": own(() => ({ file: pdf() }), { control: ["BAD_REQUEST", "The file is no real PDF."] }),
	"rest.fileUpload": own(() => ({ file: new File([text], "note.txt", { type: "text/plain" }) })),

	"runs.get": byId("run-paused"),
	"runs.forApplication": owned((id) => ({ applicationId: id("app-paused") })),
	"runs.resume": owned(
		[
			(id) => ({ id: id("run-paused") }),
			(id) => ({ id: id("run-paused"), model: { role: "writer", connectionId: id("provider-2"), attempts: 1 } }),
		],
		{ refuses: { "provider-2": "BAD_REQUEST" } },
	),
	"runs.retry": owned(
		[
			(id) => ({ id: id("run-failed") }),
			(id) => ({ id: id("run-failed"), model: { role: "writer", connectionId: id("provider-2"), attempts: 1 } }),
		],
		{ refuses: { "provider-2": "BAD_REQUEST" } },
	),
	"runs.cancel": byId("run-paused"),

	"statistics.getTotals": open("Two totals over the whole server.", {}),
	"statistics.github.getStarCount": open("The project's stars on GitHub.", {}),

	"storage.uploadFile": own(() => new File([text], "note.txt", { type: "text/plain" })),
	"storage.deleteFile": owned([(id) => ({ filename: id(PICTURE_FILE) }), (id) => ({ filename: id(ATTACHMENT_FILE) })]),

	"webAccess.status": own(),
	"webAccess.save": own(() => ({ provider: "tavily", apiKey: "new" })),
	"webAccess.delete": own(),
	"webAccess.test": own(),
};
