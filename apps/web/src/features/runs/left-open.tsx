import type { Build } from "./queries";
import { Trans, useLingui } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";
import { z } from "zod";
import { Icon } from "@reactive-resume/ui/components/icon";
import { useBuild, useLatestBuild } from "./queries";
import { useCareerTime } from "@/features/career/shared";

const copy = z.object({ copyId: z.string() });
const copyOf = (run: Build) =>
	copy.safeParse(run.steps.find((step) => step.key === "setup" && step.status === "done")?.output).data?.copyId;

type LeftOpenProps = { applicationId: string; resumeId: string };

/** What the reviewers still had to say about the resume a finished build made. Nothing when the newest build isn't that one. */
export function LeftOpen({ applicationId, resumeId }: LeftOpenProps) {
	const latest = useLatestBuild(applicationId);
	return latest.data?.status === "completed" ? (
		<Reviewers id={latest.data.id} applicationId={applicationId} resumeId={resumeId} />
	) : null;
}

type ReviewersProps = LeftOpenProps & { id: string };

function Reviewers({ id, applicationId, resumeId }: ReviewersProps) {
	const { run } = useBuild(id);
	const time = useCareerTime();
	const { t } = useLingui();
	if (run?.status !== "completed" || copyOf(run) !== resumeId) return null;
	const { finishedAt, leftOpen = [] } = run.display;
	if (leftOpen.length === 0) return null;
	const verdicts = { no: t`No`, maybe: t`Maybe` };
	return (
		<section className="mb-5 grid gap-1.5 border-b border-line pb-4 text-sm/[21px] wrap-anywhere">
			<div className="flex items-center gap-2">
				<Icon name="clipboard-text" size={18} className="shrink-0 text-ink-2" />
				<h3 className="min-w-0 flex-1 font-semibold">
					<Trans>Left open by the build</Trans>
				</h3>
				{finishedAt && <span className="shrink-0 text-xs text-ink-3">{time.when(finishedAt)}</span>}
			</div>
			<ul className="grid gap-1.5">
				{leftOpen.map(({ letter, verdict, reason: said }) => {
					const reason = said ?? verdicts[verdict];
					return (
						<li key={letter}>
							<Trans>
								Reviewer {letter}: {reason}
							</Trans>
						</li>
					);
				})}
			</ul>
			<Link
				to="/dashboard/applications/$applicationId/{-$tab}"
				params={{ applicationId, tab: undefined }}
				search={{ show: "build" }}
				className="justify-self-start text-[13px]/[18px] font-medium text-accent-text hover:underline"
			>
				<Trans>See the steps</Trans>
			</Link>
		</section>
	);
}
