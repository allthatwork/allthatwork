import type { Entry, Ids, Make } from "./entries";
import { createResumePdfDownloadUrl } from "@reactive-resume/api/features/resume/export";
import { MCP_TOOL_NAME as T } from "@reactive-resume/mcp";
import { open, own, owned } from "./entries";
import { CRON_SECRET, DOMAINS_SECRET, STAGING } from "./environment";
import { ATTACHMENT_FILE, PASSWORD, PDF_FILE, PICTURE_FILE, resumeData } from "./fixture";
import { base64, byId, GONE, HIDDEN, procedures, text } from "./table";

/** One HTTP request: signed in with the browser's cookie, or with an API key. */
export type Web = {
	path: string;
	method?: string;
	body?: object;
	/** The fields of a form, sent in place of a body. */
	form?: Record<string, string>;
	headers?: Record<string, string>;
	/** The address it's sent to, where that isn't the app's own. */
	origin?: string;
	key?: boolean;
	/** The resume this deployment shows at its root. */
	root?: string;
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
/** How an address refuses: the web answers a resume that needs its password with a plain 401. */
const REFUSAL: Record<string, string> = { NOT_FOUND: "NOT_FOUND", NEED_PASSWORD: "UNAUTHORIZED" };
/** Alice's resumes that no visitor may read, at an address made from their slug, and how each is refused. */
const unshared = (address: (slug: string) => Web) =>
	Object.entries(HIDDEN).map(([slug, code]) => ({ input: () => address(slug), code: REFUSAL[code] ?? code }));
const download = (format: string) =>
	open("A visitor downloads a shared resume.", [
		{
			input: () => get(`/api/resumes/alice/shared/${format}`),
			shares: SHARED,
			counts: VIEWS,
			keepsFiles: "uploads/alice/pdfs/alice-shared/",
		},
		...unshared((slug) => get(`/api/resumes/alice/${slug}/${format}`)),
	]);
/** The password form of a resume's page. Its answer leads back to the page, and says whether the password opened it. */
const unlock = (path: string, password = PASSWORD): Web => ({ path, method: "POST", form: { password } });
const REFUSED_PASSWORD = "?wrong-password";
/** The same resumes as the one a deployment shows at its root. */
const ROOTS = Object.entries(HIDDEN)
	.filter(([slug]) => slug !== "bob-copy")
	.map(([slug, code]) => ({ root: `alice-${slug}`, code }));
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

const DOMAINS = ["/api/internal/traefik", { service: "app@docker" }] as const;
const CLOCK = "/api/career/run";

/** What runs before every route it covers. None of it answers with anything of an account's but the custom domains. */
export const beforeRoutes: Record<string, string> = {
	"/* (1)": "Warns about a proxy that isn't named in the settings.",
	"/* (2)": "Sends the app's own pages from the alias domain to the app's address.",
	"/* (3)": "Opens a custom domain; see `GET /* (a custom domain)`.",
	"/auth/*": "Adds headers to the sign-in pages.",
	"/api/openapi/resumes/pdf-renders": "Limits the size of a request.",
	"/api/openapi/cover-letters/pdf-renders": "Limits the size of a request.",
	"/api/openapi/*": "Limits the size of a request.",
	"/api/rpc/*": "Limits the size of a request.",
	"/api/auth/*": "Limits the size of a request.",
	"/api/storage/stage": "Limits the size of a request.",
};

/**
 * Every address the server answers outside the API's router, with its methods. A note in brackets tells two entries of
 * one address apart.
 */
export const paths: Record<string, Entry> = {
	"ALL /api/rpc/*": owned([(id) => post("/api/rpc/resume/getById", { json: { id: id("resume") } })]),
	"ALL /api/rpc/* (a large request sent ahead)": owned(() => post("/api/rpc/resume/getById"), {
		settings: STAGING,
		headers: (id) => ({ "x-resume-staged-body": id("uuid:8") }),
	}),
	"ALL /api/rpc/* (the assistant's stream)": owned(
		[
			(id) =>
				post("/api/rpc/agent/messages/send", {
					json: {
						threadId: id("thread"),
						message: { id: "new", role: "user", parts: [{ type: "text", text }] },
					},
				}),
			(id) => post("/api/rpc/agent/messages/resume", { json: { threadId: id("thread") } }),
		],
		{ expects: Object.assign([], { 1: ": \n\nevent: done\ndata: {}\n\n" }) },
	),
	"ALL /api/openapi/*": owned([
		(id) => ({ ...get(`/api/openapi/resumes/${id("resume")}`), key: true }),
		(id) => ({ ...get(`/api/openapi/resumes/${id("resume")}/exports/pdf`), key: true }),
		(id) => ({ ...get(`/api/openapi/applications/${id("app")}`), key: true }),
	]),
	"ALL /api/openapi/* (a resume's preview)": own(() => ({
		...post("/api/openapi/resumes/pdf-renders", { data: resumeData("bob", "render") }),
		key: true,
	})),
	"ALL /api/openapi/* (a letter's preview)": own(async (_id, { client }) => {
		const { name, content, recipient, style } = await client.coverLetters.getById({ id: "bob-letter" });
		return {
			...post("/api/openapi/cover-letters/pdf-renders", { letter: { name, content, recipient, style } }),
			key: true,
		};
	}),

	"GET /api/uploads/*": upload("/api"),
	"GET /api/uploads/* (pictures)": picture("/api"),
	"GET /uploads/*": upload(""),
	"GET /uploads/* (pictures)": picture(""),
	"POST /api/storage/stage": own(
		() => post("/api/storage/stage", { path: "/api/rpc/a", contentType: "a/b", size: 1 }),
		{
			settings: STAGING,
			expects: [{ id: "<id>", url: "https://blob.example.test/upload" }],
		},
	),
	"POST /api/storage/stage (off)": open("Only a deployment with a Blob store takes large requests ahead.", {
		input: () => post("/api/storage/stage", { path: "/api/rpc/a", contentType: "a/b", size: 1 }),
		code: "NOT_FOUND",
	}),

	"GET /api/resumes/:id/pdf": open("Whoever holds a signed link downloads the resume it names, for a few minutes.", [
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
	"GET /api/resumes/:username/:slug/pdf": download("pdf"),
	"GET /api/resumes/:username/:slug/docx": download("docx"),
	"GET /cards/:username/:file{.+\\.png}": open(
		"The link preview of a shared resume. The picture can't be read here, so its test is that others get the banner.",
		Object.keys(HIDDEN).map((slug) => ({
			input: () => get(`/cards/alice/${slug}.png`),
			answers: "/opengraph/banner.jpg",
		})),
	),
	"GET,POST /:username/:slug": open("The web page of a shared resume, and its password form.", [
		{ input: () => get("/alice/shared"), shares: SHARED, counts: VIEWS },
		...unshared((slug) => get(`/alice/${slug}`)),
		{
			// Bob's own preview link, at the address of Alice's resume.
			input: async (_id, { bob }) => {
				const url = await bob.resume.previewUrl({ id: "bob-resume" });
				return get(pathOf(url).replace("/bob/resume", "/alice/private"));
			},
			code: "NOT_FOUND",
		},
		{ input: () => unlock("/alice/protected"), shares: "Alice gave out this password." },
		{ input: () => unlock("/alice/protected", "a wrong one"), answers: REFUSED_PASSWORD },
		...Object.keys(HIDDEN)
			.filter((slug) => slug !== "protected")
			.map((slug) => ({ input: () => unlock(`/alice/${slug}`), answers: REFUSED_PASSWORD })),
	]),
	"GET,POST /:username": open("The web page of the resume an account shows first, and its password form.", [
		{ input: () => get("/alice"), shares: SHARED, counts: VIEWS },
		// The one Alice shows first has no password to give.
		{ input: () => unlock("/alice"), answers: REFUSED_PASSWORD },
	]),
	"GET /* (a custom domain)": open("The account's own domain opens the resume it shows first.", [
		{ input: () => ({ ...get("/"), origin: "https://alice.example.test" }), shares: SHARED, counts: VIEWS },
		{ input: () => ({ ...get("/resume"), origin: "https://alice.example.test" }), answers: "/resume" },
	]),
	"GET /sitemaps/:page{resumes-[0-9]+\\.xml}": open("The resumes their owners let search engines list.", {
		input: () => get("/sitemaps/resumes-1.xml"),
		shares: "Alice lets search engines list this one.",
	}),

	"GET /api/internal/traefik": open("The proxy reads every custom domain with a secret of the deployment.", [
		{
			input: () => ({ ...get(...DOMAINS), headers: { "x-provider-secret": DOMAINS_SECRET } }),
			shares: "The secret shows it is the deployment's own proxy.",
			// Each domain notes when the proxy read it.
			counts: ["custom_domain"],
		},
		{ input: () => ({ ...get(...DOMAINS), headers: { "x-provider-secret": "a wrong one" } }), code: "NOT_FOUND" },
		{ input: () => get(...DOMAINS), code: "NOT_FOUND" },
	]),
	"GET,POST /api/career/run": open(
		"The deployment's clock runs what is due for every account with a secret, and answers with totals.",
		["GET", "POST"].flatMap((method) => [
			{
				input: () => ({ path: CLOCK, method, headers: { authorization: `Bearer ${CRON_SECRET}` } }),
				// Trash is emptied after 30 days, and saved postings are checked for being closed, for everyone.
				counts: ["resume", "cover_letter", "application"],
			},
			{
				input: () => ({ path: CLOCK, method, headers: { authorization: "Bearer a wrong one" } }),
				code: "UNAUTHORIZED",
			},
			{ input: () => ({ path: CLOCK, method }), code: "UNAUTHORIZED" },
		]),
	),
	"GET /api/auth/oauth": open("Goes on with a sign-in to another app, for whoever is signed in.", {
		input: () => get("/api/auth/oauth"),
		// It takes no ID. The library finds the sign-in by its own signed query, which this leaves out.
		code: "BAD_REQUEST",
		nobody: "OK",
	}),

	"ALL /api/auth/*": open("Every address below it has its own entry in `authPaths`.", {
		input: () => get("/api/auth/ok"),
	}),
	"ALL /mcp/*": open("Every tool, resource and prompt has its own entry in `tools` and `resources`.", {
		input: () => get("/mcp"),
		code: "METHOD_NOT_SUPPORTED",
	}),

	"GET /api/health": plain("/api/health"),
	"GET /schema.json": plain("/schema.json"),
	"GET /openapi.json": plain("/openapi.json"),
	"GET /robots.txt": plain("/robots.txt"),
	"GET /llms.txt": plain("/llms.txt"),
	"GET /sitemap.xml": plain("/sitemap.xml"),
	"GET /sitemaps/pages.xml": plain("/sitemaps/pages.xml"),
	"GET /": plain("/"),
	"GET / (a resume at the root)": open("A deployment can show one resume at its root. Only a shared one opens.", [
		{ input: () => ({ ...get("/"), root: "alice-shared" }), shares: SHARED, counts: VIEWS },
		...ROOTS.map(({ root, code }) => ({ input: () => ({ ...get("/"), root }), code: REFUSAL[code] ?? code })),
		{ input: () => ({ ...unlock("/"), root: "alice-protected" }), shares: "Alice gave out this password." },
		{ input: () => ({ ...unlock("/", "a wrong one"), root: "alice-protected" }), answers: REFUSED_PASSWORD },
		...ROOTS.filter(({ root }) => root !== "alice-protected").map(({ root }) => ({
			input: () => ({ ...unlock("/"), root }),
			answers: REFUSED_PASSWORD,
		})),
	]),
	"GET /index.html": plain("/index.html"),
	"GET /*": plain("/dashboard"),
	"ALL /.well-known/*": plain("/.well-known/nothing", "NOT_FOUND"),
	"GET /.well-known/ai-catalog.json": plain("/.well-known/ai-catalog.json"),
	"GET /.well-known/api-catalog": plain("/.well-known/api-catalog"),
	"GET /.well-known/apple-app-site-association": plain("/.well-known/apple-app-site-association", "NOT_FOUND"),
	"GET /.well-known/ard.json": plain("/.well-known/ard.json"),
	"GET /.well-known/assetlinks.json": plain("/.well-known/assetlinks.json", "NOT_FOUND"),
	"GET /.well-known/integrations.json": plain("/.well-known/integrations.json"),
	"GET /.well-known/mcp/server-card.json": plain("/.well-known/mcp/server-card.json"),
	"GET /.well-known/oauth-authorization-server/*": plain("/.well-known/oauth-authorization-server"),
	"GET /.well-known/oauth-protected-resource/*": plain("/.well-known/oauth-protected-resource"),
	"GET /.well-known/openai-apps-challenge": plain("/.well-known/openai-apps-challenge", "NOT_FOUND"),
	"GET /.well-known/openid-configuration": plain("/.well-known/openid-configuration"),
};

const auth = (path: string) => `/api/auth${path}`;
const mine = (path: string) => own(() => get(auth(path)));
const PROOF = "Takes a password, code, token or signature that is itself the proof, and no ID of an account's things.";
const SELF = "Changes only the account that is signed in, and takes no ID.";
const NOT_ADMIN = ["FORBIDDEN", "Neither account is an administrator."] as [string, string];
/** Only the administrator's role protects these. They are for every account's things, so they have no owner check. */
const adminOnly = {
	control: NOT_ADMIN,
	refuses: "FORBIDDEN",
	unreached: "An administrator may reach every account, so the role is the only check.",
};
const admin = (path: string, body: object = {}) =>
	owned((id) => post(auth(path), { userId: id("user"), ...body }), adminOnly);
const client = (path: string, more: object = {}) =>
	owned((id) => post(auth(path), { client_id: id("client"), ...more }), { refuses: "UNAUTHORIZED" });
const linked = (code: string) => ({
	control: [code, "No sign-in provider is set up here, which it finds after the account."] as [string, string],
	refuses: "ACCOUNT_NOT_FOUND",
});

/** Every address of the sign-in library, under `/api/auth`: an entry, or why it can't reach another account's things. */
export const authPaths: Record<string, Entry | string> = {
	"POST /sign-in/social": PROOF,
	"POST /sign-in/email": PROOF,
	"POST /sign-in/username": PROOF,
	"POST /sign-in/anonymous": "Starts a new account of its own.",
	"POST /sign-up/email": "Starts a new account of its own.",
	"GET,POST /callback/:id": PROOF,
	"POST /reset-password": PROOF,
	"GET /reset-password/:token": PROOF,
	"POST /verify-password": PROOF,
	"GET /verify-email": PROOF,
	"GET /delete-user/callback": PROOF,
	"POST /oauth2/token": PROOF,
	"POST /oauth2/client/rotate-keys": PROOF,
	"POST /oauth2/introspect": PROOF,
	"POST /oauth2/revoke": PROOF,
	"GET,POST /oauth2/end-session": PROOF,
	"POST /oauth2/end-session/confirm": PROOF,
	"POST /oauth2/public-client-prelogin": PROOF,
	"GET /passkey/generate-authenticate-options": PROOF,
	"POST /passkey/verify-authentication": PROOF,
	"POST /two-factor/verify-totp": PROOF,
	"POST /two-factor/send-otp": PROOF,
	"POST /two-factor/verify-otp": PROOF,
	"POST /two-factor/verify-backup-code": PROOF,
	"POST /request-password-reset": "Takes an email address and answers the same whether an account has it.",
	"POST /send-verification-email": "Takes an email address and answers the same whether an account has it.",
	"POST /is-username-available": "Says whether a public username is taken.",
	"POST /sign-out": SELF,
	"POST /change-email": SELF,
	"POST /change-password": SELF,
	"POST /update-session": SELF,
	"POST /delete-user": SELF,
	"POST /revoke-sessions": SELF,
	"POST /revoke-other-sessions": SELF,
	"POST /link-social": SELF,
	"GET /passkey/generate-register-options": SELF,
	"POST /passkey/verify-registration": SELF,
	"POST /two-factor/get-totp-uri": SELF,
	"POST /two-factor/generate-backup-codes": SELF,
	"POST /two-factor/enable": SELF,
	"POST /two-factor/disable": SELF,
	"POST /admin/stop-impersonating": SELF,
	"GET,POST /oauth2/authorize": SELF,
	"POST /oauth2/consent": SELF,
	"POST /oauth2/continue": SELF,
	"POST /oauth2/register": "Adds a new client.",
	"POST /oauth2/create-client": "Adds a new client.",
	"GET /ok": "Says the library runs.",
	"GET /error": "A page with an error's text.",
	"GET /reference": "The library's own API reference.",
	"GET /open-api/generate-schema": "The library's own API reference.",
	"GET /jwks": "The server's public keys.",

	"GET,POST /get-session": own(() => get(auth("/get-session")), { nobody: "OK" }),
	"GET,POST /get-session (by POST)": own(() => post(auth("/get-session")), {
		control: ["METHOD_NOT_SUPPORTED", "It renews a session where GET doesn't, which is a setting this app leaves off."],
		nobody: "METHOD_NOT_SUPPORTED",
	}),
	"GET /list-sessions": mine("/list-sessions"),
	"GET /list-accounts": mine("/list-accounts"),
	"GET /passkey/list-user-passkeys": mine("/passkey/list-user-passkeys"),
	"GET /api-key/list": mine("/api-key/list"),
	"GET /oauth2/get-clients": mine("/oauth2/get-clients"),
	"GET /oauth2/get-consents": mine("/oauth2/get-consents"),
	"GET,POST /oauth2/userinfo": own(
		[() => get(auth("/oauth2/userinfo")), () => ({ path: auth("/oauth2/userinfo"), method: "POST", form: {} })],
		{
			control: ["UNAUTHORIZED", "Takes an access token and no cookie."],
		},
	),
	"POST /update-user": own(() => post(auth("/update-user"), { name: "Bobby" })),

	"POST /revoke-session": owned((id) => post(auth("/revoke-session"), { token: id("session-token") }), {
		ignores: { "session-token": GONE },
	}),
	"POST /unlink-account": owned((id) => post(auth("/unlink-account"), { accountId: id("account") }), {
		refuses: "ACCOUNT_NOT_FOUND",
	}),
	"POST /get-access-token": owned(
		(id) => post(auth("/get-access-token"), { accountId: id("account") }),
		linked("PROVIDER_NOT_SUPPORTED"),
	),
	"POST /refresh-token": owned(
		(id) => post(auth("/refresh-token"), { accountId: id("account") }),
		linked("PROVIDER_NOT_SUPPORTED"),
	),
	"GET /account-info": owned(
		(id) => get(auth("/account-info"), { accountId: id("account") }),
		linked("PROVIDER_NOT_CONFIGURED"),
	),
	"POST /passkey/delete-passkey": owned((id) => post(auth("/passkey/delete-passkey"), { id: id("passkey") }), {
		refuses: "UNAUTHORIZED",
	}),
	"POST /passkey/update-passkey": owned(
		(id) => post(auth("/passkey/update-passkey"), { id: id("passkey"), name: "New" }),
		{
			refuses: "UNAUTHORIZED",
		},
	),
	"POST /api-key/create": owned((id) => post(auth("/api-key/create"), { name: "New", userId: id("user") }), {
		control: ["UNAUTHORIZED", "Only the server itself may name the account a key is for."],
		refuses: "UNAUTHORIZED",
		unreached: "The library refuses a request that names any account, its own too, before it looks at the name.",
	}),
	"POST /api-key/create (for oneself)": own(() => post(auth("/api-key/create"), { name: "New" })),
	"GET /api-key/get": owned((id) => get(auth("/api-key/get"), { id: id("api-key") })),
	"POST /api-key/update": owned((id) => post(auth("/api-key/update"), { keyId: id("api-key"), name: "New" })),
	"POST /api-key/delete": owned((id) => post(auth("/api-key/delete"), { keyId: id("api-key") })),

	"GET /oauth2/get-client": owned((id) => get(auth("/oauth2/get-client"), { client_id: id("client") }), {
		refuses: "UNAUTHORIZED",
	}),
	"GET /oauth2/public-client": open("The consent screen names the app that asks, for whoever is signed in.", {
		input: (id) => get(auth("/oauth2/public-client"), { client_id: id("client").replace("bob", "alice") }),
		shares: "A client's name and address are public.",
		nobody: "UNAUTHORIZED",
	}),
	"POST /oauth2/update-client": client("/oauth2/update-client", { update: { client_name: "New" } }),
	"POST /oauth2/client/rotate-secret": client("/oauth2/client/rotate-secret"),
	"POST /oauth2/delete-client": client("/oauth2/delete-client"),
	"GET /oauth2/get-consent": owned((id) => get(auth("/oauth2/get-consent"), { id: id("consent") }), {
		refuses: "UNAUTHORIZED",
	}),
	"POST /oauth2/update-consent": owned(
		(id) => post(auth("/oauth2/update-consent"), { id: id("consent"), update: { scopes: ["openid"] } }),
		{ refuses: "UNAUTHORIZED" },
	),
	"POST /oauth2/delete-consent": owned((id) => post(auth("/oauth2/delete-consent"), { id: id("consent") })),

	"GET /admin/get-user": owned((id) => get(auth("/admin/get-user"), { id: id("user") }), adminOnly),
	"GET /admin/list-users": own(() => get(auth("/admin/list-users")), { control: NOT_ADMIN }),
	"POST /admin/create-user": own(
		() => post(auth("/admin/create-user"), { email: "new@example.test", name: "New", password: "a new password" }),
		{ control: NOT_ADMIN },
	),
	"POST /admin/set-role": admin("/admin/set-role", { role: "user" }),
	"POST /admin/update-user": admin("/admin/update-user", { data: { name: "New" } }),
	"POST /admin/list-user-sessions": admin("/admin/list-user-sessions"),
	"POST /admin/ban-user": admin("/admin/ban-user"),
	"POST /admin/unban-user": admin("/admin/unban-user"),
	"POST /admin/impersonate-user": admin("/admin/impersonate-user"),
	"POST /admin/revoke-user-session": owned(
		(id) => post(auth("/admin/revoke-user-session"), { sessionToken: id("session-token") }),
		adminOnly,
	),
	"POST /admin/revoke-user-sessions": admin("/admin/revoke-user-sessions"),
	"POST /admin/remove-user": admin("/admin/remove-user"),
	"POST /admin/set-user-password": admin("/admin/set-user-password", { newPassword: "a new password" }),
	"POST /admin/has-permission": own(() => post(auth("/admin/has-permission"), { permissions: { user: ["list"] } }), {
		expects: [{ error: null, success: false }],
	}),
};

/** A tool that only answers a link to the app, where the browser signs in and the API checks the ID. */
const handoff = (input: Make = () => ({}), name?: string) =>
	owned(input, name ? { ignores: { [name]: "Only goes into the link." } } : {});
/** These two hand the procedure a file in a shape it refuses, so they work for nobody. */
const readsNoFile = (procedure: string) =>
	owned((procedures[procedure] as Extract<Entry, { kind: "owned" }>).inputs, {
		control: ["BAD_REQUEST", "The tool hands its procedure a file in a shape that it refuses."],
		refuses: "BAD_REQUEST",
		unreached: "The file is refused before the connection is looked up. The procedure's own entry tries that.",
	});

/** A procedure's entry for a tool that takes no AI request IDs: its last input is the one that sends them. */
const withoutRequests = (procedure: string) => {
	const { inputs, options } = procedures[procedure] as Extract<Entry, { kind: "owned" }>;
	const { refuses: _refuses, ignores: _ignores, ...rest } = options;
	return owned(inputs.slice(0, -1), rest);
};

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
	[T.importResume]: withoutRequests("resume.import"),
	[T.duplicateResume]: "resume.duplicate",
	[T.patchResume]: "resume.patch",
	[T.updateResume]: "resume.update",
	[T.deleteResume]: "resume.delete",
	[T.lockResume]: byId("resume"),
	[T.unlockResume]: byId("resume"),
	[T.getResumeStatistics]: "resume.statistics.getById",
	[T.listCoverLetters]: "coverLetters.list",
	[T.readCoverLetter]: "coverLetters.getById",
	[T.createCoverLetter]: withoutRequests("coverLetters.create"),
	[T.updateCoverLetter]: "coverLetters.update",
	[T.refreshCoverLetterStyle]: "coverLetters.refreshStyle",
	[T.duplicateCoverLetter]: "coverLetters.duplicate",
	[T.deleteCoverLetter]: "coverLetters.delete",
	[T.exportCoverLetter]: "coverLetters.export",
	[T.importCoverLetter]: withoutRequests("coverLetters.import"),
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
