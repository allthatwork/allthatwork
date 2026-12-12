// @vitest-environment happy-dom

import type { ApplicationView } from "@reactive-resume/schema/applications/views";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { DEFAULT_APPLICATION_VIEW_FILTERS } from "@reactive-resume/schema/applications/views";
import { ManageViewsSheet } from "./manage-views-sheet";

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
});
afterEach(cleanup);

const view = (id: string, name: string, isDefault = false): ApplicationView => ({
	id,
	name,
	filters: DEFAULT_APPLICATION_VIEW_FILTERS,
	layout: { sort: { sort: "updated", dir: "desc" }, listColumns: [] },
	isDefault,
	position: 0,
	createdAt: new Date(),
	updatedAt: new Date(),
});

const ready = view("ready", "Ready to apply", true);
const flight = view("flight", "In flight");

const sheet = (props: Partial<Parameters<typeof ManageViewsSheet>[0]> = {}) =>
	render(
		<I18nProvider i18n={i18n}>
			<ManageViewsSheet
				open
				onOpenChange={() => {}}
				phone={false}
				views={[ready, flight]}
				countOf={() => 0}
				onReorder={() => {}}
				onRename={() => Promise.resolve(true)}
				onToggleDefault={() => {}}
				onDelete={() => {}}
				pinned={["flight"]}
				pinsUnsaved={false}
				onTogglePin={() => {}}
				{...props}
			/>
		</I18nProvider>,
	);

describe("ManageViewsSheet pins", () => {
	it("offers Pin or Unpin on each row, named with the view, and explains pins", async () => {
		sheet();
		expect(await screen.findByRole("button", { name: "Pin Ready to apply" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Unpin In flight" })).toBeTruthy();
		expect(screen.getByText(/Pin a view on this device to keep it above the results\./)).toBeTruthy();
		expect(screen.queryByText(/couldn't save your pins/)).toBeNull();
	});

	it("pins without touching the default star", async () => {
		const onTogglePin = vi.fn();
		const onToggleDefault = vi.fn();
		sheet({ onTogglePin, onToggleDefault });
		fireEvent.click(await screen.findByRole("button", { name: "Pin Ready to apply" }));
		fireEvent.click(screen.getByRole("button", { name: "Unpin In flight" }));
		expect(onTogglePin.mock.calls).toEqual([[ready], [flight]]);
		expect(onToggleDefault).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "A new tab opens with this view. Click to clear." })).toBeTruthy();
	});

	it("says when pins can't be saved in this browser", async () => {
		sheet({ pinsUnsaved: true });
		expect(await screen.findByText(/couldn't save your pins/)).toBeTruthy();
	});
});
