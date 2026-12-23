import { t } from "@lingui/core/macro";
import { createFileRoute } from "@tanstack/react-router";
import z from "zod";
import { workspaceTabSchema } from "@reactive-resume/schema/career";
import { useSaveWaitingMovesOnLeave } from "@/features/applications/use-application-actions";
import { Workspace } from "@/features/career/workspace/shell";
import { getPageTitle } from "@/libs/seo";

export const Route = createFileRoute("/dashboard/applications/$applicationId/{-$tab}")({
	head: () => ({ meta: [{ title: getPageTitle(t`Job application workspace`) }] }),
	// Sheets and dialogs are URL state, so back, forward, reload and notification links all open them.
	validateSearch: z.object({
		// Old links to the coach: Dorel's panel opens on This application, or on the archived conversation an id names.
		coach: z
			.union([z.literal(true), z.string().min(1)])
			.optional()
			.catch(undefined),
		details: z.boolean().optional().catch(undefined),
		edit: z.literal("interview").optional().catch(undefined),
		version: z.string().min(1).optional().catch(undefined),
		// Practise opens with Speak selected ("Rehearse one answer aloud").
		speak: z.boolean().optional().catch(undefined),
		story: z.string().min(1).optional().catch(undefined),
		warmup: z.boolean().optional().catch(undefined),
		// "Add the offer's terms": Messages opens with the offer form.
		offer: z.literal("new").optional().catch(undefined),
		// The waiting line's link to a build with no conversation: the overview, on its Build section.
		show: z.literal("build").optional().catch(undefined),
		// Messages opens on Reach out: to the person an id names, or the one to ask first.
		reach: z
			.union([z.literal(true), z.string().min(1)])
			.optional()
			.catch(undefined),
		// The interview round to work on, from links to a later round of the same application.
		round: z.string().min(1).optional().catch(undefined),
	}),
	component: RouteComponent,
});

function RouteComponent() {
	useSaveWaitingMovesOnLeave();
	const { applicationId, tab } = Route.useParams();
	const search = Route.useSearch();
	const parsed = workspaceTabSchema.safeParse(tab);
	return <Workspace applicationId={applicationId} tab={parsed.success ? parsed.data : undefined} search={search} />;
}
