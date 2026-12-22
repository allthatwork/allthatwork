import type { CareerNotice } from "@reactive-resume/schema/career";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";

export const CAREER_URL = "/dashboard/career";

type RolesNotice = Extract<CareerNotice, { type: "opportunities" }>;

function rolesBody({ source, query, failed, leftOut }: RolesNotice) {
	const unread = failed?.length ? `Couldn't check ${failed.join(", ")} this time.` : "";
	if (source === "boards") return ["From the companies you watch. Review them before tracking any.", unread];
	if (source === "role-search")
		return [
			`Read and scored by ${ASSISTANT_NAME}. Review them before tracking any.`,
			leftOut ? `${leftOut} more ${leftOut === 1 ? "was" : "were"} left out.` : "",
			unread,
		];
	return [`Found by your search for “${query}”. Review them before tracking any.`];
}

/**
 * The words for every career notice, in English for now. Rows keep the notice itself, so showing them in the
 * reader's language later changes this function (or moves it to the web app's catalogs), not the callers.
 */
export function noticeText(notice: CareerNotice): { title: string; body: string } {
	switch (notice.type) {
		case "opportunities":
			return {
				title: notice.count === 1 ? "1 new role to review" : `${notice.count} new roles to review`,
				body: rolesBody(notice).filter(Boolean).join(" "),
			};
		case "boards-failed":
			return {
				title: "Some watched companies couldn't be checked",
				body: `Couldn't read the open roles of ${notice.failed.join(", ")}. Their last postings are kept, and the next run tries again.`,
			};
		case "postings-closed": {
			const [first, ...more] = notice.applications;
			return {
				title: more.length ? `${notice.applications.length} postings closed` : `${first?.company}'s posting closed`,
				body: notice.applications
					.map(({ company, role, closed, building }) => {
						const outcome = closed
							? "closed as No response"
							: building
								? "its resume is being built, so it stays open"
								: "you applied, so it stays open";
						return `${company} · ${role} · ${outcome}`;
					})
					.join("\n"),
			};
		}
		case "build-done":
			return { title: `Your ${notice.company} resume package is ready`, body: `${notice.company} · ${notice.role}` };
		case "build-failed":
			return {
				title: `Your ${notice.company} resume build failed`,
				body: `${notice.company} · ${notice.role}\n${notice.reason}`,
			};
		case "briefing":
			return { title: `Your ${notice.company} briefing is ready`, body: `${notice.company} · ${notice.role}` };
		case "interview-review":
			return { title: `Your ${notice.company} resume review is ready`, body: `${notice.company} · ${notice.role}` };
		case "followup":
			return {
				title: `Follow up with ${notice.company}`,
				body: [`${notice.company} · ${notice.role}`, notice.note].filter(Boolean).join("\n"),
			};
		case "schedule-failed":
			return {
				title: "Career schedule needs attention",
				body:
					notice.reason === "stopped"
						? "This schedule stopped several times before finishing. Review it and try again."
						: "This schedule failed. Check the selected provider and application, then review the schedule.",
			};
		case "email-failed":
			return {
				title: "Career email needs attention",
				body: "Your update is available here, but the email may not have been sent. Ask the server administrator to check email delivery.",
			};
		case "briefing-paused":
			return {
				title: "Interview briefing paused",
				body: "The interview it prepared for was removed. Choose another interview or delete the schedule.",
			};
	}
}
