import { t } from "@lingui/core/macro";
import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useEffect, useEffectEvent } from "react";
import { toast } from "@reactive-resume/ui/components/toast";
import { ScheduleSheet } from "./schedule-sheet";
import { orpc } from "@/libs/orpc/client";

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

/**
 * The sheet for one schedule, keyed by the account so a form never carries over between sign-ins. The AI search has no
 * form yet: opening it, from a row or a link, says where to change it.
 */
export function ScheduleSheetFor({ schedule, onScheduleChange, onDelete }: ScheduleSheetForProps) {
	const { session } = useRouteContext({ strict: false });
	const { data } = useQuery(orpc.career.schedules.queryOptions({ input: {} }));
	const formless = Boolean(data?.some((row) => row.id === schedule && row.kind === "role-search"));
	const sayWhere = useEffectEvent(() => {
		toast.add({ description: t`Change this schedule through the API or a connected agent for now.` });
		onScheduleChange(undefined);
	});
	useEffect(() => {
		if (formless) sayWhere();
	}, [formless]);
	return (
		<ScheduleSheet
			key={session?.user.id}
			schedule={formless ? undefined : schedule}
			onScheduleChange={onScheduleChange}
			onDelete={onDelete}
		/>
	);
}
