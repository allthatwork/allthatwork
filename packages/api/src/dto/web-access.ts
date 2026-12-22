import z from "zod";
import { webAccessProviderSchema } from "../features/web-access/contracts";

const capabilityTest = z.object({ success: z.boolean(), error: z.string().optional() });

export const webAccessDto = {
	status: {
		output: z.object({
			revision: z.string(),
			builtInReader: z.literal(true),
			configured: z.boolean(),
			testResult: z.object({ search: capabilityTest, read: capabilityTest }).nullable(),
			lastTestedAt: z.date().nullable(),
			provider: webAccessProviderSchema.nullable(),
			/** The address of the account's own SearXNG. */
			apiUrl: z.string().nullable(),
			managed: z.boolean(),
			canSave: z.boolean(),
			search: z.boolean(),
			/** Searches go to the server's SearXNG rather than the connection. Older servers leave it out. */
			searxng: z.boolean(),
			/** Searches go to the built-in DuckDuckGo search, since no search service is set up. */
			builtInSearch: z.boolean(),
			read: z.literal(true),
		}),
	},
	save: {
		input: z
			.object({
				provider: webAccessProviderSchema,
				apiKey: z.string().trim().max(2_000).optional(),
				apiUrl: z.string().trim().max(2_000).optional(),
			})
			.refine(({ provider, apiKey }) => provider === "searxng" || !!apiKey, {
				message: "Enter an API key for this service.",
				path: ["apiKey"],
			})
			.refine(({ provider, apiUrl }) => (provider === "searxng") === (apiUrl !== undefined), {
				message: "SearXNG needs an address, and the other services don't take one.",
				path: ["apiUrl"],
			}),
		output: z.void(),
	},
	delete: { output: z.void() },
	test: { output: z.object({ search: capabilityTest, read: capabilityTest }) },
};
