import type { ReportEvent, RunFailureValues, RunSummary } from "@reactive-resume/schema/runs";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { i18n } from "@lingui/core";
import fc from "fast-check";
import {
	failureText as serverFailure,
	NOTES,
	reportText as serverReport,
	STEP_LABELS,
	summaryText,
} from "@reactive-resume/api/features/runs/words";
import { reportEventSchema, RUN_FAILURE_CODES, RUN_NOTE_CODES, runSummarySchema } from "@reactive-resume/schema/runs";
import { supportedLocales } from "@reactive-resume/utils/locale";
import { failureText, pauseText, reportText, reviewerNote, stepName, stepSummary } from "./words";
import { getLocaleMessages } from "@/libs/locale";

/** Stands in for the server's English, so a sentence can't pass by falling back to it. */
const FALLBACK = "The server's own sentence";
const count = fc.nat({ max: 5000 });
const company = fc.constantFrom("Halden", "Fennel & Söhne", "{0} <b>");

const failureValues: fc.Arbitrary<Required<RunFailureValues>> = fc.record({
	status: fc.integer({ min: 400, max: 599 }),
	pages: count,
	target: count,
	layoutPages: count,
	lastPage: fc.nat({ max: 100 }),
	lengthFrom: fc.constantFrom("resume" as const, "account" as const),
	month: fc.integer({ min: 1, max: 12 }),
	day: fc.integer({ min: 1, max: 31 }),
});

type Code = RunSummary["code"];
/** Every summary the server can send, with any values. A new code without one here doesn't compile. */
const summaries: { [C in Code]: fc.Arbitrary<Omit<Extract<RunSummary, { code: C }>, "code">> } = {
	skipped: fc.constant({}),
	"posting-saved": fc.constant({}),
	draft: fc.record({ classification: fc.constantFrom("core-fit", "intersection", "stretch") }),
	pages: fc.record({ pages: count, target: count }),
	terms: fc.record({ matched: count, total: count }),
	edited: fc.record({ changed: fc.boolean() }),
	reviewers: fc.record({ answered: count, total: count }),
	answers: fc.record({ drafted: count }),
	"note-prepared": fc.constant({}),
	targets: fc.record({ roles: count }),
	chosen: fc.record({ roles: count }),
	titles: fc.record({
		titles: count,
		over: count,
		dropped: count,
		companies: count,
		web: fc.option(fc.record({ failed: count, cutShort: fc.boolean() })),
	}),
	shortlist: fc.record({ picked: count, now: count, waiting: count, missed: count }),
	opened: fc.record({ open: count, closed: count, unchecked: count, notOne: count, known: count }),
	"terms-read": fc.record({ read: count, kept: count, failed: count, left: count }),
	scored: fc.record({ scored: count, leftOut: count, failed: count, left: count }),
	found: fc.record({
		terms: count,
		scored: count,
		good: count,
		leftOut: count,
		closed: count,
		failed: count,
		left: count,
	}),
	"review-read": fc.record({
		resume: company,
		sent: fc.boolean(),
		month: fc.integer({ min: 1, max: 12 }),
		day: fc.integer({ min: 1, max: 28 }),
	}),
	"reviewers-done": fc.record({ done: count, total: count }),
	"review-scores": fc.record({ scores: fc.array(fc.nat({ max: 100 }), { minLength: 1, maxLength: 5 }) }),
};
const summaryOf = (code: Code) => summaries[code].map((values) => ({ code, ...values }) as RunSummary);
const summaryCodes = runSummarySchema.options.map((option) => option.shape.code.value);
const steps = Object.entries(STEP_LABELS).flatMap(([procedure, labels]) =>
	Object.entries(labels).map(([key, label]) => [procedure, key, label] as const),
);

type Kind = ReportEvent["kind"];
const step = fc.record({
	key: fc.constantFrom(...Object.keys(STEP_LABELS["resume-package"] ?? {}), "older"),
	position: fc.nat({ max: 20 }),
});
const stopped = fc.option(step);
/** Every report a build can write. A new kind without one here doesn't compile. */
const reports: { [K in Kind]: fc.Arbitrary<Omit<Extract<ReportEvent, { kind: K }>, "version" | "kind">> } = {
	completed: fc.record({
		company,
		resume: fc.boolean(),
		targetingNote: fc.boolean(),
		rounds: fc.array(fc.record({ step, passed: count, answered: count }), { maxLength: 3 }),
	}),
	failed: fc.record({
		company,
		stopped,
		failureCode: fc.constantFrom(...RUN_FAILURE_CODES),
		failureValues,
		kept: fc.array(fc.nat({ max: 20 }), { maxLength: 5 }),
	}),
	"provider-limit": fc.record({
		company,
		stopped,
		provider: fc.option(fc.constantFrom("Work key", "Made-up AI")),
		until: fc
			.option(fc.date({ min: new Date(0), max: new Date("2100-01-01"), noInvalidDate: true }).map(String))
			.map((date) => date && new Date(date).toISOString()),
	}),
	"needs-input": fc.record({ company, stopped, posting: fc.boolean() }),
	resume: fc.record({ company, stopped }),
	retry: fc.record({ company, stopped }),
	"posting-reply": fc.record({ stopped }),
};
const reportKinds = reportEventSchema.options.map((option) => option.shape.kind.value);
const reportOf = (kind: Kind) => reports[kind].map((values) => ({ version: 1, kind, ...values }) as ReportEvent);
/** The reset time as the stored English writes it, so only the sentences are compared. */
const storedTime = (time: string) =>
	new Intl.DateTimeFormat("en-US", {
		timeZone: "UTC",
		// The server names the day unless it is today.
		...(time.slice(0, 10) === new Date().toISOString().slice(0, 10) ? {} : { month: "short", day: "numeric" }),
		hour: "numeric",
		minute: "2-digit",
		timeZoneName: "short",
	}).format(new Date(time));

const showFailure = (failureCode: (typeof RUN_FAILURE_CODES)[number], values: RunFailureValues | null) =>
	failureText({ failure: FALLBACK, failureCode, failureValues: values });
const showSummary = (summaryCode: RunSummary) => stepSummary({ summary: FALLBACK, summaryCode });
const showNote = (noteCode: (typeof RUN_NOTE_CODES)[number]) => reviewerNote({ note: FALLBACK, noteCode });
const showStep = (procedure: string, key: string) => stepName(procedure, { key, position: 0, label: FALLBACK });
const postingPause = { kind: "needs-input", posting: true, explanation: FALLBACK } as const;

beforeEach(() => i18n.loadAndActivate({ locale: "en-US", messages: {} }));
afterEach(() => i18n.activate("en-US"));

describe("in English, every text the server can send reads as the server's own", () => {
	it.each(steps)("%s step %s", (procedure, key, label) => {
		expect(showStep(procedure, key)).toBe(label);
	});
	it.each(RUN_FAILURE_CODES)("failure %s", (code) => {
		fc.assert(
			fc.property(failureValues, (values) => {
				expect(showFailure(code, values)).toBe(serverFailure(code, values));
			}),
		);
	});
	it.each(RUN_NOTE_CODES)("reviewer's note %s", (code) => {
		expect(showNote(code)).toBe(NOTES[code]);
	});
	it.each(summaryCodes)("summary %s", (code) => {
		fc.assert(
			fc.property(summaryOf(code), (summary) => {
				expect(showSummary(summary)).toBe(summaryText(summary));
			}),
		);
	});
	it.each(reportKinds)("report %s, whose event survives being stored", (kind) => {
		fc.assert(
			fc.property(reportOf(kind), (event) => {
				const stored = reportEventSchema.parse(JSON.parse(JSON.stringify(event)));
				expect(stored).toEqual(event);
				expect(reportText(stored, storedTime)).toBe(serverReport(event, "UTC"));
			}),
		);
	});
});

describe("in German, no text the server can send stays in English", () => {
	beforeEach(async () => i18n.loadAndActivate(await getLocaleMessages("de-DE")));

	it.each(steps)("%s step %s", (procedure, key, label) => {
		const name = showStep(procedure, key);
		expect(name).not.toBe(FALLBACK);
		expect(name).not.toBe(label);
	});
	// "Status 429." is the same in German.
	it.each(RUN_FAILURE_CODES.filter((code) => code !== "status"))("failure %s", (code) => {
		fc.assert(
			fc.property(failureValues, (values) => {
				const text = showFailure(code, values);
				expect(text).not.toBe(FALLBACK);
				expect(text).not.toMatch(/\b(the|this|Start over|Retry|Settings|resume)\b/);
				expect(text).not.toBe(serverFailure(code, values));
			}),
		);
	});
	it.each(RUN_NOTE_CODES)("reviewer's note %s", (code) => {
		expect(showNote(code)).not.toBe(FALLBACK);
		expect(showNote(code)).not.toBe(NOTES[code]);
	});
	it.each(summaryCodes)("summary %s", (code) => {
		fc.assert(
			fc.property(summaryOf(code), (summary) => {
				const text = showSummary(summary);
				expect(text).not.toBe(FALLBACK);
				expect(text).not.toMatch(/\b(the|of|read|left|failed|couldn't|search|roles?|titles?)\b/);
				expect(text).not.toBe(summaryText(summary));
			}),
		);
	});
	it.each(reportKinds)("report %s", (kind) => {
		fc.assert(
			fc.property(reportOf(kind), (event) => {
				const text = reportText(event, () => "14:00") ?? "";
				expect(text).not.toBe("");
				expect(text).not.toMatch(
					/\b(the|The|I|I'll|You|a|and|at|is|of|build|built|failed|limit|package|posting|resume|step|reviewers)\b/,
				);
			}),
		);
	});
	it("the pause's explanation", () => {
		expect(pauseText(postingPause)).toBe(
			"Fügen Sie den Text der Stellenanzeige ein oder einen öffentlichen HTTPS-Link, der sich ohne Anmeldung öffnet.",
		);
		expect(pauseText({ ...postingPause, posting: false })).toBe("Dieser Schritt braucht eine Eingabe von Ihnen.");
	});
	it("follows a language change at once", () => {
		expect(showNote("no-review")).toBe("Es wurde keine Prüfung erfasst.");
		i18n.activate("en-US");
		expect(showNote("no-review")).toBe(NOTES["no-review"]);
	});
});

describe("the reviewers of a round", () => {
	const count = (answered: number, total: number) => showSummary({ code: "reviewers", answered, total });

	it("are counted against the total only when there is more than one", () => {
		expect(count(1, 1)).toBe("1 reviewer answered.");
		expect(count(0, 1)).toBe("0 reviewers answered.");
		expect(count(1, 2)).toBe("1 of 2 reviewers answered.");
		expect(count(2, 3)).toBe("2 of 3 reviewers answered.");
		expect(count(3, 3)).toBe("3 of 3 reviewers answered.");
	});
	it("read the same way in German", async () => {
		i18n.loadAndActivate(await getLocaleMessages("de-DE"));
		expect(count(1, 1)).toBe("1 Prüfer hat geantwortet.");
		expect(count(0, 1)).toBe("0 Prüfer haben geantwortet.");
		expect(count(1, 2)).toBe("1 von 2 Prüfern haben geantwortet.");
	});
});

describe("the steps a failed build kept", () => {
	const kept = (count: number) => {
		const event = { version: 1 as const, kind: "failed" as const, company: "Halden", stopped: null };
		const steps = Array.from({ length: count }, (_, position) => position);
		return reportText({ ...event, failureCode: "unknown", failureValues: null, kept: steps }, storedTime) ?? "";
	};
	it("read as a list in German, two of them too", async () => {
		i18n.loadAndActivate(await getLocaleMessages("de-DE"));
		expect(kept(1)).toMatch(/Die Ergebnisse von Schritt 1 habe ich behalten\.$/);
		expect(kept(2)).toMatch(/Die Ergebnisse der Schritte 1 und 2 habe ich behalten\.$/);
		expect(kept(3)).toMatch(/Die Ergebnisse der Schritte 1, 2 und 3 habe ich behalten\.$/);
	});
	it.each(supportedLocales)("never run together in %s", (locale) => {
		i18n.loadAndActivate({ locale, messages: {} });
		expect(kept(3)).toMatch(/1\D+2\D+3/);
	});
});

describe("a code this version doesn't know", () => {
	// A newer server's answer: the types promise these can't happen, a deploy says they can.
	const newer = <T>(value: unknown) => value as T;

	it("shows the server's English in every function", () => {
		expect(stepName("resume-package", { key: "newer", position: 3, label: FALLBACK })).toBe(FALLBACK);
		expect(stepName("newer-procedure", { key: "setup", position: 3, label: FALLBACK })).toBe(FALLBACK);
		expect(showFailure(newer("newer"), { pages: 1, target: 1 })).toBe(FALLBACK);
		expect(showFailure(newer("newer"), null)).toBe(FALLBACK);
		expect(showNote(newer("newer"))).toBe(FALLBACK);
		expect(showSummary(newer({ code: "newer" }))).toBe(FALLBACK);
		expect(showSummary(newer({ code: "draft", classification: "newer" }))).toBe(FALLBACK);
		expect(pauseText(newer({ kind: "newer", posting: true, explanation: FALLBACK }))).toBe(FALLBACK);
	});
	it("shows it for a known failure without the values its sentence needs", () => {
		for (const code of [
			"status",
			"base-too-long",
			"nothing-to-remove",
			"still-too-long",
			"still-too-short",
			"ai-budget",
		] as const) {
			expect(showFailure(code, null)).toBe(FALLBACK);
			expect(showFailure(code, { lengthFrom: "resume" })).toBe(FALLBACK);
		}
		expect(showFailure("still-too-short", { pages: 1, target: 2 })).toBe(FALLBACK);
	});
	it("says nothing of a report whose failure lacks the values its sentence needs", () => {
		const failed = { version: 1 as const, kind: "failed" as const, company: "Halden", stopped: null, kept: [] };
		for (const failureCode of ["status", "base-too-long", "still-too-short"] as const)
			expect(reportText({ ...failed, failureCode, failureValues: null }, storedTime)).toBeNull();
	});
	it("names a step by its position when the server does", () => {
		expect(stepName("other", { key: "newer", position: 3, label: "Step 4" })).toBe("Step 4");
	});
	it("shows nothing where the server sends nothing", () => {
		expect(stepSummary({ summary: null, summaryCode: null })).toBeNull();
		expect(reviewerNote({ note: null, noteCode: null })).toBeNull();
		expect(failureText({ failure: null, failureCode: null, failureValues: null })).toBeNull();
	});
});
