import type { RoleReading } from "./found-role";
import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { Icon } from "@reactive-resume/ui/components/icon";
import { cn } from "@reactive-resume/utils/style";
import { useClamped } from "./use-clamped";
import { orpc } from "@/libs/orpc/client";

/** Strengths and gaps shown before Show all. */
const LINES_SHOWN = 3;

type RoleWarningsProps = { reading: RoleReading };

/** What the search couldn't confirm: that the posting is still open, or that the employer has it too. */
export function RoleWarnings({ reading: { openChecked, notStated } }: RoleWarningsProps) {
	const warnings = [
		!openChecked && <Trans key="open">The posting's page couldn't be read, so it may have closed.</Trans>,
		notStated.includes("employerPage") && (
			<Trans key="employer">The employer's own page for this role wasn't found.</Trans>
		),
	].filter(Boolean);
	if (!warnings.length) return null;
	return (
		<div className="grid gap-1 text-warn-text">
			{warnings.map((warning, index) => (
				<p key={index} className="flex items-start gap-1.5">
					<Icon name="warning-circle" size={16} className="mt-px shrink-0" />
					<span>{warning}</span>
				</p>
			))}
		</div>
	);
}

type RoleScoreDetailsProps = { reading: RoleReading };

/** Why a role scored what it did: the note, the strengths with the facts behind them, and the gaps. */
export function RoleScoreDetails({ reading: { note = "", strengths = [], gaps = [] } }: RoleScoreDetailsProps) {
	const noteRef = useRef<HTMLParagraphElement>(null);
	const [all, setAll] = useState(false);
	const clamped = useClamped(noteRef, note, all);
	const facts = useQuery(orpc.career.facts.queryOptions({ input: { applicationId: null, all: true } }));
	// A fact deleted or switched off since the search isn't shown.
	const active = new Map(facts.data?.filter((fact) => fact.status === "active").map((fact) => [fact.id, fact.text]));
	const long = clamped || strengths.length > LINES_SHOWN || gaps.length > LINES_SHOWN;
	const shown = <T,>(lines: T[]) => (all ? lines : lines.slice(0, LINES_SHOWN));

	return (
		<>
			{note && (
				<p
					ref={noteRef}
					className={cn("max-w-[68ch] text-sm/5 [overflow-wrap:anywhere] text-ink", !all && "line-clamp-5")}
				>
					{note}
				</p>
			)}
			{(strengths.length > 0 || gaps.length > 0) && (
				<div className="grid gap-x-8 gap-y-3 [overflow-wrap:anywhere] sm:grid-cols-2">
					{strengths.length > 0 && (
						<section className="grid content-start gap-1.5">
							<h3 className="font-semibold text-ink">
								<Trans>Strengths</Trans>
							</h3>
							<ul className="grid gap-1.5">
								{shown(strengths).map(({ text, factIds }, index) => (
									<li key={index} className="grid">
										<span>{text}</span>
										{factIds.map((id) => {
											const fact = active.get(id);
											return (
												fact && (
													<Link
														key={id}
														to="/dashboard/career/knowledge/facts"
														search={{ highlight: id }}
														className="w-fit text-ink-3 underline underline-offset-2 hover:text-ink"
													>
														{fact}
													</Link>
												)
											);
										})}
									</li>
								))}
							</ul>
						</section>
					)}
					{gaps.length > 0 && (
						<section className="grid content-start gap-1.5">
							<h3 className="font-semibold text-ink">
								<Trans>Gaps</Trans>
							</h3>
							<ul className="grid gap-1.5">
								{shown(gaps).map((gap, index) => (
									<li key={index}>{gap}</li>
								))}
							</ul>
						</section>
					)}
				</div>
			)}
			{(long || all) && (
				<button
					type="button"
					aria-expanded={all}
					className="touch-target relative w-fit font-medium text-accent-text hover:underline"
					onClick={() => setAll((current) => !current)}
				>
					{all ? <Trans>Show less</Trans> : <Trans>Show all</Trans>}
				</button>
			)}
		</>
	);
}
