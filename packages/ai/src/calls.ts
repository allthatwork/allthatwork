/**
 * Every API call that waits for AI, by its path in the router. `packages/api/src/routers/ai-calls.test.ts` compares the
 * list with the procedures behind an AI rate limit, so a new one can't be left out.
 */
export const AI_CALLS: ReadonlySet<string> = new Set([
	"agent.messages.send",
	"ai.atsReview",
	"ai.improve",
	"ai.parseDocx",
	"ai.parsePdf",
	"aiProviders.test",
	"applications.ai.autofill",
	"applications.ai.draftMessage",
	"applications.ai.matchScore",
	"applications.ai.parsePosting",
	"applications.ai.prepare",
	"applications.ai.proposeEvidence",
	"applications.ai.tailorResume",
	"career.draftOutreach",
	"career.generate",
	"career.runReview",
	"career.startInterviewReview",
	"career.startRoleSearch",
	"career.suggestTargetRoles",
	"career.voice.saveTranscript",
	"career.voice.speak",
	"career.voice.transcribe",
	"coverLetters.draft",
	"runs.resume",
	"runs.retry",
]);

/** The assistant's answer outlives the page that asked for it, and has a stop of its own (`agent.messages.stop`). */
const OUTLIVES_THE_PAGE = "agent.messages.send";

/** Whether stopping this call must disconnect it, which is what ends the AI work on the server. */
export function endsWithItsRequest(path: readonly string[]) {
	const call = path.join(".");
	return call !== OUTLIVES_THE_PAGE && AI_CALLS.has(call);
}
