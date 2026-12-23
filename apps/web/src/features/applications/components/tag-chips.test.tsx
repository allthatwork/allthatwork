// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { TagChips } from "./tag-chips";

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("counts whole tags that do not fit and restores their keyboard access when space grows", () => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	let available = 100;
	let resize = () => {};
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(callback: () => void) {
				resize = callback;
			}
			observe() {}
			disconnect() {}
		},
	);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => available);
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		return { width: this.textContent === "Design systems" ? 110 : 48 } as DOMRect;
	});
	render(<TagChips fit tags={["Design systems", "Hybrid"]} onSelect={vi.fn()} />);
	expect(screen.queryByRole("button")).not.toBeInTheDocument();
	expect(screen.getByTitle("Design systems, Hybrid").textContent).toBe("+2");
	expect(screen.getByTitle("Design systems, Hybrid")).toBeVisible();
	const tags = screen.getAllByRole("button", { hidden: true });
	expect(tags.map((tag) => tag.textContent)).toEqual(["Design systems", "Hybrid"]);
	expect(tags.every((tag) => tag.tabIndex === -1)).toBe(true);
	// No room for the count either: nothing shows.
	available = 20;
	act(() => resize());
	expect(screen.getByTitle("Design systems, Hybrid")).not.toBeVisible();
	available = 170;
	act(() => resize());
	expect(screen.getByRole("button", { name: "Filter by Design systems" })).toBeVisible();
	expect(screen.getByRole("button", { name: "Filter by Hybrid" })).toBeVisible();
	available = 200;
	act(() => resize());
	expect(screen.getByRole("button", { name: "Filter by Design systems" })).toBeVisible();
	expect(screen.getByRole("button", { name: "Filter by Hybrid" })).toHaveProperty("tabIndex", 0);
});

it("counts the tags past the second without measuring when it isn't asked to fit", () => {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	const { rerender } = render(<TagChips tags={["Remote", "Startup", "Series A", "Hybrid"]} onSelect={vi.fn()} />);
	expect(screen.getAllByRole("button").map((tag) => tag.textContent)).toEqual(["Remote", "Startup"]);
	expect(screen.getByTitle("Series A, Hybrid").textContent).toBe("+2");
	rerender(<TagChips tags={["Remote", "Startup"]} onSelect={vi.fn()} />);
	expect(screen.queryByText(/^\+/)).toBeNull();
});
