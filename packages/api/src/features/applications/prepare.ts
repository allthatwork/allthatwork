import { ORPCError } from "@orpc/client";
import z from "zod";
import { applicationReviewSchema } from "@reactive-resume/ai/application-review";
import { askUserQuestionInputSchema, proposeEditsOutputSchema } from "@reactive-resume/ai/tools/agent-tool-contracts";
import { aiOperationIds } from "@reactive-resume/schema/ai-usage";
import { budgetErrorIn } from "../ai/budget";
import { actionDeadline } from "../ai/request-limits";
import { generateCareer } from "../career/generate";
import { careerService } from "../career/service";
import { collectLetterDraft, draftLetterBody } from "../cover-letters/draft";
import { coverLetterService } from "../cover-letters/service";
import { resumeService } from "../resume/service";
import { reviewApplicationResume } from "./resume-review";
import { applicationService } from "./service";

export const prepareInput = z.object({
	id: z.string(),
	questions: z.array(z.string().trim().min(1).max(2000)).max(5),
});
export const prepareOutput = applicationReviewSchema;

/** One consented operation, existing draft owners; no employer write and no document content mutation. */
export async function prepareApplication(
	input: z.infer<typeof prepareInput> & { userId: string; locale: string; signal?: AbortSignal | undefined },
) {
	const signal = actionDeadline(await careerService.aiLimits(input.userId), input.signal);
	const tailoring = await reviewApplicationResume({ userId: input.userId, id: input.id, signal });
	const [application, resume] = await Promise.all([
		applicationService.getById({ id: input.id, userId: input.userId }),
		resumeService.getById({ id: tailoring.resumeId, userId: input.userId }),
	]);
	const sets = (tailoring.conversation?.messages ?? []).flatMap((message) =>
		message.parts.flatMap((part) => {
			if (part.type !== "tool-propose_edits" || !("state" in part) || part.state !== "output-available") return [];
			const parsed = proposeEditsOutputSchema.safeParse("output" in part ? part.output : undefined);
			return parsed.success
				? [
						{
							...parsed.data,
							messageId: message.id,
							toolCallId: "toolCallId" in part && typeof part.toolCallId === "string" ? part.toolCallId : "",
							aiOperationIds: aiOperationIds(message.metadata),
						},
					]
				: [];
		}),
	);
	const failed: string[] = tailoring.generationStatus === "interrupted" ? ["tailoring"] : [];
	let budget: z.infer<typeof prepareOutput>["budget"] = null;
	const fail = (draft: string, error: unknown) => {
		signal.throwIfAborted();
		failed.push(draft);
		budget ??= budgetErrorIn(error)?.data ?? null;
		return null;
	};
	let selectedLetter = application.coverLetterId
		? await coverLetterService.getById({ id: application.coverLetterId, userId: input.userId })
		: null;
	// A selectedLetter linked to a different source keeps its original context; prepare an empty job-specific draft instead.
	if (
		!selectedLetter ||
		selectedLetter.sourceResumeId !== resume.id ||
		selectedLetter.sourceApplicationId !== application.id
	)
		selectedLetter = await coverLetterService.create({
			userId: input.userId,
			name: `${application.company} — ${application.role}`.slice(0, 100),
			content: "",
			applicationId: application.id,
			resumeId: resume.id,
		});
	const draftLetter = selectedLetter;
	const letterResult = async () => {
		const stream = await draftLetterBody({
			userId: input.userId,
			id: draftLetter.id,
			variant: "draft",
			includeProvenance: true,
			includeRewrite: true,
			signal,
		});
		const drafted = await collectLetterDraft(stream);
		// A draft the time limit cut has thrown by now, so a limit reached since then keeps it.
		input.signal?.throwIfAborted();
		return { document: draftLetter, ...drafted };
	};
	const [letter, answers] = await Promise.all([
		letterResult().catch((error: unknown) => fail("letter", error)),
		Promise.all(
			input.questions.map(async (question, index) => {
				try {
					const result = await generateCareer({
						userId: input.userId,
						applicationId: input.id,
						locale: input.locale,
						task: { task: "answer", question, answer: "" },
						signal,
					});
					if (!result.answer) throw new ORPCError("BAD_GATEWAY");
					return {
						question,
						answer: {
							answer: result.answer.text,
							factIds: result.answer.factIds,
							aiOperationIds: result.answer.aiOperationIds,
						},
						note: result.answer.note,
					};
				} catch (error) {
					return fail(`question:${index + 1}`, error);
				}
			}),
		),
	]);
	input.signal?.throwIfAborted();
	return {
		threadId: tailoring.conversation?.thread.id ?? null,
		assistantText: (tailoring.conversation?.messages ?? [])
			.filter((message) => message.role === "assistant")
			.flatMap((message) =>
				message.parts.flatMap((part) => {
					if (part.type === "text") return [part.text];
					if (part.type !== "tool-ask_user_question") return [];
					const question = askUserQuestionInputSchema.safeParse("input" in part ? part.input : undefined);
					return question.success ? [question.data.question] : [];
				}),
			)
			.join("\n\n"),
		generationStatus: tailoring.generationStatus,
		resume,
		sets,
		letter,
		answers: answers.filter((answer) => answer !== null),
		failed,
		budget,
	};
}
