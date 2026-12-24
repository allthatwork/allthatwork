import { Trans } from "@lingui/react/macro";
import { Icon } from "@reactive-resume/ui/components/icon";

/** `blocked` is an edit that isn't sent, for a reason shown beside it: trying again wouldn't help. */
export type SaveState = "saved" | "just-now" | "saving" | "failed" | "blocked";

type SaveStatusProps = { state: SaveState; onRetry: () => void };

/** Whether what's on screen is stored, with Retry when the last save failed. */
export function SaveStatus({ state, onRetry }: SaveStatusProps) {
	const unsaved = state === "failed" || state === "blocked";
	return (
		<span role="status" className="flex h-9 items-center gap-1.5 t-small text-ink-3">
			<Icon name={unsaved ? "cloud-slash" : state === "saving" ? "arrows-clockwise" : "cloud-check"} size={18} />
			{unsaved ? (
				<Trans>Not saved</Trans>
			) : state === "saving" ? (
				<Trans>Saving…</Trans>
			) : state === "just-now" ? (
				<Trans>Saved just now</Trans>
			) : (
				<Trans>Saved</Trans>
			)}
			{state === "failed" && (
				<button type="button" onClick={onRetry} className="rounded-xs font-medium text-accent-text hover:underline">
					<Trans>Retry</Trans>
				</button>
			)}
		</span>
	);
}
