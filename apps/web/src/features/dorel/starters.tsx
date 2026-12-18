import type { IconName } from "@reactive-resume/ui/components/icon";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { coachStarters, type CoachStarter } from "@reactive-resume/schema/career-starters";
import { collectInterviews, upcomingInterviews } from "@/features/applications/interviews";
import { applicationsListQueryOptions } from "@/features/applications/queries";
import { ChatWelcome } from "@/features/assistant/chat-chrome";
import { orpc } from "@/libs/orpc/client";

type Starter = { icon: IconName; text: string };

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

const starterText = (starter: CoachStarter): Starter => {
	switch (starter.kind) {
		case "interview":
			return { icon: "microphone", text: t`Help me prepare for my ${starter.company} interview.` };
		case "offers":
			return { icon: "scales", text: t`Help me weigh the offer I have against what I want.` };
		case "opportunities":
			return { icon: "list-magnifying-glass", text: t`Which opportunities best match my priorities?` };
		case "story":
			return {
				icon: "list-numbers",
				text: t`Help me turn an accomplishment into a Situation, Task, Action, Result and Reflection story.`,
			};
		case "practice":
			return { icon: "user-sound", text: t`What interview answers should I practice?` };
		default:
			return { icon: "compass", text: t`What kinds of roles fit what I've done so far?` };
	}
};

/** Starters that fit the account: an upcoming interview, an offer or found roles come first when there are some. */
function useStarters() {
	const applications = useQuery(applicationsListQueryOptions());
	const opportunities = useQuery(orpc.career.opportunities.queryOptions({ input: {} }));
	const open = (applications.data ?? []).filter((application) => application.status !== "closed");
	const next = upcomingInterviews(collectInterviews(open))[0];
	return coachStarters({
		nextInterviewCompany: next?.application.company,
		offers: open.filter((application) => application.status === "offer").length,
		opportunities: (opportunities.data ?? []).filter((row) => !row.trackedApplicationId).length,
	}).map(starterText);
}

/** `offers`: saved offers sent with this conversation (Offers → Plan what to ask), which get their own starters. */
type WelcomeProps = { disabled: boolean; offers: number; onPick: (text: string) => void };

/** A new chat: "What should we work on?" and starters that fit the account. */
export function DorelWelcome({ disabled, offers, onPick }: WelcomeProps) {
	const accountStarters = useStarters();
	const starters = offers > 0 ? offerStarters(offers) : accountStarters;
	return (
		<div className="mx-auto w-full max-w-[560px] pt-[clamp(0px,4vh,32px)]">
			<ChatWelcome
				description={
					<Trans>
						Ask about your search, or bring an accomplishment you want to explain better. Answers use what's switched on
						below, and each shows what was sent with it.
					</Trans>
				}
				starters={starters.map((starter) => ({
					icon: starter.icon,
					label: starter.text,
					disabled,
					onPick: () => onPick(starter.text),
				}))}
			/>
		</div>
	);
}
