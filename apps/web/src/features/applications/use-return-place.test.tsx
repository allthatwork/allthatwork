// @vitest-environment happy-dom

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { useEffect, useRef } from "react";
import { useReturnArrival, useReturnPlace } from "./use-return-place";
import { invalidateAccountScope, setAccountScope } from "@/libs/auth/account-scope";

type HarnessProps = {
	ids: string[];
	selectedId?: string | null;
	ready?: boolean;
	phone?: boolean;
	view?: "list" | "board";
	signature?: string;
	applicationId?: string;
	/** Arrived from the editor (its back button); a link with an applicationId defaults to it. */
	fromEditor?: boolean;
	explicit?: boolean;
	empty?: boolean;
	split?: boolean;
	/** The row Split shows as selected. */
	current?: string | undefined;
	/** Jobs that exist but aren't rows (outside the filters). */
	extra?: string[];
	/** Rows held in place after they stopped matching the filters. */
	stale?: string[];
	onView?: (view: string) => void;
	/** Arrived from the navigation, which opens the setting's tab. */
	tabFromSetting?: boolean;
	onReopen?: (id: string) => void;
	refetch?: () => Promise<unknown>;
	landed?: (id: string | null) => void;
};

/** Rows sit 100px apart from the top of the window; `scrollY` moves them all. */
let scrollY = 0;
const ROW = 100;

function Harness({
	ids,
	selectedId = null,
	ready = true,
	phone = false,
	view = "list",
	signature = "s",
	...props
}: HarnessProps) {
	const collectionRef = useRef<HTMLDivElement>(null);
	const pageRef = useRef<HTMLDivElement>(null);
	const arrival = useReturnArrival({
		account: "alice",
		applicationId: props.applicationId,
		create: false,
		explicit: props.explicit ?? false,
		fromEditor: props.fromEditor ?? props.applicationId !== undefined,
	});
	const place = useReturnPlace({
		arrival,
		account: "alice",
		tab: { viewId: null, viewColumns: null },
		view,
		signature,
		selectedId,
		ready,
		refetch: props.refetch ?? (() => Promise.resolve()),
		phone,
		split: props.split ?? false,
		collectionRef,
		pageRef,
		onView: props.onView ?? (() => {}),
		tabFromSetting: props.tabFromSetting ?? false,
		onReopen: props.onReopen ?? (() => {}),
		exists: (id) => ids.includes(id) || (props.extra ?? []).includes(id),
	});
	props.landed?.(place.landedId);
	return (
		<>
			<nav>
				<a href="/dashboard/documents">Documents</a>
			</nav>
			<div ref={pageRef}>
				<input aria-label="search" />
				{props.empty ? (
					<div data-slot="empty-state">
						<h2>No matching applications</h2>
					</div>
				) : (
					<div ref={collectionRef}>
						<button type="button" id="applications-group-saved" aria-expanded={!place.collapsed?.includes("saved")}>
							Saved
						</button>
						{ids.map((id, index) => (
							<div
								key={id}
								data-application-id={id}
								data-index={index}
								data-stale={props.stale?.includes(id) || undefined}
							>
								<button type="button" data-application-open aria-current={props.current === id ? "true" : undefined}>
									{id}
								</button>
							</div>
						))}
					</div>
				)}
			</div>
		</>
	);
}

const flushFrame = async () => {
	await act(async () => {});
	act(() => vi.runOnlyPendingTimers());
};

beforeEach(() => {
	sessionStorage.clear();
	setAccountScope("alice");
	scrollY = 0;
	window.history.replaceState({ __TSR_key: "entry-1" }, "", "/dashboard/applications");
	vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
	vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		const index = Number(this.dataset.index ?? 0);
		const top = index * ROW - scrollY;
		return { top, bottom: top + ROW, left: 0, right: 600, width: 600, height: ROW, x: 0, y: top } as DOMRect;
	});
	vi.spyOn(window, "scrollBy").mockImplementation(((options: ScrollToOptions) => {
		scrollY += options.top ?? 0;
	}) as typeof window.scrollBy);
	HTMLElement.prototype.scrollIntoView = vi.fn();
	Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const ids = Array.from({ length: 20 }, (_, index) => `job${index}`);

/** Leave the page from row 12, scrolled so it sits 300px from the top, with group Saved folded. */
function leaveFrom(selectedId: string | null, entry = "entry-1", how: "focus" | "nav" | "none" | "split" = "focus") {
	window.history.replaceState({ __TSR_key: entry }, "", "/dashboard/applications");
	scrollY = 900;
	const page = render(<Harness ids={ids} selectedId={selectedId} current={how === "split" ? "job12" : undefined} />);
	page.container.querySelector("#applications-group-saved")?.setAttribute("aria-expanded", "false");
	if (!selectedId && how !== "none" && how !== "split") page.getByText("job12").focus();
	// A tap on the bottom bar takes focus off the row just before the page goes.
	if (how === "nav") page.getByText("Documents").focus();
	page.unmount();
	window.history.replaceState({ __TSR_key: "elsewhere" }, "", "/dashboard/applications");
	scrollY = 0;
}

describe("useReturnPlace", () => {
	it("Back brings the row under review to its old offset by id after a reorder, focused, without opening it", async () => {
		leaveFrom(null);
		window.history.replaceState({ __TSR_key: "entry-1" }, "", "/dashboard/applications");
		const reordered = ["job12", ...ids.filter((id) => id !== "job12")];
		const onReopen = vi.fn();
		const landed = vi.fn();
		const page = render(<Harness ids={reordered} onReopen={onReopen} landed={landed} />);
		const group = () => page.container.querySelector("#applications-group-saved")?.getAttribute("aria-expanded");
		expect(group()).toBe("false");
		await flushFrame();
		const row = page.container.querySelector<HTMLElement>('[data-application-id="job12"]');
		expect(row?.getBoundingClientRect().top).toBe(300);
		expect(document.activeElement).toBe(page.getByText("job12"));
		expect(onReopen).not.toHaveBeenCalled();
		expect(landed).toHaveBeenLastCalledWith("job12");
		// The folded groups are handed over once; a List rebuilt later in the visit opens them as before.
		expect(group()).toBe("true");
		// Opening another row's sheet moves the mark to it.
		page.rerender(<Harness ids={reordered} selectedId="job5" landed={landed} />);
		expect(landed).toHaveBeenLastCalledWith(null);
	});

	it("a plain return in the tab gets the last list back, including its view", async () => {
		leaveFrom(null);
		const onView = vi.fn();
		const page = render(<Harness ids={ids} view="board" onView={onView} />);
		expect(onView).toHaveBeenCalledWith("list");
		await flushFrame();
		expect(document.activeElement).not.toBe(page.getByText("job12"));
		page.rerender(<Harness ids={ids} view="list" onView={onView} />);
		await flushFrame();
		expect(document.activeElement).toBe(page.getByText("job12"));
	});

	it("a visit from the navigation keeps the setting's tab over the last list's", async () => {
		leaveFrom(null);
		const onView = vi.fn();
		render(<Harness ids={ids} view="board" onView={onView} tabFromSetting />);
		await flushFrame();
		expect(onView).not.toHaveBeenCalled();
	});

	it("waits for the rows and the same filters, and lands only once", async () => {
		leaveFrom(null);
		const page = render(<Harness ids={ids} ready={false} signature="other" />);
		await flushFrame();
		page.rerender(<Harness ids={ids} ready signature="other" />);
		await flushFrame();
		expect(document.activeElement).not.toBe(page.getByText("job12"));
		page.rerender(<Harness ids={ids} ready signature="s" />);
		await flushFrame();
		expect(document.activeElement).toBe(page.getByText("job12"));
		page.getByText("job3").focus();
		page.rerender(<Harness ids={[...ids].reverse()} ready signature="s" />);
		await flushFrame();
		expect(document.activeElement).toBe(page.getByText("job3"));
	});

	it("a removed row never reopens: a phone lands on the next surviving neighbour without opening it", async () => {
		leaveFrom("job12");
		const onReopen = vi.fn();
		const page = render(<Harness ids={ids.filter((id) => id !== "job12")} phone onReopen={onReopen} />);
		await flushFrame();
		expect(onReopen).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(page.getByText("job13"));
	});

	it("a phone that left from the open sheet comes back to it", async () => {
		leaveFrom("job12");
		const onReopen = vi.fn();
		render(<Harness ids={ids} phone onReopen={onReopen} />);
		await flushFrame();
		expect(onReopen).toHaveBeenCalledWith("job12");
	});

	it("with no rows left, focus goes to the empty state", async () => {
		leaveFrom("job12");
		const page = render(<Harness ids={[]} empty />);
		await flushFrame();
		expect(document.activeElement).toBe(page.getByText("No matching applications"));
	});

	it("never fights a scroll that started before the rows arrived, nor steals focus while typing", async () => {
		leaveFrom(null);
		const page = render(<Harness ids={ids} ready={false} />);
		window.dispatchEvent(new WheelEvent("wheel"));
		page.rerender(<Harness ids={ids} ready />);
		await flushFrame();
		expect(window.scrollBy).not.toHaveBeenCalled();
		page.unmount();

		leaveFrom(null);
		const typing = render(<Harness ids={ids} ready={false} />);
		typing.getByLabelText("search").focus();
		typing.rerender(<Harness ids={ids} ready />);
		await flushFrame();
		expect(document.activeElement).toBe(typing.getByLabelText("search"));
	});

	it("reads the list again before landing, so a job removed elsewhere is already gone", async () => {
		leaveFrom(null);
		let done = () => {};
		const refetch = vi.fn(() => new Promise<void>((resolve) => (done = resolve)));
		const page = render(<Harness ids={ids} refetch={refetch} />);
		await flushFrame();
		expect(refetch).toHaveBeenCalledOnce();
		expect(document.activeElement).not.toBe(page.getByText("job12"));
		page.rerender(<Harness ids={ids.filter((id) => id !== "job12")} refetch={refetch} />);
		done();
		await flushFrame();
		expect(document.activeElement).toBe(page.getByText("job13"));
	});

	it("Back that renders the page once more under the next address still keeps the place under its own entry", async () => {
		window.history.replaceState({ __TSR_key: "entry-1" }, "", "/dashboard/applications");
		const page = render(<Harness ids={ids} selectedId="job12" />);
		page.rerender(<Harness ids={ids} selectedId={null} />);
		window.history.replaceState({ __TSR_key: "today" }, "", "/dashboard");
		page.rerender(<Harness ids={ids} selectedId={null} />);
		page.unmount();
		const entries = JSON.parse(sessionStorage.getItem("applications-return:entries") ?? "{}");
		expect(entries.today).toBeUndefined();
		expect(entries["entry-1"].detail).toBe(false);
	});

	it("a place comes back once, so a reload starts from where the page is now", async () => {
		leaveFrom(null);
		window.history.replaceState({ __TSR_key: "entry-1" }, "", "/dashboard/applications");
		render(<Harness ids={ids} />);
		await flushFrame();
		expect(JSON.parse(sessionStorage.getItem("applications-return:entries") ?? "{}")["entry-1"]).toBeUndefined();
		expect(sessionStorage.getItem("applications-return:last")).toBeNull();
		const onView = vi.fn();
		render(<Harness ids={ids} view="board" onView={onView} />);
		await flushFrame();
		expect(onView).not.toHaveBeenCalled();
	});

	it("keeps nothing when the page goes because the account signed out", async () => {
		window.history.replaceState({ __TSR_key: "entry-1" }, "", "/dashboard/applications");
		const page = render(<Harness ids={ids} selectedId="job12" />);
		invalidateAccountScope();
		page.unmount();
		expect(Object.keys(sessionStorage)).toEqual([]);
	});

	it("a tap on the navigation that took focus off the row still comes back to that row", async () => {
		leaveFrom(null, "entry-1", "nav");
		window.history.replaceState({ __TSR_key: "entry-1" }, "", "/dashboard/applications");
		const page = render(<Harness ids={ids} />);
		await flushFrame();
		expect(document.activeElement).toBe(page.getByText("job12"));
		expect(page.getByText("job12").closest("[data-application-id]")?.getBoundingClientRect().top).toBe(300);
	});

	it("with no row under review, lands on the row that was on screen instead of the first row", async () => {
		leaveFrom(null, "entry-1", "none");
		window.history.replaceState({ __TSR_key: "entry-1" }, "", "/dashboard/applications");
		const page = render(<Harness ids={ids} />);
		await flushFrame();
		expect(document.activeElement).toBe(page.getByText("job9"));
		expect(scrollY).toBe(900);
		expect(HTMLElement.prototype.scrollIntoView).not.toHaveBeenCalled();
	});

	it("on a desktop, the editor's back button returns to the job's row, focused, without opening its sheet", async () => {
		leaveFrom("job12");
		const onReopen = vi.fn();
		const page = render(<Harness ids={ids} applicationId="job12" onReopen={onReopen} />);
		await flushFrame();
		expect(onReopen).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(page.getByText("job12"));
		expect(page.getByText("job12").closest("[data-application-id]")?.getBoundingClientRect().top).toBe(300);
	});

	it("on a phone that left from the job's details, the editor's back button returns to them", async () => {
		leaveFrom("job12");
		const onReopen = vi.fn();
		render(<Harness ids={ids} applicationId="job12" phone onReopen={onReopen} />);
		await flushFrame();
		expect(onReopen).toHaveBeenCalledWith("job12");
	});

	it("a link to the same job from anywhere but the editor is a destination of its own: no place", async () => {
		leaveFrom("job12");
		const onView = vi.fn();
		const page = render(<Harness ids={ids} view="board" applicationId="job12" fromEditor={false} onView={onView} />);
		await flushFrame();
		expect(onView).not.toHaveBeenCalled();
		expect(document.activeElement).not.toBe(page.getByText("job12"));
	});

	it("a job removed while the editor was open lands on its neighbour, with no sheet", async () => {
		leaveFrom("job12");
		const onReopen = vi.fn();
		const left = render(<Harness ids={ids.filter((id) => id !== "job12")} applicationId="job12" onReopen={onReopen} />);
		await flushFrame();
		expect(onReopen).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(left.getByText("job13"));
	});

	it("in Split, the place keeps Split's selected role and leaves the landing to Split: no sheet, no scroll", async () => {
		leaveFrom(null, "entry-1", "split");
		expect(JSON.parse(sessionStorage.getItem("applications-return:last") ?? "{}").selectedId).toBe("job12");
		const onReopen = vi.fn();
		render(<Harness ids={ids} split applicationId="job12" onReopen={onReopen} />);
		await flushFrame();
		expect(onReopen).not.toHaveBeenCalled();
		expect(window.scrollBy).not.toHaveBeenCalled();
	});

	it("the editor's back button keeps its place after the address drops ?applicationId, before the list is read again", async () => {
		leaveFrom("job12");
		let done = () => {};
		const refetch = () => new Promise<void>((resolve) => (done = resolve));
		const page = render(<Harness ids={ids} applicationId="job12" refetch={refetch} />);
		await flushFrame();
		// The route clears ?applicationId from the address at once.
		page.rerender(<Harness ids={ids} refetch={refetch} />);
		done();
		await flushFrame();
		expect(document.activeElement).toBe(page.getByText("job12"));
	});

	it("a job held in place after it stopped matching counts as gone: the link back opens nothing", async () => {
		leaveFrom("job12");
		const onReopen = vi.fn();
		const page = render(<Harness ids={ids} stale={["job12"]} applicationId="job12" onReopen={onReopen} />);
		await flushFrame();
		expect(onReopen).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(page.getByText("job13"));
	});

	it("a job that was only in the sheet (outside the filters) never reopens on a desktop: the place's row gets the focus", async () => {
		window.history.replaceState({ __TSR_key: "entry-1" }, "", "/dashboard/applications");
		scrollY = 900;
		const left = render(<Harness ids={ids} selectedId="closed-job" />);
		left.unmount();
		scrollY = 0;
		const onReopen = vi.fn();
		const page = render(<Harness ids={ids} applicationId="closed-job" onReopen={onReopen} />);
		await flushFrame();
		expect(onReopen).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(page.getByText("job9"));
	});

	it("brings a Board card past the right edge into view before focusing it", async () => {
		leaveFrom(null);
		window.history.replaceState({ __TSR_key: "entry-1" }, "", "/dashboard/applications");
		const rect = HTMLElement.prototype.getBoundingClientRect as unknown as ReturnType<typeof vi.fn>;
		const base = rect.getMockImplementation() as (this: HTMLElement) => DOMRect;
		rect.mockImplementation(function (this: HTMLElement) {
			const box = base.call(this);
			return this.dataset.index === "12" ? ({ ...box, left: 1500, right: 1756 } as DOMRect) : box;
		});
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
		render(<Harness ids={ids} />);
		await flushFrame();
		expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();
	});

	it("a phone that left from the details of a job outside the list returns to them while the job is still there", async () => {
		window.history.replaceState({ __TSR_key: "entry-1" }, "", "/dashboard/applications");
		const left = render(<Harness ids={ids} selectedId="new-job" extra={["new-job"]} phone />);
		left.unmount();
		const onReopen = vi.fn();
		render(<Harness ids={ids} extra={["new-job"]} applicationId="new-job" phone onReopen={onReopen} />);
		await flushFrame();
		expect(onReopen).toHaveBeenCalledWith("new-job");
		cleanup();

		window.history.replaceState({ __TSR_key: "entry-2" }, "", "/dashboard/applications");
		const again = render(<Harness ids={ids} selectedId="new-job" extra={["new-job"]} phone />);
		again.unmount();
		const gone = vi.fn();
		render(<Harness ids={ids} applicationId="new-job" phone onReopen={gone} />);
		await flushFrame();
		expect(gone).not.toHaveBeenCalled();
	});

	it("reports a scroll, key or click before the rows arrive, so Split stays where the user is too", async () => {
		leaveFrom("job12");
		const report = vi.fn();
		function Probe() {
			const collectionRef = useRef<HTMLDivElement>(null);
			const pageRef = useRef<HTMLDivElement>(null);
			const arrival = useReturnArrival({
				account: "alice",
				applicationId: undefined,
				create: false,
				explicit: false,
				fromEditor: false,
			});
			const place = useReturnPlace({
				arrival,
				account: "alice",
				tab: { viewId: null, viewColumns: null },
				view: "list",
				signature: "s",
				selectedId: null,
				ready: false,
				refetch: () => Promise.resolve(),
				phone: false,
				split: true,
				collectionRef,
				pageRef,
				onView: () => {},
				onReopen: () => {},
				exists: () => true,
			});
			useEffect(() => report(place.moved));
			return <div ref={pageRef} />;
		}
		window.history.replaceState({ __TSR_key: "entry-1" }, "", "/dashboard/applications");
		render(<Probe />);
		expect(report).toHaveBeenLastCalledWith(false);
		act(() => void window.dispatchEvent(new WheelEvent("wheel")));
		expect(report).toHaveBeenLastCalledWith(true);
	});

	it("typing before the list arrives cancels the return: nothing opens and the cursor stays in the field", async () => {
		leaveFrom("job12");
		const onReopen = vi.fn();
		const page = render(<Harness ids={ids} ready={false} applicationId="job12" phone onReopen={onReopen} />);
		page.getByLabelText("search").focus();
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "r" }));
		page.rerender(<Harness ids={ids} ready applicationId="job12" phone onReopen={onReopen} />);
		await flushFrame();
		expect(onReopen).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(page.getByLabelText("search"));
	});

	it("moving to another row moves the mark off the row the page came back to", async () => {
		leaveFrom(null);
		window.history.replaceState({ __TSR_key: "entry-1" }, "", "/dashboard/applications");
		const landed = vi.fn();
		const page = render(<Harness ids={ids} landed={landed} />);
		await flushFrame();
		expect(landed).toHaveBeenLastCalledWith("job12");
		act(() => page.getByText("job13").focus());
		expect(landed).toHaveBeenLastCalledWith(null);
	});

	it("a link to a different job or with its own filters leaves the place alone", async () => {
		leaveFrom(null);
		const onView = vi.fn();
		const page = render(<Harness ids={ids} view="board" applicationId="job3" onView={onView} />);
		await flushFrame();
		expect(onView).not.toHaveBeenCalled();
		page.unmount();
		leaveFrom(null);
		render(<Harness ids={ids} view="board" explicit onView={onView} />);
		await flushFrame();
		expect(onView).not.toHaveBeenCalled();
	});
});
