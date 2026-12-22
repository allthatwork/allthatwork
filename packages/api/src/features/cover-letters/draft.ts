import type { CoverLetterDraftChunk, CoverLetterDraftInput } from "../../dto/cover-letter";
import { ORPCError } from "@orpc/client";
import { streamText } from "ai";
import { letterDraftSystemPrompt } from "@reactive-resume/ai/prompts";
import { aiModelForTask } from "@reactive-resume/ai/task-models";
import { initialCoverLetterLocale } from "@reactive-resume/resume/cover-letter";
import { buildMarkdown } from "@reactive-resume/resume/markdown";
import { secondsToMs } from "@reactive-resume/utils/time";
import { aiProvidersService } from "../ai-providers/service";
import { dataBlock } from "../ai/data-block";
import { fixWording } from "../ai/fix-wording";
import { isTimeLimit, requestTimeoutError, sdkCallSettings } from "../ai/request-limits";
import { getModel } from "../ai/service";
import { createAiUsage } from "../ai/usage";
import { applicationService, assertApplicationVersion } from "../applications/service";
import { careerService } from "../career/service";
import { assertDocumentVersion } from "../documents/ownership";
import { resumeService } from "../resume/service";
import { coverLetterService } from "./service";

type Variant = CoverLetterDraftInput["variant"];

type DraftLetterInput = (
	| CoverLetterDraftInput
	| {
			application: Awaited<ReturnType<typeof applicationService.getById>>;
			resume: Awaited<ReturnType<typeof resumeService.getById>> | null;
			variant: "draft";
			previous?: undefined;
			includeProvenance?: boolean;
			includeRewrite?: boolean;
	  }
) & { userId: string; signal?: AbortSignal | undefined };

const REQUESTS: Record<Variant, string> = {
	draft: "Write the body of the letter.",
	shorter: "Shorter: revise the previous draft.",
	personal: "More personal: revise the previous draft.",
};

type PromptInput = {
	variant: Variant;
	locale: string;
	job?: string | undefined;
	posting?: string | undefined;
	resume?: string | undefined;
	previous?: string | undefined;
};

/** The request, the letter's language, the job, the posting, the resume and, for a revision, the draft. */
function buildLetterDraftPrompt(input: PromptInput): string {
	const previous = input.variant === "draft" ? undefined : input.previous?.trim();
	return [
		previous ? REQUESTS[input.variant] : REQUESTS.draft,
		`## The letter's language\n\nWrite in ${input.locale}. The greeting, sign-off and date on the page are written in it too.`,
		input.job && `## The job\n\n${input.job}`,
		input.posting && `## The posting\n\n${dataBlock("POSTING", input.posting)}`,
		input.resume && `## The resume\n\n${dataBlock("RESUME", input.resume)}`,
		previous && `## The previous draft\n\n${dataBlock("DRAFT", previous)}`,
	]
		.filter(Boolean)
		.join("\n\n");
}

/**
 * Streams a draft of the letter's body from its resume and its application's posting. Nothing is saved: the client
 * shows the draft until it's kept or discarded, so a failure leaves the letter as it was. With `includeRewrite`, the
 * finished draft is checked for stock phrases, and when that changed it the last event holds the whole new body. It all
 * runs within "Time limit for other AI requests".
 */
export async function draftLetterBody(input: DraftLetterInput): Promise<AsyncGenerator<CoverLetterDraftChunk>> {
	const { userId } = input;
	const letter = "id" in input ? await coverLetterService.getById({ id: input.id, userId }) : null;
	const [resume, application] =
		"application" in input
			? [input.resume, input.application]
			: await Promise.all([
					letter?.sourceResumeId
						? resumeService.getById({ id: letter.sourceResumeId, userId }).catch(() => null)
						: null,
					letter?.sourceApplicationId
						? applicationService.getById({ id: letter.sourceApplicationId, userId }).catch(() => null)
						: null,
				]);
	if (!resume && !application) {
		throw new ORPCError("BAD_REQUEST", { message: "Link the letter to a resume or an application first." });
	}

	const [provider, limits] = await Promise.all([
		aiProvidersService.getDefaultRunnable({ userId }),
		careerService.aiLimits(userId),
	]);
	if (!provider) {
		throw new ORPCError("BAD_REQUEST", { message: "No AI provider is set up. Add one in Settings to draft letters." });
	}

	const posting =
		application?.jobDescription?.trim() ||
		(application?.requirements.length ? application.requirements.map((item) => `- ${item}`).join("\n") : undefined);
	const usage = createAiUsage(userId, "draft-letter", provider, async (tx) => {
		if (letter) await assertDocumentVersion(tx, userId, { kind: "letter", ...letter });
		if (resume) await assertDocumentVersion(tx, userId, { kind: "resume", ...resume });
		if (application) await assertApplicationVersion(tx, userId, application);
	});
	const model = getModel({
		usage,
		provider: provider.provider,
		model: aiModelForTask(provider, "capable"),
		apiKey: provider.apiKey,
		...(provider.baseURL ? { baseURL: provider.baseURL } : {}),
		reasoning: provider.reasoning,
		contextTokens: provider.contextTokens,
	});
	const prompt = buildLetterDraftPrompt({
		variant: input.variant,
		locale:
			letter?.style.metadata.page.locale ??
			initialCoverLetterLocale(application?.postingSource?.language, resume?.data.metadata.page.locale),
		job: application ? `${application.role} at ${application.company}` : undefined,
		posting,
		resume: resume ? buildMarkdown(resume.data) : undefined,
		previous: input.previous,
	});
	await aiProvidersService.authorize({ userId, id: provider.id }, async (tx) => {
		if (letter) await assertDocumentVersion(tx, userId, { kind: "letter", ...letter });
		if (resume) await assertDocumentVersion(tx, userId, { kind: "resume", ...resume });
		if (application) await assertApplicationVersion(tx, userId, application);
	});
	input.signal?.throwIfAborted();
	const timeout = AbortSignal.timeout(secondsToMs(limits.requestTimeoutSeconds));
	const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
	const timedOut = () => timeout.aborted && !input.signal?.aborted;
	const result = streamText({
		model,
		prompt,
		system: letterDraftSystemPrompt,
		...sdkCallSettings({ signal, maxRetries: limits.modelRetries }),
	});

	// The client names the provider in "Drafting stopped: … didn't respond".
	const unreachable = (cause?: unknown) =>
		new ORPCError("BAD_GATEWAY", {
			message: "Couldn't reach the AI provider. Check its settings and try again.",
			data: { provider: provider.label },
			cause,
		});

	// A draft cut by a time limit, this request's or the caller's own, isn't the whole letter.
	const throwIfCut = () => {
		if (timedOut()) throw requestTimeoutError(limits.requestTimeoutSeconds);
		if (input.signal && isTimeLimit(input.signal)) throw input.signal.reason;
	};

	// Resolve and authorize inside the request scope; oRPC iterates the result after that scope has ended.
	return (async function* () {
		let text = "";
		try {
			if (input.includeProvenance) yield { aiOperationId: usage.operationId };
			for await (const part of result.stream) {
				if (part.type === "text-delta") {
					text += part.text;
					yield part.text;
				} else if (part.type === "error")
					throw timedOut() ? requestTimeoutError(limits.requestTimeoutSeconds) : unreachable(part.error);
			}
			// A stream cut by a time limit can end without an error part.
			throwIfCut();
			if (!input.includeRewrite || input.signal?.aborted) return;
			const rewrite = await fixWording({ text, application, model, userId, signal });
			if (rewrite !== text) yield { rewrite };
		} catch (error) {
			throwIfCut();
			if (input.signal?.aborted) return;
			throw error instanceof ORPCError ? error : unreachable(error);
		}
	})();
}

/** A letter's draft read to its end: its text, or the rewrite that replaced it, and the operations that wrote it. */
export async function collectLetterDraft(draft: AsyncIterable<CoverLetterDraftChunk>) {
	let text = "";
	const aiOperationIds: string[] = [];
	for await (const part of draft) {
		if (typeof part === "string") text += part;
		else if ("rewrite" in part) text = part.rewrite;
		else aiOperationIds.push(part.aiOperationId);
	}
	return { text: text.trim(), aiOperationIds };
}
