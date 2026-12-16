import type { RouterOutput } from "@/libs/orpc/client";
import { dayKey, daysBetween } from "@reactive-resume/schema/applications/recorded-day";
import { formatInZone } from "@/features/career/shared";
import { formatRelativeTime } from "@/libs/locale";

export type DocumentSummary = RouterOutput["documents"]["list"][number];
export type DocumentTypeFilter = "all" | "resume" | "letter";
export type DocumentSort = "edited" | "name" | "created";

/**
 * Where a copy for a job starts by default: the most recently edited resume that isn't already a job's copy (the base
 * every copy should come from), or the most recent one when every resume is a job copy.
 */
export function defaultCopySource<
	T extends Pick<DocumentSummary, "updatedAt" | "application"> & Partial<Pick<DocumentSummary, "editedAt">>,
>(resumes: readonly T[]): T | undefined {
	const recent = resumes.toSorted(
		(a, b) => new Date(b.editedAt ?? b.updatedAt).getTime() - new Date(a.editedAt ?? a.updatedAt).getTime(),
	);
	return recent.find((resume) => !resume.application) ?? recent[0];
}

export const documentKey = (document: Pick<DocumentSummary, "type" | "id">) => `${document.type}:${document.id}`;

/**
 * When a document was last edited, as the library says it: "16 minutes ago" today, then "yesterday", the weekday
 * for the few days before that ("Tuesday"), then the date ("2 Nov", with the year once it differs). Days are the
 * account's.
 */
export function formatEdited(editedAt: Date | string, locale: string, timeZone: string, now = Date.now()) {
	const date = new Date(editedAt);
	if (Number.isNaN(date.getTime())) return formatRelativeTime(date, locale);
	const days = daysBetween(date, new Date(now), timeZone);
	if (days <= 0) return formatRelativeTime(date, locale);
	if (days === 1) return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-1, "day");
	if (days < 5) return formatInZone(date, locale, timeZone, { weekday: "long" });
	const sameYear = dayKey(date, timeZone).slice(0, 4) === dayKey(new Date(now), timeZone).slice(0, 4);
	return formatInZone(date, locale, timeZone, {
		day: "numeric",
		month: "short",
		year: sameYear ? undefined : "numeric",
	});
}
