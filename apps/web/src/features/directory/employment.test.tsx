// @vitest-environment happy-dom

import type { RouterOutput } from "@/libs/orpc/client";
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConfirmDialogProvider } from "@/hooks/use-confirm";

type ContactDetail = RouterOutput["directory"]["contact"];
type Employment = ContactDetail["employment"][number];

const api = vi.hoisted(() => ({ add: vi.fn(), update: vi.fn(), remove: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
	Link: ({ search, to, children }: { search: Record<string, string>; to: string; children: ReactNode }) => (
		<a href={`${to}?${new URLSearchParams(search)}`}>{children}</a>
	),
}));
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		directory: {
			key: () => ["directory"],
			companies: {
				queryOptions: () => ({
					queryKey: ["directory", "companies"],
					queryFn: async () => [
						{ id: "fernhill", name: "Fernhill Labs" },
						{ id: "northstar", name: "Northstar" },
					],
				}),
			},
		},
		applications: { key: () => ["applications"] },
	},
	client: { directory: { addEmployment: api.add, updateEmployment: api.update, deleteEmployment: api.remove } },
}));

const { CompanyHistory } = await import("./employment");

const contact = { id: "maya", name: "Maya Chen" } as ContactDetail["contact"];
const row = (id: string, more: Partial<Employment> = {}): Employment => ({
	id,
	contactId: "maya",
	companyId: null,
	companyName: "",
	position: "",
	startedOn: null,
	endedOn: null,
	...more,
});
const NORTHSTAR = row("northstar-row", {
	companyId: "northstar",
	companyName: "Northstar",
	position: "Staff Platform Engineer",
	startedOn: "2021-03",
	endedOn: "2024-06",
});

function mount(employment: Employment[] = []) {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	return render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<ConfirmDialogProvider>
					<CompanyHistory contact={contact} employment={employment} />
				</ConfirmDialogProvider>
			</QueryClientProvider>
		</I18nProvider>,
	);
}
const field = (name: string) => screen.getByLabelText<HTMLInputElement>(name);
const saveButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Save" });
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
async function choose(item: "Edit" | "Delete") {
	const user = userEvent.setup();
	await user.click(screen.getByRole("button", { name: "More actions" }));
	await user.click(await screen.findByRole("menuitem", { name: item }));
}

beforeEach(() => {
	for (const call of [api.add, api.update, api.remove]) call.mockReset().mockResolvedValue(undefined);
});
afterEach(cleanup);

describe("the rows", () => {
	it("shows the section with nothing in it, so there is a place to add a position", () => {
		mount();
		expect(screen.getByRole("heading", { name: /Company history/ })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Add position" })).toBeTruthy();
		expect(screen.getByText("No past positions yet.")).toBeTruthy();
	});

	it("reads one date as From or Until, and links only a company that is in the Directory", () => {
		mount([
			row("undated", { position: "Engineering Manager" }),
			row("start", { companyName: "Bright Harbor", startedOn: "2021-03" }),
			NORTHSTAR,
			row("end", { position: "Systems Engineer", companyName: "Quarry Street Health", endedOn: "2018" }),
		]);
		const texts = [...document.querySelectorAll("[data-slot=list-row]")].map((item) =>
			[...item.querySelectorAll(":scope > span:first-child > span")].map((line) => line.textContent),
		);
		expect(texts).toEqual([
			["Engineering Manager"],
			["Bright Harbor", "From Mar 2021"],
			["Staff Platform Engineer · Northstar", "Mar 2021 – Jun 2024"],
			["Systems Engineer · Quarry Street Health", "Until 2018"],
		]);
		const links = screen.getAllByRole("link");
		expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
			["Northstar", "/dashboard/directory?tab=companies&company=northstar"],
		]);
	});
});

describe("the dialog", () => {
	const open = async () => {
		fireEvent.click(screen.getByRole("button", { name: "Add position" }));
		await screen.findByRole("dialog", { name: "Add position" });
	};

	it("adds a position with typed dates, suggesting the Directory's companies", async () => {
		mount();
		await open();
		await waitFor(() => expect(field("Company").list?.options).toHaveLength(2));
		expect([...(field("Company").list?.options ?? [])].map((option) => option.value)).toEqual([
			"Fernhill Labs",
			"Northstar",
		]);
		expect(saveButton().disabled).toBe(true);
		type("Company", "Bright Harbor");
		type("Position", "Engineer");
		type("Start", "03/2021");
		type("End", "2024");
		fireEvent.click(saveButton());
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.add).toHaveBeenCalledExactlyOnceWith({
			id: "maya",
			companyName: "Bright Harbor",
			position: "Engineer",
			startedOn: "2021-03",
			endedOn: "2024",
		});
	});

	it("needs a company or a position, not dates", async () => {
		mount();
		await open();
		type("End", "2018");
		expect(saveButton().disabled).toBe(true);
		type("Position", "Engineer");
		expect(saveButton().disabled).toBe(false);
		type("Position", "  ");
		expect(saveButton().disabled).toBe(true);
		type("Company", "Northstar");
		fireEvent.click(saveButton());
		await waitFor(() =>
			expect(api.add).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ companyName: "Northstar", startedOn: null, endedOn: "2018" }),
			),
		);
	});

	it("refuses an end before the start and a date it can't read, until they are corrected", async () => {
		mount();
		await open();
		type("Position", "Engineer");
		type("Start", "Mar 2021");
		type("End", "Jun 2020");
		const reversed = "The end date is before the start date. Check both dates.";
		expect(screen.getByRole("alert").textContent).toBe(reversed);
		expect(field("End").getAttribute("aria-invalid")).toBe("true");
		expect(saveButton().disabled).toBe(true);

		// Nothing else is wrong now: a date it can't read is enough to hold Save back.
		type("Start", "");
		type("End", "soon");
		expect(screen.getByRole("alert").textContent).toBe("Use a month and year, like Mar 2025, or just a year.");
		expect(saveButton().disabled).toBe(true);

		// The year of the start: nothing says it ended before March.
		type("Start", "Mar 2021");
		type("End", "2021");
		expect(screen.getByRole("alert").textContent).toBe("");
		expect(saveButton().disabled).toBe(false);
	});

	it("starts an edit from the row, saves the change, and keeps the dialog open when saving fails", async () => {
		mount([NORTHSTAR]);
		await choose("Edit");
		await screen.findByRole("dialog", { name: "Edit position" });
		expect(["Company", "Position", "Start", "End"].map((name) => field(name).value)).toEqual([
			"Northstar",
			"Staff Platform Engineer",
			"Mar 2021",
			"Jun 2024",
		]);
		type("End", "");
		api.update.mockRejectedValueOnce(new Error("Try again later."));
		fireEvent.click(saveButton());
		expect(await screen.findByText("Try again later.")).toBeTruthy();
		fireEvent.click(saveButton());
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.update).toHaveBeenLastCalledWith({
			id: "northstar-row",
			companyName: "Northstar",
			position: "Staff Platform Engineer",
			startedOn: "2021-03",
			endedOn: null,
		});
	});
});

describe("Delete", () => {
	it("asks first, says the company stays, and deletes only on Delete", async () => {
		mount([NORTHSTAR]);
		await choose("Delete");
		const dialog = await screen.findByRole("alertdialog", { name: "Delete this position?" });
		expect(dialog.textContent).toContain(
			"Staff Platform Engineer at Northstar is removed from Maya Chen's history. The company stays in your Directory.",
		);
		fireEvent.click(within(dialog).getByRole("button", { name: "Keep position" }));
		await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
		expect(api.remove).not.toHaveBeenCalled();

		await choose("Delete");
		const again = await screen.findByRole("alertdialog");
		api.remove.mockRejectedValueOnce(new Error("Try again later."));
		fireEvent.click(within(again).getByRole("button", { name: "Delete" }));
		expect(await screen.findByText("Try again later.")).toBeTruthy();
		expect(api.remove).toHaveBeenCalledExactlyOnceWith({ id: "northstar-row" });
	});

	it("names a position without a linked company by what it has", async () => {
		mount([row("only", { companyName: "Bright Harbor" })]);
		await choose("Delete");
		const dialog = await screen.findByRole("alertdialog");
		expect(dialog.textContent).toContain("Bright Harbor is removed from Maya Chen's history.");
		expect(dialog.textContent).not.toContain("stays in your Directory");
	});
});
