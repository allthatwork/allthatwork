import { createFileRoute } from "@tanstack/react-router";
import z from "zod";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { DorelPage } from "@/features/dorel/dorel-page";
import { getPageTitle } from "@/libs/seo";

export const Route = createFileRoute("/dashboard/dorel/{-$conversationId}")({
	head: () => ({ meta: [{ title: getPageTitle(ASSISTANT_NAME) }] }),
	// `offers`: saved offer ids to add as context ("Plan what to ask" from Offers).
	validateSearch: z.object({ offers: z.array(z.string()).max(2).optional().catch(undefined) }),
	component: RouteComponent,
});

function RouteComponent() {
	const { conversationId } = Route.useParams();
	const { offers } = Route.useSearch();
	// Not keyed by the conversation: the page keeps a new conversation's chat mounted (and streaming) when the address
	// moves to its id, and keeps the list (its search and Earlier conversations) as rows open.
	return <DorelPage conversationId={conversationId} offerIds={offers ?? []} />;
}
