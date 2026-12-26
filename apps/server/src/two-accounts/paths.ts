import type { Entry, Ids, Make } from "./entries";
import { createResumePdfDownloadUrl } from "@reactive-resume/api/features/resume/export";
import { MCP_TOOL_NAME as T } from "@reactive-resume/mcp";
import { open, own, owned } from "./entries";
import { ATTACHMENT_FILE, PDF_FILE, PICTURE_FILE, resumeData } from "./fixture";
import { base64, byId, GONE, procedures, text } from "./table";

/** One HTTP request: signed in with the browser's cookie, or with an API key. */
export type Web = {
	path: string;
	method?: string;
	body?: object;
	headers?: Record<string, string>;
	/** The address it's sent to, where that isn't the app's own. */
	origin?: string;
	key?: boolean;
};

const get = (path: string, query: Record<string, string> = {}): Web => ({
	path: Object.keys(query).length ? `${path}?${new URLSearchParams(query).toString()}` : path,
});
const post = (path: string, body: object = {}): Web => ({ path, method: "POST", body });
const pathOf = (url: string) => new URL(url).pathname + new URL(url).search;

const SHARED = "Alice made this resume public.";
const VIEWS = ["resume_statistics", "resume_statistics_daily"];
/** An address answered from files or settings, with nothing of an account in it. */
const plain = (path: string, code?: string) =>
	open("The same for everyone: nothing of an account is read.", { input: () => get(path), ...(code ? { code } : {}) });
/** Alice's resumes that no visitor may read, at an address made from their slug. */
const unshared = (address: (slug: string) => string, expected: { code?: string; answers?: string }) =>
	["resume", "trashed", "archived"].map((slug) => ({ input: () => get(address(slug)), ...expected }));
const download = (format: string) =>
	open("A visitor downloads a shared resume.", [
		{
			input: () => get(`/api/resumes/alice/shared/${format}`),
			shares: SHARED,
			counts: VIEWS,
			keepsFiles: "uploads/alice/pdfs/alice-shared/",
		},
		...unshared((slug) => `/api/resumes/alice/${slug}/${format}`, { code: "NOT_FOUND" }),
		{
			input: () => get(`/api/resumes/alice/protected/${format}`),
			// The Word file isn't offered for this one at all.
			code: format === "pdf" ? "UNAUTHORIZED" : "NOT_FOUND",
		},
	]);
const upload = (prefix: string) => owned((id) => get(`${prefix}/${id(PDF_FILE)}`), { nobody: "NOT_FOUND" });
const picture = (prefix: string) =>
	open("Profile pictures show on shared resumes, so whoever has the address sees one. Nothing else opens.", [
		{ input: (id) => get(`${prefix}/${id(PICTURE_FILE).replace("bob", "alice")}`), shares: "It is a picture." },
		{ input: () => get(`${prefix}/uploads/alice/agent/thread/attachment`), code: "NOT_FOUND" },
		{
			input: (id) => get(`${prefix}/uploads/bob/..%2F${id(PDF_FILE).replace("uploads/bob", "alice")}`),
			code: "NOT_FOUND",
		},
	]);

/**
 * Every address the server answers outside the API's router, by its route. A note in brackets tells two entries of one
 * route apart.
 */
export const paths: Record<string, Entry> = {
	"/api/rpc/*": owned([(id) => post("/api/rpc/resume/getById", { json: { id: id("resume") } })]),
	"/api/rpc/* (the assistant's stream)": owned([
		(id) =>
			post("/api/rpc/agent/messages/send", {
				json: {
					threadId: id("thread"),
					message: { id: "new", role: "user", parts: [{ type: "text", text }] },
				},
			}),
		(id) => post("/api/rpc/agent/messages/resume", { json: { threadId: id("thread") } }),
	]),
	"/api/openapi/*": owned([
		(id) => ({ ...get(`/api/openapi/resumes/${id("resume")}`), key: true }),
		(id) => ({ ...get(`/api/openapi/resumes/${id("resume")}/exports/pdf`), key: true }),
		(id) => ({ ...get(`/api/openapi/applications/${id("app")}`), key: true }),
	]),
	"/api/openapi/resumes/pdf-renders": own(() => ({
		...post("/api/openapi/resumes/pdf-renders", { data: resumeData("bob", "render") }),
		key: true,
	})),
	"/api/openapi/cover-letters/pdf-renders": own(async (_id, { client }) => {
		const { name, content, recipient, style } = await client.coverLetters.getById({ id: "bob-letter" });
		return {
			...post("/api/openapi/cover-letters/pdf-renders", { letter: { name, content, recipient, style } }),
			key: true,
		};
	}),

	"/api/uploads/*": upload("/api"),
	"/api/uploads/* (pictures)": picture("/api"),
	"/uploads/*": upload(""),
	"/uploads/* (pictures)": picture(""),
	"/api/storage/stage": open("Only on for a deployment that stages large uploads elsewhere.", {
		input: () => post("/api/storage/stage", { path: "/api/rpc/resume/getById", size: 1 }),
		code: "NOT_FOUND",
	}),

	"/api/resumes/:id/pdf": open("Whoever holds a signed link downloads the resume it names, for a few minutes.", [
		{
			input: () => get(pathOf(createResumePdfDownloadUrl({ resumeId: "alice-resume", userId: "alice" }).url)),
			shares: "Alice made this link.",
		},
		{ input: () => get("/api/resumes/alice-resume/pdf"), code: "UNAUTHORIZED" },
		{
			// Bob's own link, with the resume in its address changed.
			input: () => {
				const link = createResumePdfDownloadUrl({ resumeId: "bob-resume", userId: "bob" });
				return get(pathOf(link.url).replace("bob-resume", "alice-resume"));
			},
			code: "UNAUTHORIZED",
		},
		{
			input: () => get(pathOf(createResumePdfDownloadUrl({ resumeId: "alice-resume", userId: "bob" }).url)),
			code: "NOT_FOUND",
		},
	]),
	"/api/resumes/:username/:slug/pdf": download("pdf"),
	"/api/resumes/:username/:slug/docx": download("docx"),
	"/cards/:username/:file{.+\\.png}": open(
		"The link preview of a shared resume. The picture can't be read here, so its test is that others get the banner.",
		[
			...unshared((slug) => `/cards/alice/${slug}.png`, { answers: "/opengraph/banner.jpg" }),
			{ input: () => get("/cards/alice/protected.png"), answers: "/opengraph/banner.jpg" },
		],
	),
	"/:username/:slug": open("The web page of a shared resume.", [
		{ input: () => get("/alice/shared"), shares: SHARED, counts: VIEWS },
		...unshared((slug) => `/alice/${slug}`, { code: "NOT_FOUND" }),
		{ input: () => get("/alice/protected"), code: "UNAUTHORIZED" },
		{
			// Bob's own preview link, at the address of Alice's resume.
			input: async (_id, { bob }) => {
				const url = await bob.resume.previewUrl({ id: "bob-resume" });
				return get(pathOf(url).replace("/bob/", "/alice/"));
			},
			code: "NOT_FOUND",
		},
	]),
	"/:username": open("The web page of the resume an account shows first.", [
		{ input: () => get("/alice"), shares: SHARED, counts: VIEWS },
	]),
	"/* (a custom domain)": open("The account's own domain opens the resume it shows first.", [
		{ input: () => ({ ...get("/"), origin: "https://alice.example.test" }), shares: SHARED, counts: VIEWS },
		{ input: () => ({ ...get("/resume"), origin: "https://alice.example.test" }), answers: "/resume" },
	]),
	"/sitemaps/:page{resumes-[0-9]+\\.xml}": open("The resumes their owners let search engines list.", {
		input: () => get("/sitemaps/resumes-1.xml"),
		shares: "Alice lets search engines list this one.",
	}),

	"/api/internal/traefik": open("The proxy reads every custom domain with a secret of the deployment.", {
		input: () => get("/api/internal/traefik", { service: "app@docker" }),
		code: "NOT_FOUND",
	}),
	"/api/career/run": open("The deployment's clock runs due jobs with a secret; off without one.", {
		input: () => post("/api/career/run"),
		code: "NOT_FOUND",
	}),
	"/api/auth/oauth": open("Goes on with a sign-in to another app, for whoever is signed in.", {
		input: () => get("/api/auth/oauth"),
	}),

	"/api/auth/*": open("Every address below it has its own entry in `authPaths`.", { input: () => get("/api/auth/ok") }),
	"/mcp/*": open("Every tool, resource and prompt has its own entry in `tools` and `resources`.", {
		input: () => get("/mcp"),
		code: "METHOD_NOT_SUPPORTED",
	}),

	"/api/health": plain("/api/health"),
	"/schema.json": plain("/schema.json"),
	"/openapi.json": plain("/openapi.json"),
	"/robots.txt": plain("/robots.txt"),
	"/llms.txt": plain("/llms.txt"),
	"/sitemap.xml": plain("/sitemap.xml"),
	"/sitemaps/pages.xml": plain("/sitemaps/pages.xml"),
	"/": plain("/"),
	"/index.html": plain("/index.html"),
	"/*": plain("/dashboard"),
	"/auth/*": plain("/auth/login"),
	"/.well-known/*": plain("/.well-known/nothing", "NOT_FOUND"),
	"/.well-known/ai-catalog.json": plain("/.well-known/ai-catalog.json"),
	"/.well-known/api-catalog": plain("/.well-known/api-catalog"),
	"/.well-known/apple-app-site-association": plain("/.well-known/apple-app-site-association"),
	"/.well-known/ard.json": plain("/.well-known/ard.json"),
	"/.well-known/assetlinks.json": plain("/.well-known/assetlinks.json"),
	"/.well-known/integrations.json": plain("/.well-known/integrations.json"),
	"/.well-known/mcp/server-card.json": plain("/.well-known/mcp/server-card.json"),
	"/.well-known/oauth-authorization-server/*": plain("/.well-known/oauth-authorization-server"),
	"/.well-known/oauth-protected-resource/*": plain("/.well-known/oauth-protected-resource"),
	"/.well-known/openai-apps-challenge": plain("/.well-known/openai-apps-challenge", "NOT_FOUND"),
	"/.well-known/openid-configuration": plain("/.well-known/openid-configuration"),
};

const auth = (path: string) => `/api/auth${path}`;
const mine = (path: string) => own(() => get(auth(path)));
const PROOF = "Takes a password, code, token or signature that is itself the proof, and no ID of an account's things.";
const SELF = "Changes only the account that is signed in, and takes no ID.";
const NOT_ADMIN = ["FORBIDDEN", "Neither account is an administrator."] as [string, string];
const admin = (path: string, body: object = {}) =>
	owned((id) => post(auth(path), { userId: id("user"), ...body }), { control: NOT_ADMIN, refuses: "FORBIDDEN" });
const client = (path: string, more: object = {}) =>
	owned((id) => post(auth(path), { client_id: id("client"), ...more }), { refuses: "UNAUTHORIZED" });
const linked = (code: string) => ({
	control: [code, "No sign-in provider is set up here, which it finds after the account."] as [string, string],
	refuses: "ACCOUNT_NOT_FOUND",
});

/** Every address of the sign-in library, under `/api/auth`: an entry, or why it can't reach another account's things. */
export const authPaths: Record<string, Entry | string> = {
	"/sign-in/social": PROOF,
	"/sign-in/email": PROOF,
	"/sign-in/username": PROOF,
	"/sign-in/anonymous": "Starts a new account of its own.",
	"/sign-up/email": "Starts a new account of its own.",
	"/callback/:id": PROOF,
	"/reset-password": PROOF,
	"/reset-password/:token": PROOF,
	"/verify-password": PROOF,
	"/verify-email": PROOF,
	"/delete-user/callback": PROOF,
	"/oauth2/token": PROOF,
	"/oauth2/client/rotate-keys": PROOF,
	"/oauth2/introspect": PROOF,
	"/oauth2/revoke": PROOF,
	"/oauth2/end-session": PROOF,
	"/oauth2/end-session/confirm": PROOF,
	"/oauth2/public-client-prelogin": PROOF,
	"/passkey/generate-authenticate-options": PROOF,
	"/passkey/verify-authentication": PROOF,
	"/two-factor/verify-totp": PROOF,
	"/two-factor/send-otp": PROOF,
	"/two-factor/verify-otp": PROOF,
	"/two-factor/verify-backup-code": PROOF,
	"/request-password-reset": "Takes an email address and answers the same whether an account has it.",
	"/send-verification-email": "Takes an email address and answers the same whether an account has it.",
	"/is-username-available": "Says whether a public username is taken.",
	"/sign-out": SELF,
	"/change-email": SELF,
	"/change-password": SELF,
	"/update-session": SELF,
	"/delete-user": SELF,
	"/revoke-sessions": SELF,
	"/revoke-other-sessions": SELF,
	"/link-social": SELF,
	"/passkey/generate-register-options": SELF,
	"/passkey/verify-registration": SELF,
	"/two-factor/get-totp-uri": SELF,
	"/two-factor/generate-backup-codes": SELF,
	"/two-factor/enable": SELF,
	"/two-factor/disable": SELF,
	"/admin/stop-impersonating": SELF,
	"/oauth2/authorize": SELF,
	"/oauth2/consent": SELF,
	"/oauth2/continue": SELF,
	"/oauth2/register": "Adds a new client.",
	"/oauth2/create-client": "Adds a new client.",
	"/ok": "Says the library runs.",
	"/error": "A page with an error's text.",
	"/reference": "The library's own API reference.",
	"/open-api/generate-schema": "The library's own API reference.",
	"/jwks": "The server's public keys.",

	"/get-session": own(() => get(auth("/get-session")), { nobody: "OK" }),
	"/list-sessions": mine("/list-sessions"),
	"/list-accounts": mine("/list-accounts"),
	"/passkey/list-user-passkeys": mine("/passkey/list-user-passkeys"),
	"/api-key/list": mine("/api-key/list"),
	"/oauth2/get-clients": mine("/oauth2/get-clients"),
	"/oauth2/get-consents": mine("/oauth2/get-consents"),
	"/oauth2/userinfo": own(() => get(auth("/oauth2/userinfo")), {
		control: ["UNAUTHORIZED", "Takes an access token and no cookie."],
	}),
	"/update-user": own(() => post(auth("/update-user"), { name: "Bobby" })),

	"/revoke-session": owned((id) => post(auth("/revoke-session"), { token: id("session-token") }), {
		ignores: { "session-token": GONE },
	}),
	"/unlink-account": owned((id) => post(auth("/unlink-account"), { accountId: id("account") }), {
		refuses: "ACCOUNT_NOT_FOUND",
	}),
	"/get-access-token": owned(
		(id) => post(auth("/get-access-token"), { accountId: id("account") }),
		linked("PROVIDER_NOT_SUPPORTED"),
	),
	"/refresh-token": owned(
		(id) => post(auth("/refresh-token"), { accountId: id("account") }),
		linked("PROVIDER_NOT_SUPPORTED"),
	),
	"/account-info": owned(
		(id) => get(auth("/account-info"), { accountId: id("account") }),
		linked("PROVIDER_NOT_CONFIGURED"),
	),
	"/passkey/delete-passkey": owned((id) => post(auth("/passkey/delete-passkey"), { id: id("passkey") }), {
		refuses: "UNAUTHORIZED",
	}),
	"/passkey/update-passkey": owned((id) => post(auth("/passkey/update-passkey"), { id: id("passkey"), name: "New" }), {
		refuses: "UNAUTHORIZED",
	}),
	"/api-key/create": owned((id) => post(auth("/api-key/create"), { name: "New", userId: id("user") }), {
		control: ["UNAUTHORIZED", "Only the server itself may name the account a key is for."],
		refuses: "UNAUTHORIZED",
	}),
	"/api-key/create (for oneself)": own(() => post(auth("/api-key/create"), { name: "New" })),
	"/api-key/get": owned((id) => get(auth("/api-key/get"), { id: id("api-key") })),
	"/api-key/update": owned((id) => post(auth("/api-key/update"), { keyId: id("api-key"), name: "New" })),
	"/api-key/delete": owned((id) => post(auth("/api-key/delete"), { keyId: id("api-key") })),

	"/oauth2/get-client": owned((id) => get(auth("/oauth2/get-client"), { client_id: id("client") }), {
		refuses: "UNAUTHORIZED",
	}),
	"/oauth2/public-client": open("The consent screen names the app that asks, for whoever is signed in.", {
		input: (id) => get(auth("/oauth2/public-client"), { client_id: id("client").replace("bob", "alice") }),
		shares: "A client's name and address are public.",
		nobody: "UNAUTHORIZED",
	}),
	"/oauth2/update-client": client("/oauth2/update-client", { update: { client_name: "New" } }),
	"/oauth2/client/rotate-secret": client("/oauth2/client/rotate-secret"),
	"/oauth2/delete-client": client("/oauth2/delete-client"),
	"/oauth2/get-consent": owned((id) => get(auth("/oauth2/get-consent"), { id: id("consent") }), {
		refuses: "UNAUTHORIZED",
	}),
	"/oauth2/update-consent": owned(
		(id) => post(auth("/oauth2/update-consent"), { id: id("consent"), update: { scopes: ["openid"] } }),
		{ refuses: "UNAUTHORIZED" },
	),
	"/oauth2/delete-consent": owned((id) => post(auth("/oauth2/delete-consent"), { id: id("consent") })),

	"/admin/get-user": owned((id) => get(auth("/admin/get-user"), { id: id("user") }), {
		control: NOT_ADMIN,
		refuses: "FORBIDDEN",
	}),
	"/admin/list-users": own(() => get(auth("/admin/list-users")), { control: NOT_ADMIN }),
	"/admin/create-user": own(
		() => post(auth("/admin/create-user"), { email: "new@example.test", name: "New", password: "a new password" }),
		{ control: NOT_ADMIN },
	),
	"/admin/set-role": admin("/admin/set-role", { role: "user" }),
	"/admin/update-user": admin("/admin/update-user", { data: { name: "New" } }),
	"/admin/list-user-sessions": admin("/admin/list-user-sessions"),
	"/admin/ban-user": admin("/admin/ban-user"),
	"/admin/unban-user": admin("/admin/unban-user"),
	"/admin/impersonate-user": admin("/admin/impersonate-user"),
	"/admin/revoke-user-session": owned(
		(id) => post(auth("/admin/revoke-user-session"), { sessionToken: id("session-token") }),
		{ control: NOT_ADMIN, refuses: "FORBIDDEN" },
	),
	"/admin/revoke-user-sessions": admin("/admin/revoke-user-sessions"),
	"/admin/remove-user": admin("/admin/remove-user"),
	"/admin/set-user-password": admin("/admin/set-user-password", { newPassword: "a new password" }),
	"/admin/has-permission": own(() => post(auth("/admin/has-permission"), { permissions: { user: ["list"] } })),
};

/** A tool that only answers a link to the app, where the browser signs in and the API checks the ID. */
const handoff = (input: Make = () => ({}), name?: string) =>
	owned(input, name ? { ignores: { [name]: "Only goes into the link." } } : {});
/** These two hand the procedure a file in a shape it refuses, so they work for nobody. */
const readsNoFile = (procedure: string) =>
	owned((procedures[procedure] as Extract<Entry, { kind: "owned" }>).inputs, {
		control: ["BAD_REQUEST", "The tool hands its procedure a file in a shape that it refuses."],
		refuses: "BAD_REQUEST",
	});

/**
 * Every tool of the MCP server: the procedure whose inputs it takes, or an entry of its own. A tool called `api_…` runs
 * the procedure its name spells and needs no line here.
 */
export const tools: Record<string, Entry | string> = {
	[T.listResumes]: "resume.list",
	[T.listResumeTags]: "resume.tags.list",
	[T.getResume]: "resume.getById",
	[T.downloadResumePdf]: byId("resume"),
	[T.createResume]: "resume.create",
	[T.importResume]: "resume.import",
	[T.duplicateResume]: "resume.duplicate",
	[T.patchResume]: "resume.patch",
	[T.updateResume]: "resume.update",
	[T.deleteResume]: "resume.delete",
	[T.lockResume]: byId("resume"),
	[T.unlockResume]: byId("resume"),
	[T.getResumeStatistics]: "resume.statistics.getById",
	[T.listCoverLetters]: "coverLetters.list",
	[T.readCoverLetter]: "coverLetters.getById",
	[T.createCoverLetter]: "coverLetters.create",
	[T.updateCoverLetter]: "coverLetters.update",
	[T.refreshCoverLetterStyle]: "coverLetters.refreshStyle",
	[T.duplicateCoverLetter]: "coverLetters.duplicate",
	[T.deleteCoverLetter]: "coverLetters.delete",
	[T.exportCoverLetter]: "coverLetters.export",
	[T.importCoverLetter]: "coverLetters.import",
	[T.listApplications]: "applications.list",
	[T.readApplication]: "applications.getById",
	[T.listApplicationTags]: "applications.tags",
	[T.getApplicationStats]: "applications.stats",
	[T.createApplication]: "applications.create",
	[T.updateApplication]: "applications.update",
	[T.addApplicationNote]: "applications.addNote",
	[T.addApplicationInterview]: "applications.addInterview",
	[T.updateApplicationInterview]: "applications.updateInterview",
	[T.updateApplicationTimelineEntry]: "applications.updateTimelineEntry",
	[T.deleteApplicationTimelineEntry]: "applications.deleteTimelineEntry",
	[T.deleteApplication]: "applications.delete",
	[T.bulkUpdateApplications]: "applications.bulkUpdate",
	[T.bulkDeleteApplications]: "applications.bulkDelete",
	[T.importApplications]: "applications.import",
	[T.attachApplicationDocument]: owned(
		[{ dataBase64: () => base64(`%PDF-1.4 ${text}`) }, { storagePath: (id: Ids) => id(PDF_FILE) }].map(
			(file) => (id: Ids) => ({
				id: id("app"),
				kind: "resume",
				fileName: "cv.pdf",
				contentType: "application/pdf",
				...Object.fromEntries(Object.entries(file).map(([key, value]) => [key, value(id)])),
			}),
		),
	),
	[T.removeApplicationDocument]: "applications.removeDocument",
	[T.autofillApplicationFromJob]: "applications.ai.autofill",
	[T.scoreApplicationMatch]: "applications.ai.matchScore",
	[T.tailorResumeForApplication]: "applications.ai.tailorResume",
	[T.draftApplicationMessage]: "applications.ai.draftMessage",

	open_account_settings: handoff(),
	api_ai_providers_create: handoff(),
	api_ai_providers_update: handoff(),
	api_web_access_save: handoff(),
	api_resume_get_root: handoff(),
	api_auth_create_api_key: handoff(),
	api_auth_delete_account: handoff(),
	api_resume_set_password: handoff((id) => ({ id: id("resume") }), "resume"),
	api_resume_verify_password: handoff((id) => ({ username: id("user"), slug: "protected" }), "user"),
	api_ai_parse_pdf: readsNoFile("ai.parsePdf"),
	api_ai_parse_docx: readsNoFile("ai.parseDocx"),
	// Takes a file by its storage path, which its procedure doesn't.
	api_agent_attachments_create: owned((id) => ({
		threadId: id("thread"),
		filename: "note.txt",
		mediaType: "text/plain",
		data: { name: "note.txt", contentType: "text/plain", storagePath: id(ATTACHMENT_FILE) },
	})),
	// Records only: it never sends the uploads.
	api_auth_export_data: own(),
};

/** What the MCP server reads by address, and the prompts that open with a resume. */
export const resources: Record<string, Entry> = {
	resume: owned((id) => ({ method: "resources/read", params: { uri: `resume://${id("resume")}` } })),
	"resume-schema": own(() => ({ method: "resources/read", params: { uri: "resume://_meta/schema" } })),
	...Object.fromEntries(
		["build_resume", "improve_resume", "review_resume"].map((name) => [
			name,
			owned((id) => ({ method: "prompts/get", params: { name, arguments: { id: id("resume") } } })),
		]),
	),
};
