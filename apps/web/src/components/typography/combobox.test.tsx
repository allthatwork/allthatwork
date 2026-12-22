// @vitest-environment happy-dom

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { FontFamilyCombobox, FontWeightCombobox } from "./combobox";
import { getNextWeights } from "./get-next-weights";

const comboboxMock = vi.hoisted(() => ({
	props: undefined as { onValueChange?: (value: string[] | null) => void } | undefined,
}));

type ComboboxProps = {
	onValueChange?: (value: string[] | null) => void;
};

vi.mock("@/components/ui/combobox", () => ({
	Combobox: (props: ComboboxProps) => {
		comboboxMock.props = props;
		return null;
	},
}));

describe("FontWeightCombobox", () => {
	it("replaces the previous heading weight with one selected weight", () => {
		const onValueChange = vi.fn();
		render(<FontWeightCombobox single fontFamily="Source Sans 3" value={["600"]} onValueChange={onValueChange} />);
		comboboxMock.props?.onValueChange?.(["600", "700"]);
		expect(onValueChange).toHaveBeenCalledWith(["700"]);
	});
	it("selects regular and bold body weights, and one heading weight for a new family", () => {
		expect(getNextWeights("Source Sans 3")).toEqual(["400", "700"]);
		expect(getNextWeights("Source Sans 3", true)).toEqual(["600"]);
	});
	beforeEach(() => {
		comboboxMock.props = undefined;
	});

	it("emits selected font weights in ascending order", () => {
		const onValueChange = vi.fn();

		render(<FontWeightCombobox fontFamily="Source Sans 3" value={["400"]} onValueChange={onValueChange} />);

		comboboxMock.props?.onValueChange?.(["800", "600", "400"]);

		expect(onValueChange).toHaveBeenCalledWith(["400", "600", "800"]);
	});
});

describe("FontFamilyCombobox", () => {
	// #3985: a search with no matches scrolled an empty react-window list, which throws and took down the builder.
	it("keeps rendering when the search matches no font", async () => {
		i18n.loadAndActivate({ locale: "en-US", messages: {} });
		render(<FontFamilyCombobox value="IBM Plex Serif" />);
		await act(async () => fireEvent.click(screen.getByRole("combobox")));
		const input = await screen.findByLabelText("Search fonts");

		await act(async () => fireEvent.change(input, { target: { value: "bb" } }));

		expect(screen.getByText("No results found.")).toBeTruthy();
	});

	describe("placement", () => {
		const initial = { width: window.innerWidth, height: window.innerHeight };
		const resize = (width: number, height: number) => {
			window.innerWidth = width;
			window.innerHeight = height;
			// happy-dom has no layout: the size Floating UI keeps the list inside.
			Object.defineProperties(document.documentElement, {
				clientWidth: { configurable: true, value: width },
				clientHeight: { configurable: true, value: height },
			});
			fireEvent(window, new Event("resize"));
		};
		// The editor on a phone: a 56px bar, the panel, a 65px tab bar.
		const open = async (fieldTop: number) => {
			i18n.loadAndActivate({ locale: "en-US", messages: {} });
			const field = { top: fieldTop };
			render(
				<main style={{ overflow: "auto" }}>
					<FontFamilyCombobox value="IBM Plex Serif" />
				</main>,
			);
			const trigger = screen.getByRole("combobox");
			trigger.getBoundingClientRect = () => new DOMRect(24, field.top, 342, 40);
			screen.getByRole("main").getBoundingClientRect = () =>
				new DOMRect(0, 56, window.innerWidth, window.innerHeight - 56 - 65);
			await act(async () => fireEvent.click(trigger));
			await screen.findByLabelText("Search fonts");
			return field;
		};
		const popup = () => document.querySelector<HTMLElement>("[data-slot=combobox-content]");
		/** Where the list starts, from the position Floating UI gave it. */
		const listTop = () => Number(/translate\(\S+, (\S+)px\)/.exec(popup()?.parentElement?.style.transform ?? "")?.[1]);
		const rowsHeight = () => document.querySelector<HTMLElement>("[data-slot=combobox-list] > *")?.style.height;

		beforeEach(() => {
			vi.stubGlobal("visualViewport", undefined);
			// The list is as tall as its rows and the 74px around them.
			vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
				return this.querySelector("[data-slot=combobox-list]") ? Number.parseInt(rowsHeight() ?? "0") + 74 : 40;
			});
			vi.stubGlobal("matchMedia", (query: string) => ({
				matches: window.innerWidth >= Number(/\d+/.exec(query)?.[0]),
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
			}));
		});
		afterEach(() => {
			vi.unstubAllGlobals();
			vi.restoreAllMocks();
			Reflect.deleteProperty(document.documentElement, "clientWidth");
			Reflect.deleteProperty(document.documentElement, "clientHeight");
			window.innerWidth = initial.width;
			window.innerHeight = initial.height;
		});

		it("opens under the field at its width on a phone, down to the tab bar", async () => {
			resize(390, 844);
			await open(200);
			expect(listTop()).toBe(200 + 40 + 6);
			expect(popup()?.className).toContain("w-(--anchor-width)");
			expect(popup()?.className).not.toContain("w-[268px]");
			expect(rowsHeight()).toBe("454px");
		});

		it("opens above the field on a phone when four rows don't fit under it", async () => {
			resize(390, 844);
			await open(600);
			expect(rowsHeight()).toBe("459px");
			expect(listTop()).toBe(600 - 6 - (459 + 74));
		});

		it("opens beside the panel from the width where the editor shows it beside the page", async () => {
			resize(640, 900);
			await open(200);
			expect(popup()?.dataset.side).toBe("right");
			expect(popup()?.className).toContain("w-[268px]");
			expect(rowsHeight()).toBe("620px");
		});

		it("follows a phone window that changes size, and the panel scrolling under it", async () => {
			resize(390, 844);
			const field = await open(400);
			expect([listTop(), rowsHeight()]).toEqual([446, "254px"]);
			// happy-dom has no ResizeObserver callbacks, so the second event stands in for the list's own new height.
			await act(async () => resize(390, 700));
			await act(async () => resize(390, 700));
			expect([listTop(), rowsHeight()]).toEqual([400 - 6 - (259 + 74), "259px"]);
			field.top = 200;
			await act(async () => fireEvent.scroll(screen.getByRole("main")));
			await act(async () => fireEvent.scroll(screen.getByRole("main")));
			expect([listTop(), rowsHeight()]).toEqual([246, "310px"]);
		});

		it("stays inside a phone window so short that the field is outside it", async () => {
			resize(390, 844);
			await open(500);
			await act(async () => resize(568, 320));
			await act(async () => resize(568, 320));
			// The editor is 56 to 255 there.
			expect([listTop(), rowsHeight()]).toEqual([61, "115px"]);
		});

		it("makes room for the on-screen keyboard, and takes it back", async () => {
			resize(390, 844);
			const viewport = Object.assign(new EventTarget(), {
				offsetTop: 0,
				offsetLeft: 0,
				height: 844,
				width: 390,
				scale: 1,
			});
			vi.stubGlobal("visualViewport", viewport);
			const change = (size: Partial<typeof viewport>, event: "resize" | "scroll") =>
				act(async () => void Object.assign(viewport, size).dispatchEvent(new Event(event)));
			await open(300);
			expect(rowsHeight()).toBe("354px");
			// Shorter than the editor, then panned down by the browser. Neither resizes the window itself.
			await change({ height: 600 }, "resize");
			expect(rowsHeight()).toBe("175px");
			await change({ offsetTop: 100 }, "scroll");
			expect(rowsHeight()).toBe("275px");
			await change({ height: 844, offsetTop: 0 }, "resize");
			expect(rowsHeight()).toBe("354px");
			expect(popup()?.className).not.toContain("max-h-(--available-height)");
		});

		it("follows a desktop window that changes size", async () => {
			resize(1440, 900);
			await open(200);
			await act(async () => resize(1440, 600));
			expect([popup()?.dataset.side, rowsHeight()]).toEqual(["right", "320px"]);
		});
	});
});
