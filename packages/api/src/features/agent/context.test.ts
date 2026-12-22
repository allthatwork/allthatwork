import type { ModelMessage, UIMessage } from "ai";
import { describe, expect, it } from "vite-plus/test";
import fc from "fast-check";
import {
	estimateTokens,
	knowledgeWithdrawals,
	pruneAgentModelContext,
	replyContextBudget,
	withdrawKnowledgeReply,
} from "./context";

const BIG_RESUME = { basics: { name: "Alice" }, sections: { summary: { content: "x".repeat(2_000) } } };

function readResumeExchange(callId: string, toolName = "read_resume"): ModelMessage[] {
	return [
		{
			role: "assistant",
			content: [{ type: "tool-call", toolCallId: callId, toolName, input: {} }],
		},
		{
			role: "tool",
			content: [
				{
					type: "tool-result",
					toolCallId: callId,
					toolName,
					output: { type: "json", value: { id: "resume-1", data: BIG_RESUME } },
				},
			],
		},
	] as ModelMessage[];
}

function patchExchange(callId: string): ModelMessage[] {
	return [
		{
			role: "assistant",
			content: [{ type: "tool-call", toolCallId: callId, toolName: "apply_resume_patch", input: { title: "Edit" } }],
		},
		{
			role: "tool",
			content: [
				{
					type: "tool-result",
					toolCallId: callId,
					toolName: "apply_resume_patch",
					output: { type: "json", value: { actionId: `action-${callId}`, resume: BIG_RESUME } },
				},
			],
		},
	] as ModelMessage[];
}

function user(text: string): ModelMessage {
	return { role: "user", content: [{ type: "text", text }] };
}

function messageParts(message: ModelMessage | undefined) {
	return (message?.content ?? []) as Array<Record<string, unknown>>;
}

function snapshotValue(message: ModelMessage | undefined) {
	const part = messageParts(message)[0];
	return ((part?.output ?? {}) as { value?: Record<string, unknown> }).value ?? {};
}

describe("pruneAgentModelContext — tier 0 (snapshot supersession)", () => {
	it("keeps only the last cover letter snapshot too", () => {
		const messages = [
			user("hi"),
			...readResumeExchange("call-1", "read_letter"),
			...readResumeExchange("call-2", "read_letter"),
		];

		const pruned = pruneAgentModelContext(messages, 1_000_000);

		expect(snapshotValue(pruned[2])).not.toHaveProperty("data");
		expect(snapshotValue(pruned[4])).toHaveProperty("data");
	});
});

describe("pruneAgentModelContext — tier 3 (turn dropping)", () => {
	function textTurn(userText: string, assistantText: string): ModelMessage[] {
		return [
			{ role: "user", content: [{ type: "text", text: userText }] },
			{ role: "assistant", content: [{ type: "text", text: assistantText }] },
		];
	}

	it("drops exactly one more complete turn when the budget falls a token short, down to the final two", () => {
		const text = fc.string({ unit: fc.constantFrom("a", " ", "文", "🚀"), maxLength: 16 });
		const turn = fc.tuple(text, text).map(([question, answer]) => textTurn("Q" + question, "A" + answer));
		fc.assert(
			fc.property(fc.array(turn, { maxLength: 3 }), fc.array(turn, { minLength: 2, maxLength: 5 }), (older, recent) => {
				const messages = [...older, ...recent].flat();
				const expected = recent.flat();
				const budget = estimateTokens(expected);
				expect(pruneAgentModelContext(messages, budget)).toEqual(expected);
				expect(pruneAgentModelContext(messages, budget - 1)).toEqual(
					recent.length === 2 ? expected : recent.slice(1).flat(),
				);
			}),
		);
	});

	it("drops tool call/result pairs atomically with their turn", () => {
		const messages = [
			...textTurn("intro ".repeat(60), "ok"),
			{ role: "user", content: [{ type: "text", text: "edit please ".repeat(60) }] } as ModelMessage,
			...patchExchange("call-old"),
			...textTurn("follow up ".repeat(30), "done"),
			...textTurn("latest question", "latest answer"),
		];

		const pruned = pruneAgentModelContext(messages, 40);

		// The dropped turn takes both the tool call and its result with it — no orphaned side.
		const text = JSON.stringify(pruned);
		expect(text).not.toContain("call-old");
		expect(text).not.toContain('"tool-result"');
		expect(text).toContain("latest question");
	});

	it("never drops the final two turns even when still over budget", () => {
		const messages = [
			...textTurn("first question ".repeat(100), "first answer ".repeat(100)),
			...textTurn("second question ".repeat(100), "second answer ".repeat(100)),
			...textTurn("third question ".repeat(100), "third answer ".repeat(100)),
		];

		const pruned = pruneAgentModelContext(messages, 10);

		// Only the oldest turn is droppable; the penultimate and final turns must both survive
		// even though the result is still over budget.
		expect(pruned).toHaveLength(4);
		expect(JSON.stringify(pruned)).not.toContain("first question");
		expect(JSON.stringify(pruned)).toContain("second question");
		expect(JSON.stringify(pruned)).toContain("third question");
	});
});

describe("estimateTokens", () => {
	it("counts an image at a flat 1,500 tokens, whatever its size", () => {
		const bytes = new Uint8Array(3 * 1024 * 1024);
		const image = { role: "user", content: [{ type: "image", image: bytes, mediaType: "image/png" }] };
		const asFile = { type: "file", data: bytes, mediaType: "image/jpeg" };

		expect(estimateTokens(image)).toBeGreaterThanOrEqual(1500);
		expect(estimateTokens(image)).toBeLessThan(1520);
		expect(estimateTokens(asFile)).toBe(1500);
	});

	it("counts a PDF or audio file at bytes / 4, never more than 30,000", () => {
		const small = { type: "file", data: new Uint8Array(40_000), mediaType: "application/pdf" };
		const big = { type: "file", data: new Uint8Array(1024 * 1024), mediaType: "application/pdf" };
		const audio = { type: "file", data: new Uint8Array(5 * 1024 * 1024), mediaType: "audio/mpeg" };
		const base64 = { type: "file", data: "A".repeat(40_000), mediaType: "application/pdf" };

		expect(estimateTokens(small)).toBe(10_000);
		expect(estimateTokens(big)).toBe(30_000);
		expect(estimateTokens(audio)).toBe(30_000);
		expect(estimateTokens(base64)).toBe(7500);
	});

	it("counts an object that only looks like a part by its fields, not as an attachment", () => {
		const record = { type: "file", filename: "notes.pdf", summary: "x".repeat(4000) };

		expect(estimateTokens(record)).toBeGreaterThan(100);
	});

	it("keeps earlier tool results when a screenshot is attached", () => {
		const screenshot: ModelMessage = {
			role: "user",
			content: [
				{ type: "text", text: "Here is the posting." },
				{ type: "image", image: new Uint8Array(3 * 1024 * 1024), mediaType: "image/png" },
			],
		};
		const messages = [user("first question"), ...readResumeExchange("call-1"), screenshot];

		const pruned = pruneAgentModelContext(messages, 40_000);
		const withoutScreenshot = pruneAgentModelContext(messages.slice(0, -1), 40_000);

		expect(snapshotValue(pruned[2])).toEqual(snapshotValue(withoutScreenshot[2]));
		expect(JSON.stringify(pruned)).not.toContain("pruned to fit");
	});
});

describe("replyContextBudget", () => {
	it("uses the number set, whatever the window", () => {
		expect(replyContextBudget(150_000, 200_000)).toBe(150_000);
		expect(replyContextBudget(10_000, null)).toBe(10_000);
	});

	it("fits a blank setting to half the window, never under 40,000", () => {
		expect(replyContextBudget(null, 200_000)).toBe(100_000);
		expect(replyContextBudget(null, 32_000)).toBe(40_000);
	});

	it("keeps 40,000 when the window isn't known", () => {
		expect(replyContextBudget(null, null)).toBe(40_000);
		expect(replyContextBudget(null, undefined)).toBe(40_000);
	});
});

it.each(["tool-read_knowledge", "tool-read_runs", "tool-read_found_roles"])(
	"withdraws every reply from the first %s lookup on, words and proposals included",
	(type) => {
		const at = (hour: number) => new Date(Date.UTC(2030, 0, 1, hour));
		const reply = (id: string, parts: unknown[]) => ({ id, role: "assistant", parts }) as unknown as UIMessage;
		const user = (id: string) =>
			({ id, role: "user", parts: [{ type: "text", text: "Go on" }] }) as unknown as UIMessage;
		const history = [
			{ message: reply("before", [{ type: "text", text: "Hello" }]), createdAt: at(1) },
			{
				message: reply("lookup", [{ type, state: "output-available", output: { facts: [] } }]),
				createdAt: at(2),
			},
			{ message: user("u1"), createdAt: at(3) },
			// Repeats the fact from history without another lookup, or asks about it.
			{ message: reply("derived", [{ type: "text", text: "Private fact" }]), createdAt: at(4) },
			{
				message: reply("question", [{ type: "tool-ask_user_question", input: { question: "Private fact?" } }]),
				createdAt: at(5),
			},
		];

		expect([...knowledgeWithdrawals(history, null)]).toEqual([]);
		expect([...knowledgeWithdrawals(history, null, false)]).toEqual(["lookup", "derived", "question"]);
		expect([...knowledgeWithdrawals(history, at(6))]).toEqual(["lookup", "derived", "question"]);
		// A fact changed after the first replies began: later ones were written without them.
		expect([...knowledgeWithdrawals(history, at(4))]).toEqual(["lookup", "derived"]);
		const derived = history[3]?.message as UIMessage;
		expect(JSON.stringify(withdrawKnowledgeReply(derived))).not.toContain("Private fact");
		expect(JSON.stringify(withdrawKnowledgeReply(derived, true))).not.toContain("Private fact");
	},
);

it("keeps a new question written without access to the withdrawn lookup", () => {
	const createdAt = new Date();
	const lookup: UIMessage = {
		id: "read",
		role: "assistant",
		parts: [{ type: "tool-read_runs", toolCallId: "read", state: "output-available", input: {}, output: {} }],
	};
	const question: UIMessage = {
		id: "question",
		role: "assistant",
		metadata: { knowledgeOff: true },
		parts: [{ type: "text", text: "Which office?" }],
	};
	const history = [lookup, question].map((message) => ({ message, createdAt }));
	expect([...knowledgeWithdrawals(history, null, false)]).toEqual(["read"]);
	expect([...knowledgeWithdrawals(history, createdAt)]).toEqual(["read", "question"]);
});
