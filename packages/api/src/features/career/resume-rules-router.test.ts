import { beforeEach, expect, it, vi } from "vite-plus/test";
import { createRouterClient } from "@orpc/server";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { careerRouter } from "./router";

const service = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn() }));
vi.mock("./service", () => ({ careerService: { resumeRules: service.read, saveResumeRules: service.save } }));
vi.mock("../../middleware/rate-limit", async () => {
	const { os } = await import("@orpc/server");
	return {
		aiRequestRateLimit: os.middleware(({ next }) => next()),
		aiVoiceRateLimit: os.middleware(({ next }) => next()),
	};
});
const user = {
	id: "owner",
	name: "Synthetic Owner",
	email: "owner@example.test",
	emailVerified: true,
	createdAt: new Date(),
	updatedAt: new Date(),
};
const client = (permissions: ("read" | "write" | "delete")[]) =>
	createRouterClient(careerRouter, {
		context: { locale: "en-US", reqHeaders: new Headers(), authentication: { user, method: "apiKey", permissions } },
	});
beforeEach(() => {
	vi.clearAllMocks();
	service.save.mockImplementation(async (_userId, rules) => rules);
});

it("saves the whole set of rules for the credential owner, filling what's left out with defaults", async () => {
	const saved = await client(["write"]).saveResumeRules({ wordCaps: [{ section: "summary", words: 60 }] });
	expect(saved).toEqual(resumeRulesSchema.parse({ wordCaps: [{ section: "summary", words: 60 }] }));
	expect(service.save).toHaveBeenCalledWith("owner", saved, undefined);
	await expect(client(["read"]).saveResumeRules({})).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("passes on the set the caller read, apart from the rules to save", async () => {
	const saved = await client(["write"]).saveResumeRules({ notes: ["New"], expected: { notes: ["Old"] } });
	expect(saved).toEqual(resumeRulesSchema.parse({ notes: ["New"] }));
	expect(service.save).toHaveBeenCalledWith("owner", saved, resumeRulesSchema.parse({ notes: ["Old"] }));
});

it("refuses a broken regex, a headline with nothing to match and an out-of-range fill before saving", async () => {
	for (const rules of [
		{ rejectedClaims: [{ match: "led (", regex: true }] },
		{ headlines: [{ headline: "Platform engineer" }] },
		{ lastPageFill: 0.3 },
	])
		await expect(client(["write"]).saveResumeRules(rules)).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect(service.save).not.toHaveBeenCalled();
});
