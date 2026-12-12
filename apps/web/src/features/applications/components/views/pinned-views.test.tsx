// @vitest-environment happy-dom

import type { ApplicationView } from "@reactive-resume/schema/applications/views";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { DEFAULT_APPLICATION_VIEW_FILTERS } from "@reactive-resume/schema/applications/views";
import { isShownInRow, PinnedViews, revealInRow } from "./pinned-views";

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

const ready = view("ready", "Ready to apply");
const flight = view("flight", "In flight", true);
const follow = view("follow", "Follow-ups");
const counts: Record<string, number> = { ready: 1, flight: 6, follow: 0 };
const countOf = (item: ApplicationView | null) => (item ? (counts[item.id] ?? 0) : 8);

const strip = (props: Partial<Parameters<typeof PinnedViews>[0]> = {}) =>
	render(
		<I18nProvider i18n={i18n}>
			<PinnedViews
				views={[ready, flight, follow]}
				pinned={["follow", "ready"]}
				active={null}
				countOf={countOf}
				onPick={() => {}}
				{...props}
			/>
		</I18nProvider>,
	);

const chips = () => screen.getAllByRole("button").map((button) => button.textContent);

describe("PinnedViews", () => {
	it("shows nothing without pins, so the toolbar stays as it was", () => {
		const { container } = strip({ pinned: [] });
		expect(container.textContent).toBe("");
	});

	it("shows All applications, then the pins in the views' order with the menu's counts, skipping deleted ids", () => {
		strip({ pinned: ["follow", "gone", "ready"] });
		expect(screen.getByRole("group", { name: "Pinned views" })).toBeTruthy();
		expect(chips()).toEqual(["All applications8", "Ready to apply1", "Follow-ups0"]);
	});

	it("follows a rename, a reorder and an unpin from the views it's given", () => {
		const { rerender } = strip();
		const renamed = { ...ready, name: "Apply next" };
		rerender(
			<I18nProvider i18n={i18n}>
				<PinnedViews
					views={[follow, flight, renamed]}
					pinned={["ready", "follow", "flight"]}
					active={null}
					countOf={countOf}
					onPick={() => {}}
				/>
			</I18nProvider>,
		);
		expect(chips()).toEqual(["All applications8", "Follow-ups0", "In flight6", "Apply next1"]);
	});

	it("picks a view through the menu's path, a zero-count one included", () => {
		const onPick = vi.fn();
		strip({ onPick });
		fireEvent.click(screen.getByRole("button", { name: /Follow-ups/ }));
		expect(onPick).toHaveBeenCalledWith(follow);
	});

	it("marks the active view, marks All only outside a view, and marks nothing for an unpinned view", () => {
		strip();
		expect(screen.getByRole("button", { name: /All applications/ }).getAttribute("aria-pressed")).toBe("true");
		cleanup();

		strip({ active: ready });
		expect(screen.getByRole("button", { name: /Ready to apply/ }).getAttribute("aria-pressed")).toBe("true");
		expect(screen.getByRole("button", { name: /All applications/ }).getAttribute("aria-pressed")).toBe("false");
		cleanup();

		strip({ active: flight });
		expect(screen.queryAllByRole("button", { pressed: true })).toEqual([]);
	});

	it("scrolls only the strip sideways to show the active pin", () => {
		const element = (left: number, right: number, scrollLeft = 0) =>
			({ scrollLeft, getBoundingClientRect: () => ({ left, right }) }) as unknown as HTMLElement;
		const row = element(16, 374, 100);
		revealInRow(row, element(300, 450));
		expect(row.scrollLeft).toBe(176);
		revealInRow(row, element(-40, 60));
		expect(row.scrollLeft).toBe(120);
		revealInRow(row, element(40, 200));
		expect(row.scrollLeft).toBe(120);
	});

	it("scrolls to the active pin when it appears, as when the view in use is pinned", () => {
		const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
			this: HTMLElement,
		) {
			return (this.getAttribute("role") === "group" ? { left: 0, right: 300 } : { left: 500, right: 600 }) as DOMRect;
		});
		const props = { views: [ready, flight, follow], active: flight, countOf, onPick: () => {} };
		const { rerender } = render(
			<I18nProvider i18n={i18n}>
				<PinnedViews {...props} pinned={["ready"]} />
			</I18nProvider>,
		);
		const row = screen.getByRole("group", { name: "Pinned views" });
		expect(row.scrollLeft).toBe(0);

		rerender(
			<I18nProvider i18n={i18n}>
				<PinnedViews {...props} pinned={["ready", "flight"]} />
			</I18nProvider>,
		);
		expect(row.scrollLeft).toBe(300);
		rect.mockRestore();
	});

	it("tells whether the whole chip shows in the strip", () => {
		const element = (left: number, right: number) =>
			({ getBoundingClientRect: () => ({ left, right }) }) as unknown as HTMLElement;
		const row = element(16, 374);
		expect(isShownInRow(row, element(40, 200))).toBe(true);
		expect(isShownInRow(row, element(15.5, 374.5))).toBe(true);
		expect(isShownInRow(row, element(300, 450))).toBe(false);
		expect(isShownInRow(row, element(-40, 60))).toBe(false);
	});

	describe("when chips change width", () => {
		// The active chip sits at `place` in content coordinates; the strip shows 0 to 300 of its content.
		let place = { left: 100, right: 200 };
		let onResize: () => void = () => {};
		const observed: Element[] = [];
		const realObserver = globalThis.ResizeObserver;

		const mount = () => {
			place = { left: 100, right: 200 };
			observed.length = 0;
			globalThis.ResizeObserver = class {
				constructor(callback: () => void) {
					onResize = callback;
				}
				observe(target: Element) {
					observed.push(target);
				}
				unobserve() {}
				disconnect() {
					observed.length = 0;
				}
			} as unknown as typeof ResizeObserver;
			vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
				if (this.getAttribute("role") === "group") return { left: 0, right: 300 } as DOMRect;
				const row = this.parentElement as HTMLElement;
				const scrolled = row.scrollLeft;
				if (this.getAttribute("aria-pressed") === "true")
					return { left: place.left - scrolled, right: place.right - scrolled } as DOMRect;
				return { left: -scrolled, right: 50 - scrolled } as DOMRect;
			});
			strip({ active: follow, pinned: ["ready", "follow"] });
			return screen.getByRole("group", { name: "Pinned views" });
		};

		afterEach(() => {
			globalThis.ResizeObserver = realObserver;
			vi.restoreAllMocks();
		});

		it("watches the strip and every chip", () => {
			const row = mount();
			expect(observed).toEqual([row, ...row.children]);
		});

		it("keeps the active pin in sight when an earlier pin grows, as after a rename", () => {
			const row = mount();
			expect(row.scrollLeft).toBe(0);
			place = { left: 330, right: 430 };
			onResize();
			expect(row.scrollLeft).toBe(130);
		});

		it("leaves the strip where the person scrolled it, away from the active pin", () => {
			const row = mount();
			row.scrollLeft = 220;
			fireEvent.scroll(row);
			place = { left: 330, right: 430 };
			onResize();
			expect(row.scrollLeft).toBe(220);
		});

		it("follows again once the person scrolls the active pin back into sight", () => {
			const row = mount();
			row.scrollLeft = 220;
			fireEvent.scroll(row);
			row.scrollLeft = 50;
			fireEvent.scroll(row);
			place = { left: 330, right: 430 };
			onResize();
			expect(row.scrollLeft).toBe(130);
		});
	});

	it("leaves the active view alone when its chip is pressed again, so unsaved changes stay", () => {
		const onPick = vi.fn();
		strip({ active: ready, onPick });
		fireEvent.click(screen.getByRole("button", { name: /Ready to apply/ }));
		expect(onPick).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: /All applications/ }));
		expect(onPick).toHaveBeenCalledWith(null);
	});
});
