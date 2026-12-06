import { eq } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import { careerProfile } from "@reactive-resume/db/schema";
import { aiLimitsSchema } from "@reactive-resume/schema/career";
import { secondsToMs } from "@reactive-resume/utils/time";

export async function webLimits(userId: string) {
	const [row] = await db
		.select({ aiLimits: careerProfile.aiLimits })
		.from(careerProfile)
		.where(eq(careerProfile.userId, userId));
	const limits = aiLimitsSchema.parse(row?.aiLimits ?? {});
	return {
		timeoutMs: secondsToMs(limits.webCallTimeoutSeconds),
		pageChars: limits.webPageChars,
		searchResults: limits.webSearchResults,
	};
}
