import type { startInputSchema } from "./setup";
import type { DbOrTx } from "@reactive-resume/db/client";
import type z from "zod";
import { ORPCError } from "@orpc/client";
import { and, eq } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { upcomingApplicationEvents } from "@reactive-resume/schema/applications/upcoming";
import { activeApplications } from "../applications/access";
import { isLiveResume } from "../career/service";
import { lockUser } from "../documents/ownership";
import { builtInBuildsOn, hasUsableConnection } from "../runs/card-builds";
import { startRunIn } from "../runs/service";
import { INTERVIEW_PREP, NO_CONNECTION, NO_INTERVIEW, NO_POSTING, NO_SENT_RESUME } from "./procedure";

type Start = {
	userId: string;
	applicationId: string;
	/** The next upcoming interview when left out. */
	interviewId?: string | null | undefined;
	/** The sent resume when left out. */
	resumeId?: string | null | undefined;
	locale: string;
	/** Whether a schedule starts it. */
	scheduled?: boolean | undefined;
};

/** What is missing, as a code too: the web shows each one as its own empty state. */
const refuse = (reason: "no-resume" | "no-interview" | "no-posting" | "no-connection", message: string) =>
	new ORPCError("PRECONDITION_FAILED", { message, data: { reason } });

/** Starts the review in the caller's transaction, or refuses with what is missing. */
async function startReviewIn(
	tx: DbOrTx,
	{ userId, applicationId, interviewId, resumeId, locale, scheduled = false }: Start,
) {
	await lockUser(tx, userId);
	const [application] = await tx
		.select()
		.from(tables.application)
		.where(and(eq(tables.application.id, applicationId), activeApplications(userId)));
	if (!application) throw new ORPCError("NOT_FOUND");
	if (resumeId && !(await isLiveResume(tx, userId, resumeId)))
		throw new ORPCError("NOT_FOUND", { message: "This resume is no longer available. Pick another one." });
	if (!resumeId && !application.sentResumeVersionId) throw refuse("no-resume", NO_SENT_RESUME);

	if (interviewId && !application.activity.some((entry) => entry.type === "interview" && entry.id === interviewId))
		throw new ORPCError("NOT_FOUND", {
			message: "This interview is no longer part of this application. Choose another interview.",
		});
	const next = upcomingApplicationEvents([application], undefined, new Date(), "UTC").find(
		(event) => event.kind === "interview",
	);
	const chosen = interviewId ?? next?.interview.id;
	if (!chosen) throw refuse("no-interview", NO_INTERVIEW);
	if (!application.jobDescription?.trim()) throw refuse("no-posting", NO_POSTING);
	if (!(await hasUsableConnection(tx, userId))) throw refuse("no-connection", NO_CONNECTION);

	const input: z.infer<typeof startInputSchema> = {
		interviewId: chosen,
		resumeId: resumeId ?? null,
		locale,
		scheduled,
	};
	return startRunIn(tx, { userId, applicationId, procedure: INTERVIEW_PREP, input });
}

export const startInterviewReview = (input: Start) => db.transaction((tx) => startReviewIn(tx, input));

/**
 * The review a scheduled Prepare starts beside its plan. Only for an account with built-in builds on: that is where the
 * user agreed to send the resume to every reviewer, and a schedule approves a single connection. Anything missing, or a
 * review already on its way, starts nothing and says nothing.
 */
export async function startScheduledReview(tx: DbOrTx, input: Start) {
	if (!(await builtInBuildsOn(tx, input.userId))) return;
	try {
		await startReviewIn(tx, { ...input, scheduled: true });
	} catch (error) {
		// Every refusal is made before anything is written, so the caller's transaction goes on.
		if (!(error instanceof ORPCError)) throw error;
	}
}
