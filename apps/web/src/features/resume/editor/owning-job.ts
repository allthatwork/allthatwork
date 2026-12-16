type JobLinks = { id: string; resumeId: string | null; coverLetterId: string | null };

/** A document in an editor: a resume or a letter, by id. */
export type EditorDocument = { resumeId: string } | { coverLetterId: string };

/**
 * The job named by an editor's address (`applicationId`), when that job owns the document: its resume or its letter.
 * The back link returns only to it, and a link from one editor to another passes the job on only when it owns that
 * document too.
 */
export function owningJob<Job extends JobLinks>(
	jobs: readonly Job[] | undefined,
	applicationId: string | undefined,
	document: EditorDocument,
): Job | undefined {
	if (!applicationId) return undefined;
	return jobs?.find(
		(job) =>
			job.id === applicationId &&
			("resumeId" in document ? job.resumeId === document.resumeId : job.coverLetterId === document.coverLetterId),
	);
}
