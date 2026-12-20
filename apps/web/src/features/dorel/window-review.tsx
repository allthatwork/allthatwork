import { Trans } from "@lingui/react/macro";
import { useState } from "react";
import { Button } from "@reactive-resume/ui/components/button";
import { destinationChanged } from "./window-channel";

type Destination = { owner: string | null; providerId: string | null };

/** Keep the original draft and require a deliberate choice if another tab changed its destination. */
export function useWindowReview(input: Destination | null, owner: string | null, providerId: string | undefined) {
	const [approved, setApproved] = useState<string | null>(null);
	const destination = JSON.stringify([owner, providerId]);
	if (!providerId || approved === destination || !destinationChanged(input, owner, providerId)) return null;
	return (
		<div role="alert" className="flex items-center gap-2 bg-warn-soft p-3 text-sm text-warn-text">
			<Trans>The conversation or connection changed. Check it before sending your draft.</Trans>
			<Button variant="secondary" size="sm" onClick={() => setApproved(destination)}>
				<Trans>Keep draft here</Trans>
			</Button>
		</div>
	);
}
