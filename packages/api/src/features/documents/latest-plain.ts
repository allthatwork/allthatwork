import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { isLive } from "./live";

/**
 * The most recently changed live resume that wasn't made for an application: what a build starts from and an AI search
 * reads jobs from when the resume rules name no base.
 */
export async function latestPlainResumeId(userId: string) {
	const { resume } = tables;
	const [latest] = await db
		.select({ id: resume.id })
		.from(resume)
		.where(and(eq(resume.userId, userId), isLive(resume), isNull(resume.applicationId)))
		.orderBy(desc(resume.updatedAt))
		.limit(1);
	return latest?.id;
}
