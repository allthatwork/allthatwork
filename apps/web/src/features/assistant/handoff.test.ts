import { expect, it, vi } from "vite-plus/test";
import { handToAssistant, onAssistantHandoff, takeAssistantHandoff } from "./handoff";

it("tells an editor already open on the resume, which takes the text once, for that account and resume only", () => {
	const taken: (string | null)[] = [];
	const listener = vi.fn(() => {
		taken.push(takeAssistantHandoff("account-1", "resume-2"));
		taken.push(takeAssistantHandoff("account-1", "resume-1"));
	});
	const stop = onAssistantHandoff(listener);
	handToAssistant("account-1", "resume-1", "Add the fleet migration");
	expect(listener).toHaveBeenCalledOnce();
	expect(taken).toEqual([null, "Add the fleet migration"]);
	expect(takeAssistantHandoff("account-1", "resume-1")).toBeNull();
	stop();
	handToAssistant("account-2", "resume-1", "Later");
	expect(listener).toHaveBeenCalledOnce();
	expect(takeAssistantHandoff("account-1", "resume-1")).toBeNull();
	expect(takeAssistantHandoff("account-2", "resume-1")).toBe("Later");
});

it("fences a delayed handoff after an account change", async () => {
	const { invalidateAccountScope } = await import("@/libs/auth/account-scope");
	handToAssistant("account", "resume", "Old session");
	invalidateAccountScope();
	expect(takeAssistantHandoff("account", "resume")).toBeNull();
});
