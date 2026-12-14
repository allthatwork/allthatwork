import type { RouterOutput } from "@/libs/orpc/client";
import type { DirectoryGroup, DirectoryGroupKey } from "@reactive-resume/schema/directory-names";
import type { KeyboardEvent, ReactNode } from "react";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { contactSortKey, DIRECTORY_LETTERS } from "@reactive-resume/schema/directory-names";
import { Badge } from "@reactive-resume/ui/components/badge";
import { cn } from "@reactive-resume/utils/style";
import { JobsButton, jobsLink, WatchBox } from "./watch";
import { useCareerTime } from "@/features/career/shared";

type Contact = RouterOutput["directory"]["contacts"][number];
type Company = RouterOutput["directory"]["companies"][number];

const groupLabel = (key: DirectoryGroupKey) => (key === "none" ? t`No last name` : key);

type GroupedListProps<T> = {
	label: string;
	groups: DirectoryGroup<T>[];
	head?: ReactNode;
	rowKey: (item: T) => string;
	renderRow: (item: T) => ReactNode;
	/** Beside the details: rows are separate, rounded and highlighted when selected, on the pane's sunken ground. */
	compact?: boolean;
};

export function GroupedList<T>({ label, groups, head, rowKey, renderRow, compact = false }: GroupedListProps<T>) {
	const id = useId();
	const present = new Set(groups.map((group) => group.key));
	const jump = (key: DirectoryGroupKey) =>
		document.getElementById(`${id}-${key}`)?.scrollIntoView({ block: "start", behavior: "smooth" });
	return (
		<div className="grid grid-cols-[minmax(0,1fr)_0.875rem] items-start gap-1.5 sm:grid-cols-[minmax(0,1fr)_1rem] sm:gap-2">
			<div aria-label={label} role="region" className="min-w-0">
				{head}
				{groups.map((group) => (
					<section
						key={group.key}
						id={`${id}-${group.key}`}
						aria-labelledby={`${id}-${group.key}-label`}
						className={compact ? "scroll-mt-14 pointer-coarse:scroll-mt-16" : "scroll-mt-2"}
					>
						<h3
							id={`${id}-${group.key}-label`}
							className={cn(
								"sticky z-10 flex h-9 items-center gap-2 border-b border-line px-2.5 pt-1 text-sm font-semibold",
								// Beside the details the pane's search stays above the letters.
								compact ? "top-14 bg-sunken pointer-coarse:top-16" : "top-0 bg-bg",
							)}
						>
							{groupLabel(group.key)}
							<span className="font-mono text-xs font-medium text-ink-3">{group.items.length}</span>
						</h3>
						<ul className={compact ? "grid gap-0.5 py-1" : undefined}>
							{group.items.map((item) => (
								<li
									key={rowKey(item)}
									className={cn(
										"scroll-mb-2",
										compact
											? "scroll-mt-24 pointer-coarse:scroll-mt-26"
											: "scroll-mt-10 border-b border-line last:border-b-0",
									)}
								>
									{renderRow(item)}
								</li>
							))}
						</ul>
					</section>
				))}
			</div>
			<nav
				aria-label={t`Jump to a letter`}
				className={cn(
					"sticky grid content-start",
					compact ? "top-16 pointer-coarse:top-18" : "top-2",
					"gap-px pt-0.5 text-center text-[9px] leading-[1.35] font-semibold sm:text-[10px]",
				)}
			>
				{DIRECTORY_LETTERS.map((letter) =>
					present.has(letter) ? (
						<button
							key={letter}
							type="button"
							aria-label={t`Jump to ${letter}`}
							className="rounded-xs text-accent-text transition-colors hover:bg-hover"
							onClick={() => jump(letter)}
						>
							{letter}
						</button>
					) : (
						<span key={letter} aria-hidden="true" className="font-normal text-line-2">
							{letter}
						</span>
					),
				)}
			</nav>
		</div>
	);
}

export function initials(contact: Pick<Contact, "firstName" | "lastName" | "name">) {
	const letter = (value: string) => /\p{L}|\p{N}/u.exec(value)?.[0]?.toUpperCase() ?? "";
	const last = contactSortKey(contact.lastName);
	if (last) return `${letter(contact.firstName)}${letter(last)}`;
	const words = (contact.firstName || contact.name).split(/\s+/).filter((word) => letter(word));
	return `${letter(words[0] ?? "")}${words.length > 1 ? letter(words.at(-1) ?? "") : ""}`;
}

type ContactNameProps = { contact: Pick<Contact, "firstName" | "lastName" | "name"> };
export function ContactName({ contact }: ContactNameProps) {
	const last = contact.lastName.trim();
	if (!last) return <>{contact.name}</>;
	const key = contactSortKey(last);
	const [bold, rest] = key && last.startsWith(key) ? [key, last.slice(key.length)] : [last, ""];
	return (
		<>
			{contact.firstName && `${contact.firstName} `}
			<b className="font-semibold">{bold}</b>
			{rest}
		</>
	);
}

function LookingForWork() {
	return (
		<Badge variant="accent" className="me-1.5 align-[1px]">
			<Trans>Looking for work</Trans>
		</Badge>
	);
}

function useShortDate() {
	const { format } = useCareerTime();
	const [year] = useState(() => new Date().getFullYear());
	return (value: Date | string | null) =>
		value
			? format(value, {
					month: "short",
					day: "numeric",
					...(new Date(value).getFullYear() === year ? {} : { year: "numeric" }),
				})
			: "—";
}

/** What the split view hands a row: its layout, whether it's the selected one, and the props for its link. */
export type DirectoryRowControls = {
	/** Beside the details: the compact two-line row. Otherwise the full row, as on a page of its own. */
	compact: boolean;
	selected: boolean;
	link: {
		"data-directory-row": string;
		"aria-current": "true" | undefined;
		resetScroll: boolean;
		onClick: () => void;
		onKeyDown: (event: KeyboardEvent<HTMLAnchorElement>) => void;
	};
};

// A row beside the details: rounded, highlighted when selected, hovered to the surface colour of the pane.
const compactRowClassName = (selected: boolean) =>
	cn(
		"relative grid items-center gap-x-2.5 gap-y-0.5 rounded-lg border px-2.5 py-2 text-sm transition-colors duration-quick",
		selected ? "border-accent/30 bg-accent-soft" : "border-transparent hover:bg-surface",
	);
const rowLinkClassName =
	"after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:rounded-sm focus-visible:after:ring-2 focus-visible:after:ring-accent";

const CONTACT_COLUMNS = "sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)_minmax(0,9rem)_5.5rem]";
const COMPANY_CONTACT_COLUMNS = "sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)_5.5rem]";
const COMPANY_COLUMNS = "sm:grid-cols-[minmax(0,1fr)_4.5rem_6rem_9.5rem_3rem]";

type ListHeadProps = { columns: string; children: ReactNode };
function ListHead({ columns, children }: ListHeadProps) {
	return (
		<div
			aria-hidden="true"
			className={cn(
				"hidden h-9 items-center gap-3 border-b border-line px-2.5 text-xs font-medium text-ink-3 sm:grid",
				columns,
			)}
		>
			{children}
		</div>
	);
}

export function ContactsHead() {
	return (
		<ListHead columns={CONTACT_COLUMNS}>
			<span>
				<Trans>Name</Trans>
			</span>
			<span>
				<Trans>Position</Trans>
			</span>
			<span>
				<Trans>Company</Trans>
			</span>
			<span className="text-end">
				<Trans>Last contact</Trans>
			</span>
		</ListHead>
	);
}

type ContactRowProps = {
	contact: Contact;
	company?: { id: string; name: string } | null | undefined;
	showCompany?: boolean;
	/** From the split view; compact beside the details: a two-line row with its mark, name, and position and company. */
	split?: DirectoryRowControls | undefined;
};

export function ContactRow({ contact, company, showCompany = true, split }: ContactRowProps) {
	const shortDate = useShortDate();
	const position = (
		<>
			{contact.lookingForWork && <LookingForWork />}
			{contact.position}
		</>
	);
	if (split?.compact)
		return (
			<div className={cn(compactRowClassName(split.selected), "grid-cols-[auto_minmax(0,1fr)]")}>
				<span
					aria-hidden="true"
					className="row-span-2 grid size-8 shrink-0 place-items-center rounded-full bg-surface text-[11px] font-semibold text-ink-2"
				>
					{initials(contact)}
				</span>
				<Link
					{...split.link}
					to="/dashboard/directory"
					search={{ tab: "contacts", contact: contact.id }}
					className={cn(
						"min-w-0 [overflow-wrap:anywhere]",
						split.selected ? "text-accent-text" : "text-ink",
						rowLinkClassName,
					)}
				>
					<ContactName contact={contact} />
				</Link>
				<span className="min-w-0 text-[13px]/[18px] [overflow-wrap:anywhere] text-ink-2">
					{position}
					{company && contact.position && " · "}
					{company && (
						// Its own link above the row's: the employer opens on the Companies tab.
						<Link
							to="/dashboard/directory"
							search={{ tab: "companies", company: company.id }}
							className="relative z-1 text-accent-text underline-offset-2 hover:underline"
						>
							{company.name}
						</Link>
					)}
				</span>
			</div>
		);
	return (
		<div
			className={cn(
				"relative grid gap-0.5 px-2.5 py-2 text-sm transition-colors duration-quick hover:bg-hover sm:min-h-9 sm:items-center sm:gap-3 sm:py-1",
				showCompany ? CONTACT_COLUMNS : COMPANY_CONTACT_COLUMNS,
			)}
		>
			<span className="flex min-w-0 items-center gap-2">
				<span
					aria-hidden="true"
					className="hidden size-6 shrink-0 place-items-center rounded-sm bg-sunken text-[11px] font-semibold text-ink-2 sm:grid"
				>
					{initials(contact)}
				</span>
				<Link
					{...split?.link}
					to="/dashboard/directory"
					search={{ tab: "contacts", contact: contact.id }}
					className="[overflow-wrap:anywhere] text-ink after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:rounded-sm focus-visible:after:ring-2 focus-visible:after:ring-accent"
				>
					<ContactName contact={contact} />
				</Link>
			</span>
			<span className="[overflow-wrap:anywhere] text-ink-2 sm:hidden">
				{position}
				{showCompany && company && (contact.position ? ` · ${company.name}` : company.name)}
			</span>
			<span className="hidden [overflow-wrap:anywhere] text-ink-2 sm:block">{position}</span>
			{showCompany && (
				<span className="hidden min-w-0 sm:block">
					{company ? (
						<Link
							to="/dashboard/directory"
							search={{ tab: "companies", company: company.id }}
							className="relative z-1 block [overflow-wrap:anywhere] text-accent-text hover:underline"
						>
							{company.name}
						</Link>
					) : (
						<span className="text-ink-3">
							<Trans>No company</Trans>
						</span>
					)}
				</span>
			)}
			<span className="hidden text-end text-ink-2 tabular-nums sm:block">{shortDate(contact.lastContactedAt)}</span>
		</div>
	);
}

export function CompaniesHead() {
	return (
		<ListHead columns={COMPANY_COLUMNS}>
			<span>
				<Trans>Company</Trans>
			</span>
			<span className="text-end">
				<Trans>Contacts</Trans>
			</span>
			<span className="text-end">
				<Trans>Applications</Trans>
			</span>
			<span>
				<Trans>Jobs</Trans>
			</span>
			<span className="text-center">
				<Trans>Watch</Trans>
			</span>
		</ListHead>
	);
}

const hostname = (website: string | null) => {
	if (!website) return null;
	try {
		return new URL(website).hostname.replace(/^www\./, "");
	} catch {
		return null;
	}
};

type CompanyRowProps = {
	company: Company;
	/** From the split view; compact beside the details: its mark, name and counts, then Jobs and Watch. */
	split?: DirectoryRowControls | undefined;
};

export function CompanyRow({ company, split }: CompanyRowProps) {
	const domain = hostname(company.website);
	const jobs = jobsLink(company);
	const open = jobs && jobs.count !== null ? t`${jobs.count} open` : "";
	const counts = [
		company.contactCount === 1 ? t`1 contact` : company.contactCount ? t`${company.contactCount} contacts` : "",
		company.applicationCount === 1
			? t`1 application`
			: company.applicationCount
				? t`${company.applicationCount} applications`
				: "",
	].filter(Boolean);
	const phoneLine: { key: string; node: ReactNode }[] = [
		...(open ? [{ key: "open", node: open }] : []),
		...(jobs
			? [
					{
						key: "jobs",
						node: (
							<a href={jobs.url} target="_blank" rel="noopener noreferrer" className="relative z-1 text-accent-text">
								{t`Jobs`} ↗
							</a>
						),
					},
				]
			: []),
		...counts.map((text) => ({ key: text, node: text })),
	];
	if (split?.compact)
		return (
			<div className={cn(compactRowClassName(split.selected), "grid-cols-[auto_minmax(0,1fr)_auto]")}>
				<span className="row-span-2">
					<CompanyLogo name={company.name} website={company.website} size="sm" />
				</span>
				<Link
					{...split.link}
					to="/dashboard/directory"
					search={{ tab: "companies", company: company.id }}
					className={cn(
						"min-w-0 font-medium [overflow-wrap:anywhere]",
						split.selected ? "text-accent-text" : "text-ink",
						rowLinkClassName,
					)}
				>
					{company.name}
				</Link>
				<span className="col-start-3 row-span-2 row-start-1 flex items-center gap-2">
					{jobs && <JobsButton url={jobs.url} />}
					<WatchBox company={company} />
				</span>
				{(open || counts.length > 0) && (
					<span className="col-start-2 min-w-0 text-[13px]/[18px] text-ink-2">
						{[open, ...counts].filter(Boolean).join(" · ")}
					</span>
				)}
			</div>
		);
	return (
		<div
			className={cn(
				"relative grid grid-cols-[minmax(0,1fr)_1.5rem] gap-x-2 gap-y-0.5 px-2.5 py-2 text-sm transition-colors duration-quick hover:bg-hover sm:min-h-9 sm:items-center sm:gap-3 sm:py-1",
				COMPANY_COLUMNS,
			)}
		>
			<span className="flex min-w-0 items-center gap-2">
				<CompanyLogo name={company.name} website={company.website} size="sm" />
				<Link
					{...split?.link}
					to="/dashboard/directory"
					search={{ tab: "companies", company: company.id }}
					className="font-medium [overflow-wrap:anywhere] text-ink after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:rounded-sm focus-visible:after:ring-2 focus-visible:after:ring-accent"
				>
					{company.name}
				</Link>
				{domain && <span className="hidden truncate text-[13px] text-ink-3 sm:inline">{domain}</span>}
			</span>
			{phoneLine.length > 0 && (
				<span className="col-start-1 row-start-2 truncate text-ink-2 sm:hidden">
					{phoneLine.map((part, index) => (
						<span key={part.key}>
							{index > 0 && " · "}
							{part.node}
						</span>
					))}
				</span>
			)}
			<span className="hidden text-end text-ink-2 tabular-nums sm:block">{company.contactCount}</span>
			<span className="hidden text-end text-ink-2 tabular-nums sm:block">{company.applicationCount}</span>
			<span className="hidden min-w-0 items-center gap-1.5 whitespace-nowrap sm:flex">
				{jobs ? (
					<>
						{open && <span className="ms-auto text-ink-2 tabular-nums">{open}</span>}
						<JobsButton url={jobs.url} className={open ? undefined : "ms-auto"} />
					</>
				) : (
					<span className="text-ink-3">—</span>
				)}
			</span>
			<span className="col-start-2 row-span-2 row-start-1 flex items-center justify-center sm:col-start-auto sm:row-span-1 sm:row-start-auto">
				<WatchBox company={company} />
			</span>
		</div>
	);
}

type CompanyLogoProps = { name: string; website: string | null; size?: "sm" | "md" | "lg" };
const LOGO_SIZES = {
	sm: { box: "size-6 rounded-xs text-[11px]", px: 24 },
	md: { box: "size-10 rounded-md text-sm", px: 40 },
	lg: { box: "size-10 rounded-md", px: 40 },
};

export function CompanyLogo({ name, website, size = "lg" }: CompanyLogoProps) {
	const [failed, setFailed] = useState<string | null>(null);
	const { box, px } = LOGO_SIZES[size];
	let icon: string | null = null;
	try {
		icon = website ? new URL("/favicon.ico", website).href : null;
	} catch {
		icon = null;
	}
	return (
		<span
			className={cn(
				"relative grid shrink-0 place-items-center overflow-hidden bg-sunken font-sans font-semibold text-ink-2",
				box,
			)}
			aria-hidden="true"
		>
			{name.slice(0, 1).toUpperCase()}
			{icon && failed !== icon && (
				<img
					src={icon}
					alt=""
					width={px}
					height={px}
					loading="lazy"
					referrerPolicy="no-referrer"
					className="absolute inset-0 size-full bg-sunken object-contain p-0.5"
					onError={() => setFailed(icon)}
				/>
			)}
		</span>
	);
}

export { hostname, useShortDate };
