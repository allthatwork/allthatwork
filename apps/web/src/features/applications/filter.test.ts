import type { Application, ApplicationSummary } from "./types";
import type { ApplicationFilters } from "@reactive-resume/schema/applications/filters";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { i18n } from "@lingui/core";
import fc from "fast-check";
import { APPLICATION_STATUSES } from "@reactive-resume/schema/applications/data";
import { DEFAULT_APPLICATION_FILTERS, OPEN_STAGES } from "@reactive-resume/schema/applications/filters";
import {
	activeFilterCount,
	attentionOf,
	clearFacet,
	facetOptions,
	filterApplications,
	isDefaultFilters,
	markTag,
	EXTRA_FACETS,
	mergeSnapshot,
	modelLabel,
	numberFieldText,
	optionCounts,
	PRIMARY_FACETS,
	reviewerFitOf,
	reviewerFitValue,
	reviewerSlots,
	sameFilters,
	snapshotOf,
	steppedNumberValue,
	summary,
	typedNumberValue,
	toggleStage,
	valuesInUse,
	withHeld,
	withReviewerFit,
} from "./filter";
import { filtersFromSearch } from "./filter-search";

const NOW = new Date("2026-11-06T12:00:00Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
const context = { now: NOW, noReplyDays: 10, stalledDays: 21 };

let next = 0;
const app = (patch: Partial<Application> = {}): Application => ({
	id: `app-${++next}`,
	company: "Harbor",
	companyId: null,
	role: "Engineer",
	status: "saved",
	closedReason: null,
	coverLetterId: null,
	sentResumeVersionId: null,
	sentCoverLetterVersionId: null,
	sentCheckScore: null,
	requirements: [],
	location: null,
	salary: null,
	source: null,
	sourceUrl: null,
	notes: null,
	tags: [],
	contacts: [],
	activity: [],
	appliedAt: daysAgo(3),
	createdAt: daysAgo(3),
	updatedAt: daysAgo(3),
	resumeId: null,
	jobDescription: null,
	postingSource: null,
	closesAt: null,
	postingCheckedAt: null,
	postingClosedAt: null,
	postingFileUrl: null,
	postingFileName: null,
	matchScore: null,
	aiMetadata: null,
	resumeFileUrl: null,
	resumeFileName: null,
	coverLetterUrl: null,
	coverLetterName: null,
	followUpAt: null,
	followUpNote: null,
	foundBy: null,
	searchFit: null,
	searchNotes: null,
	searchAt: null,
	targetingBuildStatus: null,
	targetingNotes: null,
	targetingFit: null,
	targetingReviews: [],
	targetingPrimaryLane: null,
	targetingSecondaryLane: null,
	targetingAt: null,
	targetingQuestions: [],
	...patch,
});

const f = (patch: Partial<ApplicationFilters> = {}): ApplicationFilters => ({
	...DEFAULT_APPLICATION_FILTERS,
	stage: [...OPEN_STAGES],
	...patch,
});

const ids = (applications: ApplicationSummary[]) => applications.map((application) => application.id);
const run = (applications: Application[], filters: ApplicationFilters) =>
	ids(filterApplications(applications, filters, context));

const question = (status: "open" | "answered"): Application["targetingQuestions"][number] => ({
	id: `q-${++next}`,
	topic: null,
	question: "Which observability stack did you run?",
	proposedFact: "I ran <stack> at scale.",
	boundary: "",
	factGroup: null,
	status,
	answer: null,
	factId: null,
	answeredAt: null,
	answeredOn: null,
});

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});

describe("generated application filters", () => {
	it("includes the exact Added and Updated cutoffs and excludes the previous millisecond", () => {
		const days = fc.integer({ min: 1, max: 365 });
		fc.assert(
			fc.property(days, days, (a, b) => {
				const added = Math.max(a, b);
				const updated = Math.min(a, b);
				const { filters } = filtersFromSearch({ added, updated });
				const atLimit = app({ createdAt: daysAgo(added), updatedAt: daysAgo(updated) });
				const addedEarlier = app({ createdAt: new Date(daysAgo(added).getTime() - 1), updatedAt: NOW });
				const older = new Date(daysAgo(updated).getTime() - 1);
				const updatedEarlier = app({ createdAt: older, updatedAt: older });
				expect(run([addedEarlier, atLimit, updatedEarlier], filters)).toEqual([atLimit.id]);
			}),
			{
				numRuns: 50,
				examples: [
					[1, 1],
					[365, 1],
					[365, 365],
				],
			},
		);
	});

	it("intersects stage, source and tag selections in list order and treats empty selections as defaults", () => {
		const sources = ["Direct", "Referral", "Board"];
		const tags = ["remote", "hybrid", "local"];
		const selection = fc.record({
			stage: fc.subarray([...APPLICATION_STATUSES]),
			source: fc.subarray(sources),
			tag: fc.subarray(tags),
			notTag: fc.subarray(tags, { maxLength: 1 }),
		});
		const job = fc.record({
			status: fc.constantFrom(...APPLICATION_STATUSES),
			source: fc.constantFrom(...sources),
			tags: fc.subarray(tags),
		});
		fc.assert(
			fc.property(selection, fc.array(job, { maxLength: 12 }), (selected, jobs) => {
				const all = jobs.map((job, index) => app({ ...job, id: String(index) }));
				const { filters } = filtersFromSearch({ ...selected, tagMode: "all" });
				const expected = all.filter(({ status, source, tags }) => {
					if (selected.stage.length ? !selected.stage.includes(status) : status === "closed") return false;
					if (selected.source.length && !selected.source.includes(source ?? "")) return false;
					if (selected.tag.some((tag) => !tags.includes(tag))) return false;
					return !tags.some((tag) => selected.notTag.includes(tag));
				});
				expect(run(all, filters)).toEqual(ids(expected));
				const empty = filtersFromSearch({ stage: [], source: [], tag: [], notTag: [], added: 0, updated: "invalid" });
				expect(run(all, empty.filters)).toEqual(ids(all.filter((job) => job.status !== "closed")));
			}),
			{ numRuns: 100 },
		);
	});
});

describe("each filter on its own", () => {
	it("search reads role, company, location, contacts and tags", () => {
		const a = app({ role: "Staff SRE" });
		const b = app({ contacts: [{ name: "Dana Reyes", role: "", type: "recruiter", email: "", phone: "" }] });
		const c = app({ tags: ["remote"] });
		const d = app({ location: "Lisbon" });
		const all = [a, b, c, d];
		expect(run(all, f({ q: "  sre " }))).toEqual([a.id]);
		expect(run(all, f({ q: "reyes" }))).toEqual([b.id]);
		expect(run(all, f({ q: "remote" }))).toEqual([c.id]);
		expect(run(all, f({ q: "lisbon" }))).toEqual([d.id]);
	});

	it("stage defaults to the open stages", () => {
		const saved = app();
		const closed = app({ status: "closed" });
		expect(run([saved, closed], f())).toEqual([saved.id]);
		expect(run([saved, closed], f({ stage: ["closed"] }))).toEqual([closed.id]);
	});

	it("build matches the status, with none for not queued", () => {
		const none = app();
		const built = app({ targetingBuildStatus: "built" });
		const queued = app({ targetingBuildStatus: "build" });
		expect(run([none, built, queued], f({ build: ["none"] }))).toEqual([none.id]);
		expect(run([none, built, queued], f({ build: ["built", "build"] }))).toEqual([built.id, queued.id]);
	});

	it("found by and found on match ignoring case, with none for not set", () => {
		const dorel = app({ foundBy: "Dorel", source: "Greenhouse" });
		const unset = app({ foundBy: "  ", source: null });
		expect(run([dorel, unset], f({ foundBy: ["dorel"] }))).toEqual([dorel.id]);
		expect(run([dorel, unset], f({ foundBy: ["none"] }))).toEqual([unset.id]);
		expect(run([dorel, unset], f({ source: ["Greenhouse"] }))).toEqual([dorel.id]);
		expect(run([dorel, unset], f({ source: ["none"] }))).toEqual([unset.id]);
	});

	it("lanes match either lane, or the primary only, and none means no primary lane", () => {
		const primary = app({ targetingPrimaryLane: "Platform" });
		const secondary = app({ targetingPrimaryLane: "AI agents", targetingSecondaryLane: "Platform" });
		const none = app();
		const all = [primary, secondary, none];
		expect(run(all, f({ lane: ["Platform"] }))).toEqual([primary.id, secondary.id]);
		expect(run(all, f({ lane: ["Platform"], laneMode: "primary" }))).toEqual([primary.id]);
		expect(run(all, f({ lane: ["none"] }))).toEqual([none.id]);
		expect(run(all, f({ lane: ["none"], laneMode: "primary" }))).toEqual([none.id]);
	});

	it("fit thresholds are at least that; any keeps the ones without a fit, a number drops them", () => {
		const high = app({ searchFit: 90, targetingFit: 72 });
		const edge = app({ searchFit: 85, targetingFit: null });
		const low = app({ searchFit: 80 });
		const none = app();
		const all = [high, edge, low, none];
		expect(run(all, f())).toEqual([high.id, edge.id, low.id, none.id]);
		expect(run(all, f({ fit: "85" }))).toEqual([high.id, edge.id]);
		expect(run(all, f({ tfit: "70" }))).toEqual([high.id]);
	});

	it("a reviewer's fit is read from the latest round, and a skipped or missing reviewer doesn't match a number", () => {
		const review = (round: number, reviewer: string, fit: number | null, status: "ran" | "skipped" = "ran") => ({
			round,
			reviewer,
			independent: true,
			model: "",
			status,
			fit,
			verdict: "",
			reason: null,
		});
		const reviewed = app({
			targetingReviews: [
				review(1, "A", 60),
				review(1, "B", 90),
				review(2, "A", 80),
				review(2, "B", null, "skipped"),
				review(2, "C", 70),
			],
		});
		const other = app({ targetingReviews: [review(1, "A", 74), review(1, "B", 85)] });
		const unreviewed = app();
		expect([
			reviewerFitOf(reviewed, "A"),
			reviewerFitOf(reviewed, "b"),
			reviewerFitOf(reviewed, "C"),
			reviewerFitOf(reviewed, "D"),
		]).toEqual([80, null, 70, null]);
		const all = [reviewed, other, unreviewed];
		expect(run(all, f({ rfit: ["A:75"] }))).toEqual([reviewed.id]);
		expect(run(all, f({ rfit: ["B:50"] }))).toEqual([other.id]);
		expect(run(all, f({ rfit: ["A:70", "C:70"] }))).toEqual([reviewed.id]);
		expect(run(all, f({ rfit: ["A:74"] }))).toEqual([reviewed.id, other.id]);
	});

	it("sets and clears one reviewer's fit, keeping the others in slot order", () => {
		const both = withReviewerFit(withReviewerFit(f(), "B", "80"), "A", "75");
		expect(both.rfit).toEqual(["A:75", "B:80"]);
		expect(reviewerFitValue(both, "b")).toBe("80");
		expect(reviewerFitValue(both, "C")).toBe("any");
		expect(withReviewerFit(both, "B", "85").rfit).toEqual(["A:75", "B:85"]);
		expect(withReviewerFit(both, "B", "any").rfit).toEqual(["A:75"]);
	});

	it("lists the reviewer slots in use, each with the model it used last, shortened", () => {
		const review = (reviewer: string, model: string) => ({
			round: 1,
			reviewer,
			independent: true,
			model,
			status: "ran" as const,
			fit: 80,
			verdict: "",
			reason: null,
		});
		const older = app({
			targetingAt: daysAgo(5),
			targetingReviews: [review("A", "Claude Opus (saw rendered pages)"), review("C", "glm-5.3-flash (text)")],
		});
		const newer = app({
			targetingAt: daysAgo(1),
			targetingReviews: [
				review("B", "openai/gpt-6.1-sol"),
				review("C", "deepseek/deepseek-v4.1-flash-1017 (extracted text)"),
				review("D", "acme/widget-2 (notes)"),
			],
		});
		expect(reviewerSlots([older, newer, app()])).toEqual([
			{ slot: "A", model: "Opus" },
			{ slot: "B", model: "GPT" },
			{ slot: "C", model: "DeepSeek" },
			{ slot: "D", model: "widget-2" },
		]);
		expect(modelLabel("gemini-3.8-flash (rendered pages)")).toBe("Gemini");
	});

	it("a typed fit keeps that fit and up, at the edge too", () => {
		const at = app({ searchFit: 75, targetingFit: 88 });
		const below = app({ searchFit: 74, targetingFit: 87 });
		const all = [at, below];
		expect(run(all, f({ fit: "75" }))).toEqual([at.id]);
		expect(run(all, f({ tfit: "88" }))).toEqual([at.id]);
		expect(run(all, f({ fit: "0" }))).toEqual([at.id, below.id]);
	});

	it("documents count a linked resume or file, and a letter or letter file", () => {
		const resume = app({ resumeId: "r" });
		const file = app({ resumeFileUrl: "https://files.example/r.pdf" });
		const letter = app({ coverLetterUrl: "https://files.example/l.pdf" });
		const all = [resume, file, letter];
		expect(run(all, f({ resume: "linked" }))).toEqual([resume.id, file.id]);
		expect(run(all, f({ resume: "none" }))).toEqual([letter.id]);
		expect(run(all, f({ letter: "linked" }))).toEqual([letter.id]);
		expect(run(all, f({ letter: "none" }))).toEqual([resume.id, file.id]);
	});

	it("attention finds late replies, due follow-ups, interviews and open questions", () => {
		const noReply = app({ status: "applied", appliedAt: daysAgo(12) });
		const waiting = app({ status: "applied", appliedAt: daysAgo(2) });
		const followUp = app({ status: "screening", followUpAt: daysAgo(1) });
		const laterFollowUp = app({ status: "screening", followUpAt: daysAgo(-3) });
		const interview = app({
			status: "interview",
			activity: [
				{
					id: "i",
					type: "interview",
					at: daysAgo(-2),
					kind: "technical",
					durationMinutes: 60,
				} as Application["activity"][number],
			],
		});
		const questions = app({ targetingQuestions: [question("open")] });
		const answered = app({ targetingQuestions: [question("answered")] });
		const all = [noReply, waiting, followUp, laterFollowUp, interview, questions, answered];

		expect(run(all, f({ attention: ["no-reply"] }))).toEqual([noReply.id]);
		expect(run(all, f({ attention: ["follow-up"] }))).toEqual([followUp.id]);
		expect(run(all, f({ attention: ["interview"] }))).toEqual([interview.id]);
		expect(run(all, f({ attention: ["questions"] }))).toEqual([questions.id]);
		expect(run(all, f({ attention: ["no-reply", "questions"] }))).toEqual([noReply.id, questions.id]);
		expect(attentionOf(noReply, { ...context, noReplyDays: 0 })).toEqual([]);
	});

	it("attention finds stalled applications, which still count as no reply", () => {
		const stalled = app({ status: "applied", appliedAt: daysAgo(30) });
		const quiet = app({ status: "applied", appliedAt: daysAgo(15) });
		const screening = app({ status: "screening", appliedAt: daysAgo(30) });
		const planned = app({ status: "applied", appliedAt: daysAgo(30), followUpAt: daysAgo(-3) });
		const all = [stalled, quiet, screening, planned];
		expect(run(all, f({ attention: ["stalled"] }))).toEqual([stalled.id]);
		expect(run(all, f({ attention: ["no-reply"] }))).toEqual([stalled.id, quiet.id, screening.id]);
		expect(attentionOf(stalled, { ...context, noReplyDays: 0 })).toEqual(["stalled"]);
		expect(attentionOf(stalled, { ...context, stalledDays: 40 })).toEqual(["no-reply"]);
		expect(attentionOf(stalled, { ...context, stalledDays: 0 })).toEqual(["no-reply"]);
	});

	it("attention finds a saved job whose posting closes within 3 days, never a closed posting or a sent application", () => {
		const closing = app({ closesAt: daysAgo(-2) });
		const later = app({ closesAt: daysAgo(-5) });
		const closed = app({ closesAt: daysAgo(1) });
		const applied = app({ status: "applied", closesAt: daysAgo(-1) });
		const all = [closing, later, closed, applied];
		expect(run(all, f({ attention: ["closing"] }))).toEqual([closing.id]);
		expect(attentionOf(closing, context)).toEqual(["closing"]);
	});

	it("attention finds applications still open after their posting closed, not one moved back after it was closed", () => {
		const postingClosedAt = daysAgo(3);
		const closed = (at: Date): Application["activity"] => [
			{ id: "c", type: "stage", stage: "closed", closedReason: "no-response", at },
		];
		const applied = app({ status: "applied", appliedAt: daysAgo(5), postingClosedAt });
		const building = app({ targetingBuildStatus: "building", postingClosedAt });
		const closedBefore = app({ activity: closed(daysAgo(9)), postingClosedAt });
		const movedBack = app({ activity: closed(postingClosedAt), postingClosedAt });
		const screening = app({ status: "screening", postingClosedAt });
		const open = app({ status: "applied", appliedAt: daysAgo(5) });
		const all = [applied, building, closedBefore, movedBack, screening, open];
		expect(run(all, f({ attention: ["posting-closed"] }))).toEqual([applied.id, building.id, closedBefore.id]);
		expect(attentionOf(applied, context)).toEqual(["posting-closed"]);
	});

	it("dates count days back from now", () => {
		const fresh = app({ createdAt: daysAgo(2), updatedAt: daysAgo(1) });
		const older = app({ createdAt: daysAgo(20), updatedAt: daysAgo(10) });
		const old = app({ createdAt: daysAgo(40), updatedAt: daysAgo(31) });
		const all = [fresh, older, old];
		expect(run(all, f({ added: "7" }))).toEqual([fresh.id]);
		expect(run(all, f({ added: "30" }))).toEqual([fresh.id, older.id]);
		expect(run(all, f({ updated: "14" }))).toEqual([fresh.id, older.id]);
		expect(run(all, f({ updated: "30" }))).toEqual([fresh.id, older.id]);
		const ten = app({ createdAt: daysAgo(10), updatedAt: daysAgo(10) });
		const eleven = app({ createdAt: daysAgo(11), updatedAt: daysAgo(11) });
		expect(run([ten, eleven], f({ added: "10" }))).toEqual([ten.id]);
		expect(run([ten, eleven], f({ updated: "10" }))).toEqual([ten.id]);
	});

	it("tags match exactly, ignoring case, any or all of them, and exclusion wins", () => {
		const remote = app({ tags: ["Remote"] });
		const both = app({ tags: ["remote", "referral"] });
		const agency = app({ tags: ["remote", "agency"] });
		const remotely = app({ tags: ["remotely"] });
		const all = [remote, both, agency, remotely];
		expect(run(all, f({ tag: ["remote"] }))).toEqual([remote.id, both.id, agency.id]);
		expect(run(all, f({ tag: ["remote", "referral"], tagMode: "all" }))).toEqual([both.id]);
		expect(run(all, f({ tag: ["referral", "agency"] }))).toEqual([both.id, agency.id]);
		expect(run(all, f({ tag: ["remote"], notTag: ["agency"] }))).toEqual([remote.id, both.id]);
		expect(run(all, f({ tag: ["agency"], notTag: ["agency"] }))).toEqual([]);
	});
});

it("combines filters with AND", () => {
	const match = app({ targetingBuildStatus: "built", foundBy: "Dorel", searchFit: 90 });
	const wrongBuild = app({ foundBy: "Dorel", searchFit: 90 });
	const wrongFit = app({ targetingBuildStatus: "built", foundBy: "Dorel", searchFit: 80 });
	const closed = app({ status: "closed", targetingBuildStatus: "built", foundBy: "Dorel", searchFit: 90 });
	const filters = f({ build: ["built"], foundBy: ["Dorel"], fit: "85" });
	expect(run([match, wrongBuild, wrongFit, closed], filters)).toEqual([match.id]);
});

describe("option counts", () => {
	it("apply every other filter, the search included, but not the facet's own", () => {
		const all = [
			app({ role: "SRE", foundBy: "Dorel", targetingBuildStatus: "built" }),
			app({ role: "SRE", foundBy: "Muse", targetingBuildStatus: "built" }),
			app({ role: "SRE", foundBy: "Dorel" }),
			app({ role: "Designer", foundBy: "Dorel", targetingBuildStatus: "built" }),
			app({ role: "SRE", foundBy: "Dorel", status: "closed", targetingBuildStatus: "built" }),
		];
		const filters = f({ q: "sre", build: ["built"], foundBy: ["Dorel"] });
		const byFoundBy = optionCounts(all, filters, "foundBy", context);
		expect(byFoundBy("Dorel")).toBe(1);
		expect(byFoundBy("muse")).toBe(1);
		expect(byFoundBy("GPT")).toBe(0);
		const byBuild = optionCounts(all, filters, "build", context);
		expect(byBuild("built")).toBe(1);
		expect(byBuild("none")).toBe(1);
		const byStage = optionCounts(all, filters, "stage", context);
		expect(byStage("saved")).toBe(1);
		expect(byStage("closed")).toBe(1);
	});

	it("count an application once per lane, in either mode", () => {
		const all = [
			app({ targetingPrimaryLane: "Platform", targetingSecondaryLane: "AI agents" }),
			app({ targetingPrimaryLane: "AI agents" }),
			app(),
		];
		const either = optionCounts(all, f(), "lane", context);
		expect([either("Platform"), either("AI agents"), either("none")]).toEqual([1, 2, 1]);
		const primary = optionCounts(all, f({ laneMode: "primary" }), "lane", context);
		expect([primary("Platform"), primary("AI agents"), primary("none")]).toEqual([1, 1, 1]);
	});
});

describe("options", () => {
	const all = [
		app({ foundBy: "Muse", targetingPrimaryLane: "Observability", tags: ["remote", "agency"] }),
		app({ foundBy: "Dorel", tags: ["remote"] }),
		app({ foundBy: "dorel" }),
		app(),
	];

	it("lists values in use, most used first, then Not set", () => {
		expect(valuesInUse(all, "foundBy")).toEqual(["Dorel", "Muse"]);
		expect(valuesInUse(all, "tags")).toEqual(["remote", "agency"]);
		const options = facetOptions("foundBy", { applications: all, filters: f({ foundBy: ["GPT"] }), context });
		expect(options.map((option) => [option.label, option.count])).toEqual([
			["Dorel", 2],
			["Muse", 1],
			["GPT", 0],
			["Not set", 1],
		]);
	});

	it("lists the Preferences lanes, then lanes in use, then No lane", () => {
		const options = facetOptions("lane", { applications: all, filters: f(), context, lanes: ["Platform"] });
		expect(options.map((option) => option.label)).toEqual(["Platform", "Observability", "No lane"]);
	});

	it("hides No reply when the reminder is off", () => {
		const on = facetOptions("attention", { applications: all, filters: f(), context });
		const off = facetOptions("attention", { applications: all, filters: f(), context: { ...context, noReplyDays: 0 } });
		expect(on.map((option) => option.label)).toEqual([
			"No reply in 10+ days",
			"Stalled for 21+ days",
			"Follow-up due",
			"Interview coming",
			"Questions to answer",
			"Posting closes soon",
			"Posting closed",
		]);
		expect(off.map((option) => option.value)).toEqual([
			"stalled",
			"follow-up",
			"interview",
			"questions",
			"closing",
			"posting-closed",
		]);
	});

	it("hides Stalled when the setting is off, unless the filter still asks for it", () => {
		const values = (attention: ApplicationFilters["attention"]) =>
			facetOptions("attention", {
				applications: all,
				filters: f({ attention }),
				context: { ...context, stalledDays: 0 },
			})
				.map((option) => option.value)
				.filter((value) => value === "stalled");
		expect(values([])).toEqual([]);
		expect(values(["stalled"])).toEqual(["stalled"]);
	});
});

describe("defaults and comparisons", () => {
	it("knows the default, the search included", () => {
		expect(isDefaultFilters(f())).toBe(true);
		expect(isDefaultFilters(f({ stage: ["offer", "interview", "screening", "applied", "saved"] }))).toBe(true);
		expect(isDefaultFilters(f({ q: "  " }))).toBe(true);
		expect(isDefaultFilters(f({ q: "sre" }))).toBe(false);
		expect(isDefaultFilters(f({ stage: ["saved"] }))).toBe(false);
	});

	it("counts set filters, not the search", () => {
		expect(activeFilterCount(f({ q: "sre" }))).toBe(0);
		expect(activeFilterCount(f({ stage: ["saved"], build: ["built"], fit: "85", tfit: "70" }))).toBe(3);
		expect(activeFilterCount(f({ rfit: ["B:80"] }))).toBe(1);
		expect(clearFacet(f({ fit: "85", rfit: ["B:80"] }), "fit")).toEqual(f());
	});

	it("compares filters whatever the order of values", () => {
		expect(sameFilters(f({ foundBy: ["Dorel", "Muse"] }), f({ foundBy: ["muse", "Dorel"] }))).toBe(true);
		expect(sameFilters(f({ foundBy: ["Dorel"] }), f({ foundBy: ["Dorel", "Muse"] }))).toBe(false);
	});

	it("clears one filter, with its mode", () => {
		const filters = f({ lane: ["Platform"], laneMode: "primary", tag: ["a", "b"], tagMode: "all", fit: "90" });
		expect(clearFacet(filters, "lane")).toEqual(f({ tag: ["a", "b"], tagMode: "all", fit: "90" }));
		expect(clearFacet(filters, "tags")).toEqual(f({ lane: ["Platform"], laneMode: "primary", fit: "90" }));
		expect(clearFacet(f({ stage: ["closed"] }), "stage")).toEqual(f());
	});

	it("keeps stages in pipeline order and never empty", () => {
		expect(toggleStage(["offer"], "saved")).toEqual(["saved", "offer"]);
		expect(toggleStage(["saved"], "saved")).toEqual(["saved"]);
	});

	it("marks tags + and −, and the same mark again clears it", () => {
		const plus = markTag(f(), "remote", "in");
		expect([plus.tag, plus.notTag]).toEqual([["remote"], []]);
		const minus = markTag(plus, "remote", "out");
		expect([minus.tag, minus.notTag]).toEqual([[], ["remote"]]);
		expect(markTag(minus, "remote", "out").notTag).toEqual([]);
		const two = { ...markTag(markTag(f(), "a", "in"), "b", "in"), tagMode: "all" as const };
		expect(markTag(two, "b", "in").tagMode).toBe("any");
	});
});

describe("the bar", () => {
	it("shows Dates after Fit, before More filters", () => {
		expect(PRIMARY_FACETS).toEqual(["stage", "build", "foundBy", "lane", "fit", "dates"]);
		expect(EXTRA_FACETS).toEqual(["source", "documents", "attention", "tags"]);
	});
});

describe("the Fit and Dates number fields", () => {
	it("show the number, and nothing for any and none", () => {
		expect(numberFieldText("75")).toBe("75");
		expect(numberFieldText("any")).toBe("");
		expect(numberFieldText("none")).toBe("");
	});

	it("take digits only, clamped, with nothing (or 0 days) as any", () => {
		expect(typedNumberValue("75", "fit")).toBe("75");
		expect(typedNumberValue("7a5", "fit")).toBe("75");
		expect(typedNumberValue("150", "fit")).toBe("100");
		expect(typedNumberValue("0", "fit")).toBe("0");
		expect(typedNumberValue("", "fit")).toBe("any");
		expect(typedNumberValue("10", "days")).toBe("10");
		expect(typedNumberValue("400", "days")).toBe("365");
		expect(typedNumberValue("0", "days")).toBe("any");
		expect(typedNumberValue("", "days")).toBe("any");
	});

	it("step with Up and Down, in range, and start at 80 or 7 from empty", () => {
		expect(steppedNumberValue("any", "fit", 1)).toBe("80");
		expect(steppedNumberValue("none", "fit", -1)).toBe("80");
		expect(steppedNumberValue("any", "days", 5)).toBe("7");
		expect(steppedNumberValue("75", "fit", 1)).toBe("76");
		expect(steppedNumberValue("75", "fit", -5)).toBe("70");
		expect(steppedNumberValue("98", "fit", 5)).toBe("100");
		expect(steppedNumberValue("2", "fit", -5)).toBe("0");
		expect(steppedNumberValue("1", "days", -1)).toBe("1");
		expect(steppedNumberValue("364", "days", 5)).toBe("365");
	});
});

describe("summary labels", () => {
	it("say what each button shows", () => {
		expect(summary(f(), "stage")).toBe("Open");
		expect(summary(f({ stage: ["saved", "applied", "screening", "interview", "offer", "closed"] }), "stage")).toBe(
			"All",
		);
		expect(summary(f({ stage: ["applied", "screening", "interview", "offer"] }), "stage")).toBe("Applied to Offer");
		expect(summary(f({ stage: ["saved"] }), "stage")).toBe("Saved");
		expect(summary(f({ stage: ["saved", "closed"] }), "stage")).toBe("Saved, Closed");
		expect(summary(f(), "build")).toBeNull();
		expect(summary(f({ build: ["built"] }), "build")).toBe("Built");
		expect(summary(f({ build: ["none", "build"] }), "build")).toBe("Not queued, Queued");
		expect(summary(f({ foundBy: ["Dorel", "Muse"] }), "foundBy")).toBe("Dorel, Muse");
		expect(summary(f({ foundBy: ["Dorel", "Muse", "none"] }), "foundBy")).toBe("3");
		expect(summary(f({ source: ["none"] }), "source")).toBe("Not set");
		expect(summary(f({ lane: ["none"] }), "lane")).toBe("No lane");
		expect(summary(f({ fit: "85" }), "fit")).toBe("Search ≥ 85");
		expect(summary(f({ tfit: "70", rfit: ["A:75", "B:80"] }), "fit")).toBe("Targeting ≥ 70, A ≥ 75, B ≥ 80");
		expect(summary(f({ resume: "linked", letter: "none" }), "documents")).toBe("Resume, No letter");
		expect(summary(f({ attention: ["no-reply"] }), "attention", { noReplyDays: 14 })).toBe("No reply in 14+ days");
		expect(summary(f({ attention: ["stalled"] }), "attention", { stalledDays: 40 })).toBe("Stalled for 40+ days");
		expect(summary(f({ added: "7" }), "dates")).toBe("Added 7d");
		expect(summary(f({ rfit: ["C:70"] }), "fit")).toBe("C ≥ 70");
		expect(summary(f({ added: "10", updated: "3" }), "dates")).toBe("Added 10d, Updated 3d");
		expect(summary(f({ tag: ["remote"], notTag: ["agency"] }), "tags")).toBe("#remote, not #agency");
	});
});

describe("cards changed while filtered", () => {
	it("stay on screen, under the stage they showed in, until the filters change", () => {
		const a = app({ id: "a" });
		const b = app({ id: "b" });
		const notQueued = f({ build: ["none"] });
		const matches = (application: ApplicationSummary) => application.targetingBuildStatus === null;

		const snapshot = snapshotOf([a, b]);

		const changed = { ...a, targetingBuildStatus: "build" as const, status: "applied" as const };
		const held = withHeld([changed, b], matches, snapshot);
		expect(ids(held.shown)).toEqual(["a", "b"]);
		expect(ids(held.matching)).toEqual(["b"]);
		expect([...held.stale]).toEqual([["a", "saved"]]);
		expect(mergeSnapshot(snapshot, held.matching)).toBeNull();

		const fresh = mergeSnapshot(new Map(), filterApplications([changed, b], notQueued, context));
		expect(fresh && ids(withHeld([changed, b], matches, fresh).shown)).toEqual(["b"]);
	});

	it("keep their order when a change moves them to the top of the list", () => {
		const [a, b, c] = [app({ id: "a" }), app({ id: "b" }), app({ id: "c" })];
		const snapshot = mergeSnapshot(new Map(), [a, b, c]) ?? new Map();
		const d = app({ id: "d" });
		const changed = { ...b, targetingBuildStatus: "build" as const };
		const held = withHeld([d, changed, a, c], (application) => application.targetingBuildStatus === null, snapshot);
		expect(ids(held.shown)).toEqual(["d", "a", "b", "c"]);
		const merged = mergeSnapshot(snapshot, held.matching);
		expect(merged && [...merged.keys()]).toEqual(["d", "a", "b", "c"]);
	});

	it("adds what starts matching, so it's held too if it changes later", () => {
		const a = app({ id: "a" });
		const merged = mergeSnapshot(new Map(), [a]);
		expect(merged && [...merged]).toEqual([["a", "saved"]]);
		const held = withHeld([{ ...a, targetingBuildStatus: "built" }], () => false, merged ?? new Map());
		expect(ids(held.shown)).toEqual(["a"]);
	});
});
