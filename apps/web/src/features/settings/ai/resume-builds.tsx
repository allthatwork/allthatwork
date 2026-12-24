import type {
	BuildConnection,
	BuildLineup,
	BuildReviewer,
	BuildRunReview,
	SavedGone,
} from "@reactive-resume/ai/build-models";
import type { BuildModels } from "@reactive-resume/schema/career";
import type { ReactNode } from "react";
import { i18n } from "@lingui/core";
import { plural, t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";
import { useId } from "react";
import {
	AUTO_REVIEWERS_MAX,
	buildLineup,
	reviewerLetter,
	runReviewers,
	savedGone,
} from "@reactive-resume/ai/build-models";
import { BUILD_MODELS_LIST_MAX } from "@reactive-resume/schema/career";
import { Badge } from "@reactive-resume/ui/components/badge";
import { Icon } from "@reactive-resume/ui/components/icon";
import { IconButton } from "@reactive-resume/ui/components/icon-button";
import { SegmentedControl, SegmentedControlItem } from "@reactive-resume/ui/components/segmented-control";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { cn } from "@reactive-resume/utils/style";
import { useHasUsableAiProvider } from "../integrations/hooks/use-has-usable-ai-provider";
import { SettingsRow, SettingsSection, subRowClassName } from "../section";
import { BuiltInBuildsRow } from "./built-in-builds";
import { providerLabel } from "./catalog";
import { ListRow } from "@/components/calm/list-row";
import { Combobox } from "@/components/ui/combobox";
import { useProfile } from "@/features/career/knowledge/preferences";
import { RESUME_RULES_ANCHOR } from "@/features/career/knowledge/resume-rules/section";

type Mode = BuildModels["mode"];

/** Wider than a settings picker, to fit "Connection · model"; beside its row's buttons on phones. */
const pickerClassName = "w-[300px] max-sm:w-auto max-sm:min-w-0 max-sm:flex-1";
const subRow = cn(subRowClassName, "max-sm:flex-wrap max-sm:gap-x-2 max-sm:gap-y-1.5 max-sm:py-2");
const subText = "flex min-w-0 flex-1 flex-col max-sm:basis-full";
const subTitle = "text-sm/5 font-medium text-ink";
// Long connection names and model ids wrap instead of widening the page.
const quiet = "mt-1 text-[13px]/[18px] [overflow-wrap:anywhere] text-ink-3";

const name = (connection: BuildConnection) => <b className="font-semibold text-ink">{connection.label}</b>;
const option = (connection: BuildConnection) => ({
	value: connection.id,
	label: `${connection.label} · ${connection.model}`,
});

/** Settings → AI → Resume builds: which connections write a resume package and which review it. */
export function ResumeBuildsSection() {
	const { usableProviders, providers, isUnavailable } = useHasUsableAiProvider();
	const { profile, save } = useProfile();
	// Never show a lineup that wasn't read from the saved choice and the account's connections.
	if (!profile || isUnavailable) return null;
	// The server's own connection goes by its provider here, as it does under Connections.
	const connections = usableProviders.map(({ id, label, model, managed, provider }) => ({
		id,
		label: managed ? providerLabel(provider) : label,
		model,
	}));
	const defaultId = providers.find((provider) => provider.isDefault)?.id;
	const choice = profile.buildModels;
	const lineup = buildLineup({ connections, defaultId, choice });
	const set = (next: BuildModels) => save({ buildModels: next });
	// With one connection or none the mode's own rows aren't shown, so its gone rows are listed on their own.
	const goneRows =
		connections.length > 1 ? null : (
			<GoneRows
				connections={connections}
				choice={choice}
				gone={savedGone(connections, choice)}
				writerId={lineup?.writer.id}
				set={set}
			/>
		);

	return (
		<SettingsSection title={<Trans>Resume builds</Trans>}>
			<BuiltInBuildsRow
				on={profile.builtInBuilds}
				hasConnection={connections.length > 0}
				onChange={(on) => save({ builtInBuilds: on })}
			/>
			{lineup ? (
				<Builds
					connections={connections}
					choice={choice}
					lineup={lineup}
					set={set}
					auto={() => buildLineup({ connections, defaultId, choice: { mode: "auto" } }) ?? lineup}
					goneRows={goneRows}
				/>
			) : (
				<>
					<SettingsRow
						title={<Trans>Writer and reviewers</Trans>}
						description={
							<Trans>
								Nothing to set up. When you add a connection, {ASSISTANT_NAME} picks the writer and the reviewers from
								it and says here what it picked.
							</Trans>
						}
					/>
					{goneRows}
				</>
			)}
			<ListRow
				render={<Link to="/dashboard/career/knowledge/preferences" hash={RESUME_RULES_ANCHOR} />}
				title={<Trans>Resume rules</Trans>}
				subtitle={
					<Trans>
						What {ASSISTANT_NAME} follows in every resume build: the resume it starts from, phrases it can't use, word
						limits and more.
					</Trans>
				}
				wrap
				caret
			/>
		</SettingsSection>
	);
}

type BuildsProps = {
	connections: BuildConnection[];
	choice: BuildModels;
	lineup: BuildLineup;
	set: (next: BuildModels) => void;
	/** The automatic lineup, which Choose myself starts from. */
	auto: () => BuildLineup;
	/** Saved rows whose connection is gone, shown when the mode's own rows aren't. */
	goneRows: ReactNode;
};

function Builds({ connections, choice, lineup, set, auto, goneRows }: BuildsProps) {
	const titleId = useId();
	// With one connection there is nothing to choose, whatever was saved.
	const view: Mode = connections.length > 1 ? choice.mode : "auto";
	const descriptions: Record<Mode, string> = {
		auto:
			connections.length > 1
				? t`${ASSISTANT_NAME} picks them from your connections.`
				: t`You have one connection, so there is nothing to choose.`,
		one: t`One model writes and reviews. Each change saves at once.`,
		manual: t`You choose. It starts from what ${ASSISTANT_NAME} picked, and each change saves at once.`,
	};
	const choose = (mode: Mode) => {
		if (mode !== "manual" || choice.reviewers?.length) return set({ ...choice, mode });
		const picked = auto();
		set({
			...choice,
			mode,
			writer: picked.writer.id,
			// The saved lists are bounded; past it the rest of the connections simply aren't fallbacks.
			fallbacks: picked.fallbacks.slice(0, BUILD_MODELS_LIST_MAX).map((connection) => connection.id),
			reviewers: picked.reviewers.slice(0, BUILD_MODELS_LIST_MAX).map((reviewer) => reviewer.connection.id),
		});
	};

	return (
		<>
			<SettingsRow
				className="items-start border-b-0 max-sm:flex-wrap max-sm:[&>span:first-child]:basis-full max-sm:[&>span:last-child]:w-full max-sm:[&>span:last-child>span]:w-full"
				title={<span id={titleId}>{t`Writer and reviewers`}</span>}
				description={descriptions[view]}
			>
				{connections.length > 1 && (
					<SegmentedControl
						aria-labelledby={titleId}
						value={view}
						className="max-sm:flex max-sm:w-full"
						onValueChange={(mode) => choose(mode as Mode)}
					>
						<SegmentedControlItem value="auto">
							<Trans>{ASSISTANT_NAME} picks</Trans>
						</SegmentedControlItem>
						<SegmentedControlItem value="one">
							<Trans>One model</Trans>
						</SegmentedControlItem>
						<SegmentedControlItem value="manual">
							<Trans>Choose myself</Trans>
						</SegmentedControlItem>
					</SegmentedControl>
				)}
			</SettingsRow>
			{goneRows}
			{view === "auto" && <Picked lineup={lineup} />}
			{view === "one" && <OneModel connections={connections} choice={choice} lineup={lineup} set={set} />}
			{view === "manual" && <Manual connections={connections} choice={choice} lineup={lineup} set={set} />}
		</>
	);
}

type VerdictProps = { independent: boolean; children: ReactNode };

function Verdict({ independent, children }: VerdictProps) {
	return (
		<p role="status" className="mt-3 text-[13px]/[22px] [overflow-wrap:anywhere] text-ink-2">
			{independent ? (
				<Badge variant="accent" className="me-2 align-middle">
					<Icon name="check" />
					<Trans>Independent review</Trans>
				</Badge>
			) : (
				<Badge variant="warn" className="me-2 align-middle">
					<Icon name="warning" />
					<Trans>Not independent</Trans>
				</Badge>
			)}
			<span>{children}</span>
		</p>
	);
}

const ownLook = () =>
	t`A second look by the same model, not an independent review. It carries this label on every build.`;

/** When a review round counts, from the lineup's quorum. */
function roundLine(lineup: Pick<BuildLineup, "reviewers" | "quorum">) {
	const reviewers = lineup.reviewers.length;
	if (lineup.quorum === reviewers)
		return reviewers === 1
			? t`With one reviewer, it must answer before the review round counts.`
			: t`With two reviewers, both must answer before the review round counts.`;
	const answered = countWord(lineup.quorum);
	const total = countWord(reviewers);
	// How many must answer, and nothing about what a provider's limit can or can't block.
	return t`The review round counts once ${answered} of the ${total} reviewers have answered.`;
}

/** "two", "three": the mockup's words for small counts, digits past ten. */
const countWord = (count: number) =>
	plural(count, {
		1: "one",
		2: "two",
		3: "three",
		4: "four",
		5: "five",
		6: "six",
		7: "seven",
		8: "eight",
		9: "nine",
		10: "ten",
		other: "#",
	});

/** "Two" at the start of a sentence. */
const CountWord = (count: number) =>
	plural(count, {
		1: "One",
		2: "Two",
		3: "Three",
		4: "Four",
		5: "Five",
		6: "Six",
		7: "Seven",
		8: "Eight",
		9: "Nine",
		10: "Ten",
		other: "#",
	});

/** Names in a list, each in bold: "A, B and C". */
function names(connections: BuildConnection[]) {
	const parts = new Intl.ListFormat(i18n.locale, { type: "conjunction" }).formatToParts(
		connections.map((connection) => connection.id),
	);
	return parts.map((part, i) => {
		const connection = part.type === "element" ? connections.find((item) => item.id === part.value) : undefined;
		return <span key={i}>{connection ? name(connection) : part.value}</span>;
	});
}

/** What happens when the writer is at its limit: the fallbacks in order, and who reviews then. */
type LineupProps = { lineup: BuildLineup };

function FallbackLine({ lineup }: LineupProps) {
	const writer = name(lineup.writer);
	const [first, ...rest] = lineup.fallbacks;
	if (!first)
		return (
			<p className={quiet}>
				<Trans>There is no fallback. If {writer} is at its limit, the build pauses and resumes later.</Trans>
			</p>
		);
	const next = name(first);
	const then = names(rest);
	const order = rest.length ? (
		<Trans>
			If {writer} is at its limit, {next} writes instead, then {then}.
		</Trans>
	) : (
		<Trans>
			If {writer} is at its limit, {next} writes instead.
		</Trans>
	);
	if (!lineup.fallbackSkipsOwnReview) return <p className={quiet}>{order}</p>;
	// Who reviews each fallback's draft comes from the run function, so every sentence holds for every writer.
	const runs = lineup.fallbacks.map((fallback) => ({ fallback, run: runReviewers(lineup, fallback) }));
	const dropsOne = runs.every(({ run }) => !run.waitsForWriter && run.reviewers.length === lineup.reviewers.length - 1);
	if (dropsOne)
		return (
			<p className={quiet}>
				{order}{" "}
				{lineup.reviewers.length > 2 ? (
					<Trans>When a fallback writes, its own review is left out of that run and the others still review.</Trans>
				) : (
					<Trans>When a fallback writes, its own review is left out of that run and the other one still reviews.</Trans>
				)}
			</p>
		);
	if (runs.length === 1 && runs[0]?.run.waitsForWriter)
		return (
			<p className={quiet}>
				<Trans>
					If {writer} is at its limit, {next} writes instead and does not review its own draft. {writer} reviews it once
					it is back.
				</Trans>
			</p>
		);
	return (
		<>
			<p className={quiet}>{order}</p>
			{runs.map(({ fallback, run }) => (
				<p key={fallback.id} className={quiet}>
					<RunLine writer={lineup.writer} fallback={fallback} run={run} />
				</p>
			))}
		</>
	);
}

type RunLineProps = { writer: BuildConnection; fallback: BuildConnection; run: BuildRunReview };

/** Who reviews when one fallback writes. */
function RunLine({ writer, fallback, run }: RunLineProps) {
	const first = name(writer);
	const wrote = name(fallback);
	const reviewers = names(run.reviewers.map((reviewer) => reviewer.connection));
	// A wait only happens when nothing on the first writer's model is left, so that review is always independent.
	if (run.waitsForWriter)
		return (
			<Trans>
				When {wrote} writes, it doesn't review its own draft: the build waits for {first} to come back and review it.
			</Trans>
		);
	if (run.reviewers.length === 1 && run.reviewers[0]?.connection.id === fallback.id)
		return <Trans>When {wrote} writes, it reviews its own draft in its model's seat, labelled not independent.</Trans>;
	if (!run.independent)
		return run.reviewers.length === 1 ? (
			<Trans>
				When {wrote} writes, {reviewers} reviews it, labelled not independent.
			</Trans>
		) : (
			<Trans>
				When {wrote} writes, {reviewers} review it, some labelled not independent.
			</Trans>
		);
	return run.reviewers.length === 1 ? (
		<Trans>
			When {wrote} writes, {reviewers} reviews it.
		</Trans>
	) : (
		<Trans>
			When {wrote} writes, {reviewers} review it.
		</Trans>
	);
}

/** The automatic mode: what was picked and why, in sentences. */
function Picked({ lineup }: LineupProps) {
	const writer = name(lineup.writer);
	const reviewers = lineup.reviewers.map((reviewer) => reviewer.connection);
	const [a, b, c] = reviewers.map(name);
	const writes = lineup.writerIsDefault ? (
		<Trans>{writer} writes, because it is your default connection.</Trans>
	) : (
		<Trans>{writer} writes, because your default connection is switched off or not working.</Trans>
	);
	const each = lineup.models === reviewers.length + 1;
	const say = !lineup.independent ? (
		<Trans>{writer} writes the draft and then reviews it once, because it is the only model you have set up.</Trans>
	) : reviewers.length === 1 ? (
		<>
			{writes} <Trans>{a} reviews the draft blind. It is your only other model, so there is one review.</Trans>
		</>
	) : reviewers.length === 2 ? (
		<>
			{writes}{" "}
			<Trans>
				{a} and {b} each review the draft blind, one review for each of your other models.
			</Trans>
		</>
	) : each ? (
		<>
			{writes}{" "}
			<Trans>
				{a}, {b} and {c} each review the draft blind, one review for each of your other models.
			</Trans>
		</>
	) : (
		<>
			{writes}{" "}
			<Trans>
				{a}, {b} and {c} each review the draft blind.
			</Trans>
		</>
	);
	const verdict = !lineup.independent
		? ownLook()
		: plural(reviewers.length, {
				1: `One review. ${ASSISTANT_NAME} never runs two reviews on the same model, so two models give one.`,
				2: `Two reviews. ${ASSISTANT_NAME} never runs two reviews on the same model, so three models give two.`,
				3: "Three reviews. No reviewer shares a model with the writer or with another reviewer.",
				other: "# reviews. No reviewer shares a model with the writer or with another reviewer.",
			});
	const models = countWord(lineup.models);
	const most = countWord(AUTO_REVIEWERS_MAX);
	const more = !lineup.independent
		? t`Add a connection on another model and ${ASSISTANT_NAME} uses it for an independent review.`
		: reviewers.length === 1
			? t`Each model you add gives one more review, up to ${most}.`
			: reviewers.length === 2
				? t`Add a connection on a fourth model to get a third review.`
				: each
					? null
					: t`${ASSISTANT_NAME} picks up to ${most} reviewers. You have ${models} models, so it uses ${most}, and you can add more under Choose myself.`;
	return (
		<div className="pt-0.5 pb-1.5">
			<p className="text-[15px]/6 [overflow-wrap:anywhere] text-ink-2">{say}</p>
			<Verdict independent={lineup.independent}>{verdict}</Verdict>
			<FallbackLine lineup={lineup} />
			{lineup.independent && <p className={quiet}>{roundLine(lineup)}</p>}
			{more && <p className={quiet}>{more}</p>}
		</div>
	);
}

type ChoiceProps = {
	connections: BuildConnection[];
	choice: BuildModels;
	lineup: BuildLineup;
	set: (next: BuildModels) => void;
};

const Gone = () => (
	<span className="text-[13px]/[18px] text-warn-text">
		<Trans>This connection is gone. Pick another.</Trans>
	</span>
);

/** One model: one picker, preselected with the default connection. */
function OneModel({ connections, choice, lineup, set }: ChoiceProps) {
	const id = useId();
	return (
		<>
			<div className={subRow}>
				<span className={subText}>
					<label htmlFor={id} className={subTitle}>
						<Trans>Model</Trans>
					</label>
					<span className="text-[13px]/[18px] text-ink-3">
						<Trans>Writes the draft, then reviews it once.</Trans>
					</span>
					{lineup.gone.one && <Gone />}
				</span>
				<Combobox
					id={id}
					aria-label={t`Model`}
					className={pickerClassName}
					showClear={false}
					options={connections.map(option)}
					value={lineup.gone.one ? null : lineup.writer.id}
					onValueChange={(next) => next && set({ ...choice, one: next })}
				/>
			</div>
			<div className="pt-0.5 pb-1.5">
				<Verdict independent={lineup.independent}>{ownLook()}</Verdict>
				<p className={quiet}>
					<Trans>One model and one review, so a build uses fewer requests and finishes sooner.</Trans>
				</p>
				<FallbackLine lineup={lineup} />
			</div>
		</>
	);
}

type GoneRowsProps = {
	connections: BuildConnection[];
	choice: BuildModels;
	gone: SavedGone;
	/** The writer the lineup actually uses, which may stand in for a gone one. */
	writerId: string | undefined;
	set: (next: BuildModels) => void;
};

/** Each saved choice whose connection was deleted or switched off: its row, an empty picker and the line. */
function GoneRows({ connections, choice, gone, writerId, set }: GoneRowsProps) {
	const id = useId();
	const replace = (list: string[] | undefined, index: number, next: string) =>
		(list ?? []).map((item, k) => (k === index ? next : item));
	const rows: { key: string; label: string; apply: (next: string) => BuildModels }[] = [
		...(gone.one ? [{ key: "one", label: t`Model`, apply: (next: string) => ({ ...choice, one: next }) }] : []),
		...(gone.writer
			? [
					{
						key: "writer",
						label: t`Writer`,
						// The writer is never also a fallback, as in Choose myself.
						apply: (next: string) => ({
							...choice,
							writer: next,
							fallbacks: (choice.fallbacks ?? []).filter((fallback) => fallback !== next),
						}),
					},
				]
			: []),
		...gone.fallbacks.map((index) => {
			const position = index + 1;
			return {
				key: `fallback-${index}`,
				label: t`Fallback ${position}`,
				// A connection that already writes or stands by fills the row by taking its place, never twice.
				apply: (next: string) => ({
					...choice,
					fallbacks:
						next === choice.writer || next === writerId || choice.fallbacks?.includes(next)
							? (choice.fallbacks ?? []).filter((_, k) => k !== index)
							: replace(choice.fallbacks, index, next),
				}),
			};
		}),
		...gone.reviewers.map((index) => {
			const letter = reviewerLetter(index);
			return {
				key: `reviewer-${index}`,
				label: t`Reviewer ${letter}`,
				apply: (next: string) => ({ ...choice, reviewers: replace(choice.reviewers, index, next) }),
			};
		}),
	];
	return rows.map((row) => (
		<div key={row.key} className={subRow}>
			<span className={subText}>
				<label htmlFor={`${id}-${row.key}`} className={subTitle}>
					{row.label}
				</label>
				<Gone />
			</span>
			<Combobox
				id={`${id}-${row.key}`}
				aria-label={row.label}
				className={pickerClassName}
				showClear={false}
				options={connections.map(option)}
				value={null}
				onValueChange={(next) => next && set(row.apply(next))}
			/>
		</div>
	));
}

function reason(reviewer: BuildReviewer | undefined) {
	const same = reviewer?.sameModelAs;
	if (!same) return null;
	if (same.role === "writer") return t`Same model as the writer`;
	const letter = same.letter;
	return t`Same model as reviewer ${letter}`;
}

/** Choose myself: the writer, the fallback order, and the reviewers, a list of any length. */
function Manual({ connections, choice, lineup, set }: ChoiceProps) {
	const id = useId();
	const usable = (connectionId: string) => connections.find((connection) => connection.id === connectionId);
	const writerGone = lineup.gone.writer;
	// When the saved lineup can't run as saved, the screen says which connection writes instead.
	const standIn = lineup.mode === "manual" && lineup.writer.id !== choice.writer ? name(lineup.writer) : null;
	// A fallback that was deleted or switched off keeps its place, with an empty picker, until another is picked.
	const fallbacks = choice.fallbacks ?? [];
	const saved = choice.reviewers ?? [];
	// One role each: never offer a connection that already writes, the stand-in writer included, or stands by.
	const free = connections.filter(
		(connection) =>
			connection.id !== choice.writer && connection.id !== lineup.writer.id && !fallbacks.includes(connection.id),
	);
	const setFallbacks = (next: string[]) => set({ ...choice, fallbacks: next });
	const move = (from: number, to: number) => {
		const next = [...fallbacks];
		next.splice(to, 0, ...next.splice(from, 1));
		setFallbacks(next);
	};
	const setReviewers = (next: string[]) => set({ ...choice, reviewers: next });
	const independent = lineup.reviewers.filter((reviewer) => !reviewer.sameModelAs).length;
	const total = lineup.reviewers.length;
	const reviews = countWord(total);
	const Independent = CountWord(independent);
	const Total = CountWord(total);
	const verdict =
		independent === total
			? total === 1
				? t`One review. No reviewer shares a model with the writer.`
				: t`${Total} reviews. No reviewer shares a model with the writer or with another reviewer.`
			: total === 1
				? t`The one review is not independent. It still runs, labelled.`
				: independent === 0
					? t`None of the ${reviews} reviews is independent. They still run, each labelled.`
					: total - independent === 1
						? plural(independent, {
								one: `${Independent} of ${reviews} reviews is independent. The review still runs, with the other one labelled.`,
								other: `${Independent} of ${reviews} reviews are independent. The review still runs, with the other one labelled.`,
							})
						: plural(independent, {
								one: `${Independent} of ${reviews} reviews is independent. The review still runs, with the others labelled.`,
								other: `${Independent} of ${reviews} reviews are independent. The review still runs, with the others labelled.`,
							});

	return (
		<>
			<div className={subRow}>
				<span className={subText}>
					<label htmlFor={id} className={subTitle}>
						<Trans>Writer</Trans>
					</label>
					<span className="text-[13px]/[18px] text-ink-3">
						<Trans>Drafts the resume package.</Trans>
					</span>
					{writerGone && <Gone />}
					{standIn && (
						<span className="text-[13px]/[18px] [overflow-wrap:anywhere] text-ink-3">
							<Trans>{standIn} writes until you pick another.</Trans>
						</span>
					)}
				</span>
				<Combobox
					id={id}
					aria-label={t`Writer`}
					className={pickerClassName}
					showClear={false}
					options={connections.map(option)}
					value={writerGone ? null : (choice.writer ?? lineup.writer.id)}
					onValueChange={(next) =>
						next &&
						set({
							...choice,
							writer: next,
							fallbacks: (choice.fallbacks ?? []).filter((fallback) => fallback !== next),
						})
					}
				/>
				{/* Keeps the writer's picker in line with the reviewers' pickers, which have a remove button after them. */}
				<span aria-hidden className="w-7 shrink-0 max-sm:hidden" />
			</div>
			<div className={cn(subRowClassName, "min-h-0 pt-3.5 pb-1")}>
				<span className={subText}>
					<span className={subTitle}>
						<Trans>Fallback order</Trans>
					</span>
					<span className="max-w-[520px] text-[13px]/[18px] text-ink-3">
						<Trans>
							Tried in this order when the writer is at its limit. When a fallback writes, a review on its model is
							labelled not independent.
						</Trans>
					</span>
				</span>
			</div>
			{fallbacks.map((fallbackId, i) => {
				const fallback = lineup.gone.fallbacks.includes(i) ? undefined : usable(fallbackId);
				const position = i + 1;
				const label = fallback?.label ?? t`fallback ${position}`;
				return (
					<div key={`${i}-${fallbackId}`} className={cn(subRowClassName, !fallback && "max-sm:flex-wrap max-sm:py-2")}>
						<span
							aria-hidden
							className="grid size-6 shrink-0 place-items-center rounded-xs bg-sunken text-xs font-semibold text-ink-2"
						>
							{position}
						</span>
						{fallback ? (
							<span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 [overflow-wrap:anywhere] max-sm:flex-col max-sm:items-start">
								{/* The row has no picker to show the whole name, so a long name or model id wraps in its column. */}
								<span className="max-w-full min-w-0 font-medium text-ink">{fallback.label}</span>
								<code className="max-w-full min-w-0 font-mono text-xs text-ink-3">{fallback.model}</code>
							</span>
						) : (
							<span className="flex min-w-0 flex-1 flex-col gap-1 max-sm:order-2 max-sm:basis-full">
								<Combobox
									aria-label={t`Fallback ${position}`}
									// In this column the picker keeps its height on phones, where the shared class makes it grow sideways.
									className={cn(pickerClassName, "max-sm:w-full max-sm:flex-none")}
									showClear={false}
									options={free.map(option)}
									value={null}
									onValueChange={(next) => next && setFallbacks(fallbacks.map((item, k) => (k === i ? next : item)))}
								/>
								<Gone />
							</span>
						)}
						<span className="flex shrink-0 gap-0.5 max-sm:ms-auto">
							<IconButton
								icon="arrow-up"
								size="icon-sm"
								className="max-sm:size-9"
								label={t`Move ${label} up`}
								disabled={i === 0}
								onClick={() => move(i, i - 1)}
							/>
							<IconButton
								icon="arrow-down"
								size="icon-sm"
								className="max-sm:size-9"
								label={t`Move ${label} down`}
								disabled={i === fallbacks.length - 1}
								onClick={() => move(i, i + 1)}
							/>
							<IconButton
								icon="x"
								size="icon-sm"
								className="max-sm:size-9"
								label={t`Remove ${label} from the fallback order`}
								onClick={() => setFallbacks(fallbacks.filter((_, k) => k !== i))}
							/>
						</span>
					</div>
				);
			})}
			{free.length && fallbacks.length < BUILD_MODELS_LIST_MAX ? (
				<div className={subRowClassName}>
					<span
						aria-hidden
						className="grid size-6 shrink-0 place-items-center rounded-xs text-ink-3 outline-1 -outline-offset-1 outline-line-2 outline-dashed"
					>
						<Icon name="plus" size={14} />
					</span>
					<Combobox
						aria-label={t`Add a fallback`}
						placeholder={t`Add a fallback`}
						className={pickerClassName}
						showClear={false}
						options={free.map(option)}
						value={null}
						onValueChange={(next) => {
							if (next) setFallbacks([...fallbacks, next]);
						}}
					/>
				</div>
			) : (
				!fallbacks.length && (
					<p className={cn(subRowClassName, "min-h-0 py-1.5 text-[13px]/[18px] text-ink-3")}>
						<Trans>
							No other connection to fall back on. If the writer is at its limit, the build pauses and resumes later.
						</Trans>
					</p>
				)
			)}
			<div className={cn(subRowClassName, "min-h-0 pt-3.5 pb-1")}>
				<span className={subText}>
					<span className={subTitle}>
						<Trans>Reviewers</Trans>
					</span>
					<span className="max-w-[520px] text-[13px]/[18px] text-ink-3">
						<Trans>
							As many as you like, from one up. Each scores the draft blind. A review is independent when its model is
							not the writer's and not an earlier reviewer's.
						</Trans>
					</span>
				</span>
			</div>
			{saved.map((reviewerId, i) => {
				const letter = reviewerLetter(i);
				const gone = lineup.gone.reviewers.includes(i);
				const why = gone ? null : reason(lineup.reviewers.find((reviewer) => reviewer.letter === letter));
				const pickerId = `${id}-reviewer-${i}`;
				return (
					<div key={i} className={subRow}>
						<span className={cn(subText, "max-sm:basis-0")}>
							<label htmlFor={pickerId} className={subTitle}>
								<Trans>Reviewer {letter}</Trans>
							</label>
							{gone && <Gone />}
							{why && (
								<span className="flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5">
									<Badge variant="warn">
										<Icon name="warning" />
										<Trans>Not independent</Trans>
									</Badge>
									<span className="text-[13px]/[18px] text-ink-3">{why}</span>
								</span>
							)}
						</span>
						<Combobox
							id={pickerId}
							aria-label={t`Reviewer ${letter}`}
							className={cn(pickerClassName, "max-sm:order-2 max-sm:basis-full")}
							showClear={false}
							options={connections.map(option)}
							value={gone ? null : reviewerId}
							onValueChange={(next) => next && setReviewers(saved.map((item, k) => (k === i ? next : item)))}
						/>
						<IconButton
							icon="x"
							size="icon-sm"
							// On phones it sits beside the reviewer's name, so the picker gets the whole width.
							className="max-sm:order-1 max-sm:size-9"
							label={t`Remove reviewer ${letter}`}
							// The last reviewer that still works stays, so a removal never leaves the lineup without one.
							disabled={saved.length === 1 || (!gone && lineup.mode === "manual" && lineup.reviewers.length === 1)}
							onClick={() => setReviewers(saved.filter((_, k) => k !== i))}
						/>
					</div>
				);
			})}
			{/* The saved list has a storage bound nobody reaches; at it, adding stops instead of failing to save. */}
			{saved.length < BUILD_MODELS_LIST_MAX && (
				<div className={subRowClassName}>
					<span
						aria-hidden
						className="grid size-6 shrink-0 place-items-center rounded-xs text-ink-3 outline-1 -outline-offset-1 outline-line-2 outline-dashed"
					>
						<Icon name="plus" size={14} />
					</span>
					<Combobox
						aria-label={t`Add a reviewer`}
						placeholder={t`Add a reviewer`}
						className={pickerClassName}
						showClear={false}
						options={connections.map(option)}
						value={null}
						onValueChange={(next) => next && setReviewers([...saved, next])}
					/>
				</div>
			)}
			<p className={cn(subRowClassName, "min-h-0 pt-1.5 pb-1 text-[13px]/[18px] text-ink-3")}>
				<Trans>Each reviewer adds one request per review round, so a long list costs more.</Trans>
			</p>
			{/* With no saved reviewer left, the automatic lineup is the one used, so that is what the group says. */}
			{lineup.mode === "manual" ? (
				<div className="pt-0.5 pb-1.5">
					<Verdict independent={lineup.independent}>{verdict}</Verdict>
					<p className={quiet}>{roundLine(lineup)}</p>
				</div>
			) : (
				<>
					<p className={cn(quiet, "mt-2")}>
						<Trans>No saved reviewer is left, so the lineup {ASSISTANT_NAME} picks runs until you pick one.</Trans>
					</p>
					<Picked lineup={lineup} />
				</>
			)}
		</>
	);
}
