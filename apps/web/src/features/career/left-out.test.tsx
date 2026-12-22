// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const api = vi.hoisted(() => ({
	read: vi.fn(),
	track: vi.fn(),
	dismiss: vi.fn(),
	prepare: vi.fn(),
	toast: vi.fn(),
}));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: api.toast, close: vi.fn() } }));
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		career: {
			leftOutRoles: {
				key: () => ["leftOutRoles"],
				queryKey: () => ["leftOutRoles"],
				queryOptions: () => ({ queryKey: ["leftOutRoles"], queryFn: () => api.read(), staleTime: Infinity }),
			},
		},
	},
	client: { career: { trackOpportunity: api.track, dismissOpportunity: api.dismiss } },
	prepareRpc: api.prepare,
}));
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children, to }: { children?: ReactNode; to: string }) => <a href={to}>{children}</a>,
	useRouteContext: () => ({ session: { user: { id: "u", timezone: "UTC" } } }),
}));

const { LeftOutLine, LeftOutSheet, useLeftOutReview } = await import("./left-out");

function LeftOut() {
	const leftOut = useLeftOutReview(true);
	return (
		<>
			<LeftOutLine leftOut={leftOut} />
			<LeftOutSheet leftOut={leftOut} />
		</>
	);
}

const score = { kind: "score", score: 71, minRoleScore: 80 };
const contract = { kind: "dealbreaker", dealbreaker: "employment", stated: "a contract", value: "contract" };
const office = { kind: "dealbreaker", dealbreaker: "officeDays", stated: "four days", value: 4, limit: 2 };
const left = (id: string, reasons: unknown[]) => ({
	id,
	role: `Role ${id}`,
	url: `https://example.com/${id}`,
	reasons,
});
const ROLES = [
	// The API sends the last one read first.
	{ company: "Acme", roles: [left("a2", [score]), left("a1", [contract, office])] },
	{ company: "Aster", roles: [left("s1", [office])] },
	{ company: "Vale", roles: [left("v1", [score])] },
];

function show() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<LeftOut />
			</QueryClientProvider>
		</I18nProvider>,
	);
	return client;
}
const openList = async () => {
	fireEvent.click(await screen.findByRole("button", { name: "See why" }));
	return within(await screen.findByRole("dialog", { name: "Left out" }));
};

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});
beforeEach(() => {
	for (const mock of Object.values(api)) mock.mockReset();
	api.read.mockImplementation(async () => ({ companies: ROLES, pending: 0 }));
});
afterEach(cleanup);

describe("The left-out list", () => {
	it("counts the roles, and shows no line while loading or when nothing is left out", async () => {
		let answer!: (value: unknown) => void;
		api.read.mockReturnValueOnce(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		const client = show();
		expect(screen.queryByText(/left out/i)).toBeNull();
		await act(async () => answer({ companies: ROLES, pending: 0 }));
		expect(await screen.findByText("4 roles left out")).toBeVisible();
		await act(async () => void client.setQueryData(["leftOutRoles"], { companies: [], pending: 2 }));
		await waitFor(() => expect(screen.queryByText(/left out/i)).toBeNull());
		// Nor when that empty list can't be read again.
		api.read.mockRejectedValue(new Error("offline"));
		await act(async () => {
			await client.refetchQueries();
			// The query tells the page a moment later.
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(client.getQueryState(["leftOutRoles"])?.status).toBe("error");
		expect(screen.queryByText(/left out/i)).toBeNull();
	});

	it("lists companies and their roles A to Z, with letters, counts and a reason for every role", async () => {
		show();
		const list = await openList();
		expect(list.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(["A", "V"]);
		expect(list.getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent)).toEqual([
			"Acme2",
			"Aster1",
			"Vale1",
		]);
		const rows = [...document.querySelectorAll("[role=dialog] [data-slot=list-row]")].map((row) => row.textContent);
		expect(rows).toEqual([
			"Role a1Contract role · 4 office days a week, your limit is 2",
			"Role a2Scored 71, you show 80 and up",
			"Role s14 office days a week, your limit is 2",
			"Role v1Scored 71, you show 80 and up",
		]);
		expect(list.getByRole("link", { name: "Preferences" }).getAttribute("href")).toBe(
			"/dashboard/career/knowledge/preferences",
		);
	});

	it("opens one role at a time, closed at first, with the posting's link", async () => {
		show();
		const list = await openList();
		expect(list.queryByRole("button", { name: "Track" })).toBeNull();
		fireEvent.click(list.getByRole("button", { name: "Role a1" }));
		expect(list.getByText("Read posting").closest("a")?.getAttribute("href")).toBe("https://example.com/a1");
		fireEvent.click(list.getByRole("button", { name: "Role v1" }));
		expect(list.getAllByRole("button", { name: "Track" })).toHaveLength(1);
		expect(list.getByRole("button", { name: "Role a1" }).getAttribute("aria-expanded")).toBe("false");
	});

	it.each([
		["Track", "Saved ⁨Aster⁩ to Applications"],
		["Not for me", "Role hidden"],
	])("takes a role out on %s, writes it once Undo has passed and brings it back on Undo", async (action, said) => {
		const request = { send: vi.fn(async () => ({ applicationId: "new" })), cancel: vi.fn() };
		api.prepare.mockResolvedValue(request);
		show();
		const list = await openList();
		const act1 = async () => {
			const row = list.getByRole("button", { name: "Role s1" });
			// Undo brings the row back open.
			if (row.getAttribute("aria-expanded") === "false") fireEvent.click(row);
			fireEvent.click(list.getByRole("button", { name: action }));
			await waitFor(() => expect(list.queryByText("Role s1")).toBeNull());
		};
		await act1();
		// Its company goes with its last role, and the line under New roles counts one less.
		expect(list.queryByText("Aster")).toBeNull();
		expect(screen.getByText("3 roles left out")).toBeTruthy();
		await waitFor(() => expect(api.toast).toHaveBeenCalledOnce());
		expect(api.prepare).toHaveBeenCalledExactlyOnceWith(action === "Track" ? api.track : api.dismiss, { id: "s1" });
		expect(api.toast.mock.calls[0]?.[0].title ?? api.toast.mock.calls[0]?.[0].description).toBe(said);
		await act(async () => api.toast.mock.calls[0]?.[0].actionProps.onClick());
		expect(await list.findByText("Role s1")).toBeVisible();
		expect(request.cancel).toHaveBeenCalledOnce();
		expect(request.send).not.toHaveBeenCalled();

		await act1();
		await waitFor(() => expect(api.toast).toHaveBeenCalledTimes(2));
		api.read.mockImplementation(async () => ({ companies: ROLES.filter(({ company }) => company !== "Aster") }));
		await act(async () => api.toast.mock.calls[1]?.[0].onClose());
		expect(request.send).toHaveBeenCalledOnce();
		await waitFor(() => expect(api.read).toHaveBeenCalledTimes(3));
		expect(list.queryByText("Role s1")).toBeNull();
	});

	it("says nothing is left out once the last role is gone from the open list", async () => {
		const client = show();
		const list = await openList();
		await act(async () => void client.setQueryData(["leftOutRoles"], { companies: [], pending: 0 }));
		expect(await list.findByText("Nothing left out")).toBeVisible();
		expect(list.getByText(/in the last 90 days and didn't show you appear here/)).toBeVisible();
	});

	it("says the list couldn't be read, and shows it after Try again", async () => {
		api.read.mockRejectedValueOnce(new Error("offline"));
		show();
		expect(await screen.findByText("Roles left out")).toBeVisible();
		const list = await openList();
		let answer!: (value: unknown) => void;
		api.read.mockReturnValueOnce(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		fireEvent.click(await list.findByRole("button", { name: "Try again" }));
		// Loading again: placeholders, not the error or an empty list.
		await waitFor(() => expect(document.querySelector("[role=dialog] [aria-busy=true]")).toBeTruthy());
		expect(list.queryByRole("button", { name: "Try again" })).toBeNull();
		expect(list.queryByText("Nothing left out")).toBeNull();
		await act(async () => answer({ companies: ROLES, pending: 0 }));
		expect(await list.findByText("Role a1")).toBeVisible();
	});
});
