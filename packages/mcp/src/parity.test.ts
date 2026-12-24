import type { RouterClient } from "@orpc/server";
import type { RequestAuthentication } from "@reactive-resume/api/context";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ORPCError } from "@orpc/server";

const storage = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@reactive-resume/api/features/storage", () => ({
	getStorageService: () => ({ read: storage.read }),
}));

import type { MCP_ROUTER } from "./parity";
import { buildMcpServerCard } from "./mcp-server-card";
import { registerParityTools } from "./parity";
import { registerPrompts } from "./prompts";
import { registerTools } from "./tools";

let client: Client;
let server: McpServer;
const calls = {
	career: {
		importFacts: vi.fn(),
		suggestTargetRoles: vi.fn(),
		trackOpportunity: vi.fn(),
		dismissOpportunity: vi.fn(),
		resumeRules: vi.fn(),
		saveResumeRules: vi.fn(),
		startInterviewReview: vi.fn(),
		draftOutreach: vi.fn(),
		markOutreachSent: vi.fn(),
	},
	directory: { companies: vi.fn() },
	runs: { get: vi.fn(), forApplication: vi.fn(), resume: vi.fn(), retry: vi.fn(), cancel: vi.fn() },
	auth: { deleteAccount: vi.fn(), exportData: vi.fn() },
	resume: { listVersions: vi.fn(), getById: vi.fn() },
	rest: { fileUpload: vi.fn(), documentExports: { resume: vi.fn() } },
	coverLetters: { draft: vi.fn() },
	applications: {
		list: vi.fn(),
		updateQuestion: vi.fn(),
		lanes: { get: vi.fn(), create: vi.fn() },
		priorNoResponse: vi.fn(),
	},
};

// The registered server is stateless between calls; only the API mocks are reset per test.
beforeAll(async () => {
	server = new McpServer({ name: "parity-test", version: "1.0.0" });
	const context = {
		authentication: {
			user: {
				id: "owner-1",
				name: "Owner",
				email: "owner@example.test",
				emailVerified: true,
				createdAt: new Date(0),
				updatedAt: new Date(0),
			},
			method: "bearer",
			permissions: ["read", "write", "delete"],
		} satisfies RequestAuthentication,
		resHeaders: new Headers(),
		locale: "en-US" as const,
		trustedClient: "127.0.0.1",
	};
	registerTools(server, calls as unknown as RouterClient<typeof MCP_ROUTER>, new Headers(), context.authentication);
	registerParityTools(server, calls as unknown as RouterClient<typeof MCP_ROUTER>, new Headers(), context);
	registerPrompts(server, calls as unknown as RouterClient<typeof MCP_ROUTER>);
	client = new Client({ name: "parity-client", version: "1.0.0" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
});

beforeEach(() => {
	vi.clearAllMocks();
});

afterAll(async () => {
	await client?.close();
	await server?.close();
});

it("exposes answering a targeting question", async () => {
	const at = new Date(0);
	calls.applications.updateQuestion.mockResolvedValueOnce({
		id: "app-1",
		company: "Example",
		companyId: null,
		role: "SRE",
		location: null,
		salary: null,
		status: "saved",
		closedReason: null,
		resumeId: null,
		coverLetterId: null,
		sentResumeVersionId: null,
		sentCheckScore: null,
		sentCoverLetterVersionId: null,
		source: null,
		tags: [],
		sourceUrl: null,
		jobDescription: null,
		postingSource: null,
		closesAt: null,
		postingCheckedAt: null,
		postingClosedAt: null,
		requirements: [],
		matchScore: null,
		aiMetadata: null,
		notes: null,
		foundBy: null,
		searchFit: null,
		searchNotes: null,
		searchAt: null,
		targetingBuildStatus: null,
		targetingNotes: null,
		targetingFit: null,
		targetingReviews: [],
		targetingPrimaryLane: null,
		targetingSecondaryLane: null,
		targetingAt: null,
		targetingQuestions: [],
		resumeFileUrl: null,
		resumeFileName: null,
		coverLetterUrl: null,
		coverLetterName: null,
		postingFileUrl: null,
		postingFileName: null,
		followUpAt: null,
		followUpNote: null,
		contacts: [],
		activity: [],
		appliedAt: at,
		createdAt: at,
		updatedAt: at,
	});
	const args = { id: "app-1", questionId: "q1", status: "answered", answer: "Onboarded 20+ teams.", factId: "fact-1" };
	const result = await client.callTool({ name: "api_applications_update_question", arguments: args });
	expect(result.isError).toBeFalsy();
	expect(calls.applications.updateQuestion).toHaveBeenCalledWith(args);
	const { tools } = await client.listTools();
	expect(tools.find((tool) => tool.name === "api_applications_update_question")?.description).toContain("topic");
});

it("exposes reviewed fact imports through the API-derived MCP contract", async () => {
	const fact = {
		text: "Engineer at Example",
		category: "experience",
		group: "experience/example",
		source: {
			kind: "import",
			id: `import:v1:${"a".repeat(64)}:experience/0/header/0`,
			quote: "Engineer at Example",
		},
	};
	calls.career.importFacts.mockResolvedValueOnce({
		results: [{ sourceId: fact.source.id, status: "saved", factId: "new-fact" }],
	});
	const result = await client.callTool({ name: "api_career_import_facts", arguments: { facts: [fact] } });
	expect(result.isError).not.toBe(true);
	expect(calls.career.importFacts).toHaveBeenCalledWith({ facts: [fact] });
	expect(result.structuredContent).toMatchObject({ results: [{ status: "saved", factId: "new-fact" }] });
});

it("exposes the account's resume rules: reading is read-only, saving replaces them", async () => {
	const tools = (await client.listTools()).tools;
	expect(tools.find((tool) => tool.name === "api_career_resume_rules")?.annotations).toMatchObject({
		readOnlyHint: true,
		idempotentHint: true,
	});
	expect(tools.find((tool) => tool.name === "api_career_save_resume_rules")?.annotations).toMatchObject({
		readOnlyHint: false,
		destructiveHint: true,
	});
	const rules = { rejectedClaims: [{ match: "managed a team of 30", why: "It was 12." }], lastPageFill: 0.9 };
	calls.career.saveResumeRules.mockResolvedValueOnce({
		notes: [],
		rejectedClaims: [{ match: "managed a team of 30", regex: false, why: "It was 12.", instead: "" }],
		headlines: [],
		earliestRole: null,
		wordCaps: [],
		lastPageFill: 0.9,
		approvedWordings: [],
		baseResumeId: null,
	});
	const result = await client.callTool({ name: "api_career_save_resume_rules", arguments: rules });
	expect(result.isError).not.toBe(true);
	expect(calls.career.saveResumeRules).toHaveBeenCalledWith(expect.objectContaining({ lastPageFill: 0.9 }));
	const save = tools.find((tool) => tool.name === "api_career_save_resume_rules");
	expect(save?.inputSchema.properties).toHaveProperty("expected");
	expect(save?.inputSchema.required ?? []).not.toContain("expected");
});

it("starts a review of the sent resume, as a write that reaches the user's AI connections", async () => {
	const tool = (await client.listTools()).tools.find(({ name }) => name === "api_career_start_interview_review");
	expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
	const run = {
		id: "run-1",
		applicationId: "app-1",
		procedure: "interview-prep",
		status: "queued",
		pauseReason: null,
		error: null,
		attempts: 0,
		createdAt: new Date(0),
		updatedAt: new Date(0),
	};
	calls.career.startInterviewReview.mockResolvedValueOnce(run);
	const args = { applicationId: "app-1", interviewId: "interview-1" };
	const result = await client.callTool({ name: "api_career_start_interview_review", arguments: args });
	expect(result.isError).not.toBe(true);
	expect(result.structuredContent).toMatchObject({ id: "run-1", status: "queued" });
	expect(calls.career.startInterviewReview).toHaveBeenCalledWith(expect.objectContaining(args));
});

it("drafts a message to a contact and records that it was sent, saying that neither sends anything", async () => {
	const tools = (await client.listTools()).tools;
	const tool = (name: string) => tools.find((entry) => entry.name === name);
	const [draftTool, sentTool] = [tool("api_career_draft_outreach"), tool("api_career_mark_outreach_sent")];
	expect(draftTool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
	expect(sentTool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: false });
	for (const entry of [draftTool, sentTool]) expect(entry?.description).toMatch(/Nothing is sent/);

	const item = {
		id: "item-1",
		userId: "owner-1",
		applicationId: "app-1",
		interviewId: null,
		jobId: null,
		aiOperationId: null,
		title: "Robin Ashgrove",
		data: {
			kind: "outreach",
			contactId: "contact-1",
			name: "Robin Ashgrove",
			intent: "team",
			linkedin: "Hi Robin",
			email: { subject: "Hello", body: "Hi Robin" },
			sent: null,
		},
		evidence: { factIds: [], storyIds: [] },
		inputVersion: "v",
		createdAt: new Date(0),
		updatedAt: new Date(0),
	};
	calls.career.draftOutreach.mockResolvedValueOnce(item);
	const draft = { applicationId: "app-1", contactId: "contact-1", intent: "team" };
	const drafted = await client.callTool({ name: "api_career_draft_outreach", arguments: draft });
	expect(drafted.isError).not.toBe(true);
	expect(drafted.structuredContent).toMatchObject({ id: "item-1", data: item.data });
	expect(calls.career.draftOutreach).toHaveBeenCalledWith(expect.objectContaining(draft));

	const sent = { at: "2026-12-22T10:00:00.000Z", channel: "email", text: "Hi Robin" };
	calls.career.markOutreachSent.mockResolvedValueOnce({ ...item, data: { ...item.data, sent } });
	const marked = await client.callTool({
		name: "api_career_mark_outreach_sent",
		arguments: { id: "item-1", channel: "email", text: "Hi Robin", followUpAt: "2026-12-29T00:00:00Z" },
	});
	expect(marked.isError).not.toBe(true);
	expect(marked.structuredContent).toMatchObject({ data: { sent } });
	expect(calls.career.markOutreachSent).toHaveBeenCalledWith(
		expect.objectContaining({ id: "item-1", channel: "email", followUpAt: new Date("2026-12-29T00:00:00Z") }),
	);
});

it("exposes the runs an outside agent needs: read a run, resume, retry and cancel", async () => {
	const tools = (await client.listTools()).tools;
	const annotations = (name: string) => tools.find((tool) => tool.name === name)?.annotations;
	expect(annotations("api_runs_get")).toMatchObject({ readOnlyHint: true, idempotentHint: true });
	expect(annotations("api_runs_for_application")).toMatchObject({ readOnlyHint: true, idempotentHint: true });
	expect(annotations("api_runs_resume")).toMatchObject({
		readOnlyHint: false,
		destructiveHint: false,
		openWorldHint: true,
	});
	expect(annotations("api_runs_retry")).toMatchObject({
		readOnlyHint: false,
		destructiveHint: true,
		openWorldHint: true,
	});
	expect(annotations("api_runs_cancel")).toMatchObject({ readOnlyHint: false, destructiveHint: true });
	for (const [name, call, args] of [
		["api_runs_resume", calls.runs.resume, { id: "run-1", input: "Platform" }],
		["api_runs_retry", calls.runs.retry, { id: "run-1" }],
		[
			"api_runs_resume",
			calls.runs.resume,
			{ id: "run-1", model: { role: "reviewer", letter: "C", connectionId: "other", attempts: 2 } },
		],
		[
			"api_runs_retry",
			calls.runs.retry,
			{ id: "run-1", model: { role: "writer", connectionId: "other", attempts: 2 } },
		],
		["api_runs_cancel", calls.runs.cancel, { id: "run-1" }],
	] as const) {
		call.mockResolvedValueOnce(undefined);
		const result = await client.callTool({ name, arguments: args });
		expect(result.isError, name).not.toBe(true);
		expect(call).toHaveBeenCalledWith(expect.objectContaining(args));
	}
});

it("hands account deletion to browser settings without invoking the API", async () => {
	const result = await client.callTool({ name: "api_auth_delete_account", arguments: {} });
	expect(result.isError).not.toBe(true);
	expect(result.structuredContent).toMatchObject({ action: "auth.deleteAccount", requiresBrowser: true });
	expect(new URL((result.structuredContent as { url: string }).url).pathname).toBe("/dashboard/settings/account");
	expect(calls.auth.deleteAccount).not.toHaveBeenCalled();
});

it("rejects misspelled settings arguments and keeps legacy page names on current routes", async () => {
	const invalid = await client.callTool({ name: "open_account_settings", arguments: { section: "api-keys" } });
	expect(invalid.isError).toBe(true);
	expect(JSON.stringify(invalid.content)).toContain("section");
	for (const [page, path] of Object.entries({
		account: "/dashboard/settings/account",
		profile: "/dashboard/settings/account",
		security: "/dashboard/settings/account#security",
		authentication: "/dashboard/settings/account#security",
		preferences: "/dashboard/settings/preferences",
		ai: "/dashboard/settings/ai",
		"api-keys": "/dashboard/settings/ai#api-keys",
		"connected-applications": "/dashboard/settings/ai#connected-applications",
	})) {
		const result = await client.callTool({ name: "open_account_settings", arguments: { page } });
		expect(result.isError).not.toBe(true);
		const url = new URL((result.structuredContent as { url: string }).url);
		expect(url.pathname + url.hash).toBe(path);
	}
});

it("discovers API-derived contracts and exchanges native files and dates through the SDK", async () => {
	// discovery.test.ts proves the SDK listing equals the server card, so read the cheaper card here.
	const { tools } = buildMcpServerCard("1.0.0");
	expect(tools.find((tool) => tool.name === "api_resume_list_versions")?.outputSchema).toBeDefined();
	expect(tools.find((tool) => tool.name === "update_resume")?.inputSchema.properties?.data).toBeDefined();
	calls.resume.listVersions.mockResolvedValueOnce([
		{ id: "version-1", kind: "named", name: "Submitted", createdAt: new Date("2026-09-15T10:00:00Z") },
	]);
	const versions = await client.callTool({ name: "api_resume_list_versions", arguments: { resumeId: "resume-1" } });
	expect(versions.isError).not.toBe(true);
	expect(versions.structuredContent).toMatchObject({ items: [{ createdAt: "2026-09-15T10:00:00.000Z" }] });

	calls.rest.fileUpload.mockImplementationOnce(async ({ file }: { file: File }) => {
		expect(file).toBeInstanceOf(File);
		expect(await file.text()).toBe("%PDF-file-content");
		return {
			url: "https://resume.example/api/uploads/owner-1/pictures/input.pdf",
			path: "uploads/owner-1/pictures/input.pdf",
			contentType: "application/pdf",
		};
	});
	const uploaded = await client.callTool({
		name: "api_rest_file_upload",
		arguments: {
			file: {
				name: "input.pdf",
				contentType: "application/pdf",
				dataBase64: Buffer.from("%PDF-file-content").toString("base64"),
			},
		},
	});
	expect(uploaded.isError).not.toBe(true);

	calls.resume.getById.mockResolvedValueOnce({ id: "resume-1" });
	const exported = await client.callTool({
		name: "api_rest_document_exports_resume",
		arguments: { id: "resume-1", format: "pdf" },
	});
	expect(exported.isError).not.toBe(true);
	expect(exported.structuredContent).toMatchObject({ requiresAuthentication: true });
	const descriptor = exported.structuredContent as { url: string };
	expect(new URL(descriptor.url).pathname).toBe("/api/openapi/resumes/resume-1/exports/pdf");
	expect(calls.rest.documentExports.resume).not.toHaveBeenCalled();
	calls.resume.getById.mockRejectedValueOnce(new ORPCError("NOT_FOUND"));
	expect(
		(
			await client.callTool({
				name: "api_rest_document_exports_resume",
				arguments: { id: "foreign-resume", format: "pdf" },
			})
		).isError,
	).toBe(true);
});

it("rejects foreign and traversing file references before reading storage or invoking the API", async () => {
	for (const storagePath of ["uploads/other-user/pictures/private.pdf", "uploads/owner-1/pictures/../private.pdf"]) {
		const result = await client.callTool({
			name: "api_rest_file_upload",
			arguments: { file: { name: "input.pdf", contentType: "application/pdf", storagePath } },
		});
		expect(result.isError).toBe(true);
		expect(result.content).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: "text", text: expect.stringContaining("uploaded by this account") }),
			]),
		);
	}
	expect(storage.read).not.toHaveBeenCalled();
	expect(calls.rest.fileUpload).not.toHaveBeenCalled();
});

it("exchanges custom application lane contracts and dates through the SDK", async () => {
	const lane = {
		id: "lane-take-home",
		category: "interview",
		label: "Take-home assignment",
		color: "#336699",
		position: 6,
		systemKey: null,
		closedReason: null,
		retiredAt: new Date("2026-10-29T12:00:00Z"),
	};
	calls.applications.lanes.get.mockResolvedValueOnce({ revision: 3, lanes: [lane] });
	const pipeline = await client.callTool({ name: "api_applications_lanes_get", arguments: {} });
	expect(pipeline.isError).not.toBe(true);
	expect(pipeline.structuredContent).toMatchObject({
		revision: 3,
		lanes: [{ id: "lane-take-home", category: "interview", retiredAt: "2026-10-29T12:00:00.000Z" }],
	});

	const invalidColor = await client.callTool({
		name: "api_applications_lanes_create",
		arguments: { expectedRevision: 3, label: "Assessment", category: "interview", color: "url(unsafe)" },
	});
	expect(invalidColor.isError).toBe(true);
	expect(calls.applications.lanes.create).not.toHaveBeenCalled();

	calls.applications.list.mockResolvedValueOnce([]);
	await client.callTool({ name: "list_applications", arguments: { laneId: "lane-take-home" } });
	expect(calls.applications.list).toHaveBeenCalledWith(expect.objectContaining({ laneId: "lane-take-home" }));

	calls.applications.priorNoResponse.mockResolvedValueOnce([
		{ id: "application-old", company: "Fictional Labs", role: "Engineer", at: new Date("2026-09-01T12:00:00Z") },
	]);
	const prior = await client.callTool({
		name: "api_applications_prior_no_response",
		arguments: { company: "Fictional Labs" },
	});
	expect(prior.isError).not.toBe(true);
	expect(prior.structuredContent).toMatchObject({ items: [{ at: "2026-09-01T12:00:00.000Z" }] });
});

it("offers no letter draft option whose events aren't text", async () => {
	const { tools } = await client.listTools();
	const draft = tools.find((tool) => tool.name === "api_cover_letters_draft");
	expect(Object.keys(draft?.inputSchema.properties ?? {}).sort()).toEqual(["id", "previous", "variant"]);
	expect(draft?.description).not.toContain("include");
	calls.coverLetters.draft.mockClear();
	const refused = await client.callTool({
		name: "api_cover_letters_draft",
		arguments: { id: "letter-1", variant: "draft", includeRewrite: true },
	});
	expect(refused.isError).toBe(true);
	expect(calls.coverLetters.draft).not.toHaveBeenCalled();
});

it("collects streaming drafts within the documented bound and closes the producer when truncated", async () => {
	let closed = false;
	calls.coverLetters.draft.mockImplementationOnce(async function* () {
		try {
			yield "Draft introduction";
			yield "x".repeat(500_000);
		} finally {
			closed = true;
		}
	});
	const result = await client.callTool({
		name: "api_cover_letters_draft",
		arguments: { id: "letter-1", variant: "draft" },
	});
	expect(result.isError).not.toBe(true);
	expect(result.structuredContent).toEqual({ events: ["Draft introduction"], truncated: true });
	expect(closed).toBe(true);
});

it("embeds actual resume JSON in prompts and propagates inaccessible-document errors", async () => {
	const data = { basics: { name: "Morgan Lee" }, summary: { content: "Verified content" } };
	calls.resume.getById.mockResolvedValueOnce({ data });
	const prompt = await client.getPrompt({ name: "review_resume", arguments: { id: "resume-1" } });
	const resource = prompt.messages.find(
		(message) => message.content.type === "resource" && message.content.resource.uri === "resume://resume-1",
	)?.content;
	expect(resource?.type).toBe("resource");
	if (resource?.type !== "resource" || !("text" in resource.resource)) throw new Error("Prompt lacks resume JSON");
	expect(JSON.parse(resource.resource.text)).toEqual(data);
	calls.resume.getById.mockRejectedValueOnce(new ORPCError("NOT_FOUND"));
	await expect(client.getPrompt({ name: "review_resume", arguments: { id: "foreign-resume" } })).rejects.toThrow();
	calls.resume.getById.mockRejectedValueOnce(new Error("credential secret"));
	await expect(client.getPrompt({ name: "review_resume", arguments: { id: "resume-1" } })).rejects.not.toThrow(
		"credential secret",
	);
});

it("exposes account-owned Directory reads and marks erasure as destructive", async () => {
	calls.directory.companies.mockResolvedValueOnce([]);
	const result = await client.callTool({ name: "api_directory_companies", arguments: {} });
	expect(result.isError).not.toBe(true);
	expect(calls.directory.companies).toHaveBeenCalledWith({});
	const tools = await client.listTools();
	expect(tools.tools.find((tool) => tool.name === "api_directory_delete_all_contacts")?.annotations).toMatchObject({
		readOnlyHint: false,
		destructiveHint: true,
	});
});

it("keeps private profiles and derived upload bytes out of MCP exports", async () => {
	const { tools } = buildMcpServerCard("1.0.0");
	expect(tools.some((tool) => /application_profile/.test(tool.name))).toBe(false);
	expect(tools.find((tool) => tool.name === "api_auth_export_data")?.description).toContain("Settings → Profile");
	expect(tools.find((tool) => tool.name === "api_auth_export_data")?.inputSchema.properties).not.toHaveProperty(
		"includeUploads",
	);
	calls.auth.exportData.mockResolvedValueOnce({
		exportedAt: "2030-01-01T00:00:00Z",
		user: {},
		resumes: [],
		coverLetters: [],
		applications: [],
		career: {},
		applicationProfile: { data: { email: "PRIVATE-PROFILE@example.test" } },
		uploads: {
			files: [{ key: "uploads/owner/pictures/PRIVATE-PROFILE.png", base64: "PRIVATE-PROFILE-BYTES" }],
			skipped: [],
		},
	});
	const result = await client.callTool({ name: "api_auth_export_data", arguments: {} });
	expect(result.isError).not.toBe(true);
	expect(result.structuredContent).toMatchObject({ resumes: [], applications: [] });
	expect(JSON.stringify(result)).not.toContain("PRIVATE-PROFILE");
	expect(result.structuredContent).not.toHaveProperty("applicationProfile");
	expect(result.structuredContent).not.toHaveProperty("uploads");
	expect(calls.auth.exportData).toHaveBeenLastCalledWith({ includeUploads: false });
	calls.auth.exportData.mockClear();
	const denied = await client.callTool({ name: "api_auth_export_data", arguments: { includeUploads: true } });
	expect(denied.isError).toBe(true);
	expect(calls.auth.exportData).not.toHaveBeenCalled();
});

it("exposes explicit discovery context consent and blocks delegated read-only AI/triage", async () => {
	const input = {
		providerId: "synthetic",
		recipientVersion: "a".repeat(64),
		resumeId: null,
		includeKnowledge: true,
		locale: "en-US",
	};
	const { recipientVersion: _version, ...missingVersion } = input;
	for (const args of [missingVersion, { ...input, recipientVersion: "invalid" }])
		expect((await client.callTool({ name: "api_career_suggest_target_roles", arguments: args })).isError).toBe(true);
	expect(calls.career.suggestTargetRoles).not.toHaveBeenCalled();
	calls.career.suggestTargetRoles.mockResolvedValueOnce({ suggestions: [] });
	const result = await client.callTool({ name: "api_career_suggest_target_roles", arguments: input });
	expect(result.isError).not.toBe(true);
	expect(calls.career.suggestTargetRoles).toHaveBeenCalledWith(input);
	const limited = new McpServer({ name: "limited-discovery", version: "1.0.0" });
	const limitedClient = new Client({ name: "limited", version: "1.0.0" });
	registerParityTools(limited, calls as unknown as RouterClient<typeof MCP_ROUTER>, new Headers(), {
		authentication: {
			user: {
				id: "owner-1",
				name: "Owner",
				email: "owner@example.test",
				emailVerified: true,
				createdAt: new Date(0),
				updatedAt: new Date(0),
			},
			method: "bearer",
			permissions: ["read"],
		},
		resHeaders: new Headers(),
		locale: "en-US",
		trustedClient: "127.0.0.1",
	});
	const [a, b] = InMemoryTransport.createLinkedPair();
	try {
		await limited.connect(b);
		await limitedClient.connect(a);
		for (const [name, args] of [
			["api_career_suggest_target_roles", input],
			["api_career_track_opportunity", { id: "role" }],
			["api_career_dismiss_opportunity", { id: "role" }],
		] as const) {
			expect((await limitedClient.callTool({ name, arguments: args })).isError).toBe(true);
		}
		expect(calls.career.suggestTargetRoles).toHaveBeenCalledTimes(1);
		expect(calls.career.trackOpportunity).not.toHaveBeenCalled();
		expect(calls.career.dismissOpportunity).not.toHaveBeenCalled();
	} finally {
		await limitedClient.close();
		await limited.close();
	}
});
