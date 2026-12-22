import type { Application } from "./types";
import type { ApplicationLane } from "@reactive-resume/schema/applications/lanes";
import { describe, expect, it } from "vite-plus/test";
import {
	applyLaneMapping,
	collectCsvLanes,
	mapCsvToApplications,
	parseCsv,
	suggestLane,
} from "@reactive-resume/schema/applications/csv";
import { applicationTimelineEntrySchema } from "@reactive-resume/schema/applications/data";
import { createDefaultApplicationLanes } from "@reactive-resume/schema/applications/lanes";
import { exportApplicationsCsv, selectApplicationsForExport } from "./csv";

const application: Application = {
	id: "application",
	companyId: null,
	company: 'Müller, "Partners"',
	role: "Engineer",
	status: "interview",
	closedReason: null,
	coverLetterId: null,
	sentResumeVersionId: null,
	sentCoverLetterVersionId: null,
	sentCheckScore: null,
	requirements: [],
	location: "Berlin",
	salary: "€70,000",
	source: "Referral",
	sourceUrl: "https://example.com/job",
	notes: "First line\nSecond line",
	tags: ["customer, success", "typescript|react", "remote;eu"],
	contacts: [{ name: "Ada", role: "Recruiter", type: "Referral", email: "ada@example.com", phone: "+49 30 123456" }],
	activity: [
		{ id: "interview", type: "stage", stage: "interview", at: new Date("2026-08-12T12:00:00Z") },
		{ id: "note", type: "note", text: "Called recruiter", at: new Date("2026-08-08T12:00:00Z") },
		{ id: "applied", type: "stage", stage: "applied", at: new Date("2026-08-03T12:00:00Z") },
	],
	appliedAt: new Date("2026-08-03T12:00:00Z"),
	createdAt: new Date("2026-08-01T12:00:00Z"),
	updatedAt: new Date("2026-08-12T12:00:00Z"),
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
};

function exportedRecord(value: Application, timeZone = "UTC") {
	const [headers = [], values = []] = parseCsv(exportApplicationsCsv([value], timeZone));
	return Object.fromEntries(headers.map((header, index) => [header, values[index]]));
}

describe("application CSV export", () => {
	it("round-trips saved posting text and retrieval evidence", () => {
		const source = {
			method: "tavily" as const,
			format: "markdown" as const,
			requestedUrl: "https://example.com/job",
			retrievedAt: "2026-09-30T12:00:00.000Z",
			truncated: true,
			completeness: "incomplete" as const,
		};
		const value = { ...application, jobDescription: "Job description\nRequirements", postingSource: source };
		expect(mapCsvToApplications(parseCsv(exportApplicationsCsv([value], "UTC"))).rows[0]).toMatchObject({
			jobDescription: value.jobDescription,
			postingSource: source,
		});
	});
	it("round-trips found by, the search fit, search notes, build status and lanes; the targeting fit is export only", () => {
		const value = {
			...application,
			foundBy: "Dorel",
			searchFit: 88,
			searchNotes: "Strong platform fit.\nGaps: Go.",
			targetingBuildStatus: "built" as const,
			targetingFit: 0,
			targetingPrimaryLane: "Platform / reliability",
			targetingSecondaryLane: "AI agents",
		};
		expect(mapCsvToApplications(parseCsv(exportApplicationsCsv([value], "UTC"))).rows[0]).toMatchObject({
			source: "Referral",
			foundBy: "Dorel",
			searchFit: 88,
			searchNotes: value.searchNotes,
			targetingBuildStatus: "built",
			targetingPrimaryLane: "Platform / reliability",
			targetingSecondaryLane: "AI agents",
		});
		expect(exportApplicationsCsv([value], "UTC")).toContain(',"0",');
	});

	it("round-trips the posting deadline with its time", () => {
		const value = { ...application, closesAt: new Date("2026-12-01T17:00:00.000Z") };
		expect(exportedRecord(value).Closes).toBe("2026-12-01T17:00:00.000Z");
		expect(mapCsvToApplications(parseCsv(exportApplicationsCsv([value], "UTC"))).rows[0]?.closesAt).toEqual(
			value.closesAt,
		);
		expect(exportedRecord(application).Closes).toBe("");
	});

	it("round-trips quoted Unicode, commas and multiline notes through existing import fields", () => {
		const csv = exportApplicationsCsv([application], "UTC");
		expect(csv.startsWith("\uFEFF")).toBe(true);
		expect(csv).toContain('"Müller, ""Partners"""');
		expect(csv).toContain("\r\n");
		expect(mapCsvToApplications(parseCsv(csv)).rows).toEqual([
			{
				company: 'Müller, "Partners"',
				role: "Engineer",
				status: "interview",
				stageEnteredAt: "2026-08-12",
				applicationDate: "2026-08-03",
				location: "Berlin",
				salary: "€70,000",
				source: "Referral",
				sourceUrl: "https://example.com/job",
				notes: "First line\nSecond line",
				tags: ["customer, success", "typescript|react", "remote;eu"],
			},
		]);
	});

	it.each([
		"=1+1",
		"+1+1",
		"-1+1",
		"@SUM(A1)",
		"\t=1+1",
		"\r=1+1",
		"\n=1+1",
		"  =1+1",
		"＝1+1",
		"＋1+1",
		"－1+1",
		"＠SUM(A1)",
	])("neutralizes spreadsheet formula prefix %j without introducing another cell", (company) => {
		const value = `${company},"next"`;
		expect(exportedRecord({ ...application, company }).Company).toBe(`'${company}`);
		expect(exportedRecord({ ...application, company: value }).Company).toBe(`'${value}`);
		// The apostrophe is the export's own guard, so re-importing must not keep it.
		const csv = exportApplicationsCsv([{ ...application, company, notes: company }], "UTC");
		expect(mapCsvToApplications(parseCsv(csv)).rows[0]).toMatchObject({
			company: company.trim(),
			notes: company.trim(),
		});
	});
});

describe("application export selection", () => {
	const early = { ...application, id: "early", appliedAt: new Date("2026-08-02T23:59:59Z") };
	const late = { ...application, id: "late", status: "closed" as const, appliedAt: new Date("2026-08-03T23:59:59Z") };
	const all = [early, application, late];

	it("applies inclusive UTC date boundaries to selected scope without mutating source rows", () => {
		expect(
			selectApplicationsForExport(all, [application], {
				scope: "all",
				from: "2026-08-03",
				to: "2026-08-03",
				timeZone: "UTC",
			}),
		).toEqual([application, late]);
		expect(
			selectApplicationsForExport(all, [application], { scope: "all", to: "2026-08-02", timeZone: "UTC" }),
		).toEqual([early]);
		expect(all).toHaveLength(3);
	});
});

describe("application CSV lanes", () => {
	const defaults = createDefaultApplicationLanes().map((lane) => ({ ...lane, id: `mine-${lane.category}` }));
	const byCategory = (category: string) => {
		const found = defaults.find((lane) => lane.category === category);
		if (!found) throw new Error(`No default ${category} lane`);
		return found;
	};
	const takeHome: ApplicationLane = {
		...byCategory("interview"),
		id: "their-take-home",
		label: "=HYPERLINK(1)",
		systemKey: null,
		position: 6,
	};

	it("keeps the standard Stage, adds the lane guarded against formulas, and needs an explicit match on import", () => {
		const csv = exportApplicationsCsv([{ ...application, laneId: takeHome.id }], "UTC", [...defaults, takeHome]);
		expect(exportedRecord({ ...application })).toMatchObject({ Stage: "interview", Lane: "" });
		const [headers = [], values = []] = parseCsv(csv);
		const record = Object.fromEntries(headers.map((header, index) => [header, values[index]]));
		expect(record).toMatchObject({ Stage: "interview", Lane: "'=HYPERLINK(1)", "Lane Category": "interview" });

		const { rows } = mapCsvToApplications(parseCsv(csv));
		expect(rows[0]?.lane).toEqual({ label: "=HYPERLINK(1)", category: "interview", closedReason: null });
		// Another account's lane is unknown here: no suggestion, and an unmatched row keeps only its stage.
		const [lane] = collectCsvLanes(rows);
		if (!lane) throw new Error("Expected the file's lane");
		expect(suggestLane(lane, defaults)).toBeNull();
		expect(applyLaneMapping(rows, new Map())[0]).toMatchObject({ status: "interview" });
		expect(applyLaneMapping(rows, new Map())[0]).not.toHaveProperty("laneId");
		expect(applyLaneMapping(rows, new Map([[lane.key, "mine-interview"]]))[0]).toMatchObject({
			status: "interview",
			laneId: "mine-interview",
		});
	});

	it("suggests only a lane that counts the same, with the same preset outcome", () => {
		const ghosted = { label: "Ghosted", category: "closed" as const, closedReason: "no-response" as const };
		const mine: ApplicationLane = {
			...byCategory("closed"),
			id: "ghosted",
			label: "ghosted",
			systemKey: null,
			closedReason: "no-response",
		};
		expect(suggestLane(ghosted, [...defaults, mine])).toBe("ghosted");
		expect(suggestLane({ ...ghosted, closedReason: null }, [...defaults, mine])).toBeNull();
		expect(suggestLane({ label: "Interview", category: "interview", closedReason: null }, defaults)).toBe(
			"mine-interview",
		);
	});

	it("retains the closure outcome when an older server cannot keep named lanes", () => {
		const { rows } = mapCsvToApplications(
			parseCsv(
				"Company,Role,Stage,Lane,Lane Category,Lane Closed Reason\nAcme,Engineer,closed,Ghosted,closed,no-response",
			),
		);
		expect(applyLaneMapping(rows, new Map())).toEqual([
			{ company: "Acme", role: "Engineer", status: "closed", closedReason: "no-response" },
		]);
	});

	it("rejects a lane that contradicts the row's stage instead of moving the row", () => {
		const { rows, invalidValues } = mapCsvToApplications(
			parseCsv("Company,Role,Stage,Lane,Lane Category\nAcme,Engineer,applied,Take-home,interview"),
		);
		expect(rows).toEqual([]);
		expect(invalidValues).toEqual([{ row: 2, field: "laneCategory", value: "interview" }]);
	});
});

describe("application CSV dates", () => {
	// Saturday 5 December 2026, 23:30 in Los Angeles: already 6 December in UTC.
	const evening = new Date("2026-12-06T07:30:00Z");
	const applied = {
		...application,
		status: "applied" as const,
		activity: [
			{ id: "note", type: "note" as const, text: "Sent it", at: evening },
			{ id: "applied", type: "stage" as const, stage: "applied" as const, at: evening },
		],
		appliedAt: evening,
	};

	it("writes the local date of an event at 23:30 Pacific", () => {
		const record = exportedRecord(applied, "America/Los_Angeles");
		expect(record).toMatchObject({ "Stage Date": "2026-12-05", "Application Date": "2026-12-05" });
		expect(record["Stage History"]).toBe("Applied (2026-12-05)");
		expect(record.Timeline).toBe("2026-12-05: Sent it\n2026-12-05: Applied");
		expect(record["Created At"]).toBe("2026-08-01T12:00:00.000Z");
	});

	it("exports the previous day's notes before a midnight Auckland interview without changing the current stage date", () => {
		const noon = new Date("2026-12-19T12:00:00Z");
		const activity: Application["activity"] = [
			{ id: "current", type: "stage", stage: "applied", writeSequence: 2, at: noon },
			{ id: "first", type: "note", text: "First note", at: noon },
			{ id: "second", type: "note", text: "Second note", at: noon },
			{ id: "follow", type: "note", text: "Called", followedUp: { stageEntryId: "current" }, at: noon },
			applicationTimelineEntrySchema.parse({
				id: "call",
				type: "interview",
				kind: "technical",
				at: new Date("2026-12-19T11:30:00Z"),
			}),
			{ id: "prior", type: "stage", stage: "applied", writeSequence: 1, at: new Date("2026-12-19T11:15:00Z") },
		];
		const record = exportedRecord({ ...applied, activity }, "Pacific/Auckland");
		expect(record.Timeline?.split("\n")).toEqual([
			"2026-12-19: Applied",
			"2026-12-19: First note",
			"2026-12-19: Second note",
			"2026-12-20: Applied",
			"2026-12-20: Technical interview (2026-12-19T11:30:00.000Z)",
			"2026-12-20: Called",
		]);
		expect(record["Stage History"]).toBe("Applied (2026-12-19) → Applied (2026-12-20)");
		expect(record["Stage Date"]).toBe("2026-12-19");
		expect(activity.map((entry) => entry.id)).toEqual(["current", "first", "second", "follow", "call", "prior"]);
	});

	it("exports the return to Applied after midnight in Auckland even when its UTC timestamp is earlier", () => {
		const activity: Application["activity"] = [
			{ id: "prior", type: "stage", stage: "applied", writeSequence: 1, at: new Date("2026-12-19T12:00:00Z") },
			{ id: "return", type: "stage", stage: "applied", writeSequence: 3, at: new Date("2026-12-19T11:30:00Z") },
			{ id: "away", type: "stage", stage: "screening", writeSequence: 2, at: new Date("2026-12-19T11:15:00Z") },
		];
		const record = exportedRecord({ ...applied, activity }, "Pacific/Auckland");
		expect(record["Stage Date"]).toBe("2026-12-20");
		expect(record["Stage History"]).toBe("Applied (2026-12-19) → Screening (2026-12-20) → Applied (2026-12-20)");
	});

	it("leaves an undated lane move blank even with a known date on the tied legacy entry", () => {
		const activity: Application["activity"] = [
			{
				id: "current",
				type: "stage",
				stage: "applied",
				laneId: "retired",
				canonicalTransition: false,
				writeSequence: 1,
				dateUnknown: true,
				at: evening,
			},
			{ id: "legacy", type: "stage", stage: "applied", at: evening },
		];
		expect(exportedRecord({ ...applied, activity, laneId: "replacement" })["Stage Date"]).toBe("");
	});

	it("falls back to the most recent matching date when the last write has a different stage", () => {
		const activity: Application["activity"] = [
			{ id: "other", type: "stage", stage: "offer", at: evening, writeSequence: 4 },
			{ id: "older", type: "stage", stage: "applied", at: new Date("2026-12-01T12:00:00Z"), writeSequence: 3 },
			{ id: "dated", type: "stage", stage: "applied", at: evening, writeSequence: 2 },
			{ id: "tied", type: "stage", stage: "applied", at: evening, writeSequence: 1, dateUnknown: true },
		];
		expect(exportedRecord({ ...applied, activity })["Stage Date"]).toBe("2026-12-06");
		expect(exportedRecord({ ...applied, status: "saved", activity })["Stage Date"]).toBe("");
	});

	it("keeps tied stages in source order and leaves an unknown current stage date blank", () => {
		const activity: Application["activity"] = [
			{ id: "prior", type: "stage", stage: "applied", at: evening },
			{ id: "import", type: "stage", stage: "applied", at: evening, dateUnknown: true },
		];
		const record = exportedRecord({ ...applied, activity }, "America/Los_Angeles");
		expect(record["Stage Date"]).toBe("");
		expect(record["Stage History"]).toBe("Applied (2026-12-05) → Applied (date not recorded)");
	});

	it("picks the range by the local application date", () => {
		const range = { scope: "all" as const, from: "2026-12-05", to: "2026-12-05" };
		expect(selectApplicationsForExport([applied], [], { ...range, timeZone: "America/Los_Angeles" })).toEqual([
			applied,
		]);
		expect(selectApplicationsForExport([applied], [], { ...range, timeZone: "UTC" })).toEqual([]);
	});
});
