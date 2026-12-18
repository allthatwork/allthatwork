// @vitest-environment happy-dom
import type { CareerProfileData } from "@reactive-resume/schema/career";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { careerProfileDataSchema } from "@reactive-resume/schema/career";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";

// The account on the "server": its connections and saved profile, and whether the server has a resume build.
const server = vi.hoisted(() => ({
	providers: [] as object[],
	profile: {} as Record<string, unknown>,
	builtInBuilds: true,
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
	useRouteContext: () => ({ session: { user: { id: "alice" } }, flags: { builtInBuilds: server.builtInBuilds } }),
	createLink: (component: unknown) => component,
	Link: () => null,
}));

import { ResumeBuildsSection } from "./resume-builds";

const CONNECTION = {
	id: "anthropic",
	label: "Anthropic Claude",
	model: "claude-sonnet-4-5",
	enabled: true,
	testStatus: "success",
	isDefault: true,
};
const TITLE = `${ASSISTANT_NAME} builds the jobs you queue`;
const ON = "On. Queuing a job for a build starts it here, and an outside agent can't claim the same job.";
const OFF = `Off. A job queued for a build waits for an outside agent connected through the MCP server. ${ASSISTANT_NAME} starts nothing.`;
const NO_CONNECTION = `Off. ${ASSISTANT_NAME} needs a connection first. Until then a job queued for a build waits for an outside agent connected through the MCP server.`;
const NOT_ON_SERVER = "Built-in builds aren't available on this server yet.";

const profile = (builtInBuilds: boolean): CareerProfileData => careerProfileDataSchema.parse({ builtInBuilds });

beforeEach(() => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	server.providers = [CONNECTION];
	server.profile = profile(false);
	server.builtInBuilds = true;
	server.save.mockReset();
	server.save.mockImplementation(async (input: Partial<CareerProfileData>) => {
		server.profile = { ...server.profile, ...input };
		return server.profile;
	});
});
afterEach(cleanup);

const mount = async () => {
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<ResumeBuildsSection />
			</QueryClientProvider>
		</I18nProvider>,
	);
	return screen.findByRole("switch", { name: TITLE });
};
const description = (control: HTMLElement) =>
	document.getElementById(control.getAttribute("aria-describedby") ?? "")?.textContent;

describe("the switch row", () => {
	it("is the first row of Resume builds, ahead of the writer and reviewers", async () => {
		await mount();
		const group = screen.getByRole("region", { name: "Resume builds" });
		const text = group.textContent ?? "";
		expect(text.indexOf(TITLE)).toBeGreaterThan(-1);
		expect(text.indexOf(TITLE)).toBeLessThan(text.indexOf("Writer and reviewers"));
		expect(within(group).getAllByRole("switch")[0]).toHaveAccessibleName(TITLE);
	});

	it("starts off for a new account and says queued jobs wait for an outside agent", async () => {
		server.profile = careerProfileDataSchema.parse({});
		const control = await mount();
		expect(control).not.toBeChecked();
		expect(control).toBeEnabled();
		expect(description(control)).toBe(OFF);
	});

	it("turns on, saving builtInBuilds, and says queuing starts the build here", async () => {
		const control = await mount();
		fireEvent.click(control);
		await waitFor(() => expect(server.save).toHaveBeenCalledWith({ builtInBuilds: true }, expect.anything()));
		await waitFor(() => expect(control).toBeChecked());
		expect(description(control)).toBe(ON);
	});

	it("turns off again, saving it", async () => {
		server.profile = profile(true);
		const control = await mount();
		expect(control).toBeChecked();
		expect(description(control)).toBe(ON);
		fireEvent.click(control);
		await waitFor(() => expect(server.save).toHaveBeenCalledWith({ builtInBuilds: false }, expect.anything()));
		await waitFor(() => expect(control).not.toBeChecked());
		expect(description(control)).toBe(OFF);
	});

	it("is greyed and off with no connection, even when saved on, and says to add one first", async () => {
		server.providers = [];
		server.profile = profile(true);
		const control = await mount();
		expect(control).not.toBeChecked();
		expect(control).toHaveAttribute("aria-disabled", "true");
		expect(description(control)).toBe(NO_CONNECTION);
		fireEvent.click(control);
		expect(server.save).not.toHaveBeenCalled();
	});

	it("is greyed and off while the server has no resume build, with its own line", async () => {
		server.builtInBuilds = false;
		server.profile = profile(true);
		const control = await mount();
		expect(control).not.toBeChecked();
		expect(control).toHaveAttribute("aria-disabled", "true");
		expect(description(control)).toBe(NOT_ON_SERVER);
		fireEvent.click(control);
		expect(server.save).not.toHaveBeenCalled();
		// Without a connection as well, the server's line comes first: a connection wouldn't help.
		cleanup();
		server.providers = [];
		expect(description(await mount())).toBe(NOT_ON_SERVER);
	});
});
