import type { AuthSession } from "@reactive-resume/auth/types";
import type { ApplicationSort } from "@reactive-resume/schema/applications/filters";
import type {
	ApplicationsLayout,
	ApplicationsTab,
	ListColumn,
	ListColumnId,
	ListLayout,
} from "@reactive-resume/schema/applications/layout";
import type { QueryClient } from "@tanstack/react-query";
import { t } from "@lingui/core/macro";
import { useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { DEFAULT_LIST_COLUMNS, readApplicationsLayout } from "@reactive-resume/schema/applications/layout";
import { toast } from "@reactive-resume/ui/components/toast";
import { authClient } from "@/libs/auth/client";
import { getSession } from "@/libs/auth/session";
import { sessionQueryKey } from "@/libs/root-context";

export type LayoutChange = {
	sort?: ApplicationSort;
	/** Where Applications opens from the navigation: set in Settings, Preferences only. */
	opensWith?: ApplicationsTab;
	listLayout?: ListLayout;
	listColumns?: ListColumn[] | null;
	boardColumnWidth?: number | null;
	columnWidths?: ApplicationsLayout["columnWidths"] | null;
};

export function changeLayout(layout: ApplicationsLayout, change: LayoutChange): ApplicationsLayout {
	const { listColumns, boardColumnWidth, columnWidths, ...rest } = layout;
	const columns = change.listColumns === undefined ? listColumns : change.listColumns;
	const width = change.boardColumnWidth === undefined ? boardColumnWidth : change.boardColumnWidth;
	const widths = change.columnWidths === undefined ? columnWidths : change.columnWidths;
	return {
		...rest,
		...(change.sort ? { sort: change.sort } : {}),
		...(change.opensWith ? { opensWith: change.opensWith } : {}),
		...(change.listLayout ? { listLayout: change.listLayout } : {}),
		...(columns ? { listColumns: columns } : {}),
		...(width === undefined || width === null ? {} : { boardColumnWidth: width }),
		...(widths && Object.keys(widths).length > 0 ? { columnWidths: widths } : {}),
	};
}

export function resizeColumnChange(layout: ApplicationsLayout, id: ListColumnId, width: number | null): LayoutChange {
	const { [id]: _old, ...otherWidths } = layout.columnWidths ?? {};
	const columnWidths = width === null ? otherWidths : { ...otherWidths, [id]: width };
	const own: ListColumn[] = layout.listColumns ?? DEFAULT_LIST_COLUMNS.map((column) => ({ id: column }));
	if (!own.some((column) => column.id === id)) return { columnWidths };
	return {
		listColumns: own.map((column) => (column.id !== id ? column : width === null ? { id } : { id, width })),
		columnWidths: otherWidths,
	};
}

export const layoutSaveFailed = () =>
	toast.add({ type: "error", description: t`Couldn't save the layout, so it's back to how it was.` });

/**
 * Saves layout changes on the account. The account's layout is read fresh just before the write and the changes are
 * applied to it, so a choice made since this page loaded (the Applications setting on another device, a column moved
 * in another tab) isn't written over. Resolves the saved layout, or null after saying the save failed.
 */
export async function saveLayoutChanges(
	queryClient: QueryClient,
	changes: readonly LayoutChange[],
): Promise<ApplicationsLayout | null> {
	const failed = () => {
		layoutSaveFailed();
		return null;
	};
	const fresh = await getSession().catch(() => null);
	if (!fresh) return failed();
	const next = changes.reduce(changeLayout, readApplicationsLayout(fresh.user.applicationsLayout));
	const { error } = await authClient.updateUser({ applicationsLayout: next });
	if (error) return failed();
	queryClient.setQueryData<AuthSession | null>(sessionQueryKey, (current) =>
		current ? { ...current, user: { ...current.user, applicationsLayout: next } } : current,
	);
	return next;
}

const SAVE_DELAY = 400;

export function useApplicationsLayout() {
	const { session } = useRouteContext({ strict: false });
	const queryClient = useQueryClient();
	const saved = readApplicationsLayout(session?.user.applicationsLayout);
	const [local, setLocal] = useState<ApplicationsLayout | null>(null);
	const layout = local ?? saved;

	const pending = useRef<LayoutChange[]>([]);
	const timer = useRef<number | undefined>(undefined);

	const flush = () => {
		window.clearTimeout(timer.current);
		const changes = pending.current;
		pending.current = [];
		if (changes.length === 0) return;
		void saveLayoutChanges(queryClient, changes).then((next) => {
			if (!next) setLocal(null);
		});
	};

	const flushOnLeave = useEffectEvent(flush);
	useEffect(() => () => flushOnLeave(), []);

	const update = (change: LayoutChange) => {
		setLocal(changeLayout(layout, change));
		pending.current.push(change);
		window.clearTimeout(timer.current);
		timer.current = window.setTimeout(flush, SAVE_DELAY);
	};

	return { layout, update };
}
