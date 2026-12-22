import z from "zod";
import { aiReasoningSchema } from "@reactive-resume/ai/reasoning";
import { aiProviderSchema } from "@reactive-resume/ai/types";

export const aiProviderResponseSchema = z.object({
	managed: z.boolean(),
	id: z.string(),
	label: z.string(),
	provider: aiProviderSchema,
	model: z.string(),
	fastModel: z.string().nullable(),
	capableModel: z.string().nullable(),
	baseURL: z.string().nullable(),
	/** "none" switches thinking off, an effort switches it on at that level; null sends nothing (Model default). */
	reasoning: aiReasoningSchema.nullable(),
	/** The model's context window in tokens when set by hand; null means look it up (models.dev). */
	contextTokens: z.number().int().nullable(),
	enabled: z.boolean(),
	/** Used whenever no connection is chosen, while it's switched on and tested. */
	isDefault: z.boolean(),
	/** This month's use of the server's connection, when the operator set a budget; null otherwise. */
	budget: z.object({ usedPercent: z.number().int().min(0).max(100), resetAt: z.date() }).nullable(),
	testStatus: z.string(),
	testError: z.string().nullable(),
	testErrorKind: z.string().nullable(),
	apiKeyPreview: z.string(),
	apiKeyFingerprint: z.string(),
	recipientVersion: z.string().regex(/^[a-f0-9]{64}$/),
	lastTestedAt: z.date().nullable(),
	lastUsedAt: z.date().nullable(),
	createdAt: z.date(),
	updatedAt: z.date(),
});
