import type { RouterOutput } from "@/libs/orpc/client";
import { plural, t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { groupCompanies } from "@reactive-resume/schema/directory-names";
import { LEFT_OUT_DAYS } from "@reactive-resume/schema/role-search";
import { EmptyState } from "@reactive-resume/ui/components/empty-state";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@reactive-resume/ui/components/sheet";
import { Skeleton } from "@reactive-resume/ui/components/skeleton";
import { cn } from "@reactive-resume/utils/style";
import { reasonText } from "./found-role";
import { CareerLoadError } from "./load-state";
import { useHiddenUntilRead } from "./opportunity-review";
import { RoleActions, useRoleActions } from "./role-actions";
import { List, ListRow, rowLinkClassName } from "@/components/calm/list-row";
import { orpc } from "@/libs/orpc/client";

/**
 * The left-out list, its sheet and the roles waiting for Undo. Today holds it, not New roles: a finished search changes
 * Today's layout, and that would close the sheet and bring back a role just handled.
 */
export function useLeftOutReview(enabled: boolean) {
	const [open, setOpen] = useState(false);
	const { data, isError, isFetching, refetch } = useQuery({
		...orpc.career.leftOutRoles.queryOptions({ input: {} }),
		enabled,
	});
	const { hidden, hideUntilRead } = useHiddenUntilRead("leftOutRoles");
	const companies = data?.companies.flatMap(({ company, roles }) => {
		const left = roles.filter((role) => !hidden.has(role.id)).sort((a, b) => a.role.localeCompare(b.role));
		return left.length ? [{ name: company, roles: left }] : [];
	});
	const count = companies?.reduce((sum, { roles }) => sum + roles.length, 0);
	return { open, setOpen, companies, count, isError, isFetching, refetch, hideUntilRead };
}

type LeftOutProps = { leftOut: ReturnType<typeof useLeftOutReview> };

/** The line at the end of New roles that says how many roles the AI search left out, and opens the list. */
export function LeftOutLine({ leftOut: { count, isError, setOpen } }: LeftOutProps) {
	// When the list was never read there is no count; the sheet says so and offers to try again.
	if (count === undefined ? !isError : count === 0) return null;
	return (
		<p className="flex flex-wrap items-center gap-x-2 border-t border-line pt-3 text-[13px]/[18px] text-ink-3">
			{count === undefined ? t`Roles left out` : plural(count, { one: "# role left out", other: "# roles left out" })}
			<button
				type="button"
				aria-haspopup="dialog"
				className="touch-target relative font-medium text-accent-text hover:underline"
				onClick={() => setOpen(true)}
			>
				<Trans>See why</Trans>
			</button>
		</p>
	);
}

/** The roles left out, by company, each with why and what can be done with it. */
export function LeftOutSheet({ leftOut }: LeftOutProps) {
	const { open, setOpen, companies, count, isError, isFetching, refetch, hideUntilRead } = leftOut;
	const act = useRoleActions("leftOutRoles", hideUntilRead);
	return (
		<Sheet open={open} onOpenChange={setOpen}>
			<SheetContent closeLabel={t`Close`} className="gap-0">
				<SheetHeader className="max-sm:pt-2">
					<SheetTitle>
						<Trans>Left out</Trans>
					</SheetTitle>
				</SheetHeader>
				<div className="min-h-0 flex-1 overflow-y-auto px-6 pt-1 pb-6">
					{isError && !isFetching ? (
						<CareerLoadError onRetry={() => void refetch()} />
					) : !companies || isError ? (
						<div aria-busy="true" className="grid gap-3 pt-1">
							{Array.from({ length: 6 }, (_, index) => (
								<Skeleton key={index} className="h-13" />
							))}
						</div>
					) : count === 0 ? (
						<EmptyState
							title={<Trans>Nothing left out</Trans>}
							description={
								<Trans>
									Roles the AI search read in the last {LEFT_OUT_DAYS} days and didn't show you appear here, with the
									reason.
								</Trans>
							}
						/>
					) : (
						<LeftOutList companies={companies} onAct={act} />
					)}
				</div>
			</SheetContent>
		</Sheet>
	);
}

type LeftOutRole = RouterOutput["career"]["leftOutRoles"]["companies"][number]["roles"][number];
type Company = { name: string; roles: LeftOutRole[] };

type LeftOutListProps = { companies: Company[]; onAct: ReturnType<typeof useRoleActions> };

function LeftOutList({ companies, onAct }: LeftOutListProps) {
	const id = useId();
	const [open, setOpen] = useState<string | null>(null);
	return (
		<>
			<p className="pb-2 text-sm/5 text-ink-3">
				<Trans>
					Roles the AI search read in the last {LEFT_OUT_DAYS} days and didn't show you. The limits are in{" "}
					<Link to="/dashboard/career/knowledge/preferences" className="underline underline-offset-2 hover:text-ink">
						Preferences
					</Link>
					.
				</Trans>
			</p>
			{groupCompanies(companies).map(({ key: letter, items }) => (
				<section key={letter} aria-labelledby={`${id}-${letter}`}>
					<h3
						id={`${id}-${letter}`}
						className="flex h-9 items-center gap-2 border-b border-line pt-1 text-sm font-semibold"
					>
						{letter}
					</h3>
					{items.map(({ name, roles }) => (
						<div key={name} className="pt-2.5 pb-1">
							<h4 className="flex items-baseline gap-2 text-[13px]/[18px] font-semibold [overflow-wrap:anywhere] text-ink-2">
								{name}
								<span className="font-mono text-xs font-medium text-ink-3">{roles.length}</span>
							</h4>
							<List tight>
								{roles.map((role) => (
									<LeftOutRow
										key={role.id}
										role={role}
										open={open === role.id}
										onOpen={() => setOpen((current) => (current === role.id ? null : role.id))}
										onAct={(kind) => onAct({ id: role.id, company: name }, kind)}
									/>
								))}
							</List>
						</div>
					))}
				</section>
			))}
		</>
	);
}

type LeftOutRowProps = {
	role: LeftOutRole;
	open: boolean;
	onOpen: () => void;
	onAct: (kind: "track" | "dismiss") => void;
};

function LeftOutRow({ role, open, onOpen, onAct }: LeftOutRowProps) {
	const actionsId = useId();
	return (
		<div className="border-b border-line last:border-b-0">
			<ListRow
				interactive
				wrap
				// The hairline is the wrapper's, under the open row's actions.
				className="border-b-0 group-data-tight/list:py-2"
				title={
					<button
						type="button"
						aria-expanded={open}
						aria-controls={actionsId}
						onClick={onOpen}
						className={cn("text-start", rowLinkClassName)}
					>
						{role.role}
					</button>
				}
				subtitle={role.reasons.map(reasonText).join(" · ")}
			/>
			{open && (
				<RoleActions
					id={actionsId}
					url={role.url}
					className="-mt-1.5 pb-2 text-ink-2"
					onTrack={() => onAct("track")}
					onDismiss={() => onAct("dismiss")}
				/>
			)}
		</div>
	);
}
