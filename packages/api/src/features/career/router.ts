import { ORPCError } from "@orpc/client";
import z from "zod";
import { aiOperationIdsSchema } from "@reactive-resume/schema/ai-usage";
import {
	careerFactInputSchema,
	careerImportFactsInputSchema,
	careerImportFactsResultSchema,
	careerFactCorrectionSchema,
	resumeFactProposalSchema,
	resumeFactsReviewSchema,
	careerOfferInputSchema,
	careerProfileDataSchema,
	careerProfileUpdateSchema,
	careerScheduleInputSchema,
	careerScopeSchema,
	careerStorySaveSchema,
	careerWorkspaceSchema,
	knowledgeReviewSchema,
	factGroupSchema,
	factStatusSchema,
	factSwitchSchema,
	overrideModeSchema,
	generateTaskSchema,
	aiLimitsSchema,
	memoryModeSchema,
	roleSuggestionsInputSchema,
	roleSuggestionsOutputSchema,
	offerTermsSchema,
	outreachChannelSchema,
	outreachFollowUpNoteSchema,
	outreachSentTextSchema,
	outreachTaskSchema,
} from "@reactive-resume/schema/career";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { LEFT_OUT_DAYS } from "@reactive-resume/schema/role-search";
import { localeSchema } from "@reactive-resume/utils/locale";
import { protectedProcedure } from "../../context";
import { savedStagesSchema } from "../../dto/application";
import {
	careerFactOverrideSchema,
	careerFactSchema,
	careerNotificationSchema,
	careerOpportunitySchema,
	leftOutRolesSchema,
	careerScheduleListItemSchema,
	careerScheduleSchema,
	careerStorySchema,
	savedItemSchema,
	savedOutreachSchema,
} from "../../dto/career";
import { runsDto } from "../../dto/runs";
import { aiRequestRateLimit } from "../../middleware/rate-limit";
import { startInterviewReview } from "../interview-prep/start";
import { LEFT_OUT_MAX } from "../search/limits";
import { roleSearchInput } from "../search/roles";
import { latestRoleSearch, startRoleSearch } from "../search/service";
import { searchScope } from "../web-access/regions";
import { answerRouter } from "./answer-router";
import { generateCareer } from "./generate";
import { joinInFlight } from "./in-flight";
import { careerJobs } from "./jobs";
import { BULK_FACT_IDS } from "./limits";
import { knowledgeReview } from "./review";
import { suggestTargetRoles } from "./role-suggestions";
import { careerService, hasFitEvidence } from "./service";
import { careerVoiceRouter } from "./voice";

const id = z.object({ id: z.string().min(1) });
const applicationInput = z.object({ applicationId: z.string().min(1) });
const updatedOutput = z.object({ updated: z.number().int().describe("How many facts changed.") });
const factGroupOutput = z.object({
	group: z.string().nullable().describe("The group's path; null for facts in no group."),
	status: factSwitchSchema
		.nullable()
		.describe("How the group was last switched: new facts in it start this way. Null starts them switched on."),
	private: z
		.boolean()
		.describe("Its facts, and its subgroups', never reach the AI unless an application includes the group."),
	facts: z.object({ active: z.number().int(), excluded: z.number().int(), archived: z.number().int() }),
	activeChars: z
		.number()
		.int()
		.describe("JSON characters of its shared, switched-on facts, as the action budgets count them."),
});
const savedItemOutput = savedItemSchema.extend({
	application: z
		.object({
			company: z.string(),
			role: z.string(),
			status: z.string().nullable().optional(),
			closedReason: z.string().nullable().optional(),
		})
		.nullable(),
	outdated: z.boolean(),
	submission: z
		.boolean()
		.optional()
		.describe("Answers recorded at submission, separate from generated or current drafts."),
});

const RESUME_RULE_FIELDS =
	"notes: rules in the user's words that the writer and triage read. rejectedClaims: claims the user rejected; match is a phrase matched case-insensitively on word boundaries, or a JavaScript pattern (flags iu) when regex is true, why says why and instead what to say in its place. headlines: a fixed headline for a lane, a posting title containing titleContains, or both; the first match wins. earliestRole: the earliest role shown, as YYYY-MM, or null for every role. wordCaps: the most words a resume section may hold. lastPageFill: how full the last page must be, from 0.5 to 1. approvedWordings: wordings the build keeps word for word. baseResumeId: the resume the build starts from, or null.";

/** The interface's language, which AI work is written in unless a task says otherwise. */
const taskLocale = z.string().max(20).default("en-US");

/** The same request made twice at once runs once. */
const generateOnce = (
	userId: string,
	input: Omit<Parameters<typeof generateCareer>[0], "userId" | "signal">,
	signal: AbortSignal | undefined,
) =>
	joinInFlight(JSON.stringify([userId, input.applicationId, input.locale, input.task]), signal, (shared) =>
		generateCareer({ userId, ...input, signal: shared }),
	);

export const careerRouter = {
	suggestTargetRoles: protectedProcedure
		.use(aiRequestRateLimit)
		.route({
			method: "POST",
			path: "/career/target-roles/suggest",
			tags: ["Career"],
			operationId: "suggestCareerTargetRoles",
			summary: "Suggest editable target roles",
			description:
				"Sends only the explicitly selected owned resume and opted-in active shared Knowledge to the selected tested AI provider. Requires recipientVersion from the disclosed aiProviders.list configuration; changed settings return CONFLICT before sending. Returns unsaved suggestions with source quotes for user review. Does not search, schedule, save evidence or apply.",
		})
		.input(roleSuggestionsInputSchema)
		.output(roleSuggestionsOutputSchema)
		.handler(({ context, input, signal }) => suggestTargetRoles(context.user.id, input, signal)),
	answers: answerRouter,
	voice: careerVoiceRouter,
	schedules: protectedProcedure
		.route({
			method: "GET",
			path: "/career/schedules",
			tags: ["Career"],
			operationId: "listCareerSchedules",
			summary: "List career schedules",
			description:
				"Lists the schedules by kind: discovery (Find roles), boards (Watched companies), prepare, follow-up and role-search (the AI search, with postingsPerRun, the most postings one run reads, or null for the default). lastRun of a role-search schedule says whether its search was started; getRoleSearch returns the search itself.",
		})
		.input(z.object({}))
		.output(z.array(careerScheduleListItemSchema))
		.handler(({ context }) => careerJobs.list(context.user.id)),
	saveSchedule: protectedProcedure
		.route({
			method: "POST",
			path: "/career/schedules",
			tags: ["Career"],
			operationId: "saveCareerSchedule",
			summary: "Save a career schedule",
			description:
				"Creates a schedule, or replaces the one with the given id. Kind role-search runs the AI search and sends new titles, postings and shared career facts to aiProviderId without asking each time, so get the user's approval of that connection first. Turning it on needs intervalDays, a target role in Preferences, a tested connection and a server with the run worker; web search is optional. postingsPerRun (1 to 50, or null for the default) is the most postings one run reads. An account has one role-search and one boards schedule; a second returns CONFLICT. Saving with enabled true approves the connection as it is now: when its provider, model, address or key changes, or it is switched off or deleted, a role-search schedule turns itself off at its next run and leaves a notice, and saving it again with enabled true approves the connection again.",
		})
		.input(careerScheduleInputSchema.extend({ id: z.string().optional() }))
		.output(careerScheduleSchema)
		.handler(async ({ context, input }) => {
			if (input.kind === "discovery" && input.enabled)
				await searchScope(context.user.id, context.reqHeaders.get("x-client-timezone") ?? undefined);
			return careerJobs.save(context.user.id, input);
		}),
	runSchedule: protectedProcedure
		.route({
			method: "POST",
			path: "/career/schedules/{id}/run",
			tags: ["Career"],
			operationId: "runCareerSchedule",
			summary: "Run a schedule now",
			description:
				"Queues a run of the account's Watched companies (kind boards) or AI search (kind role-search) schedule now, beside its own times. The scheduler starts it within a minute. An AI search starts nothing while another one is active. The other kinds can't be run this way.",
		})
		.input(id)
		.output(z.void())
		.handler(({ context, input }) => careerJobs.runNow(context.user.id, input.id)),
	deleteSchedule: protectedProcedure
		.route({
			method: "DELETE",
			path: "/career/schedules/{id}",
			tags: ["Career"],
			operationId: "deleteCareerSchedule",
			summary: "Delete a career schedule",
		})
		.input(id)
		.output(z.void())
		.handler(({ context, input }) => careerJobs.delete(context.user.id, input.id)),
	notifications: protectedProcedure
		.route({
			method: "GET",
			path: "/career/notifications",
			tags: ["Career"],
			operationId: "listCareerNotifications",
			summary: "List career notifications",
		})
		.input(z.object({}))
		.output(z.array(careerNotificationSchema))
		.handler(({ context }) => careerJobs.notifications(context.user.id)),
	markNotificationRead: protectedProcedure
		.route({
			method: "POST",
			path: "/career/notifications/{id}/read",
			tags: ["Career"],
			operationId: "readCareerNotification",
			summary: "Mark a career notification as read",
		})
		.input(id)
		.output(z.void())
		.handler(({ context, input }) => careerJobs.markRead(context.user.id, input.id)),
	opportunities: protectedProcedure
		.route({
			method: "GET",
			path: "/career/opportunities",
			tags: ["Career"],
			operationId: "listCareerOpportunities",
			summary: "List discovered opportunities",
			description:
				"Returns the roles New roles shows, last seen first. A role an AI search read has its assessment (terms, score out of 100, note, strengths and gaps) and notStated, the terms its posting doesn't state, with employerPage when it was found on a general job site and the employer's own page wasn't. One that breaks a dealbreaker or scored below minRoleScore is in listLeftOutRoles instead, worked out from the settings as they are now. A role no search has read is listed without either.",
		})
		.input(z.object({}))
		.output(z.array(careerOpportunitySchema))
		.handler(({ context }) => careerJobs.opportunities(context.user.id)),
	leftOutRoles: protectedProcedure
		.route({
			method: "GET",
			path: "/career/opportunities/left-out",
			tags: ["Career"],
			operationId: "listLeftOutRoles",
			summary: "List the roles left out of New roles",
			description: `Returns the roles an AI search read that New roles leaves out, by company from A to Z, each with its reasons: the dealbreakers its posting breaks with what it states (its words, and the value read from them beside the setting it breaks), or a score below minRoleScore. Worked out from the settings as they are now, so a changed dealbreaker or minRoleScore brings a role back at once. Covers roles read in the last ${LEFT_OUT_DAYS} days that aren't dismissed, tracked or closed, ${LEFT_OUT_MAX} at most, the last read first. Dismiss or track one by its id, as any found role. pending counts the roles an AI search found that it hasn't scored yet: they are in neither list until a later search reads them.`,
		})
		.input(z.object({}))
		.output(leftOutRolesSchema)
		.handler(({ context }) => careerJobs.leftOutRoles(context.user.id)),
	dismissOpportunity: protectedProcedure
		.route({
			method: "DELETE",
			path: "/career/opportunities/{id}",
			tags: ["Career"],
			operationId: "dismissCareerOpportunity",
			summary: "Dismiss a discovered opportunity",
		})
		.input(id)
		.output(z.void())
		.handler(({ context, input }) => careerJobs.dismissOpportunity(context.user.id, input.id)),
	trackOpportunity: protectedProcedure
		.route({
			method: "POST",
			path: "/career/opportunities/{id}/track",
			tags: ["Career"],
			operationId: "trackCareerOpportunity",
			summary: "Track a discovered opportunity",
			description:
				"Creates an application at Saved with the posting link and text. A role the AI search scored brings its score, note, gaps and what the posting doesn't state as the search assessment; any other brings the preferences it matched.",
		})
		.input(id)
		.output(applicationInput)
		.handler(({ context, input }) => careerService.trackOpportunity(context.user.id, input.id)),
	startRoleSearch: protectedProcedure
		.use(aiRequestRateLimit)
		.route({
			method: "POST",
			path: "/career/role-search",
			tags: ["Career"],
			operationId: "startRoleSearch",
			summary: "Start an AI search",
			description:
				"Queues a run that looks for new roles, on the watched companies' jobs pages since the last completed search and with one web search for each target role, and picks which to read with the connection's fast model. It then takes up to the given number of roles (the ones earlier searches left waiting first, then this one's picks, then the ones in New roles), checks that each is still open, reads its terms (pay, employment, office days, on-call, travel, clearance and seniority) with the connection's fast model, and scores it from 0 to 100 with the capable model. Picking sends the new titles with their companies and places, the target roles, places, what matters to the user and the limits on office days and travel, and no career facts. Reading the terms sends only the posting's text. Scoring sends shared career facts to the chosen connection, with stories, the preferences, the travel limit and the title, company and dates of each job on the base resume in the resume rules (without one, on the most recently changed resume not made for an application), and only for a role that passes the dealbreakers; facts in private groups, switched off or archived are never sent. Fails when Knowledge has no shared facts or Preferences no target roles. Requires recipientVersion from the disclosed aiProviders.list configuration; changed settings return CONFLICT before anything is sent. One search runs at a time per account.",
		})
		.input(roleSearchInput)
		.output(runsDto.get.output)
		.handler(({ context, input }) => startRoleSearch(context.user.id, input)),
	roleSearch: protectedProcedure
		.route({
			method: "GET",
			path: "/career/role-search",
			tags: ["Career"],
			operationId: "getRoleSearch",
			summary: "Get the latest AI search",
			description:
				"Returns the account's newest AI search run with its steps, or null when there was none. Each role's result is its assessment in listCareerOpportunities, or in listLeftOutRoles when it was left out.",
		})
		.input(z.object({}))
		.output(runsDto.get.output.nullable())
		.handler(({ context }) => latestRoleSearch(context.user.id)),
	profile: protectedProcedure
		.route({
			method: "GET",
			path: "/career/profile",
			tags: ["Career"],
			operationId: "getCareerProfile",
			summary: "Get career preferences",
		})
		.input(z.object({}).optional())
		.output(careerProfileDataSchema)
		.handler(({ context }) => careerService.profile(context.user.id)),
	saveProfile: protectedProcedure
		.route({
			method: "PUT",
			path: "/career/profile",
			tags: ["Career"],
			operationId: "saveCareerProfile",
			summary: "Save career preferences",
			description:
				"Legacy full save: omitted memoryMode, searchRegions, buildModels, builtInBuilds, dealbreakers and minRoleScore retain stored values; other omitted fields use their defaults.",
		})
		.input(
			careerProfileDataSchema.extend({
				memoryMode: memoryModeSchema.optional(),
				buildModels: careerProfileUpdateSchema.shape.buildModels,
				builtInBuilds: careerProfileUpdateSchema.shape.builtInBuilds,
				dealbreakers: careerProfileUpdateSchema.shape.dealbreakers,
				minRoleScore: careerProfileUpdateSchema.shape.minRoleScore,
			}),
		)
		.output(careerProfileDataSchema)
		.handler(({ context, input }) => careerService.saveProfile(context.user.id, input)),
	updateProfile: protectedProcedure
		.route({
			method: "PATCH",
			path: "/career/profile",
			tags: ["Career"],
			operationId: "updateCareerProfile",
			summary: "Update career preferences",
			description:
				"Saves the supplied fields. Omitted fields keep their stored values. Dealbreakers are replaced as a whole: a dealbreaker left out of the object goes back to its default.",
		})
		.input(careerProfileUpdateSchema)
		.output(careerProfileDataSchema)
		.handler(({ context, input }) => careerService.saveProfile(context.user.id, input)),
	aiLimits: protectedProcedure
		.route({
			method: "GET",
			path: "/career/ai-limits",
			tags: ["Career"],
			operationId: "getAiLimits",
			summary: "Get AI limits",
			description:
				"How much Knowledge each AI request may carry and how long it may run: facts and stories the coach shares up front, what one coach knowledge search returns, the fact and story budgets of Fit, Apply, Prepare and the other application actions, and the time limits of those actions and of Coach and Assistant replies. Unset limits come back as their defaults.",
		})
		.input(z.object({}).optional())
		.output(aiLimitsSchema)
		.handler(({ context }) => careerService.aiLimits(context.user.id)),
	saveAiLimits: protectedProcedure
		.route({
			method: "PUT",
			path: "/career/ai-limits",
			tags: ["Career"],
			operationId: "saveAiLimits",
			summary: "Save AI limits",
			description:
				"Replaces every AI limit; omitted ones go back to their defaults. Character budgets are JSON characters and times are seconds. Larger Knowledge limits send more of your Knowledge to your AI provider and need a model with a larger context window; longer time limits suit slower models.",
		})
		.input(aiLimitsSchema)
		.output(aiLimitsSchema)
		.handler(({ context, input }) => careerService.saveAiLimits(context.user.id, input)),
	resumeRules: protectedProcedure
		.route({
			method: "GET",
			path: "/career/resume-rules",
			tags: ["Career"],
			operationId: "getResumeRules",
			summary: "Get resume rules",
			description: `The account's own rules for building a resume, which the build reads. ${RESUME_RULE_FIELDS} An account that never saved any gets the defaults: nothing set and a last page at least 85% full.`,
		})
		.input(z.object({}).optional())
		.output(resumeRulesSchema)
		.handler(({ context }) => careerService.resumeRules(context.user.id)),
	saveResumeRules: protectedProcedure
		.route({
			method: "PUT",
			path: "/career/resume-rules",
			tags: ["Career"],
			operationId: "saveResumeRules",
			summary: "Save resume rules",
			description: `Replaces every resume rule; omitted ones go back to their defaults, so read the rules first and send them back whole. Send the set you read as expected too, so a change made in between is never overwritten. Make a rejected claim exactly as wide as what the user rejected: a phrase or pattern that also matches claims they still make would block those too. A regex that doesn't compile is refused, a headline needs a lane or a title to match, and baseResumeId must be one of the account's resumes outside Trash. ${RESUME_RULE_FIELDS}`,
		})
		.input(
			resumeRulesSchema.extend({
				expected: resumeRulesSchema
					.optional()
					.describe(
						"The whole set as it was last read. When the stored rules no longer read as this, nothing is saved and the answer is CONFLICT: read them again and redo the change. Left out, the save replaces whatever is stored.",
					),
			}),
		)
		.output(resumeRulesSchema)
		.handler(({ context, input: { expected, ...rules } }) =>
			careerService.saveResumeRules(context.user.id, rules, expected),
		),
	facts: protectedProcedure
		.route({
			method: "GET",
			path: "/career/facts",
			tags: ["Career"],
			operationId: "listCareerFacts",
			summary: "List career facts",
		})
		.input(
			careerScopeSchema.extend({
				query: z.string().max(500).optional(),
				all: z.boolean().optional().describe("Every fact, shared and private to any application."),
				group: factGroupSchema.optional().describe("Only facts in this group or a group under it."),
			}),
		)
		.output(z.array(careerFactSchema))
		.handler(({ context, input }) => careerService.facts({ userId: context.user.id, ...input })),
	importFacts: protectedProcedure
		.route({
			method: "POST",
			path: "/career/facts/imports",
			tags: ["Career"],
			operationId: "importCareerFacts",
			summary: "Import reviewed facts from a file",
			description:
				"Saves up to 500 user-reviewed shared facts in one transaction. Repeated sources and normalized duplicates are skipped; corrected, excluded, archived and forgotten sources are never recreated. Group switches and privacy still apply. No resume is created.",
		})
		.input(careerImportFactsInputSchema)
		.output(careerImportFactsResultSchema)
		.handler(({ context, input }) => careerService.importFacts(context.user.id, input)),
	forgottenFacts: protectedProcedure
		.route({
			method: "GET",
			path: "/career/facts/forgotten",
			tags: ["Career"],
			operationId: "listForgottenCareerFactCounts",
			summary: "List redacted forgotten fact counts and timestamps",
		})
		.input(z.object({}))
		.output(z.array(z.object({ count: z.number().int().positive(), at: z.date() })))
		.handler(({ context }) => careerService.forgottenFacts(context.user.id)),
	proposeResumeFacts: protectedProcedure
		.route({
			method: "POST",
			path: "/career/facts/resume/preview",
			tags: ["Career"],
			operationId: "proposeResumeFacts",
			summary: "Review facts from an owned resume",
			description: "Returns visible resume excerpts without saving facts or contacting an AI provider.",
		})
		.input(z.object({ resumeId: z.string().min(1) }))
		.output(
			z.object({
				id: z.string(),
				name: z.string(),
				updatedAt: z.coerce.date(),
				proposals: z.array(resumeFactProposalSchema.extend({ forgottenFactId: z.string().optional() })).max(50),
				omitted: z.number().int().nonnegative(),
			}),
		)
		.handler(({ context, input }) => careerService.proposeResumeFacts(context.user.id, input.resumeId)),
	saveResumeFacts: protectedProcedure
		.route({
			method: "POST",
			path: "/career/facts/resume/import",
			tags: ["Career"],
			operationId: "saveResumeFacts",
			summary: "Save reviewed resume facts",
			description:
				"Atomically saves only selected facts as shared Knowledge, retaining their exact resume quotations. Rejects a changed or trashed source. Existing, corrected and switched-off Knowledge is preserved. Pass the preview IDs for forgotten facts the user selected to re-add.",
		})
		.input(resumeFactsReviewSchema)
		.output(z.object({ saved: z.number().int().nonnegative(), skipped: z.number().int().nonnegative() }))
		.handler(({ context, input }) => careerService.saveResumeFacts(context.user.id, input)),
	saveFact: protectedProcedure
		.route({
			method: "POST",
			path: "/career/facts",
			tags: ["Career"],
			operationId: "saveCareerFact",
			summary: "Save a career fact",
		})
		.input(careerFactInputSchema)
		.output(careerFactSchema.omit({ usedBy: true, company: true }).nullable())
		.handler(({ context, input }) => careerService.saveFact(context.user.id, input)),
	updateFact: protectedProcedure
		.route({
			method: "PATCH",
			path: "/career/facts/{id}",
			tags: ["Career"],
			operationId: "updateCareerFact",
			summary: "Update a career fact",
		})
		.input(
			id.extend({
				text: z.string().trim().min(1).max(2000).optional(),
				status: factStatusSchema
					.optional()
					.describe("archived keeps the fact but hides it and never sends it; active or excluded restores it."),
				share: z.boolean().optional(),
				group: factGroupSchema
					.nullable()
					.optional()
					.describe("Moves the fact to this group; null takes it out of any."),
			}),
		)
		.output(z.void())
		.handler(async ({ context, input }) => {
			await careerService.updateFact(context.user.id, input);
		}),
	updateFacts: protectedProcedure
		.route({
			method: "PATCH",
			path: "/career/facts",
			tags: ["Career"],
			operationId: "updateCareerFacts",
			summary: "Switch or regroup several career facts",
			description:
				"Switches the listed facts on or off, moves them to a group, or both, in one change. Forgotten facts are skipped.",
		})
		.input(
			z.object({
				ids: z.array(z.string().min(1)).min(1).max(BULK_FACT_IDS),
				status: factStatusSchema.optional(),
				group: factGroupSchema
					.nullable()
					.optional()
					.describe("Moves the facts to this group; null takes them out of any."),
			}),
		)
		.output(updatedOutput)
		.handler(({ context, input }) => careerService.updateFacts(context.user.id, input)),
	duplicates: protectedProcedure
		.route({
			method: "GET",
			path: "/career/facts/duplicates",
			tags: ["Career"],
			operationId: "listCareerFactDuplicates",
			summary: "Find duplicate career facts",
			description:
				"Exact duplicates (the same text, ignoring case, accents, punctuation and spacing) as sets with the fact to keep, and near duplicates (mostly the same words) as pairs with their similarity from 0 to 1. Only facts in use (switched on or off) count, and only within one scope: shared facts, or shared and one application's private facts.",
		})
		.input(z.object({}).optional())
		.output(
			z.object({
				exact: z.array(z.object({ keep: z.string(), copies: z.array(z.string()) })),
				near: z.array(
					z.object({
						factIds: z.array(z.string()),
						similarity: z.number(),
						contained: z
							.boolean()
							.describe("Matched because the longer fact holds nearly all of the shorter one's words."),
					}),
				),
				facts: z.array(
					z.object({
						id: z.string(),
						text: z.string(),
						applicationId: z.string().nullable(),
						company: z.string().nullable().describe("The application a private fact belongs to."),
						status: z.string(),
						group: z.string().nullable(),
					}),
				),
			}),
		)
		.handler(({ context }) => careerService.duplicates(context.user.id)),
	cleanDuplicates: protectedProcedure
		.route({
			method: "POST",
			path: "/career/facts/duplicates/clean",
			tags: ["Career"],
			operationId: "cleanCareerFactDuplicates",
			summary: "Remove application copies of shared facts",
			description:
				"Folds every word-for-word copy of a shared fact that sits in an application into the shared fact: its stories, saved items and overrides move over, the copy is archived, and the shared fact is included for that application if it wouldn't reach it otherwise. Copies among shared facts are left alone.",
		})
		.input(z.object({}).optional())
		.output(updatedOutput)
		.handler(({ context }) => careerService.cleanDuplicates(context.user.id)),
	mergeFact: protectedProcedure
		.route({
			method: "POST",
			path: "/career/facts/{id}/merge",
			tags: ["Career"],
			operationId: "mergeCareerFact",
			summary: "Merge a career fact into another",
			description:
				"Keeps the fact given as into and archives this one, which can be restored. This fact's stories, saved items and per-application overrides move to the one kept. If the one kept is private to an application and this one reached more applications, the one kept becomes shared, so no application loses it; it also takes this one's group if it has none. The one kept must not be archived.",
		})
		.input(id.extend({ into: z.string().min(1) }))
		.output(updatedOutput)
		.handler(({ context, input }) => careerService.mergeFact(context.user.id, input)),
	review: protectedProcedure
		.route({
			method: "GET",
			path: "/career/knowledge/review",
			tags: ["Career"],
			operationId: "getCareerKnowledgeReview",
			summary: "Get the last Knowledge review",
		})
		.input(z.object({}).optional())
		.output(knowledgeReviewSchema.nullable())
		.handler(({ context }) => knowledgeReview.get(context.user.id)),
	runReview: protectedProcedure
		.use(aiRequestRateLimit)
		.route({
			method: "POST",
			path: "/career/knowledge/review",
			tags: ["Career"],
			operationId: "runCareerKnowledgeReview",
			summary: "Review Knowledge with AI",
			description:
				"First removes application copies of shared facts, which needs no judgment. Then asks the default AI connection to flag facts that contradict each other, older figures a newer fact replaces, and claims with nothing to check them by, among the shared facts that reach the AI; private groups, switched-off and archived facts are never sent. Requests stay within the action budgets and time limit. Replaces the last review.",
		})
		.input(z.object({}).optional())
		.output(knowledgeReviewSchema)
		.handler(({ context, signal }) => knowledgeReview.run({ userId: context.user.id, ...(signal ? { signal } : {}) })),
	resolveFinding: protectedProcedure
		.route({
			method: "PATCH",
			path: "/career/knowledge/review/{id}",
			tags: ["Career"],
			operationId: "resolveCareerKnowledgeFinding",
			summary: "Mark a Knowledge review finding fixed or dismissed",
		})
		.input(id.extend({ resolved: z.enum(["fixed", "dismissed"]).nullable() }))
		.output(knowledgeReviewSchema)
		.handler(({ context, input }) => knowledgeReview.resolve(context.user.id, input)),
	factGroups: protectedProcedure
		.route({
			method: "GET",
			path: "/career/facts/groups",
			tags: ["Career"],
			operationId: "listCareerFactGroups",
			summary: "List career fact groups",
			description:
				"Every group that has facts or settings, and the facts in no group: how many are switched on and off, the size of the shared switched-on ones, and how each group was last switched. Groups are paths such as experience/acme; counts are per exact group, not including subgroups.",
		})
		.input(z.object({}).optional())
		.output(z.array(factGroupOutput))
		.handler(({ context }) => careerService.factGroups(context.user.id)),
	setFactGroupStatus: protectedProcedure
		.route({
			method: "POST",
			path: "/career/facts/groups/status",
			tags: ["Career"],
			operationId: "setCareerFactGroupStatus",
			summary: "Switch a career fact group on or off",
			description:
				"Switches every fact in the group on or off, and every group under it unless subgroups is false. Facts added to the group later start the same way. The group goes in the body because its path can contain slashes.",
		})
		.input(
			z.object({
				group: factGroupSchema,
				status: factSwitchSchema,
				subgroups: z.boolean().default(true).describe("Include every group under this one."),
			}),
		)
		.output(updatedOutput)
		.handler(({ context, input }) => careerService.setFactGroupStatus(context.user.id, input)),
	saveFactGroup: protectedProcedure
		.route({
			method: "PUT",
			path: "/career/facts/groups",
			tags: ["Career"],
			operationId: "saveCareerFactGroup",
			summary: "Make a career fact group private, or set how its new facts start",
			description:
				"private: a private group's facts, subgroups included, never reach the AI provider, whatever their own switches say, unless an application includes the group (see PUT /career/overrides). status: how facts added to the group later start, without switching any fact it already holds; subgroups with their own setting keep it. Give either or both.",
		})
		.input(
			z
				.object({
					group: factGroupSchema,
					private: z.boolean().optional(),
					status: factSwitchSchema
						.optional()
						.describe("How facts added to the group later start. Facts already in it don't change."),
				})
				.refine((input) => input.private !== undefined || input.status !== undefined, {
					message: "Give private, status or both.",
				}),
		)
		.output(z.object({ group: z.string(), private: z.boolean(), status: factSwitchSchema.nullable() }))
		.handler(({ context, input }) => careerService.saveFactGroup(context.user.id, input)),
	overrides: protectedProcedure
		.route({
			method: "GET",
			path: "/career/overrides",
			tags: ["Career"],
			operationId: "listCareerFactOverrides",
			summary: "List an application's Knowledge overrides",
			description: "The groups and facts this application includes or excludes on top of the global switches.",
		})
		.input(applicationInput)
		.output(z.array(careerFactOverrideSchema))
		.handler(({ context, input }) => careerService.overrides(context.user.id, input.applicationId)),
	saveOverride: protectedProcedure
		.route({
			method: "PUT",
			path: "/career/overrides",
			tags: ["Career"],
			operationId: "saveCareerFactOverride",
			summary: "Include or exclude Knowledge for one application",
			description:
				"Includes a group (with its subgroups) or a fact for one application, even if it's switched off or private, or excludes one it would otherwise get. Nothing is copied. Give a group or a fact id, not both; a new choice for the same target replaces the old one. An override for a fact wins over one for its group.",
		})
		.input(
			applicationInput.extend({
				group: factGroupSchema.optional(),
				factId: z.string().min(1).optional(),
				mode: overrideModeSchema,
			}),
		)
		.output(careerFactOverrideSchema)
		.handler(({ context, input }) => careerService.saveOverride(context.user.id, input)),
	deleteOverride: protectedProcedure
		.route({
			method: "DELETE",
			path: "/career/overrides/{id}",
			tags: ["Career"],
			operationId: "deleteCareerFactOverride",
			summary: "Remove a Knowledge override",
		})
		.input(id)
		.output(z.void())
		.handler(({ context, input }) => careerService.deleteOverride(context.user.id, input.id)),
	correctFact: protectedProcedure
		.route({
			method: "POST",
			path: "/career/facts/{id}/corrections",
			tags: ["Career"],
			operationId: "correctCareerFact",
			summary: "Atomically correct a fact's text, type or scope",
			description:
				"Requires the reviewed text, category and scope. Rejects changed or forgotten facts and unavailable application scopes without saving any correction.",
		})
		.input(careerFactCorrectionSchema)
		.output(z.void())
		.handler(async ({ context, input }) => {
			await careerService.updateFact(context.user.id, input);
		}),
	forgetFact: protectedProcedure
		.route({
			method: "DELETE",
			path: "/career/facts/{id}",
			tags: ["Career"],
			operationId: "forgetCareerFact",
			summary: "Forget a career fact",
		})
		.input(id)
		.output(z.void())
		.handler(({ context, input }) => careerService.forgetFact(context.user.id, input.id)),
	stories: protectedProcedure
		.route({
			method: "GET",
			path: "/career/stories",
			tags: ["Career"],
			operationId: "listCareerStories",
			summary: "List career stories",
		})
		.input(careerScopeSchema)
		.output(z.array(careerStorySchema))
		.handler(({ context, input }) => careerService.stories({ userId: context.user.id, ...input })),
	saveStory: protectedProcedure
		.route({
			method: "POST",
			path: "/career/stories",
			tags: ["Career"],
			operationId: "saveCareerStory",
			summary: "Save a career story",
			description:
				"Creates a story, or changes the one whose id you send. Title, situation, task and action are always required. With an id, any other part you leave out keeps its value, the application included; an empty text or list clears it, and applicationId null shares the story with every application. A new story without an applicationId is shared.",
		})
		.input(careerStorySaveSchema)
		.output(careerStorySchema)
		.handler(({ context, input: { id, ...input } }) => careerService.saveStory(context.user.id, input, id)),
	deleteStory: protectedProcedure
		.route({
			method: "DELETE",
			path: "/career/stories/{id}",
			tags: ["Career"],
			operationId: "deleteCareerStory",
			summary: "Delete a career story",
		})
		.input(id)
		.output(z.void())
		.handler(({ context, input }) => careerService.deleteStory(context.user.id, input.id)),
	savedItems: protectedProcedure
		.route({
			method: "GET",
			path: "/career/saved",
			tags: ["Career"],
			operationId: "listCareerSavedItems",
			summary: "List saved career work",
			description:
				"Lists all saved work by default, or one application. Use scope=shared without an applicationId for standalone practice attempts.",
		})
		.input(
			z
				.object({
					applicationId: z.string().min(1).optional(),
					scope: z.enum(["all", "shared"]).optional(),
					kind: z
						.enum([
							"fit",
							"briefing",
							"interview-review",
							"practice",
							"debrief",
							"answers",
							"reply",
							"outreach",
							"offer",
						])
						.optional(),
				})
				.refine((input) => input.scope !== "shared" || !input.applicationId, {
					message: "Shared work has no application.",
					path: ["applicationId"],
				}),
		)
		.output(z.array(savedItemOutput))
		.handler(({ context, input }) =>
			careerService.savedItems({
				userId: context.user.id,
				...input,
				...(input.scope === "shared" ? { applicationId: null } : {}),
			}),
		),
	startInterviewReview: protectedProcedure
		.use(aiRequestRateLimit)
		.route({
			method: "POST",
			path: "/applications/{applicationId}/interview-review",
			tags: ["Career"],
			operationId: "startInterviewReview",
			summary: "Review the sent resume before an interview",
			description:
				"Starts a run that reviews the resume saved when this application was sent, or the one in `resumeId`. Sends the resume and the posting to every AI connection that reviews your builds, then sends Knowledge, the targeting notes and the reviews to the writer, and saves what changed since the resume was sent, the gaps and the talking points. It can wait hours on a provider limit. Returns the run: follow it with getRun, then read the result with listCareerSavedItems and kind=interview-review. Refused while a review of this application is active.",
		})
		.input(
			applicationInput.extend({
				interviewId: z
					.string()
					.min(1)
					.optional()
					.describe("The interview to prepare for; the next upcoming one by default."),
				resumeId: z
					.string()
					.min(1)
					.optional()
					.describe("One of your resumes to review instead of the one saved when the application was sent."),
				locale: localeSchema.default("en-US").describe("The language to write the review in."),
			}),
		)
		.output(runsDto.forApplication.output.element)
		.handler(({ context, input }) => startInterviewReview({ userId: context.user.id, ...input })),
	createOffer: protectedProcedure
		.route({
			method: "POST",
			path: "/career/offers",
			tags: ["Career"],
			operationId: "createCareerOffer",
			summary: "Save manually entered offer terms",
		})
		.input(careerOfferInputSchema)
		.output(savedItemSchema.nullable())
		.handler(({ context, input }) => careerService.createOffer(context.user.id, input)),
	updateOffer: protectedProcedure
		.route({
			method: "PATCH",
			path: "/career/offers/{id}",
			tags: ["Career"],
			operationId: "updateCareerOffer",
			summary: "Correct saved offer terms",
			description:
				"Corrects saved terms, or saves a new version when newVersion is true. `terms` replaces all of them: send them whole, since terms left out go back to their defaults. `expected` is the copy being corrected; concurrent changes conflict. Supply the same newId and payload when retrying a new version after a lost response; a deleted version cannot be recreated by retrying.",
		})
		.input(
			id.extend({
				terms: offerTermsSchema,
				expected: offerTermsSchema,
				newVersion: z.boolean().optional(),
				newId: z.uuid().optional(),
			}),
		)
		.output(savedItemSchema)
		.handler(({ context, input }) =>
			careerService.updateOffer(context.user.id, input.id, input.terms, input.expected, input.newVersion, input.newId),
		),
	deleteSavedItem: protectedProcedure
		.route({
			method: "DELETE",
			path: "/career/saved/{id}",
			tags: ["Career"],
			operationId: "deleteCareerSavedItem",
			summary: "Delete saved career work",
		})
		.input(id)
		.output(z.void())
		.handler(({ context, input }) => careerService.deleteSavedItem(context.user.id, input.id)),
	generate: protectedProcedure
		.use(aiRequestRateLimit)
		.route({
			method: "POST",
			path: "/career/generate",
			tags: ["Career"],
			operationId: "generateCareerWork",
			summary: "Generate AI work for an application",
			description:
				"Asks the default AI connection for one structured piece of work for an application (fit check, briefing, practice feedback, debrief review, employer message, answer draft, message to a contact). Everything but answer drafts is saved. Practice with a shared story may use a null applicationId; other tasks require an application.",
		})
		.input(
			applicationInput
				.extend({
					applicationId: z.string().min(1).nullable(),
					locale: taskLocale,
					task: generateTaskSchema,
				})
				.refine(
					(input) =>
						input.applicationId !== null ||
						(input.task.task === "practice" && Boolean(input.task.storyId) && !input.task.interviewId),
					{ message: "Choose an application, or a shared story to practice.", path: ["applicationId"] },
				),
		)
		.output(
			z.object({
				item: savedItemSchema.nullable(),
				answer: z
					.object({
						text: z.string(),
						factIds: z.array(z.string()),
						note: z.string().nullable().default(null),
						aiOperationIds: aiOperationIdsSchema.optional(),
					})
					.nullable(),
			}),
		)
		.handler(({ context, input, signal }) => generateOnce(context.user.id, input, signal)),
	draftOutreach: protectedProcedure
		.use(aiRequestRateLimit)
		.route({
			method: "POST",
			path: "/applications/{applicationId}/outreach",
			tags: ["Career"],
			operationId: "draftOutreach",
			summary: "Draft a message to a contact about a job",
			description:
				"Asks the default AI connection for a short LinkedIn message to one Directory contact about this application, and an email when the contact has an email address, and saves both. Nothing is sent: the user sends it themselves, then markOutreachSent records it. The contact must work at the application's company or be linked to the application. The AI reads the contact's name, position, connected date, last contacted date and how the user knows them, never their addresses, phone numbers, notes or tags. Someone without a connected date gets a text short enough for a LinkedIn invitation. Asking for a referral is refused once the job is applied to, and any draft once it's closed.",
		})
		.input(applicationInput.extend({ ...outreachTaskSchema.omit({ task: true }).shape, locale: taskLocale }))
		.output(savedOutreachSchema)
		.handler(async ({ context, input: { applicationId, locale, ...task }, signal }) => {
			const { item } = await generateOnce(
				context.user.id,
				{ applicationId, locale, task: { task: "outreach", ...task } },
				signal,
			);
			if (item?.data.kind !== "outreach") throw new ORPCError("INTERNAL_SERVER_ERROR");
			return { ...item, data: item.data };
		}),
	markOutreachSent: protectedProcedure
		.route({
			method: "POST",
			path: "/career/saved/{id}/sent",
			tags: ["Career"],
			operationId: "markOutreachSent",
			summary: "Record that a message to a contact was sent",
			description:
				"Records a message the user already sent themselves; nothing is sent by this call. Saves the final text on the draft, adds a note to the application's and the contact's timelines and sets the contact's last contacted date. followUpAt sets the application's follow-up reminder and replaces the one it has; without it, that one stays. The application's no-reply count isn't restarted. A draft already marked as sent is returned unchanged.",
		})
		.input(
			id
				.extend({
					channel: outreachChannelSchema.describe("Where the user sent it."),
					text: outreachSentTextSchema.describe("The message as sent."),
					followUpAt: z
						.date()
						.optional()
						.describe(
							"When to remind the user. A day alone (midnight UTC) reminds at 09:00 in the account's timezone.",
						),
					followUpNote: outreachFollowUpNoteSchema.optional().describe("What to do then. Needs followUpAt."),
				})
				.refine((input) => !input.followUpNote || input.followUpAt !== undefined, {
					message: "Choose a follow-up date for this note.",
					path: ["followUpAt"],
				}),
		)
		.output(savedOutreachSchema)
		.handler(({ context, input: { id, ...input } }) => careerService.markOutreachSent(context.user.id, id, input)),
	applyReply: protectedProcedure
		.route({
			method: "POST",
			path: "/career/saved/{id}/apply",
			tags: ["Career"],
			operationId: "applyCareerReply",
			summary: "Apply suggested changes from a message",
		})
		.input(
			id.extend({
				changes: z.array(z.number().int().min(0)).max(4),
				/** Present when the user confirmed "Mark as applied" inline, so the receipt and stage move commit together. */
				submission: z
					.object({
						answers: careerWorkspaceSchema.shape.answers,
						expectedAnswers: careerWorkspaceSchema.shape.answers,
						expectedDocuments: z.object({
							resumeId: z.string().nullable(),
							coverLetterId: z.string().nullable(),
						}),
					})
					.optional(),
			}),
		)
		.output(
			z.object({
				stages: savedStagesSchema.describe(
					"The stage this call saved, with its stage-write ID. Empty on repeats or when no stage changed.",
				),
			}),
		)
		.handler(({ context, input }) =>
			careerService.applyReply(context.user.id, input.id, input.changes, input.submission),
		),
	fitEvidence: protectedProcedure
		.route({
			method: "GET",
			path: "/career/fit-evidence/{applicationId}",
			tags: ["Career"],
			operationId: "getCareerFitEvidence",
			summary: "Check whether Fit has usable evidence",
		})
		.input(applicationInput)
		.output(z.object({ usable: z.boolean() }))
		.handler(async ({ context, input }) => ({
			usable: hasFitEvidence(await careerService.context({ userId: context.user.id, ...input })),
		})),

	undoReply: protectedProcedure
		.route({
			method: "POST",
			path: "/career/saved/{id}/undo",
			tags: ["Career"],
			operationId: "undoCareerReply",
			summary: "Undo changes applied from a message",
			description:
				"Restores the application fields the changes set and removes the offer they saved, while nothing has changed them since. Sent document versions stay recorded.",
		})
		.input(id)
		.output(z.object({ stages: savedStagesSchema }))
		.handler(({ context, input }) => careerService.undoReply(context.user.id, input.id)),
	workspace: protectedProcedure
		.route({
			method: "GET",
			path: "/career/workspace/{applicationId}",
			tags: ["Career"],
			operationId: "getCareerWorkspace",
			summary: "Get an application workspace",
		})
		.input(applicationInput)
		.output(careerWorkspaceSchema)
		.handler(({ context, input }) => careerService.workspace(context.user.id, input.applicationId)),
	saveWorkspace: protectedProcedure
		.route({
			method: "PATCH",
			path: "/career/workspace/{applicationId}",
			tags: ["Career"],
			operationId: "saveCareerWorkspace",
			summary: "Save an application workspace",
		})
		.input(
			applicationInput
				.extend(careerWorkspaceSchema.omit({ submissionReview: true }).partial().shape)
				.extend({ expected: careerWorkspaceSchema.omit({ submissionReview: true }).partial() }),
		)
		.output(careerWorkspaceSchema)
		.handler(({ context, input: { applicationId, expected, ...patch } }) =>
			careerService.saveWorkspace(context.user.id, applicationId, patch, expected),
		),
	deleteWorkspaceAnswer: protectedProcedure
		.route({
			method: "DELETE",
			path: "/career/workspace/{applicationId}/answers/{id}",
			tags: ["Career"],
			operationId: "deleteCareerWorkspaceAnswer",
			summary: "Remove one unchanged workspace answer",
			description:
				"Removes only the answer matching the supplied previous value. Other answers, workspace fields and submitted history remain unchanged. Repeating an already completed removal is safe.",
		})
		.input(
			applicationInput.extend({ id: z.string().min(1).max(64), expected: careerWorkspaceSchema.shape.answers.element }),
		)
		.output(careerWorkspaceSchema)
		.handler(({ context, input }) =>
			careerService.deleteWorkspaceAnswer(context.user.id, input.applicationId, input.id, input.expected),
		),
	submitApplication: protectedProcedure
		.route({
			method: "POST",
			path: "/career/workspace/{applicationId}/submit",
			tags: ["Career"],
			operationId: "submitCareerApplication",
			summary: "Mark an application as submitted",
		})
		.input(
			applicationInput.extend({
				answers: careerWorkspaceSchema.shape.answers,
				expectedAnswers: careerWorkspaceSchema.shape.answers,
				expectedDocuments: z
					.object({ resumeId: z.string().nullable(), coverLetterId: z.string().nullable() })
					.optional(),
			}),
		)
		.output(
			z.object({
				stages: savedStagesSchema.describe(
					"The stage this call saved on submission, with its stage-write ID. Empty on accepted retries.",
				),
			}),
		)
		.handler(({ context, input }) =>
			careerService.submitApplication(
				context.user.id,
				input.applicationId,
				input.answers,
				input.expectedAnswers,
				input.expectedDocuments,
			),
		),
	snapshotAnswers: protectedProcedure
		.route({
			method: "POST",
			path: "/career/workspace/{applicationId}/answers",
			tags: ["Career"],
			operationId: "snapshotCareerAnswers",
			summary: "Save the answers sent with an application",
			description:
				"Saves unchanged pre-submission answers as sent. Rejects later workspace edits; use submitCareerApplication to record answers and submission atomically.",
		})
		.input(applicationInput)
		.output(z.void())
		.handler(({ context, input }) => careerService.snapshotAnswers(context.user.id, input.applicationId)),
};
