import { beforeEach, describe, expect, it } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { ORPCError } from "@orpc/client";
import { AGENT_REPLY_ERRORS } from "@reactive-resume/ai/tools/agent-tool-contracts";
import { SUBMITTED_DOCUMENT_LOCKED } from "@reactive-resume/schema/applications/errors";
import { APP_NAME } from "@reactive-resume/utils/brand";
import {
	getOrpcErrorMessage,
	getReadableErrorMessage,
	getResumeErrorMessage,
	isProviderFailure,
} from "./error-message";
import { getLocaleMessages } from "@/libs/locale";

beforeEach(() => {
	i18n.load("en", {});
	i18n.activate("en");
});

describe("getReadableErrorMessage", () => {
	it("shows the upload size validation message instead of the generic oRPC error", () => {
		const error = new ORPCError("BAD_REQUEST", {
			message: "Input validation failed",
			data: { issues: [{ message: "File size must be less than 10MB", path: [] }] },
		});
		expect(getReadableErrorMessage(error, "Failed to upload picture.")).toBe("File size must be less than 10MB");
	});

	it("limits validation messages, removes duplicates, and ignores malformed issues", () => {
		const error = new ORPCError("BAD_REQUEST", {
			message: "Input validation failed",
			data: {
				issues: [
					null,
					{},
					{ message: 42 },
					{ message: " " },
					...["First", "First", "Second", "Third", "Fourth"].map((message) => ({ message })),
				],
			},
		});
		expect(getReadableErrorMessage(error, "fallback")).toBe("First Second Third");
	});

	it("returns the message of a plain error object (Better Auth client errors)", () => {
		expect(getReadableErrorMessage({ code: "SESSION_NOT_FRESH", message: "Session is not fresh" }, "fallback")).toBe(
			"Session is not fresh",
		);
	});
});

describe("connection and reply failures", () => {
	const offline = `Couldn't reach ${APP_NAME}. Check your internet connection, then try again.`;

	it("names a lost connection in every browser's words, but not other type errors", () => {
		for (const message of ["Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource."])
			expect(getOrpcErrorMessage(new TypeError(message), { fallback: "x", allowServerMessage: true })).toBe(offline);
		expect(getReadableErrorMessage(new TypeError("undefined is not a function"), "fallback")).toBe(
			"undefined is not a function",
		);
		expect(isProviderFailure(new TypeError("Failed to fetch"))).toBe(false);
	});

	it("translates the server's reply failures and offers another connection only for provider ones", () => {
		expect(getReadableErrorMessage(new Error(AGENT_REPLY_ERRORS.providerLimit), "fallback")).toContain("rate limit");
		expect(isProviderFailure(new Error(AGENT_REPLY_ERRORS.providerKey))).toBe(true);
		expect(isProviderFailure(new Error(AGENT_REPLY_ERRORS.failed))).toBe(false);
		// The server's own safe reasons pass through unchanged.
		const conflict = new ORPCError("CONFLICT", { message: "This conversation is still replying." });
		expect(getOrpcErrorMessage(conflict, { fallback: "x", allowServerMessage: true })).toBe(
			"This conversation is still replying.",
		);
		expect(isProviderFailure(conflict)).toBe(false);
	});
});

describe("the server's monthly AI budget", () => {
	const refused = (timeZone: string) =>
		new ORPCError("AI_BUDGET_REACHED", {
			status: 429,
			message: "The server's own text",
			data: { resetAt: "2027-01-01T00:00:00.000Z", timeZone },
		});

	it("says when it starts again in the account's timezone, whatever text the action has of its own", () => {
		const options = { fallback: "Couldn't review.", byCode: { AI_BUDGET_REACHED: "Never shown" } };
		expect(getOrpcErrorMessage(refused("Asia/Tokyo"), options)).toBe(
			"You've used this month's AI budget on this server. It starts again on January 1.",
		);
		// Midnight UTC is still the evening before there.
		expect(getOrpcErrorMessage(refused("America/Los_Angeles"), options)).toContain("starts again on December 31.");
	});

	it("is said in a conversation too, where another connection isn't the way out", () => {
		const error = new Error(AGENT_REPLY_ERRORS.serverBudget);
		expect(getReadableErrorMessage(error, "fallback")).toBe(
			"You've used this month's AI budget on this server. It starts again next month.",
		);
		expect(isProviderFailure(error)).toBe(false);
	});
});

describe("a saved provider key that can't be decrypted", () => {
	const shown = () =>
		getOrpcErrorMessage(new ORPCError("AI_CREDENTIAL_DECRYPTION_FAILED", { message: "The server's words" }), {
			fallback: "x",
		});

	it("sends the user to the AI page of Settings, in their language", async () => {
		expect(shown()).toBe("The saved provider key can't be decrypted. Enter the key again in Settings → AI.");
		i18n.loadAndActivate(await getLocaleMessages("de-DE"));
		expect(shown()).toBe(
			"Der gespeicherte Anbieterschlüssel kann nicht entschlüsselt werden. Geben Sie den Schlüssel erneut unter Einstellungen → KI ein.",
		);
	});
});

describe("getResumeErrorMessage", () => {
	it("maps RESUME_LOCKED to the expected message", () => {
		const error = new ORPCError("RESUME_LOCKED");
		expect(getResumeErrorMessage(error)).toBe("This resume is locked. Unlock it to make changes.");
	});

	it("falls back to generic message for unmapped orpc error", () => {
		const error = new ORPCError("UNKNOWN_ERROR");
		expect(getResumeErrorMessage(error)).toBe("Couldn't save your changes. Try again.");
	});
});

it("explains submitted-document recovery while keeping unrelated server errors private", () => {
	const error = new ORPCError("BAD_REQUEST", {
		message: "Internal details",
		data: { reason: SUBMITTED_DOCUMENT_LOCKED },
	});
	expect(getOrpcErrorMessage(error, { fallback: "Retry" })).toBe(
		"This application keeps the documents you submitted. Choose an application without a submitted letter, or duplicate the letter for another job.",
	);
	expect(
		getOrpcErrorMessage(new ORPCError("BAD_REQUEST", { message: "Internal details" }), { fallback: "Retry" }),
	).toBe("Retry");
});
