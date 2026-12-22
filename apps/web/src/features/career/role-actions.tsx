import type { useHiddenUntilRead } from "./opportunity-review";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@reactive-resume/ui/components/button";
import { Icon } from "@reactive-resume/ui/components/icon";
import { isolate } from "@reactive-resume/utils/string";
import { cn } from "@reactive-resume/utils/style";
import { withQueryUndo } from "./shared";
import { client, orpc, prepareRpc } from "@/libs/orpc/client";

type FoundRole = { id: string; company: string };

/** Tracks or dismisses a role of one of the two lists. The write waits for Undo, and the row is hidden at once. */
export function useRoleActions(
	list: "opportunities" | "leftOutRoles",
	hideUntilRead: ReturnType<typeof useHiddenUntilRead>["hideUntilRead"],
) {
	const queryClient = useQueryClient();
	// Tracking can reuse an existing application, so deleting it couldn't undo a save.
	return ({ id, company }: FoundRole, kind: "track" | "dismiss") => {
		const track = kind === "track";
		withQueryUndo<unknown>({
			queryClient,
			queryKey: orpc.career[list].key(),
			description: track
				? t`Saved ${isolate(company)} to Applications`
				: list === "opportunities"
					? t`Hidden from New roles`
					: t`Role hidden`,
			errorMessage: track
				? t`Couldn't save this role to Applications. Try again.`
				: t`Couldn't hide this role. Try again.`,
			prepare: () =>
				track
					? prepareRpc(client.career.trackOpportunity, { id })
					: prepareRpc(client.career.dismissOpportunity, { id }),
			...hideUntilRead(id),
		});
	};
}

type RoleActionsProps = {
	id?: string;
	url: string;
	className?: string;
	pending?: boolean;
	onTrack: () => void;
	onDismiss: () => void;
};

/** What can be done with an open role: read its posting, track it or dismiss it. */
export function RoleActions({ id, url, className, pending = false, onTrack, onDismiss }: RoleActionsProps) {
	return (
		<div id={id} className={cn("-ms-2.5 flex flex-wrap items-center gap-1 pt-2", className)}>
			<Button
				size="sm"
				variant="ghost"
				nativeButton={false}
				render={<a href={url} target="_blank" rel="noopener noreferrer" />}
			>
				<Icon name="arrow-square-out" />
				<Trans>Read posting</Trans>
			</Button>
			<Button size="sm" variant="ghost" loading={pending} onClick={onTrack}>
				<Icon name="bookmark-simple" />
				<Trans>Track</Trans>
			</Button>
			<Button size="sm" variant="ghost" disabled={pending} onClick={onDismiss}>
				<Trans>Not for me</Trans>
			</Button>
		</div>
	);
}
