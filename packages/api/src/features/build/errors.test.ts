import { expect, it } from "vite-plus/test";
import { APICallError } from "ai";
import { StepFailed } from "../runs/procedure";
import { requestError, RetryBuildError } from "./errors";

const refused = (status: { statusCode?: number }) =>
	new APICallError({ message: "Made-up words", url: "https://ai.example.test", requestBodyValues: {}, ...status });

it.each([
	["a reason written for the person", new StepFailed("The resume changed."), "The resume changed."],
	["a request out of time", new RetryBuildError("The model ran out of time."), "The model ran out of time."],
	["a provider's refusal", refused({ statusCode: 503 }), "Status 503"],
	["a provider that never answered", refused({}), "The AI request failed. Check this connection in Settings → AI."],
	["anything else", new Error("socket hang up"), "The AI request failed. Check this connection in Settings → AI."],
])("says what stopped a request the build went on without, and never to retry the build: %s", (_, error, reason) => {
	expect(requestError(error)).toBe(reason);
});
