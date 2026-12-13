import type { DocumentsSearch } from "@/features/documents/documents-page";
import type { Template } from "@reactive-resume/schema/templates";
import { t } from "@lingui/core/macro";
import { createFileRoute, redirect, stripSearchParams } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef } from "react";
import { documentsSearchDefaults, documentsSearchSchema } from "./-documents-search";
import { DocumentsPage } from "@/features/documents/documents-page";
import { rememberedDocumentsSearch } from "@/features/documents/split-memory";
import { useStartDocument } from "@/features/documents/use-start-document";
import { getPageTitle } from "@/libs/seo";

export const Route = createFileRoute("/dashboard/documents")({
	head: () => ({ meta: [{ title: getPageTitle(t`Documents`) }] }),
	validateSearch: documentsSearchSchema,
	search: { middlewares: [stripSearchParams(documentsSearchDefaults)] },
	beforeLoad: ({ search, context, cause }) => {
		if (search.letter) {
			throw redirect({ to: "/builder/letter/$coverLetterId", params: { coverLetterId: search.letter }, replace: true });
		}
		// Arriving with nothing in the address (the editor's Back to documents, the sidebar) goes back to the Split this tab
		// last showed, with its filters; an address with its own wins. Clearing them on the page itself stays cleared.
		const accountId = context.session?.user.id;
		const plain = cause === "enter" && accountId && JSON.stringify(search) === JSON.stringify(documentsSearchDefaults);
		const remembered = plain ? documentsSearchSchema.parse(rememberedDocumentsSearch(accountId) ?? {}) : null;
		if (remembered && JSON.stringify(remembered) !== JSON.stringify(documentsSearchDefaults)) {
			throw redirect({ to: "/dashboard/documents", search: remembered, replace: true });
		}
	},
	component: RouteComponent,
});

function RouteComponent() {
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	const { startBlank } = useStartDocument();
	const started = useRef(false);
	const requested = search.new === "resume" || search.template !== undefined;
	const startRequested = useEffectEvent(async (template: Template | undefined) => {
		// Off the address first, so Back from the new resume doesn't make another; back on it if creating failed,
		// so reloading tries again.
		const without = (previous: DocumentsSearch) => ({ ...previous, new: undefined, template: undefined });
		void navigate({ search: without, replace: true });
		if (await startBlank(template)) return;
		void navigate({ search: (previous: DocumentsSearch) => ({ ...previous, new: "resume", template }), replace: true });
	});
	useEffect(() => {
		if (!requested || started.current) return;
		started.current = true;
		void startRequested(search.template);
	}, [requested, search.template]);

	return (
		<DocumentsPage
			search={search}
			onSearchChange={(patch) =>
				void navigate({
					resetScroll: false,
					search: (previous: DocumentsSearch) => ({ ...previous, ...patch }),
					replace: true,
				})
			}
		/>
	);
}
