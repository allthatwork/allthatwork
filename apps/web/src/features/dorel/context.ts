import type { WorkspaceTab } from "@reactive-resume/schema/career";
import { useMatchRoute } from "@tanstack/react-router";
import { workspaceTabSchema } from "@reactive-resume/schema/career";
import { useDorelPanel } from "./store";

export type DorelContext = {
	/** The application the page shows: This application is about it. Null: the panel is on Conversations. */
	applicationId: string | null;
	/** The workspace tab open on that application, which answers take into account. */
	tab: WorkspaceTab | undefined;
	/** Dorel's own page: no button and no panel, so a conversation never shows twice. */
	onDorelPage: boolean;
};

type Workspace = { applicationId: string; tab?: string | undefined } | false;

/** An application's workspace is about its application; Applications is about the one selected there; nothing else is. */
export function dorelContextOf(workspace: Workspace, selected: string | null, onDorelPage: boolean): DorelContext {
	if (onDorelPage) return { applicationId: null, tab: undefined, onDorelPage };
	if (workspace) {
		const tab = workspaceTabSchema.safeParse(workspace.tab);
		return { applicationId: workspace.applicationId, tab: tab.success ? tab.data : undefined, onDorelPage };
	}
	return { applicationId: selected, tab: undefined, onDorelPage };
}

/** What the page shows, read from the router (and Applications' selection, which isn't in the address). */
export function useDorelContext(): DorelContext {
	const matchRoute = useMatchRoute();
	const selected = useDorelPanel((state) => state.selected);
	return dorelContextOf(
		matchRoute({ to: "/dashboard/applications/$applicationId/{-$tab}" }),
		selected,
		Boolean(matchRoute({ to: "/dashboard/dorel", fuzzy: true })),
	);
}
