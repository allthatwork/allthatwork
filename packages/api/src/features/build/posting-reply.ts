import type { DbOrTx } from "@reactive-resume/db/client";
import { ORPCError } from "@orpc/client";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { application } from "@reactive-resume/db/schema";
import { activeApplications } from "../applications/access";
import { MAX_POSTING_CHARS, MIN_POSTING_CHARS } from "../applications/limits";
import { isPostingLink, postingClosed } from "../applications/posting";
import { assertPublicPageUrl } from "../web-access/builtin";

// Accept one public link or a paste. A malformed link must not turn into the description sent to the writer.
const posting = z
	.string()
	.trim()
	.min(1)
	.max(MAX_POSTING_CHARS)
	.refine((value) => {
		if (value.includes("\0")) return false;
		if (!isPostingLink(value))
			return (
				value.length >= MIN_POSTING_CHARS &&
				/\s/u.test(value) &&
				!/^(?:https?\s*:|\S+:\/\/|www\.)/i.test(value) &&
				!postingClosed(null, value)
			);
		try {
			assertPublicPageUrl(value);
			return true;
		} catch {
			return false;
		}
	});

// Only the server can supply the card's link. If it changes before the worker reads the reply, ask again.
export const postingReply = z.strictObject({ value: posting, sourceUrl: z.string().nullable() });

export async function postingForSetup(tx: DbOrTx, userId: string, applicationId: string | null, input: unknown) {
	if (!applicationId) throw new ORPCError("NOT_FOUND");
	const [card] = await tx
		.select({ text: application.jobDescription, sourceUrl: application.sourceUrl })
		.from(application)
		.where(and(eq(application.id, applicationId), activeApplications(userId)))
		.for("no key update");
	if (!card) throw new ORPCError("NOT_FOUND");
	if (input === undefined && (card.text?.trim() || card.sourceUrl)) return null;
	const parsed = postingReply.safeParse({ value: input, sourceUrl: card.sourceUrl });
	if (!parsed.success)
		throw new ORPCError("BAD_REQUEST", { message: "Paste the full posting or a public HTTPS link to one open job." });
	if (card.text?.trim())
		throw new ORPCError("CONFLICT", { message: "A posting is already saved. Resume without input to use it." });
	return parsed.data;
}
