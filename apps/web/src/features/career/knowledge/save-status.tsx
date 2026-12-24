import { Trans } from "@lingui/react/macro";
import { Icon } from "@reactive-resume/ui/components/icon";

/** `changed` is an edit that isn't written because the same thing changed somewhere else: trying again wouldn't help. */
export type SaveState = "saved" | "just-now" | "saving" | "failed" | "changed";

type SaveStatusProps = { state: SaveState; onRetry: () => void };

/** Whether what's on screen is stored, with Retry when the last save failed. */
export function SaveStatus({ state, onRetry }: SaveStatusProps) {
	const unsaved = state === "failed" || state === "changed";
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
