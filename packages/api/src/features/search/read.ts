import type { StepContext } from "../runs/procedure";
import type { WebAccessConnection } from "../web-access/contracts";
import type { ReadOutput, SetupOutput } from "./roles";
import { setTimeout as sleep } from "node:timers/promises";
import { and, inArray, isNotNull } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import * as tables from "@reactive-resume/db/schema";
import { readPostingPage } from "../applications/posting";
import { WebAccessError } from "../web-access/contracts";
import { webAccessService } from "../web-access/credentials";
import { PAGE_REUSE_MS, PAGE_ROOM_WAIT_MS, PAGE_ROOM_WAITS } from "./limits";
import { pickedRoles, saveRoles } from "./roles";

type Reader = { userId: string; connection: WebAccessConnection | null; signal: AbortSignal };

/** What the page at `url` says about its role, undefined when it couldn't be read. */
async function openPage(url: string, reader: Reader) {
	for (let waits = 0; ; waits++) {
		try {
			return await readPostingPage(url, reader);
		} catch (error) {
			reader.signal.throwIfAborted();
			if (!(error instanceof WebAccessError && error.reason === "rate-limit") || waits >= PAGE_ROOM_WAITS)
				return undefined;
			await sleep(PAGE_ROOM_WAIT_MS, undefined, { signal: reader.signal });
		}
	}
}

/** Which of the board roles' postings their boards no longer list. */
async function closedOnBoard(postingIds: string[]) {
	const p = tables.jobBoardPosting;
	const rows = await db
		.select({ id: p.id })
		.from(p)
		.where(and(inArray(p.id, postingIds), isNotNull(p.closedAt)));
	return new Set(rows.map((row) => row.id));
}

/**
 * Checks that each picked role is still open: a board's role by its board, any other by its page, read as discovery
 * reads it. A closed one is marked and goes no further. A page that can't be read keeps the role with its saved text.
 */
export async function read(context: StepContext): Promise<{ output: ReadOutput }> {
	const { run, signal } = context;
	const picked = await pickedRoles(run.userId, (context.inputs.setup as SetupOutput).roles);
	const offBoard = await closedOnBoard(picked.flatMap((role) => role.postingId ?? []));
	const connection = await webAccessService.resolve(run.userId);
	const roles: ReadOutput["roles"] = [];
	let closed = 0;
	for (const role of picked) {
		signal.throwIfAborted();
		// Already closed: by this step before it started over, or by a board check since the roles were picked.
		if (role.closedAt) {
			closed++;
			continue;
		}
		if (role.postingId) {
			if (offBoard.has(role.postingId)) {
				await saveRoles(context, [role.id], { closedAt: new Date() });
				closed++;
			} else roles.push({ id: role.id, openChecked: true });
			continue;
		}
		const source = role.discoverySource;
		if (source && Date.now() - Date.parse(source.checkedAt) < PAGE_REUSE_MS) {
			roles.push({ id: role.id, openChecked: true });
			continue;
		}
		const builtin = await openPage(role.url, { userId: run.userId, connection: null, signal });
		const last =
			typeof builtin === "object" || !connection
				? builtin
				: await openPage(role.url, { userId: run.userId, connection, signal });
		const answers = [builtin, last];
		// Closed when a page says so. A page that isn't recognized as a posting counts as closed too, unless a reader
		// failed: some connections don't give the HTML, and without it a company's own open posting isn't recognized.
		if (typeof last !== "object" && (answers.includes("closed") || !answers.includes(undefined))) {
			await saveRoles(context, [role.id], { closedAt: new Date() });
			closed++;
			continue;
		}
		const posting = typeof last === "object" ? last : null;
		if (posting)
			await saveRoles(context, [role.id], {
				description: posting.text || role.description,
				closesAt: posting.closesAt,
				discoverySource: source && { ...source, checkedAt: new Date().toISOString() },
			});
		roles.push({ id: role.id, openChecked: posting !== null });
	}
	return { output: { roles, closed } };
}
