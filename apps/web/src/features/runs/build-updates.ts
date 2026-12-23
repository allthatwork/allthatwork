import type { Build } from "./queries";
import type { QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import {
	applicationDetailQueryKey,
	applicationsListQueryKey,
	applicationsFullListQueryOptions,
} from "@/features/applications/queries";
import { getAccountGeneration, getAccountId } from "@/libs/auth/account-scope";
import { orpc } from "@/libs/orpc/client";

type Change = { applicationId: string; runId: string };
type Owner = { accountId: string; generation: number };

export const detailKey = (generation: number, id: string) => ["builds", generation, "detail", id] as const;

export function refreshApplication(cache: QueryClient, { accountId, generation }: Owner, applicationId: string) {
	return Promise.all(
		[
			["builds", generation, "latest", applicationId],
			["window-application", accountId, generation, applicationId],
			applicationDetailQueryKey(applicationId),
			applicationsListQueryKey(),
			applicationsFullListQueryOptions().queryKey,
			orpc.career.workspace.queryKey({ input: { applicationId } }),
			// The resume a build made is new to it.
			orpc.documents.list.key(),
		].map((queryKey) => cache.invalidateQueries({ queryKey })),
	);
}

export function refreshReports(cache: QueryClient) {
	return Promise.all([
		cache.invalidateQueries({ queryKey: orpc.agent.threads.list.key() }),
		cache.invalidateQueries({ queryKey: orpc.agent.threads.attention.key() }),
	]);
}

/** What an interview review leaves when it ends: the saved review, a notice in Today and a message in the conversation. */
export function refreshReview(cache: QueryClient) {
	return Promise.all([
		cache.invalidateQueries({ queryKey: orpc.career.savedItems.key() }),
		cache.invalidateQueries({ queryKey: orpc.career.notifications.key() }),
		refreshReports(cache),
	]);
}

export function refreshBuild(cache: QueryClient, owner: Owner, change: Change) {
	return Promise.all([
		refreshApplication(cache, owner, change.applicationId),
		refreshReports(cache),
		cache.invalidateQueries({ queryKey: detailKey(owner.generation, change.runId) }),
	]);
}

// Share a single channel across the panel and page. Posting on the listening channel avoids local echoes.
type Subscription = { channel: BroadcastChannel; generation: number; readers: number };
const subscriptions = new WeakMap<QueryClient, Subscription>();

function openChannel(accountId: string) {
	try {
		return new BroadcastChannel(`atw-builds:${accountId}`);
	} catch {
		// Cross-window hints are optional when browser policy blocks the channel.
		return null;
	}
}

export function announceBuild(cache: QueryClient, owner: Owner, change: Change | "read") {
	if (getAccountId() !== owner.accountId || getAccountGeneration() !== owner.generation) return;
	const shared = subscriptions.get(cache);
	if (shared && shared.generation !== owner.generation) return;
	const channel = shared?.channel ?? openChannel(owner.accountId);
	try {
		channel?.postMessage(change);
	} catch {
		// A closing window must not turn an accepted action into a failure.
	} finally {
		if (!shared) channel?.close();
	}
}

export function useBuildUpdates({ accountId, generation }: Owner) {
	const cache = useQueryClient();
	useEffect(() => {
		if (!accountId) return;
		let subscription = subscriptions.get(cache);
		if (!subscription || subscription.generation !== generation) {
			const channel = openChannel(accountId);
			if (!channel) return;
			// The first read can carry an older pause. Coalesce hints for that read, then check its owner and job.
			const pending = new WeakMap<Promise<Build>, Set<string>>();
			channel.onmessage = async ({ data }) => {
				if (getAccountId() !== accountId || getAccountGeneration() !== generation) return;
				if (data === "read") {
					void refreshReports(cache);
					return;
				}
				if (typeof data?.runId !== "string" || typeof data.applicationId !== "string" || Object.keys(data).length !== 2)
					return;
				const detail = cache.getQueryCache().find<Build>({ queryKey: detailKey(generation, data.runId) });
				if (!detail?.isActive()) {
					// The shell can show a waiting count without an active run card.
					if (cache.getQueryCache().findAll({ queryKey: orpc.agent.threads.attention.key(), type: "active" }).length)
						void refreshReports(cache);
					return;
				}
				const first = detail.promise;
				if (!detail.state.data && first && detail.state.fetchStatus === "fetching") {
					const jobs = pending.get(first) ?? new Set<string>();
					if (jobs.has(data.applicationId)) return;
					jobs.add(data.applicationId);
					pending.set(first, jobs);
					await first.catch(() => undefined);
					if (getAccountId() !== accountId || getAccountGeneration() !== generation || !detail.isActive()) return;
				}
				const run = detail.state.data;
				if (
					run?.id !== data.runId ||
					run?.applicationId !== data.applicationId ||
					run?.procedure !== "resume-package"
				) {
					return;
				}
				void refreshBuild(cache, { accountId, generation }, data);
			};
			subscription = { channel, generation, readers: 0 };
			subscriptions.set(cache, subscription);
		}
		const shared = subscription;
		shared.readers++;
		return () => {
			if (--shared.readers) return;
			shared.channel.close();
			if (subscriptions.get(cache) === shared) subscriptions.delete(cache);
		};
	}, [accountId, generation, cache]);
}
