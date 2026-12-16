import { t } from "@lingui/core/macro";
import { createFileRoute } from "@tanstack/react-router";
import z from "zod";
import { DirectoryPage } from "@/features/directory/page";
import { getPageTitle } from "@/libs/seo";

export const Route = createFileRoute("/dashboard/directory/")({
	head: () => ({ meta: [{ title: getPageTitle(t`Directory`) }] }),
	validateSearch: z.object({
		tab: z.enum(["companies", "contacts"]).optional().catch(undefined),
		company: z.string().optional().catch(undefined),
		contact: z.string().optional().catch(undefined),
	}),
	component: RouteComponent,
});
function RouteComponent() {
	const { session } = Route.useRouteContext();
	return <DirectoryPage {...Route.useSearch()} accountId={session.user.id} />;
}
