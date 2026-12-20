import type { IconName } from "@reactive-resume/ui/components/icon";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { ChatWelcome } from "@/features/assistant/chat-chrome";

type Starter = { hint?: string; icon: IconName; text: string };

/** Opened from Offers → Plan what to ask: starters about the offers being decided. */
const offerStarters = (count: number): Starter[] =>
	count > 1
		? [
				{ icon: "question", text: t`What should I ask before deciding?` },
				{ icon: "scales", text: t`Which offer fits my requirements better?` },
				{ icon: "list-checks", text: t`What's missing from these offers that I should get in writing?` },
			]
		: [
				{ icon: "question", text: t`What should I ask before deciding on this offer?` },
				{ icon: "scales", text: t`Does this offer meet what I want?` },
				{ icon: "list-checks", text: t`What's missing from this offer that I should get in writing?` },
			];

/** `offers`: saved offers sent with this conversation (Offers → Plan what to ask), which get their own starters. */
type WelcomeProps = { fresh: boolean; disabled: boolean; offers: number; onPick: (text: string) => void };

/** A new chat: "What should we work on?" and starters that fit the account. */
export function DorelWelcome({ fresh, disabled, offers, onPick }: WelcomeProps) {
	const starters: Starter[] =
		offers > 0
			? offerStarters(offers)
			: [
					{
						icon: "briefcase",
						text: t`Build a resume package for a saved job`,
						hint: t`A draft, checks and three reviews. You send it yourself`,
					},
					{ icon: "compass", hint: t`Uses your Knowledge`, text: t`What kinds of roles fit what I've done so far?` },
					{
						icon: "chat-circle",
						hint: t`Uses your open applications`,
						text: t`What interview answers should I practice?`,
					},
				];
	return (
		<div className="mx-auto w-full max-w-[560px] pt-[clamp(0px,4vh,32px)]">
			<ChatWelcome
				description={
					fresh && !offers ? (
						<Trans>
							I'm {ASSISTANT_NAME}. When I build a package for a job you queued, I'll open a conversation here to report
							it. Nothing has run yet. You can ask me anything in the meantime.
						</Trans>
					) : (
						<Trans>
							Ask me anything, the way you would in any chat. I bring your Knowledge, your Preferences and what my runs
							did into every conversation.
						</Trans>
					)
				}
				starters={starters.map((starter) => ({
					icon: starter.icon,
					label: starter.text,
					...(starter.hint ? { hint: starter.hint } : {}),
					disabled,
					onPick: () => onPick(starter.text),
				}))}
			/>
		</div>
	);
}
