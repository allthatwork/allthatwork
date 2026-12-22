import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { copyCoverLetterStyle } from "@reactive-resume/resume/cover-letter";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";

const mocks = vi.hoisted(() => ({
	select: vi.fn(),
	predicates: [] as unknown[],
	getLetter: vi.fn(),
	exportCareer: vi.fn(),
	exportDirectory: vi.fn().mockResolvedValue({ companies: [], contacts: [], employment: [], notes: [] }),
	listViews: vi.fn(),
	getApplicationProfile: vi.fn(),
	getPipeline: vi.fn(),
}));
vi.mock("@reactive-resume/db/client", () => ({ db: { select: mocks.select } }));
vi.mock("@reactive-resume/db/schema", () => ({
	user: { id: "user.id" },
	resume: {
		userId: "resume.userId",
		resumePages: "resume_pages",
		applicationId: "application_id",
		trashedAt: "trashed_at",
		archivedAt: "archived_at",
		autoName: "auto_name",
		autoSlug: "auto_slug",
		editedAt: "edited_at",
	},
	coverLetter: { userId: "coverLetter.userId" },
	application: { userId: "application.userId" },
	aiContentReport: { userId: "aiContentReport.userId" },
	resumeVersion: { userId: "resumeVersion.userId" },
	coverLetterVersion: { userId: "coverLetterVersion.userId" },
	aiRequest: { userId: "aiRequest.userId" },
	resumeWritingReview: { userId: "resumeWritingReview.userId" },
}));
vi.mock("drizzle-orm", () => ({ eq: (column: unknown, value: unknown) => ({ column, value }) }));
vi.mock("@reactive-resume/env/server", () => ({ env: {} }));
vi.mock("@reactive-resume/auth/config", () => ({ isCustomOAuthProviderEnabled: () => false }));
vi.mock("../storage/service", () => ({ getStorageService: vi.fn() }));
vi.mock("../cover-letters/service", () => ({ coverLetterService: { fromRow: mocks.getLetter } }));
vi.mock("../applications/lanes", () => ({ applicationLaneService: { get: mocks.getPipeline } }));
vi.mock("../career/service", () => ({ careerService: { exportData: mocks.exportCareer } }));
vi.mock("../directory/service", () => ({ directoryService: { exportData: mocks.exportDirectory } }));
vi.mock("../applications/views", () => ({ applicationViewService: { list: mocks.listViews } }));
vi.mock("../application-profile/service", () => ({ applicationProfileService: { get: mocks.getApplicationProfile } }));
vi.mock("../feedback/service", () => ({
	feedbackService: { exportData: vi.fn().mockResolvedValue({ links: [], comments: [], events: [] }) },
}));
const { authService } = await import("./service");

describe("account backup", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.predicates.length = 0;
		mocks.getPipeline.mockResolvedValue({ revision: 0, lanes: [] });
		mocks.getApplicationProfile.mockResolvedValue({
			data: { email: "private@example.test" },
			reviewedAt: "2030-01-01T00:00:00.000Z",
			revision: "profile-revision",
		});
	});

	it.each([false, true])(
		"includes owned letters, applications and career data alongside resumes (linked: %s)",
		async (linked) => {
			const letter = {
				id: "letter",
				name: "Saved",
				recipient: "",
				content: "<p>Body</p>",
				style: copyCoverLetterStyle(defaultResumeData),
				layout: "freeform",
				recipientName: "",
				recipientCompany: "",
				letterDate: null,
				senderLinked: linked,
				designLinked: linked,
				isLocked: false,
				sourceResumeId: linked ? "resume" : null,
				sourceApplicationId: null,
				revision: 1,
				createdAt: new Date(),
				updatedAt: new Date(),
			};
			const trashedAt = new Date("2026-11-10T09:00:00.000Z");
			const resolved = structuredClone(letter);
			if (linked) {
				resolved.style.basics.name = "Current sender";
				resolved.style.metadata.template = "gengar";
			}
			mocks.getLetter.mockResolvedValue(resolved);
			const career = {
				facts: [
					{
						id: "fact",
						text: "I led a warehouse migration.",
						source: { kind: "manual", id: "career-note", quote: "I led a warehouse migration." },
					},
				],
				artifacts: [
					{
						id: "brief",
						data: { kind: "brief", markdown: "Discuss the warehouse migration." },
						evidence: { factIds: ["fact"], sources: [] },
					},
				],
				transcripts: [{ id: "transcript", original: "I lead the migration.", edited: "I led the migration." }],
			};
			mocks.exportCareer.mockResolvedValue(career);
			const view = { id: "view", name: "Ready to apply", filters: {}, layout: {}, isDefault: true, position: 0 };
			mocks.listViews.mockResolvedValue([view]);
			const aiRequests = [{ id: "request", operationId: "operation", action: "writing-review", model: "model" }];
			const writingReviews = [{ resumeId: "resume", aiOperationId: "operation", inputText: "Owned wording" }];
			const application = { id: "application", userId: "owner", company: "Lumen", role: "Designer" };
			for (const rows of [
				[{ id: "owner", name: "Owner", applicationsLayout: { opensWith: "board", listLayout: "table" } }],
				[{ id: "resume", data: defaultResumeData, resumePages: 3 }],
				[{ ...letter, trashedAt, archivedAt: null }],
				[application],
				[
					{
						id: "approved-resume-version",
						userId: "owner",
						resumeId: "resume",
						kind: "named",
						data: defaultResumeData,
					},
				],
				[{ id: "approved-letter-version", userId: "owner", coverLetterId: "letter", kind: "named", data: letter }],
				[{ id: "report", userId: "owner", content: "Reported output" }],
				aiRequests,
				writingReviews,
			]) {
				mocks.select.mockReturnValueOnce({
					from: () => ({
						where: (predicate: unknown) => {
							mocks.predicates.push(predicate);
							return Promise.resolve(rows);
						},
					}),
				});
			}
			const exported = await authService.exportData({ userId: "owner" });
			expect(exported).toMatchObject({ resumes: [{ id: "resume", resumePages: 3 }] });
			// The letter's own schema has no Trash or Archive date; the export adds them from its row.
			expect(exported.coverLetters).toEqual([{ ...resolved, trashedAt, archivedAt: null }]);
			expect(mocks.select.mock.calls[1]?.[0]).toMatchObject({
				resumePages: "resume_pages",
				applicationId: "application_id",
				trashedAt: "trashed_at",
				archivedAt: "archived_at",
				autoName: "auto_name",
				autoSlug: "auto_slug",
				editedAt: "edited_at",
			});
			// Applications come along, without the owner's id.
			expect(exported.applications).toEqual([{ id: "application", company: "Lumen", role: "Designer" }]);
			expect(mocks.predicates).toContainEqual({ column: "coverLetter.userId", value: "owner" });
			expect(mocks.exportCareer).toHaveBeenCalledExactlyOnceWith("owner");
			expect(mocks.listViews).toHaveBeenCalledExactlyOnceWith("owner");
			expect(exported.applicationViews).toEqual([view]);
			expect(exported.career).toEqual({ ...career, aiRequests, writingReviews });
			expect(mocks.exportDirectory).toHaveBeenCalledExactlyOnceWith("owner");
			expect(exported.directory).toEqual({ companies: [], contacts: [], employment: [], notes: [] });
			expect(mocks.predicates).toContainEqual({ column: "aiRequest.userId", value: "owner" });
			expect(mocks.predicates).toContainEqual({ column: "resumeWritingReview.userId", value: "owner" });
			expect(mocks.getApplicationProfile).toHaveBeenCalledExactlyOnceWith("owner");
			expect(exported.applicationProfile).toMatchObject({
				data: { email: "private@example.test" },
				revision: "profile-revision",
			});
			expect(exported.applicationPipeline).toEqual({ revision: 0, lanes: [] });
			expect(exported.documentVersions).toMatchObject({
				resumes: [{ id: "approved-resume-version", resumeId: "resume" }],
				letters: [{ id: "approved-letter-version", coverLetterId: "letter" }],
			});
			expect(exported.documentVersions.resumes[0]).not.toHaveProperty("userId");
			expect(mocks.predicates).toContainEqual({ column: "resumeVersion.userId", value: "owner" });
			expect(mocks.predicates).toContainEqual({ column: "coverLetterVersion.userId", value: "owner" });
			expect(mocks.getPipeline).toHaveBeenCalledExactlyOnceWith("owner");
			expect(exported.aiContentReports).toEqual([{ id: "report", userId: "owner", content: "Reported output" }]);
			expect(mocks.predicates).toContainEqual({ column: "aiContentReport.userId", value: "owner" });
			expect(Object.keys(mocks.select.mock.calls[0]?.[0] ?? {})).toEqual(
				expect.arrayContaining([
					"resumePages",
					"noReplyDays",
					"stalledDays",
					"interviewReminders",
					"postingChecks",
					"applicationsLayout",
				]),
			);
			// Where Applications opens travels inside the layout.
			expect(exported.user.applicationsLayout).toEqual({ opensWith: "board", listLayout: "table" });
			expect(Object.keys(mocks.select.mock.calls[1]?.[0] ?? {})).toContain("slugChosen");
		},
	);
});
