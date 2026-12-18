import { Trans } from "@lingui/react/macro";
import { useRouteContext } from "@tanstack/react-router";
import { useId } from "react";
import { Switch } from "@reactive-resume/ui/components/switch";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";
import { SettingsRow } from "../section";

type BuiltInBuildsRowProps = {
	/** Saved in the career profile; off until the user turns it on. */
	on: boolean;
	/** The account has a connection its AI features can use. */
	hasConnection: boolean;
	onChange: (on: boolean) => void;
};

/**
 * Settings → AI → Resume builds, first row: whether the assistant builds the jobs queued for a build, or they wait for
 * an outside agent. Greyed and off while the server has no resume build or the account has no connection.
 */
export function BuiltInBuildsRow({ on, hasConnection, onChange }: BuiltInBuildsRowProps) {
	const id = useId();
	const available = useRouteContext({ strict: false }).flags?.builtInBuilds === true;
	const usable = available && hasConnection;
	const checked = usable && on;
	const description = !available ? (
		<Trans>Built-in builds aren't available on this server yet.</Trans>
	) : !hasConnection ? (
		<Trans>
			Off. {ASSISTANT_NAME} needs a connection first. Until then a job queued for a build waits for an outside agent
			connected through the MCP server.
		</Trans>
	) : checked ? (
		<Trans>On. Queuing a job for a build starts it here, and an outside agent can't claim the same job.</Trans>
	) : (
		<Trans>
			Off. A job queued for a build waits for an outside agent connected through the MCP server. {ASSISTANT_NAME} starts
			nothing.
		</Trans>
	);

	return (
		<SettingsRow
			title={
				<span id={`${id}-title`}>
					<Trans>{ASSISTANT_NAME} builds the jobs you queue</Trans>
				</span>
			}
			description={<span id={`${id}-description`}>{description}</span>}
		>
			<Switch
				aria-labelledby={`${id}-title`}
				aria-describedby={`${id}-description`}
				checked={checked}
				disabled={!usable}
				onCheckedChange={onChange}
			/>
		</SettingsRow>
	);
}
