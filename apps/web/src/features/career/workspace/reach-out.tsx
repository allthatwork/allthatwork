import type { SavedData, SavedItem } from "../hooks";
import type { WorkspaceTabProps } from "./shell";
import type { Application } from "@/features/applications/types";
import type { RouterOutput } from "@/libs/orpc/client";
import type { OutreachChannel, OutreachIntent } from "@reactive-resume/schema/career";
import type { IconName } from "@reactive-resume/ui/components/icon";
import type { ReactNode } from "react";
import { plural, t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState } from "react";
import z from "zod";
import { followUpInstant } from "@reactive-resume/schema/applications/follow-up";
import { dayKey } from "@reactive-resume/schema/applications/recorded-day";
import { LINKEDIN_NOTE_CHARS, OUTREACH_SENT_CHARS } from "@reactive-resume/schema/career";
import { groupContacts } from "@reactive-resume/schema/directory-names";
import { Button, buttonVariants } from "@reactive-resume/ui/components/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@reactive-resume/ui/components/dialog";
import { EmptyState } from "@reactive-resume/ui/components/empty-state";
import { Icon } from "@reactive-resume/ui/components/icon";
import { IconButton } from "@reactive-resume/ui/components/icon-button";
import { Input } from "@reactive-resume/ui/components/input";
import { Label } from "@reactive-resume/ui/components/label";
import { SegmentedControl, SegmentedControlItem } from "@reactive-resume/ui/components/segmented-control";
import { SwitchRow } from "@reactive-resume/ui/components/switch";
import { Textarea } from "@reactive-resume/ui/components/textarea";
import { toast } from "@reactive-resume/ui/components/toast";
import { isolate } from "@reactive-resume/utils/string";
import { cn } from "@reactive-resume/utils/style";
import { formatDateOnly } from "@reactive-resume/utils/timezone";
import { useDefaultProvider, useGenerate, useSavedItems, useSessionDraft } from "../hooks";
import { CareerLoadError, CareerLoading } from "../load-state";
import { GenerateNotice, useCareerTime, Working, workingSteps } from "../shared";
import { AiNotice } from "./fit";
import { Chip } from "@/components/calm/filter-bar";
import { IconTile, List, ListRow } from "@/components/calm/list-row";
import { PageHeader } from "@/components/calm/page";
import { SectionHeading } from "@/components/calm/section-heading";
import { DateField } from "@/components/ui/date-field";
import { FollowUpDialog } from "@/features/applications/components/detail/next-step-card";
import { describeNextStep, useShownStep } from "@/features/applications/next-step";
import { ContactName, initials, LookingForWork } from "@/features/directory/lists";
import { toastError } from "@/libs/error-message";
import { orpc } from "@/libs/orpc/client";

type Person = RouterOutput["directory"]["contacts"][number];
type Item = Pick<SavedItem, "id" | "data" | "evidence">;
type OutreachItem = Item & { data: SavedData<"outreach"> };
type Texts = { linkedin: string; subject: string; body: string };

const isOutreach = <T extends Item>(item: T): item is T & OutreachItem => item.data.kind === "outreach";
const textsSchema = z.object({ linkedin: z.string(), subject: z.string(), body: z.string() });
const textsOf = ({ linkedin, email }: SavedData<"outreach">): Texts => ({
	linkedin,
	subject: email?.subject ?? "",
	body: email?.body ?? "",
});
const emailText = ({ subject, body }: Pick<Texts, "subject" | "body">) =>
	[subject.trim(), body.trim()].filter(Boolean).join("\n\n");

const intentLabel = (intent: OutreachIntent) =>
	({ referral: t`Ask for a referral`, team: t`Ask about the team`, reconnect: t`Reconnect first` })[intent];
/** A referral helps only before applying, as the server has it. */
const intentsFor = (status: Application["status"]): OutreachIntent[] =>
	status === "saved" ? ["referral", "team", "reconnect"] : ["team", "reconnect"];

/** The first link to a page of theirs that's safe to open. */
const profileOf = (person: Person) => person.profileLinks.find((link) => /^https:\/\//i.test(link));
const firstName = (person: Person) => isolate(person.firstName.trim() || person.name);

/** The people a message about this application can go to, the one to ask first at the top. */
const useReachable = (applicationId: string) =>
	useQuery(orpc.directory.contacts.queryOptions({ input: { applicationId } }));

type ReachOutButtonProps = Pick<WorkspaceTabProps, "application" | "go">;

/** Messages: the way to write to someone the user knows there. Only when there is someone. */
export function ReachOutButton({ application, go }: ReachOutButtonProps) {
	const people = useReachable(application.id);
	if (application.status === "closed" || !people.data?.length) return null;
	return (
		<Button variant="ghost" className="max-sm:gap-1.5 max-sm:px-2" onClick={() => go("messages", { reach: true })}>
			<Icon name="chat-text" />
			<Trans>Reach out</Trans>
		</Button>
	);
}

type HeaderProps = { subtitle?: ReactNode; onBack?: () => void };

const Header = ({ subtitle, onBack }: HeaderProps) => (
	<PageHeader
		title={t`Reach out`}
		className={cn("[&>div]:min-h-9 [&>p]:pt-0 [&>p]:text-sm/6", !subtitle && "pb-3")}
		subtitle={subtitle}
		actions={
			onBack && (
				<Button variant="ghost" onClick={onBack}>
					<Icon name="arrow-left" className="rtl:-scale-x-100" />
					<Trans>Back to messages</Trans>
				</Button>
			)
		}
	/>
);

type ReachOutProps = Pick<WorkspaceTabProps, "application" | "now" | "go"> & {
	/** Whom to write to: a contact, a message just marked as sent, or `true` for the one to ask first. */
	reach: true | string;
};

/** A message to someone the user knows at the company: drafted here, sent by the user, then marked as sent. */
export function ReachOut({ application, reach, now, go }: ReachOutProps) {
	const people = useReachable(application.id);
	const saved = useSavedItems(application.id);
	const [picking, setPicking] = useState(false);
	const change = useRef<HTMLButtonElement | null>(null);
	const items = saved.data?.filter(isOutreach) ?? [];
	const sent = items.find((item) => item.id === reach && item.data.sent);
	// Whoever was first to ask stays, when the list comes back in another order.
	const [first, setFirst] = useState<string>();
	const firstNow = people.data?.[0]?.id;
	if (reach === true && !first && firstNow) setFirst(firstNow);
	const personId = sent?.data.contactId ?? (reach === true ? (first ?? firstNow) : reach);
	const person = people.data?.find(({ id }) => id === personId);
	const onBack = () => go("messages");

	if (application.status === "closed")
		return (
			<>
				<Header onBack={onBack} />
				<EmptyState
					title={t`This application is closed`}
					description={t`Messages you sent about it are in the Library.`}
					action={
						<Button variant="secondary" onClick={() => go("saved")}>
							<Icon name="books" />
							<Trans>Open Library</Trans>
						</Button>
					}
				/>
			</>
		);
	const header = <Header onBack={onBack} subtitle={t`You send it yourself; nothing is sent from here.`} />;
	if (people.isPending)
		return (
			<div className="grid gap-4">
				{header}
				<CareerLoading />
			</div>
		);
	if (people.isError && !people.data)
		return (
			<div className="grid gap-4">
				{header}
				<CareerLoadError onRetry={() => void people.refetch()} />
			</div>
		);
	if (sent)
		return (
			<>
				{header}
				<Sent
					item={sent}
					person={person}
					application={application}
					now={now}
					onAnother={
						people.data.length > 1
							? () => {
									setPicking(true);
									go("messages", { reach: true });
								}
							: undefined
					}
				/>
			</>
		);
	// Someone linked, or a message sent, a moment ago is in the lists after they load again.
	if (!person && (people.isFetching || saved.isFetching))
		return (
			<div className="grid gap-4">
				{header}
				<CareerLoading />
			</div>
		);
	if (!person && people.data.length > 0)
		return (
			<>
				<Header onBack={onBack} />
				<EmptyState
					title={t`This contact isn't available`}
					description={t`They may have been deleted, or work at another company now.`}
					action={
						<Button
							variant="secondary"
							onClick={() => {
								setFirst(undefined);
								setPicking(true);
								go("messages", { reach: true });
							}}
						>
							<Icon name="chat-text" />
							<Trans>Reach out to someone else</Trans>
						</Button>
					}
				/>
			</>
		);
	if (!person)
		return (
			<>
				<Header onBack={onBack} />
				<EmptyState
					title={t`You have no contacts at ${isolate(application.company)}`}
					description={t`Add someone who works there to your Directory, and you can write to them from here.`}
					action={
						<Link
							to="/dashboard/directory"
							search={{ tab: "contacts" }}
							className={buttonVariants({ variant: "secondary" })}
						>
							<Icon name="book-open" />
							<Trans>Open Directory</Trans>
						</Link>
					}
				/>
			</>
		);
	return (
		<>
			{header}
			<AiNotice
				needs={<Trans>Drafting a message needs AI.</Trans>}
				works={<Trans>The people you know here and their profiles work without it.</Trans>}
			/>
			<Compose
				application={application}
				person={person}
				items={items.filter((item) => item.data.contactId === person.id)}
				onSent={(id) => go("messages", { reach: id })}
				to={(locked) => (
					<div className="pt-[22px]">
						<FieldName>
							<Trans>To</Trans>
						</FieldName>
						<PersonLine
							person={person}
							action={
								people.data.length > 1 && (
									<Button
										ref={change}
										size="sm"
										variant="secondary"
										disabled={locked}
										aria-label={t`Change the person`}
										aria-expanded={picking}
										aria-controls="reach-out-people"
										onClick={() => setPicking((open) => !open)}
									>
										<Trans>Change</Trans>
									</Button>
								)
							}
						/>
						{picking && people.data.length > 1 && !locked && (
							<PeopleList
								people={people.data}
								selected={person.id}
								onSelect={(id) => {
									setPicking(false);
									change.current?.focus();
									go("messages", { reach: id });
								}}
							/>
						)}
					</div>
				)}
			/>
		</>
	);
}

type FieldNameProps = { id?: string; children: ReactNode };

const FieldName = ({ id, children }: FieldNameProps) => (
	<p id={id} className="pb-1.5 text-[13px]/[18px] font-medium text-ink-2">
		{children}
	</p>
);

type PersonLineProps = {
	person: Person;
	/** Without it, the position alone. */
	connection?: boolean;
	action?: ReactNode;
};

function PersonLine({ person, connection = true, action }: PersonLineProps) {
	const { locale } = useCareerTime();
	const connected = person.connectedOn
		? t`connected ${formatDateOnly(person.connectedOn, locale)}`
		: t`not connected on LinkedIn`;
	return (
		<div className="flex items-center gap-3">
			<IconTile aria-hidden="true" className="size-8 rounded-sm text-xs">
				{initials(person)}
			</IconTile>
			<span className="grid min-w-0 flex-1">
				<Link
					to="/dashboard/directory"
					search={{ tab: "contacts", contact: person.id }}
					className="w-fit max-w-full text-[15px]/[22px] font-medium [overflow-wrap:anywhere] hover:underline"
				>
					<bdi>{person.name}</bdi>
				</Link>
				<span className="text-[13px]/[18px] [overflow-wrap:anywhere] text-ink-3">
					{[person.position && isolate(person.position), connection && connected].filter(Boolean).join(" · ")}
				</span>
			</span>
			{action}
		</div>
	);
}

type PeopleListProps = { people: Person[]; selected: string; onSelect: (id: string) => void };

/** Everyone who can be written to, by last name under their letters, as the Directory lists them. */
function PeopleList({ people, selected, onSelect }: PeopleListProps) {
	const { locale } = useCareerTime();
	return (
		<div
			id="reach-out-people"
			className="mt-1.5 max-h-[420px] overflow-y-auto rounded-lg border border-line bg-raised px-3 pt-1 pb-2 sm:max-h-[580px]"
		>
			{groupContacts(people, locale).map((group) => (
				<section key={group.key}>
					<h2 className="flex items-baseline gap-2 border-b border-line px-1 pt-3 pb-1 text-sm/5">
						<b className="font-semibold">{group.key === "none" ? t`No last name` : group.key}</b>
						<span className="font-mono text-xs text-ink-3">{group.items.length}</span>
					</h2>
					{group.items.map((person) => {
						const connected = person.connectedOn
							? t`Connected ${formatDateOnly(person.connectedOn, locale)}`
							: t`Not connected`;
						return (
							<button
								key={person.id}
								type="button"
								aria-pressed={person.id === selected}
								onClick={() => onSelect(person.id)}
								className="flex min-h-[52px] w-full items-center gap-3 rounded-md px-1 py-1.5 text-start hover:bg-hover aria-pressed:bg-accent-soft"
							>
								<IconTile aria-hidden="true" className="size-8 rounded-sm text-xs">
									{initials(person)}
								</IconTile>
								<span className="grid min-w-0 flex-1">
									<bdi className="text-sm/5">
										<ContactName contact={person} />
									</bdi>
									<span className="text-[13px]/[18px] text-ink-3">
										{person.lookingForWork && <LookingForWork />}
										{person.position}
										<span className="block sm:hidden">{connected}</span>
									</span>
								</span>
								<span className="shrink-0 text-[13px]/[18px] text-ink-3 tabular-nums max-sm:hidden">{connected}</span>
								<span className="w-[18px] shrink-0">
									{person.id === selected && <Icon name="check" size={18} className="text-accent-text" />}
								</span>
							</button>
						);
					})}
				</section>
			))}
		</div>
	);
}

type ComposeProps = {
	application: Application;
	person: Person;
	/** What was drafted to this person about this application, newest first. */
	items: OutreachItem[];
	onSent: (id: string) => void;
	/** Who it goes to; the person can't change while a draft is being written. */
	to: (locked: boolean) => ReactNode;
};

/** What to ask, the draft to edit, copy and mark as sent, and what it draws on. */
function Compose({ application, person, items, onSent, to }: ComposeProps) {
	const connection = useDefaultProvider();
	const intents = intentsFor(application.status);
	const [asked, setAsked] = useState<{ personId: string; intent: OutreachIntent } | null>(null);
	const unsent = items.find((item) => !item.data.sent && intents.includes(item.data.intent));
	const chosen = asked?.personId === person.id && intents.includes(asked.intent) ? asked.intent : undefined;
	const intent = chosen ?? unsent?.data.intent ?? intents[0] ?? "team";
	const generate = useGenerate(application.id, `outreach:${person.id}`);
	const running = generate.isRunning("outreach");
	// The answer shows at once; the list has it a moment later.
	const written = generate.data?.item;
	const made =
		written && isOutreach(written) && written.data.contactId === person.id && written.data.intent === intent
			? (items.find((item) => item.id === written.id) ?? written)
			: items.find((item) => item.data.intent === intent);
	const draft = made?.data.sent ? undefined : made;
	const noAi = !connection.isUnavailable && !connection.provider;
	const write = () => {
		void generate.run({ task: "outreach", contactId: person.id, intent }).catch(() => {});
	};
	const action = running ? (
		<Working steps={workingSteps("outreach")} />
	) : (
		<>
			<Icon name="sparkle" />
			{draft ? <Trans>Redraft</Trans> : <Trans>Write the draft</Trans>}
		</>
	);

	return (
		<div className={draft ? "grid items-start gap-10 @3xl:grid-cols-[minmax(0,1fr)_264px]" : "max-w-[640px]"}>
			<div className="min-w-0">
				{to(running)}
				{(!noAi || unsent) && (
					<div className="pt-5">
						<FieldName id="reach-out-ask">
							<Trans>What to ask</Trans>
						</FieldName>
						<div role="group" aria-labelledby="reach-out-ask" className="flex flex-wrap gap-1.5">
							{intents.map((value) => (
								<Chip
									key={value}
									pressed={value === intent}
									disabled={running}
									onClick={() => {
										generate.reset();
										setAsked({ personId: person.id, intent: value });
									}}
								>
									{intentLabel(value)}
								</Chip>
							))}
						</div>
						{application.status !== "saved" && (
							<p className="pt-1.5 text-[13px]/[18px] text-ink-3">
								<Trans>You've applied already, and a referral helps only before that.</Trans>
							</p>
						)}
					</div>
				)}
				{draft ? (
					<Draft
						key={person.id}
						draft={draft}
						locked={running}
						application={application}
						person={person}
						onSent={onSent}
						redraft={
							connection.provider && (
								<Button size="sm" variant="ghost" loading={running} onClick={write}>
									{action}
								</Button>
							)
						}
						notice={<GenerateNotice generate={generate} onRetry={write} className="mb-3 w-fit" />}
					/>
				) : noAi ? (
					<div className="flex flex-wrap items-center gap-2 pt-5">
						<OpenProfile person={person} />
						{person.emails[0] && (
							<CopyButton variant="ghost" text={person.emails[0]}>
								<Trans>Copy email address</Trans>
							</CopyButton>
						)}
					</div>
				) : (
					<>
						<div className="flex flex-wrap items-center gap-2 pt-6">
							<Button loading={running} disabled={!connection.provider} onClick={write}>
								{action}
							</Button>
							{generate.isPending && (
								<Button variant="ghost" onClick={generate.stop}>
									<Icon name="stop" />
									<Trans>Stop</Trans>
								</Button>
							)}
						</div>
						{!generate.isPending && <GenerateNotice generate={generate} onRetry={write} className="mt-3 w-fit" />}
						<p className="pt-2 text-[13px]/[18px] text-ink-3">
							<Trans>AI reads their name, position and how you know them, never their email or phone number.</Trans>
						</p>
					</>
				)}
			</div>
			{draft && <DrawsOn person={person} draft={draft} />}
		</div>
	);
}

type DraftProps = {
	draft: OutreachItem;
	/** While another draft is being written to take this one's place. */
	locked: boolean;
	application: Application;
	person: Person;
	onSent: (id: string) => void;
	redraft: ReactNode;
	notice: ReactNode;
};

/** The two texts, edited here and sent by the user from LinkedIn or their own email. */
function Draft({ draft, locked, application, person, onSent, redraft, notice }: DraftProps) {
	const id = useId();
	const [tab, setTab] = useState<"linkedin" | "email">("linkedin");
	const queryClient = useQueryClient();
	const [marking, setMarking] = useState(false);
	// What the dialog was opened on: a newer draft arriving meanwhile isn't what went out.
	const [marked, setMarked] = useState<Marked | null>(null);
	const session = useSessionDraft(
		`outreach:${draft.id}`,
		textsOf(draft.data),
		(value) => textsSchema.safeParse(value).data,
	);
	const texts = session.value;
	const channel = draft.data.email ? tab : "linkedin";
	const text = channel === "email" ? emailText(texts) : texts.linkedin.trim();
	const empty = !(channel === "email" ? texts.body : texts.linkedin).trim();
	const address = person.emails[0];
	const set = (patch: Partial<Texts>) => session.setValue((current) => ({ ...current, ...patch }));
	const mark = useMutation({
		...orpc.career.markOutreachSent.mutationOptions(),
		onSuccess: (item) => {
			queryClient.setQueryData(orpc.career.savedItems.queryKey({ input: { applicationId: application.id } }), (items) =>
				items?.map((other) => (other.id === item.id ? { ...other, data: item.data } : other)),
			);
			marked?.forgetEdits();
			toast.add({ type: "success", description: t`Marked as sent.` });
		},
		onError: (error) =>
			toastError(error, t`Couldn't mark it as sent. Nothing was changed; try again.`, { allowServerMessage: true }),
	});
	const fieldClassName = "field-sizing-content resize-none px-3 py-2.5 text-sm/[22px] pointer-coarse:text-base";

	return (
		<>
			<SectionHeading className="pt-7" note={t`edit before sending`} action={redraft}>
				<Trans>Your message</Trans>
			</SectionHeading>
			{notice}
			{draft.data.email && (
				<div className="pb-2.5">
					<SegmentedControl aria-label={t`Channel`} value={tab} onValueChange={(value) => setTab(value as typeof tab)}>
						<SegmentedControlItem value="linkedin">LinkedIn</SegmentedControlItem>
						<SegmentedControlItem value="email">{t`Email`}</SegmentedControlItem>
					</SegmentedControl>
				</div>
			)}
			{channel === "linkedin" ? (
				<>
					<Textarea
						dir="auto"
						aria-label={t`Your message`}
						value={texts.linkedin}
						readOnly={locked}
						maxLength={OUTREACH_SENT_CHARS}
						onChange={(event) => set({ linkedin: event.target.value })}
						className={cn(fieldClassName, person.connectedOn ? "min-h-[170px]" : "min-h-[110px]")}
					/>
					{!person.connectedOn && (
						<p className="flex flex-wrap justify-between gap-x-3 pt-1 text-xs/4 text-ink-3">
							<span>
								<Trans>LinkedIn's limit for an invitation note</Trans>
							</span>
							<span className={cn("tabular-nums", text.length > LINKEDIN_NOTE_CHARS && "text-danger-text")}>
								{t`${text.length} of ${LINKEDIN_NOTE_CHARS}`}
							</span>
						</p>
					)}
				</>
			) : (
				<div className="grid gap-3">
					{address && (
						<div className="grid gap-1.5">
							<Label htmlFor={`${id}-address`}>
								<Trans>Email address</Trans>
							</Label>
							<div className="flex gap-2">
								<Input id={`${id}-address`} readOnly value={address} />
								<CopyIconButton text={address} label={t`Copy the address`} />
							</div>
						</div>
					)}
					<div className="grid gap-1.5">
						<Label htmlFor={`${id}-subject`}>
							<Trans>Subject</Trans>
						</Label>
						<div className="flex gap-2">
							<Input
								dir="auto"
								id={`${id}-subject`}
								value={texts.subject}
								readOnly={locked}
								onChange={(event) => set({ subject: event.target.value })}
							/>
							<CopyIconButton text={texts.subject} label={t`Copy the subject`} />
						</div>
					</div>
					<div className="grid gap-1.5">
						<Label htmlFor={`${id}-body`}>
							<Trans>Message</Trans>
						</Label>
						<Textarea
							dir="auto"
							id={`${id}-body`}
							value={texts.body}
							readOnly={locked}
							maxLength={OUTREACH_SENT_CHARS}
							onChange={(event) => set({ body: event.target.value })}
							className={cn(fieldClassName, "min-h-[170px]")}
						/>
					</div>
				</div>
			)}
			<div className="flex flex-wrap items-center gap-2 pt-3 max-sm:gap-1.5">
				<CopyButton key={channel} variant="primary" text={channel === "email" ? texts.body : texts.linkedin}>
					<Trans>Copy</Trans>
				</CopyButton>
				{channel === "linkedin" && <OpenProfile person={person} />}
				<Button
					variant="ghost"
					className="max-sm:px-2"
					disabled={locked || empty || text.length > OUTREACH_SENT_CHARS}
					onClick={() => {
						setMarked({ draft, text, from: channel, forgetEdits: session.clear });
						setMarking(true);
					}}
				>
					<Icon name="check" />
					<Trans>Mark as sent</Trans>
				</Button>
			</div>
			{!address && <Missing person={person}>{t`No email address for ${firstName(person)}.`}</Missing>}
			{channel === "linkedin" && !profileOf(person) && (
				<Missing person={person}>{t`No profile link for ${firstName(person)}.`}</Missing>
			)}
			<Dialog open={marking} onOpenChange={(open) => (open || !mark.isPending) && setMarking(open)}>
				<DialogContent closeLabel={t`Close`}>
					{marked && (
						<MarkAsSent
							application={application}
							person={person}
							from={marked.from}
							busy={mark.isPending}
							onCancel={() => setMarking(false)}
							onSubmit={(input) =>
								mark.mutate(
									{ ...input, id: marked.draft.id, text: marked.text },
									{
										// Not when they've moved on to another page or person.
										onSuccess: (item) => {
											setMarking(false);
											onSent(item.id);
										},
									},
								)
							}
						/>
					)}
				</DialogContent>
			</Dialog>
		</>
	);
}

type MissingProps = { person: Person; children: ReactNode };

const Missing = ({ person, children }: MissingProps) => (
	<p className="flex flex-wrap items-center gap-x-2 pt-3 text-[13px]/[18px] text-ink-3">
		{children}
		<Link
			to="/dashboard/directory"
			search={{ tab: "contacts", contact: person.id }}
			className="touch-target relative font-medium text-accent-text underline-offset-4 hover:underline"
		>
			<Trans>Add one in Directory</Trans>
		</Link>
	</p>
);

type OpenProfileProps = { person: Person };

function OpenProfile({ person }: OpenProfileProps) {
	const href = profileOf(person);
	if (!href) return null;
	return (
		<a
			href={href}
			target="_blank"
			rel="noopener noreferrer"
			className={buttonVariants({ variant: "secondary", className: "max-sm:px-3" })}
		>
			<Icon name="arrow-square-out" />
			<Trans>Open profile</Trans>
		</a>
	);
}

/** Copies, and says so for a moment. */
function useCopy(text: string) {
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const timer = window.setTimeout(() => setCopied(false), 1400);
		return () => window.clearTimeout(timer);
	}, [copied]);
	const copy = () =>
		void navigator.clipboard.writeText(text).then(
			() => setCopied(true),
			() => toast.add({ type: "error", description: t`Couldn't copy to the clipboard. Try again.` }),
		);
	const icon: IconName = copied ? "check" : "copy";
	return { copied, copy, icon };
}

type CopyButtonProps = { text: string; variant: "primary" | "secondary" | "ghost"; children: ReactNode };

function CopyButton({ text, variant, children }: CopyButtonProps) {
	const { copied, copy, icon } = useCopy(text);
	return (
		<Button variant={variant} disabled={!text.trim()} onClick={copy}>
			<Icon name={icon} />
			<span aria-live="polite">{copied ? <Trans>Copied</Trans> : children}</span>
		</Button>
	);
}

type CopyIconButtonProps = { text: string; label: string };

function CopyIconButton({ text, label }: CopyIconButtonProps) {
	const { copied, copy, icon } = useCopy(text);
	return (
		<IconButton
			icon={icon}
			label={copied ? t`Copied` : label}
			variant="secondary"
			className="size-10"
			disabled={!text.trim()}
			onClick={copy}
		/>
	);
}

type DrawsOnProps = { person: Person; draft: OutreachItem };

/** What the draft was written from: how they know each other, and the facts it used. */
function DrawsOn({ person, draft }: DrawsOnProps) {
	const { locale } = useCareerTime();
	const query = useQuery(orpc.career.facts.queryOptions({ input: { applicationId: null, all: true } }));
	const facts = query.data?.filter((fact) => draft.evidence.factIds.includes(fact.id)) ?? [];
	const missing = t`Not recorded`;
	const row = "grid gap-px border-b border-line py-2 last:border-b-0";
	return (
		<aside>
			<SectionHeading className="pt-[22px]">
				<Trans>What it draws on</Trans>
			</SectionHeading>
			<dl className="grid">
				<div className={row}>
					<dt className="text-[13px]/[18px] text-ink-3">
						<Trans>How you know them</Trans>
					</dt>
					<dd dir="auto" className="text-sm/5 [overflow-wrap:anywhere]">
						{person.relationship || missing}
					</dd>
				</div>
				<div className={row}>
					<dt className="text-[13px]/[18px] text-ink-3">
						<Trans>Last contacted</Trans>
					</dt>
					{/* A calendar day, kept at noon UTC. */}
					<dd className="text-sm/5">
						{person.lastContactedAt ? formatDateOnly(dayKey(person.lastContactedAt, "UTC"), locale) : missing}
					</dd>
				</div>
				{facts.length > 0 && (
					<div className="grid gap-1 py-2">
						<dt className="text-[13px]/[18px] text-ink-3">
							{plural(facts.length, { one: "# fact from Knowledge", other: "# facts from Knowledge" })}
						</dt>
						{facts.map((fact) => (
							<dd key={fact.id} className="text-sm/5">
								<Link
									dir="auto"
									to="/dashboard/career/knowledge/facts"
									search={{ highlight: fact.id }}
									className="line-clamp-4 [overflow-wrap:anywhere] text-accent-text hover:underline"
								>
									{fact.text}
								</Link>
							</dd>
						))}
					</div>
				)}
			</dl>
		</aside>
	);
}

type Marked = {
	draft: OutreachItem;
	/** The text as edited, which is what's kept. */
	text: string;
	from: "linkedin" | "email";
	forgetEdits: () => void;
};

type MarkAsSentProps = {
	application: Application;
	person: Person;
	from: Marked["from"];
	busy: boolean;
	onCancel: () => void;
	onSubmit: (input: { channel: OutreachChannel; followUpAt?: Date; followUpNote?: string }) => void;
};

const DAYS_UNTIL_FOLLOW_UP = 7;
const DAY = 86_400_000;

function MarkAsSent({ application, person, from, busy, onCancel, onSubmit }: MarkAsSentProps) {
	const id = useId();
	const time = useCareerTime();
	const [today] = useState(() => dayKey(new Date(), time.timeZone));
	const [channel, setChannel] = useState<OutreachChannel>(from);
	const existing = followUpInstant(application, time.timeZone);
	const [remind, setRemind] = useState(!existing);
	const [date, setDate] = useState(() => dayKey(new Date(Date.parse(today) + DAYS_UNTIL_FOLLOW_UP * DAY), "UTC"));

	return (
		<>
			<DialogHeader>
				<DialogTitle>
					<Trans>Mark as sent</Trans>
				</DialogTitle>
				<DialogDescription>
					{t`Keeps this text and adds it to this job's timeline and ${firstName(person)}'s.`}
				</DialogDescription>
			</DialogHeader>
			<form
				id={`${id}-form`}
				className="grid gap-4"
				onSubmit={(event) => {
					event.preventDefault();
					onSubmit({
						channel,
						// A day alone reminds at 09:00 in the account's timezone.
						...(remind
							? { followUpAt: new Date(`${date}T00:00:00Z`), followUpNote: t`Follow up with ${person.name}` }
							: {}),
					});
				}}
			>
				<div className="grid gap-1.5">
					<span id={`${id}-channel`} className="text-[13px] leading-[18px] font-medium text-ink-2">
						<Trans>Sent on</Trans>
					</span>
					<div>
						<SegmentedControl
							aria-labelledby={`${id}-channel`}
							value={channel}
							onValueChange={(value) => setChannel(value as OutreachChannel)}
						>
							<SegmentedControlItem value="linkedin">LinkedIn</SegmentedControlItem>
							<SegmentedControlItem value="email">{t`Email`}</SegmentedControlItem>
							<SegmentedControlItem value="other">{t`Other`}</SegmentedControlItem>
						</SegmentedControl>
					</div>
				</div>
				<div>
					<SwitchRow
						checked={remind}
						onCheckedChange={setRemind}
						label={t`Remind me to follow up`}
						description={
							existing
								? t`This job already has a follow-up on ${time.day(existing)}. Turning this on replaces it.`
								: t`It becomes this job's next step.`
						}
					/>
					{remind && (
						<div className="grid gap-1.5 pt-2">
							<Label htmlFor={`${id}-date`}>
								<Trans>Remind me on</Trans>
							</Label>
							<DateField
								id={`${id}-date`}
								required
								min={today}
								value={date}
								onChange={(event) => setDate(event.target.value)}
								className="sm:w-[220px]"
							/>
						</div>
					)}
				</div>
			</form>
			<DialogFooter>
				<Button variant="ghost" disabled={busy} onClick={onCancel}>
					<Trans>Cancel</Trans>
				</Button>
				<Button type="submit" form={`${id}-form`} loading={busy}>
					<Trans>Mark as sent</Trans>
				</Button>
			</DialogFooter>
		</>
	);
}

type SentTextProps = { item: OutreachItem; now: Date; actions?: ReactNode };

/** The text that went out. A draft never marked as sent shows both of its texts. */
function SentText({ item, now, actions }: SentTextProps) {
	const time = useCareerTime();
	const { sent, email, linkedin } = item.data;
	const note = () => {
		if (!sent) return t`not marked as sent`;
		const day = time.date(sent.at) === time.date(now) ? t`today` : time.date(sent.at);
		if (sent.channel === "linkedin") return t`sent ${day} on LinkedIn`;
		return sent.channel === "email" ? t`sent ${day} by email` : t`sent ${day}`;
	};
	const texts = sent
		? [{ label: null, text: sent.text }]
		: [{ label: "LinkedIn", text: linkedin }, ...(email ? [{ label: t`Email`, text: emailText(email) }] : [])];
	return (
		<>
			<SectionHeading className="pt-7" note={note()}>
				<Trans>Your message</Trans>
			</SectionHeading>
			{texts.map(({ label, text }, index) => (
				<div key={label} className={index > 0 ? "pt-5" : undefined}>
					{label && <FieldName>{label}</FieldName>}
					<p
						dir="auto"
						className="mt-0.5 rounded-lg bg-sunken px-3.5 py-3 text-sm/[22px] [overflow-wrap:anywhere] whitespace-pre-wrap text-ink-2"
					>
						{text}
					</p>
					<div className="flex flex-wrap items-center gap-2 pt-3">
						<CopyButton variant="secondary" text={text}>
							<Trans>Copy</Trans>
						</CopyButton>
						{actions}
					</div>
				</div>
			))}
		</>
	);
}

type SentProps = {
	item: OutreachItem;
	/** Missing once they were deleted from the Directory. */
	person: Person | undefined;
	application: Application;
	now: Date;
	onAnother: (() => void) | undefined;
};

/** Just marked as sent: the text as kept, and the reminder it set. */
function Sent({ item, person, application, now, onAnother }: SentProps) {
	const { locale, timeZone } = useCareerTime();
	const [editing, setEditing] = useState(false);
	const step = useShownStep()(application, now, timeZone);
	const text = describeNextStep(step, application, locale, timeZone);
	const reminder = step.kind === "follow-up";
	return (
		<div className={reminder ? "grid items-start gap-10 @3xl:grid-cols-[minmax(0,1fr)_264px]" : "max-w-[640px]"}>
			<div className="min-w-0">
				<div className="pt-[22px]">
					{person ? <PersonLine person={person} /> : <bdi className="font-medium">{item.data.name}</bdi>}
				</div>
				<SentText
					item={item}
					now={now}
					actions={
						onAnother && (
							<Button variant="ghost" onClick={onAnother}>
								<Icon name="chat-text" />
								<Trans>Reach out to someone else</Trans>
							</Button>
						)
					}
				/>
			</div>
			{reminder && (
				<aside>
					<SectionHeading className="pt-[22px]">
						<Trans>Next step</Trans>
					</SectionHeading>
					<List>
						<ListRow
							leading={<Icon name={text.icon} size={20} className="text-ink-3" />}
							title={text.title}
							subtitle={text.sub}
							trailing={
								<Button
									variant="link"
									className="h-auto p-0 text-sm/5 text-accent-text"
									aria-label={t`Edit the follow-up`}
									onClick={() => setEditing(true)}
								>
									<Trans>Edit</Trans>
								</Button>
							}
						/>
					</List>
					<FollowUpDialog application={application} open={editing} onOpenChange={setEditing} />
				</aside>
			)}
		</div>
	);
}

type ReachOutRecordProps = Pick<WorkspaceTabProps, "application" | "now"> & { item: SavedItem };

/** A message opened from the Library: as it was kept, to read and copy. */
export function ReachOutRecord({ application, item, now }: ReachOutRecordProps) {
	const people = useReachable(application.id);
	if (!isOutreach(item)) return null;
	const person = people.data?.find(({ id }) => id === item.data.contactId);
	return (
		<>
			<Header subtitle={intentLabel(item.data.intent)} />
			<div className="max-w-[640px]">
				<div className="pt-[22px]">
					{person ? (
						<PersonLine person={person} connection={false} />
					) : (
						<bdi className="font-medium">{item.data.name}</bdi>
					)}
				</div>
				<SentText item={item} now={now} />
			</div>
		</>
	);
}
