import type { Build } from "./queries";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@reactive-resume/ui/components/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@reactive-resume/ui/components/dropdown-menu";
import { useHasUsableAiProvider } from "@/features/settings/integrations/hooks/use-has-usable-ai-provider";

/** The connection chosen for the run's writer, or for one of its reviewers. */
export type ModelChoice = { connectionId: string } & ({ role: "writer" } | { role: "reviewer"; letter: string });

/** The connections each role of a stopped run can switch to; null when there is no role to switch or none to switch to. */
export function useModelSwitch({ display: { switch: at } }: Build) {
	const { usableProviders, isLoading, error, retry } = useHasUsableAiProvider();
	if (!at) return null;
	const roles = at.role === "writer" ? [{ letter: null, current: at.current }] : at.letters;
	const groups = roles
		.map(({ letter, current }) => ({
			letter,
			options: usableProviders
				.filter((provider) => provider.id !== current.id)
				.map(({ id, label, model }) => ({ id, label, model })),
		}))
		// Until the connections are read, every role may have one.
		.filter(({ options }) => isLoading || error || options.length);
	if (!groups.length) return null;
	return { groups, isLoading, failed: !!error, retry };
}

type SwitchModelProps = {
	from: NonNullable<ReturnType<typeof useModelSwitch>>;
	busy: boolean;
	onChoose: (choice: ModelChoice) => void;
};

/** The rows match a conversation's model menu (`ModelMenu` in `features/assistant/chat-chrome.tsx`). */
export function SwitchModel({ from: { groups, isLoading, failed, retry }, busy, onChoose }: SwitchModelProps) {
	const { t } = useLingui();
	return (
		<DropdownMenu>
			<DropdownMenuTrigger render={<Button size="sm" variant="ghost" disabled={busy || isLoading} />}>
				<Trans>Switch model</Trans>
			</DropdownMenuTrigger>
			<DropdownMenuContent className="w-64">
				{failed ? (
					<>
						<p role="alert" className="px-2.5 pt-2 pb-1 text-sm">
							<Trans>Couldn't load your connections.</Trans>
						</p>
						<DropdownMenuItem closeOnClick={false} onClick={retry}>
							<Trans>Try again</Trans>
						</DropdownMenuItem>
					</>
				) : (
					groups.map(({ letter, options }) => (
						<DropdownMenuGroup key={letter}>
							{letter && <DropdownMenuLabel>{t`Reviewer ${letter}`}</DropdownMenuLabel>}
							{options.map(({ id, label, model }) => (
								<DropdownMenuItem
									key={id}
									className="min-h-14"
									onClick={() =>
										onChoose(
											letter ? { role: "reviewer", letter, connectionId: id } : { role: "writer", connectionId: id },
										)
									}
								>
									<span className="grid min-w-0 flex-1">
										<span title={label} className="truncate">
											{label}
										</span>
										<span title={model} className="truncate text-xs text-ink-3">
											{model}
										</span>
									</span>
								</DropdownMenuItem>
							))}
						</DropdownMenuGroup>
					))
				)}
				<DropdownMenuSeparator />
				<p className="px-2.5 pt-1 pb-1.5 text-xs text-ink-3">
					<Trans>For this run only.</Trans>
				</p>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
