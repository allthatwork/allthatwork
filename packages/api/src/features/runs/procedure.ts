import type { RunPause, RunStepStatus, RunUsage } from "@reactive-resume/schema/runs";

/** What a step function gets: the outputs of the steps it reads, and the input given when its pause was resumed. */
export type StepContext = {
	run: { id: string; userId: string; applicationId: string | null };
	/** The saved output of each step named in `reads`, by key. */
	inputs: Record<string, unknown>;
	/** What the user gave on resume after this step paused for input; null otherwise. */
	input: unknown;
	/** Aborted when the worker loses the run (canceled or taken over) or the server shuts down. */
	signal: AbortSignal;
};

type StepPause = { kind: "needs-input"; needs: string } | { kind: "provider-limit"; until: Date };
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
	/** How many of a group's steps must be done for the run to go on; all of them when a group isn't listed. */
	groups?: Readonly<Record<string, { needed: number }>>;
};

/** Ends a step by pausing the run until the user gives what it names. */
export const needsInput = (needs: string): StepResult => ({ pause: { kind: "needs-input", needs } });
/** Ends a step by pausing the run until a provider's limit resets; the run goes on by itself after `until`. */
export const providerLimit = (until: Date): StepResult => ({ pause: { kind: "provider-limit", until } });

export const isPause = (result: StepResult): result is { pause: StepPause } => "pause" in result;

export const toRunPause = (pause: StepPause, step: string): RunPause =>
	pause.kind === "needs-input"
		? { kind: "needs-input", needs: pause.needs, step }
		: { kind: "provider-limit", until: pause.until.toISOString(), step };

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

/** The value as Postgres `jsonb` keeps it: undefined dropped, dates as strings, object keys in any order. */
export const toJson = (value: unknown): unknown => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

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

/** What `staleAfter` needs to know of a reader: whether anything about it came from an earlier input. */
type ReaderState = StepState & { attempts: number; pauseReason: RunPause | null };

/**
 * The readers to reset when `key` is done again with an output that differs from the saved one. A reader never keeps
 * a result, a failure or a pause that came from the old output: every reader that has any of them (done, failed,
 * stale, running when its worker died, paused, or pending after tries) is marked stale with fresh tries, no error and
 * no pause. Only a reader that never started is left as it is: it reads the new output when it starts. Readers can't
 * be working while `key` is (a step reads only earlier steps, outside its own group, and a claim works one step or
 * group). Steps further down are reset only if their own output changes when they run again.
 */
export function staleAfter(
	procedure: Procedure,
	steps: readonly ReaderState[],
	key: string,
	saved: unknown,
	output: unknown,
): string[] {
	if (sameOutput(saved, output)) return [];
	const touched = new Set(
		steps
			.filter((step) => !(step.status === "pending" && step.attempts === 0 && !step.pauseReason))
			.map((step) => step.key),
	);
	return procedure.steps.filter((step) => step.reads?.includes(key) && touched.has(step.key)).map((step) => step.key);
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
