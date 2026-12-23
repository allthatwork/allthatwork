import { t } from "@lingui/core/macro";
import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useHasUsableAiProvider } from "@/features/settings/integrations/hooks/use-has-usable-ai-provider";
import { useConfirm } from "@/hooks/use-confirm";
import { orpc } from "@/libs/orpc/client";

/** Whether All That Work's own builds are on for the account, with a model to run them. Undefined until that is known. */
export function useCanBuild() {
	const { flags } = useRouteContext({ strict: false });
	const profile = useQuery(orpc.career.profile.queryOptions());
	const { hasUsableProvider, isUnavailable } = useHasUsableAiProvider();
	if (!flags?.builtInBuilds || (profile.isSuccess && !profile.data.builtInBuilds)) return false;
	return profile.isSuccess && !isUnavailable ? hasUsableProvider : undefined;
}

/** Every Rebuild asks first: a new build writes over the last one's resume. */
export function useConfirmRebuild() {
	const confirm = useConfirm();
	return () =>
		confirm(t`Build this resume again?`, {
			description: t`The new build writes over the resume this one made, with any edits you made to it. The version you have now stays in its history.`,
			confirmText: t`Rebuild`,
		});
}
