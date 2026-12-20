import { describe, expect, it } from "vite-plus/test";
import { buildTriageReplySchema, draftSchema, triageEditSchema } from "./build";

const bullet = { id: "b1", text: "Built a made-up thing.", factIds: ["f1"] };
const draft = (values: Record<string, unknown>) =>
	draftSchema.safeParse({ headline: "Engineer", summary: "Builds things.", experience: [], ...values });

describe("draftSchema", () => {
	it("refuses roles on a project item, base or new, so no bullet sits where the gate doesn't read", () => {
		const roles = [{ id: "r1", bullets: [{ id: "b2", text: "Hidden bullet.", factIds: [] }] }];
		expect(draft({ projects: [{ id: "p-base", bullets: [bullet], roles }] }).success).toBe(false);
		expect(draft({ projects: [{ id: "p-new", name: "Made-up Tool", bullets: [bullet], roles: [] }] }).success).toBe(
			false,
		);
		expect(draft({ projects: [{ id: "p-base", bullets: [bullet] }] }).success).toBe(true);
	});

	it("keeps every identity field the writer sends, structured dates included", () => {
		const dates = { start: "2019-01", end: null, present: true };
		const parsed = draft({
			experience: [
				{
					id: "e1",
					name: "Made-up Co",
					position: "Engineer",
					location: "Harbor City",
					period: "2019 - Present",
					url: "https://made-up.example.test",
					dates,
					bullets: [bullet],
					roles: [{ id: "r1", position: "Lead", period: "2021 - Present", dates, bullets: [] }],
				},
			],
			projects: [{ id: "p1", name: "Made-up Tool", period: "2023", url: "", dates: { start: "2023" }, bullets: [] }],
		});
		expect(parsed.data).toMatchObject({
			experience: [
				{
					name: "Made-up Co",
					position: "Engineer",
					location: "Harbor City",
					period: "2019 - Present",
					url: "https://made-up.example.test",
					dates,
					roles: [{ position: "Lead", period: "2021 - Present", dates }],
				},
			],
			projects: [{ name: "Made-up Tool", period: "2023", dates: { start: "2023" } }],
		});
	});
});

it("requires both triage lists even when there is nothing to change", () => {
	for (const value of [{}, { error: "busy" }, { findings: [] }, { edits: [] }]) {
		expect(buildTriageReplySchema.safeParse(value).success).toBe(false);
	}
	expect(buildTriageReplySchema.parse({ findings: [], edits: [] })).toEqual({ findings: [], edits: [] });
});

describe("triage evidence", () => {
	const finding = { id: "f", finding: "Typo", letters: [], kind: "rule-break", done: "fixed", why: "Spelling" };
	const edit = { finding: "f", bulletId: "b", text: "Developer", change: "Corrected the typo." };
	it.each([{ id: " " }, { finding: " " }, { why: undefined }, { why: " " }, { letters: [" "] }])(
		"refuses incomplete findings %j",
		(values) => {
			expect(buildTriageReplySchema.safeParse({ findings: [{ ...finding, ...values }], edits: [edit] }).success).toBe(
				false,
			);
		},
	);
	it.each(["finding", "bulletId", "text", "change"])("requires nonblank %s", (key) => {
		expect(triageEditSchema.safeParse({ ...edit, [key]: " " }).success).toBe(false);
	});
	it("trims evidence and allows a rule break with no reviewer", () => {
		expect(
			buildTriageReplySchema.parse({ findings: [{ ...finding, why: " Spelling " }], edits: [edit] }).findings,
		).toEqual([finding]);
		expect(triageEditSchema.parse({ ...edit, change: " Corrected the typo. " }).change).toBe(edit.change);
	});
});
