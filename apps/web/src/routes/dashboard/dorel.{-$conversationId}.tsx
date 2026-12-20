import { createFileRoute } from "@tanstack/react-router";
import z from "zod";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { DorelButton } from "@/features/dorel/button";
import { DorelPage } from "@/features/dorel/dorel-page";
import { useWindowStatus } from "@/features/dorel/window-state";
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
	const away = useWindowStatus((s) => s.away);
	if (away)
		return (
			<div className="grid h-screen place-items-center">
				<DorelButton />
			</div>
		);
	// Not keyed by the conversation: the page keeps a new conversation's chat mounted (and streaming) when the address
	// moves to its id, and keeps the list (its search and Earlier conversations) as rows open.
	return <DorelPage conversationId={conversationId} offerIds={offers ?? []} />;
}
