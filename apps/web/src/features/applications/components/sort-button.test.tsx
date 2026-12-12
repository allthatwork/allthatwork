// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { SortButton } from "./sort-button";

afterEach(cleanup);

const open = (grouped = true) => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	render(
		<I18nProvider i18n={i18n}>
			<SortButton sort={{ sort: "updated", dir: "desc" }} onChange={vi.fn()} grouped={grouped} />
		</I18nProvider>,
	);
	fireEvent.click(screen.getByRole("button", { name: /Sort: Updated/ }));
};

it("says the order holds in each stage where rows are grouped by stage", async () => {
	open();
	expect(await screen.findByText("Sort by")).toBeTruthy();
	expect(screen.getByText("in each stage")).toBeTruthy();
});

it("leaves that out for Split's one list across stages", async () => {
	open(false);
	expect(await screen.findByText("Sort by")).toBeTruthy();
	expect(screen.queryByText("in each stage")).toBeNull();
});
