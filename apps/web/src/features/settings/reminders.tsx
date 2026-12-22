import type { ReactNode } from "react";
import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useQueryClient } from "@tanstack/react-query";
import { useRouteContext, useRouter } from "@tanstack/react-router";
import { useId, useState } from "react";
import { Input } from "@reactive-resume/ui/components/input";
import { Label } from "@reactive-resume/ui/components/label";
import { SwitchRow } from "@reactive-resume/ui/components/switch";
import { toast } from "@reactive-resume/ui/components/toast";
import { APP_NAME } from "@reactive-resume/utils/brand";
import { NO_REPLY_DAYS, STALLED_DAYS } from "@reactive-resume/utils/reminders";
import { SettingsSection } from "./section";
import { useNoReplyDays, useStalledDays } from "@/features/applications/next-step";
import { authClient } from "@/libs/auth/client";
import { getReadableErrorMessage } from "@/libs/error-message";
import { sessionQueryKey } from "@/libs/root-context";

type ReminderChange =
	| { noReplyDays: number }
	| { stalledDays: number }
	| { postingChecks: boolean }
	| { interviewReminders: boolean };

export function RemindersSection() {
	const hintId = useId();
	const router = useRouter();
	const queryClient = useQueryClient();
	const { session } = useRouteContext({ strict: false });
	const interviewReminders = session?.user.interviewReminders ?? true;
	const postingChecks = session?.user.postingChecks ?? true;

	/** Whether it was saved; a failure says so in a toast. */
	const save = async (change: ReminderChange) => {
		const { error } = await authClient.updateUser(change);
		if (error) {
			toast.add({ type: "error", description: getReadableErrorMessage(error, t`Couldn't save the reminders.`) });
			return false;
		}
		await queryClient.invalidateQueries({ queryKey: sessionQueryKey });
		await router.invalidate();
		return true;
	};

	return (
		<SettingsSection title={<Trans>Reminders</Trans>}>
			<div className="grid gap-1">
				<DaysReminder
					label={<Trans>Follow-up nudges</Trans>}
					description={
						<Trans>
							When an application has been at Applied with no reply for the days below, Applications suggests a short
							follow-up and its next step turns amber.
						</Trans>
					}
					daysLabel={<Trans>Days without a reply</Trans>}
					limits={NO_REPLY_DAYS}
					saved={useNoReplyDays()}
					onSave={(noReplyDays) => save({ noReplyDays })}
					hintId={hintId}
				/>
				<DaysReminder
					label={<Trans>Stalled applications</Trans>}
					description={
						<Trans>
							An application at Applied with no reply for the days below is shown as stalled, with a quick way to close
							it.
						</Trans>
					}
					daysLabel={<Trans>Days until stalled</Trans>}
					limits={STALLED_DAYS}
					saved={useStalledDays()}
					onSave={(stalledDays) => save({ stalledDays })}
					hintId={hintId}
				/>
				<SwitchRow
					label={<Trans>Check saved postings</Trans>}
					description={
						<Trans>
							Once a week, {APP_NAME} opens the postings of your Saved and Applied applications. When a posting is gone,
							a Saved application is closed as No response, and an Applied one gets a note.
						</Trans>
					}
					checked={postingChecks}
					onCheckedChange={(checked) => void save({ postingChecks: checked })}
				/>
				<SwitchRow
					label={<Trans>Next interview</Trans>}
					description={<Trans>Shows your next interview, with a countdown, at the top of Today.</Trans>}
					checked={interviewReminders}
					onCheckedChange={(checked) => void save({ interviewReminders: checked })}
				/>
			</div>
			<p id={hintId} className="t-small text-ink-3">
				<Trans>
					Follow-up dates you set yourself still show. Career schedules have their own switches in Career → Schedules.
				</Trans>
			</p>
		</SettingsSection>
	);
}

type DaysReminderProps = {
	label: ReactNode;
	description: ReactNode;
	daysLabel: ReactNode;
	limits: { max: number; default: number };
	/** The account's days; 0 is off. */
	saved: number;
	onSave: (days: number) => Promise<boolean>;
	/** The section's hint, which describes the field while its number is fine. */
	hintId: string;
};

/** A reminder that starts after a number of days: its switch (off saves 0) and the days. */
function DaysReminder({ label, description, daysLabel, limits, saved, onSave, hintId }: DaysReminderProps) {
	const id = useId();
	const on = saved > 0;
	const [lastDays, setLastDays] = useState(on ? saved : limits.default);
	const [value, setValue] = useState(String(lastDays));
	const parsed = Number(value);
	const invalid = !Number.isInteger(parsed) || parsed < 1 || parsed > limits.max || value.trim() === "";
	const wrong = on && invalid;

	const save = async (days: number) => {
		if (!(await onSave(days))) setValue(String(lastDays));
		else if (days > 0) setLastDays(days);
	};
	const saveDays = () => {
		if (invalid || parsed === saved) return;
		void save(parsed);
	};

	return (
		<>
			<SwitchRow
				label={label}
				description={description}
				checked={on}
				onCheckedChange={(checked) => void save(checked ? lastDays : 0)}
			/>
			<div className="flex items-center justify-between gap-4 py-2">
				<Label htmlFor={`${id}-days`} className={on ? undefined : "text-ink-3"}>
					{daysLabel}
				</Label>
				<Input
					id={`${id}-days`}
					type="number"
					inputMode="numeric"
					min={1}
					max={limits.max}
					step={1}
					value={value}
					disabled={!on}
					aria-invalid={wrong || undefined}
					aria-describedby={wrong ? `${id}-error` : hintId}
					onChange={(event) => setValue(event.target.value)}
					onBlur={saveDays}
					onKeyDown={(event) => event.key === "Enter" && saveDays()}
					className="w-24"
				/>
			</div>
			{wrong && (
				<p id={`${id}-error`} className="pb-2 t-small text-danger-text">
					<Trans>Enter a whole number of days from 1 to {limits.max}.</Trans>
				</p>
			)}
		</>
	);
}
