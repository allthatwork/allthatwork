import type { DbOrTx } from "@reactive-resume/db/client";
import { ORPCError } from "@orpc/client";
import { aiProvidersService } from "../ai-providers/service";

/** The account's own connection, or null when it can't be used: removed, switched off or failing its test. */
export async function usableConnection(userId: string, id: string, reader?: DbOrTx) {
	const provider = await aiProvidersService.getRunnableById({ id, userId }, reader).catch((error: unknown) => {
		if (error instanceof ORPCError) return null;
		throw error;
	});
	return provider?.id === id ? provider : null;
}

/** The connection as the user approved it, or null: nothing goes anywhere else. Every AI search is held to this check. */
export async function approvedConnection(
	userId: string,
	{ providerId, recipientVersion }: { providerId: string; recipientVersion: string },
	reader?: DbOrTx,
) {
	const provider = await usableConnection(userId, providerId, reader);
	return provider?.recipientVersion === recipientVersion ? provider : null;
}
