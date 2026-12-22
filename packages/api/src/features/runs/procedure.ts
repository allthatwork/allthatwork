import type { DbOrTx } from "@reactive-resume/db/client";
import type { ModelOverrides, RunPause, RunStepStatus, RunUsage } from "@reactive-resume/schema/runs";

export type LockRun = (tx: DbOrTx, userId: string) => Promise<() => Promise<void>>;

/** What a step function gets: the outputs of the steps it reads, and the input given when its pause was resumed. */
export type StepContext = {
	/** Internal worker capability. Locks owner then run in the caller's transaction and returns a check for after lock waits. */
	lockRun?: LockRun;
	/** `input` is what the run was started with, the same for every step; null when it was started with nothing. */
	run: {
		id: string;
		userId: string;
		applicationId: string | null;
		input?: unknown;
		/** The models the user switched this run to; null or absent while it uses the ones it started with. */
		modelOverrides?: ModelOverrides | null;
	};
	/** The saved output of each step named in `reads`, by key. */
	inputs: Record<string, unknown>;
	/** What the user gave on resume after this step paused for input; null otherwise. */
	input: unknown;
	/** Aborted when the worker loses the run (canceled or taken over) or the server shuts down. */
	signal: AbortSignal;
};

/** A provider-limit pause can carry what the step knows about the limit (`detail`), saved with the pause as it is. */
type StepPause = { kind: "needs-input"; needs: string } | { kind: "provider-limit"; until: Date; detail?: unknown };
export type StepResult = { output: unknown; model?: string | null; usage?: RunUsage | null } | { pause: StepPause };

export type ProcedureStep = {
	key: string;
	/** Keys of earlier steps whose output this step reads. */
	reads?: readonly string[];
	/** Steps that share a group run side by side within one claim. A group's steps sit next to each other. */
	group?: string;
	run: (context: StepContext) => Promise<StepResult>;
};

export type Procedure = {
	name: string;
	steps: readonly ProcedureStep[];
	/** User-facing reason to save for a thrown step or output write. Retry decisions use the original error. */
	stepError?: (error: unknown) => string;
	/** Under the owner and run locks, check saved results against live rows. A reason fails the run in this transaction. */
	completionError?: (
		tx: DbOrTx,
		run: StepContext["run"],
		outputs: ReadonlyMap<string, unknown>,
	) => Promise<string | null>;
	/** Publish under the claim in the release transaction. Return any event to send only after commit. */
	onEnd?: (
		tx: DbOrTx,
		run: StepContext["run"] & { applicationId: string; attempts: number },
		end: { status: "completed" | "failed"; error: string | null; outputs: ReadonlyMap<string, unknown> },
	) => Promise<void | (() => Promise<void>)>;
	/** How many of a group's steps must be done for the run to go on; all of them when a group isn't listed. */
	groups?: Readonly<Record<string, { needed: number }>>;
};

/** Ends a step by pausing the run until the user gives what it names. */
export const needsInput = (needs: string): { pause: StepPause } => ({ pause: { kind: "needs-input", needs } });
/** Ends a step by pausing the run until a provider's limit resets; the run goes on by itself after `until`. */
export const providerLimit = (until: Date): StepResult => ({ pause: { kind: "provider-limit", until } });

/**
 * Thrown by a step to fail the run at once with its message: the step isn't tried again, finished steps stay, and
 * `retryRun` starts the step again. For an outcome another try can't change, such as a refusal.
 */
export class StepFailed extends Error {}

export const OVERRIDES_UNREADABLE = "The models chosen for this run can't be read. Start the build over.";

export const isPause = (result: StepResult): result is { pause: StepPause } => "pause" in result;

export const toRunPause = (pause: StepPause, step: string): RunPause =>
	pause.kind === "needs-input"
		? { kind: "needs-input", needs: pause.needs, step }
		: {
				kind: "provider-limit",
				until: pause.until.toISOString(),
				step,
				...(pause.detail === undefined ? {} : { detail: pause.detail }),
			};

/** Checks a procedure's shape once, when it's defined: unique keys, reads of earlier steps only, groups together. */
export function defineProcedure(procedure: Procedure): Procedure {
	const seen = new Map<string, number>();
	const closedGroups = new Set<string>();
	procedure.steps.forEach((step, index) => {
		if (seen.has(step.key)) throw new Error(`Procedure ${procedure.name}: step ${step.key} appears twice.`);
		for (const read of step.reads ?? []) {
			const at = seen.get(read);
			if (at === undefined)
				throw new Error(`Procedure ${procedure.name}: ${step.key} reads ${read}, not an earlier step.`);
			if (step.group && procedure.steps[at]?.group === step.group)
				throw new Error(`Procedure ${procedure.name}: ${step.key} reads ${read} from its own group.`);
		}
		const previous = procedure.steps[index - 1]?.group;
		if (previous && previous !== step.group) closedGroups.add(previous);
		if (step.group && closedGroups.has(step.group))
			throw new Error(`Procedure ${procedure.name}: group ${step.group} is split.`);
		seen.set(step.key, index);
	});
	for (const [group, { needed }] of Object.entries(procedure.groups ?? {})) {
		const size = procedure.steps.filter((step) => step.group === group).length;
		if (!Number.isInteger(needed) || needed < 1 || needed > size)
			throw new Error(`Procedure ${procedure.name}: group ${group} needs ${needed} of ${size} steps.`);
	}
	return procedure;
}

type StepState = { key: string; status: RunStepStatus };
export type NextWork =
	| { kind: "work"; keys: string[] }
	| { kind: "complete" }
	/** The keys are the waiting steps the run is paused on. */
	| { kind: "waiting"; keys: string[] }
	/** The keys are the failed steps a retry starts again. */
	| { kind: "failed"; keys: string[] };

/** The procedure's steps cut into what one claim works: a single step, or a whole group. */
function units(procedure: Procedure) {
	const result: { group: string | null; keys: string[] }[] = [];
	for (const step of procedure.steps) {
		const last = result.at(-1);
		if (step.group && last?.group === step.group) last.keys.push(step.key);
		else result.push({ group: step.group ?? null, keys: [step.key] });
	}
	return result;
}

/**
 * What the run does next: the first step or group that isn't finished. A step that is pending, running (its worker
 * died) or stale is worked again, unless it's `waiting` on a pause; a failed step has used up its tries. A group goes
 * on once it has nothing left to try and at least `needed` of its steps are done, even while a sibling still waits
 * (that sibling runs later if its pause ends first). With fewer done, the run waits on its paused steps, or fails.
 */
export function nextWork(
	procedure: Procedure,
	steps: readonly StepState[],
	waiting: ReadonlySet<string> = new Set(),
): NextWork {
	const status = new Map(steps.map((step) => [step.key, step.status]));
	for (const unit of units(procedure)) {
		const unfinished = unit.keys.filter((key) => !["done", "failed"].includes(status.get(key) ?? "pending"));
		const open = unfinished.filter((key) => !waiting.has(key));
		if (open.length) return { kind: "work", keys: open };
		const done = unit.keys.filter((key) => status.get(key) === "done").length;
		const needed = unit.group ? (procedure.groups?.[unit.group]?.needed ?? unit.keys.length) : 1;
		if (done >= needed) continue;
		if (unfinished.length) return { kind: "waiting", keys: unfinished };
		return { kind: "failed", keys: unit.keys.filter((key) => status.get(key) === "failed") };
	}
	return { kind: "complete" };
}

/**
 * The value as Postgres `jsonb` keeps it: undefined dropped, dates as strings, object keys in any order. NUL characters
 * are dropped from strings, since `jsonb` refuses them and text from a PDF or a web page can hold one.
 */
export const toJson = (value: unknown): unknown =>
	value === undefined
		? null
		: JSON.parse(
				JSON.stringify(value, (_key, entry: unknown) =>
					typeof entry === "string" ? entry.replaceAll("\u0000", "") : entry,
				),
			);

const canonical = (value: unknown): unknown =>
	Array.isArray(value)
		? value.map(canonical)
		: value && typeof value === "object"
			? Object.fromEntries(
					Object.entries(value)
						.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
						.map(([key, entry]) => [key, canonical(entry)]),
				)
			: value;

export const sameOutput = (a: unknown, b: unknown) =>
	JSON.stringify(canonical(toJson(a))) === JSON.stringify(canonical(toJson(b)));

/**
 * The one rule for which saved outputs are handed on: an output counts only while its step is done. A step that isn't
 * done hands on nothing, even with an earlier output still saved. The inputs a step is given, what `getRun` shows and
 * what a group that went on with fewer than all its steps passes on all read outputs from here.
 */
export function currentOutputs(steps: readonly (StepState & { output: unknown })[]) {
	return new Map(steps.filter((step) => step.status === "done").map((step) => [step.key, step.output]));
}

/** The outputs a step is given: the current output of each step it reads, or null where there is none. */
export const inputsFrom = (step: Pick<ProcedureStep, "reads">, current: ReadonlyMap<string, unknown>) =>
	Object.fromEntries((step.reads ?? []).map((read) => [read, current.has(read) ? current.get(read) : null]));

/** What `stepsToReset` needs to know of a step. */
type ResetState = StepState & { startedAt: Date | null };

/**
 * A step has started once a worker began it: its start time is set when it starts, and a reset, which clears that
 * time, leaves it `stale`. Anything a step can keep (an output, an error, tries, a pause, a resume input) comes after.
 */
export const hasStarted = (step: ResetState) => step.status !== "pending" || step.startedAt !== null;

/**
 * The steps to add to a run saved before the procedure had them, so an update doesn't end the runs in flight: none when
 * it has them all. Null when it can't go on with this procedure: its steps are other ones or in another order, or a
 * step it lacks belongs before or among those that have started.
 */
export function missingSteps(procedure: Procedure, steps: readonly ResetState[]): string[] | null {
	const keys = procedure.steps.map((step) => step.key);
	const saved = steps.map((step) => step.key);
	const missing = keys.filter((key) => !saved.includes(key));
	const known = keys.filter((key) => saved.includes(key));
	if (known.length !== saved.length || known.some((key, index) => key !== saved[index])) return null;
	const started = new Set(steps.filter(hasStarted).map((step) => step.key));
	const last = keys.findLastIndex((key) => started.has(key));
	return missing.every((key) => keys.indexOf(key) > last) ? missing : null;
}

/**
 * The steps to reset when `key` is done with an output that differs from the saved one: every step after it in the
 * procedure's order that has started, whether or not it reads `key`. Steps in `key`'s own group are left alone (they
 * can't read it and may be working beside it). Coarse on purpose: no step after a change keeps anything from before
 * it, whatever state it is in. A step done again with the same output resets nothing.
 */
export function stepsToReset(procedure: Procedure, steps: readonly ResetState[], key: string): string[] {
	const at = procedure.steps.findIndex((step) => step.key === key);
	const group = procedure.steps[at]?.group;
	const started = new Set(steps.filter(hasStarted).map((step) => step.key));
	return procedure.steps
		.slice(at + 1)
		.filter((step) => !(group && step.group === group) && started.has(step.key))
		.map((step) => step.key);
}

/** The step's pause while it still holds: a "needs input" pause until it's resumed, a provider limit until its time. */
export const waitingPause = (step: { pauseReason: RunPause | null }, now: Date): RunPause | null =>
	step.pauseReason && (step.pauseReason.kind === "needs-input" || new Date(step.pauseReason.until) > now)
		? step.pauseReason
		: null;

const soonest = (pauses: readonly RunPause[]) =>
	pauses.reduce<Extract<RunPause, { kind: "provider-limit" }> | undefined>(
		(best, pause) => (pause.kind === "provider-limit" && (!best || pause.until < best.until) ? pause : best),
		undefined,
	);

/**
 * The paused run's reason and wake time. `blocking` are the pauses the run waits on now (its current step or group);
 * the reason shown is the first that needs input, since only the user can end it, else the limit that ends soonest.
 * `waiting` are every pause still holding anywhere in the run; the run wakes at the soonest provider limit among them,
 * the first moment any of its steps can do something, even while another still waits for input. No limit: it waits
 * for the user.
 */
export function runPauseOf(
	blocking: readonly RunPause[],
	waiting: readonly RunPause[] = blocking,
): { pauseReason: RunPause; runAfter: Date | null } | null {
	const shown = blocking.find((pause) => pause.kind === "needs-input") ?? soonest(blocking);
	if (!shown) return null;
	const wake = soonest(waiting);
	return { pauseReason: shown, runAfter: wake ? new Date(wake.until) : null };
}
