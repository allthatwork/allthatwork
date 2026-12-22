// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@reactive-resume/ui/components/dropdown-menu";
import { DataTable, DataTableBody, DataTableCell, DataTableRow } from "./data-table";
import { ListRow, revealOnRowClassName } from "./list-row";

afterEach(cleanup);

const MENU = "has-[[aria-haspopup=menu][aria-expanded=true]]";
/** Whether the selector in the ground's class finds an open menu in the row. */
const menuOpen = (row: Element) => row.matches(":has([aria-haspopup=menu][aria-expanded=true])");
/** Whether the selector in the actions' classes does. */
const popupOpen = (row: Element) => row.matches(":has([data-popup-open])");

const menu = (
	<DropdownMenu>
		<DropdownMenuTrigger render={<button type="button">More</button>} />
		<DropdownMenuContent finalFocus={false}>
			<DropdownMenuItem>Rename</DropdownMenuItem>
		</DropdownMenuContent>
	</DropdownMenu>
);
const rowOf = () => screen.getByRole("button", { name: "More" }).closest(".group\\/row") as HTMLElement;

describe("a row whose menu is open", () => {
	it.each([
		["Escape", () => fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })],
		["a choice", () => fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }))],
	])("keeps its actions and the hover ground until the menu closes with %s", async (_name, close) => {
		// Not a link or a button, so it has no hover ground of its own.
		render(<ListRow title="A row" actions={menu} />);
		const row = rowOf();
		expect(row).toHaveClass(`${MENU}:before:bg-hover`);
		expect(row).not.toHaveClass("hover:before:bg-hover");
		expect(menuOpen(row) || popupOpen(row)).toBe(false);

		fireEvent.click(screen.getByRole("button", { name: "More" }));
		await screen.findByRole("menuitem", { name: "Rename" });
		expect(menuOpen(row) && popupOpen(row)).toBe(true);
		expect(screen.getByText("More").parentElement).toHaveClass(
			"group-has-data-popup-open/row:opacity-100",
			"group-has-data-popup-open/row:max-w-none",
			"group-has-data-popup-open/row:overflow-visible",
		);

		close();
		await waitFor(() => expect(menuOpen(row) || popupOpen(row)).toBe(false));
	});

	it("keeps the selected ground on a selected row", () => {
		render(<ListRow selected title="A row" actions={menu} />);
		expect(rowOf()).toHaveClass("before:bg-accent-soft");
		expect(rowOf().className).not.toContain("before:bg-hover");
	});

	it("doesn't take a tooltip for a menu", () => {
		// As Base UI marks the button of an open tooltip.
		render(<ListRow title="A row" trailing={<button type="button" data-popup-open="" aria-label="More" />} />);
		expect(menuOpen(rowOf())).toBe(false);
		// Nothing else in the row's classes gives it the ground for a popup inside it.
		const inner = [...rowOf().classList].filter((name) => name.startsWith("has-") && name.endsWith("before:bg-hover"));
		expect(inner).toEqual([`${MENU}:before:bg-hover`]);
	});

	const table = (selected: boolean, children: ReactNode) => (
		<DataTable columns="1fr" aria-label="Rows">
			<DataTableBody>
				<DataTableRow selected={selected}>
					<DataTableCell>{children}</DataTableCell>
				</DataTableRow>
			</DataTableBody>
		</DataTable>
	);
	it("does the same in a table, whose row can open a right-click menu itself", () => {
		const view = render(table(false, menu));
		expect(rowOf()).toHaveClass(`${MENU}:before:bg-hover`, "data-popup-open:before:bg-hover");
		view.rerender(table(true, menu));
		expect(rowOf().className).not.toContain("before:bg-hover");
	});

	it("shows what a row reveals on hover, by the shared class", () => {
		expect(revealOnRowClassName.split(" ")).toEqual(
			expect.arrayContaining(["group-has-data-popup-open/row:opacity-100", "group-data-popup-open/row:opacity-100"]),
		);
	});
});
