import type { EditorProps } from "./rule-editor";
import type { RuleRow } from "./rule-sheet";
import type { ResumeRules } from "@reactive-resume/schema/resume-rules";
import { plural, t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useId } from "react";
import { fixedHeadlineSchema, rejectedClaimSchema } from "@reactive-resume/schema/resume-rules";
import { Checkbox } from "@reactive-resume/ui/components/checkbox";
import { Input } from "@reactive-resume/ui/components/input";
import { NativeSelect } from "@reactive-resume/ui/components/native-select";
import { Textarea } from "@reactive-resume/ui/components/textarea";
import { cn } from "@reactive-resume/utils/style";
import { NumberBox, RuleField } from "./field";
import { RuleEditor } from "./rule-editor";
import { getSectionTitle } from "@/libs/resume/section";

type Claim = ResumeRules["rejectedClaims"][number];
type Headline = ResumeRules["headlines"][number];
type WordCap = ResumeRules["wordCaps"][number];

/** What the schema takes. */
const TEXT_LENGTH = 1000;
export const WORDS = { min: 1, max: 2000 } as const;

// ---- Rules in your words, and texts to keep word for word ----

export const textRow = (text: string): RuleRow => ({ title: text });

type TextEditorProps = EditorProps<string> & {
	label: string;
	field: string;
	placeholder?: string;
	/** What to say when there is no text. */
	empty: string;
};

export function TextEditor({ item, label, field, placeholder, empty, ...editor }: TextEditorProps) {
	return (
		<RuleEditor
			{...editor}
			label={label}
			initial={{ text: item ?? "" }}
			read={(draft) => {
				const text = draft.text.trim();
				return text ? { item: text } : { errors: { text: empty } };
			}}
		>
			{(draft, change, errors) => (
				<RuleField label={field} error={errors.text}>
					{(control) => (
						<Textarea
							{...control}
							rows={3}
							maxLength={TEXT_LENGTH}
							placeholder={placeholder}
							value={draft.text}
							onChange={(event) => change({ text: event.target.value })}
							className="resize-none"
						/>
					)}
				</RuleField>
			)}
		</RuleEditor>
	);
}

// ---- Never claim ----

export function claimRow({ match, regex, why, instead }: Claim): RuleRow {
	const parts = [regex && t`Regular expression`, why, instead && t`Say “${instead}” instead.`].filter(Boolean);
	// A reason that ends its sentence needs no dot between it and what follows.
	const subtitle = parts.reduce<string>(
		(line, part) => (line ? `${line}${/[.!?]$/.test(line) ? " " : " · "}${part}` : `${part}`),
		"",
	);
	return { title: match, subtitle, code: regex, strong: true };
}

export function ClaimEditor({ item, ...editor }: EditorProps<Claim>) {
	const id = useId();
	return (
		<RuleEditor
			{...editor}
			label={item ? t`Edit phrase` : t`Add phrase`}
			initial={item ?? { match: "", regex: false, why: "", instead: "" }}
			read={(draft) => {
				if (!draft.match.trim()) return { errors: { match: t`Enter the phrase.` } };
				const parsed = rejectedClaimSchema.safeParse(draft);
				return parsed.success
					? { item: parsed.data }
					: { errors: { match: t`This isn't a valid regular expression.` } };
			}}
		>
			{(draft, change, errors) => (
				<>
					<RuleField label={t`Phrase`} error={errors.match}>
						{(control) => (
							<Input
								{...control}
								autoComplete="off"
								maxLength={500}
								placeholder={t`Such as managed a team of 30`}
								value={draft.match}
								onChange={(event) => change({ match: event.target.value })}
								className={cn("h-10 px-[11px] pointer-coarse:h-11", draft.regex && "font-mono")}
							/>
						)}
					</RuleField>
					<div className="flex min-h-7 items-center gap-2.5 pointer-coarse:min-h-11">
						<Checkbox id={id} checked={draft.regex} onCheckedChange={(regex) => change({ regex })} />
						<label htmlFor={id} className="flex cursor-pointer items-center text-sm/5 text-ink pointer-coarse:min-h-11">
							<Trans>Treat the phrase as a regular expression</Trans>
						</label>
					</div>
					<RuleField label={t`Why`} optional>
						{(control) => (
							<Input
								{...control}
								autoComplete="off"
								maxLength={500}
								value={draft.why}
								onChange={(event) => change({ why: event.target.value })}
								className="h-10 px-[11px] pointer-coarse:h-11"
							/>
						)}
					</RuleField>
					<RuleField label={t`Say instead`} optional>
						{(control) => (
							<Input
								{...control}
								autoComplete="off"
								maxLength={500}
								value={draft.instead}
								onChange={(event) => change({ instead: event.target.value })}
								className="h-10 px-[11px] pointer-coarse:h-11"
							/>
						)}
					</RuleField>
				</>
			)}
		</RuleEditor>
	);
}

// ---- Fixed headlines ----

export function headlineRow({ lane, titleContains, headline }: Headline, lanes: string[]): RuleRow {
	const known = lane !== null && lanes.includes(lane);
	let subtitle: string;
	const words = titleContains ?? "";
	if (lane === null) subtitle = t`Job title contains “${words}”`;
	else if (titleContains === null) subtitle = known ? t`${lane} lane` : t`${lane}, which isn't one of your lanes`;
	else if (known) subtitle = t`Job title contains “${words}”, or ${lane} lane`;
	else subtitle = t`Job title contains “${words}”, or ${lane}, which isn't one of your lanes`;
	return { title: headline, subtitle, strong: true };
}

type HeadlineEditorProps = EditorProps<Headline> & { lanes: string[] };

export function HeadlineEditor({ item, lanes, ...editor }: HeadlineEditorProps) {
	const saved = item?.lane;
	return (
		<RuleEditor
			{...editor}
			label={item ? t`Edit headline` : t`Add headline`}
			initial={{ lane: item?.lane ?? "", titleContains: item?.titleContains ?? "", headline: item?.headline ?? "" }}
			read={({ lane, titleContains, headline }) => {
				const parsed = fixedHeadlineSchema.safeParse({
					lane: lane || null,
					titleContains: titleContains.trim() || null,
					headline,
				});
				if (parsed.success) return { item: parsed.data };
				return {
					errors: {
						...(lane || titleContains.trim() ? {} : { lane: t`Choose a lane, add words from the job title, or both.` }),
						...(headline.trim() ? {} : { headline: t`Enter the headline.` }),
					},
				};
			}}
		>
			{(draft, change, errors) => (
				<>
					<RuleField label={t`Lane`} error={errors.lane}>
						{(control) => (
							<NativeSelect {...control} value={draft.lane} onChange={(event) => change({ lane: event.target.value })}>
								<option value="">{t`No lane`}</option>
								{(saved && !lanes.includes(saved) ? [...lanes, saved] : lanes).map((lane) => (
									<option key={lane} value={lane}>
										{lane}
									</option>
								))}
							</NativeSelect>
						)}
					</RuleField>
					<RuleField
						label={t`Job title contains`}
						hint={<Trans>With both a lane and a title, either one is enough.</Trans>}
					>
						{(control) => (
							<Input
								{...control}
								autoComplete="off"
								maxLength={200}
								placeholder={t`Such as staff engineer`}
								value={draft.titleContains}
								onChange={(event) => change({ titleContains: event.target.value })}
								className="h-10 px-[11px] pointer-coarse:h-11"
							/>
						)}
					</RuleField>
					<RuleField label={t`Headline`} error={errors.headline}>
						{(control) => (
							<Input
								{...control}
								autoComplete="off"
								maxLength={300}
								value={draft.headline}
								onChange={(event) => change({ headline: event.target.value })}
								className="h-10 px-[11px] pointer-coarse:h-11"
							/>
						)}
					</RuleField>
				</>
			)}
		</RuleEditor>
	);
}

// ---- Word limits ----

/** The sections a build writes: the only ones where a limit changes anything. */
const WRITTEN_SECTIONS = ["summary", "experience", "projects", "skills"] as const;

const writtenSection = (section: string) => WRITTEN_SECTIONS.find((id) => id === section.trim().toLowerCase());

/** What two limits for the same section have in common, however it's written. */
const sectionKey = (section: string) => writtenSection(section) ?? section.trim().toLowerCase();

/** The section's name in the app's language, or the saved name when it's one this list doesn't offer. */
const sectionName = (section: string) => {
	const id = writtenSection(section);
	return id ? getSectionTitle(id) : section;
};

export const unlimitedSections = (caps: WordCap[]): string[] =>
	WRITTEN_SECTIONS.filter((id) => !caps.some((cap) => writtenSection(cap.section) === id));

export const wordCapRow = ({ section, words }: WordCap): RuleRow => ({
	title: sectionName(section),
	subtitle: plural(words, { one: "# word at most", other: "# words at most" }),
	strong: true,
});

type WordCapEditorProps = EditorProps<WordCap> & { caps: WordCap[] };

export function WordCapEditor({ item, caps, ...editor }: WordCapEditorProps) {
	const free = unlimitedSections(caps);
	/** The row's own section stays its own while it's still in the list, also when another row has it too. */
	const isTaken = (section: string) =>
		(editor.detached || section !== item?.section) &&
		caps.some((cap) => sectionKey(cap.section) === sectionKey(section));
	return (
		<RuleEditor
			{...editor}
			label={item ? t`Edit limit` : t`Add limit`}
			initial={{ section: item?.section ?? free[0] ?? "", words: item ? String(item.words) : "" }}
			read={({ section, words }) => {
				if (isTaken(section)) return { errors: { section: t`This section already has a limit. Choose another one.` } };
				const count = words === "" ? Number.NaN : Number(words);
				return Number.isInteger(count) && count >= WORDS.min && count <= WORDS.max
					? { item: { section, words: count } }
					: { errors: { words: t`Enter a whole number from ${WORDS.min} to ${WORDS.max}.` } };
			}}
		>
			{(draft, change, errors) => (
				<div className="grid grid-cols-[minmax(0,1fr)_128px] items-start gap-3">
					<RuleField label={t`Section`} error={errors.section}>
						{(control) => (
							<NativeSelect
								{...control}
								value={draft.section}
								onChange={(event) => change({ section: event.target.value })}
							>
								{/* The draft's own stays among them, though it may have been taken since. */}
								{[...new Set([item?.section ?? draft.section, draft.section, ...free])].map((section) => (
									<option key={section} value={section}>
										{sectionName(section)}
									</option>
								))}
							</NativeSelect>
						)}
					</RuleField>
					<RuleField label={t`At most`} error={errors.words}>
						{(control) => (
							<NumberBox {...control} unit={t`words`} value={draft.words} onChange={(words) => change({ words })} />
						)}
					</RuleField>
				</div>
			)}
		</RuleEditor>
	);
}
