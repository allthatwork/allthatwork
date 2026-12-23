import { t, plural } from "@lingui/core/macro";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { cn } from "@reactive-resume/utils/style";
import { useAttention } from "./attention";
import { toggleDorelPanel, useDorelPanel } from "./store";
import { WindowTag } from "./window-controls";
import { useWindowStatus } from "./window-state";

type DorelButtonProps = {
	className?: string;
	/**
	 * A crowded header (Applications): the icon alone below 1024px too, and while its container is under 860px (a small
	 * laptop with the sidebar open), as the view tabs there go to icons.
	 */
	compact?: boolean;
};

/**
 * The Dorel button in every page header: it opens the panel on where you are (This application on an application,
 * otherwise Conversations), and closes it. Accent-soft while open. Phones show the icon alone, named for screen
 * readers. Dorel's own page has none: its header doesn't place it.
 */
export function DorelButton({ className, compact = false }: DorelButtonProps) {
	const away = useWindowStatus((s) => s.away);
	const attention = useAttention();
	const waiting = attention?.total ?? 0;
	const count = waiting || attention?.unread || 0;
	const label = waiting ? plural(waiting, { one: "# needs you", other: "# need you" }) : t`${count} new`;
	const open = useDorelPanel((state) => state.open);
	return (
		<Button
			variant="secondary"
			aria-label={
				away ? t`${ASSISTANT_NAME}, in its own window` : count ? t`${ASSISTANT_NAME}, ${label}` : ASSISTANT_NAME
			}
			aria-expanded={open}
			data-dorel-toggle=""
			onClick={() => toggleDorelPanel()}
			className={cn(
				"relative overflow-visible aria-expanded:bg-accent-soft aria-expanded:text-accent-text aria-expanded:shadow-none",
				compact && "max-lg:size-9 max-lg:p-0 sm:@max-[860px]:size-9 sm:@max-[860px]:p-0",
				"max-sm:size-11 max-sm:p-0",
				className,
			)}
		>
			<Icon name="sparkle" className="text-accent-text" />
			<span className={compact ? "max-lg:hidden @max-[860px]:hidden" : "max-sm:hidden"}>{ASSISTANT_NAME}</span>
			{away ? (
				<span className={cn("contents", compact && "@max-[860px]:hidden")}>
					<WindowTag />
				</span>
			) : (
				count > 0 && (
					<>
						<span
							className={cn(
								"rounded-sm px-1.5 py-0.5 text-xs font-semibold",
								compact ? "max-lg:hidden @max-[860px]:hidden" : "max-sm:hidden",
								waiting ? "bg-warn-soft text-warn-text" : "bg-accent-soft text-accent-text",
							)}
						>
							{waiting ? t`Needs you` : label}
						</span>
						<span
							className={cn(
								"absolute -end-1 -top-1 min-w-4 rounded-full px-1 text-xs font-semibold",
								compact ? "lg:@min-[860px]:hidden" : "sm:hidden",
								waiting ? "bg-warn text-warn-ink" : "bg-accent text-on-accent",
							)}
						>
							{count}
						</span>
					</>
				)
			)}
		</Button>
	);
}
