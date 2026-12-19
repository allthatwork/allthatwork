import type { ApplicationLane } from "./lanes";
import type { Application, ApplicationSummary } from "./types";
import type {
	ApplicationClosedReason,
	ApplicationStatus,
	TargetingBuildStatus,
} from "@reactive-resume/schema/applications/data";
import type { QueryClient } from "@tanstack/react-query";
import { plural, t } from "@lingui/core/macro";
import { hashKey, useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { latestStageEntryId } from "@reactive-resume/schema/applications/data";
import { stageBaselinesFor } from "@reactive-resume/schema/applications/stage-baselines";
import { toast } from "@reactive-resume/ui/components/toast";
import { generateId } from "@reactive-resume/utils/string";
import { getCategoryLane, getLaneLabel, laneMoveInput, WAITING_ENTRY } from "./lanes";
import { applicationDetailQueryKey, applicationsListQueryKey } from "./queries";
import { applicationLanesQueryKey, useApplicationLanes } from "./use-application-lanes";
import { withUndo } from "@/features/career/shared";
import { getAccountGeneration } from "@/libs/auth/account-scope";
import { toastError } from "@/libs/error-message";
import { client, orpc, prepareRpc } from "@/libs/orpc/client";

/**
 * Refreshes everything that shows applications: the list, the open one, stats, tags, documents' job lines and the
 * workspace's Saved items.
 */
export function useInvalidateApplications() {
	const queryClient = useQueryClient();

	return (id?: string) => {
		void queryClient.invalidateQueries({ queryKey: orpc.applications.key() });
		void queryClient.invalidateQueries({ queryKey: orpc.career.key() });
		void queryClient.invalidateQueries({ queryKey: orpc.agent.key() });
		void queryClient.invalidateQueries({ queryKey: orpc.documents.key() });
		void queryClient.invalidateQueries({ queryKey: applicationLanesQueryKey() });
		if (id) {
			void queryClient.invalidateQueries({ queryKey: orpc.applications.getById.queryKey({ input: { id } }) });
			void queryClient.invalidateQueries({
				queryKey: orpc.career.workspace.queryKey({ input: { applicationId: id } }),
			});
		}
	};
}

type MoveWithUndoInput = {
	/** Offer and Accepted skip Undo and have a follow-up after the single update. */
	immediate?: (() => void) | undefined;
	applications: readonly Pick<ApplicationSummary, "id">[];
	lane: ApplicationLane;
	/** For a Closed lane without a preset outcome. */
	closedReason?: ApplicationClosedReason | null | undefined;
	/** What the toast says; Undo sits beside it. */
	description: string;
	/** Takes Undo's place on the toast: choosing it saves the move first. */
	action?: { children: string; onClick: () => void } | undefined;
	/** The move couldn't be prepared or saved, and its rows are back as they were. */
	onFailed?: (() => void) | undefined;
};

type Stage = Pick<ApplicationSummary, "status" | "laneId" | "closedReason">;
type Listed = Stage & Pick<ApplicationSummary, "id" | "activity" | "appliedAt">;

const stageOf = ({ status, laneId, closedReason }: Stage): Stage => ({ status, laneId, closedReason });

/** The web app talks to one server, as one account per page load: one scope for its stage baselines. */
export const STAGE_SCOPE = "";

/** Moves awaiting Undo or a server reply, including those whose toast has already been replaced. */
type WaitingMove = {
	queryClient: QueryClient;
	generation: number;
	ids: readonly string[];
	flush: () => void;
	/** True only when the user took the move back. */
	answered: Promise<boolean>;
};
const waitingMoves = new Set<WaitingMove>();

/** Saves every stage move still waiting on its Undo toast at once, as leaving Applications does. */
export function saveWaitingMoves() {
	for (const move of waitingMoves) move.flush();
}

function movesOf(queryClient: QueryClient, ids: Set<string>) {
	return [...waitingMoves].filter(
		(move) =>
			move.queryClient === queryClient &&
			move.generation === getAccountGeneration() &&
			move.ids.some((id) => ids.has(id)),
	);
}

/** Leaving the page that holds it (its route unmounts) saves a waiting move, so the next page reads it saved. */
export function useSaveWaitingMovesOnLeave() {
	useEffect(() => saveWaitingMoves, []);
}

/** An application as this page has it: its list row, or its open detail. */
export const listedApplication = (queryClient: QueryClient, id: string) =>
	queryClient.getQueryData<ApplicationSummary[]>(applicationsListQueryKey())?.find((item) => item.id === id) ??
	queryClient.getQueryData<Application>(applicationDetailQueryKey(id));

/**
 * Moves applications to a lane with Undo, the way Delete and Dismiss work: the list shows the move at once, the server
 * gets it when the toast closes (after 6 seconds, when another toast replaces it, when the page is hidden or Applications
 * is left), and Undo puts the rows back without a write, so no stage history is recorded for a move that was taken back.
 * While it waits, each row reads as the server will save it: its new stage, a stage change dated now on its timeline,
 * and, for a move into Applied, today as its applied date.
 *
 * The write carries each row's stage from before the move, and the server leaves any row whose stage has changed since:
 * a move made to one of these rows in the meantime, here or on another device, wins. A second move of a row made here
 * before the first is saved is saved after it, from what it saved. Undo and a failed write put back only these rows,
 * and only those still showing this move.
 */
export function useMoveWithUndo() {
	const queryClient = useQueryClient();
	const invalidate = useInvalidateApplications();
	const { mode } = useApplicationLanes();
	const listKey = applicationsListQueryKey();

	return ({ applications, lane, closedReason, description, action, onFailed, immediate }: MoveWithUndoInput) => {
		const generation = getAccountGeneration();
		const current = () => generation === getAccountGeneration();
		const ids = applications.map((application) => application.id);
		const first = ids[0];
		if (!first) return;
		const selected = new Set(ids);
		const earlier = movesOf(queryClient, selected);
		for (const move of earlier) move.flush();
		const input = laneMoveInput(lane, mode, closedReason);
		const status = lane.category;
		const reason = status === "closed" ? (input.closedReason ?? null) : null;
		const moved: Partial<Stage> = { status, closedReason: reason, ...(mode === "lanes" ? { laneId: lane.id } : {}) };
		const showsMove = (row: Stage) =>
			row.status === status && (row.closedReason ?? null) === reason && (mode !== "lanes" || row.laneId === lane.id);
		// The stage change the server will add, until the list reloads with the saved one.
		const chosenAt = new Date();
		const entryId = `${WAITING_ENTRY}${generateId()}`;

		void queryClient.cancelQueries({ queryKey: listKey });
		const before = new Map<string, Stage & { stageEntryId?: string | null }>();
		const listed = new Map<string, ApplicationSummary | Application>();
		for (const id of ids) {
			const row = listedApplication(queryClient, id);
			if (!row) continue;
			before.set(id, stageOf(row));
			listed.set(id, row);
		}
		const { baselines, settle, canReplay } = stageBaselinesFor(queryClient).begin(STAGE_SCOPE, listed);

		const revert = <Row extends Listed>(row: Row): Row => {
			const stage = before.get(row.id);
			if (!stage) return row;
			const provisional = row.activity.find((entry) => entry.id === entryId);
			const activity = row.activity.filter((entry) => entry.id !== entryId);
			const appliedAt =
				provisional && row.appliedAt === provisional.at
					? (listed.get(row.id)?.appliedAt ?? row.appliedAt)
					: row.appliedAt;
			// A later choice owns the stage, but must not keep a failed move's provisional entry or date.
			return { ...row, ...(showsMove(row) && canReplay(row.id) ? stageOf(stage) : {}), activity, appliedAt };
		};

		const apply = <Row extends Listed>(row: Row): Row => {
			if (!selected.has(row.id) || !canReplay(row.id)) return row;
			if (showsMove(row)) return { ...row, ...moved };
			// Activity sorts by time. The previous move may have reached the server after this click.
			const priorId = before.get(row.id)?.stageEntryId;
			const prior = priorId && row.activity.find((entry) => entry.id === priorId);
			const at = prior && prior.at > chosenAt ? new Date(prior.at) : chosenAt;
			const writeSequence =
				1 + Math.max(0, ...row.activity.map((entry) => (entry.type === "stage" ? (entry.writeSequence ?? 0) : 0)));
			const entry = {
				id: entryId,
				type: "stage" as const,
				stage: status,
				at,
				...(mode === "lanes" ? { laneId: lane.id } : {}),
				laneLabel: lane.label,
				closedReason: reason,
				canonicalTransition: row.status !== status,
				writeSequence,
			};
			return {
				...row,
				...moved,
				// Newest first, as the API sends it.
				activity: [entry, ...row.activity],
				...(row.status !== status && status === "applied" ? { appliedAt: at } : {}),
			};
		};

		// The list or a job's details read from the server while the move waits still have the old stage: show it there too.
		const listHash = hashKey(listKey);
		const followed = new Set(ids.map((id) => hashKey(applicationDetailQueryKey(id))));
		queryClient.setQueryData<ApplicationSummary[]>(listKey, (current) => current?.map(apply));
		for (const id of ids)
			queryClient.setQueryData<Application>(applicationDetailQueryKey(id), (current) => current && apply(current));
		const unfollow = queryClient.getQueryCache().subscribe((event) => {
			if (!current() || event.type !== "updated" || event.action.type !== "success" || event.action.manual) return;
			const { queryKey } = event.query;
			const hash = hashKey(queryKey);
			if (hash === listHash) queryClient.setQueryData<ApplicationSummary[]>(queryKey, (rows) => rows?.map(apply));
			else if (followed.has(hash)) queryClient.setQueryData<Application>(queryKey, (row) => row && apply(row));
		});

		const restore = () => {
			settle([]);
			if (!current()) return;
			queryClient.setQueryData<ApplicationSummary[]>(listKey, (current) => current?.map(revert));
			for (const id of ids)
				queryClient.setQueryData<Application>(applicationDetailQueryKey(id), (current) => current && revert(current));
			for (const id of ids) invalidate(id);
		};

		// A replacement toast commits its predecessor now. Only the transport waits for the saved stage IDs.
		// Keep the prepared send synchronous for page exit, even when the toast was shown before preparation.
		let cancelled = false;
		let committed = !!immediate;
		let schedule = false;
		const prepare = async () => {
			// A disappearing row may no longer have a cached baseline to wait on.
			if (baselines.size < selected.size) await Promise.all(earlier.map((move) => move.answered));
			const expectedStages = await Promise.all(
				[...baselines].map(async ([id, baseline]) => ({ id, ...(await baseline) })),
			);
			if (!current() || cancelled) return;
			for (const stage of expectedStages)
				before.set(stage.id, { ...stageOf(stage), stageEntryId: earlier.length ? stage.stageEntryId : null });
			// Register every choice in begin() at click time. A late update mutation would register
			// a second time through followStageWrites, superseding any moves chosen in between.
			if (immediate) {
				const id = first;
				return {
					cancel: () => {},
					send: async () => {
						const row = await client.applications.update({ id, ...input });
						const stages = row
							? [{ id, ...stageOf(row), laneId: row.laneId ?? null, stageEntryId: latestStageEntryId(row.activity) }]
							: [];
						return { updated: 1, stages };
					},
				};
			}
			return prepareRpc(client.applications.bulkUpdate, { ids, ...input, expectedStages });
		};
		let request: Awaited<ReturnType<typeof prepare>>;
		let notice: ReturnType<typeof withUndo> | undefined;
		let answer = (_undone: boolean) => {};
		const answered = new Promise<boolean>((resolve) => (answer = resolve));
		const finish = (undone = false) => {
			waitingMoves.delete(waitingMove);
			unfollow();
			answer(undone);
		};
		// A late toast would replace the latest Undo. Offer the follow-up if Undo restores this move.
		const announce = async (show: () => void, followUp = false) => {
			if (!current()) return;
			const later = movesOf(queryClient, selected);
			if (later.length) {
				const undone = await Promise.all(later.map((move) => move.answered));
				if (followUp && !undone.every(Boolean)) return;
			}
			if (current() && !movesOf(queryClient, selected).length) show();
		};
		const cancel = (undone = false) => {
			cancelled = true;
			request?.cancel();
			finish(undone);
			restore();
		};
		const failed = (error: unknown) => {
			if (cancelled) return;
			cancel();
			notice?.flush();
			if (!current()) return;
			onFailed?.();
			void announce(() =>
				toastError(
					error,
					immediate ? t`Couldn't update the application. Try again.` : t`Couldn't update the applications. Try again.`,
				),
			);
		};
		const save = async () => {
			committed = true;
			if (cancelled) return;
			if (!current()) return cancel();
			if (!request) return;
			try {
				const result = request.send();
				if (schedule) action?.onClick();
				const { updated, stages } = await result;
				settle(stages ?? []);
				finish();
				if (!current()) return;
				if (immediate) void announce(immediate, true);
				const kept = ids.length - updated;
				if (kept > 0)
					void announce(() =>
						toast.add({
							description: plural(kept, {
								one: "# application changed in the meantime, so it keeps its newer stage",
								other: "# applications changed in the meantime, so they keep their newer stage",
							}),
						}),
					);
				for (const id of ids) invalidate(id);
			} catch (error) {
				failed(error);
			}
		};
		const offerUndo = () => {
			notice = withUndo({
				description,
				action: action && {
					children: action.children,
					onClick: () => {
						if (!current() || cancelled) return;
						if (request) action.onClick();
						else schedule = true;
					},
				},
				commit: save,
				onUndo: () => cancel(true),
			});
			if (document.visibilityState === "hidden") notice.flush();
		};
		const waitingMove = {
			queryClient,
			generation,
			ids,
			answered,
			flush: () => {
				if (notice) notice.flush();
				else committed = true;
			},
		};
		waitingMoves.add(waitingMove);
		if (earlier.length && !immediate) offerUndo();
		void prepare().then((prepared) => {
			if (cancelled) return prepared?.cancel();
			request = prepared;
			if (!current()) return cancel();
			if (committed) void save();
			else if (!notice) offerUndo();
		}, failed);
	};
}

const TRASH_PAGE = 100;

/**
 * Says what went to Trash, with Undo. Restoring needs each application's Trash timestamp, which only the Trash list
 * returns, so Undo reads it there first (newest in Trash come first).
 */
function trashedToast(ids: readonly string[], invalidate: () => void) {
	const generation = getAccountGeneration();
	const undo = async () => {
		const wanted = new Set(ids);
		const found: { id: string; trashedAt: Date }[] = [];
		try {
			for (let offset = 0; found.length < wanted.size; offset += TRASH_PAGE) {
				const { items, total } = await client.applications.listTrash({ limit: TRASH_PAGE, offset });
				found.push(...items.filter((item) => wanted.has(item.id)));
				if (offset + TRASH_PAGE >= total) break;
			}
			if (generation !== getAccountGeneration()) return;
			await Promise.all(found.map(({ id, trashedAt }) => client.applications.restore({ id, trashedAt })));
		} catch (error) {
			toastError(error, t`Couldn't restore the application. Try again.`);
		} finally {
			if (generation === getAccountGeneration()) invalidate();
		}
	};
	toast.add({
		description:
			ids.length === 1
				? t`Moved to Trash`
				: plural(ids.length, { one: "# application moved to Trash", other: "# applications moved to Trash" }),
		actionProps: { children: t`Undo`, onClick: () => void undo() },
	});
}

/** Moves applications to Trash at once and offers Undo; nothing asks first, because Trash keeps them for 30 days. */
export function useTrashWithUndo() {
	const invalidate = useInvalidateApplications();

	return async (applications: readonly Pick<ApplicationSummary, "id">[]) => {
		const ids = applications.map((application) => application.id);
		const [only] = ids;
		if (!only) return;
		try {
			if (ids.length === 1) await client.applications.trash({ id: only });
			else await client.applications.bulkTrash({ ids });
			invalidate();
			trashedToast(ids, invalidate);
		} catch (error) {
			toastError(error, t`Couldn't move the applications to Trash. Try again.`);
		}
	};
}

/**
 * Stage changes, closing and deleting, shared by the list, board and detail sheet. A move shows at once and says so in
 * a toast, whichever way it was made. Most moves wait on that toast's Undo before they're saved (`useMoveWithUndo`).
 * Reaching Offer is saved at once and offers to add the offer's terms; accepting an offer is saved at once and offers to
 * close the other open applications, only if the user chooses to.
 */
export function useApplicationActions() {
	const queryClient = useQueryClient();
	const invalidate = useInvalidateApplications();
	const listKey = applicationsListQueryKey();
	const { lanes, mode } = useApplicationLanes();
	const router = useRouter();
	const moveWithUndo = useMoveWithUndo();

	const update = useMutation({
		...orpc.applications.update.mutationOptions(),
		onMutate: async (input) => {
			await queryClient.cancelQueries({ queryKey: listKey });
			const previous = queryClient.getQueryData<ApplicationSummary[]>(listKey);
			const lane = input.laneId ? lanes.find((item) => item.id === input.laneId) : undefined;
			const status = lane?.category ?? (input.status as ApplicationStatus | undefined);
			// A move to another category lands in that category's default lane, as the server does.
			const laneId = lane?.id ?? (mode === "lanes" && status ? getCategoryLane(lanes, status).id : undefined);
			const closedReason =
				input.closedReason !== undefined
					? input.closedReason
					: lane?.closedReason
						? lane.closedReason
						: status && status !== "closed"
							? null
							: undefined;
			queryClient.setQueryData<ApplicationSummary[]>(listKey, (rows) =>
				rows?.map((row): ApplicationSummary =>
					row.id === input.id
						? {
								...row,
								...(status ? { status } : {}),
								...(laneId ? { laneId } : {}),
								...(closedReason !== undefined ? { closedReason } : {}),
								...(input.targetingBuildStatus !== undefined
									? { targetingBuildStatus: input.targetingBuildStatus }
									: {}),
							}
						: row,
				),
			);
			return { previous };
		},
		onError: (error, _input, context) => {
			if (context?.previous) queryClient.setQueryData(listKey, context.previous);
			toastError(error, t`Couldn't update the application. Try again.`);
		},
		onSettled: (_data, _error, input) => invalidate(input.id),
	});

	const followUp = (id: string, lane: ApplicationLane, reason: ApplicationClosedReason | null) => {
		const label = getLaneLabel(lane);

		if (lane.category === "offer") {
			toast.add({
				description: t`Moved to ${label}`,
				actionProps: {
					children: t`Add the offer's terms`,
					onClick: () =>
						void router.navigate({
							to: "/dashboard/applications/$applicationId/{-$tab}",
							params: { applicationId: id, tab: "messages" },
							search: { offer: "new" },
						}),
				},
			});
			return;
		}

		if (lane.category === "closed" && reason === "accepted") {
			const others = (queryClient.getQueryData<ApplicationSummary[]>(listKey) ?? []).filter(
				(row) => row.id !== id && row.status !== "closed",
			);
			if (others.length === 0) {
				toast.add({ description: t`Closed as Accepted offer` });
				return;
			}
			const closedLane = getCategoryLane(lanes, "closed");
			toast.add({
				description: plural(others.length, {
					one: "Closed as Accepted offer. Close your other open application as Accepted another offer?",
					other: "Closed as Accepted offer. Close your # other open applications as Accepted another offer?",
				}),
				// A choice, not a notice: it stays until it's answered or dismissed.
				timeout: 0,
				actionProps: {
					children: plural(others.length, { one: "Close it", other: "Close all #" }),
					onClick: () =>
						moveWithUndo({
							applications: others,
							lane: closedLane,
							closedReason: "accepted-other",
							description: plural(others.length, {
								one: "# application closed as Accepted another offer",
								other: "# applications closed as Accepted another offer",
							}),
						}),
				},
			});
			return;
		}
	};

	const remove = useMutation({
		...orpc.applications.trash.mutationOptions(),
		onSuccess: (_data, input) => {
			invalidate(input.id);
			trashedToast([input.id], invalidate);
		},
		onError: (error) => toastError(error, t`Couldn't delete the application. Try again.`),
	});
	const logFollowUp = useMutation({
		...orpc.applications.logFollowUp.mutationOptions(),
		onSuccess: () => toast.add({ description: t`Followed up` }),
		onError: (error) => toastError(error, t`Couldn't log the follow-up. Check the timeline before trying again.`),
		onSettled: (_data, _error, input) => invalidate(input.id),
	});

	/**
	 * A move to Offer and a close as Accepted offer are saved at once, with their own follow-up toasts; every other move
	 * waits on its Undo toast.
	 */
	const move = (
		application: Pick<ApplicationSummary, "id">,
		lane: ApplicationLane,
		closedReason?: ApplicationClosedReason | null,
		options?: Pick<MoveWithUndoInput, "action" | "onFailed"> & { description?: string },
	) => {
		const reason = closedReason ?? lane.closedReason;
		const immediate = lane.category === "offer" || (lane.category === "closed" && reason === "accepted");
		const label = getLaneLabel(lane);
		moveWithUndo({
			applications: [application],
			immediate: immediate ? () => followUp(application.id, lane, reason) : undefined,
			lane,
			closedReason,
			description:
				lane.category !== "closed"
					? t`Moved to ${label}`
					: lane.systemKey
						? t`Application closed`
						: t`Closed as ${label}`,
			...options,
		});
	};

	return {
		update,
		remove,
		logFollowUp,
		/** Moves to a lane; a Closed lane without a preset needs the outcome. */
		moveTo: move,
		/** Closes into the default Closed lane with an outcome. */
		close: (
			application: Pick<ApplicationSummary, "id">,
			closedReason: ApplicationClosedReason,
			options?: Pick<MoveWithUndoInput, "onFailed">,
		) => move(application, getCategoryLane(lanes, "closed"), closedReason, options),
		setBuildStatus: (application: Pick<ApplicationSummary, "id">, targetingBuildStatus: TargetingBuildStatus | null) =>
			update.mutate({ id: application.id, targetingBuildStatus }),
	};
}
