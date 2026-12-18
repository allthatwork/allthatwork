import { describe, expect, it, vi } from "vite-plus/test";
import { safetySystemPrompt } from "@reactive-resume/ai/prompts";
import { ASSISTANT_NAME } from "@reactive-resume/utils/brand";

vi.mock("@reactive-resume/db/client", () => ({ db: {} }));
vi.mock("../career/service", () => ({ careerService: {}, modelFact: vi.fn() }));
const { buildCareerInstructions } = await import("../career/tools");
const { buildAgentInstructions } = await import("./tools");

const career = buildCareerInstructions({
	context: { application: null, profile: { memoryMode: "off" }, facts: [], stories: [] } as unknown as Parameters<
		typeof buildCareerInstructions
	>[0]["context"],
	shareApplication: false,
	shareMemory: false,
	tab: undefined,
});
const document = buildAgentInstructions({
	document: { kind: "resume", name: "Resume" },
	posting: null,
	searchTool: null,
	canReadPage: false,
});
const neverSends = "You never send messages or email, submit applications, accept offers or change application records";

describe.each([
	["career", career],
	["document", document],
])("the %s instructions", (_, instructions) => {
	it("name the assistant Dorel right after the safety prompt", () => {
		expect(ASSISTANT_NAME).toBe("Dorel");
		expect(instructions.startsWith(`${safetySystemPrompt}\n\nYou are Dorel, the one assistant of this account`)).toBe(
			true,
		);
		expect(instructions).not.toContain("{{ASSISTANT_NAME}}");
		expect(instructions).not.toContain("{{APP_NAME}}");
	});

	it("say once that Dorel never sends messages or submits applications", () => {
		expect(instructions.split(neverSends)).toHaveLength(2);
		expect(instructions).not.toContain("Never submit applications");
	});
});
