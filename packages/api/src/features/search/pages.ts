import type { WebAccessConnection } from "../web-access/contracts";
import { setTimeout as sleep } from "node:timers/promises";
import { readPostingPage } from "../applications/posting";
import { readingConnection, WebAccessError } from "../web-access/contracts";
import { PAGE_ROOM_WAIT_MS, PAGE_ROOM_WAITS } from "./limits";

export type Reader = { userId: string; connection: WebAccessConnection | null; signal: AbortSignal };

/** What the web gives, asked again while the app has no room for another request; undefined when it fails. */
export async function whenRoom<T>(signal: AbortSignal, ask: () => Promise<T>) {
	for (let waits = 0; ; waits++) {
		try {
			return await ask();
		} catch (error) {
			signal.throwIfAborted();
			if (!(error instanceof WebAccessError && error.reason === "rate-limit") || waits >= PAGE_ROOM_WAITS)
				return undefined;
			await sleep(PAGE_ROOM_WAIT_MS, undefined, { signal });
		}
	}
}

/**
 * What the page at `url` says about its role, by the built-in reader, then by the web connection when that gives no open
 * posting. `failed` when a reader couldn't read it.
 */
export async function openPage(url: string, reader: Reader) {
	const { signal } = reader;
	const connection = readingConnection(reader.connection);
	const builtin = await whenRoom(signal, () => readPostingPage(url, { ...reader, connection: null }));
	const last =
		typeof builtin === "object" || !connection
			? builtin
			: await whenRoom(signal, () => readPostingPage(url, { ...reader, connection }));
	const answers = [builtin, last];
	return {
		posting: typeof last === "object" ? last : null,
		closed: answers.includes("closed"),
		failed: answers.includes(undefined),
	};
}
