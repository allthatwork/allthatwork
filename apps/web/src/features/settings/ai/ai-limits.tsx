import type { AiLimits } from "@reactive-resume/schema/career";
import type { ReactNode } from "react";
import { t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useId, useState } from "react";
import { aiLimitsSchema } from "@reactive-resume/schema/career";
import { Button } from "@reactive-resume/ui/components/button";
import { Input } from "@reactive-resume/ui/components/input";
import { Spinner } from "@reactive-resume/ui/components/spinner";
import { toast } from "@reactive-resume/ui/components/toast";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { cn } from "@reactive-resume/utils/style";
import { SettingsSection } from "../section";
import { BudgetMeter } from "@/features/career/knowledge/budget";
import { getOrpcErrorMessage } from "@/libs/error-message";
import { orpc } from "@/libs/orpc/client";

const DEFAULTS = aiLimitsSchema.parse({});
type Field = keyof AiLimits;

const bounds = (field: Field) => {
	const inner = aiLimitsSchema.shape[field].unwrap();
	const shape = "minValue" in inner ? inner : inner.unwrap();
	return { min: shape.minValue ?? 0, max: shape.maxValue ?? Number.MAX_SAFE_INTEGER };
};

type Blank = { placeholder: string; hint: string };

type LimitSpec = { name: Field; label: ReactNode; unit: string; blank?: Blank };
type LimitGroup = { legend: ReactNode; description?: ReactNode; limits: LimitSpec[] };

export function AiLimitsSection() {
	const { flags } = useRouteContext({ strict: false });
	const characters = t`characters`;
	const seconds = t`seconds`;
	const requirements = t`requirements`;
	const calls = t`calls`;
	const tokens = t`tokens`;
	const automatic = t`Automatic`;
	const providerDefault = { placeholder: t`Provider default`, hint: t`Blank uses your provider's default.` };
	// On a server without built-in builds these limits do nothing.
	const buildLimits: LimitGroup[] = flags?.builtInBuilds
		? [
				{
					legend: <Trans>Resume builds</Trans>,
					description: (
						<Trans>Applies to each AI call a resume build makes. Raise the time limit for a slow local model.</Trans>
					),
					limits: [
						{
							name: "buildCallTimeoutSeconds",
							label: <Trans>Time limit for one build call</Trans>,
							unit: seconds,
						},
						{
							name: "buildOutputTokens",
							label: <Trans>Length of each build call's answer</Trans>,
							unit: tokens,
							blank: providerDefault,
						},
						{ name: "buildPostingChars", label: <Trans>Posting in each build call</Trans>, unit: characters },
						{ name: "buildFactChars", label: <Trans>Facts in each build call</Trans>, unit: characters },
						{ name: "buildStoryChars", label: <Trans>Stories in each build call</Trans>, unit: characters },
					],
				},
			]
		: [];

	return (
		<SettingsSection
			id="ai-limits"
			title={<Trans>AI limits</Trans>}
			description={
				<Trans>
					How much of your switched-on Knowledge goes with each AI request, and how long a request may run. The defaults
					suit fast models with small context windows; raise them for models that can read more or need more time.
					Larger Knowledge limits send more of your Knowledge to your AI provider.
				</Trans>
			}
		>
			<BudgetMeter bare />
			<AiLimitsForm
				groups={[
					{
						legend: ASSISTANT_NAME,
						limits: [
							{ name: "coachFacts", label: <Trans>Facts shared with each message</Trans>, unit: t`facts` },
							{ name: "coachStories", label: <Trans>Stories shared with each message</Trans>, unit: t`stories` },
							{
								name: "searchFactChars",
								label: <Trans>Facts returned by one knowledge search</Trans>,
								unit: characters,
							},
							{
								name: "searchStoryChars",
								label: <Trans>Stories returned by one knowledge search</Trans>,
								unit: characters,
							},
							{
								name: "coachApplications",
								label: <Trans>Applications {ASSISTANT_NAME} can list</Trans>,
								unit: t`applications`,
							},
							{
								name: "coachInterviews",
								label: <Trans>Interview debriefs {ASSISTANT_NAME} can read</Trans>,
								unit: t`interviews`,
							},
						],
					},
					{
						legend: <Trans>Application actions</Trans>,
						description: (
							<Trans>
								Fit, Apply, Prepare, Practise, Debrief and Messages. Facts that best match the posting go in first.
							</Trans>
						),
						limits: [
							{ name: "actionFactChars", label: <Trans>Facts in each action</Trans>, unit: characters },
							{ name: "actionStoryChars", label: <Trans>Stories in each action</Trans>, unit: characters },
							{ name: "actionPostingChars", label: <Trans>Posting in each action</Trans>, unit: characters },
							{
								name: "actionRequirementChars",
								label: <Trans>Requirements in each action</Trans>,
								unit: characters,
							},
							{ name: "actionNotesChars", label: <Trans>Your notes in each action</Trans>, unit: characters },
							{
								name: "actionSearchNotesChars",
								label: <Trans>Job search notes in each action</Trans>,
								unit: characters,
							},
							{
								name: "actionTargetingNotesChars",
								label: <Trans>Targeting note in each action</Trans>,
								unit: characters,
							},
							{ name: "actionContactChars", label: <Trans>Contacts in each action</Trans>, unit: characters },
							{ name: "actionResumeChars", label: <Trans>Resume in each action</Trans>, unit: characters },
							{ name: "actionLetterChars", label: <Trans>Cover letter in each action</Trans>, unit: characters },
							{ name: "practiceStoryChars", label: <Trans>Story chosen in Practise</Trans>, unit: characters },
							{ name: "fitRequirements", label: <Trans>Requirements Fit scores</Trans>, unit: requirements },
							{
								name: "postingRequirements",
								label: <Trans>Requirements read from a posting</Trans>,
								unit: requirements,
							},
							{
								name: "actionTimeoutSeconds",
								label: <Trans>Time limit for Fit, Apply and other actions</Trans>,
								unit: seconds,
							},
							{ name: "searchTitles", label: <Trans>New titles an AI search looks at</Trans>, unit: t`titles` },
						],
					},
					{
						legend: <Trans>{ASSISTANT_NAME}'s replies</Trans>,
						description: (
							<Trans>
								A reply can call the model several times, with tools in between. One call never runs longer than the
								whole reply.
							</Trans>
						),
						limits: [
							{
								name: "replyTimeoutSeconds",
								label: <Trans>Time limit for a whole reply from {ASSISTANT_NAME}</Trans>,
								unit: seconds,
							},
							{
								name: "replyStepTimeoutSeconds",
								label: <Trans>Time limit for each model call in a reply</Trans>,
								unit: seconds,
							},
							{ name: "replySteps", label: <Trans>Model calls in one reply</Trans>, unit: calls },
							{ name: "replyOutputTokens", label: <Trans>Length of each model call's answer</Trans>, unit: tokens },
							{
								name: "replyContextTokens",
								label: <Trans>Conversation kept in view</Trans>,
								unit: tokens,
								blank: { placeholder: automatic, hint: t`Blank fits it to your model's context window.` },
							},
							{ name: "attachmentTextChars", label: <Trans>Text read from one attachment</Trans>, unit: characters },
							{
								name: "replyWebCalls",
								label: <Trans>Web searches and page reads in one reply</Trans>,
								unit: calls,
							},
						],
					},
					{
						legend: <Trans>Knowledge review</Trans>,
						description: <Trans>Review reads your switched-on facts in batches and looks for contradictions.</Trans>,
						limits: [
							{ name: "reviewBatches", label: <Trans>Batches in one review</Trans>, unit: t`batches` },
							{
								name: "reviewBatchChars",
								label: <Trans>Size of one batch</Trans>,
								unit: characters,
								blank: { placeholder: automatic, hint: t`Blank uses the facts and stories limits of the actions.` },
							},
						],
					},
					{
						legend: <Trans>Writing review</Trans>,
						limits: [
							{
								name: "reviewSuggestions",
								label: <Trans>Rewrite suggestions in one review</Trans>,
								unit: t`suggestions`,
							},
						],
					},
					...buildLimits,
					{
						legend: <Trans>Voice</Trans>,
						limits: [
							{
								name: "transcriptionTimeoutSeconds",
								label: <Trans>Time limit for turning speech into text</Trans>,
								unit: seconds,
							},
							{ name: "speechTimeoutSeconds", label: <Trans>Time limit for reading text aloud</Trans>, unit: seconds },
							{ name: "recordingSeconds", label: <Trans>Longest recording</Trans>, unit: seconds },
						],
					},
					{
						legend: <Trans>All AI requests</Trans>,
						description: (
							<Trans>
								Applies to every request that has no limit of its own above: Writing review, Improve, reading PDF and
								Word files, and drafting letters.
							</Trans>
						),
						limits: [
							{
								name: "requestTimeoutSeconds",
								label: <Trans>Time limit for other AI requests</Trans>,
								unit: seconds,
							},
							{ name: "modelRetries", label: <Trans>Retries when the model fails</Trans>, unit: t`retries` },
							{
								name: "jsonOutputTokens",
								label: <Trans>Length of structured answers</Trans>,
								unit: tokens,
								blank: providerDefault,
							},
						],
					},
				]}
			/>
		</SettingsSection>
	);
}

type AiLimitsFormProps = { groups: LimitGroup[] };

export function AiLimitsForm({ groups }: AiLimitsFormProps) {
	const query = useQuery(orpc.career.aiLimits.queryOptions());
	if (query.data) return <LimitsForm initial={query.data} groups={groups} />;
	if (query.isError)
		return (
			<div className="flex flex-wrap items-center gap-3 py-4 text-sm text-ink-2">
				<Trans>Couldn't load your AI limits.</Trans>
				<Button size="sm" variant="secondary" onClick={() => void query.refetch()}>
					<Trans>Retry</Trans>
				</Button>
			</div>
		);
	return (
		<div className="flex justify-center py-6">
			<Spinner />
		</div>
	);
}

type LimitsFormProps = { initial: AiLimits; groups: LimitGroup[] };

function LimitsForm({ initial, groups }: LimitsFormProps) {
	const { i18n } = useLingui();
	const queryClient = useQueryClient();
	const queryKey = orpc.career.aiLimits.queryKey();
	const specs = groups.flatMap((group) => group.limits);
	const fields = specs.map((limit) => limit.name);
	const blankable = new Set(specs.filter((limit) => limit.blank).map((limit) => limit.name));
	const toDraft = (limits: AiLimits) =>
		Object.fromEntries(fields.map((field) => [field, String(limits[field] ?? "")])) as Partial<Record<Field, string>>;
	const [draft, setDraft] = useState(() => toDraft(initial));
	const [saved, setSaved] = useState(initial);
	const save = useMutation(
		orpc.career.saveAiLimits.mutationOptions({
			onSuccess: (limits) => {
				setSaved(limits);
				setDraft(toDraft(limits));
				queryClient.setQueryData(queryKey, limits);
				toast.add({ type: "success", description: t`AI limits saved.` });
			},
			onError: (error) =>
				toast.add({
					type: "error",
					description: getOrpcErrorMessage(error, { fallback: t`Couldn't save your AI limits.` }),
				}),
		}),
	);

	const value = (field: Field) => draft[field] ?? "";
	const parsed = (field: Field) => (value(field).trim() === "" && blankable.has(field) ? null : Number(value(field)));
	const invalid = (field: Field) => {
		const number = parsed(field);
		if (number === null) return false;
		const { min, max } = bounds(field);
		return value(field).trim() === "" || !Number.isInteger(number) || number < min || number > max;
	};
	const valid = fields.every((field) => !invalid(field));
	const dirty = fields.some((field) => parsed(field) !== saved[field]);
	const atDefaults = fields.every((field) => parsed(field) === DEFAULTS[field]);
	const number = new Intl.NumberFormat(i18n.locale);

	return (
		<form
			className="flex flex-col"
			onSubmit={(event) => {
				event.preventDefault();
				if (!valid) return;
				const latest = queryClient.getQueryData<AiLimits>(queryKey) ?? saved;
				save.mutate({ ...latest, ...Object.fromEntries(fields.map((field) => [field, parsed(field)])) });
			}}
		>
			{groups.map((group, index) => (
				<fieldset key={index} className="pt-6 first:pt-4">
					{/* Floated, the legend is laid out like any heading, below the fieldset's padding instead of on its edge. */}
					<legend className="float-left w-full t-section-heading text-ink">{group.legend}</legend>
					{group.description && <p className="clear-left pt-0.5 t-small text-ink-3">{group.description}</p>}
					<div className="clear-left flex flex-col pt-1 [&>div:last-child]:border-b-0">
						{group.limits.map(({ name, label, unit, blank }) => {
							const fallback = DEFAULTS[name];
							return (
								<LimitField
									key={name}
									name={name}
									label={label}
									unit={unit}
									value={value(name)}
									invalid={invalid(name)}
									placeholder={blank?.placeholder}
									hint={
										blank || fallback === null
											? `${blank?.hint ?? ""} ${t`From ${number.format(bounds(name).min)} to ${number.format(bounds(name).max)}.`}`.trim()
											: t`Default ${number.format(fallback)}. From ${number.format(bounds(name).min)} to ${number.format(bounds(name).max)}.`
									}
									onChange={(next) => setDraft((current) => ({ ...current, [name]: next }))}
								/>
							);
						})}
					</div>
				</fieldset>
			))}

			<div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
				<Button
					type="button"
					variant="ghost"
					disabled={atDefaults || save.isPending}
					onClick={() => setDraft(toDraft(DEFAULTS))}
				>
					<Trans>Reset to defaults</Trans>
				</Button>
				<Button type="submit" disabled={!dirty || !valid || save.isPending} aria-busy={save.isPending}>
					{save.isPending ? <Spinner /> : <Trans>Save</Trans>}
				</Button>
			</div>
		</form>
	);
}

type LimitFieldProps = {
	name: Field;
	label: ReactNode;
	unit: string;
	value: string;
	invalid: boolean;
	placeholder?: string | undefined;
	hint: string;
	onChange: (value: string) => void;
};

function LimitField({ name, label, unit, value, invalid, placeholder, hint, onChange }: LimitFieldProps) {
	const id = useId();
	const { min, max } = bounds(name);

	return (
		<div className="grid gap-x-3.5 gap-y-2 border-b border-line py-3 sm:min-h-(--row) sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:py-2.5">
			<div className="flex min-w-0 flex-col gap-px">
				<label htmlFor={id} className="text-[15px]/[22px] font-medium [overflow-wrap:anywhere] text-ink">
					{label}
				</label>
				<p id={`${id}-hint`} className={cn("t-small", invalid ? "text-danger-text" : "text-ink-3")}>
					{hint}
				</p>
			</div>
			<div className="flex items-center gap-2">
				<Input
					id={id}
					type="number"
					inputMode="numeric"
					min={min}
					max={max}
					step={1}
					value={value}
					placeholder={placeholder}
					aria-invalid={invalid || undefined}
					aria-describedby={`${id}-hint`}
					onChange={(event) => onChange(event.target.value)}
					className="w-32 max-sm:w-44"
				/>
				<span className="min-w-[88px] t-small text-ink-3">{unit}</span>
			</div>
		</div>
	);
}
