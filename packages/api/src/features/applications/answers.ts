import type { DbOrTx } from "@reactive-resume/db/client";
import { createHash } from "node:crypto";
import { and, eq, inArray, notLike, sql } from "drizzle-orm";
import * as schema from "@reactive-resume/db/schema";
import { careerWorkspaceSchema, EMPTY_WORKSPACE } from "@reactive-resume/schema/career";

/** Source keys of the content-free history rows a re-added forgotten fact leaves behind (career service). */
export const retiredFactKey = "readded:";

/**
 * The account's own facts among those workspace answers cite. Answers are a draft the client saves, so a saved item
 * records only facts that belong to the account (a deleted or foreign id is dropped).
 */
export async function ownedFactIds(reader: DbOrTx, userId: string, answers: { factIds: string[] }[]) {
	const ids = [...new Set(answers.flatMap((answer) => answer.factIds))];
	if (!ids.length) return [];
	const rows = await reader
		.select({ id: schema.careerFact.id })
		.from(schema.careerFact)
		.where(
			and(
				eq(schema.careerFact.userId, userId),
				inArray(schema.careerFact.id, ids),
				notLike(schema.careerFact.sourceKey, `${retiredFactKey}%`),
			),
		);
	const owned = new Set(rows.map((row) => row.id));
	return ids.filter((id) => owned.has(id));
}

/**
 * Copies the workspace's written answers into Saved as an "Application answers" item: what was sent with it. Skips
 * when none are written or when the application already has one. Callers hold the application row in the same
 * transaction and decide when it was sent; call it after `recordSentResume`, so the submission review it records
 * links to these answers.
 */
export async function snapshotSentAnswers(
	client: DbOrTx,
	userId: string,
	applicationId: string,
	{ linkReview = true }: { linkReview?: boolean } = {},
): Promise<void> {
	const [existing] = await client
		.select({ id: schema.careerArtifact.id })
		.from(schema.careerArtifact)
		.where(
			and(
				eq(schema.careerArtifact.applicationId, applicationId),
				eq(schema.careerArtifact.userId, userId),
				sql`${schema.careerArtifact.data}->>'kind' = 'answers'`,
			),
		);
	if (existing) return;
	const [workspace] = await client
		.select({ data: schema.careerWorkspace.data, submissionReview: schema.careerWorkspace.submissionReview })
		.from(schema.careerWorkspace)
		.where(and(eq(schema.careerWorkspace.applicationId, applicationId), eq(schema.careerWorkspace.userId, userId)));
	const answers = careerWorkspaceSchema
		.parse({ ...EMPTY_WORKSPACE, ...workspace?.data })
		.answers.filter((answer) => answer.answer.trim());
	if (!answers.length) return;
	const [snapshot] = await client
		.insert(schema.careerArtifact)
		.values({
			userId,
			applicationId,
			interviewId: null,
			title: "Application answers",
			data: { kind: "answers", answers },
			evidence: { factIds: await ownedFactIds(client, userId, answers), storyIds: [] },
			inputVersion: createHash("sha256").update(JSON.stringify(answers)).digest("hex"),
		})
		.returning({ id: schema.careerArtifact.id });
	// The submission review recorded for this send points at these answers, as an explicit submission's does.
	if (linkReview && snapshot && workspace?.submissionReview && !workspace.submissionReview.answerVersionId)
		await client
			.update(schema.careerWorkspace)
			.set({
				submissionReview: { ...workspace.submissionReview, answerVersionId: snapshot.id },
				updatedAt: sql`${schema.careerWorkspace.updatedAt}`,
			})
			.where(and(eq(schema.careerWorkspace.applicationId, applicationId), eq(schema.careerWorkspace.userId, userId)));
}
