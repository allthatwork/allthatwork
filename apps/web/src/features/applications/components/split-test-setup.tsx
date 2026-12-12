import type { ApplicationSummary } from "../types";
import type { ReactNode } from "react";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createDefaultApplicationLanes } from "@reactive-resume/schema/applications/lanes";

/** A summary as the Split tests need it: Applied, updated on the given day. */
export const summary = (over: Partial<ApplicationSummary> = {}): ApplicationSummary =>
	({
		id: "app-1",
		status: "applied",
		role: "Platform Engineer",
		company: "Northstar",
		location: null,
		appliedAt: new Date("2026-12-01T00:00:00.000Z"),
		createdAt: new Date("2026-12-01T00:00:00.000Z"),
		updatedAt: new Date("2026-12-05T00:00:00.000Z"),
		activity: [{ id: "s1", type: "stage", stage: "applied", at: new Date("2026-12-01T00:00:00.000Z") }],
		followUpAt: null,
		followUpNote: null,
		resumeId: null,
		coverLetterId: null,
		closedReason: null,
		tags: [],
		searchFit: null,
		targetingFit: null,
		targetingBuildStatus: null,
		...over,
	}) as ApplicationSummary;

/** Query and i18n providers with the default lanes already loaded. */
export function providers() {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	client.setQueryData(["lanes"], { lanes: createDefaultApplicationLanes(), revision: 1 });
	return ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>
			<I18nProvider i18n={i18n}>{children}</I18nProvider>
		</QueryClientProvider>
	);
}
