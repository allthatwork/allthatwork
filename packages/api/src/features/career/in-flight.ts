type Run<T> = { promise: Promise<T>; controller: AbortController; callers: number };

const running = new Map<string, Run<unknown>>();

export function joinInFlight<T>(
	key: string,
	signal: AbortSignal | undefined,
	work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	let run = running.get(key) as Run<T> | undefined;
	if (!run) {
		const controller = new AbortController();
		const promise = Promise.resolve()
			.then(() => work(controller.signal))
			.finally(() => {
				if (running.get(key) === created) running.delete(key);
			});
		const created: Run<T> = { promise, controller, callers: 0 };
		running.set(key, created);
		run = created;
	}
	const current = run;
	current.callers++;
	if (!signal) return current.promise;

	return new Promise<T>((resolve, reject) => {
		const leave = () => {
			current.callers--;
			if (current.callers === 0) {
				if (running.get(key) === current) running.delete(key);
				current.controller.abort(signal.reason);
			}
			reject(signal.reason);
		};
		if (signal.aborted) return leave();
		signal.addEventListener("abort", leave, { once: true });
		current.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", leave));
	});
}
