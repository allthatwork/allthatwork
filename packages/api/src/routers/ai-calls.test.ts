import { expect, it } from "vite-plus/test";
import { AI_CALLS } from "@reactive-resume/ai/calls";
import { aiRequestRateLimit, aiVoiceRateLimit } from "../middleware/rate-limit";
import router from "./index";

type Node = Record<string, unknown> & { "~orpc"?: { middlewares?: unknown[] } };

function aiCalls(node: Node, path: string[] = []): string[] {
	const procedure = node["~orpc"];
	if (procedure)
		return procedure.middlewares?.some((entry) => entry === aiRequestRateLimit || entry === aiVoiceRateLimit)
			? [path.join(".")]
			: [];
	return Object.entries(node).flatMap(([key, child]) =>
		child && typeof child === "object" ? aiCalls(child as Node, [...path, key]) : [],
	);
}

// The web app disconnects these when they're stopped; one missing from the list would run on and be paid for.
it("names every procedure behind an AI rate limit", () => {
	expect([...AI_CALLS].sort()).toEqual(aiCalls(router as unknown as Node).sort());
});
