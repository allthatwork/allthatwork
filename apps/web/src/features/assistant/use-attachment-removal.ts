import { t } from "@lingui/core/macro";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { getAccountGeneration, getAccountId } from "@/libs/auth/account-scope";
import { toastError } from "@/libs/error-message";
import { client } from "@/libs/orpc/client";

type RemovalScope = {
	key: string;
	accountId: string | null;
	generation: number;
};

type Removal = { owner: RemovalScope; result?: { id: string } | { error: unknown } };

/** Keep an unsent file available for retry until its owner confirms deletion. */
export function useAttachmentRemoval(key: string, onRemoved: (id: string) => void) {
	const accountId = getAccountId();
	const generation = getAccountGeneration();
	const owner = useMemo<RemovalScope>(() => ({ key, accountId, generation }), [key, accountId, generation]);
	const active = useRef<RemovalScope | null>(null);
	const busy = useRef<RemovalScope | null>(null);
	const [removal, setRemoval] = useState<Removal | null>(null);
	useLayoutEffect(() => {
		active.current = owner;
		return () => {
			active.current = null;
		};
	}, [owner]);

	// Activity disconnects effects while the editor panel is closed. Keep the
	// outcome in this composer and deliver it once, only to the original owner.
	useLayoutEffect(() => {
		if (removal?.owner !== owner || !removal.result || busy.current !== owner) return;
		busy.current = null;
		if (getAccountId() !== owner.accountId || getAccountGeneration() !== owner.generation) return;
		if ("id" in removal.result) onRemoved(removal.result.id);
		else toastError(removal.result.error, t`Couldn't save that change. Try again.`);
	}, [removal, owner, onRemoved]);

	const remove = async (id: string) => {
		if (
			!owner.accountId ||
			active.current !== owner ||
			busy.current === owner ||
			getAccountId() !== owner.accountId ||
			getAccountGeneration() !== owner.generation
		)
			return;
		busy.current = owner;
		const request = { owner };
		setRemoval(request);
		let result: Removal["result"];
		try {
			await client.agent.attachments.delete({ id }, { context: { accountId: owner.accountId } });
			result = { id };
		} catch (error) {
			result = { error };
		}
		setRemoval((current) => (current === request ? { owner, result } : current));
	};

	return { remove, isPending: removal?.owner === owner && !removal.result };
}
