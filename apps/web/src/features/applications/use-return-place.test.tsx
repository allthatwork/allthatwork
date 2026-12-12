// @vitest-environment happy-dom

import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { useRef } from "react";
import { useReturnPlace } from "./use-return-place";
import { invalidateAccountScope, setAccountScope } from "@/libs/auth/account-scope";

type HarnessProps = {
	ids: string[];
	selectedId?: string | null;
	ready?: boolean;
	phone?: boolean;
	view?: "list" | "board";
	signature?: string;
	applicationId?: string;
	explicit?: boolean;
	empty?: boolean;
	onView?: (view: string) => void;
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
	const place = useReturnPlace({
		account: "alice",
		applicationId: props.applicationId,
		create: false,
		explicit: props.explicit ?? false,
		view,
		signature,
		selectedId,
		ready,
		refetch: props.refetch ?? (() => Promise.resolve()),
		phone,
		collectionRef,
		pageRef,
		onView: props.onView ?? (() => {}),
		onReopen: props.onReopen ?? (() => {}),
	});
	props.landed?.(place.landedId);
	return (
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
						<div key={id} data-application-id={id} data-index={index}>
							<button type="button" data-application-open>
								{id}
							</button>
						</div>
					))}
				</div>
			)}
		</div>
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
		return { top, bottom: top + ROW, left: 0, right: 0, width: 0, height: ROW, x: 0, y: top } as DOMRect;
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
function leaveFrom(selectedId: string | null, entry = "entry-1") {
	window.history.replaceState({ __TSR_key: entry }, "", "/dashboard/applications");
	scrollY = 900;
	const page = render(<Harness ids={ids} selectedId={selectedId} />);
	page.container.querySelector("#applications-group-saved")?.setAttribute("aria-expanded", "false");
	if (!selectedId) page.getByText("job12").focus();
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
		expect(sessionStorage.getItem("applications-return:entry:today")).toBeNull();
		expect(JSON.parse(sessionStorage.getItem("applications-return:entry:entry-1") ?? "{}").detail).toBe(false);
	});

	it("a place comes back once, so a reload starts from where the page is now", async () => {
		leaveFrom(null);
		window.history.replaceState({ __TSR_key: "entry-1" }, "", "/dashboard/applications");
		render(<Harness ids={ids} />);
		await flushFrame();
		expect(sessionStorage.getItem("applications-return:entry:entry-1")).toBeNull();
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
