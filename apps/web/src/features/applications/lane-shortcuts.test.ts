import type { ApplicationSummary } from "./types";
import type { ApplicationFilters } from "@reactive-resume/schema/applications/filters";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { DEFAULT_APPLICATION_FILTERS, NOT_SET } from "@reactive-resume/schema/applications/filters";
import { facetOptions, matchesFilters } from "./filter";
import { isLaneShortcutOn, laneShortcuts, showLaneShortcuts, toggleLaneShortcut } from "./lane-shortcuts";

const context = { now: new Date("2026-12-11T12:00:00Z"), noReplyDays: 10 };

const app = (id: string, patch: Partial<ApplicationSummary> = {}) =>
	({
		id,
		company: "Harbor",
		role: "Engineer",
		status: "applied",
		location: null,
		tags: [],
		contacts: [],
		activity: [],
		targetingQuestions: [],
		targetingReviews: [],
		targetingPrimaryLane: null,
		targetingSecondaryLane: null,
		createdAt: context.now,
		updatedAt: context.now,
		...patch,
	}) as unknown as ApplicationSummary;

const f = (patch: Partial<ApplicationFilters> = {}): ApplicationFilters => ({
	...DEFAULT_APPLICATION_FILTERS,
	...patch,
});

const northstar = app("northstar", { role: "Staff Platform Engineer", targetingPrimaryLane: "Platform + reliability" });
const orbit = app("orbit", {
	role: "Platform Lead",
	targetingPrimaryLane: " platform + RELIABILITY",
	tags: ["remote"],
});
const arcwell = app("arcwell", {
	role: "AI Engineering Manager",
	targetingPrimaryLane: "AI agents",
	targetingSecondaryLane: "Platform + reliability",
	tags: ["remote"],
});
const willow = app("willow", { role: "Platform Engineer", targetingSecondaryLane: "AI agents" });
const all = [northstar, orbit, arcwell, willow];

const shown = (filters: ApplicationFilters) =>
	all.filter((application) => matchesFilters(application, filters, context)).map((application) => application.id);

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});

describe("lane shortcuts", () => {
	it("a primary shortcut filters two sample roles and the same press toggles it off", () => {
		const on = toggleLaneShortcut(f(), "Platform + reliability");
		expect(on).toEqual(f({ lane: ["Platform + reliability"], laneMode: "primary" }));
		expect(isLaneShortcutOn(on, "platform + reliability")).toBe(true);
		// Arcwell has the lane only as its secondary one, so the primary shortcut leaves it out.
		expect(shown(on)).toEqual(["northstar", "orbit"]);

		const off = toggleLaneShortcut(on, "Platform + reliability");
		expect(off).toEqual(f());
		expect(isLaneShortcutOn(off, "Platform + reliability")).toBe(false);
		expect(shown(off)).toEqual(["northstar", "orbit", "arcwell", "willow"]);
	});

	it("leaves unrelated filters alone, going on and off", () => {
		const tagged = f({ tag: ["remote"], resume: "any" });
		const on = toggleLaneShortcut(tagged, "Platform + reliability");
		expect(on).toEqual({ ...tagged, lane: ["Platform + reliability"], laneMode: "primary" });
		expect(shown(on)).toEqual(["orbit"]);
		const off = toggleLaneShortcut(on, "Platform + reliability");
		expect(off).toEqual(tagged);
		expect(shown(off)).toEqual(["orbit", "arcwell"]);
	});

	it("switches from one lane to another in one press", () => {
		const platform = toggleLaneShortcut(f(), "Platform + reliability");
		const agents = toggleLaneShortcut(platform, "AI agents");
		expect(agents).toEqual(f({ lane: ["AI agents"], laneMode: "primary" }));
		expect(isLaneShortcutOn(agents, "Platform + reliability")).toBe(false);
		expect(shown(agents)).toEqual(["arcwell"]);
	});

	it("No lane shows applications without a primary lane, even with a secondary one", () => {
		const none = toggleLaneShortcut(f(), NOT_SET);
		expect(shown(none)).toEqual(["willow"]);
	});

	it("keeps the Lane filter's either-lane matching, which a shortcut doesn't count as its own", () => {
		const either = f({ lane: ["Platform + reliability"] });
		expect(shown(either)).toEqual(["northstar", "orbit", "arcwell"]);
		expect(isLaneShortcutOn(either, "Platform + reliability")).toBe(false);
		// Pressing the shortcut then narrows to the primary lane instead of clearing.
		expect(toggleLaneShortcut(either, "Platform + reliability")).toEqual(
			f({ lane: ["Platform + reliability"], laneMode: "primary" }),
		);
		// Two lanes chosen in the filter aren't one shortcut either.
		expect(isLaneShortcutOn(f({ lane: ["AI agents", "Security"], laneMode: "primary" }), "AI agents")).toBe(false);
	});

	it("offers the Lane filter's first three lanes used as a primary lane, in its order, then No lane when one has none", () => {
		const bloom = app("bloom", { targetingPrimaryLane: "Solutions architecture" });
		const vale = app("vale", { targetingPrimaryLane: "Data platform" });
		const quiet = app("quiet", { targetingPrimaryLane: "AI agents", targetingSecondaryLane: "Observability" });
		const apps = [...all, bloom, vale, quiet];
		// Security is only in Preferences and Observability only a secondary lane: neither gets a shortcut.
		const lanes = [
			"Security",
			"Solutions architecture",
			"AI agents",
			"Observability",
			"Platform + reliability",
			"Data platform",
		];
		const options = facetOptions("lane", { applications: apps, filters: f(), context, lanes });
		expect(laneShortcuts(options, apps).map((option) => option.label)).toEqual([
			"Solutions architecture",
			"AI agents",
			"Platform + reliability",
			"No lane",
		]);
		const assigned = [northstar, orbit, arcwell];
		expect(laneShortcuts(options, assigned).map((option) => option.value)).toEqual([
			"AI agents",
			"Platform + reliability",
		]);
	});

	it("shows once any application has a primary lane", () => {
		expect(showLaneShortcuts(all)).toBe(true);
		expect(showLaneShortcuts([willow, app("blank", { targetingPrimaryLane: "  " })])).toBe(false);
		expect(showLaneShortcuts([])).toBe(false);
	});
});
