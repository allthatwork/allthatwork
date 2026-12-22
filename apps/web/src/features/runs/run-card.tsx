import type { Application } from "@/features/applications/types";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { createContext, use, useCallback, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { create } from "zustand";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { RebuildSlot } from "./build-actions";
import { BuildProgress, BuildSteps } from "./build-steps";
import { isSearch, useBuild, useBuildScope, useLatestBuild } from "./queries";
import { stepNameOf } from "./words";
import { SectionHeading } from "@/components/calm/section-heading";
import { useCareerTime } from "@/features/career/shared";

// Only a side-by-side dashboard panel can move focus out of the conversation.
export const BesideApplication = createContext<string | null>(null);
const useSections = create<{ elements: HTMLElement[] }>(() => ({ elements: [] }));
function register(element: HTMLElement) {
	useSections.setState(({ elements }) => ({ elements: [...elements, element] }));
	return () => {
		useSections.setState(({ elements }) => ({ elements: elements.filter((other) => other !== element) }));
	};
}

function visible(element: HTMLElement) {
	return (
		element.isConnected &&
		!element.closest("[hidden], [inert], [aria-hidden=true]") &&
		element.getClientRects().length > 0
	);
}

type UnavailableProps = { retry: () => void };

function Unavailable({ retry }: UnavailableProps) {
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

type ApplicationBuildProps = {
	application: Pick<Application, "id" | "targetingBuildStatus">;
	/** Given, the section takes focus once its run has loaded, then says so; at once when there is no build. */
	onShown?: (() => void) | undefined;
};

export function ApplicationBuild({ application, onShown }: ApplicationBuildProps) {
	const { accountId, generation } = useBuildScope();
	const latest = useLatestBuild(application.id, application.targetingBuildStatus);
	const { refetch } = latest;
	// The overview can be open since before this build: read the newest one again, once, before moving to it.
	const asked = !!onShown && !!accountId;
	const [checked, setChecked] = useState(false);
	useEffect(() => {
		if (!asked) return;
		let current = true;
		void refetch({ cancelRefetch: false }).then(() => current && setChecked(true));
		return () => {
			current = false;
			setChecked(false);
		};
	}, [asked, refetch]);
	const ready = asked && checked && !latest.isFetching;
	const none = ready && latest.isSuccess && !latest.data;
	const giveUp = useEffectEvent(() => onShown?.());
	useEffect(() => {
		if (none) giveUp();
	}, [none]);
	if (!accountId) return null;
	if (latest.isPending) return <Loading />;
	if (latest.isError && !latest.data) return <Unavailable retry={() => void latest.refetch()} />;
	if (!latest.data) return null;
	return (
		<Section
			key={generation + ":" + latest.data.id}
			applicationId={application.id}
			id={latest.data.id}
			onShown={ready ? onShown : undefined}
			retryLatest={latest.isError ? () => void latest.refetch() : undefined}
		/>
	);
}

type SectionProps = {
	applicationId: string;
	id: string;
	retryLatest: (() => void) | undefined;
	onShown: (() => void) | undefined;
};

function Section({ applicationId, id, retryLatest, onShown }: SectionProps) {
	const { generation } = useBuildScope();
	const { run, isPending, isFetching, isError, refetch } = useBuild(id);
	const time = useCareerTime();
	const [slot, setSlot] = useState<HTMLSpanElement | null>(null);
	const section = useRef<HTMLElement | null>(null);
	const track = useCallback((element: HTMLElement) => {
		section.current = element;
		return register(element);
	}, []);
	const ready = !!onShown && !isFetching && run?.applicationId === applicationId;
	const show = useEffectEvent(() => {
		section.current?.focus({ preventScroll: true });
		section.current?.scrollIntoView({ block: "start" });
		onShown?.();
	});
	useEffect(() => {
		if (ready) show();
	}, [ready]);
	if (isPending) return <Loading />;
	if (!run || run.applicationId !== applicationId) return <Unavailable retry={() => void refetch()} />;
	return (
		<section
			aria-label={t`Build`}
			ref={track}
			data-build={id}
			data-application={applicationId}
			data-generation={generation}
			tabIndex={-1}
			className="min-w-0 scroll-mt-4"
		>
			<SectionHeading note={time.date(run.createdAt)} action={run.status === "completed" && <span ref={setSlot} />}>
				<Trans>Build</Trans>
			</SectionHeading>
			{(isError || retryLatest) && (
				<Unavailable
					retry={() => {
						retryLatest?.();
						void refetch();
					}}
				/>
			)}
			<RebuildSlot value={slot}>
				<BuildSteps run={run} stale={isError || !!retryLatest} />
			</RebuildSlot>
		</section>
	);
}

// A report message carries the run's id, and what its text says (`event`), which is not this card's. Fetch all display data as the current owner.
type RunCardProps = { data: unknown };

export function RunCard({ data }: RunCardProps) {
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

type CardProps = { id: string };

function Card({ id }: CardProps) {
	const [open, setOpen] = useState(false);
	const body = useId();
	const { run, isPending, isError, refetch } = useBuild(id);
	const beside = use(BesideApplication);
	const elements = useSections((state) => state.elements);
	const { generation, current } = useBuildScope();
	if (isPending) return <Loading />;
	if (!run) return <Unavailable retry={() => void refetch()} />;
	const subject = run.display.subject;
	const review = run.status === "completed" ? run.steps.findLast((step) => step.display.members.length > 0) : null;
	const matches =
		beside && beside === run.applicationId
			? elements.filter(
					(element) =>
						element.dataset.build === id &&
						element.dataset.application === beside &&
						element.dataset.generation === String(generation),
				)
			: [];
	const besideRun = matches.length > 0;
	return (
		<div className="grid min-w-0 gap-3 rounded-lg border border-line bg-raised p-3 text-sm wrap-anywhere">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<div className="min-w-0 flex-1 basis-44">
					<div className="mb-1 flex items-start gap-1.5 font-medium">
						<Icon name={isSearch(run) ? "sparkle" : "package"} className="mt-0.5 shrink-0" size={16} />
						<span>
							{subject ? (
								<>
									<bdi>{subject.company}</bdi> · <bdi>{subject.role}</bdi>
								</>
							) : isSearch(run) ? (
								<Trans>AI search</Trans>
							) : (
								<Trans>Resume build</Trans>
							)}
						</span>
					</div>
					<BuildProgress run={run} card />
				</div>
				{review && (
					<div
						role="group"
						aria-label={stepNameOf(run, review)}
						className="flex min-w-0 flex-wrap gap-x-3 gap-y-1 text-ink-2 tabular-nums"
					>
						{review.display.members.map(({ letter, score }) => (
							<span key={letter}>
								{letter}{" "}
								<strong className="font-semibold text-ink">{score === null ? t`Not recorded` : t`${score}%`}</strong>
							</span>
						))}
					</div>
				)}
				<Button
					variant="link"
					size="sm"
					aria-expanded={besideRun && !open ? undefined : open}
					aria-controls={open ? body : undefined}
					onClick={() => {
						if (!current()) return;
						const target = !open && matches.find(visible);
						if (target) {
							target.focus({ preventScroll: true });
							if (document.activeElement === target) {
								target.scrollIntoView({ block: "start" });
								return;
							}
						}
						setOpen(!open);
					}}
				>
					{open ? t`Hide steps` : besideRun ? t`See the steps` : t`Steps`}
				</Button>
			</div>
			{open && (
				<div className="min-w-0" id={body}>
					{isError && <Unavailable retry={() => void refetch()} />}
					<BuildSteps inline run={run} stale={isError} />
				</div>
			)}
		</div>
	);
}
