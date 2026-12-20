import { createFileRoute, redirect } from "@tanstack/react-router";
import { useEffect } from "react";
import z from "zod";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { AssistantWindow } from "@/features/dorel/window";
import { isPopup, ownsLiveWindow } from "@/features/dorel/window-state";
import { getPageTitle } from "@/libs/seo";

export const Route = createFileRoute("/dorel/{-$conversationId}")({
	head: () => ({ meta: [{ title: getPageTitle(ASSISTANT_NAME) }] }),
	validateSearch: z.object({ applicationId: z.string().optional().catch(undefined) }),
	beforeLoad: ({ context, location, params }) => {
		if (!context.session) throw redirect({ to: "/auth/login", search: { callbackURL: location.href }, replace: true });
		const user = context.session.user.id;
		if (!isPopup()) throw redirect({ to: "/dashboard/dorel/{-$conversationId}", params, replace: true });
		return { user, active: ownsLiveWindow(user) };
	},
	component: WindowRoute,
});
function WindowRoute() {
	const { user, active } = Route.useRouteContext();
	useEffect(() => {
		if (!active) window.close();
	}, [active]);
	if (!active) return null;
	return <AssistantWindow user={user} />;
}
