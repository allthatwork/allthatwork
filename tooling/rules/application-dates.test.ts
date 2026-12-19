import { describe, expect, it } from "vite-plus/test";
import { ratchet } from "./ratchet";
import { isTestFile, lineAt, read, sourceFiles, walk, type Node } from "./source";

/** Every place that shows or counts an application's dates. */
const dateFolders = [
	"apps/web/src/features/applications",
	"apps/web/src/features/career",
	"apps/web/src/features/directory",
	"apps/web/src/features/documents",
	"apps/web/src/features/feedback",
	"apps/web/src/features/resume/editor",
	"apps/web/src/routes/dashboard/applications",
	"apps/web/src/routes/builder/letter",
	"packages/schema/src/applications",
	"packages/api/src/features/applications",
];

/** The two owners: the calendar day of a moment, and a date or time on screen. */
const owners = new Set(["packages/schema/src/applications/recorded-day.ts", "apps/web/src/features/career/shared.tsx"]);

const DAY = 86_400_000;

const unwrap = (node: Node): Node =>
	node.type === "ParenthesizedExpression" || node.type === "TSAsExpression" || node.type === "TSNonNullExpression"
		? unwrap(node.expression as Node)
		: node;

const name = (node: unknown) => {
	const value = node as Node | undefined;
	return value?.type === "Identifier" ? (value.name as string) : undefined;
};

/** The value of a constant number expression: literals, known constants and their products. */
function evaluate(node: Node, constants: ReadonlyMap<string, number>): number | undefined {
	const value = unwrap(node);
	if (value.type === "Literal" && typeof value.value === "number") return value.value;
	if (value.type === "Identifier") return constants.get(value.name as string);
	if (value.type === "BinaryExpression" && value.operator === "*") {
		const left = evaluate(value.left as Node, constants);
		const right = evaluate(value.right as Node, constants);
		return left === undefined || right === undefined ? undefined : left * right;
	}
	return undefined;
}

/** `const NAME = <number>` declarations, so `x / DAY_MS` and `24 * HOUR_MS` read as a day. */
export function numberConstants(path: string, source: string, known: ReadonlyMap<string, number> = new Map()) {
	const constants = new Map(known);
	walk(path, source, (node) => {
		if (node.type !== "VariableDeclarator" || !node.init) return;
		const id = name(node.id);
		const value = evaluate(node.init as Node, constants);
		if (id && value !== undefined) constants.set(id, value);
	});
	return constants;
}

const isMember = (node: unknown, property: string) => {
	const value = node as Node | undefined;
	return value?.type === "MemberExpression" && !value.computed && name(value.property) === property;
};

/** The value of a call's explicit `timeZone` option (`i18n.date(at, { timeZone })`); a spread or a variable doesn't count. */
function timeZoneOption(options: Node | undefined) {
	if (options?.type !== "ObjectExpression") return;
	const property = (options.properties as Node[]).find(
		(item) => item.type === "Property" && name(item.key) === "timeZone",
	);
	return property?.value as Node | undefined;
}

const plainFormats = new Set(["date", "day", "when", "format", "shortDate", "formatShortDate"]);
const recordedFields = new Set(["appliedAt", "sentAt", "closedAt"]);

/** Directory calls the application date `at`. Only application rows carry that meaning, not notes or interviews. */
function isRecordedField(value: Node, ancestors: Node[]) {
	const field = name(value) ?? name(value.property);
	if (field && recordedFields.has(field)) return true;
	if (!isMember(value, "at")) return false;
	const row = name(value.object);
	if (!row) return false;
	return ancestors.some((parent) => {
		if (parent.type !== "CallExpression" || !isMember(parent.callee, "map")) return false;
		const callback = (parent.arguments as Node[])[0];
		if (name((callback?.params as Node[] | undefined)?.[0]) !== row) return false;
		const collection = (parent.callee as Node).object;
		return name(collection) === "applications" || isMember(collection, "applications");
	});
}

/**
 * The ways a file can work out a calendar day or format a date on its own: a date formatter, a device-zone date or
 * time string (Lingui's `i18n.date` without a `timeZone` is one), a division or remainder by a day's length, and the
 * UTC day of an ISO string. `known` holds day constants declared in other files, so an imported `DAY_MS` counts too.
 */
export function ownDates(path: string, source: string, known: ReadonlyMap<string, number> = new Map()): string[] {
	const constants = numberConstants(path, source, known);
	const found: string[] = [];
	const add = (node: Node) =>
		found.push(`${path}:${lineAt(source, node.start)} ${source.slice(node.start, node.end).replace(/\s+/g, " ")}`);
	walk(path, source, (node, ancestors) => {
		if (node.type === "NewExpression" && isMember(node.callee, "DateTimeFormat")) {
			const object = (node.callee as Node).object;
			if (name(object) === "Intl") add(node);
			return;
		}
		if (node.type === "CallExpression") {
			const callee = node.callee as Node;
			if (isMember(callee, "toLocaleDateString") || isMember(callee, "toLocaleTimeString")) return add(node);
			const args = node.arguments as Node[];
			const formatter = name(callee) ?? name(callee.property);
			if (formatter && plainFormats.has(formatter) && args[0] && isRecordedField(unwrap(args[0]), ancestors)) {
				const zone = timeZoneOption(args[1] && unwrap(args[1]));
				if (name(zone?.callee) !== "recordedZone") return add(node);
			}
			const i18n = unwrap((callee.object as Node | undefined) ?? callee);
			if (
				isMember(callee, "date") &&
				(name(i18n) === "i18n" || isMember(i18n, "i18n")) &&
				!timeZoneOption(args[1] && unwrap(args[1]))
			)
				return add(node);
			if (
				isMember(callee, "slice") &&
				args.length === 2 &&
				evaluate(args[0] as Node, constants) === 0 &&
				evaluate(args[1] as Node, constants) === 10
			) {
				const object = unwrap(callee.object as Node);
				if (object.type === "CallExpression" && isMember(object.callee, "toISOString")) add(node);
			}
			return;
		}
		if (node.type === "BinaryExpression" && (node.operator === "/" || node.operator === "%")) {
			if (evaluate(node.right as Node, constants) === DAY) add(node);
		}
	});
	return found;
}

const fix =
	"Don't work out a day or format a date by hand where an application's dates show: a calendar day (and a count of " +
	"days) comes from packages/schema/src/applications/recorded-day.ts, and a date or time on screen comes from " +
	"useCareerTime() in apps/web/src/features/career/shared.tsx, using recordedDate() for recorded application dates. What isn't an " +
	"application's date (an interview's clock time, a date or time field's value, the timezone picker, the calendar grid) can raise the baseline " +
	"with UPDATE_RULE_BASELINE=1, saying why in the commit.";

const files = () => sourceFiles(dateFolders, [".ts", ".tsx"]).filter((path) => !isTestFile(path) && !owners.has(path));

/** Day constants declared anywhere the rule reads, the owners included, for files that import them. */
const dayConstants = (paths: string[]) => {
	const known = new Map<string, number>();
	for (const path of [...paths, ...owners])
		for (const [id, value] of numberConstants(path, read(path))) if (value === DAY) known.set(id, value);
	return known;
};

describe("application dates through their owners", () => {
	it("catches the workspace sidebar's own date formatter (shell.tsx, first miss)", () => {
		const source =
			'const applied = new Intl.DateTimeFormat(i18n.locale, { day: "numeric", month: "short" }).format(new Date(application.appliedAt));\n';
		expect(ownDates("shell.tsx", source)).toEqual([
			'shell.tsx:1 new Intl.DateTimeFormat(i18n.locale, { day: "numeric", month: "short" })',
		]);
	});

	it("catches formatShortDate's device-zone date (list-columns.tsx, second miss)", () => {
		const source =
			'const formatShortDate = (date: Date, locale: string) =>\n\tdate.toLocaleDateString(locale, { month: "short", day: "numeric" });\n';
		expect(ownDates("list-columns.tsx", source)).toEqual([
			'list-columns.tsx:2 date.toLocaleDateString(locale, { month: "short", day: "numeric" })',
		]);
	});

	it("catches Lingui's device-zone date (the letter editor's Sent date, missed again in this card's review)", () => {
		const source =
			'const sentOn = sent?.appliedAt ? i18n.date(sent.appliedAt, { day: "numeric", month: "short" }) : "";\n';
		expect(ownDates("write-panel.tsx", source)).toEqual([
			'write-panel.tsx:1 i18n.date(sent.appliedAt, { day: "numeric", month: "short" })',
		]);
		// With a timeZone it reads the account's day; useCareerTime's format and recordedDate are the usual way.
		expect(ownDates("a.tsx", 'const d = i18n.date(at, { dateStyle: "medium", timeZone });')).toEqual([]);
		expect(ownDates("b.tsx", "const d = lingui.i18n.date(at);")).toHaveLength(1);
	});

	it("flags plain formatters on recorded dates, including Directory's application rows", () => {
		const path = "apps/web/src/features/directory/page.tsx";
		expect(files()).toContain(path);
		expect(ownDates(path, "applications.map((row) => shortDate(row.at))")).toHaveLength(1);
		expect(ownDates(path, "time.date(application.appliedAt)")).toHaveLength(1);
		expect(ownDates(path, "time.format(application.appliedAt, { timeZone })")).toHaveLength(1);
		expect(
			ownDates(path, "time.format(application.appliedAt, { timeZone: recordedZone(application.appliedAt, timeZone) })"),
		).toEqual([]);
		expect(ownDates(path, "applications.map((row) => format(row.at, { dateStyle: 'medium' }))")).toHaveLength(1);
		expect(
			ownDates(
				path,
				"time.recordedDate(application.appliedAt); shortDate(contact.lastContactedAt); interviews.map((row) => time.date(row.at)); applications.map((row) => time.day(interview.at));",
			),
		).toEqual([]);
	});

	it("catches elapsed 24-hour blocks counted as days (next-step.ts, third miss)", () => {
		const source =
			"const DAY_MS = 86_400_000;\nconst daysBetween = (from: Date, to: Date) => Math.max(0, Math.floor((to.getTime() - from.getTime()) / DAY_MS));\n";
		expect(ownDates("next-step.ts", source)).toEqual(["next-step.ts:2 (to.getTime() - from.getTime()) / DAY_MS"]);
		// The constant may come from another file, or be written out.
		expect(ownDates("a.ts", "const d = elapsed / DAY_MS;", new Map([["DAY_MS", DAY]]))).toHaveLength(1);
		expect(ownDates("b.ts", "const d = elapsed % (24 * 60 * 60 * 1000);")).toHaveLength(1);
		expect(ownDates("c.ts", "const day = new Date(at).toISOString().slice(0, 10);")).toHaveLength(1);
		// Elapsed time compared against a day, and other divisions, are fine.
		expect(
			ownDates("d.ts", "const DAY_MS = 86_400_000;\nconst soon = at - now <= DAY_MS;\nconst h = ms / 3_600_000;"),
		).toEqual([]);
	});

	it("doesn't add dates worked out by hand where an application's dates show", () => {
		const paths = files();
		const known = dayConstants(paths);
		const findings = new Map(paths.map((path) => [path, ownDates(path, read(path), known)]));
		const problems = ratchet("application-dates", findings, fix);
		expect(problems, problems.join("\n")).toEqual([]);
	});

	// Skipped while writing the baseline, so the added formatter isn't written into it.
	it.skipIf(process.env.UPDATE_RULE_BASELINE === "1")(
		"fails on a direct Intl.DateTimeFormat in Applications and the original plain shortDate in Directory",
		() => {
			const paths = files();
			const known = dayConstants(paths);
			const findings = new Map(paths.map((path) => [path, ownDates(path, read(path), known)]));
			const path = "apps/web/src/features/applications/components/application-card.tsx";
			const directory = "apps/web/src/features/directory/page.tsx";
			const added = `${read(path)}\nexport const day = (at: Date) => new Intl.DateTimeFormat("en-US").format(at);\n`;
			findings.set(path, ownDates(path, added, known));
			const reverted = `${read(directory)}\napplications.map((row) => shortDate(row.at));\n`;
			findings.set(directory, ownDates(directory, reverted, known));
			const problems = ratchet("application-dates", findings, fix);
			expect(problems).toHaveLength(2);
			expect(problems.find((problem) => problem.startsWith(directory))).toContain("shortDate(row.at)");
			const card = problems.find((problem) => problem.startsWith(path));
			expect(card).toContain("recorded-day.ts");
			expect(card).toContain("useCareerTime()");
			expect(card).toContain('new Intl.DateTimeFormat("en-US")');
		},
	);
});
