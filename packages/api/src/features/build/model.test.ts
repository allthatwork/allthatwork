import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ORPCError } from "@orpc/client";
import { APICallError, RetryError, UnsupportedFunctionalityError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { aiLimitsSchema } from "@reactive-resume/schema/career";

/** What each made-up connection's model does on its next call, by connection id. */
const behave = vi.hoisted(() => new Map<string, (options: unknown) => unknown>());
const calls = vi.hoisted(() => [] as string[]);
const usages = vi.hoisted(() => [] as unknown[]);

vi.mock("../ai-providers/service", () => ({
	aiProvidersService: {
		getRunnableById: vi.fn(async ({ id }: { id: string }) => ({
			id,
			label: `Connection ${id}`,
			provider: "openai",
			model: `model-${id}`,
			fastModel: `model-${id}-fast`,
			apiKey: "test-key",
			baseURL: "",
			reasoning: null,
			contextTokens: null,
		})),
	},
}));
vi.mock("../career/service", () => ({
	careerService: {
		aiLimits: vi.fn(async () => aiLimitsSchema.parse({ buildCallTimeoutSeconds: 30, buildOutputTokens: 9_000 })),
	},
}));
// No test calls a provider: every connection is a mock model that does what the test set for it.
vi.mock("../ai/service", () => ({
	getModel: vi.fn((input: { model: string; usage: unknown }) => {
		usages.push(input.usage);
		const id = input.model.replace("model-", "");
		return new MockLanguageModelV4({
			modelId: input.model,
			doGenerate: async (options) => {
				calls.push(id);
				const next = behave.get(id);
				if (!next) throw new Error(`No behaviour for ${id}`);
				return next(options) as never;
			},
		});
	}),
}));

const { aiProvidersService } = await import("../ai-providers/service");
const getRunnableById = vi.mocked(aiProvidersService.getRunnableById);
const { StepFailed } = await import("../runs/procedure");
const { CONNECTION_UNAVAILABLE } = await import("./errors");
const { callJson, callModel, callWriter, limitedUntil, ProviderLimited } = await import("./model");

const answer = (text: string, modelId?: string) => () => ({
	content: [{ type: "text", text }],
	finishReason: { unified: "stop", raw: "stop" },
	usage: {
		inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
		outputTokens: { total: 5, text: 5, reasoning: 0 },
	},
	warnings: [],
	...(modelId ? { response: { modelId } } : {}),
});
const failing =
	(statusCode: number, headers: Record<string, string> = {}) =>
	() => {
		throw new APICallError({
			message: `Status ${statusCode}`,
			url: "https://provider.example.test/v1/chat",
			requestBodyValues: {},
			statusCode,
			responseHeaders: headers,
		});
	};

const connection = (id: string) => ({ id, label: `Connection ${id}`, model: `model-${id}` });
const lineup = { writer: connection("w"), fallbacks: [connection("f1"), connection("f2")] };
const call = (overrides: Partial<Parameters<typeof callWriter>[0]> = {}) =>
	callWriter({
		userId: "user-1",
		system: "Write the draft.",
		content: [{ type: "text", text: "The posting." }],
		signal: new AbortController().signal,
		lineup,
		...overrides,
	});

beforeEach(() => {
	behave.clear();
	calls.length = 0;
	usages.length = 0;
});

describe("callWriter", () => {
	it("moves to the first fallback when the writer answers 429, and writtenBy names both", async () => {
		behave.set("w", failing(429, { "retry-after": "60" }));
		behave.set("f1", answer("Draft from the fallback."));
		const reply = await call();
		if ("pause" in reply) throw new Error("Expected a reply");
		expect(reply.text).toBe("Draft from the fallback.");
		expect(calls).toEqual(["w", "f1"]);
		expect(reply.writtenBy.connection).toEqual(connection("f1"));
		expect(reply.writtenBy.fellBackFrom).toEqual([
			{ connection: connection("w"), reason: "provider-limit", until: expect.any(String) },
		]);
	});

	describe("with a writer the user chose for the run", () => {
		// As `runWriters` lists them: the chosen one, then the lineup's writer and its fallbacks.
		const switched = { writer: connection("c"), fallbacks: [connection("w"), connection("f1")], chosen: true };
		const gone = (code: "NOT_FOUND" | "BAD_REQUEST") => {
			getRunnableById.mockImplementationOnce(async () => {
				throw new ORPCError(code, { message: "A made-up refusal." });
			});
		};

		it("asks it first, and goes on to the lineup's writer only at a provider limit", async () => {
			behave.set("c", answer("Draft."));
			const reply = await call({ lineup: switched });
			if ("pause" in reply) throw new Error("Expected a reply");
			expect(reply.writtenBy).toMatchObject({ connection: connection("c"), fellBackFrom: [] });
			expect(calls).toEqual(["c"]);

			behave.set("c", failing(429, { "retry-after": "60" }));
			behave.set("w", answer("Draft."));
			const second = await call({ lineup: switched });
			if ("pause" in second) throw new Error("Expected a reply");
			expect(second.writtenBy).toMatchObject({
				connection: connection("w"),
				fellBackFrom: [{ connection: connection("c"), reason: "provider-limit" }],
			});

			behave.set("c", failing(401));
			await expect(call({ lineup: switched })).rejects.toMatchObject({ statusCode: 401 });
			expect(calls).toEqual(["c", "c", "w", "c"]);
		});

		it.each(["NOT_FOUND", "BAD_REQUEST"] as const)(
			"fails with what to do when its connection is gone (%s), and never goes back to the old one",
			async (code) => {
				gone(code);
				behave.set("w", answer("Never used."));
				await expect(call({ lineup: switched })).rejects.toEqual(new StepFailed(CONNECTION_UNAVAILABLE));
				expect(calls).toEqual([]);
			},
		);

		it("passes over an old writer that is gone when the chosen one is at its limit, and waits when no one else is left", async () => {
			const refuseOld = () =>
				getRunnableById
					.mockImplementationOnce(getRunnableById.getMockImplementation() as never)
					.mockImplementationOnce(async () => {
						throw new ORPCError("NOT_FOUND");
					});
			behave.set("c", failing(429, { "retry-after": "60" }));
			behave.set("f1", answer("Draft."));
			refuseOld();
			const reply = await call({ lineup: switched });
			if ("pause" in reply) throw new Error("Expected a reply");
			expect(reply.writtenBy).toMatchObject({
				connection: connection("f1"),
				fellBackFrom: [{ connection: connection("c") }],
			});
			expect(calls).toEqual(["c", "f1"]);

			refuseOld();
			expect(await call({ lineup: { ...switched, fallbacks: [connection("w")] } })).toMatchObject({
				pause: { kind: "provider-limit", detail: { limited: [{ connection: connection("c") }] } },
			});
		});

		it("keeps the error of a run without a switch, and of any other failure, as it was", async () => {
			gone("NOT_FOUND");
			await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND", message: "A made-up refusal." });
			getRunnableById.mockImplementationOnce(async () => {
				throw new Error("The database is away.");
			});
			await expect(call({ lineup: switched })).rejects.toThrow("The database is away.");
		});
	});

	it("treats a 402 as a limit too", async () => {
		behave.set("w", failing(402));
		behave.set("f1", answer("Draft."));
		const reply = await call();
		expect("pause" in reply).toBe(false);
		expect(calls).toEqual(["w", "f1"]);
	});

	describe("when this month's AI budget on the server's connection is used up", () => {
		const resetAt = "2027-01-01T00:00:00.000Z";
		const outOfBudget = () => {
			throw new ORPCError("AI_BUDGET_REACHED", { status: 429, data: { resetAt } });
		};

		it("pauses until next month, asking once", async () => {
			behave.set("w", outOfBudget);
			expect(await call({ lineup: { writer: connection("w"), fallbacks: [] } })).toMatchObject({
				pause: {
					kind: "provider-limit",
					until: new Date(resetAt),
					detail: { limited: [{ connection: connection("w"), until: resetAt }] },
				},
			});
			expect(calls).toEqual(["w"]);
		});

		it("goes on with a fallback, as at any other limit", async () => {
			behave.set("w", outOfBudget);
			behave.set("f1", answer("Draft."));
			expect("pause" in (await call())).toBe(false);
			expect(calls).toEqual(["w", "f1"]);
		});
	});

	it("retries a 500 once on the same model and fails without a fallback", async () => {
		behave.set("w", failing(500));
		behave.set("f1", answer("Never used."));
		await expect(call()).rejects.toMatchObject({ statusCode: 500 });
		expect(calls).toEqual(["w", "w"]);
	});

	it("answers from the same writer when the retry after a transient failure works", async () => {
		let first = true;
		behave.set("w", () => {
			if (!first) return answer("Second try.")();
			first = false;
			return failing(503)();
		});
		const reply = await call();
		if ("pause" in reply) throw new Error("Expected a reply");
		expect(reply.text).toBe("Second try.");
		expect(reply.writtenBy).toMatchObject({ connection: connection("w"), fellBackFrom: [] });
		expect(calls).toEqual(["w", "w"]);
	});

	it("doesn't retry or fall back on a failure another try can't fix", async () => {
		behave.set("w", failing(401));
		await expect(call()).rejects.toMatchObject({ statusCode: 401 });
		expect(calls).toEqual(["w"]);
	});

	it("doesn't retry once the run is stopped", async () => {
		const stop = new AbortController();
		behave.set("w", () => {
			stop.abort();
			return failing(500)();
		});
		await expect(call({ signal: stop.signal })).rejects.toBeDefined();
		expect(calls).toEqual(["w"]);
	});

	it("pauses until the soonest Retry-After when every writer is at its limit, trying each once", async () => {
		const before = Date.now();
		behave.set("w", failing(429, { "retry-after": "600" }));
		behave.set("f1", failing(429, { "retry-after": "120" }));
		behave.set("f2", failing(429, { "retry-after": "900" }));
		const reply = await call();
		if (!("pause" in reply)) throw new Error("Expected a pause");
		expect(reply.pause.kind).toBe("provider-limit");
		const until = reply.pause.kind === "provider-limit" ? reply.pause.until.getTime() : 0;
		expect(until).toBeGreaterThanOrEqual(before + 120_000);
		expect(until).toBeLessThan(before + 600_000);
		expect(calls).toEqual(["w", "f1", "f2"]);
		// The pause names every writer it tried and why, as writtenBy would have.
		expect(reply.pause.kind === "provider-limit" && reply.pause.detail).toEqual({
			limited: ["w", "f1", "f2"].map((id) => ({
				connection: connection(id),
				reason: "provider-limit",
				until: expect.any(String),
			})),
		});
	});

	it("records every try under the kind it was given, and under the resume build without one", async () => {
		behave.set("w", failing(429));
		behave.set("f1", answer("Draft."));
		await call({ kind: { action: "interview-review" } });
		await call();
		expect(usages.map((usage) => (usage as { action: string }).action)).toEqual([
			"interview-review",
			"interview-review",
			"resume-build",
			"resume-build",
		]);
	});

	it("pauses in One model mode, where there are no fallbacks", async () => {
		behave.set("w", failing(429));
		const reply = await call({ lineup: { writer: connection("w"), fallbacks: [] } });
		expect("pause" in reply).toBe(true);
		expect(calls).toEqual(["w"]);
	});
});

describe("callModel", () => {
	it("records the call as a resume build and names the model the response gives", async () => {
		behave.set("w", answer("Text.", "model-w-2026-12"));
		const reply = await callModel({
			userId: "user-1",
			connectionId: "w",
			system: "System.",
			content: [{ type: "text", text: "Hello." }],
			signal: new AbortController().signal,
		});
		expect(usages).toEqual([expect.objectContaining({ action: "resume-build", providerId: "w", userId: "user-1" })]);
		expect(reply).toEqual({
			text: "Text.",
			usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
			connection: connection("w"),
			answeredModel: "model-w-2026-12",
			// The request's own operation id, which a resume written from the reply records as its source.
			operationId: (usages[0] as { operationId: string }).operationId,
		});
	});

	describe("its kind", () => {
		const request = (kind?: Parameters<typeof callModel>[0]["kind"], signal = new AbortController().signal) =>
			callModel({ userId: "user-1", connectionId: "w", content: [{ type: "text", text: "Hello." }], signal, kind });
		const outputLimit = async (kind?: Parameters<typeof callModel>[0]["kind"]) => {
			let limit: unknown;
			const seen = (options: unknown) => {
				limit = (options as { maxOutputTokens?: number }).maxOutputTokens;
				return answer("Text.")();
			};
			behave.set("w", seen);
			behave.set("w-fast", seen);
			return { reply: await request(kind), limit };
		};

		it("is the resume build when left out: its action, the connection's own model and the build's limits", async () => {
			const { reply, limit } = await outputLimit();
			expect(calls).toEqual(["w"]);
			expect(limit).toBe(9_000);
			expect(reply.connection.model).toBe("model-w");
			expect(usages).toEqual([expect.objectContaining({ action: "resume-build" })]);
			// An action alone changes nothing else.
			const named = await outputLimit({ action: "interview-review" });
			expect(named).toMatchObject({ limit: 9_000, reply: { connection: { model: "model-w" } } });
			expect(usages.at(-1)).toMatchObject({ action: "interview-review" });
			await outputLimit({ action: "answer" });
			expect(usages.at(-1)).toMatchObject({ action: "answer" });
		});

		it("uses the task's model and the output limit it is given", async () => {
			const { reply, limit } = await outputLimit({ action: "interview-review", task: "fast", maxOutputTokens: 500 });
			expect(calls).toEqual(["w-fast"]);
			expect(limit).toBe(500);
			expect(reply).toMatchObject({ connection: { id: "w", model: "model-w-fast" }, answeredModel: "model-w-fast" });
		});

		it("sends no output limit when it is given none, as the AI limits have it by default", async () => {
			expect((await outputLimit({ action: "role-search", maxOutputTokens: null })).limit).toBeUndefined();
		});

		it("stops at the time limit it is given, and at the build's when left out", async () => {
			const timeout = vi.spyOn(AbortSignal, "timeout");
			behave.set("w", answer("Text."));
			await request();
			await request({ action: "interview-review", timeoutSeconds: 7 });
			expect(timeout.mock.calls).toEqual([[30_000], [7_000]]);
			timeout.mockRestore();
			behave.set(
				"w",
				(options) =>
					new Promise((_, reject) => {
						const { abortSignal } = options as { abortSignal: AbortSignal };
						abortSignal.addEventListener("abort", () => reject(abortSignal.reason));
					}),
			);
			await expect(request({ action: "interview-review", timeoutSeconds: 0.01 })).rejects.toThrow(
				/within the 0.01-second/,
			);
		});
	});

	it("sends the system text and the user's text and image parts", async () => {
		let prompt: unknown;
		behave.set("w", (options) => {
			prompt = (options as { prompt: unknown }).prompt;
			return answer("Seen.")();
		});
		await callModel({
			userId: "user-1",
			connectionId: "w",
			system: "Review the page.",
			content: [
				{ type: "text", text: "Page one:" },
				{ type: "file", data: new Uint8Array([1, 2, 3]), mediaType: "image/png" },
			],
			signal: new AbortController().signal,
		});
		expect(JSON.stringify(prompt)).toContain("Review the page.");
		expect(prompt).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					role: "user",
					content: [
						expect.objectContaining({ type: "text", text: "Page one:" }),
						expect.objectContaining({ type: "file", mediaType: "image/png" }),
					],
				}),
			]),
		);
	});

	describe("with page images", () => {
		const images = [
			{ type: "text" as const, text: "With images." },
			{ type: "file" as const, data: new Uint8Array([1]), mediaType: "image/png" },
			{ type: "file" as const, data: new Uint8Array([2]), mediaType: "image/png" },
		];
		const request = (signal = new AbortController().signal, kind?: Parameters<typeof callModel>[0]["kind"]) =>
			callModel({
				userId: "user-1",
				connectionId: "w",
				content: images,
				withoutImages: [{ type: "text", text: "Text only." }],
				signal,
				kind,
			});
		/** Fails every call that carries an image with `failure` and answers the others; the parts of each call. */
		const refusing = (failure: () => unknown, then: () => unknown = answer("Read.")) => {
			const sent: string[][] = [];
			behave.set("w", (options) => {
				const [{ content }] = (options as { prompt: [{ content: { type: string; text?: string }[] }] }).prompt;
				sent.push(content.map((part) => part.text ?? part.type));
				return content.some((part) => part.type === "file") ? failure() : then();
			});
			return sent;
		};

		it("answers from the call that carried them, in one call, and says so", async () => {
			const sent = refusing(answer("Seen."));
			expect(await request()).toMatchObject({ text: "Seen.", seenImages: true });
			expect(sent).toEqual([["With images.", "file", "file"]]);
		});

		it("says nothing about images when there were none to send", async () => {
			behave.set("w", answer("Read."));
			const reply = await callModel({
				userId: "user-1",
				connectionId: "w",
				content: [{ type: "text", text: "Text only." }],
				signal: new AbortController().signal,
			});
			expect(reply).not.toHaveProperty("seenImages");
		});

		it.each([400, 404, 413, 415, 422, 500, 501])(
			"asks the same connection once more with the text alone after a %i",
			async (status) => {
				const timeout = vi.spyOn(AbortSignal, "timeout");
				const sent = refusing(failing(status));
				expect(await request()).toMatchObject({ text: "Read.", seenImages: false });
				expect(sent).toEqual([["With images.", "file", "file"], ["Text only."]]);
				// One operation in AI usage, and a time limit of its own for each call.
				expect(usages).toHaveLength(1);
				expect(timeout.mock.calls).toEqual([[30_000], [30_000]]);
				timeout.mockRestore();
			},
		);

		it("does so when the SDK can't send an image to the provider at all", async () => {
			refusing(() => {
				throw new UnsupportedFunctionalityError({ functionality: "image/png" });
			});
			expect(await request()).toMatchObject({ seenImages: false });
			expect(calls).toEqual(["w", "w"]);
		});

		it.each([401, 402, 403, 408, 429, 502, 503, 504, 529])(
			"takes a %i for what it is without images",
			async (status) => {
				refusing(failing(status));
				await expect(request()).rejects.toMatchObject(
					status === 402 || status === 429 ? { until: expect.any(Date) } : { statusCode: status },
				);
				expect(calls).toEqual(["w"]);
			},
		);

		it("doesn't ask again after a time limit or a stop", async () => {
			behave.set(
				"w",
				(options) =>
					new Promise((_, reject) => {
						const { abortSignal } = options as { abortSignal: AbortSignal };
						// Even when the provider answers the closed request with what would be a refusal.
						abortSignal.addEventListener("abort", () => {
							try {
								failing(400)();
							} catch (error) {
								reject(error);
							}
						});
					}),
			);
			await expect(
				request(new AbortController().signal, { action: "interview-review", timeoutSeconds: 0.01 }),
			).rejects.toThrow(/within the 0.01-second/);
			expect(calls).toEqual(["w"]);
			const stop = new AbortController();
			refusing(() => {
				stop.abort(new Error("Stopped."));
				return failing(400)();
			});
			await expect(request(stop.signal)).rejects.toBeDefined();
			expect(calls).toEqual(["w", "w"]);
		});

		it("throws the second call's failure, a limit included", async () => {
			refusing(failing(400), failing(422));
			await expect(request()).rejects.toMatchObject({ statusCode: 422 });
			refusing(failing(400), failing(429));
			await expect(request()).rejects.toBeInstanceOf(ProviderLimited);
			expect(calls).toHaveLength(4);
		});

		it("reaches the fallback with the images again when the writer is at its limit", async () => {
			behave.set("w", failing(429));
			behave.set("f1", answer("Seen by the fallback."));
			const reply = await call({ content: images, withoutImages: [{ type: "text", text: "Text only." }] });
			expect(reply).toMatchObject({ text: "Seen by the fallback.", seenImages: true });
		});
	});

	it("sends no system prompt at all, not even the safety rules, when the call gives none", async () => {
		let prompt: unknown;
		behave.set("w", (options) => {
			prompt = (options as { prompt: unknown }).prompt;
			return answer("Seen.")();
		});
		await callModel({
			userId: "user-1",
			connectionId: "w",
			content: [{ type: "text", text: "The reviewer prompt." }],
			signal: new AbortController().signal,
		});
		expect(prompt).toEqual([{ role: "user", content: [{ type: "text", text: "The reviewer prompt." }] }]);
	});

	it("unwraps a retry error to find the limit", async () => {
		behave.set("w", () => {
			throw new RetryError({
				message: "Failed after retries",
				reason: "maxRetriesExceeded",
				errors: [
					new APICallError({
						message: "Limited",
						url: "https://provider.example.test",
						requestBodyValues: {},
						statusCode: 429,
					}),
				],
			});
		});
		await expect(
			callModel({
				userId: "user-1",
				connectionId: "w",
				system: "System.",
				content: [{ type: "text", text: "Hello." }],
				signal: new AbortController().signal,
			}),
		).rejects.toBeInstanceOf(ProviderLimited);
	});
});

describe("limitedUntil", () => {
	const limited = (headers: Record<string, string>) =>
		new APICallError({
			message: "Limited",
			url: "https://provider.example.test",
			requestBodyValues: {},
			statusCode: 429,
			responseHeaders: headers,
		});
	const now = Date.parse("2026-12-18T12:00:00Z");

	it("reads Retry-After in seconds or as a date, else waits the default", () => {
		expect(limitedUntil(limited({ "retry-after": "90" }), now).toISOString()).toBe("2026-12-18T12:01:30.000Z");
		expect(limitedUntil(limited({ "retry-after": "Fri, 18 Dec 2026 13:00:00 GMT" }), now).toISOString()).toBe(
			"2026-12-18T13:00:00.000Z",
		);
		expect(limitedUntil(limited({}), now).toISOString()).toBe("2026-12-18T12:15:00.000Z");
		expect(limitedUntil(limited({ "retry-after": "soon" }), now).toISOString()).toBe("2026-12-18T12:15:00.000Z");
	});

	it("waits the default on a Retry-After of zero or in the past, so a provider answering 0 can't make a run spin", () => {
		expect(limitedUntil(limited({ "retry-after": "0" }), now).toISOString()).toBe("2026-12-18T12:15:00.000Z");
		expect(limitedUntil(limited({ "retry-after": "Fri, 18 Dec 2026 11:00:00 GMT" }), now).toISOString()).toBe(
			"2026-12-18T12:15:00.000Z",
		);
	});
});

describe("callJson", () => {
	it("reads JSON inside a fence and cuts an over-long field to fit", () => {
		const schema = z.object({ headline: z.string().max(10) });
		expect(callJson(schema, 'Here it is:\n```json\n{"headline":"Platform engineer"}\n```')).toEqual({
			headline: "Platform e",
		});
	});

	it("refuses a reply with no JSON in it", () => {
		expect(() => callJson(z.object({ a: z.string() }), "No JSON here.")).toThrow("couldn't be read");
	});
});
