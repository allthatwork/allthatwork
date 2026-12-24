import type { RuleList } from "./changes";
import type { ResumeRulesStore } from "./use-resume-rules";
import type { ResumeRules } from "@reactive-resume/schema/resume-rules";
import type { ReactNode } from "react";
import { plural, t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { Icon } from "@reactive-resume/ui/components/icon";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { useDebouncedSave } from "../../hooks";
import { CareerLoadError, CareerLoading } from "../../load-state";
import { setRules } from "./changes";
import { NumberBox, RuleField } from "./field";
import {
	ClaimEditor,
	claimRow,
	HeadlineEditor,
	headlineRow,
	RULE_LIMITS,
	TextEditor,
	textRow,
	unlimitedSections,
	WordCapEditor,
	wordCapRow,
} from "./lists";
import { RuleSheet } from "./rule-sheet";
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
	store: ResumeRulesStore;
	/** The account's lanes, which a fixed headline can point at. */
	lanes: string[];
};

/** What every resume build follows: three settings, and five lists that each open in a sheet. */
export function ResumeRulesSection({ store, lanes }: ResumeRulesSectionProps) {
	const section = useRef<HTMLElement>(null);
	const { rules } = store;
	// Preferences loads after the page opens, so a link to this section scrolls here once it's drawn.
	const ready = Boolean(rules) || store.isError;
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
			{rules ? (
				<div className="grid gap-[18px]">
					<StartFrom store={store} baseId={rules.baseResumeId} />
					<div className="grid items-start gap-x-3 gap-y-[18px] sm:grid-cols-2">
						<EarliestRole store={store} saved={rules.earliestRole} />
						<LastPage store={store} saved={rules.lastPageFill} />
					</div>
					<RuleLists store={store} rules={rules} lanes={lanes} />
				</div>
			) : store.isError ? (
				<CareerLoadError onRetry={store.reload} />
			) : (
				<CareerLoading />
			)}
		</section>
	);
}

type StartFromProps = { store: ResumeRulesStore; baseId: string | null };

/** The resume a job's first build copies. One that went to Trash or was deleted counts as none, as it does for a build. */
function StartFrom({ store, baseId }: StartFromProps) {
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
	const lost = library.data && !resumes.some((resume) => resume.id === store.lostBase) ? store.lostBase : null;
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
						onValueChange={(value) => {
							const next = value || null;
							if (next !== baseId || gone) store.change(setRules({ baseResumeId: next }));
						}}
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

type EarliestRoleProps = { store: ResumeRulesStore; saved: string | null };

/** A month, saved a moment after typing stops or when the field is left. A year alone starts in January. */
function EarliestRole({ store, saved }: EarliestRoleProps) {
	const { i18n } = useLingui();
	const id = useId();
	// What was typed, until it's saved: "" when the field was emptied.
	const [typed, setTyped] = useState<string | null>(null);
	const [invalid, setInvalid] = useState(false);
	const value = typed ?? saved ?? "";
	const flush = useDebouncedSave(invalid ? (saved ?? "") : value, saved ?? "", (next) => {
		store.change(setRules({ earliestRole: next || null }));
		setTyped(null);
	});

	return (
		<div className="grid content-start gap-1.5" onBlur={() => flush(true)}>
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
						value={value || null}
						onCommit={(next) => setTyped(next ? (next.length === 4 ? `${next}-01` : next) : "")}
						onInvalid={(text) => setInvalid(text !== null)}
						error={invalid}
					/>
				)}
			</RuleField>
		</div>
	);
}

type LastPageProps = { store: ResumeRulesStore; saved: number };

/** A share kept as 0.5 to 1, shown and typed in percent. Taken when the field is left; empty goes back to the default. */
function LastPage({ store, saved }: LastPageProps) {
	const [typing, setTyping] = useState<{ text: string; readable: boolean } | null>(null);
	const [invalid, setInvalid] = useState(false);
	const shown = String(Number((saved * 100).toFixed(2)));

	return (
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
					value={typing?.text ?? shown}
					onChange={(text, readable) => {
						setTyping({ text, readable });
						setInvalid(false);
					}}
					onBlur={() => {
						// A share set through the API, such as 87.5%, stays as it is until it's changed here.
						if (!typing || (typing.readable && typing.text === shown)) return setTyping(null);
						const percent = typing.text === "" ? DEFAULTS.lastPageFill * 100 : Number(typing.text);
						if (!typing.readable || !Number.isInteger(percent) || percent < LAST_PAGE.min || percent > LAST_PAGE.max)
							return setInvalid(true);
						if (percent / 100 !== saved) store.change(setRules({ lastPageFill: percent / 100 }));
						setTyping(null);
					}}
				/>
			)}
		</RuleField>
	);
}

type RuleListsProps = { store: ResumeRulesStore; rules: ResumeRules; lanes: string[] };

/** The five lists as rows that say what's in them, and the sheet of the one that's open. */
function RuleLists({ store, rules, lanes }: RuleListsProps) {
	const [open, setOpen] = useState<RuleList | null>(null);
	const [shown, onClosed] = useClosingValue(open);
	const sheet = { store, open: open !== null, onClose: () => setOpen(null), onClosed };
	const room = <K extends RuleList>(list: K, message: (max: number) => string) =>
		rules[list].length >= RULE_LIMITS[list] ? message(RULE_LIMITS[list]) : null;

	const rows: { list: RuleList; title: string; count: string }[] = [
		{
			list: "notes",
			title: t`Rules in your words`,
			count: plural(rules.notes.length, { one: "# rule", other: "# rules" }),
		},
		{
			list: "rejectedClaims",
			title: t`Never claim`,
			count: plural(rules.rejectedClaims.length, { one: "# phrase", other: "# phrases" }),
		},
		{
			list: "headlines",
			title: t`Fixed headlines`,
			count: plural(rules.headlines.length, { one: "# headline", other: "# headlines" }),
		},
		{
			list: "approvedWordings",
			title: t`Keep word for word`,
			count: plural(rules.approvedWordings.length, { one: "# text", other: "# texts" }),
		},
		{
			list: "wordCaps",
			title: t`Word limits`,
			count: plural(rules.wordCaps.length, { one: "# section", other: "# sections" }),
		},
	];

	const sheets: Record<RuleList, () => ReactNode> = {
		notes: () => (
			<RuleSheet
				{...sheet}
				list="notes"
				items={rules.notes}
				title={t`Rules in your words`}
				description={t`${ASSISTANT_NAME} reads these when it writes a resume and when it acts on the reviews.`}
				addLabel={t`Add rule`}
				full={room("notes", (max) => t`You've reached ${max} rules. Remove one to add another.`)}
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
				{...sheet}
				list="rejectedClaims"
				items={rules.rejectedClaims}
				title={t`Never claim`}
				description={t`A draft can't say any of these. Capitals don't matter, and only whole words count.`}
				addLabel={t`Add phrase`}
				full={room("rejectedClaims", (max) => t`You've reached ${max} phrases. Remove one to add another.`)}
				removed={t`Phrase removed`}
				row={claimRow}
				editor={(props) => <ClaimEditor {...props} />}
			/>
		),
		headlines: () => (
			<RuleSheet
				{...sheet}
				ordered
				list="headlines"
				items={rules.headlines}
				title={t`Fixed headlines`}
				description={t`The first match from the top wins. A match on the job title counts before a match on the lane.`}
				addLabel={t`Add headline`}
				full={room("headlines", (max) => t`You've reached ${max} headlines. Remove one to add another.`)}
				removed={t`Headline removed`}
				row={(item) => headlineRow(item, lanes)}
				editor={(props) => <HeadlineEditor {...props} lanes={lanes} />}
			/>
		),
		approvedWordings: () => (
			<RuleSheet
				{...sheet}
				list="approvedWordings"
				items={rules.approvedWordings}
				title={t`Keep word for word`}
				description={t`When ${ASSISTANT_NAME} uses one of these, it doesn't change the words.`}
				addLabel={t`Add text`}
				full={room("approvedWordings", (max) => t`You've reached ${max} texts. Remove one to add another.`)}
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
				{...sheet}
				list="wordCaps"
				items={rules.wordCaps}
				title={t`Word limits`}
				description={t`The most words a section may have. Company names, job titles and dates count too.`}
				addLabel={t`Add limit`}
				full={
					unlimitedSections(rules.wordCaps).length === 0
						? t`Every section has a limit.`
						: room("wordCaps", (max) => t`You've reached ${max} limits. Remove one to add another.`)
				}
				removed={t`Limit removed`}
				row={wordCapRow}
				editor={(props) => <WordCapEditor {...props} caps={rules.wordCaps} />}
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
						subtitle={rules[list].length === 0 ? t`None yet` : count}
						caret
					/>
				))}
			</List>
			{shown && sheets[shown]()}
		</>
	);
}
