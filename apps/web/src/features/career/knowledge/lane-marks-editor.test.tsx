// @vitest-environment happy-dom
import type { ApplicationSummary } from "@/features/applications/types";
import type { ReactNode } from "react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { LaneMarksEditor } from "./lane-marks-editor";
import { forgetLaneMarks, laneMarksStorageKey, readLaneMarks } from "@/features/applications/lane-mark-store";

const session = vi.hoisted(() => ({ user: { id: "account-a" } }));
vi.mock("@tanstack/react-router", () => ({
	useRouteContext: () => ({ session }),
	Link: ({ children, params }: { children?: ReactNode; params?: { applicationId?: string } }) => (
		<a href={`/dashboard/applications/${params?.applicationId ?? ""}`}>{children}</a>
	),
}));

const LANES = ["Platform + reliability", "AI agents", "Solutions architecture"];

function renderEditor(lanes: readonly string[] = LANES, applications?: readonly ApplicationSummary[]) {
	i18n.loadAndActivate({ locale: "en", messages: {} });
	return render(
		<I18nProvider i18n={i18n}>
			<LaneMarksEditor lanes={lanes} applications={applications} />
		</I18nProvider>,
	);
}

const row = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}`) });
const markOf = (name: string) => row(name).querySelector("[data-lane-mark]")?.getAttribute("data-lane-mark");

beforeEach(() => {
	localStorage.clear();
	session.user.id = "account-a";
	act(() => forgetLaneMarks());
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("lane marks in Preferences", () => {
	it("shows a row per saved lane in profile order with its default mark, and nothing without lanes", () => {
		const { container, unmount } = renderEditor();
		const names = [...container.querySelectorAll("button[aria-expanded]")].map((button) => button.textContent);
		expect(names).toEqual(["Platform + reliabilityLayers", "AI agentsNodes", "Solutions architectureHierarchy"]);
		expect(markOf("AI agents")).toBe("nodes purple");
		unmount();

		const empty = renderEditor([]);
		expect(empty.container.innerHTML).toBe("");
	});

	it("picks an icon and color by keyboard, shows it live, and keeps it after Done and a reload", async () => {
		const user = userEvent.setup();
		const view = renderEditor();

		await user.click(row("AI agents"));
		expect(row("AI agents").getAttribute("aria-expanded")).toBe("true");
		const icons = screen.getByRole("radiogroup", { name: "Icon" });
		expect(screen.getByRole("radio", { name: "Nodes" }).getAttribute("aria-checked")).toBe("true");

		screen.getByRole("radio", { name: "Nodes" }).focus();
		await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
		expect(icons.contains(document.activeElement)).toBe(true);
		expect(screen.getByRole("radio", { name: "Peaks" }).getAttribute("aria-checked")).toBe("true");
		screen.getByRole("radio", { name: "Purple" }).focus();
		await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
		expect(screen.getByRole("radio", { name: "Rose" }).getAttribute("aria-checked")).toBe("true");

		// The live sample: the row draws the draft before anything is stored.
		expect(markOf("AI agents")).toBe("peaks rose");
		expect(row("AI agents").textContent).toContain("Peaks");
		expect(localStorage.getItem(laneMarksStorageKey("account-a"))).toBeNull();

		await user.click(screen.getByRole("button", { name: "Done" }));
		expect(screen.queryByRole("radiogroup")).toBeNull();
		expect(document.activeElement).toBe(row("AI agents"));
		expect(JSON.parse(localStorage.getItem(laneMarksStorageKey("account-a")) ?? "")).toEqual({
			v: 1,
			marks: { "ai agents": { shape: "peaks", swatch: "rose" } },
		});

		// A reload reads it back from this device.
		view.unmount();
		act(() => forgetLaneMarks());
		renderEditor();
		expect(markOf("AI agents")).toBe("peaks rose");
	});

	it("Escape discards the draft, and Use default followed by Done restores the default", async () => {
		const user = userEvent.setup();
		renderEditor();

		await user.click(row("AI agents"));
		await user.click(screen.getByRole("radio", { name: "Bookmark" }));
		await user.click(screen.getByRole("button", { name: "Done" }));
		expect(markOf("AI agents")).toBe("bookmark purple");

		await user.click(row("AI agents"));
		await user.click(screen.getByRole("radio", { name: "Teal" }));
		expect(markOf("AI agents")).toBe("bookmark teal");
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("radiogroup")).toBeNull();
		expect(markOf("AI agents")).toBe("bookmark purple");
		expect(document.activeElement).toBe(row("AI agents"));

		await user.click(row("AI agents"));
		await user.click(screen.getByRole("button", { name: "Use default" }));
		expect(markOf("AI agents")).toBe("nodes purple");
		// Use default only resets the draft: the stored choice stays until Done.
		expect(readLaneMarks("account-a").marks).toEqual({ "ai agents": { shape: "bookmark", swatch: "purple" } });
		await user.click(screen.getByRole("button", { name: "Done" }));
		expect(markOf("AI agents")).toBe("nodes purple");
		expect(readLaneMarks("account-a").marks).toEqual({});
	});

	it("Escape cancels with focus still on the lane's row", async () => {
		const user = userEvent.setup();
		renderEditor();
		await user.click(row("AI agents"));
		expect(document.activeElement).toBe(row("AI agents"));
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("radiogroup")).toBeNull();
		expect(row("AI agents").getAttribute("aria-expanded")).toBe("false");
	});

	it("keeps one picker open at a time", async () => {
		const user = userEvent.setup();
		renderEditor();
		await user.click(row("AI agents"));
		await user.click(screen.getByRole("radio", { name: "Target" }));
		await user.click(row("Solutions architecture"));
		expect(screen.getAllByRole("radiogroup", { name: "Icon" })).toHaveLength(1);
		expect(row("AI agents").getAttribute("aria-expanded")).toBe("false");
		expect(row("Solutions architecture").getAttribute("aria-expanded")).toBe("true");
		// Opening another lane dropped the first one's draft.
		expect(markOf("AI agents")).toBe("nodes purple");
	});

	it("keeps another account's choices apart", async () => {
		const user = userEvent.setup();
		const view = renderEditor();
		await user.click(row("AI agents"));
		await user.click(screen.getByRole("radio", { name: "Peaks" }));
		await user.click(screen.getByRole("button", { name: "Done" }));
		view.unmount();

		session.user.id = "account-b";
		renderEditor();
		expect(markOf("AI agents")).toBe("nodes purple");
	});

	it("keeps the choice for this session and says so when this device can't save it", async () => {
		const user = userEvent.setup();
		const setItem = vi.fn(() => {
			throw new Error("QuotaExceededError");
		});
		vi.spyOn(window, "localStorage", "get").mockReturnValue({ ...localStorage, getItem: () => null, setItem });
		renderEditor();
		await user.click(row("AI agents"));
		await user.click(screen.getByRole("radio", { name: "Peaks" }));
		await user.click(screen.getByRole("button", { name: "Done" }));

		expect(setItem).toHaveBeenCalled();
		expect(screen.getByRole("alert").textContent).toBe("Couldn't save on this device");
		expect(markOf("AI agents")).toBe("peaks purple");
	});

	it("previews two applications under the lanes, the open lane's with its draft, and one with No lane", async () => {
		const user = userEvent.setup();
		const summary = (id: string, company: string, role: string, primary: string | null) =>
			({ id, company, role, targetingPrimaryLane: primary, targetingSecondaryLane: null }) as ApplicationSummary;
		const applications = [
			summary("arcwell", "Arcwell", "AI Engineering Manager", "AI agents"),
			summary("northstar", "Northstar", "Staff Platform Engineer", " platform + RELIABILITY"),
			summary("willow", "Willow", "Platform Engineer", null),
		];
		renderEditor(LANES, applications);
		const preview = () => {
			const heading = screen.getByRole("heading", { name: "Application preview" });
			return [...(heading.parentElement?.querySelectorAll("a") ?? [])].map((link) => ({
				text: link.textContent,
				href: link.getAttribute("href"),
				mark: link.querySelector("[data-lane-mark]")?.getAttribute("data-lane-mark"),
			}));
		};
		// Closed: the first lane with an application, then one without a primary lane.
		expect(preview()).toEqual([
			{ text: "NorthstarStaff Platform Engineer", href: "/dashboard/applications/northstar", mark: "layers blue" },
			{ text: "WillowNo lane", href: "/dashboard/applications/willow", mark: "none" },
		]);

		await user.click(row("AI agents"));
		await user.click(screen.getByRole("radio", { name: "Target" }));
		expect(preview()[0]).toEqual({
			text: "ArcwellAI Engineering Manager",
			href: "/dashboard/applications/arcwell",
			mark: "target purple",
		});
		await user.keyboard("{Escape}");
		expect(preview()[0]?.mark).toBe("layers blue");
	});

	it("leaves the preview out without applications", () => {
		renderEditor(LANES, []);
		expect(screen.queryByRole("heading", { name: "Application preview" })).toBeNull();
	});

	it("names each lane's mark in a tooltip, and leaves the icon choices their own", async () => {
		const user = userEvent.setup();
		renderEditor();
		expect(row("AI agents").querySelector("[data-lane-mark]")?.getAttribute("title")).toBe("AI agents");
		await user.click(row("AI agents"));
		const peaks = screen.getByRole("radio", { name: "Peaks" });
		expect(peaks.getAttribute("title")).toBe("Peaks");
		expect(peaks.querySelector("[data-lane-mark]")?.hasAttribute("title")).toBe(false);
	});
});
