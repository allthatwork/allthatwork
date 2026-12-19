// @vitest-environment happy-dom
import type { ApplicationSummary } from "./types";
import type { ApplicationPipeline } from "@reactive-resume/schema/applications/lanes";
import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { MutationObserver, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import fc from "fast-check";
import { createDefaultApplicationLanes } from "@reactive-resume/schema/applications/lanes";
import { followStageWrites, stageBaselinesFor } from "@reactive-resume/schema/applications/stage-baselines";
import { prepareRequest } from "@reactive-resume/utils/deferred-request";
import { pendingCommits } from "@/features/career/pending-commits";
import { invalidateAccountScope, setAccountScope } from "@/libs/auth/account-scope";

const mocks = vi.hoisted(() => ({
	update: vi.fn(),
	toast: vi.fn(),
	close: vi.fn(),
	lanes: vi.fn(),
	bulkUpdate: vi.fn(),
	prepare: vi.fn(),
	navigate: vi.fn(),
	trash: vi.fn(),
	bulkTrash: vi.fn(),
	listTrash: vi.fn(),
	restore: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ navigate: mocks.navigate }) }));
vi.mock("@/libs/orpc/client", () => ({
	client: {
		applications: {
			bulkUpdate: mocks.bulkUpdate,
			update: mocks.update,
			trash: mocks.trash,
			bulkTrash: mocks.bulkTrash,
			listTrash: mocks.listTrash,
			restore: mocks.restore,
		},
	},
	prepareRpc: mocks.prepare,
	orpc: {
		applications: {
			key: () => ["applications"],
			// The key oRPC gives the update mutation, which the stage follower recognises.
			update: {
				mutationOptions: () => ({
					mutationKey: [["applications", "update"], { type: "mutation" }],
					mutationFn: mocks.update,
				}),
			},
			trash: { mutationOptions: () => ({ mutationFn: vi.fn() }) },
			logFollowUp: { mutationOptions: () => ({ mutationFn: vi.fn() }) },
			stats: { queryKey: () => ["stats"] },
			tags: { queryKey: () => ["tags"] },
			getById: { queryKey: () => ["application"] },
			lanes: {
				get: {
					queryOptions: (options: object) => ({ ...options, queryKey: ["lanes"], queryFn: mocks.lanes }),
					queryKey: () => ["lanes"],
				},
			},
		},
		documents: { key: () => ["documents"] },
		career: { key: () => ["career"], workspace: { queryKey: () => ["workspace"] } },
		agent: { key: () => ["agent"] },
	},
}));
vi.mock("./queries", () => ({
	applicationsListQueryKey: () => ["applications"],
	applicationDetailQueryKey: (id: string) => ["application", id],
}));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: mocks.toast, close: mocks.close } }));

import { getNextStep } from "@reactive-resume/schema/applications/next-step";
import { isWaitingEntry } from "./lanes";
import { describeNextStep } from "./next-step";
import {
	listedApplication,
	saveWaitingMoves,
	STAGE_SCOPE,
	useApplicationActions,
	useMoveWithUndo,
	useSaveWaitingMovesOnLeave,
	useTrashWithUndo,
} from "./use-application-actions";

i18n.load("en", {});
i18n.activate("en");

beforeEach(() => {
	setAccountScope("stage-fixture");
	mocks.prepare.mockReset().mockImplementation((procedure: (input: unknown) => Promise<unknown>, input: unknown) =>
		prepareRequest(async (defer) => {
			let result: unknown;
			await defer(async () => {
				result = await procedure(input);
				return new Response();
			});
			return result;
		}),
	);
});
afterEach(() => {
	invalidateAccountScope();
	for (const flush of pendingCommits) flush();
	pendingCommits.clear();
});

const defaults = createDefaultApplicationLanes();
function lane(category: string) {
	const found = defaults.find((item) => item.category === category);
	if (!found) throw new Error(`No default ${category} lane`);
	return found;
}

function setup(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
	return { client, ...renderHook(() => useApplicationActions(), { wrapper }) };
}

it.each([
	[
		"moves",
		(actions: ReturnType<typeof useApplicationActions>) => actions.moveTo({ id: "a" }, lane("applied")),
		"Moved to Applied",
		{ status: "applied" },
	],
	[
		"closes",
		(actions: ReturnType<typeof useApplicationActions>) => actions.close({ id: "a" }, "withdrew"),
		"Application closed",
		{ status: "closed", closedReason: "withdrew" },
	],
])(
	"%s with Undo, and saves when the toast closes even after the caller unmounts",
	async (_name, act, message, input) => {
		mocks.toast.mockClear();
		mocks.update.mockReset();
		mocks.lanes.mockRejectedValue(new Error("offline"));
		mocks.bulkUpdate.mockReset().mockResolvedValue({ updated: 1, stages: [] });
		// A board card's ⋯ menu unmounts as soon as the move puts the card in another column.
		const { result, unmount } = setup();
		act(result.current);
		unmount();

		(await undoNotice(message)).onClose?.();
		await waitFor(() =>
			expect(mocks.bulkUpdate).toHaveBeenCalledWith(expect.objectContaining({ ids: ["a"], ...input })),
		);
		expect(mocks.update).not.toHaveBeenCalled();
	},
);

describe("with lanes", () => {
	const takeHome = { ...lane("interview"), id: "take-home", label: "Take-home", systemKey: null, position: 6 };
	const ghosted = {
		...lane("closed"),
		id: "ghosted",
		label: "Ghosted",
		systemKey: null,
		closedReason: "no-response" as const,
		position: 7,
	};
	const pipeline: ApplicationPipeline = {
		revision: 3,
		lanes: [...defaults.map((item) => ({ ...item, id: `lane-${item.category}` })), takeHome, ghosted],
	};
	const row = {
		id: "a",
		status: "interview",
		laneId: "lane-interview",
		closedReason: null,
		activity: [],
	} as unknown as ApplicationSummary;
	const listedRow = (client: QueryClient) => client.getQueryData<ApplicationSummary[]>(["applications"])?.[0];

	it("undoes a lane change in both caches without writing or losing another application's edit", async () => {
		// Offer skips Undo. A move between distinct lanes in one category still gets a timeline entry.
		const moves = fc
			.tuple(
				fc.constantFrom(...pipeline.lanes),
				fc.constantFrom(...pipeline.lanes.filter((item) => item.category !== "offer")),
			)
			.filter(([from, to]) => from.id !== to.id);
		const now = new Date("2026-12-06T07:30:00Z");
		vi.useFakeTimers({ toFake: ["Date"], now });
		try {
			await fc.assert(
				fc.asyncProperty(moves, async ([from, to]) => {
					const appliedAt = new Date("2026-11-30T12:00:00Z");
					const job = {
						...row,
						status: from.category,
						laneId: from.id,
						closedReason: from.category === "closed" ? (from.closedReason ?? "withdrew") : null,
						appliedAt,
						activity: [{ id: "prior", type: "stage", stage: from.category, laneId: from.id, at: appliedAt }],
					} satisfies ApplicationSummary;
					const other = { ...row, id: "b", role: "Engineer", appliedAt };
					const client = new QueryClient();
					client.setQueryData(["lanes"], pipeline);
					client.setQueryData(["applications"], structuredClone([other, job]));
					client.setQueryData(["application", job.id], structuredClone(job));
					mocks.lanes.mockResolvedValue(pipeline);
					mocks.toast.mockClear();
					mocks.update.mockClear();
					mocks.bulkUpdate.mockClear();
					const { result, unmount } = setup(client);
					const reason = to.category === "closed" && !to.closedReason ? "not-selected" : undefined;
					try {
						await act(async () => result.current.moveTo(job, to, reason));
						const notice = lastToast();
						const moved = client.getQueryData<ApplicationSummary>(["application", job.id]);
						const listed = client.getQueryData<ApplicationSummary[]>(["applications"]);
						const edited = { ...other, role: "Lead" };
						client.setQueryData(
							["applications"],
							listed?.map((item) => (item.id === other.id ? edited : item)),
						);
						notice.actionProps?.onClick();
						notice.onClose?.();

						expect(notice.actionProps?.children).toBe("Undo");
						expect(moved).toMatchObject({
							status: to.category,
							laneId: to.id,
							closedReason: reason ?? to.closedReason,
							appliedAt: to.category === "applied" ? now : appliedAt,
							activity: [
								{ type: "stage", stage: to.category, at: now, canonicalTransition: from.category !== to.category },
								...job.activity,
							],
						});
						expect(listed).toEqual([other, moved]);
						expect(client.getQueryData(["applications"])).toEqual([edited, job]);
						expect(client.getQueryData(["application", job.id])).toEqual(job);
						expect(mocks.update).not.toHaveBeenCalled();
						expect(mocks.bulkUpdate).not.toHaveBeenCalled();
					} finally {
						unmount();
						client.clear();
					}
				}),
				{ numRuns: 40 },
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("moves within one stage by lane, shows it at once and puts it back when the save fails", async () => {
		mocks.lanes.mockResolvedValue(pipeline);
		mocks.toast.mockClear();
		mocks.bulkUpdate.mockReset().mockRejectedValue(new Error("conflict"));
		const { client, result } = setup();
		client.setQueryData(["applications"], [row]);
		await waitFor(() => expect(client.getQueryData(["lanes"])).toBeDefined());

		result.current.moveTo(row, takeHome);
		const notice = await undoNotice("Moved to Take-home");
		expect(listedRow(client)).toMatchObject({ status: "interview", laneId: "take-home" });

		notice.onClose?.();
		await waitFor(() => expect(listedRow(client)).toEqual(row));
		expect(mocks.bulkUpdate.mock.calls[0]?.[0]).toMatchObject({ ids: ["a"], laneId: "take-home" });
	});

	it("closes into a preset lane with its outcome", async () => {
		mocks.lanes.mockResolvedValue(pipeline);
		mocks.toast.mockClear();
		mocks.bulkUpdate.mockReset().mockResolvedValue({ updated: 1, stages: [] });
		const { client, result } = setup();
		client.setQueryData(["applications"], [row]);
		await waitFor(() => expect(client.getQueryData(["lanes"])).toBeDefined());

		result.current.moveTo(row, ghosted);
		const notice = await undoNotice("Closed as Ghosted");
		expect(listedRow(client)).toMatchObject({ status: "closed", laneId: "ghosted", closedReason: "no-response" });
		notice.onClose?.();
		await waitFor(() =>
			expect(mocks.bulkUpdate.mock.calls.at(-1)?.[0]).toMatchObject({
				ids: ["a"],
				laneId: "ghosted",
				closedReason: "no-response",
			}),
		);
	});

	it("ordinary Close selects the default Closed lane even when the outcome stays the same", async () => {
		mocks.lanes.mockResolvedValue(pipeline);
		mocks.toast.mockClear();
		const { client, result } = setup();
		client.setQueryData(
			["applications"],
			[{ ...row, status: "closed", laneId: "ghosted", closedReason: "no-response" }],
		);
		await waitFor(() => expect(client.getQueryData(["lanes"])).toBeDefined());

		result.current.close({ id: "a" }, "no-response");
		await undoNotice("Application closed");
		expect(listedRow(client)).toMatchObject({ status: "closed", laneId: "lane-closed", closedReason: "no-response" });
	});
});

type ToastCall = {
	description: string;
	timeout?: number;
	actionProps?: { children: string; onClick: () => void };
	onClose?: () => void;
};
const lastToast = () => mocks.toast.mock.calls.at(-1)?.[0] as ToastCall;
const undoNotice = async (description: string) => {
	const find = () =>
		mocks.toast.mock.calls
			.map(([call]) => call as ToastCall)
			.findLast((call) => call.description === description && call.actionProps?.children === "Undo");
	await waitFor(() => expect(find()).toBeDefined());
	const notice = find();
	if (!notice) throw new Error("Undo notice missing");
	return notice;
};

describe("moves with Undo (J2-18)", () => {
	const stageEntry = (id: string, stage: string) => [{ id: `${id}-${stage}`, type: "stage", stage, at: new Date(0) }];
	const rows = [
		{ id: "a", status: "applied", laneId: null, closedReason: null, activity: stageEntry("a", "applied") },
		{ id: "b", status: "screening", laneId: null, closedReason: null, activity: stageEntry("b", "screening") },
		{ id: "c", status: "applied", laneId: null, closedReason: null, activity: [] },
	] as unknown as ApplicationSummary[];

	function setupMove() {
		mocks.toast.mockClear();
		mocks.bulkUpdate.mockReset().mockResolvedValue({ updated: 2 });
		mocks.lanes.mockRejectedValue(new Error("offline"));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		client.setQueryData(["applications"], rows);
		client.setQueryData(["application", "a"], rows[0]);
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		);
		return { client, ...renderHook(() => useMoveWithUndo(), { wrapper }) };
	}

	it("shows the prepared move and puts every row back on Undo without writing", async () => {
		const { client, result } = setupMove();
		result.current({ applications: [{ id: "a" }, { id: "b" }], lane: lane("interview"), description: "2 moved" });

		await undoNotice("2 moved");
		expect(client.getQueryData<ApplicationSummary[]>(["applications"])?.map((row) => row.status)).toEqual([
			"interview",
			"interview",
			"applied",
		]);
		expect(client.getQueryData<ApplicationSummary>(["application", "a"])?.status).toBe("interview");
		const toast = lastToast();
		expect(toast.description).toBe("2 moved");
		toast.actionProps?.onClick();
		toast.onClose?.();

		expect(client.getQueryData<ApplicationSummary[]>(["applications"])).toEqual(rows);
		expect(client.getQueryData<ApplicationSummary>(["application", "a"])?.status).toBe("applied");
		expect(mocks.bulkUpdate).not.toHaveBeenCalled();
	});

	it("writes once, with the outcome, when the toast closes without Undo", async () => {
		const { result } = setupMove();
		result.current({
			applications: [{ id: "a" }, { id: "c" }],
			lane: lane("closed"),
			closedReason: "accepted-other",
			description: "2 closed",
		});
		(await undoNotice("2 closed")).onClose?.();
		(await undoNotice("2 closed")).onClose?.();

		await waitFor(() => expect(mocks.bulkUpdate).toHaveBeenCalledTimes(1));
		expect(mocks.bulkUpdate).toHaveBeenCalledWith({
			ids: ["a", "c"],
			status: "closed",
			closedReason: "accepted-other",
			// Each row's latest stage change goes along, so a move away and back since also counts as a change.
			expectedStages: [
				{ id: "a", status: "applied", laneId: null, closedReason: null, stageEntryId: "a-applied" },
				{ id: "c", status: "applied", laneId: null, closedReason: null, stageEntryId: null },
			],
		});
	});

	it("puts the rows back when the delayed write fails", async () => {
		const { client, result } = setupMove();
		mocks.bulkUpdate.mockRejectedValue(new Error("conflict"));
		result.current({ applications: [{ id: "a" }], lane: lane("offer"), description: "moved" });
		(await undoNotice("moved")).onClose?.();

		await waitFor(() => expect(client.getQueryData<ApplicationSummary[]>(["applications"])).toEqual(rows));
	});
});

describe("moves with Undo beside later edits (J2-18)", () => {
	const rows = () =>
		[
			{ id: "a", status: "applied", laneId: null, closedReason: null, activity: [] },
			{ id: "b", status: "applied", laneId: null, closedReason: null, activity: [] },
			{ id: "c", status: "saved", laneId: null, closedReason: null, activity: [], appliedAt: new Date(0) },
		] as unknown as ApplicationSummary[];

	function setupBoth() {
		mocks.toast.mockClear();
		mocks.lanes.mockRejectedValue(new Error("offline"));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		// As the app sets its query client up.
		followStageWrites(
			client,
			() => STAGE_SCOPE,
			(id) => listedApplication(client, id),
		);
		client.setQueryData(["applications"], rows());
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		);
		return {
			client,
			...renderHook(() => ({ actions: useApplicationActions(), move: useMoveWithUndo() }), { wrapper }),
		};
	}

	type Stage = { status: string; laneId: string | null; closedReason: string | null; stageEntryId: string | null };
	type BulkInput = { ids: string[]; status: string; expectedStages: (Stage & { id: string })[] };

	/**
	 * A server that keeps the API's contract: each move adds a stage change; a row whose stage or latest stage change
	 * differs from the expected one is left alone; the moved rows come back with their stage as saved.
	 */
	function server() {
		gate = Promise.resolve();
		let changes = 0;
		const stages: Record<string, Stage> = Object.fromEntries(
			rows().map((row) => [row.id, { status: row.status, laneId: null, closedReason: null, stageEntryId: null }]),
		);
		const order: string[] = [];
		const move = (id: string, status: string): Stage =>
			(stages[id] = { status, laneId: null, closedReason: null, stageEntryId: `change-${(changes += 1)}` });
		mocks.update
			.mockReset()
			.mockImplementation(async (input: { id: string; status: string; closedReason?: string }) => {
				await gate;
				const saved = move(input.id, input.status);
				saved.closedReason = input.closedReason ?? null;
				order.push(`update ${input.id}`);
				// The application as saved, newest stage change first, as the API answers.
				return {
					id: input.id,
					...saved,
					activity: [{ id: saved.stageEntryId, type: "stage", stage: saved.status, at: new Date() }],
				};
			});
		mocks.bulkUpdate.mockReset().mockImplementation(async (input: BulkInput) => {
			const saved = [];
			for (const id of input.ids) {
				const expected = input.expectedStages.find((stage) => stage.id === id);
				const current = stages[id];
				if (
					expected &&
					(expected.status !== current?.status ||
						expected.closedReason !== current.closedReason ||
						expected.stageEntryId !== current.stageEntryId)
				)
					continue;
				saved.push({ id, ...move(id, input.status) });
			}
			order.push(`bulk ${input.ids.join(",")} -> ${input.status}`);
			return { updated: saved.length, stages: saved };
		});
		return { stages, order };
	}

	/** Holds single writes on their way to the server until `open` (or `fail`) is called. */
	let gate: Promise<void> = Promise.resolve();
	function holdSingleWrites() {
		let open = () => {};
		let fail = (_error: Error) => {};
		gate = new Promise<void>((resolve, reject) => {
			open = resolve;
			fail = reject;
		});
		return { open, fail };
	}

	it("lets a later move of the same row win over the deferred bulk write", async () => {
		const { stages, order } = server();
		const { result } = setupBoth();
		result.current.move({ applications: [{ id: "a" }, { id: "b" }], lane: lane("interview"), description: "2 moved" });
		const bulk = await undoNotice("2 moved");

		result.current.actions.update.mutate({ id: "a", status: "offer" });
		await waitFor(() => expect(mocks.update).toHaveBeenCalled());
		bulk.onClose?.();

		await waitFor(() => expect(order).toEqual(["update a", "bulk a,b -> interview"]));
		expect(mocks.bulkUpdate.mock.calls[0]?.[0].expectedStages).toEqual([
			{ id: "a", status: "applied", laneId: null, closedReason: null, stageEntryId: null },
			{ id: "b", status: "applied", laneId: null, closedReason: null, stageEntryId: null },
		]);
		expect(stages.a?.status).toBe("offer");
		expect(stages.b?.status).toBe("interview");
		await waitFor(() =>
			expect(lastToast().description).toBe("1 application changed in the meantime, so it keeps its newer stage"),
		);
	});

	it.each([
		[
			"a move to Offer",
			(actions: ReturnType<typeof useApplicationActions>) => actions.moveTo({ id: "c" }, lane("offer")),
			"Moved to Offer",
		],
		[
			"closing as Accepted offer",
			(actions: ReturnType<typeof useApplicationActions>) => actions.close({ id: "c" }, "accepted"),
			"Closed as Accepted offer. Close your 2 other open applications as Accepted another offer?",
		],
	])("saves a waiting move before %s chosen during its wait, and keeps that toast", async (_name, act, message) => {
		const { stages, order } = server();
		const { result } = setupBoth();
		result.current.actions.moveTo({ id: "c" }, lane("applied"));
		await undoNotice("Moved to Applied");
		act(result.current.actions);

		await waitFor(() => expect(order).toEqual(["bulk c -> applied", "update c"]));
		expect(mocks.bulkUpdate.mock.calls[0]?.[0].expectedStages).toEqual([
			{ id: "c", status: "saved", laneId: null, closedReason: null, stageEntryId: null },
		]);
		expect(stages.c?.status).toBe(message === "Moved to Offer" ? "offer" : "closed");
		await waitFor(() => expect(lastToast().description).toBe(message));
		expect(mocks.toast.mock.calls.map(([call]) => (call as ToastCall).description)).not.toContain(
			"1 application changed in the meantime, so it keeps its newer stage",
		);
	});

	describe.each(["offer", "closed"] as const)("an immediate %s between two moves with Undo", (status) => {
		async function chooseThree() {
			const { stages, order } = server();
			const { result, client } = setupBoth();
			const job = rows()[2];
			if (!job) throw new Error("Application fixture missing");
			client.setQueryData(["application", job.id], job);
			let resolve = () => {};
			const promise = new Promise<void>((release) => (resolve = release));
			const save = mocks.bulkUpdate.getMockImplementation();
			if (!save) throw new Error("Missing bulk write fixture");
			mocks.bulkUpdate.mockImplementationOnce(async (input) => {
				await promise;
				return save(input);
			});

			result.current.actions.moveTo(job, lane("applied"));
			await undoNotice("Moved to Applied");
			if (status === "offer") result.current.actions.moveTo(job, lane("offer"));
			else result.current.actions.close(job, "accepted");
			expect(mocks.bulkUpdate).toHaveBeenCalledTimes(1);
			expect(mocks.update).not.toHaveBeenCalled();
			result.current.actions.moveTo(job, lane("screening"));
			const screening = await undoNotice("Moved to Screening");
			const cached = () => [listedApplication(client, job.id), client.getQueryData(["application", job.id])];
			const refetch = () => client.fetchQuery({ queryKey: ["application", job.id], queryFn: async () => job });
			return { stages, order, resolve, screening, cached, refetch };
		}

		const reason = status === "closed" ? "accepted" : null;
		const firstTwo = ["bulk c -> applied", "update c"];

		it("saves Screening from the immediate reply even if the notice closes before Applied answers", async () => {
			const { order, stages, screening, resolve } = await chooseThree();
			screening.onClose?.();
			resolve();
			await waitFor(() => expect(order).toEqual([...firstTwo, "bulk c -> screening"]));
			expect(mocks.bulkUpdate.mock.calls[1]?.[0].expectedStages).toEqual([
				{ id: "c", status, laneId: null, closedReason: reason, stageEntryId: "change-2" },
			]);
			expect(stages.c?.status).toBe("screening");
		});

		it("Undo before Applied answers keeps both earlier moves visible and saves only those", async () => {
			const { order, stages, screening, resolve, cached, refetch } = await chooseThree();
			await refetch();
			screening.actionProps?.onClick();
			resolve();
			for (const row of cached())
				expect(row).toMatchObject({
					status,
					closedReason: reason,
					activity: [{ stage: status }, { stage: "applied" }],
				});
			await waitFor(() => expect(order).toEqual(firstTwo));
			expect(stages.c).toMatchObject({ status, closedReason: reason });
			expect(lastToast().actionProps?.children).toBe(status === "offer" ? "Add the offer's terms" : "Close all 2");
			expect(mocks.bulkUpdate).toHaveBeenCalledTimes(1);
		});

		it("uses Applied as the start when the immediate move fails, without displacing Undo", async () => {
			const { order, stages, screening, resolve, cached } = await chooseThree();
			mocks.update.mockRejectedValueOnce(new Error("offline"));
			resolve();
			await waitFor(() => expect(mocks.prepare).toHaveBeenCalledTimes(2));
			expect(lastToast()).toBe(screening);
			for (const row of cached())
				expect(row).toMatchObject({ status: "screening", activity: [{ stage: "screening" }, { stage: "applied" }] });
			screening.onClose?.();
			await waitFor(() => expect(order).toEqual(["bulk c -> applied", "bulk c -> screening"]));
			expect(stages.c?.status).toBe("screening");
			expect(mocks.bulkUpdate.mock.calls[1]?.[0].expectedStages[0].stageEntryId).toBe("change-1");
		});

		it("respects a change made elsewhere after the immediate reply", async () => {
			const { order, stages, screening, resolve } = await chooseThree();
			resolve();
			await waitFor(() => expect(order).toEqual(firstTwo));
			const external = { status, closedReason: reason, laneId: null, stageEntryId: "external" };
			stages.c = external;
			screening.onClose?.();
			await waitFor(() => expect(lastToast().description).toContain("changed in the meantime"));
			expect(stages.c).toEqual(external);
		});

		it("keeps both queued writes and follow-ups out of a new account", async () => {
			const { order, screening, resolve } = await chooseThree();
			screening.onClose?.();
			setAccountScope("replacement");
			resolve();
			await waitFor(() => expect(order).toEqual(["bulk c -> applied"]));
			expect(mocks.update).not.toHaveBeenCalled();
			expect(mocks.prepare).toHaveBeenCalledTimes(1);
			expect(lastToast()).toBe(screening);
		});

		it("keeps Screening and its Undo through both replies and a refresh", async () => {
			const { order, screening, resolve, cached, refetch } = await chooseThree();
			resolve();
			await waitFor(() => expect(order).toEqual(firstTwo));
			await refetch();
			for (const row of cached()) expect(row).toMatchObject({ status: "screening" });
			expect(lastToast()).toBe(screening);
			screening.actionProps?.onClick();
			for (const row of cached()) expect(row).toMatchObject({ status, closedReason: reason });
			expect(mocks.bulkUpdate).toHaveBeenCalledTimes(1);
		});
	});

	it("replaces Applied with Screening immediately and only saves Applied when Undo beats its answer", async () => {
		const { stages, order } = server();
		const { result, client } = setupBoth();
		const job = rows()[2];
		if (!job) throw new Error("Application fixture missing");
		client.setQueryData(["application", job.id], job);
		let resolve = () => {};
		const promise = new Promise<void>((release) => (resolve = release));
		const save = mocks.bulkUpdate.getMockImplementation();
		if (!save) throw new Error("Missing bulk write fixture");
		mocks.bulkUpdate.mockImplementationOnce(async (input) => {
			await promise;
			return save(input);
		});
		result.current.actions.moveTo(job, lane("applied"));
		const first = await undoNotice("Moved to Applied");
		const applied = listedApplication(client, job.id);
		result.current.actions.moveTo(job, lane("screening"));
		const second = lastToast();
		expect(second).toMatchObject({ description: "Moved to Screening", actionProps: { children: "Undo" } });
		first.actionProps?.onClick(); // A fading toast cannot undo the previous move.
		expect(mocks.bulkUpdate).toHaveBeenCalledTimes(1);
		const cached = () => [listedApplication(client, job.id), client.getQueryData(["application", job.id])];
		// A refresh while the first write is in flight still has the original server row.
		const refetch = () => client.fetchQuery({ queryKey: ["application", job.id], queryFn: async () => job });
		await refetch();
		for (const row of cached()) {
			expect(row).toMatchObject({ status: "screening", activity: [{ stage: "screening" }, { stage: "applied" }] });
		}
		second.actionProps?.onClick();
		expect(cached()).toEqual([applied, applied]);
		await refetch();
		expect(cached()).toEqual([applied, applied]);
		resolve();
		await waitFor(() => expect(stages.c?.status).toBe("applied"));
		saveWaitingMoves();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(order).toEqual(["bulk c -> applied"]);
		expect(mocks.prepare).toHaveBeenCalledTimes(1);
		expect(lastToast()).toBe(second);
	});

	it("keeps Screening above Applied in Activity when the first save is dated after the second click", async () => {
		server();
		const { result, client } = setupBoth();
		const job = { id: "c" };
		result.current.actions.moveTo(job, lane("applied"));
		await undoNotice("Moved to Applied");
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		const saved = { ...job, status: "applied", laneId: null, closedReason: null, stageEntryId: "receipt" };
		mocks.bulkUpdate.mockImplementationOnce(async () => {
			await held;
			return { updated: 1, stages: [saved] };
		});
		result.current.actions.moveTo(job, lane("screening"));
		await new Promise((resolve) => setTimeout(resolve, 5));
		const at = new Date();
		release();
		await waitFor(() => expect(mocks.prepare).toHaveBeenCalledTimes(2));
		const entry = { type: "stage", id: "receipt", at, stage: "applied" };
		await client.fetchQuery({
			queryKey: ["application", job.id],
			queryFn: async () => ({ ...saved, appliedAt: at, activity: [entry] }),
		});
		const detail = client.getQueryData<ApplicationSummary>(["application", job.id]);
		expect(detail?.activity[0]).toMatchObject({ stage: "screening" });
		expect(detail?.activity[0]?.at.getTime()).toBeGreaterThanOrEqual(at.getTime());
		lastToast().actionProps?.onClick();
		expect(client.getQueryData(["application", job.id])).toMatchObject({
			status: "applied",
			appliedAt: at,
			activity: [entry],
		});
	});

	it("rolls back the first move too if its save fails after Undo of the second", async () => {
		const { stages, order } = server();
		const { result, client } = setupBoth();
		mocks.bulkUpdate.mockRejectedValueOnce(new Error("offline"));
		result.current.actions.moveTo({ id: "c" }, lane("applied"));
		await undoNotice("Moved to Applied");
		result.current.actions.moveTo({ id: "c" }, lane("screening"));
		lastToast().actionProps?.onClick();
		await waitFor(() => expect(listedApplication(client, "c")).toEqual(rows()[2]));
		expect(stages.c?.status).toBe("saved");
		expect(order).toEqual([]);
		expect(mocks.bulkUpdate).toHaveBeenCalledTimes(1);
	});

	it("leaving during two moves saves them in order without reviving either Undo", async () => {
		const { stages, order } = server();
		const { result } = setupBoth();
		result.current.actions.moveTo({ id: "c" }, lane("applied"));
		result.current.actions.moveTo({ id: "c" }, lane("screening"));
		const second = lastToast();
		expect(second.description).toBe("Moved to Screening");
		saveWaitingMoves();
		second.actionProps?.onClick();
		await waitFor(() => expect(order).toEqual(["bulk c -> applied", "bulk c -> screening"]));
		expect(stages.c?.status).toBe("screening");
		expect(mocks.toast).toHaveBeenCalledTimes(1);
	});

	it("sends a queued Interview move before opening the scheduler", async () => {
		const { order } = server();
		const { result } = setupBoth();
		result.current.actions.moveTo({ id: "c" }, lane("applied"));
		await undoNotice("Moved to Applied");
		result.current.actions.moveTo({ id: "c" }, lane("interview"), undefined, {
			action: { children: "Schedule it", onClick: () => order.push("schedule") },
		});
		expect(lastToast().actionProps?.children).toBe("Schedule it");
		lastToast().actionProps?.onClick();
		await waitFor(() => expect(order).toEqual(["bulk c -> applied", "bulk c -> interview", "schedule"]));
	});

	it("does not send queued moves or a follow-up Offer for a replacement account", async () => {
		const { order } = server();
		const { result } = setupBoth();
		result.current.actions.moveTo({ id: "c" }, lane("applied"));
		await undoNotice("Moved to Applied");
		result.current.actions.moveTo({ id: "c" }, lane("screening"));
		result.current.actions.moveTo({ id: "c" }, lane("offer"));
		setAccountScope("replacement");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(order).toEqual(["bulk c -> applied"]);
		expect(mocks.prepare).toHaveBeenCalledTimes(1);
		expect(mocks.update).not.toHaveBeenCalled();
	});

	it("saves a second quick move of the same row after the first, from what the first saved", async () => {
		const { stages, order } = server();
		const { result } = setupBoth();
		result.current.move({ applications: [{ id: "a" }], lane: lane("interview"), description: "moved" });
		const first = await undoNotice("moved");
		result.current.move({ applications: [{ id: "a" }], lane: lane("offer"), description: "moved again" });
		expect(lastToast().description).toBe("moved again");
		first.onClose?.();
		const second = await undoNotice("moved again");
		second.onClose?.();

		await waitFor(() => expect(order).toEqual(["bulk a -> interview", "bulk a -> offer"]));
		expect(mocks.bulkUpdate.mock.calls[1]?.[0].expectedStages).toEqual([
			{ id: "a", status: "interview", laneId: null, closedReason: null, stageEntryId: "change-1" },
		]);
		expect(stages.a?.status).toBe("offer");
		expect(mocks.toast.mock.calls.map(([call]) => (call as ToastCall).description)).not.toContain(
			"1 application changed in the meantime, so it keeps its newer stage",
		);

		// A third move before the list reloads starts from what the second saved, not the list's older timeline.
		result.current.move({ applications: [{ id: "a" }], lane: lane("interview"), description: "moved back" });
		(await undoNotice("moved back")).onClose?.();
		await waitFor(() => expect(stages.a?.status).toBe("interview"));
		expect(mocks.bulkUpdate.mock.calls[2]?.[0].expectedStages).toEqual([
			{ id: "a", status: "offer", laneId: null, closedReason: null, stageEntryId: "change-2" },
		]);
	});

	it("still leaves a row moved away and back elsewhere while a quick second move waits", async () => {
		const { stages, order } = server();
		const { result } = setupBoth();
		result.current.move({ applications: [{ id: "a" }], lane: lane("interview"), description: "moved" });
		const first = await undoNotice("moved");
		result.current.move({ applications: [{ id: "a" }], lane: lane("offer"), description: "moved again" });
		first.onClose?.();
		await waitFor(() => expect(order).toEqual(["bulk a -> interview"]));
		const second = await undoNotice("moved again");
		// Another device moves it away and back before the second move is saved.
		stages.a = { status: "interview", laneId: null, closedReason: null, stageEntryId: "elsewhere" };
		second.onClose?.();

		await waitFor(() => expect(order).toHaveLength(2));
		expect(stages.a.status).toBe("interview");
		await waitFor(() =>
			expect(lastToast().description).toBe("1 application changed in the meantime, so it keeps its newer stage"),
		);
	});

	it("saves the second quick move from the original stage when the first is undone", async () => {
		const { stages, order } = server();
		const { result } = setupBoth();
		result.current.move({ applications: [{ id: "a" }], lane: lane("interview"), description: "moved" });
		const first = await undoNotice("moved");
		first.actionProps?.onClick();
		result.current.move({ applications: [{ id: "a" }], lane: lane("offer"), description: "moved again" });
		const second = await undoNotice("moved again");
		second.onClose?.();

		await waitFor(() => expect(order).toEqual(["bulk a -> offer"]));
		expect(mocks.bulkUpdate.mock.calls[0]?.[0].expectedStages).toEqual([
			{ id: "a", status: "applied", laneId: null, closedReason: null, stageEntryId: null },
		]);
		expect(stages.a?.status).toBe("offer");
	});

	it("saves a bulk move chosen while a single move of the row is on its way, from what the single move saved", async () => {
		const { stages, order } = server();
		const { result } = setupBoth();
		const held = holdSingleWrites();
		result.current.actions.update.mutate({ id: "a", status: "interview" });
		await waitFor(() => expect(mocks.update).toHaveBeenCalled());
		result.current.move({ applications: [{ id: "a" }], lane: lane("offer"), description: "moved" });
		// The bulk write waits for the single one's answer.
		expect(order).toEqual([]);

		held.open();
		(await undoNotice("moved")).onClose?.();
		await waitFor(() => expect(order).toEqual(["update a", "bulk a -> offer"]));
		expect(mocks.bulkUpdate.mock.calls[0]?.[0].expectedStages).toEqual([
			{ id: "a", status: "interview", laneId: null, closedReason: null, stageEntryId: "change-1" },
		]);
		expect(stages.a?.status).toBe("offer");
		expect(mocks.toast.mock.calls.map(([call]) => (call as ToastCall).description)).not.toContain(
			"1 application changed in the meantime, so it keeps its newer stage",
		);
	});

	it("saves a bulk move from the list as it was when the single move before it failed", async () => {
		const { stages, order } = server();
		const { result } = setupBoth();
		const held = holdSingleWrites();
		result.current.actions.update.mutate({ id: "a", status: "interview" });
		await waitFor(() => expect(mocks.update).toHaveBeenCalled());
		result.current.move({ applications: [{ id: "a" }], lane: lane("offer"), description: "moved" });
		held.fail(new Error("offline"));
		(await undoNotice("moved")).onClose?.();

		await waitFor(() => expect(order).toEqual(["bulk a -> offer"]));
		expect(mocks.bulkUpdate.mock.calls[0]?.[0].expectedStages).toEqual([
			{ id: "a", status: "applied", laneId: null, closedReason: null, stageEntryId: null },
		]);
		expect(stages.a?.status).toBe("offer");
	});

	it("keeps the latest of a bulk move, a single move and another bulk move made in quick succession", async () => {
		const { stages, order } = server();
		const { result } = setupBoth();
		result.current.move({ applications: [{ id: "a" }], lane: lane("interview"), description: "moved" });
		const first = await undoNotice("moved");
		const held = holdSingleWrites();
		result.current.actions.update.mutate({ id: "a", status: "screening" });
		await waitFor(() => expect(mocks.update).toHaveBeenCalled());
		result.current.move({ applications: [{ id: "a" }], lane: lane("offer"), description: "moved again" });
		first.onClose?.();
		held.open();
		(await undoNotice("moved again")).onClose?.();

		await waitFor(() => expect(order).toEqual(["bulk a -> interview", "update a", "bulk a -> offer"]));
		// Prepared transport starts before the single-write gate opens; the final move starts from its later receipt.
		expect(mocks.bulkUpdate.mock.calls.find(([input]) => input.status === "offer")?.[0].expectedStages).toEqual([
			{ id: "a", status: "screening", laneId: null, closedReason: null, stageEntryId: "change-2" },
		]);
		expect(stages.a?.status).toBe("offer");
	});

	it("starts a bulk move from the bulk move before a single move that failed between them", async () => {
		const { stages, order } = server();
		const { result } = setupBoth();
		result.current.move({ applications: [{ id: "a" }], lane: lane("interview"), description: "moved" });
		const first = await undoNotice("moved");
		const held = holdSingleWrites();
		result.current.actions.update.mutate({ id: "a", status: "screening" });
		await waitFor(() => expect(mocks.update).toHaveBeenCalled());
		result.current.move({ applications: [{ id: "a" }], lane: lane("offer"), description: "moved again" });
		first.onClose?.();
		await waitFor(() => expect(order).toEqual(["bulk a -> interview"]));
		held.fail(new Error("offline"));
		(await undoNotice("moved again")).onClose?.();

		await waitFor(() => expect(order).toEqual(["bulk a -> interview", "bulk a -> offer"]));
		expect(mocks.bulkUpdate.mock.calls[1]?.[0].expectedStages).toEqual([
			{ id: "a", status: "interview", laneId: null, closedReason: null, stageEntryId: "change-1" },
		]);
		expect(stages.a?.status).toBe("offer");
	});

	it("saves a bulk move chosen while Mark as applied is on its way, from the stage it saved, or the list if it failed", async () => {
		const { stages, order } = server();
		const { client, result } = setupBoth();
		// Mark as applied, as the workspace sends it (its own mutation key), held until the bulk move is chosen.
		const submit = (id: string, gate: Promise<void>) =>
			new MutationObserver(client, {
				mutationKey: [["career", "submitApplication"], { type: "mutation" }],
				mutationFn: async (input: { applicationId: string }) => {
					await gate;
					const saved = {
						...stages[input.applicationId],
						status: "applied",
						stageEntryId: `submitted-${input.applicationId}`,
					};
					stages[input.applicationId] = saved as never;
					order.push(`submit ${input.applicationId}`);
					return { stages: [{ id: input.applicationId, ...saved }] };
				},
			})
				.mutate({ applicationId: id })
				.catch(() => {});
		let open = () => {};
		let fail = (_error: Error) => {};
		const submitted = submit("c", new Promise((resolve) => (open = resolve)));
		const failed = submit("a", new Promise((_resolve, reject) => (fail = reject)));
		result.current.move({ applications: [{ id: "a" }, { id: "c" }], lane: lane("interview"), description: "2 moved" });
		open();
		fail(new Error("offline"));
		await Promise.all([submitted, failed]);
		(await undoNotice("2 moved")).onClose?.();

		await waitFor(() => expect(order).toEqual(["submit c", "bulk a,c -> interview"]));
		expect(mocks.bulkUpdate.mock.calls[0]?.[0].expectedStages).toEqual([
			{ id: "a", status: "applied", laneId: null, closedReason: null, stageEntryId: null },
			{ id: "c", status: "applied", laneId: null, closedReason: null, stageEntryId: "submitted-c" },
		]);
		expect([stages.a?.status, stages.c?.status]).toEqual(["interview", "interview"]);
	});

	it("a dated single-write answer uses its write identity before the list reloads", async () => {
		const { stages, order } = server();
		const { client, result } = setupBoth();
		const prior = {
			id: "noon",
			type: "stage" as const,
			stage: "applied" as const,
			at: new Date("2026-11-01T12:00:00Z"),
			writeSequence: 1,
		};
		client.setQueryData(["applications"], [{ ...rows()[0], activity: [prior] }]);
		mocks.update.mockImplementationOnce(async () => {
			stages.a = { status: "interview", laneId: null, closedReason: null, stageEntryId: "morning" };
			return {
				id: "a",
				...stages.a,
				activity: [
					prior,
					{ id: "morning", type: "stage", stage: "interview", at: new Date("2026-11-01T08:00:00Z"), writeSequence: 2 },
				],
			};
		});
		await new MutationObserver(client, {
			mutationKey: [["applications", "update"], { type: "mutation" }],
			mutationFn: mocks.update,
		}).mutate({ id: "a", status: "interview" });
		await new Promise((resolve) => setTimeout(resolve, 0));
		result.current.move({ applications: [{ id: "a" }], lane: lane("offer"), description: "moved" });
		(await undoNotice("moved")).onClose?.();
		await waitFor(() => expect(order).toEqual(["bulk a -> offer"]));
		expect(stages.a?.status).toBe("offer");
		expect(mocks.bulkUpdate.mock.calls[0]?.[0].expectedStages[0].stageEntryId).toBe("morning");
	});

	it("still leaves a row changed elsewhere after a single move, and moves the untouched one", async () => {
		const { stages, order } = server();
		const { result } = setupBoth();
		result.current.actions.update.mutate({ id: "a", status: "interview" });
		result.current.actions.update.mutate({ id: "b", status: "interview" });
		await waitFor(() => expect(order).toEqual(["update a", "update b"]));
		// Another device moves A away and back; B only gets a note, which adds no stage change.
		stages.a = { status: "interview", laneId: null, closedReason: null, stageEntryId: "elsewhere" };
		result.current.move({ applications: [{ id: "a" }, { id: "b" }], lane: lane("offer"), description: "2 moved" });
		(await undoNotice("2 moved")).onClose?.();

		await waitFor(() => expect(order).toHaveLength(3));
		expect(stages.a.status).toBe("interview");
		expect(stages.b?.status).toBe("offer");
		await waitFor(() =>
			expect(lastToast().description).toBe("1 application changed in the meantime, so it keeps its newer stage"),
		);
	});

	it("puts back only this move's rows on Undo, leaving a later move and other rows as they are", async () => {
		server();
		const { client, result } = setupBoth();
		result.current.move({ applications: [{ id: "a" }, { id: "b" }], lane: lane("interview"), description: "2 moved" });
		const bulk = await undoNotice("2 moved");
		result.current.actions.update.mutate({ id: "a", status: "offer" });
		result.current.actions.update.mutate({ id: "c", status: "applied" });
		await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(2));

		bulk.actionProps?.onClick();

		expect(client.getQueryData<ApplicationSummary[]>(["applications"])?.map((row) => [row.id, row.status])).toEqual([
			["a", "offer"],
			["b", "applied"],
			["c", "applied"],
		]);
		expect(mocks.bulkUpdate).not.toHaveBeenCalled();
	});

	it("a later immediate move remains visible when an earlier bulk intent finishes preparing", async () => {
		const { stages, order } = server();
		const { result, client } = setupBoth();
		let release!: () => void;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const prepare = mocks.prepare.getMockImplementation();
		if (!prepare) throw new Error("Transport fixture missing");
		mocks.prepare.mockImplementationOnce(async (procedure, input) => {
			await held;
			return prepare(procedure, input);
		});
		result.current.move({ applications: [{ id: "a" }], lane: lane("interview"), description: "pending move" });
		await waitFor(() => expect(mocks.prepare).toHaveBeenCalledTimes(1));
		result.current.actions.update.mutate({ id: "a", status: "offer" });
		await waitFor(() => expect(order).toEqual(["update a"]));
		release();
		const notice = await undoNotice("pending move");
		expect(client.getQueryData<ApplicationSummary[]>(["applications"])?.[0]?.status).toBe("offer");
		notice.onClose?.();
		await waitFor(() => expect(order).toHaveLength(2));
		expect(stages.a?.status).toBe("offer");
	});

	it("a failed preparation releases the next queued move without acknowledging the failed move", async () => {
		const { stages, order } = server();
		const { result } = setupBoth();
		mocks.prepare.mockRejectedValueOnce(new Error("Preflight unavailable"));
		result.current.move({ applications: [{ id: "a" }], lane: lane("interview"), description: "failed move" });
		result.current.move({ applications: [{ id: "a" }], lane: lane("offer"), description: "next move" });
		const next = await undoNotice("next move");
		expect(mocks.toast.mock.calls.some(([call]) => call.description === "failed move")).toBe(false);
		next.onClose?.();
		await waitFor(() => expect(order).toEqual(["bulk a -> offer"]));
		expect(stages.a?.status).toBe("offer");
	});

	it("an account switch while waiting for a baseline cannot prepare the old move for the replacement account", async () => {
		const { order } = server();
		const { client, result } = setupBoth();
		const held = holdSingleWrites();
		result.current.actions.update.mutate({ id: "a", status: "interview" });
		await waitFor(() => expect(mocks.update).toHaveBeenCalled());
		result.current.move({ applications: [{ id: "a" }], lane: lane("offer"), description: "old account move" });
		setAccountScope("replacement");
		held.open();
		await waitFor(() => expect(order).toEqual(["update a"]));
		const row = rows()[0];
		if (!row) throw new Error("Application fixture missing");
		const next = stageBaselinesFor(client).begin(STAGE_SCOPE, new Map([["a", row]]));
		let settled = false;
		void next.baselines.get("a")?.then(() => {
			settled = true;
		});
		await waitFor(() => expect(settled).toBe(true));
		next.settle([]);
		expect(mocks.prepare).not.toHaveBeenCalled();
		expect(mocks.bulkUpdate).not.toHaveBeenCalled();
	});

	it("an account switch cancels a ready transport and releases its baseline chain", async () => {
		server();
		const { client, result } = setupBoth();
		result.current.move({ applications: [{ id: "a" }], lane: lane("offer"), description: "ready move" });
		const notice = await undoNotice("ready move");
		setAccountScope("replacement");
		notice.onClose?.();
		const row = rows()[0];
		if (!row) throw new Error("Application fixture missing");
		const next = stageBaselinesFor(client).begin(STAGE_SCOPE, new Map([["a", row]]));
		let settled = false;
		void next.baselines.get("a")?.then(() => {
			settled = true;
		});
		await waitFor(() => expect(settled).toBe(true));
		next.settle([]);
		expect(mocks.bulkUpdate).not.toHaveBeenCalled();
	});
});

describe("a single move waits on its Undo toast", () => {
	const savedAt = new Date(Date.now() - 10 * 86_400_000);
	const job = {
		id: "job",
		status: "saved",
		laneId: null,
		closedReason: null,
		appliedAt: savedAt,
		followUpAt: null,
		followUpNote: null,
		closesAt: null,
		activity: [{ id: "saved-entry", type: "stage", stage: "saved", at: savedAt }],
	} as unknown as ApplicationSummary;

	function setupJob() {
		mocks.toast.mockClear();
		mocks.update.mockReset();
		mocks.lanes.mockRejectedValue(new Error("offline"));
		mocks.bulkUpdate.mockReset().mockResolvedValue({ updated: 1, stages: [] });
		const view = setup();
		view.client.setQueryData(["applications"], [job]);
		view.client.setQueryData(["application", "job"], job);
		return view;
	}
	const listed = (client: QueryClient) => client.getQueryData<ApplicationSummary[]>(["applications"])?.[0];
	const detail = (client: QueryClient) => client.getQueryData<ApplicationSummary>(["application", "job"]);
	const nextStep = (row: ApplicationSummary) => describeNextStep(getNextStep(row), row, "en", "UTC").title;

	it("reads as saved while it waits: Applied, a stage change today and Applied today", async () => {
		const { client, result } = setupJob();
		expect(nextStep(job)).not.toBe("Applied today");
		result.current.moveTo(job, lane("applied"));
		await undoNotice("Moved to Applied");

		for (const row of [listed(client), detail(client)]) {
			if (!row) throw new Error("Cached row missing");
			expect(row.status).toBe("applied");
			expect(row.activity).toHaveLength(2);
			expect(row.activity[0]).toMatchObject({ type: "stage", stage: "applied", canonicalTransition: true });
			expect(Date.now() - new Date(row.activity[0]?.at ?? 0).getTime()).toBeLessThan(60_000);
			expect(row.appliedAt).toBe(row.activity[0]?.at);
			expect(nextStep(row)).toBe("Applied today");
		}
		expect(mocks.bulkUpdate).not.toHaveBeenCalled();
	});

	it("marks the waiting stage change as waiting, so the timeline offers no edit on it, and only that one", async () => {
		const { client, result } = setupJob();
		result.current.moveTo(job, lane("applied"));
		await undoNotice("Moved to Applied");
		for (const row of [listed(client), detail(client)])
			expect(row?.activity.map(isWaitingEntry)).toEqual([true, false]);
		expect(isWaitingEntry(job.activity[0] ?? { id: "" })).toBe(false);
	});

	it("Undo puts the job back at Saved with no stage change and its old applied date, and sends nothing", async () => {
		const { client, result } = setupJob();
		result.current.moveTo(job, lane("applied"));
		const notice = await undoNotice("Moved to Applied");
		notice.actionProps?.onClick();
		notice.onClose?.();

		expect(listed(client)).toEqual(job);
		expect(detail(client)).toEqual(job);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(mocks.bulkUpdate).not.toHaveBeenCalled();
		expect(mocks.update).not.toHaveBeenCalled();
	});

	it("shows the waiting move on details read from the server during the wait, until it's saved", async () => {
		const { client, result } = setupJob();
		client.removeQueries({ queryKey: ["application", "job"] });
		const read = (row: ApplicationSummary) =>
			client.fetchQuery({ queryKey: ["application", "job"], queryFn: async () => row });
		result.current.moveTo(job, lane("applied"));
		const notice = await undoNotice("Moved to Applied");

		// Opening a job's details loads them from the server, which still has it at Saved.
		await read(job);
		expect(detail(client)?.status).toBe("applied");
		expect(detail(client)?.activity.map((entry) => entry.type === "stage" && entry.stage)).toEqual([
			"applied",
			"saved",
		]);

		notice.onClose?.();
		await waitFor(() => expect(mocks.bulkUpdate).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 0));
		// Once saved, what the server sends is what shows.
		await read({ ...job, status: "interview" } as ApplicationSummary);
		expect(detail(client)?.status).toBe("interview");
	});

	it("Undo also takes the move off details read during the wait", async () => {
		const { client, result } = setupJob();
		client.removeQueries({ queryKey: ["application", "job"] });
		result.current.moveTo(job, lane("applied"));
		const notice = await undoNotice("Moved to Applied");
		await client.fetchQuery({ queryKey: ["application", "job"], queryFn: async () => job });
		notice.actionProps?.onClick();

		expect(detail(client)).toEqual(job);
	});

	it("moves on a page served over plain http, where the browser has no crypto.randomUUID", async () => {
		const { client, result } = setupJob();
		const secure = globalThis.crypto;
		vi.stubGlobal("crypto", { getRandomValues: secure.getRandomValues.bind(secure) });
		try {
			result.current.moveTo(job, lane("applied"));
			await undoNotice("Moved to Applied");
		} finally {
			vi.unstubAllGlobals();
		}
		expect(listed(client)?.status).toBe("applied");
	});

	it("is saved once when the toast closes", async () => {
		const { result } = setupJob();
		result.current.moveTo(job, lane("applied"));
		const notice = await undoNotice("Moved to Applied");
		notice.onClose?.();
		notice.onClose?.();

		await waitFor(() => expect(mocks.bulkUpdate).toHaveBeenCalledTimes(1));
		expect(mocks.bulkUpdate.mock.calls[0]?.[0]).toMatchObject({ ids: ["job"], status: "applied" });
	});

	it("is saved at once when Applications is left, and the job's workspace then reads it at Applied", async () => {
		const { client, result } = setupJob();
		const invalidate = vi.spyOn(client, "invalidateQueries");
		const page = renderHook(() => useSaveWaitingMovesOnLeave());
		result.current.moveTo(job, lane("applied"));
		const notice = await undoNotice("Moved to Applied");

		page.unmount();
		expect(mocks.bulkUpdate).toHaveBeenCalledTimes(1);
		expect(mocks.bulkUpdate.mock.calls[0]?.[0]).toMatchObject({ ids: ["job"], status: "applied" });
		expect(mocks.close).toHaveBeenCalled();
		// The workspace reads the job's detail: it shows Applied, then reloads it once the save is in.
		expect(detail(client)?.status).toBe("applied");
		await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["application"] }));

		notice.onClose?.();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(mocks.bulkUpdate).toHaveBeenCalledTimes(1);
	});

	it("leaving before the move is ready saves it as soon as it is", async () => {
		const { result } = setupJob();
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		const prepare = mocks.prepare.getMockImplementation();
		if (!prepare) throw new Error("Transport fixture missing");
		mocks.prepare.mockImplementationOnce(async (procedure, input) => {
			await held;
			return prepare(procedure, input);
		});
		result.current.moveTo(job, lane("applied"));
		await waitFor(() => expect(mocks.prepare).toHaveBeenCalledTimes(1));
		saveWaitingMoves();
		release();

		await waitFor(() => expect(mocks.bulkUpdate).toHaveBeenCalledTimes(1));
	});

	it("an action in Undo's place saves the move first, then runs", async () => {
		const { result } = setupJob();
		const onClick = vi.fn();
		result.current.moveTo(job, lane("interview"), undefined, {
			description: "Moved to Interview.",
			action: { children: "Schedule it", onClick },
		});
		await waitFor(() => expect(lastToast()?.description).toBe("Moved to Interview."));
		const toast = lastToast();
		expect(toast.actionProps?.children).toBe("Schedule it");
		expect(mocks.bulkUpdate).not.toHaveBeenCalled();

		toast.actionProps?.onClick();
		expect(mocks.bulkUpdate).toHaveBeenCalledTimes(1);
		expect(onClick).toHaveBeenCalledTimes(1);
		expect(mocks.bulkUpdate.mock.invocationCallOrder[0]).toBeLessThan(onClick.mock.invocationCallOrder[0] ?? 0);
		toast.onClose?.();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(mocks.bulkUpdate).toHaveBeenCalledTimes(1);
	});
});

describe("Offer and accepted-offer follow-ups (J2-06, J2-07)", () => {
	const open = [
		{ id: "won", status: "offer", laneId: null, closedReason: null, activity: [] },
		{ id: "x", status: "applied", laneId: null, closedReason: null, activity: [] },
		{ id: "y", status: "interview", laneId: null, closedReason: null, activity: [] },
		{ id: "done", status: "closed", laneId: null, closedReason: "withdrew", activity: [] },
	] as unknown as ApplicationSummary[];

	it("offers to add the offer's terms when a move lands on Offer", async () => {
		mocks.lanes.mockRejectedValue(new Error("offline"));
		mocks.update.mockResolvedValue(undefined);
		mocks.toast.mockClear();
		const { result } = setup();
		result.current.moveTo({ id: "x" }, lane("offer"));

		await waitFor(() => expect(lastToast()?.description).toBe("Moved to Offer"));
		lastToast().actionProps?.onClick();
		expect(mocks.navigate).toHaveBeenCalledWith(
			expect.objectContaining({ params: { applicationId: "x", tab: "messages" }, search: { offer: "new" } }),
		);
	});

	it("after accepting, asks before closing the other open applications, and closes only those", async () => {
		mocks.lanes.mockRejectedValue(new Error("offline"));
		mocks.update.mockResolvedValue(undefined);
		mocks.bulkUpdate.mockReset().mockResolvedValue({ updated: 2 });
		mocks.toast.mockClear();
		const { client, result } = setup();
		client.setQueryData(["applications"], open);
		result.current.close({ id: "won" }, "accepted");

		await waitFor(() => expect(lastToast()?.description).toMatch(/Close your 2 other open applications/));
		expect(lastToast().timeout).toBe(0);
		expect(mocks.bulkUpdate).not.toHaveBeenCalled();

		lastToast().actionProps?.onClick();
		await waitFor(() => expect(lastToast().actionProps?.children).toBe("Undo"));
		lastToast().onClose?.();
		await waitFor(() =>
			expect(mocks.bulkUpdate).toHaveBeenCalledWith({
				ids: ["x", "y"],
				status: "closed",
				closedReason: "accepted-other",
				expectedStages: [
					{ id: "x", status: "applied", laneId: null, closedReason: null, stageEntryId: null },
					{ id: "y", status: "interview", laneId: null, closedReason: null, stageEntryId: null },
				],
			}),
		);
	});
});

it("moves applications to Trash at once and Undo restores exactly those, by their Trash timestamps", async () => {
	mocks.toast.mockClear();
	mocks.bulkTrash.mockResolvedValue({ deleted: 2 });
	const trashedAt = new Date("2026-11-07T09:00:00Z");
	mocks.listTrash.mockResolvedValue({
		total: 3,
		items: [
			{ id: "a", trashedAt },
			{ id: "other", trashedAt },
			{ id: "b", trashedAt },
		],
	});
	mocks.restore.mockResolvedValue(undefined);
	const client = new QueryClient();
	const { result } = renderHook(() => useTrashWithUndo(), {
		wrapper: ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		),
	});

	await result.current([{ id: "a" }, { id: "b" }]);

	expect(mocks.bulkTrash).toHaveBeenCalledExactlyOnceWith({ ids: ["a", "b"] });
	const notice = mocks.toast.mock.calls.at(-1)?.[0];
	expect(notice.description).toBe("2 applications moved to Trash");
	expect(notice.actionProps.children).toBe("Undo");
	notice.actionProps.onClick();
	await waitFor(() => expect(mocks.restore).toHaveBeenCalledTimes(2));
	expect(mocks.restore.mock.calls.map(([input]) => input)).toEqual([
		{ id: "a", trashedAt },
		{ id: "b", trashedAt },
	]);
});
