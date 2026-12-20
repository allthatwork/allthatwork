import { createFileRoute } from "@tanstack/react-router";
import { Suspense } from "react";
import { PagePlaceholder } from "./-components/editor-pending";
import { lazyBuilderComponent } from "./-components/lazy-builder-component";

const PageCanvas = lazyBuilderComponent(() => import("./-components/page-canvas"), "PageCanvas");

export const Route = createFileRoute("/builder/$resumeId/")({
	component: CanvasRoute,
	pendingComponent: PagePlaceholder,
});

function CanvasRoute() {
	return (
		<Suspense fallback={<PagePlaceholder />}>
			<PageCanvas />
		</Suspense>
	);
}
