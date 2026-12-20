// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";

const context = vi.hoisted(() => ({
	params: {} as { resumeId?: string; coverLetterId?: string },
	search: {} as { applicationId?: string },
	applications: [
		{ id: "job-a", company: "Lumen", resumeId: "shared", coverLetterId: "letter-a" },
		{ id: "job-b", company: "Orbit", resumeId: "shared", coverLetterId: "letter-b" },
	],
}));
vi.mock("@tanstack/react-router", () => ({
	useParams: () => context.params,
	useSearch: () => context.search,
	Link: ({
		to,
		search = {},
		children,
		...props
	}: {
		to: string;
		search?: { applicationId?: string };
		children?: ReactNode;
	}) => (
		<a {...props} href={to + (search.applicationId ? `?applicationId=${search.applicationId}` : "")}>
			{children}
		</a>
	),
}));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: context.applications }) }));
vi.mock("@/features/applications/queries", () => ({ applicationsListQueryOptions: () => ({}) }));
const { BackLink } = await import("./chrome");
afterEach(cleanup);
it.each([
	{
		case: "resume opened from its job",
		params: { resumeId: "shared" },
		search: { applicationId: "job-b" },
		company: "Orbit",
		href: "/dashboard/applications?applicationId=job-b",
	},
	{
		case: "letter opened from its job's details",
		params: { coverLetterId: "letter-a" },
		search: { applicationId: "job-a" },
		company: "Lumen",
		href: "/dashboard/applications?applicationId=job-a",
	},
	{
		case: "letter linked to a job, opened from Documents",
		params: { coverLetterId: "letter-a" },
		search: {},
		company: null,
		href: "/dashboard/documents",
	},
	{
		case: "letter whose address names a job that doesn't own it",
		params: { coverLetterId: "letter-a" },
		search: { applicationId: "job-b" },
		company: null,
		href: "/dashboard/documents",
	},
	{
		case: "resume linked to jobs, opened from Documents",
		params: { resumeId: "shared" },
		search: {},
		company: null,
		href: "/dashboard/documents",
	},
	{
		case: "resume no longer owned by the job in the address",
		params: { resumeId: "replaced" },
		search: { applicationId: "job-a" },
		company: null,
		href: "/dashboard/documents",
	},
	{
		case: "unlinked resume",
		params: { resumeId: "unlinked" },
		search: {},
		company: null,
		href: "/dashboard/documents",
	},
])("returns a document to the job it was opened from, or Documents: $case", ({ params, search, company, href }) => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	context.params = params;
	context.search = search;
	render(<BackLink />);
	expect(screen.getByRole("link", { name: company ? `Back to ${company}` : "Back to documents" })).toHaveAttribute(
		"href",
		href,
	);
});
