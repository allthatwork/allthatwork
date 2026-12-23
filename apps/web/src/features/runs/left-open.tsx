import type { Build } from "./queries";
import { Trans } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";
import { z } from "zod";
import { Icon } from "@reactive-resume/ui/components/icon";
import { useBuild, useLatestBuild } from "./queries";
import { useCareerTime } from "@/features/career/shared";

const copy = z.object({ copyId: z.string() });
const reviewer = z.object({ letter: z.string(), verdict: z.enum(["no", "maybe"]), reason: z.string().trim().min(1) });
const round = z.object({ reviewers: z.array(z.unknown()) });

const outputOf = (run: Build, key: string) =>
	run.steps.find((step) => step.key === key && step.status === "done")?.output;

/** The reviewers of the build's last round that didn't say yes, each with its reason. */
function remarksOf(run: Build) {
	const last = ["review_2", "review_1"].flatMap((key) => round.safeParse(outputOf(run, key)).data ?? [])[0];
	return (last?.reviewers ?? []).flatMap((row) => reviewer.safeParse(row).data ?? []);
}

type LeftOpenProps = { applicationId: string; resumeId: string };

/** What the reviewers still had to say about the resume a finished build made. Nothing when the newest build isn't that one. */
export function LeftOpen({ applicationId, resumeId }: LeftOpenProps) {
	const latest = useLatestBuild(applicationId);
	return latest.data?.status === "completed" ? (
		<Remarks id={latest.data.id} applicationId={applicationId} resumeId={resumeId} />
	) : null;
}

type RemarksProps = LeftOpenProps & { id: string };

function Remarks({ id, applicationId, resumeId }: RemarksProps) {
	const { run } = useBuild(id);
	const time = useCareerTime();
	if (run?.status !== "completed" || copy.safeParse(outputOf(run, "setup")).data?.copyId !== resumeId) return null;
	const remarks = remarksOf(run);
	if (remarks.length === 0) return null;
	const { finishedAt } = run.display;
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
				{remarks.map(({ letter, reason }) => (
					<li key={letter}>
						<Trans>
							Reviewer {letter}: {reason}
						</Trans>
					</li>
				))}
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
