// @vitest-environment happy-dom
import type { ApplicationSummary } from "../types";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { nextSelection, SplitList, splitOrder } from "./split-list";
import { providers, summary } from "./split-test-setup";

const mocks = vi.hoisted(() => ({ moveWithUndo: vi.fn(), logFollowUp: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
	useRouteContext: () => ({ session: { user: { timezone: "UTC" } } }),
}));
vi.mock("@/libs/orpc/client", () => ({
	orpc: {
		applications: {
			lanes: {
				get: {
					queryOptions: () => ({ queryKey: ["lanes"], queryFn: () => new Promise(() => {}) }),
					queryKey: () => ["lanes"],
				},
			},
		},
		career: { savedItems: { queryOptions: () => ({ queryKey: ["offers"], queryFn: async () => [] }) } },
	},
}));
vi.mock("../use-application-actions", () => ({
	useInvalidateApplications: () => vi.fn(),
	useMoveWithUndo: () => mocks.moveWithUndo,
	useTrashWithUndo: () => vi.fn(),
	useApplicationActions: () => ({ logFollowUp: { isPending: false, mutate: mocks.logFollowUp } }),
}));

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe("splitOrder", () => {
	it("sorts across every stage by the current sort, then by role, then by id", () => {
		const rows = [
			summary({ id: "c", role: "Writer", status: "saved", updatedAt: new Date("2026-12-03") }),
			summary({ id: "b", role: "Analyst", status: "interview", updatedAt: new Date("2026-12-03") }),
			summary({ id: "a", role: "Analyst", status: "offer", updatedAt: new Date("2026-12-03") }),
			summary({ id: "d", role: "Zoologist", status: "applied", updatedAt: new Date("2026-12-09") }),
		];
		expect(splitOrder(rows, { sort: "updated", dir: "desc" }).map((row) => row.id)).toEqual(["d", "a", "b", "c"]);
		expect(splitOrder(rows, { sort: "updated", dir: "asc" }).map((row) => row.id)).toEqual(["a", "b", "c", "d"]);
	});
});

describe("nextSelection", () => {
	it("keeps a selection that stays, whatever the order", () => {
		expect(nextSelection(["a", "b", "c"], ["c", "b", "a"], "b")).toBe("b");
	});
	it("moves to the next row when the selected one goes, else the previous, else nothing", () => {
		expect(nextSelection(["a", "b", "c"], ["a", "c"], "b")).toBe("c");
		expect(nextSelection(["a", "b", "c", "d"], ["a", "d"], "b")).toBe("d");
		expect(nextSelection(["a", "b", "c"], ["a", "b"], "c")).toBe("b");
		expect(nextSelection(["a"], [], "a")).toBeNull();
		expect(nextSelection([], ["a"], "z")).toBeNull();
		expect(nextSelection(["a"], ["a"], null)).toBeNull();
	});
});

const rows = [
	summary({
		id: "one",
		company: "Arcwell",
		targetingPrimaryLane: "AI agents",
		role: "AI Engineering Manager",
		followUpAt: new Date("2099-01-05T12:00:00Z"),
		followUpNote: "Email Leo",
	}),
	summary({ id: "two", company: "Bloom", role: "Solutions Architect", status: "saved", activity: [] }),
	summary({ id: "three", company: "Cairn", role: "Agent Systems Engineer" }),
];
const list = (props: Partial<Parameters<typeof SplitList>[0]> = {}) => {
	const onPick = vi.fn<(application: ApplicationSummary, how: string) => void>();
	render(<SplitList applications={rows} selectedId="one" characterShortcuts onPick={onPick} {...props} />, {
		wrapper: providers(),
	});
	return onPick;
};
const row = (company: string) => screen.getByRole("button", { name: new RegExp(`^${company}`) });

it("shows the company, its stage, the role and one next step, and highlights one row without a checkbox", () => {
	list();
	expect(row("Arcwell").textContent).toMatch(/^ArcwellAppliedAI Engineering ManagerEmail Leo · Jan 5$/);
	expect(row("Arcwell").querySelector("[data-lane-mark]")?.getAttribute("aria-label")).toBe("AI agents");
	expect(row("Bloom").querySelector("[data-lane-mark]")?.getAttribute("aria-label")).toBe("No lane");
	expect(row("Bloom").textContent).toContain("Saved");
	expect(row("Bloom").textContent).toContain("Not applied yet");
	expect(row("Arcwell").getAttribute("aria-current")).toBe("true");
	expect(row("Bloom").getAttribute("aria-current")).toBeNull();
	expect(screen.queryByRole("checkbox")).toBeNull();
});

it("steps with J and K and the arrow keys, moving focus and the selection together", () => {
	const onPick = list();
	row("Arcwell").focus();
	fireEvent.keyDown(row("Arcwell"), { key: "j", code: "KeyJ" });
	expect(document.activeElement).toBe(row("Bloom"));
	expect(onPick).toHaveBeenLastCalledWith(rows[1], "step");
	fireEvent.keyDown(row("Bloom"), { key: "ArrowDown" });
	expect(document.activeElement).toBe(row("Cairn"));
	expect(onPick).toHaveBeenLastCalledWith(rows[2], "step");
	fireEvent.keyDown(row("Cairn"), { key: "k", code: "KeyK" });
	expect(onPick).toHaveBeenLastCalledWith(rows[1], "step");
	fireEvent.keyDown(row("Bloom"), { key: "ArrowUp" });
	expect(onPick).toHaveBeenLastCalledWith(rows[0], "step");
	fireEvent.keyDown(row("Arcwell"), { key: "Enter" });
	expect(onPick).toHaveBeenLastCalledWith(rows[0], "enter");
	fireEvent.click(row("Cairn"));
	expect(onPick).toHaveBeenLastCalledWith(rows[2], "click");
});

it("leaves J and K alone when character shortcuts are off, and in fields", () => {
	const onPick = list({ characterShortcuts: false });
	row("Arcwell").focus();
	fireEvent.keyDown(row("Arcwell"), { key: "j", code: "KeyJ" });
	expect(onPick).not.toHaveBeenCalled();
	fireEvent.keyDown(row("Arcwell"), { key: "ArrowDown" });
	expect(onPick).toHaveBeenCalledWith(rows[1], "step");
});

it("moves a focused row's stage with 1 to 5 and logs a follow-up with F, as the list does", () => {
	list();
	row("Arcwell").focus();
	fireEvent.keyDown(row("Arcwell"), { key: "4", code: "Digit4" });
	expect(mocks.moveWithUndo).toHaveBeenCalledWith(
		expect.objectContaining({ applications: [rows[0]], description: "Moved to Interview" }),
	);
	fireEvent.keyDown(row("Arcwell"), { key: "f", code: "KeyF" });
	expect(mocks.logFollowUp).toHaveBeenCalledWith({ id: "one" });
});

it("logs a follow-up with F on a saved job only while its follow-up is due", () => {
	const saved: Partial<ApplicationSummary> = { status: "saved", activity: [] };
	list({
		applications: [
			summary({ ...saved, id: "due", company: "Dune", followUpAt: new Date(Date.now() - 86_400_000) }),
			summary({ ...saved, id: "later", company: "Elm", followUpAt: new Date(Date.now() + 5 * 86_400_000) }),
			summary({ ...saved, id: "unset", company: "Fjord" }),
		],
		selectedId: "due",
	});
	for (const company of ["Elm", "Fjord", "Dune"]) {
		row(company).focus();
		fireEvent.keyDown(row(company), { key: "f", code: "KeyF" });
	}
	expect(mocks.logFollowUp.mock.calls).toEqual([[{ id: "due" }]]);
});

it("keeps the selected row in view when the order changes beside the details, but doesn't scroll a phone's page", () => {
	const intoView = vi.fn();
	HTMLElement.prototype.scrollIntoView = intoView;
	const element = (order: typeof rows, followOrder: boolean, selectedId = "three") => (
		<SplitList
			applications={order}
			selectedId={selectedId}
			characterShortcuts
			followOrder={followOrder}
			onPick={vi.fn()}
		/>
	);
	const { rerender } = render(element(rows, true), { wrapper: providers() });
	intoView.mockClear();
	rerender(element(rows.toReversed(), true));
	expect(intoView).toHaveBeenCalledTimes(1);
	expect(intoView.mock.contexts[0]).toBe(row("Cairn"));

	intoView.mockClear();
	rerender(element(rows, false));
	expect(intoView).not.toHaveBeenCalled();
	// A new selection still comes into view on a phone.
	rerender(element(rows, false, "two"));
	expect(intoView.mock.contexts[0]).toBe(row("Bloom"));
});
