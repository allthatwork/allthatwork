import z from "zod";

const text = (max: number) => z.string().trim().min(1).max(max);

export const rejectedClaimSchema = z
	.object({
		/** A phrase matched case-insensitively on word boundaries, or a JavaScript pattern when `regex` is true. */
		match: text(500),
		regex: z.boolean().default(false),
		/** Why the user rejected it. */
		why: z.string().trim().max(500).default(""),
		/** What to say instead, if anything. */
		instead: z.string().trim().max(500).default(""),
	})
	.superRefine((claim, ctx) => {
		if (!claim.regex) return;
		try {
			new RegExp(claim.match, "iu");
		} catch {
			ctx.addIssue({ code: "custom", path: ["match"], message: "This isn't a valid regular expression." });
		}
	});

export const fixedHeadlineSchema = z
	.object({
		/** A lane from the career profile, as it's spelled there. */
		lane: text(100).nullable().default(null),
		/** Matches when the posting's title contains this, case-insensitively. */
		titleContains: text(200).nullable().default(null),
		headline: text(300),
	})
	.refine((entry) => entry.lane !== null || entry.titleContains !== null, {
		message: "Give a lane, a title to match, or both.",
		path: ["lane"],
	});

export const wordCapSchema = z.object({
	/** A resume section, such as summary or experience. */
	section: text(100),
	words: z.number().int().min(1).max(2000),
});

/** The account's own rules for building a resume: read by the build, set through the API and MCP. */
export const resumeRulesSchema = z.object({
	/** Rules in the user's own words, which the writer and triage read. */
	notes: z.array(text(1000)).max(100).default([]),
	/** Claims the user rejected: the claim gate refuses a draft that makes one. */
	rejectedClaims: z.array(rejectedClaimSchema).max(200).default([]),
	/** A fixed headline per lane or title, the first match wins. */
	headlines: z.array(fixedHeadlineSchema).max(50).default([]),
	/** The earliest role the resume shows, as YYYY-MM; null shows every role. */
	earliestRole: z
		.string()
		.regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM.")
		.nullable()
		.default(null),
	/** The most words a section may hold. */
	wordCaps: z.array(wordCapSchema).max(30).default([]),
	/** How full the last page must be, as a share of the page. */
	lastPageFill: z.number().min(0.5).max(1).default(0.85),
	/** Wordings the build keeps word for word. */
	approvedWordings: z.array(text(1000)).max(200).default([]),
	/** The resume the build starts from; null leaves the choice to the build. */
	baseResumeId: z.string().min(1).max(64).nullable().default(null),
});

export type ResumeRules = z.infer<typeof resumeRulesSchema>;
