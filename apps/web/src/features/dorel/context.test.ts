import { describe, expect, it } from "vite-plus/test";
import { dorelContextOf } from "./context";

describe("dorelContextOf", () => {
	it("is the workspace's application, with its tab", () => {
		expect(dorelContextOf({ applicationId: "app-1", tab: "fit" }, null, false)).toEqual({
			applicationId: "app-1",
			tab: "fit",
			onDorelPage: false,
		});
	});

	it("is the workspace's application on its overview, and ignores a tab that isn't one", () => {
		expect(dorelContextOf({ applicationId: "app-1" }, null, false).tab).toBeUndefined();
		expect(dorelContextOf({ applicationId: "app-1", tab: "nonsense" }, null, false)).toEqual({
			applicationId: "app-1",
			tab: undefined,
			onDorelPage: false,
		});
	});

	it("is the application selected on Applications", () => {
		expect(dorelContextOf(false, "app-2", false)).toEqual({
			applicationId: "app-2",
			tab: undefined,
			onDorelPage: false,
		});
	});

	it("is no application anywhere else, so the panel is on Conversations", () => {
		expect(dorelContextOf(false, null, false).applicationId).toBeNull();
	});

	it("is nothing on Dorel's own page, whatever else is selected", () => {
		expect(dorelContextOf(false, "app-2", true)).toEqual({ applicationId: null, tab: undefined, onDorelPage: true });
	});
});
