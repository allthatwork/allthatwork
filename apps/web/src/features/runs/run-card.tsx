import type { Application } from "@/features/applications/types";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { createContext, use, useId, useState } from "react";
import { create } from "zustand";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { BuildProgress, BuildSteps } from "./build-steps";
import { useBuild, useBuildScope, useLatestBuild } from "./queries";
import { SectionHeading } from "@/components/calm/section-heading";
import { useCareerTime } from "@/features/career/shared";

// Only a side-by-side dashboard panel can move focus out of the conversation.
export const BesideApplication = createContext<string | null>(null);
const useSection = create<{ element: HTMLElement | null }>(() => ({ element: null }));
function register(element: HTMLElement) {
	useSection.setState({ element });
	return () => {
		if (useSection.getState().element === element) useSection.setState({ element: null });
	};
}

function Unavailable({ retry }: { retry: () => void }) {
	return (
		<div role="alert" className="py-2 text-sm">
			<Trans>Couldn't load this build.</Trans>{" "}
			<Button size="sm" variant="link" onClick={retry}>
				<Trans>Try again</Trans>
			</Button>
		</div>
	);
}

function Loading() {
	return (
		<p role="status" className="py-2 text-sm text-ink-3">
			<Trans>Loading build…</Trans>
		</p>
	);
}

export function ApplicationBuild({ application }: { application: Pick<Application, "id" | "targetingBuildStatus"> }) {
	const { accountId, generation } = useBuildScope();
	const latest = useLatestBuild(application.id, application.targetingBuildStatus);
	if (!accountId) return null;
	if (latest.isPending) return <Loading />;
	if (latest.isError) return <Unavailable retry={() => void latest.refetch()} />;
	if (!latest.data) return null;
	return <Section key={generation + ":" + latest.data.id} applicationId={application.id} id={latest.data.id} />;
}

function Section({ applicationId, id }: { applicationId: string; id: string }) {
	const { run, isPending, refetch } = useBuild(id);
	const time = useCareerTime();
	if (isPending) return <Loading />;
	if (!run || run.applicationId !== applicationId) return <Unavailable retry={() => void refetch()} />;
	return (
		<section aria-label={t`Build`} ref={register} data-build={id} tabIndex={-1} className="min-w-0 scroll-mt-4">
			<SectionHeading note={time.date(run.createdAt)}>
				<Trans>Build</Trans>
			</SectionHeading>
			<BuildSteps run={run} />
		</section>
	);
}

// Report messages carry only { type: "data-run", data: { runId } }. Fetch all display data as the current owner.
export function RunCard({ data }: { data: unknown }) {
	const { accountId, generation } = useBuildScope();
	if (
		!accountId ||
		!data ||
		typeof data !== "object" ||
		!("runId" in data) ||
		typeof data.runId !== "string" ||
		!data.runId.trim()
	)
		return null;
	return <Card key={generation + ":" + data.runId} id={data.runId} />;
}

function Card({ id }: { id: string }) {
	const [open, setOpen] = useState(false);
	const body = useId();
	const { run, isPending, refetch } = useBuild(id);
	const beside = use(BesideApplication);
	const element = useSection((state) => state.element);
	if (isPending) return <Loading />;
	if (!run) return <Unavailable retry={() => void refetch()} />;
	const subject = run.display.subject;
	const target = beside && beside === run.applicationId && element?.dataset.build === id ? element : null;
	return (
		<div className="grid min-w-0 gap-3 rounded-lg border border-line bg-raised p-3 text-sm wrap-anywhere">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<div className="min-w-0 flex-1 basis-44">
					<div className="mb-1 flex items-start gap-1.5 font-medium">
						<Icon name="package" className="mt-0.5 shrink-0" size={16} />
						<span>
							{subject ? (
								<>
									<bdi>{subject.company}</bdi> · <bdi>{subject.role}</bdi>
								</>
							) : (
								<Trans>Resume build</Trans>
							)}
						</span>
					</div>
					<BuildProgress run={run} />
				</div>
				<Button
					variant="link"
					size="sm"
					aria-expanded={target && !open ? undefined : open}
					aria-controls={open ? body : undefined}
					onClick={() => {
						if (
							!open &&
							target?.isConnected &&
							target.getClientRects().length &&
							!target.closest("[inert], [aria-hidden=true]")
						) {
							target.focus({ preventScroll: true });
							if (document.activeElement === target) {
								target.scrollIntoView({ block: "start" });
								return;
							}
						}
						setOpen(!open);
					}}
				>
					{open ? t`Hide steps` : target ? t`See the steps` : t`Steps`}
				</Button>
			</div>
			{open && (
				<div className="min-w-0" id={body}>
					<BuildSteps inline run={run} />
				</div>
			)}
		</div>
	);
}
