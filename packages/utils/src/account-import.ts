/** What an account import counts, by kind, in its result. */
export const accountImportKinds = [
	"files",
	"picture",
	"resumes",
	"letters",
	"resumeVersions",
	"letterVersions",
	"companies",
	"contacts",
	"employment",
	"contactNotes",
	"boards",
	"applications",
	"stages",
	"workspaces",
	"letterLinks",
	"resumeLinks",
	"views",
	"facts",
	"groups",
	"overrides",
	"stories",
	"artifacts",
	"opportunities",
	"schedules",
	"threads",
	"messages",
	"transcripts",
	"preferences",
	"aiLimits",
	"resumeRules",
	"profile",
	"applicationProfile",
] as const;
export type AccountImportKind = (typeof accountImportKinds)[number];

/** Gives an uploaded file's address from its storage path, or nothing when there's no such file. */
type AddressOf = (key: string) => string;

/**
 * Replaces an upload address: `/uploads/...`, `/api/uploads/...` or a full address with either path, on any host, since
 * an export may come from another server. Every other address stays as it is.
 */
export function replaceUploadAddress(address: string, addressOf: AddressOf): string {
	let path: string;
	try {
		path = new URL(address, "http://localhost").pathname;
	} catch {
		return address;
	}
	const key = /^\/(?:api\/)?(uploads\/.+)$/.exec(path)?.[1];
	return key ? addressOf(key) : address;
}

// In text and links, another site's own /uploads/ folder must not be taken for the app's, so the path also needs the
// folder that comes after the account.
const IN_TEXT =
	/(?:(?<![\w/])https?:\/\/[^\s"'<>()/\\]+|(?<![\w./~%:@-])(?:\/\/[^\s"'<>()/\\]+)?)\/(?:api\/)?(uploads\/[\w-]+\/(?:pictures|pdfs|screenshots|agent)\/[\w./%-]*\w)(?:[?#][^\s"'<>)]*)?/g;

/** Replaces the upload addresses anywhere in a document's data: its picture, and links to files the app stored. */
export function replaceUploadAddresses<T>(value: T, addressOf: AddressOf): T {
	if (typeof value === "string") return value.replace(IN_TEXT, (_, key: string) => addressOf(key)) as T;
	if (Array.isArray(value)) return value.map((item: unknown) => replaceUploadAddresses(item, addressOf)) as T;
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value).map(([field, item]: [string, unknown]) => {
			if (field !== "picture" || !item || typeof item !== "object" || !("url" in item) || typeof item.url !== "string")
				return [field, replaceUploadAddresses(item, addressOf)];
			return [field, { ...item, url: replaceUploadAddress(item.url, addressOf) }];
		}),
	) as T;
}
