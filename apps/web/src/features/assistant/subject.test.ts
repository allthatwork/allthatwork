import type { Conversation } from "@/features/dorel/conversations";
import { describe, expect, it } from "vite-plus/test";
import { aboutDocument, assistantTarget, liveConversationOfDocument } from "./subject";

const thread = (id: string, extra: Partial<Conversation> = {}) =>
	({
		id,
		scope: "document",
		workingResumeId: "resume-1",
		sourceResumeId: "resume-1",
		coverLetterId: null,
		applicationId: null,
		archivedAt: null,
		review: false,
		...extra,
	}) as Conversation;

const resume = { kind: "resume", id: "resume-1" } as const;
const letter = { kind: "letter", id: "letter-1" } as const;

const threads = [
	thread("live"),
	thread("archived", { archivedAt: new Date("2026-12-16T18:00:00Z") }),
	thread("review", { review: true }),
	thread("other-resume", { workingResumeId: "resume-2", sourceResumeId: "resume-2" }),
	thread("letter", { workingResumeId: "resume-1", coverLetterId: "letter-1" }),
	thread("chat", { scope: "career", workingResumeId: null, sourceResumeId: null }),
	thread("application", { scope: "application", workingResumeId: null, sourceResumeId: null, applicationId: "app-1" }),
];

describe("a document's conversations", () => {
	it("are the resume's own (not its letter's), and the letter's own", () => {
		expect(threads.filter((item) => aboutDocument(item, resume)).map((item) => item.id)).toEqual([
			"live",
			"archived",
			"review",
		]);
		expect(threads.filter((item) => aboutDocument(item, letter)).map((item) => item.id)).toEqual(["letter"]);
	});

	it("have one live one, never an archived one or a review", () => {
		expect(liveConversationOfDocument(threads, resume)?.id).toBe("live");
		expect(liveConversationOfDocument(threads.slice(1), resume)).toBeUndefined();
		expect(liveConversationOfDocument(threads, letter)?.id).toBe("letter");
	});
});

describe("?assistant=", () => {
	it("opens This resume for new, prepare, and the resume's live conversation", () => {
		expect(assistantTarget("new", threads, resume)).toEqual({ tab: "document" });
		expect(assistantTarget("live", threads, resume)).toEqual({ tab: "document" });
		expect(assistantTarget("letter", threads, letter)).toEqual({ tab: "document" });
	});

	it("opens another of this resume's conversations under Conversations: an archived one, a review", () => {
		expect(assistantTarget("archived", threads, resume)).toEqual({ tab: "conversations", conversation: "archived" });
		expect(assistantTarget("review", threads, resume)).toEqual({ tab: "conversations", conversation: "review" });
	});

	it("opens a chat or an application's conversation under Conversations", () => {
		expect(assistantTarget("chat", threads, resume)).toEqual({ tab: "conversations", conversation: "chat" });
		expect(assistantTarget("application", threads, letter)).toEqual({
			tab: "conversations",
			conversation: "application",
		});
	});

	it("sends another document's conversation to its own editor, never This resume", () => {
		expect(assistantTarget("other-resume", threads, resume)).toEqual({ elsewhere: "other-resume" });
		// The resume's letter has a conversation of its own, and the resume's isn't the letter's.
		expect(assistantTarget("letter", threads, resume)).toEqual({ elsewhere: "letter" });
		expect(assistantTarget("live", threads, letter)).toEqual({ elsewhere: "live" });
	});

	it("opens Conversations on what it kept for `conversations`", () => {
		expect(assistantTarget("conversations", threads, resume)).toEqual({ tab: "conversations", conversation: null });
	});

	it("opens This resume, which shows only its own, for a conversation gone or not the account's, or a list that didn't load", () => {
		expect(assistantTarget("deleted", threads, resume)).toEqual({ tab: "document" });
		expect(assistantTarget("other-resume", null, resume)).toEqual({ tab: "document" });
	});
});
