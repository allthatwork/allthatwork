import type { RouterOutput } from "@/libs/orpc/client";
import { t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { employmentProblem } from "@reactive-resume/schema/directory";
import { formatResumeDates } from "@reactive-resume/schema/resume/dates";
import { Button } from "@reactive-resume/ui/components/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@reactive-resume/ui/components/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@reactive-resume/ui/components/dropdown-menu";
import { Icon } from "@reactive-resume/ui/components/icon";
import { Input } from "@reactive-resume/ui/components/input";
import { Field, useRefreshDirectory } from "./form";
import { List, ListRow } from "@/components/calm/list-row";
import { SectionHeading } from "@/components/calm/section-heading";
import { MonthYearInput } from "@/components/input/month-year-input";
import { useConfirm } from "@/hooks/use-confirm";
import { client, orpc } from "@/libs/orpc/client";

type ContactDetail = RouterOutput["directory"]["contact"];
type Employment = ContactDetail["employment"][number];

/** "Mar 2021 – Jun 2024", "From Mar 2021", "Until 2018", or nothing without dates. */
function employmentDates({ startedOn: start, endedOn: end }: Employment, locale: string) {
	const dates = formatResumeDates({ start, end, present: false }, { locale });
	if (start && end) return dates;
	return start ? t`From ${dates}` : end ? t`Until ${dates}` : "";
}

type CompanyHistoryProps = { contact: ContactDetail["contact"]; employment: Employment[] };

/** A contact's past positions: undated ones first, then the newest, as the server orders them. */
export function CompanyHistory({ contact, employment }: CompanyHistoryProps) {
	const { i18n } = useLingui();
	const confirm = useConfirm();
	const refresh = useRefreshDirectory();
	// The position stays while the dialog closes, so its title doesn't change on the way out.
	const [editor, setEditor] = useState<{ open: boolean; employment: Employment | null }>({
		open: false,
		employment: null,
	});
	const remove = useMutation({
		mutationFn: (id: string) => client.directory.deleteEmployment({ id }),
		onSuccess: refresh,
	});
	const askToDelete = async ({ id, position, companyName, companyId }: Employment) => {
		const contactName = contact.name;
		const what = position || companyName;
		const removed =
			position && companyName
				? t`${position} at ${companyName} is removed from ${contactName}'s history.`
				: t`${what} is removed from ${contactName}'s history.`;
		const confirmed = await confirm(t`Delete this position?`, {
			description: companyId ? `${removed} ${t`The company stays in your Directory.`}` : removed,
			confirmText: t`Delete`,
			cancelText: t`Keep position`,
			variant: "danger",
		});
		if (confirmed) remove.mutate(id);
	};
	return (
		<>
			<SectionHeading
				action={
					<button type="button" onClick={() => setEditor({ open: true, employment: null })}>
						<Trans>Add position</Trans>
					</button>
				}
			>
				<Trans>Company history</Trans>
			</SectionHeading>
			{employment.length > 0 ? (
				<List tight>
					{employment.map((row) => {
						const dates = employmentDates(row, i18n.locale);
						return (
							<ListRow
								key={row.id}
								className="group-data-tight/list:min-h-14"
								title={
									<>
										{row.position}
										{row.position && row.companyName && " · "}
										{row.companyId ? (
											<Link
												to="/dashboard/directory"
												search={{ tab: "companies", company: row.companyId }}
												className="text-accent-text underline-offset-2 hover:underline"
											>
												{row.companyName}
											</Link>
										) : (
											row.companyName
										)}
									</>
								}
								subtitle={dates && <span className="tabular-nums">{dates}</span>}
								trailing={
									<DropdownMenu>
										<DropdownMenuTrigger
											render={
												<Button
													size="icon"
													variant="ghost"
													aria-label={t`More actions`}
													disabled={remove.isPending}
													className="size-8 text-ink-3 pointer-coarse:size-10"
												/>
											}
										>
											<Icon name="dots-three" size={18} />
										</DropdownMenuTrigger>
										<DropdownMenuContent align="end">
											<DropdownMenuItem onClick={() => setEditor({ open: true, employment: row })}>
												<Trans>Edit</Trans>
											</DropdownMenuItem>
											<DropdownMenuItem variant="destructive" onClick={() => void askToDelete(row)}>
												<Trans>Delete</Trans>
											</DropdownMenuItem>
										</DropdownMenuContent>
									</DropdownMenu>
								}
							/>
						);
					})}
				</List>
			) : (
				<p className="text-sm text-ink-3">
					<Trans>No past positions yet.</Trans>
				</p>
			)}
			{remove.isError && (
				<p role="alert" className="pt-2 text-sm text-danger-text">
					{remove.error.message}
				</p>
			)}
			<EmploymentEditor
				open={editor.open}
				contactId={contact.id}
				employment={editor.employment}
				onClose={() => setEditor((current) => ({ ...current, open: false }))}
			/>
		</>
	);
}

type EmploymentFormProps = { contactId: string; employment: Employment | null; onClose: () => void };

type EmploymentEditorProps = EmploymentFormProps & { open: boolean };
function EmploymentEditor({ open, contactId, employment, onClose }: EmploymentEditorProps) {
	return (
		<Dialog
			open={open}
			onOpenChange={(value) => {
				if (!value) onClose();
			}}
		>
			<DialogContent closeLabel={t`Close`}>
				<DialogHeader>
					<DialogTitle>{employment ? t`Edit position` : t`Add position`}</DialogTitle>
				</DialogHeader>
				{open && <EmploymentForm contactId={contactId} employment={employment} onClose={onClose} />}
			</DialogContent>
		</Dialog>
	);
}

function EmploymentForm({ contactId, employment, onClose }: EmploymentFormProps) {
	const { i18n } = useLingui();
	const id = useId();
	const refresh = useRefreshDirectory();
	const companies = useQuery(orpc.directory.companies.queryOptions({ input: {} }));
	const [fields, setFields] = useState({
		companyName: employment?.companyName ?? "",
		position: employment?.position ?? "",
		startedOn: employment?.startedOn ?? null,
		endedOn: employment?.endedOn ?? null,
	});
	// What was typed and can't be read as a date, by field.
	const [unread, setUnread] = useState<{ start: string | null; end: string | null }>({ start: null, end: null });
	const set = (change: Partial<typeof fields>) => setFields((current) => ({ ...current, ...change }));
	const unreadable = !!(unread.start || unread.end);
	const problem = employmentProblem(fields);
	const reversed = !unreadable && problem === "dates";
	const save = useMutation({
		mutationFn: () =>
			employment
				? client.directory.updateEmployment({ id: employment.id, ...fields })
				: client.directory.addEmployment({ id: contactId, ...fields }),
		onSuccess: async () => {
			await refresh();
			onClose();
		},
	});
	const date = { locale: i18n.locale, noteId: `${id}-dates`, plain: true };
	return (
		<form
			className="grid gap-4"
			onSubmit={(event) => {
				event.preventDefault();
				save.mutate();
			}}
		>
			<Field label={t`Company`} hint={t`Pick a company from your Directory, or type any name.`}>
				<Input
					list={`${id}-companies`}
					maxLength={300}
					autoComplete="off"
					value={fields.companyName}
					onChange={(event) => set({ companyName: event.target.value })}
				/>
			</Field>
			<datalist id={`${id}-companies`}>
				{companies.data?.map((row) => (
					<option key={row.id} value={row.name} />
				))}
			</datalist>
			<Field label={t`Position`}>
				<Input
					maxLength={300}
					autoComplete="off"
					value={fields.position}
					onChange={(event) => set({ position: event.target.value })}
				/>
			</Field>
			<div className="grid gap-4">
				<div className="grid grid-cols-2 gap-3">
					<Field label={t`Start`}>
						<MonthYearInput
							{...date}
							label={t`Start`}
							value={fields.startedOn}
							onCommit={(startedOn) => set({ startedOn })}
							onInvalid={(start) => setUnread((current) => ({ ...current, start }))}
							error={!!unread.start}
						/>
					</Field>
					<Field label={t`End`}>
						<MonthYearInput
							{...date}
							label={t`End`}
							value={fields.endedOn}
							onCommit={(endedOn) => set({ endedOn })}
							onInvalid={(end) => setUnread((current) => ({ ...current, end }))}
							error={!!unread.end || reversed}
						/>
					</Field>
				</div>
				<p id={`${id}-dates`} role="alert" className="text-[13px]/[18px] text-danger-text empty:hidden">
					{unreadable ? (
						<Trans>Use a month and year, like Mar 2025, or just a year.</Trans>
					) : reversed ? (
						<Trans>The end date is before the start date. Check both dates.</Trans>
					) : null}
				</p>
			</div>
			{save.isError && (
				<p role="alert" className="text-sm text-danger-text">
					{save.error.message}
				</p>
			)}
			<div className="flex justify-end pt-2">
				<Button type="submit" disabled={save.isPending || unreadable || problem !== null}>
					<Trans>Save</Trans>
				</Button>
			</div>
		</form>
	);
}
