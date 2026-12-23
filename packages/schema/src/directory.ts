import z from "zod";
import { endsBeforeStart, yearMonthSchema } from "./resume/dates";

export const directorySourceSchema = z.object({
	kind: z.enum(["manual", "application", "interview", "linkedin", "import"]),
	id: z.string().trim().min(1).max(2048),
});
export type DirectorySource = z.infer<typeof directorySourceSchema>;

// Conservative matching: punctuation and legal suffixes remain significant. Variants require review.
export const directoryKey = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
const text = (max: number) => z.string().trim().max(max);
const webUrl = z.url({ protocol: /^https?$/ }).max(2048);
export const companyFieldsSchema = z.object({
	name: text(300).min(1),
	website: webUrl.nullable().default(null),
	notes: text(20_000).default(""),
	sources: z.array(directorySourceSchema).max(500).default([]),
});
export const contactFieldsSchema = z.object({
	companyId: z.string().min(1).nullable().default(null),
	/** The full name, rebuilt from first and last name on every save. Sent alone (older clients), it's the first name. */
	name: text(200).optional(),
	// No defaults: an update that leaves a part out keeps it.
	firstName: text(200).optional(),
	lastName: text(200).optional(),
	position: text(300).default(""),
	profileLinks: z.array(webUrl).max(20).default([]),
	emails: z.array(z.email().max(320)).max(20).default([]),
	phones: z.array(text(100).min(1)).max(20).default([]),
	notes: text(20_000).default(""),
	tags: z.array(text(100).min(1)).max(100).default([]),
	relationship: text(2000).default(""),
	lookingForWork: z.boolean().default(false),
	connectedOn: z.iso.date().nullable().default(null),
	sources: z.array(directorySourceSchema).max(500).default([]),
	lastImportedAt: z.coerce.date().nullable().default(null),
	lastContactedAt: z.coerce.date().nullable().default(null),
});

/** One past position of a contact, in their company history. No defaults: an update that leaves a part out keeps it. */
export const employmentFieldsSchema = z.object({
	companyName: text(300).describe(
		"Where they worked. A name that matches a Directory company links to it; any other name stays text.",
	),
	position: text(300),
	startedOn: yearMonthSchema.nullable(),
	endedOn: yearMonthSchema.nullable(),
});
export type EmploymentFields = z.infer<typeof employmentFieldsSchema>;

/** What keeps a past position from being saved: neither a company nor a position, or an end before the start. */
export function employmentProblem({ companyName, position, startedOn, endedOn }: EmploymentFields) {
	if (!companyName.trim() && !position.trim()) return "empty";
	return startedOn && endedOn && endsBeforeStart(startedOn, endedOn) ? "dates" : null;
}

type WithoutDefaults<Shape extends z.ZodRawShape> = {
	[Key in keyof Shape]: Shape[Key] extends z.ZodDefault<infer Field> ? Field : Shape[Key];
};
/** What an update may send: every field optional, and none filled in. Zod applies defaults even under `partial()`. */
function updateFields<Shape extends z.ZodRawShape>(fields: z.ZodObject<Shape>) {
	const shape = Object.fromEntries(
		Object.entries(fields.shape).map(([key, field]) => [key, field instanceof z.ZodDefault ? field.unwrap() : field]),
	);
	return z.object(shape as WithoutDefaults<Shape>).partial();
}
export const companyUpdateSchema = updateFields(companyFieldsSchema);
export const contactUpdateSchema = updateFields(contactFieldsSchema);
