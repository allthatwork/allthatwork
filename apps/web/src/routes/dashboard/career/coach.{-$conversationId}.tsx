import { createFileRoute, redirect } from "@tanstack/react-router";
import z from "zod";

// Coach's page became Dorel's page: old links and bookmarks open the same conversation there.
export const Route = createFileRoute("/dashboard/career/coach/{-$conversationId}")({
	validateSearch: z.object({ offers: z.array(z.string()).max(2).optional().catch(undefined) }),
	beforeLoad: ({ params, search }) => {
		throw redirect({
			to: "/dashboard/dorel/{-$conversationId}",
			params: { conversationId: params.conversationId },
			search: search.offers ? { offers: search.offers } : {},
			replace: true,
		});
	},
});
