// @vitest-environment happy-dom
import type { BuildModels, CareerProfileData } from "@reactive-resume/schema/career";
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BUILD_MODELS_LIST_MAX, buildModelsSchema, careerProfileDataSchema } from "@reactive-resume/schema/career";

// The account on the "server": its connections and its saved profile, which a save changes as the API does.
const server = vi.hoisted(() => ({
	providers: [] as object[],
	profile: {} as Record<string, unknown>,
	save: vi.fn(),
}));
vi.mock("@/libs/orpc/client", () => {
	const endpoint = (name: string, read: () => unknown) => ({
		key: () => [name],
		queryKey: () => [name],
		queryOptions: () => ({ queryKey: [name], queryFn: async () => structuredClone(read()), retry: false }),
	});
	return {
		orpc: {
			aiProviders: { list: endpoint("providers", () => server.providers) },
			career: {
				profile: endpoint("profile", () => server.profile),
				updateProfile: {
					key: () => ["updateProfile"],
					mutationOptions: () => ({ mutationFn: server.save }),
				},
			},
		},
	};
});
vi.mock("@tanstack/react-router", () => ({
	useRouteContext: () => ({ session: { user: { id: "alice" } } }),
	createLink: (component: unknown) => component,
	Link: ({ to, hash, children, ...props }: { to: string; hash?: string; children?: ReactNode }) => (
		<a {...props} href={hash ? `${to}#${hash}` : to}>
			{children}
		</a>
	),
}));

import { ResumeBuildsSection } from "./resume-builds";

const provider = (id: string, label: string, model: string, extra: object = {}) => ({
	id,
	label,
	model,
	enabled: true,
	testStatus: "success",
	isDefault: false,
	...extra,
});
const ANTHROPIC = provider("anthropic", "Anthropic Claude", "claude-sonnet-4-5", { isDefault: true });
const OPENAI = provider("openai", "OpenAI", "gpt-5");
const GEMINI = provider("gemini", "Google Gemini", "gemini-2.5-pro");
const MISTRAL = provider("mistral", "Mistral", "mistral-large");
const DEEPSEEK = provider("deepseek", "DeepSeek", "deepseek-chat");
const OLLAMA = provider("ollama", "Ollama", "qwen3:32b");
const FOUR = [ANTHROPIC, OPENAI, GEMINI, OLLAMA];

const profile = (buildModels?: BuildModels): CareerProfileData =>
	careerProfileDataSchema.parse(buildModels ? { buildModels } : {});

beforeEach(() => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	server.providers = FOUR;
	server.profile = profile();
	server.save.mockReset();
	server.save.mockImplementation(async (input: { buildModels: BuildModels }) => {
		server.profile = { ...server.profile, ...input };
		return server.profile;
	});
});
afterEach(cleanup);

const mount = () =>
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<ResumeBuildsSection />
			</QueryClientProvider>
		</I18nProvider>,
	);
const group = async () => {
	mount();
	await screen.findByText("Writer and reviewers");
	return screen.getByRole("region", { name: "Resume builds" });
};
const saved = () => server.save.mock.calls.at(-1)?.[0].buildModels as BuildModels;
const picker = (name: string) => screen.getByRole("combobox", { name });
const choose = async (name: string, option: string) => {
	fireEvent.click(picker(name));
	fireEvent.click(await screen.findByRole("option", { name: option }));
};
const status = () => screen.getByRole("status");
const BLIND =
	"Each reviewer sees only the posting and the finished resume, never the writer's notes or the other reviews.";
/** No warning and no label about whose model reviews, in any mode. */
const expectNoLabel = (section: HTMLElement) => expect(section.textContent).not.toMatch(/independent|same model/i);

it.each([
	["with connections", FOUR],
	["with none", []],
])("links to the resume rules in Preferences %s", async (_case, providers) => {
	server.providers = providers;
	await group();
	expect(screen.getByRole("link", { name: /^Resume rules/ })).toHaveAttribute(
		"href",
		"/dashboard/career/knowledge/preferences#resume-rules",
	);
});

describe("Dorel picks", () => {
	it("says what it picked for four models: three reviews, the default's first", async () => {
		const section = await group();
		expect(section.textContent).toContain(
			"Anthropic Claude writes, because it is your default connection. Anthropic Claude, OpenAI and Google Gemini each review the draft blind.",
		);
		expect(section.textContent).toContain(BLIND);
		expectNoLabel(section);
		expect(section.textContent).toContain(
			"If Anthropic Claude is at its limit, OpenAI writes instead, then Google Gemini and Ollama.",
		);
		expect(section.textContent).not.toContain("a fallback writes");
		expect(section.textContent).toContain("The review round counts once two of the three reviewers have answered.");
		expect(section.textContent).toContain("You have four models, so it uses three");
		expect(screen.getByRole("radio", { name: "Dorel picks" })).toBeChecked();
	});

	it("uses all of three models, and offers no more", async () => {
		server.providers = [ANTHROPIC, OPENAI, GEMINI];
		const section = await group();
		expect(section.textContent).toContain(
			"Anthropic Claude, OpenAI and Google Gemini each review the draft blind, one review for each of your models.",
		);
		expect(section.textContent).not.toContain("up to three");
	});

	it("counts the server's connection as a model, under its provider's name", async () => {
		const own = provider("own", "Anthropic Claude", "claude-sonnet-4-5", { isDefault: true });
		server.providers = [own, provider("server-ai", "Server AI", "gpt-5-mini", { managed: true, provider: "openai" })];
		const section = await group();
		expect(section.textContent).toContain(
			"Anthropic Claude writes, because it is your default connection. Anthropic Claude and OpenAI each review the draft blind",
		);
		expect(section.textContent).not.toContain("Server AI");
		fireEvent.click(screen.getByRole("radio", { name: "One model" }));
		await screen.findByRole("combobox", { name: "Model" });
		await choose("Model", "OpenAI · gpt-5-mini");
		expect(saved()).toMatchObject({ mode: "one", one: "server-ai" });
	});

	it("has both of two models review, the writer's included", async () => {
		server.providers = [ANTHROPIC, OLLAMA];
		const section = await group();
		expect(section.textContent).toContain(
			"Anthropic Claude and Ollama each review the draft blind, one review for each of your models.",
		);
		expect(section.textContent).toContain("If Anthropic Claude is at its limit, Ollama writes instead.");
		expect(section.textContent).not.toContain("once it is back");
		expect(section.textContent).toContain("With two reviewers, both must answer before the review round counts.");
		expect(section.textContent).toContain("Each model you add gives one more review, up to three.");
		expectNoLabel(section);
	});

	it("has no mode control and no warning with one connection", async () => {
		server.providers = [OLLAMA];
		server.profile = profile({ mode: "manual", writer: "ollama", reviewers: ["ollama"] });
		const section = await group();
		expect(screen.queryByRole("radiogroup")).toBeNull();
		expect(section.textContent).toContain("You have one connection, so there is nothing to choose.");
		expect(section.textContent).toContain(
			"Ollama writes the draft and then reviews it once, because it is the only model you have set up.",
		);
		expect(section.textContent).toContain(BLIND);
		expectNoLabel(section);
		expect(section.querySelector("[class*=warn]")).toBeNull();
		expect(section.textContent).toContain(
			"There is no fallback. If Ollama is at its limit, the build pauses and resumes later.",
		);
	});

	it("says why another connection writes when the default is switched off", async () => {
		server.providers = [{ ...ANTHROPIC, enabled: false }, OPENAI, GEMINI];
		const section = await group();
		expect(section.textContent).toContain(
			"OpenAI writes, because your default connection is switched off or not working.",
		);
	});

	it("shows the no connection state", async () => {
		server.providers = [provider("off", "Off", "gpt-5", { enabled: false })];
		const section = await group();
		expect(section.textContent).toContain("Nothing to set up. When you add a connection, Dorel picks the writer");
		expect(screen.queryByRole("radiogroup")).toBeNull();
	});
});

describe("One model", () => {
	it("shows one picker on the default, no label, and keeps the choice after a reload", async () => {
		mount();
		fireEvent.click(await screen.findByRole("radio", { name: "One model" }));
		await waitFor(() => expect(saved()).toEqual({ mode: "one" }));
		expect(screen.getAllByRole("combobox")).toHaveLength(1);
		expect(picker("Model").textContent).toContain("Anthropic Claude · claude-sonnet-4-5");
		const section = screen.getByRole("region", { name: "Resume builds" });
		expect(section.textContent).toContain(BLIND);
		expectNoLabel(section);
		await choose("Model", "Google Gemini · gemini-2.5-pro");
		await waitFor(() => expect(saved()).toEqual({ mode: "one", one: "gemini" }));
		expect(screen.getByRole("region", { name: "Resume builds" }).textContent).toContain(
			"If Google Gemini is at its limit, the build pauses",
		);

		cleanup();
		mount();
		expect(await screen.findByRole("radio", { name: "One model" })).toBeChecked();
		expect(picker("Model").textContent).toContain("Google Gemini");
	});
});

describe("Choose myself", () => {
	it("starts from what Dorel picked", async () => {
		mount();
		fireEvent.click(await screen.findByRole("radio", { name: "Choose myself" }));
		await waitFor(() =>
			expect(saved()).toEqual({
				mode: "manual",
				writer: "anthropic",
				fallbacks: ["openai", "gemini", "ollama"],
				reviewers: ["anthropic", "openai", "gemini"],
			}),
		);
		expect(picker("Writer").textContent).toContain("Anthropic Claude");
		expect(picker("Reviewer C").textContent).toContain("Google Gemini");
	});

	it("adds a fifth reviewer, on the writer's model without a label, and never removes the last", async () => {
		server.providers = [ANTHROPIC, OPENAI, GEMINI, MISTRAL, DEEPSEEK, OLLAMA];
		server.profile = profile({
			mode: "manual",
			writer: "anthropic",
			fallbacks: [],
			reviewers: ["openai", "gemini", "mistral", "deepseek"],
		});
		mount();
		await screen.findByText("Reviewer D");
		await choose("Add a reviewer", "Anthropic Claude · claude-sonnet-4-5");
		await waitFor(() => expect(saved().reviewers).toEqual(["openai", "gemini", "mistral", "deepseek", "anthropic"]));
		await screen.findByText("Reviewer E");
		const section = screen.getByRole("region", { name: "Resume builds" });
		expect(section.textContent).toContain(BLIND);
		expectNoLabel(section);
		expect(status().textContent).toBe("The review round counts once four of the five reviewers have answered.");
		expect(
			screen.getByText("Each reviewer adds one request per review round, so a long list costs more."),
		).toBeVisible();

		for (const letter of ["E", "D", "C", "B"]) {
			fireEvent.click(screen.getByRole("button", { name: `Remove reviewer ${letter}` }));
			await waitFor(() => expect(screen.queryByText(`Reviewer ${letter}`)).toBeNull());
		}
		expect(saved().reviewers).toEqual(["openai"]);
		expect(screen.getByRole("button", { name: "Remove reviewer A" })).toBeDisabled();
	});

	it("moves, removes and adds fallbacks, offering only connections not already writing", async () => {
		server.profile = profile({
			mode: "manual",
			writer: "anthropic",
			fallbacks: ["openai", "gemini"],
			reviewers: ["ollama"],
		});
		mount();
		fireEvent.click(await screen.findByRole("button", { name: "Move Google Gemini up" }));
		await waitFor(() => expect(saved().fallbacks).toEqual(["gemini", "openai"]));
		expect(screen.getByRole("button", { name: "Move Google Gemini up" })).toBeDisabled();
		fireEvent.click(screen.getByRole("button", { name: "Move Google Gemini down" }));
		await waitFor(() => expect(saved().fallbacks).toEqual(["openai", "gemini"]));
		fireEvent.click(screen.getByRole("button", { name: "Remove OpenAI from the fallback order" }));
		await waitFor(() => expect(saved().fallbacks).toEqual(["gemini"]));

		fireEvent.click(picker("Add a fallback"));
		const options = (await screen.findAllByRole("option")).map((option) => option.textContent);
		expect(options).toEqual(["OpenAI · gpt-5", "Ollama · qwen3:32b"]);
		fireEvent.click(screen.getByRole("option", { name: "Ollama · qwen3:32b" }));
		await waitFor(() => expect(saved().fallbacks).toEqual(["gemini", "ollama"]));
	});

	it("asks to pick another when a saved connection is deleted, and leaves it out of the lineup", async () => {
		server.profile = profile({
			mode: "manual",
			writer: "deleted",
			fallbacks: ["gemini"],
			reviewers: ["openai", "deleted"],
		});
		mount();
		await screen.findByText("Reviewer B");
		expect(screen.getAllByText("This connection is gone. Pick another.")).toHaveLength(2);
		expect(picker("Writer").textContent).not.toContain("Anthropic");
		expect(picker("Reviewer B").textContent).not.toContain("·");
		// Only OpenAI reviews.
		expect(status().textContent).toBe("With one reviewer, it must answer before the review round counts.");
		await choose("Reviewer B", "Ollama · qwen3:32b");
		await waitFor(() => expect(saved().reviewers).toEqual(["openai", "ollama"]));
		expect(screen.getAllByText("This connection is gone. Pick another.")).toHaveLength(1);
	});

	it("says Dorel's lineup is used once every saved reviewer is gone, and keeps the last working reviewer", async () => {
		server.profile = profile({ mode: "manual", writer: "gemini", reviewers: ["deleted", "openai"] });
		mount();
		await screen.findByText("Reviewer B");
		expect(screen.getByRole("button", { name: "Remove reviewer B" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Remove reviewer A" })).toBeEnabled();

		cleanup();
		server.profile = profile({ mode: "manual", writer: "gemini", reviewers: ["deleted"] });
		mount();
		await screen.findByText("Reviewer A");
		expect(screen.getByRole("region", { name: "Resume builds" }).textContent).toContain(
			"Anthropic Claude writes, because it is your default connection. Anthropic Claude, OpenAI and Google Gemini each review the draft blind",
		);
	});

	// Build note 7: every kind of row keeps its place when its connection is deleted or switched off.
	describe.each([
		["deleted", FOUR],
		["switched off", [...FOUR, provider("mistral", "Mistral", "mistral-large", { enabled: false })]],
	])("when the saved connection was %s", (_cause, providers) => {
		beforeEach(() => {
			server.providers = providers;
		});
		const gone = "This connection is gone. Pick another.";

		it("keeps the One model row with an empty picker", async () => {
			server.profile = profile({ mode: "one", one: "mistral" });
			mount();
			await screen.findByText(gone);
			expect(picker("Model").textContent).not.toContain("·");
		});

		it("keeps the writer row with an empty picker", async () => {
			server.profile = profile({ mode: "manual", writer: "mistral", reviewers: ["openai"] });
			mount();
			await screen.findByText(gone);
			expect(picker("Writer").textContent).not.toContain("·");
		});

		it("keeps a fallback's place with an empty picker, and another can be picked there", async () => {
			server.profile = profile({
				mode: "manual",
				writer: "anthropic",
				fallbacks: ["mistral", "openai"],
				reviewers: ["gemini"],
			});
			mount();
			await screen.findByText(gone);
			expect(picker("Fallback 1").textContent).not.toContain("·");
			expect(screen.getByRole("button", { name: "Move OpenAI up" })).toBeEnabled();
			await choose("Fallback 1", "Ollama · qwen3:32b");
			await waitFor(() => expect(saved().fallbacks).toEqual(["ollama", "openai"]));
			expect(screen.queryByText(gone)).toBeNull();
		});

		it("keeps a reviewer row with an empty picker", async () => {
			server.profile = profile({ mode: "manual", writer: "anthropic", reviewers: ["openai", "mistral"] });
			mount();
			await screen.findByText(gone);
			expect(picker("Reviewer B").textContent).not.toContain("·");
		});
	});

	// Note 7 as a rule: every saved choice whose connection is gone keeps its row and the line, however many are left.
	const MISTRAL_OFF = provider("mistral", "Mistral", "mistral-large", { enabled: false });
	describe.each([
		["deleted", "two or more left", FOUR, "Ollama · qwen3:32b"],
		["deleted", "one left", [ANTHROPIC], "Anthropic Claude · claude-sonnet-4-5"],
		["deleted", "none left", [], null],
		["switched off", "two or more left", [...FOUR, MISTRAL_OFF], "Ollama · qwen3:32b"],
		["switched off", "one left", [ANTHROPIC, MISTRAL_OFF], "Anthropic Claude · claude-sonnet-4-5"],
		["switched off", "none left", [MISTRAL_OFF], null],
	])("a connection %s with %s", (_cause, _left, providers, replacement) => {
		beforeEach(() => {
			server.providers = providers;
		});
		const gone = "This connection is gone. Pick another.";
		const picked = replacement === "Ollama · qwen3:32b" ? "ollama" : "anthropic";

		it.each([
			["One model", "Model", { mode: "one", one: "mistral" }, (id: string) => ({ one: id })],
			[
				"writer",
				"Writer",
				{ mode: "manual", writer: "mistral", reviewers: ["anthropic"] },
				(id: string) => ({ writer: id }),
			],
			[
				"fallback",
				"Fallback 1",
				{ mode: "manual", writer: "anthropic", fallbacks: ["mistral"], reviewers: ["anthropic"] },
				// Picking the writer for a fallback row drops the row instead of saving the writer twice.
				(id: string) => ({ fallbacks: id === "anthropic" ? [] : [id] }),
			],
			[
				"reviewer",
				"Reviewer B",
				{ mode: "manual", writer: "anthropic", reviewers: ["anthropic", "mistral"] },
				(id: string) => ({ reviewers: ["anthropic", id] }),
			],
		] as const)(
			"keeps the %s row with an empty picker and the line until another is picked",
			async (_kind, label, saved_, change) => {
				server.profile = profile(saved_ as BuildModels);
				mount();
				const row = (await screen.findByRole("combobox", { name: label })).closest("div") as HTMLElement;
				expect(row.textContent).toContain(gone);
				expect(picker(label).textContent).not.toContain("·");
				if (!replacement) return;
				await choose(label, replacement);
				await waitFor(() => expect(saved()).toMatchObject(change(picked)));
				await waitFor(() => expect(screen.queryByText(gone)).toBeNull());
			},
		);
	});

	it("says which connection writes while the saved writer is gone", async () => {
		server.profile = profile({
			mode: "manual",
			writer: "mistral",
			fallbacks: ["openai", "gemini"],
			reviewers: ["ollama"],
		});
		mount();
		await screen.findByText("This connection is gone. Pick another.");
		expect(screen.getByRole("region", { name: "Resume builds" }).textContent).toContain(
			"OpenAI writes until you pick another.",
		);
	});

	it("says the automatic lineup runs once no saved reviewer is left", async () => {
		server.profile = profile({ mode: "manual", writer: "gemini", reviewers: ["deleted"] });
		mount();
		await screen.findByText("Reviewer A");
		expect(screen.getByRole("region", { name: "Resume builds" }).textContent).toContain(
			"No saved reviewer is left, so the lineup Dorel picks runs until you pick one.",
		);
	});

	it("shows the default as the writer when none was saved, with no gone line", async () => {
		server.profile = profile({ mode: "manual", reviewers: ["openai"] });
		mount();
		await screen.findByText("Reviewer A");
		expect(picker("Writer").textContent).toContain("Anthropic Claude");
		expect(screen.queryByText("This connection is gone. Pick another.")).toBeNull();
	});

	it("keeps the writer out of the fallbacks when a gone writer is replaced with one connection left", async () => {
		server.providers = [ANTHROPIC];
		server.profile = profile({ mode: "manual", writer: "mistral", fallbacks: ["anthropic"], reviewers: ["anthropic"] });
		mount();
		await screen.findByRole("combobox", { name: "Writer" });
		await choose("Writer", "Anthropic Claude · claude-sonnet-4-5");
		await waitFor(() => expect(saved()).toMatchObject({ writer: "anthropic", fallbacks: [] }));
	});

	// One role each: the writer the lineup actually uses is never offered as a fallback.
	it("doesn't offer the stand-in writer in Add a fallback when the saved writer is switched off", async () => {
		server.providers = [...FOUR, provider("mistral", "Mistral", "mistral-large", { enabled: false })];
		server.profile = profile({ mode: "manual", writer: "mistral", fallbacks: [], reviewers: ["openai"] });
		mount();
		await screen.findByRole("combobox", { name: "Add a fallback" });
		expect(screen.getByRole("region", { name: "Resume builds" }).textContent).toContain(
			"Anthropic Claude writes until you pick another.",
		);
		fireEvent.click(picker("Add a fallback"));
		const options = (await screen.findAllByRole("option")).map((option) => option.textContent);
		expect(options).not.toContain("Anthropic Claude · claude-sonnet-4-5");
		expect(options).toContain("OpenAI · gpt-5");
	});

	it("doesn't offer the stand-in writer in a gone fallback's picker", async () => {
		server.profile = profile({ mode: "manual", writer: "deleted", fallbacks: ["deleted-too"], reviewers: ["openai"] });
		mount();
		await screen.findByRole("combobox", { name: "Fallback 1" });
		expect(screen.getByRole("region", { name: "Resume builds" }).textContent).toContain(
			"Anthropic Claude writes until you pick another.",
		);
		fireEvent.click(picker("Fallback 1"));
		const options = (await screen.findAllByRole("option")).map((option) => option.textContent);
		expect(options).not.toContain("Anthropic Claude · claude-sonnet-4-5");
	});

	it("drops a gone fallback filled with the stand-in writer when one connection is left", async () => {
		server.providers = [ANTHROPIC];
		server.profile = profile({
			mode: "manual",
			writer: "deleted",
			fallbacks: ["deleted-too"],
			reviewers: ["anthropic"],
		});
		mount();
		await screen.findByRole("combobox", { name: "Fallback 1" });
		await choose("Fallback 1", "Anthropic Claude · claude-sonnet-4-5");
		await waitFor(() => expect(saved().fallbacks).toEqual([]));
	});

	// The storage bound: filling the lists when Choose myself is picked never makes a save the schema refuses.
	it.each([99, 100, 101, 102])(
		"seeds a valid choice from %i connections",
		async (count) => {
			server.providers = Array.from({ length: count }, (_, i) =>
				provider(`c${i}`, `Connection ${i}`, `model-${i}`, { isDefault: i === 0 }),
			);
			mount();
			fireEvent.click(await screen.findByRole("radio", { name: "Choose myself" }));
			await waitFor(() => expect(saved()?.mode).toBe("manual"));
			expect(saved().fallbacks).toHaveLength(Math.min(count - 1, BUILD_MODELS_LIST_MAX));
			expect(buildModelsSchema.safeParse(saved()).success).toBe(true);
		},
		30_000,
	);

	describe("the round's rule", () => {
		it("promises nothing about one model at its limit when the writer has no fallback", async () => {
			server.profile = profile({
				mode: "manual",
				writer: "anthropic",
				fallbacks: [],
				reviewers: ["openai", "gemini", "ollama"],
			});
			mount();
			await screen.findByText("Reviewer C");
			const section = screen.getByRole("region", { name: "Resume builds" });
			expect(section.textContent).toContain("The review round counts once two of the three reviewers have answered.");
			expect(section.textContent).not.toContain("never blocks a build");
		});

		it("promises nothing about one model at its limit when two reviewers share a model", async () => {
			server.profile = profile({ mode: "manual", writer: "anthropic", reviewers: ["openai", "openai", "gemini"] });
			mount();
			await screen.findByText("Reviewer C");
			const section = screen.getByRole("region", { name: "Resume builds" });
			expect(section.textContent).toContain("The review round counts once two of the three reviewers have answered.");
			expect(section.textContent).not.toContain("never blocks a build");
		});
	});

	it("stops offering Add at the saved lists' bound instead of failing to save", async () => {
		const many = (prefix: string) => Array.from({ length: BUILD_MODELS_LIST_MAX }, (_, i) => `${prefix}-${i}`);
		server.profile = profile({
			mode: "manual",
			writer: "anthropic",
			fallbacks: many("gone-fallback"),
			reviewers: many("gone-reviewer"),
		});
		mount();
		await screen.findByText("Reviewer A");
		expect(screen.queryByRole("combobox", { name: "Add a reviewer" })).toBeNull();
		expect(screen.queryByRole("combobox", { name: "Add a fallback" })).toBeNull();

		cleanup();
		server.profile = profile({
			mode: "manual",
			writer: "anthropic",
			fallbacks: many("gone-fallback").slice(1),
			reviewers: many("gone-reviewer").slice(1),
		});
		mount();
		await screen.findByText("Reviewer A");
		expect(picker("Add a reviewer")).toBeVisible();
		expect(picker("Add a fallback")).toBeVisible();
	});
});
