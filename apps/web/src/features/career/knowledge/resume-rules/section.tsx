import type { RuleList } from "./rules-store";
import type { ResumeRules } from "./use-resume-rules";
import type { ReactNode } from "react";
import { plural, t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { Icon } from "@reactive-resume/ui/components/icon";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { CareerLoadError, CareerLoading } from "../../load-state";
import { ChangedElsewhere, NumberBox, RuleField, useOnLeave } from "./field";
import {
	ClaimEditor,
	claimRow,
	HeadlineEditor,
	headlineRow,
	TextEditor,
	textRow,
	unlimitedSections,
	WordCapEditor,
	wordCapRow,
} from "./lists";
import { RuleSheet } from "./rule-sheet";
import { present, RULE_LIMITS } from "./rules-store";
import { List, ListRow } from "@/components/calm/list-row";
import { SectionHeading } from "@/components/calm/section-heading";
import { MonthYearInput } from "@/components/input/month-year-input";
import { Combobox } from "@/components/ui/combobox";
import { useClosingValue } from "@/hooks/use-closing-value";
import { orpc } from "@/libs/orpc/client";

/** Where links from Settings land. */
export const RESUME_RULES_ANCHOR = "resume-rules";

const DEFAULTS = resumeRulesSchema.parse({});
/** How full the last page may have to be, in percent. */
const LAST_PAGE = { min: 50, max: 100 } as const;

type ResumeRulesSectionProps = {
	rules: ResumeRules;
	/** The account's lanes, which a fixed headline can point at. */
	lanes: string[];
};

/** What every resume build follows: three settings, and five lists that each open in a sheet. */
export function ResumeRulesSection({ rules, lanes }: ResumeRulesSectionProps) {
	const section = useRef<HTMLElement>(null);
	const { shown } = rules;
	// Preferences loads after the page opens, so a link to this section scrolls here once it's drawn.
	const ready = Boolean(shown) || rules.isError;
	useEffect(() => {
		if (ready && window.location.hash === `#${RESUME_RULES_ANCHOR}`)
			section.current?.scrollIntoView({ block: "start" });
	}, [ready]);

	return (
		<section ref={section} aria-labelledby={RESUME_RULES_ANCHOR} className="scroll-mt-6">
			<SectionHeading
				id={RESUME_RULES_ANCHOR}
				className="pt-7"
				note={<Trans>What {ASSISTANT_NAME} follows in every resume build</Trans>}
			>
				<Trans>Resume rules</Trans>
			</SectionHeading>
			{shown ? (
				<div className="grid gap-[18px]">
					<StartFrom rules={rules} baseId={shown.baseResumeId} />
					<div className="grid items-start gap-x-3 gap-y-[18px] sm:grid-cols-2">
						<EarliestRole rules={rules} saved={shown.earliestRole} />
						<LastPage rules={rules} saved={shown.lastPageFill} />
					</div>
					<RuleLists rules={rules} shown={shown} lanes={lanes} />
				</div>
			) : rules.isError ? (
				<CareerLoadError onRetry={rules.reload} />
			) : (
				<CareerLoading />
			)}
		</section>
	);
}

type StartFromProps = { rules: ResumeRules; baseId: string | null };

/** The resume a job's first build copies. One that went to Trash or was deleted counts as none, as it does for a build. */
function StartFrom({ rules, baseId }: StartFromProps) {
	const { i18n } = useLingui();
	const library = useQuery(orpc.documents.list.queryOptions({ input: { trashed: false } }));
	const resumes = (library.data ?? []).filter((document) => document.type === "resume");
	const listed = resumes.find((resume) => resume.id === baseId);
	// An archived resume still works as the start, though Documents doesn't list it.
	const archive = useQuery({
		...orpc.documents.list.queryOptions({ input: { archived: true } }),
		enabled: baseId !== null && library.data !== undefined && !listed,
	});
	const base = listed ?? archive.data?.find((document) => document.type === "resume" && document.id === baseId);
	// One brought back from Trash isn't gone, though the rules may no longer name it.
	const lost = library.data && !resumes.some((resume) => resume.id === rules.lostBase) ? rules.lostBase : null;
	const missing = library.data && archive.data && !base ? baseId : null;
	const gone = baseId === null ? lost : missing;
	const trash = useQuery({
		...orpc.documents.list.queryOptions({ input: { trashed: true } }),
		enabled: gone !== null,
	});
	const trashed = trash.data?.find((document) => document.type === "resume" && document.id === gone);
	const collator = new Intl.Collator(i18n.locale, { numeric: true });
	const offered = resumes
		.filter((resume) => !resume.application || resume.id === baseId)
		.map(({ id, name }) => ({ id, name }));
	if (base && !listed) offered.push(base);
	// Still being looked up: the choice stays chosen, whatever its name turns out to be.
	if (baseId !== null && !base && gone === null) offered.push({ id: baseId, name: t`The resume you chose` });
	const chosen = gone === null ? (baseId ?? "") : "";

	return (
		<div className="grid content-start gap-1.5">
			<RuleField
				label={t`Start from`}
				hint={
					gone && trash.data ? null : chosen ? (
						<Trans>
							A job's first build starts from a copy of it. If you move it to Trash, {ASSISTANT_NAME} chooses instead.
						</Trans>
					) : (
						<Trans>
							{ASSISTANT_NAME} starts from the resume linked to the job, or else from the last one you changed that
							wasn't made for a job.
						</Trans>
					)
				}
			>
				{({ id, "aria-describedby": describedBy }) => (
					<Combobox
						id={id}
						{...(describedBy ? { "aria-describedby": describedBy } : {})}
						className="w-full pointer-coarse:h-11"
						options={[
							{ value: "", label: t`${ASSISTANT_NAME} chooses` },
							...offered
								.toSorted((a, b) => collator.compare(a.name, b.name))
								.map(({ id: value, name }) => ({ value, label: name })),
						]}
						value={chosen}
						onValueChange={(value) => rules.store.setSetting("baseResumeId", value || null, baseId)}
					/>
				)}
			</RuleField>
			{gone && trash.data && (
				<p role="status" className="flex items-start gap-1.5 t-small text-warn-text">
					<Icon name="warning" size={16} className="mt-px shrink-0" />
					<span>
						{trashed ? (
							<Trans>
								“{trashed.name}” is in Trash, so {ASSISTANT_NAME} chooses. Pick another resume, or leave it to{" "}
								{ASSISTANT_NAME}.
							</Trans>
						) : (
							<Trans>
								The resume you chose was deleted, so {ASSISTANT_NAME} chooses. Pick another resume, or leave it to{" "}
								{ASSISTANT_NAME}.
							</Trans>
						)}
					</span>
				</p>
			)}
			{rules.changedElsewhere.has("baseResumeId") && (
				<ChangedElsewhere onLoad={() => rules.store.discard("baseResumeId")} />
			)}
			{library.isError && (
				<p role="alert" className="t-small text-danger-text">
					<Trans>Couldn't load your resumes.</Trans>{" "}
					<button
						type="button"
						onClick={() => void library.refetch()}
						className="rounded-xs font-medium text-accent-text hover:underline"
					>
						<Trans>Try again</Trans>
					</button>
				</p>
			)}
		</div>
	);
}

type EarliestRoleProps = { rules: ResumeRules; saved: string | null };

/** A month, taken when the field is left. A year alone starts in January. */
function EarliestRole({ rules, saved }: EarliestRoleProps) {
	const { i18n } = useLingui();
	const id = useId();
	/** What was typed, and what the field said before. */
	const [typed, setTyped] = useState<{ value: string | null; from: string | null } | null>(null);
	const [invalid, setInvalid] = useState(false);
	const commit = () => {
		if (!typed || invalid) return;
		rules.store.setSetting("earliestRole", typed.value, typed.from);
		setTyped(null);
	};
	useOnLeave(commit);

	return (
		<div className="grid content-start gap-1.5" onBlur={commit}>
			<RuleField
				label={t`Earliest role shown`}
				error={invalid ? t`Use a month and year, like Mar 2025, or just a year.` : null}
				hint={<Trans>Roles that ended before this month are left out. Empty shows every role.</Trans>}
			>
				{(control) => (
					<MonthYearInput
						plain
						id={control.id}
						label={t`Earliest role shown`}
						noteId={control["aria-describedby"] ?? id}
						locale={i18n.locale}
						value={typed ? typed.value : saved}
						onCommit={(next) =>
							setTyped({ value: next?.length === 4 ? `${next}-01` : next, from: typed ? typed.from : saved })
						}
						onInvalid={(text) => setInvalid(text !== null)}
						error={invalid}
					/>
				)}
			</RuleField>
			{rules.changedElsewhere.has("earliestRole") && (
				<ChangedElsewhere onLoad={() => rules.store.discard("earliestRole")} />
			)}
		</div>
	);
}

const percentOf = (share: number) => String(Number((share * 100).toFixed(2)));

type LastPageProps = { rules: ResumeRules; saved: number };

/** A share kept as 0.5 to 1, shown and typed in percent. Taken when the field is left; empty goes back to the default. */
function LastPage({ rules, saved }: LastPageProps) {
	/** What was typed, and the share before. */
	const [typing, setTyping] = useState<{ text: string; readable: boolean; from: number } | null>(null);
	const [invalid, setInvalid] = useState(false);
	const commit = () => {
		if (!typing) return;
		const { text, readable, from } = typing;
		// A share set through the API, such as 87.5%, stays as it is until it's changed here.
		if (!readable || text !== percentOf(from)) {
			const percent = text === "" ? DEFAULTS.lastPageFill * 100 : Number(text);
			if (!readable || !Number.isInteger(percent) || percent < LAST_PAGE.min || percent > LAST_PAGE.max)
				return setInvalid(true);
			rules.store.setSetting("lastPageFill", percent / 100, from);
		}
		setTyping(null);
	};
	useOnLeave(commit);

	return (
		<div className="grid content-start gap-1.5">
			<RuleField
				label={t`Last page at least`}
				error={invalid ? t`Enter a whole number from ${LAST_PAGE.min} to ${LAST_PAGE.max}.` : null}
				hint={<Trans>It can end shorter when there is nothing more to add.</Trans>}
			>
				{(control) => (
					<NumberBox
						{...control}
						unit={t`% full`}
						placeholder={String(DEFAULTS.lastPageFill * 100)}
						value={typing?.text ?? percentOf(saved)}
						onChange={(text, readable) => {
							setTyping({ text, readable, from: typing ? typing.from : saved });
							setInvalid(false);
						}}
						onBlur={commit}
					/>
				)}
			</RuleField>
			{rules.changedElsewhere.has("lastPageFill") && (
				<ChangedElsewhere onLoad={() => rules.store.discard("lastPageFill")} />
			)}
		</div>
	);
}

type RuleListsProps = { rules: ResumeRules; shown: NonNullable<ResumeRules["shown"]>; lanes: string[] };

/** The five lists as rows that say what's in them, and the sheet of the one that's open. */
function RuleLists({ rules, shown, lanes }: RuleListsProps) {
	const [open, setOpen] = useState<RuleList | null>(null);
	const [openList, onClosed] = useClosingValue(open);
	const sheet = { rules, open: open !== null, onClose: () => setOpen(null), onClosed };
	const lists = {
		notes: present(shown.notes),
		rejectedClaims: present(shown.rejectedClaims),
		headlines: present(shown.headlines),
		approvedWordings: present(shown.approvedWordings),
		wordCaps: present(shown.wordCaps),
	};
	const caps = lists.wordCaps.map((entry) => entry.value);
	const limitMessage = (list: RuleList) => {
		const max = RULE_LIMITS[list];
		const messages: Record<RuleList, string> = {
			notes: t`You've reached ${max} rules. Remove one to add another.`,
			rejectedClaims: t`You've reached ${max} phrases. Remove one to add another.`,
			headlines: t`You've reached ${max} headlines. Remove one to add another.`,
			approvedWordings: t`You've reached ${max} texts. Remove one to add another.`,
			wordCaps: t`You've reached ${max} limits. Remove one to add another.`,
		};
		return messages[list];
	};
	const listProps = <K extends RuleList>(list: K) => ({
		...sheet,
		list,
		rows: lists[list],
		atLimit: limitMessage(list),
		full: lists[list].length >= RULE_LIMITS[list] ? limitMessage(list) : null,
	});

	const rows: { list: RuleList; title: string; count: string }[] = [
		{
			list: "notes",
			title: t`Rules in your words`,
			count: plural(lists.notes.length, { one: "# rule", other: "# rules" }),
		},
		{
			list: "rejectedClaims",
			title: t`Never claim`,
			count: plural(lists.rejectedClaims.length, { one: "# phrase", other: "# phrases" }),
		},
		{
			list: "headlines",
			title: t`Fixed headlines`,
			count: plural(lists.headlines.length, { one: "# headline", other: "# headlines" }),
		},
		{
			list: "approvedWordings",
			title: t`Keep word for word`,
			count: plural(lists.approvedWordings.length, { one: "# text", other: "# texts" }),
		},
		{
			list: "wordCaps",
			title: t`Word limits`,
			count: plural(lists.wordCaps.length, { one: "# section", other: "# sections" }),
		},
	];

	const sheets: Record<RuleList, () => ReactNode> = {
		notes: () => (
			<RuleSheet
				{...listProps("notes")}
				title={t`Rules in your words`}
				description={t`${ASSISTANT_NAME} reads these when it writes a resume and when it acts on the reviews.`}
				addLabel={t`Add rule`}
				removed={t`Rule removed`}
				row={textRow}
				editor={(props) => (
					<TextEditor
						{...props}
						label={props.item === null ? t`Add rule` : t`Edit rule`}
						field={t`Rule`}
						empty={t`Enter the rule.`}
					/>
				)}
			/>
		),
		rejectedClaims: () => (
			<RuleSheet
				{...listProps("rejectedClaims")}
				title={t`Never claim`}
				description={t`A draft can't say any of these. Capitals don't matter, and only whole words count.`}
				addLabel={t`Add phrase`}
				removed={t`Phrase removed`}
				row={claimRow}
				editor={(props) => <ClaimEditor {...props} />}
			/>
		),
		headlines: () => (
			<RuleSheet
				{...listProps("headlines")}
				ordered
				title={t`Fixed headlines`}
				description={t`The first match from the top wins. A match on the job title counts before a match on the lane.`}
				addLabel={t`Add headline`}
				removed={t`Headline removed`}
				row={(item) => headlineRow(item, lanes)}
				editor={(props) => <HeadlineEditor {...props} lanes={lanes} />}
			/>
		),
		approvedWordings: () => (
			<RuleSheet
				{...listProps("approvedWordings")}
				title={t`Keep word for word`}
				description={t`When ${ASSISTANT_NAME} uses one of these, it doesn't change the words.`}
				addLabel={t`Add text`}
				removed={t`Text removed`}
				row={textRow}
				editor={(props) => (
					<TextEditor
						{...props}
						label={props.item === null ? t`Add text` : t`Edit text`}
						field={t`Text`}
						placeholder={t`Paste a sentence you want kept`}
						empty={t`Enter the text.`}
					/>
				)}
			/>
		),
		wordCaps: () => (
			<RuleSheet
				{...listProps("wordCaps")}
				title={t`Word limits`}
				description={t`The most words a section may have. Company names, job titles and dates count too.`}
				addLabel={t`Add limit`}
				full={unlimitedSections(caps).length === 0 ? t`Every section has a limit.` : listProps("wordCaps").full}
				removed={t`Limit removed`}
				row={wordCapRow}
				editor={(props) => <WordCapEditor {...props} caps={caps} />}
			/>
		),
	};

	return (
		<>
			<List cap>
				{rows.map(({ list, title, count }) => (
					<ListRow
						key={list}
						render={<button type="button" onClick={() => setOpen(list)} />}
						className="cursor-pointer"
						title={title}
						subtitle={
							rules.changedElsewhere.has(list)
								? t`Changed somewhere else, so your change isn't saved`
								: lists[list].length === 0
									? t`None yet`
									: count
						}
						caret
					/>
				))}
			</List>
			{openList && sheets[openList]()}
		</>
	);
}
