import { createSelectSchema } from "drizzle-zod";
import z from "zod";
import * as tables from "@reactive-resume/db/schema";
import { aiOperationIdsSchema, aiUsageSummarySchema } from "@reactive-resume/schema/ai-usage";
import { answerEvidenceSchema, answerScopeSchema } from "@reactive-resume/schema/application-answers";
import { boardPaySchema } from "@reactive-resume/schema/boards";
import {
	careerNoticeSchema,
	careerFactRevisionSchema,
	careerSourceSchema,
	careerStoryInputSchema,
	discoverySourceSchema,
	outreachSchema,
	overrideModeSchema,
	savedItemDataSchema,
} from "@reactive-resume/schema/career";
import { leftOutReasonSchema, notStatedSchema, roleAssessmentSchema } from "@reactive-resume/schema/role-search";

export const careerFactSchema = createSelectSchema(tables.careerFact, {
	source: careerSourceSchema,
	revisions: z.array(careerFactRevisionSchema),
}).extend({
	/** The application it's private to, by name; null for shared facts. */
	company: z.string().nullable(),
	/** Stories it backs and saved items that used it. */
	usedBy: z.object({ stories: z.number(), savedItems: z.number() }),
});
export const careerStorySchema = createSelectSchema(tables.careerStory, { data: careerStoryInputSchema });
export const careerFactOverrideSchema = createSelectSchema(tables.careerFactOverride, { mode: overrideModeSchema });
export const savedItemSchema = createSelectSchema(tables.careerArtifact, {
	data: savedItemDataSchema,
	aiOperationId: z.string().nullable().optional(),
	evidence: z.object({ factIds: z.array(z.string()), storyIds: z.array(z.string()) }),
}).extend({ aiUsage: aiUsageSummarySchema.nullable().optional() });
/** A reach-out alone, so its tools don't describe every other kind of saved item. */
export const savedOutreachSchema = savedItemSchema.extend({ data: outreachSchema });
export const careerScheduleSchema = createSelectSchema(tables.careerSchedule).omit({ aiProviderVersion: true });
/** A schedule in the list, with how its latest run went: "failed" after its last try, with the reason. */
export const careerScheduleListItemSchema = careerScheduleSchema.extend({
	lastRun: z
		.object({
			status: z.enum(["queued", "running", "completed", "failed", "canceled"]),
			error: z.string().nullable(),
		})
		.nullable()
		.optional(),
});
export const careerNotificationSchema = createSelectSchema(tables.careerNotification, {
	notice: careerNoticeSchema,
}).extend({
	/** Written from `notice` when it's read (English for now). */
	title: z.string(),
	body: z.string(),
});
export const careerOpportunitySchema = createSelectSchema(tables.careerOpportunity, {
	pay: z.array(boardPaySchema),
	discoverySource: discoverySourceSchema.nullable(),
	assessment: roleAssessmentSchema.nullable(),
})
	.omit({ description: true })
	.extend({
		/** The company's Directory contacts (up to five), for a warm route in. */
		contacts: z.array(z.object({ id: z.string(), name: z.string(), position: z.string() })),
		/** Target roles and locations from Preferences that the posting matches, in the user's words. */
		matches: z.array(z.string()),
		/** Partial word overlap with target roles; never an AI fit assessment. */
		keywordOverlap: z.array(z.string()).optional(),
		/** What the posting doesn't say. */
		unknowns: z.array(z.enum(["salary", "office"])),
		/** Terms the AI search didn't find in the posting, and `employerPage` when it didn't find the employer's own page. Set once it has read the posting's current text. */
		notStated: z.array(notStatedSchema).optional(),
	});
/** A company with the roles New roles leaves out, the last read first. */
const leftOutCompanySchema = z.object({
	company: z.string(),
	count: z.number().int(),
	roles: z.array(
		z.object({
			id: z.string(),
			role: z.string(),
			url: z.string(),
			reasons: z.array(leftOutReasonSchema),
			/** Out of 100; null when a dealbreaker left the role out before it was scored. */
			score: z.number().int().nullable(),
			readAt: z.iso.datetime(),
		}),
	),
});
export const leftOutRolesSchema = z.object({
	companies: z.array(leftOutCompanySchema),
	/** Roles an AI search found that aren't scored yet, so they are in neither list. */
	pending: z.number().int().nonnegative(),
});

export const reviewedAnswerSchema = createSelectSchema(tables.careerAnswer, {
	aiOperationIds: aiOperationIdsSchema.optional(),
	scope: answerScopeSchema,
	source: z.enum(["manual", "application", "ai-assisted"]),
	factIds: z.array(z.string()),
	storyIds: z.array(z.string()),
	evidence: z.array(answerEvidenceSchema),
});
export const reviewedAnswerViewSchema = reviewedAnswerSchema.extend({
	evidence: z.array(answerEvidenceSchema.extend({ status: z.enum(["current", "changed", "removed"]) })),
	stale: z.boolean(),
	canReuse: z.boolean(),
});
