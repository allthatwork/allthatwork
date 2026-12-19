import type { LayoutChange } from "@/features/applications/use-applications-layout";
import type { ApplicationsTab, ListLayout } from "@reactive-resume/schema/applications/layout";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";
import { openingOf, readApplicationsLayout } from "@reactive-resume/schema/applications/layout";
import { pickerClassName, SettingsRow, SettingsSection } from "./section";
import { List } from "@/components/calm/list-row";
import { Combobox } from "@/components/ui/combobox";
import { changeLayout, layoutSaveFailed, saveLayoutChanges } from "@/features/applications/use-applications-layout";
import { useSavedViews } from "@/features/applications/use-saved-views";
import { getAccountGeneration } from "@/libs/auth/account-scope";

/** Phones: the picker goes under the row's text at full width, as the mockup draws these rows. */
const rowClassName =
	"max-sm:flex-wrap max-sm:gap-2 max-sm:[&>span:last-child]:basis-full max-sm:[&>span:last-child>span]:w-full";

/** The View picker's value for no default view. Saved view ids are never empty. */
const NO_VIEW = "";

/**
 * Where Applications opens from the navigation: the tab, Table or Split for List, and the saved view a new browser
 * tab starts with. Each choice saves on the account at once, so it follows every device.
 */
export function ApplicationsSection() {
	const opensWithId = useId();
	const listLayoutId = useId();
	const viewId = useId();
	const { session } = useRouteContext({ strict: false });
	const queryClient = useQueryClient();
	const [layout, setLayout] = useState(() => readApplicationsLayout(session?.user.applicationsLayout));
	// The last layout the server took, and the newest asked for, so quick choices build on each other.
	const saved = useRef(layout);
	const latest = useRef(layout);
	const opening = openingOf(layout);

	// Saves run one after another, so a quick second choice builds on the first.
	const queue = useRef<Promise<unknown>>(Promise.resolve());

	const save = (change: LayoutChange) => {
		const next = changeLayout(latest.current, change);
		latest.current = next;
		setLayout(next);
		queue.current = queue.current.then(async () => {
			const stored = await saveLayoutChanges(queryClient, [change]);
			if (stored) saved.current = stored;
			// Shows what the account now holds once nothing newer is on its way.
			if (latest.current !== next) return;
			latest.current = saved.current;
			setLayout(saved.current);
		});
	};

	const tabs: { value: ApplicationsTab; label: string }[] = [
		{ value: "board", label: t`Board` },
		{ value: "list", label: t`List` },
		{ value: "insights", label: t`Insights` },
		{ value: "calendar", label: t`Calendar` },
	];
	const listLayouts: { value: ListLayout; label: string }[] = [
		{ value: "split", label: t`Split` },
		{ value: "table", label: t`Table` },
	];

	return (
		<SettingsSection title={<Trans>Applications</Trans>}>
			<List>
				<SettingsRow
					className={rowClassName}
					title={
						<label htmlFor={opensWithId} className="block">
							<Trans>Open with</Trans>
						</label>
					}
					description={<Trans>Where Applications opens when you choose it in the navigation.</Trans>}
				>
					<Combobox
						id={opensWithId}
						aria-label={t`Open with`}
						className={pickerClassName}
						showClear={false}
						options={tabs}
						value={opening.opensWith}
						onValueChange={(tab) => tab && tab !== opening.opensWith && save({ opensWith: tab })}
					/>
				</SettingsRow>
				{opening.opensWith === "list" && (
					<SettingsRow
						className={rowClassName}
						title={
							<label htmlFor={listLayoutId} className="block">
								<Trans>List layout</Trans>
							</label>
						}
						description={<Trans>Split shows the list beside the role's details. Table shows it in columns.</Trans>}
					>
						<Combobox
							id={listLayoutId}
							aria-label={t`List layout`}
							className={pickerClassName}
							showClear={false}
							options={listLayouts}
							value={opening.listLayout}
							onValueChange={(next) => next && next !== opening.listLayout && save({ listLayout: next })}
						/>
					</SettingsRow>
				)}
				<DefaultViewRow id={viewId} />
			</List>
			<p className="pt-2.5 text-[13px]/[18px] text-ink-3">
				<Trans>A link to a tab or a view still opens what it names.</Trans>
			</p>
		</SettingsSection>
	);
}

type DefaultViewRowProps = { id: string };

/** The saved view a new browser tab starts with: the same default as the star in Manage views. */
function DefaultViewRow({ id }: DefaultViewRowProps) {
	const savedViews = useSavedViews();
	const views = savedViews.views;
	const starred = views?.find((view) => view.isDefault)?.id ?? NO_VIEW;
	// Shown while the choice saves; the list itself changes only once the server took it.
	const [choosing, setChoosing] = useState<string | null>(null);
	const options = [
		{ value: NO_VIEW, label: t`No view` },
		...(views ?? []).map((view) => ({ value: view.id, label: view.name })),
	];

	// Resolve a clear against the star the preceding save actually left, including when that save failed.
	const queue = useRef(Promise.resolve());
	const choose = (next: string) => {
		const generation = getAccountGeneration();
		setChoosing(next);
		const save = queue.current
			.then(async () => {
				// The next account may have loaded its own star while the previous save was in flight.
				if (generation !== getAccountGeneration()) return;
				const current = savedViews.current().find((view) => view.isDefault)?.id ?? NO_VIEW;
				if (current === next) return;
				await savedViews.update({ id: next || current, isDefault: next !== NO_VIEW });
			})
			.catch(() => {
				if (generation === getAccountGeneration() && queue.current === save) layoutSaveFailed();
			});
		queue.current = save;
		void save.then(() => {
			if (generation === getAccountGeneration() && queue.current === save) setChoosing(null);
		});
	};

	return (
		<SettingsRow
			className={rowClassName}
			title={
				<label htmlFor={id} className="block">
					<Trans>View</Trans>
				</label>
			}
			description={
				<Trans>
					Starts with this saved view's filters, sort and columns. The same choice as the star in Manage views.
				</Trans>
			}
		>
			<Combobox
				id={id}
				aria-label={t`View`}
				className={pickerClassName}
				showClear={false}
				disabled={views === undefined}
				options={options}
				value={choosing ?? starred}
				onValueChange={(next) => next !== null && next !== (choosing ?? starred) && void choose(next)}
			/>
		</SettingsRow>
	);
}
