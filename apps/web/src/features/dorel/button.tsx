import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { cn } from "@reactive-resume/utils/style";
import { toggleDorelPanel, useDorelPanel } from "./store";
import { WindowTag } from "./window-controls";

type DorelButtonProps = {
	className?: string;
	/** A crowded header (Applications): the icon alone below 1024px too, as the view tabs there go to icons. */
	compact?: boolean;
};

/**
 * The Dorel button in every page header: it opens the panel on where you are (This application on an application,
 * otherwise Conversations), and closes it. Accent-soft while open. Phones show the icon alone, named for screen
 * readers. Dorel's own page has none: its header doesn't place it.
 */
export function DorelButton({ className, compact = false }: DorelButtonProps) {
	const open = useDorelPanel((state) => state.open);
	return (
		<Button
			variant="secondary"
			aria-label={ASSISTANT_NAME}
			aria-expanded={open}
			data-dorel-toggle=""
			onClick={() => toggleDorelPanel()}
			className={cn(
				"aria-expanded:bg-accent-soft aria-expanded:text-accent-text aria-expanded:shadow-none",
				compact && "max-lg:size-9 max-lg:p-0",
				"max-sm:size-11 max-sm:p-0",
				className,
			)}
		>
			<Icon name="sparkle" className="text-accent-text" />
			<span className={compact ? "max-lg:hidden" : "max-sm:hidden"}>{ASSISTANT_NAME}</span>
			<WindowTag />
		</Button>
	);
}
