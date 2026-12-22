import { t } from "@lingui/core/macro";
import { useRouteContext } from "@tanstack/react-router";
import { ScheduleSheet } from "./schedule-sheet";

export const KIND_ORDER = ["role-search", "discovery", "boards", "prepare", "follow-up"];
/** Runs again and again, so its line says how often. */
export const isRepeating = (kind: string) => ["role-search", "discovery", "boards"].includes(kind);
/** Can be started from its row, beside its own times. */
export const canRunNow = (kind: string) => kind === "role-search" || kind === "boards";
export const searchStarting = () => t`Starting the AI search within a minute. New roles appear in Today.`;
export const searchNotStarted = () => t`Couldn't start the AI search. Try again.`;

export type ScheduleUrl = {
	schedule: string | undefined;
	onScheduleChange: (schedule: string | undefined) => void;
};

type ScheduleSheetForProps = ScheduleUrl & { onDelete: (id: string) => void };

/** The sheet for one schedule, keyed by the account so a form never carries over between sign-ins. */
export function ScheduleSheetFor(props: ScheduleSheetForProps) {
	const { session } = useRouteContext({ strict: false });
	return <ScheduleSheet key={session?.user.id} {...props} />;
}
